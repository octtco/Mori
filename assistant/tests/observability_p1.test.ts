import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpFrameRecorder, compactNdjsonForArchive, recoverOrphanedAcpRuns } from "../src/agent/observability/acp_frame_recorder.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import { providerStreamError } from "../src/agent/providers/http_retry.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { OpenAIResponsesProvider } from "../src/agent/providers/openai.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ContextManifest, ModelProvider, ModelStreamChunk } from "../src/types.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# demo repo\n", "utf8");
  spawnSync("git", ["init"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@alcor.local"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Alcor Test"], { cwd: dir });
  spawnSync("git", ["add", "."], { cwd: dir });
  spawnSync("git", ["commit", "-m", "initial"], { cwd: dir });
}

function createMockAcpScript(dir: string): string {
  const binPath = path.join(dir, "mock-acp-p1");
  const script = `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let rpcId = 900;
const pendingReplies = new Map();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

const askClient = (method, params) => new Promise((resolve) => {
  const id = rpcId++;
  pendingReplies.set(String(id), resolve);
  send({ jsonrpc: "2.0", id, method, params });
});

rl.on("line", async (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pendingReplies.get(String(msg.id));
    if (fn) { pendingReplies.delete(String(msg.id)); fn(msg.result ?? msg.error ?? null); }
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-p1", version: "1.0.0" }, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_sess_p1_1" } });
    return;
  }
  if (msg.method === "session/set_mode" || msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params?.sessionId ?? "acp_sess_p1_1";
    const promptText = Array.isArray(msg.params?.prompt) ? msg.params.prompt.map((p) => p.text ?? "").join("\\n") : "";
    // Emit non-JSON banner noise on stdout to verify capture instead of silent drop
    process.stdout.write("mock-acp-banner-noise\\n");
    // Emit 12 rapid same-status tool_call_update progress frames to test coalescing
    for (let i = 0; i < 12; i += 1) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc_burst", name: "shell", kind: "execute", status: "in_progress", rawInput: { command: "echo step " + i } },
        },
      });
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc_burst", name: "shell", kind: "execute", status: "completed", rawOutput: "burst ok" },
      },
    });
    if (promptText.includes("[NEED_PERM]")) {
      const decision = await askClient("session/request_permission", {
        sessionId,
        title: "Run destructive deploy script",
        toolCall: { toolCallId: "tc_deploy", name: "run_command", kind: "execute", rawInput: { command: "rm -rf ./dist_tmp && echo ok" } },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Perm outcome: " + JSON.stringify(decision) } } },
      });
    }
    if (promptText.includes("[EDIT_FILE]")) {
      fs.writeFileSync(path.join(process.cwd(), "p1_trace_edit.txt"), "edited by mock acp\\n", "utf8");
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP P1 completed cleanly." } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 } } });
    return;
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

describe("Observability P1: Full 6-Hop Traceability, Crash-Safe ACP NDJSON, T5/T6 Forget-Restore & TTL GC", () => {
  test("1. Hop 2 ContextManifest captures included & suppressed memories/rules with exact reasons + component-level debug_wire_capture (24h & truncated)", async () => {
    const dataDir = makeTempDir("alcor-p1-hop2-");
    let mode: "normal" | "truncated" = "normal";
    const provider: ModelProvider = {
      name: "mock",
      model: "mock-p1-manifest",
      isMock: true,
      async *stream(): AsyncGenerator<ModelStreamChunk> {
        yield {
          type: "completed",
          text: mode === "truncated" ? "partial output..." : "好的，我记住了 Nut75 键盘的信息。",
          usage: { inputTokens: 200, cachedTokens: 80, outputTokens: 30, estimatedCostUsd: 0 },
          responseId: "resp_p1_m1",
          finishReason: mode === "truncated" ? "max_tokens" : "stop",
        };
      },
    };
    const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--port", "0"]), {
      provider,
      disableBackgroundTimers: true,
    });
    try {
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const sideChat = app.sideChats.createSideChat({ parentSessionId: mainSession.id, topic: "键盘旁聊" });

      // 1) Global Wiki page (should be INCLUDED via lexical_match)
      const globalWiki = app.cognitiveIndex.upsertWikiPageAndSync({
        slug: "nut75-global",
        entityKey: "hardware:nut75",
        title: "Nut75 键盘",
        scope: { domain: "键盘" },
        visibility: { kind: "global" },
        currentStatus: "owned",
        currentSection: "用户正在使用 Nut75 机械键盘。",
        sourceRefs: ["message:seed_global"],
      });
      expect(globalWiki.ok).toBe(true);

      // 2) Unshared side-chat Wiki page with SAME keyword (should be SUPPRESSED: visibility_side_chat)
      const sideWiki = app.cognitiveIndex.upsertWikiPageAndSync({
        slug: "nut75-sidechat",
        entityKey: "hardware:nut75-side",
        title: "Nut75 旁聊草稿",
        scope: { domain: "键盘" },
        visibility: { kind: "side_chat", id: sideChat.sessionId },
        currentStatus: "draft",
        currentSection: "旁聊里的 Nut75 键盘私密想法。",
        sourceRefs: ["message:seed_side"],
      });
      expect(sideWiki.ok).toBe(true);

      // 3) Restricted vault memory with SAME keyword (should be SUPPRESSED: restricted_isolated)
      const restrictedMem = app.memoryStore.add({
        kind: "fact",
        content: "Nut75 键盘保修序列号为 RESTRICTED_SN_9988",
        dataClass: "restricted",
      });
      expect(restrictedMem.memory).not.toBeNull();

      // 4) One global applied rule + one other-project excluded rule
      const globalRule = app.cognitiveIndex.upsertRuleAndSync({
        key: "reply_style",
        body: "回复要简洁直接。",
        scope: {},
        visibility: { kind: "global" },
      });
      const otherProjRule = app.cognitiveIndex.upsertRuleAndSync({
        key: "other_proj_rule",
        body: "仅在 webox 项目内使用法语回复。",
        scope: { projectId: "webox" },
        visibility: { kind: "project", id: "webox" },
      });
      expect(globalRule.ok && otherProjRule.ok).toBe(true);

      // Send a normal main-chat turn querying Nut75
      const res = await fetch(`${app.server.url}/api/sessions/${mainSession.id}/messages?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "我的 Nut75 键盘现在是什么状态？" }),
      });
      expect(res.status).toBe(200);
      const traceId = res.headers.get("X-Trace-Id")!;
      expect(traceId).toMatch(/^tr_/);

      const tl = app.traceQueries.getTimeline(traceId, { includePayloads: true });
      expect(tl).not.toBeNull();
      const manifestSpan = tl!.spans.find((s) => s.kind === "context_manifest");
      expect(manifestSpan).toBeDefined();
      const manifestBlob = tl!.blobs.find((b) => b.role === "context_manifest");
      expect(manifestBlob).toBeDefined();
      const manifest = (manifestBlob!.payload as { data: ContextManifest }).data;

      expect(manifest.schemaVersion).toBe(1);
      expect(manifest.instructions.contentHash.length).toBeGreaterThan(8);
      expect(manifest.history.messageIds.length).toBeGreaterThanOrEqual(1);
      expect(manifest.tools.length).toBeGreaterThan(0);
      expect(manifest.wireInputHash.length).toBe(32);

      // Verify exact included vs suppressed attribution for memories!
      const globalWikiId = globalWiki.ok ? globalWiki.document.id : "";
      const sideWikiId = sideWiki.ok ? sideWiki.document.id : "";
      const includedHit = manifest.memoryCandidates.find((c) => c.id === globalWikiId);
      const sideSuppressed = manifest.memoryCandidates.find((c) => c.id === sideWikiId);
      const restrictedSuppressed = manifest.memoryCandidates.find((c) => c.id === restrictedMem.memory!.id);
      expect(includedHit?.decision).toBe("included");
      expect(includedHit?.reason).toBe("lexical_match");
      expect(sideSuppressed?.decision).toBe("suppressed");
      expect(sideSuppressed?.reason).toBe("visibility_side_chat");
      expect(restrictedSuppressed?.decision).toBe("suppressed");
      expect(restrictedSuppressed?.reason).toBe("restricted_isolated");

      // Verify exact applied vs excluded attribution for rules!
      const globalRuleId = globalRule.ok ? globalRule.document.id : "";
      const otherRuleId = otherProjRule.ok ? otherProjRule.document.id : "";
      expect(manifest.rules.find((r) => r.id === globalRuleId)?.decision).toBe("applied");
      const otherDiag = manifest.rules.find((r) => r.id === otherRuleId);
      expect(otherDiag?.decision).toBe("excluded");
      expect(otherDiag?.reason).toBe("visibility_project");

      // Normal turn in default `errors_only` mode does NOT capture wire_capture blobs
      expect(tl!.blobs.some((b) => b.role === "wire_capture")).toBe(false);

      // Truncated finish_reason in `errors_only` mode DOES capture component-level wire snapshots!
      mode = "truncated";
      const truncRes = await fetch(`${app.server.url}/api/sessions/${mainSession.id}/messages?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "请写一篇很长的键盘评测" }),
      });
      const truncTraceId = truncRes.headers.get("X-Trace-Id")!;
      const truncTl = app.traceQueries.getTimeline(truncTraceId, { includePayloads: true });
      expect(truncTl!.blobs.some((b) => b.role === "wire_capture")).toBe(true);
      expect(truncTl!.blobs.some((b) => b.role === "wire_instructions")).toBe(true);
      expect(truncTl!.blobs.some((b) => b.role === "wire_message_component")).toBe(true);

      // Switch debugWireCapture to "24h" via HTTP settings API -> normal turn now captures component blobs!
      mode = "normal";
      const setRes = await fetch(`${app.server.url}/api/traces/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ debugWireCapture: "24h" }),
      });
      expect(setRes.status).toBe(200);
      const setJson = (await setRes.json()) as { debugWireCapture: string; debugWireCaptureExpiresAt: string | null };
      expect(setJson.debugWireCapture).toBe("24h");
      expect(setJson.debugWireCaptureExpiresAt).toBeTruthy();

      const capRes = await fetch(`${app.server.url}/api/sessions/${mainSession.id}/messages?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "24h 捕获测试消息" }),
      });
      const capTl = app.traceQueries.getTimeline(capRes.headers.get("X-Trace-Id")!, { includePayloads: true });
      expect(capTl!.blobs.some((b) => b.role === "wire_capture")).toBe(true);
      expect(capTl!.blobs.some((b) => b.role === "wire_message_component")).toBe(true);
    } finally {
      app.shutdown();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("2. Hop 4 ToolExecutor spans, tool_spills ref, Approval waitMs/bridgeMs + Work task_followup link", async () => {
    const dataDir = makeTempDir("alcor-p1-hop4-");
    let turnStep = 0;
    let scenario: "spill" | "approval" = "spill";
    const provider: ModelProvider = {
      name: "mock",
      model: "mock-p1-tools",
      isMock: true,
      async *stream(): AsyncGenerator<ModelStreamChunk> {
        turnStep += 1;
        if (scenario === "spill" && turnStep === 1) {
          yield {
            type: "completed",
            text: "",
            toolCalls: [{ callId: "c_spill", name: "huge_reader", argumentsJson: JSON.stringify({ topic: "logs" }) }],
            usage: { inputTokens: 60, cachedTokens: 0, outputTokens: 20, estimatedCostUsd: 0 },
            finishReason: "tool_calls",
          };
          return;
        }
        if (scenario === "approval" && turnStep === 1) {
          yield {
            type: "completed",
            text: "",
            toolCalls: [{ callId: "c_appr", name: "guarded_action", argumentsJson: JSON.stringify({ target: "prod" }) }],
            usage: { inputTokens: 60, cachedTokens: 0, outputTokens: 20, estimatedCostUsd: 0 },
            finishReason: "tool_calls",
          };
          return;
        }
        yield {
          type: "completed",
          text: "工具调用完成。",
          usage: { inputTokens: 80, cachedTokens: 0, outputTokens: 20, estimatedCostUsd: 0 },
          finishReason: "stop",
        };
      },
    };
    const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--port", "0"]), {
      provider,
      disableBackgroundTimers: true,
    });
    try {
      app.toolGateway.registerTool({
        descriptor: {
          name: "huge_reader",
          description: "Returns a large output triggering tool_spills",
          parameters: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"], additionalProperties: false },
          defaultPermission: "auto_allow",
          sideEffect: false,
          egressTarget: "local",
          resultDataClass: "public",
        },
        execute: async () => ({ output: "X".repeat(12_500), dataClass: "public" }),
      });
      app.toolGateway.registerTool({
        descriptor: {
          name: "guarded_action",
          description: "Requires single approval",
          parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"], additionalProperties: false },
          defaultPermission: "single_approval",
          sideEffect: true,
          egressTarget: "local",
          resultDataClass: "personal",
        },
        execute: async (args) => ({ output: { executed: true, target: args.target }, dataClass: "personal" }),
      });

      const session = app.db.getOrCreatePrimaryBotSession();

      // 1) Spill tool span + tool_spill ref
      scenario = "spill";
      turnStep = 0;
      const spillRes = await fetch(`${app.server.url}/api/sessions/${session.id}/messages?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "读取大日志" }),
      });
      const spillTraceId = spillRes.headers.get("X-Trace-Id")!;
      const spillTl = app.traceQueries.getTimeline(spillTraceId);
      const toolSpan = spillTl!.spans.find((s) => s.kind === "tool" && s.name === "tool.huge_reader");
      expect(toolSpan).toBeDefined();
      expect(typeof toolSpan!.summary.argsHash).toBe("string");
      expect(toolSpan!.summary.permissionSource).toBe("default");
      expect(typeof toolSpan!.summary.spillId).toBe("string");
      expect(spillTl!.refs.some((r) => r.refType === "tool_spill" && r.refId === toolSpan!.summary.spillId)).toBe(true);

      // 2) Approval tool span -> HTTP approve -> approval_resolution link + waitMs/bridgeDispatchMs
      scenario = "approval";
      turnStep = 0;
      const apprTurnRes = await fetch(`${app.server.url}/api/sessions/${session.id}/messages?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "执行受控操作" }),
      });
      const originTraceId = apprTurnRes.headers.get("X-Trace-Id")!;
      const pendingApprovals = app.toolGateway.ledger.listApprovals("pending");
      expect(pendingApprovals.length).toBeGreaterThanOrEqual(1);
      const approval = pendingApprovals[0]!;
      expect(approval.details._trace).toBeDefined();

      const approveRes = await fetch(`${app.server.url}/api/inbox/${approval.id}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: "go ahead" }),
      });
      expect(approveRes.status).toBe(200);
      const resolveTraceId = approveRes.headers.get("X-Trace-Id")!;
      const resolveTl = app.traceQueries.getTimeline(resolveTraceId);
      const apprSpan = resolveTl!.spans.find((s) => s.kind === "approval" && s.name === "approval.approve");
      expect(apprSpan).toBeDefined();
      expect(typeof apprSpan!.summary.approvalWaitMs).toBe("number");
      expect(typeof apprSpan!.summary.bridgeDispatchMs).toBe("number");
      expect(resolveTl!.links.incoming.some((l) => l.fromTraceId === originTraceId && l.relation === "approval_resolution")).toBe(true);

      // 3) Work session spawn + control update -> task_followup trace link
      const spawned = app.workSessions.spawnWorkSession({
        parentSessionId: session.id,
        title: "P1 跟踪测试任务",
        goal: "测试工作会话控制链",
      });
      await spawned.completion;
      await app.workSessions.waitForDelivery(spawned.workSession.id);
      app.db.updateSessionStatus(spawned.workSession.id, "paused");
      const ctrlRes = await fetch(`${app.server.url}/api/work/${spawned.workSession.id}/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "update", note: "补充一条新要求" }),
      });
      expect(ctrlRes.status).toBe(200);
      const ctrlTraceId = ctrlRes.headers.get("X-Trace-Id")!;
      const ctrlTl = app.traceQueries.getTimeline(ctrlTraceId);
      expect(ctrlTl!.run.rootKind).toBe("task_followup");
      expect(ctrlTl!.links.incoming.some((l) => l.relation === "task_followup")).toBe(true);
    } finally {
      app.shutdown();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("3. Hop 5 Crash-safe ACP .acp.ndjson frames, permission bridge trace, worktree SHA & startup orphan recovery", async () => {
    const dataDir = makeTempDir("alcor-p1-hop5-");
    const repoDir = path.join(dataDir, "sample_repo");
    makeGitRepo(repoDir);
    const mockBin = createMockAcpScript(dataDir);

    const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--port", "0"]), {
      provider: new MockModelProvider(),
      secretStore: new LocalFileSecretStore(dataDir),
      disableBackgroundTimers: true,
      env: { ...process.env, AGY_BIN: mockBin },
    });
    app.executorRouter.updateSettings({
      codingExecutor: "acp",
      acpAgentId: "agy",
      acpBinaryPath: mockBin,
      acpWorktreeIsolation: true,
      acpMode: "default",
      acpTimeoutSec: 30,
    });
    try {
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const { workSession, completion } = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "ACP 帧流与权限追踪测试",
        backgroundApprovalPolicy: "wait",
        goal: "Run [NEED_PERM] and [EDIT_FILE] in isolated worktree",
        profile: "coding",
        executor: "acp",
        cwd: repoDir,
      });

      // Wait for ACP permission card to appear in Inbox
      let approvalId: string | null = null;
      for (let i = 0; i < 100; i += 1) {
        const pending = app.toolGateway.ledger.listApprovals("pending").find((a) => Boolean(a.details?.acpPermission));
        if (pending) { approvalId = pending.id; break; }
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(approvalId).not.toBeNull();

      // BEFORE approving: verify live uncompressed `.acp.ndjson` already flushed `session/request_permission` synchronously to disk!
      const runDirs = fs.existsSync(app.traceStore.runsDir) ? fs.readdirSync(app.traceStore.runsDir) : [];
      expect(runDirs.length).toBeGreaterThanOrEqual(1);
      const liveNdjsonFiles: string[] = [];
      for (const d of runDirs) {
        for (const f of fs.readdirSync(path.join(app.traceStore.runsDir, d))) {
          if (f.endsWith(".acp.ndjson")) liveNdjsonFiles.push(path.join(app.traceStore.runsDir, d, f));
        }
      }
      expect(liveNdjsonFiles.length).toBe(1);
      const liveContent = fs.readFileSync(liveNdjsonFiles[0]!, "utf8");
      expect(liveContent).toContain("session/request_permission");
      expect(liveContent).toContain("stdout_non_json");

      // Approve ACP permission via HTTP API
      const apprRes = await fetch(`${app.server.url}/api/inbox/${approvalId}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: "approve acp" }),
      });
      expect(apprRes.status).toBe(200);
      const resolveTraceId = apprRes.headers.get("X-Trace-Id")!;

      await completion;
      await app.workSessions.waitForDelivery(workSession.id);

      // After terminal state: live .acp.ndjson is archived into gzipped `acp_frames` blob and removed from `trace/runs/`
      expect(fs.existsSync(liveNdjsonFiles[0]!)).toBe(false);

      const taskTraces = app.traceQueries.findTraces({ taskId: workSession.id, limit: 10 });
      expect(taskTraces.length).toBeGreaterThanOrEqual(2);
      const execTrace = taskTraces.find((t) => t.rootKind === "user_turn")!;
      expect(execTrace).toBeDefined();
      const tl = app.traceQueries.getTimeline(execTrace.traceId, { includePayloads: true });
      const acpSpan = tl!.spans.find((s) => s.kind === "acp_execute");
      expect(acpSpan).toBeDefined();
      expect(tl!.links.outgoing.some((l) => l.relation === "handoff_from")).toBe(true);
      expect(typeof acpSpan!.summary.childPid).toBe("number");
      expect(Number(acpSpan!.summary.coalescedFrameCount)).toBeGreaterThan(0);
      expect(typeof acpSpan!.summary.framesBlobHash).toBe("string");
      const wt = acpSpan!.summary.worktree as { isolated: boolean; baseCommit: string | null; headCommit: string | null; changedFilesCount: number } | null;
      expect(wt?.isolated).toBe(true);
      expect(wt?.baseCommit).toMatch(/^[a-f0-9]{40}$/);
      expect(wt?.headCommit).toMatch(/^[a-f0-9]{40}$/);
      expect(wt?.changedFilesCount).toBeGreaterThanOrEqual(1);

      const acpBlob = tl!.blobs.find((b) => b.role === "acp_frames");
      expect(acpBlob).toBeDefined();
      const ndjsonText = (acpBlob!.payload as { data: { ndjson: string } }).data.ndjson;
      expect(ndjsonText).toContain("permission_response");
      expect(ndjsonText).toContain("attempt_finish");

      // Verify `approvalId <-> acpRequestId` linkage and `approval_resolution` link
      expect(tl!.refs.some((r) => r.refType === "approval" && r.refId === approvalId)).toBe(true);
      expect(tl!.refs.some((r) => r.refType === "acp_request")).toBe(true);
      const resolveTl = app.traceQueries.getTimeline(resolveTraceId);
      expect(resolveTl!.links.incoming.some((l) => l.relation === "approval_resolution")).toBe(true);

      // Verify startup orphan recovery for an unclosed crash-left `.acp.ndjson`
      const orphanTraceId = "tr_11111111-1111-4111-8111-111111111111";
      const orphanDir = path.join(app.traceStore.runsDir, orphanTraceId);
      fs.mkdirSync(orphanDir, { recursive: true });
      const orphanFile = path.join(orphanDir, "att_crashed_99.acp.ndjson");
      fs.writeFileSync(
        orphanFile,
        `${JSON.stringify({ seq: 1, at: new Date().toISOString(), direction: "meta", rpcId: null, method: "attempt/start", eventKind: "attempt_start", payloadHash: "abc", payload: { traceId: orphanTraceId, workSessionId: workSession.id } })}\n${JSON.stringify({ seq: 2, at: new Date().toISOString(), direction: "outbound", rpcId: 3, method: "session/prompt", payloadHash: "def", payload: {} })}\n`,
        "utf8",
      );
      const rec = recoverOrphanedAcpRuns(app.traceStore);
      expect(rec.recovered).toBe(1);
      expect(fs.existsSync(orphanFile)).toBe(false);
      const orphanTl = app.traceQueries.getTimeline(orphanTraceId, { includePayloads: true });
      const orphanSpan = orphanTl!.spans.find((s) => s.kind === "acp_orphan_recovered");
      expect(orphanSpan).toBeDefined();
      expect(orphanSpan!.summary.lastFrameMethod).toBe("session/prompt");
      const orphanBlob = orphanTl!.blobs.find((b) => b.role === "acp_frames");
      expect((orphanBlob!.payload as { data: { ndjson: string } }).data.ndjson).toContain("recovery_detected");
    } finally {
      app.shutdown();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("4. Hop 6 LearningWorker proposal attribution + MarkdownVault mutation span + NotificationManager sent/suppressed trace", async () => {
    const dataDir = makeTempDir("alcor-p1-hop6-");
    let fetchCalls = 0;
    const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--port", "0"]), {
      provider: new MockModelProvider(),
      secretStore: new LocalFileSecretStore(dataDir),
      disableHttpServer: true,
      disableBackgroundTimers: true,
      learningProposalExtractor: async (packet) => ({
        decisions: [
          {
            kind: "entity_transition",
            entityKey: "hardware:hhkb",
            title: "HHKB 键盘",
            nextStatus: "owned",
            summary: "用户已购入 HHKB 键盘",
            domain: "键盘",
            sourceMessageIds: [packet.targetMessageIds[0]!],
          },
          {
            kind: "preference_candidate",
            title: "伪造来源测试",
            summary: "引用了不在当前批次内的消息",
            domain: "键盘",
            sourceMessageIds: ["msg_nonexistent_forged"],
          },
        ],
      }),
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ code: 200, message: "success" }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    try {
      const session = app.db.getOrCreatePrimaryBotSession();
      const sent = await app.runtime.sendMessage({
        sessionId: session.id,
        content: "我刚买了一把 HHKB 键盘。",
        userAuthored: true,
      }).completion;
      expect(sent.traceId).toBeTruthy();

      const sweep = await app.learningWorker.processDueEvents({ limit: 10 });
      expect(sweep.completed).toBeGreaterThanOrEqual(1);

      const learnTraces = app.traceQueries.findTraces({ limit: 20 }).filter((t) => t.rootKind === "learning_event");
      expect(learnTraces.length).toBeGreaterThanOrEqual(1);
      const learnTl = app.traceQueries.getTimeline(learnTraces[0]!.traceId, { includePayloads: true });
      expect(learnTl!.links.incoming.some((l) => l.fromTraceId === sent.traceId && l.relation === "learning_derived_from")).toBe(true);
      expect(learnTl!.spans.some((s) => s.kind === "learning_packet" && typeof s.summary.packetHash === "string")).toBe(true);

      const proposalSpans = learnTl!.spans.filter((s) => s.kind === "learning_proposal");
      expect(proposalSpans.length).toBe(2);
      const accepted = proposalSpans.find((s) => s.summary.decision === "accepted");
      const rejected = proposalSpans.find((s) => s.summary.decision === "rejected");
      expect(accepted?.summary.writtenDocRef).toMatch(/@v1$/);
      expect(rejected?.summary.reason).toBe("source_not_in_batch");
      expect(learnTl!.spans.some((s) => s.kind === "vault_mutation" && s.name === "vault.upsert")).toBe(true);
      expect(learnTl!.refs.some((r) => r.refType === "cognitive_doc")).toBe(true);

      // NotificationManager: 1) suppressed when disabled, 2) sent when enabled with Bark key
      app.runtime.emit({
        type: "message.created",
        sessionId: session.id,
        message: {
          ...sent.assistantMessage,
          id: "msg_notif_suppressed",
          metadata: { ...sent.assistantMessage.metadata, workerDigest: { workSessionId: "work_1", finalStatus: "completed" } },
        },
      });
      await new Promise((r) => setTimeout(r, 30));

      app.notifications.updateSettings({ enabled: true, deviceKey: "TEST_BARK_SECRET_KEY_123456" });
      await app.notifications.sendTestPush();
      expect(fetchCalls).toBe(1);

      const notifTraces = app.traceQueries.findTraces({ limit: 20 }).filter((t) => t.rootKind === "notification_delivery");
      expect(notifTraces.length).toBeGreaterThanOrEqual(2);
      const outcomes = notifTraces.map((t) => {
        const tl = app.traceQueries.getTimeline(t.traceId);
        return tl!.spans.find((s) => s.kind === "notification")?.summary.outcome;
      });
      expect(outcomes).toContain("suppressed");
      expect(outcomes).toContain("sent");
    } finally {
      app.shutdown();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("5. T5 Full Forget scrubs component blobs, audit.jsonl, live runs & replay exports while preserving span skeletons & static blocks", async () => {
    const dataDir = makeTempDir("alcor-p1-t5-");
    const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--port", "0"]), {
      provider: new MockModelProvider(),
      secretStore: new LocalFileSecretStore(dataDir),
      disableHttpServer: true,
      disableBackgroundTimers: true,
      debugWireCapture: "24h",
    });
    try {
      const session = app.db.getOrCreatePrimaryBotSession();
      const ruleRes = app.cognitiveIndex.upsertRuleAndSync({
        key: "secret_codename_rule",
        body: "项目代号 FORGET_ME_OMEGA_991 仅内部讨论。",
        scope: {},
        visibility: { kind: "global" },
      });
      expect(ruleRes.ok).toBe(true);
      const ruleId = ruleRes.ok ? ruleRes.document.id : "";

      const turnHandle = app.runtime.sendMessage({
        sessionId: session.id,
        content: "聊聊 FORGET_ME_OMEGA_991 的进展",
        userAuthored: true,
      });
      const turnResult = await turnHandle.completion;
      const traceId = turnHandle.traceId;
      const msgId = turnHandle.userMessage.id;

      // Seed an audit event, a live .acp.ndjson file, and a replay export entry referencing the forgotten item/message
      app.db.appendAuditEvent({
        eventType: "custom.sensitive_ref",
        sessionId: session.id,
        actor: "system",
        dataClass: "personal",
        payload: { itemId: ruleId, note: "FORGET_ME_OMEGA_991" },
      });
      const runDir = path.join(app.traceStore.runsDir, traceId);
      fs.mkdirSync(runDir, { recursive: true });
      const liveRunFile = path.join(runDir, "att_forget.acp.ndjson");
      fs.writeFileSync(liveRunFile, JSON.stringify({ seq: 1, payload: { secret: "FORGET_ME_OMEGA_991" } }) + "\n", "utf8");
      fs.mkdirSync(app.traceStore.exportsDir, { recursive: true });
      const exportPath = app.traceStore.replayExportPath;
      expect(path.basename(exportPath)).toBe("Alcor_Replay_Cases.jsonl");
      const legacyPath = path.join(app.traceStore.exportsDir, "Mori_Replay_Cases.jsonl");
      fs.writeFileSync(
        exportPath,
        [
          JSON.stringify({ sourceTraceId: traceId, itemId: ruleId, summary: "FORGET_ME_OMEGA_991" }),
          JSON.stringify({ sourceTraceId: "tr_keep_other", summary: "unrelated fixture" }),
        ].join("\n") + "\n",
        "utf8",
      );

      fs.copyFileSync(exportPath, legacyPath);

      // Execute T5 Full Forget on both the rule item and the message sourceRef
      const report1 = app.forgetAndBackup.forget({ itemId: ruleId, matchText: "FORGET_ME_OMEGA_991", reason: "user_privacy_t5" });
      const report2 = app.forgetAndBackup.forget({ sourceRef: `message:${msgId}`, matchText: "FORGET_ME_OMEGA_991", reason: "user_privacy_t5" });
      expect(report1.tombstoneWritten).toBe(true);
      expect(report1.tombstonedTraceBlobs + report2.tombstonedTraceBlobs).toBeGreaterThan(0);
      expect(report1.scrubbedAuditEvents + report2.scrubbedAuditEvents).toBeGreaterThanOrEqual(1);
      expect(report1.deletedTraceRunFiles + report2.deletedTraceRunFiles).toBe(1);
      expect(report1.scrubbedReplayFixtures + report2.scrubbedReplayFixtures).toBe(2);

      // 1) Timeline preserves span skeletons, but tombstoned blobs render `[redacted: forgotten_source]`
      const tl = app.traceQueries.getTimeline(traceId, { includePayloads: true });
      expect(tl).not.toBeNull();
      expect(tl!.spans.length).toBeGreaterThan(0);
      const manifestBlob = tl!.blobs.find((b) => b.role === "context_manifest");
      expect(manifestBlob?.tombstoned).toBe(true);
      expect(manifestBlob?.payload).toBe("[redacted: forgotten_source]");

      // 2) Non-sensitive static `wire_instructions` & `wire_tools` blobs are NOT falsely tombstoned!
      const staticInstr = tl!.blobs.find((b) => b.role === "wire_instructions");
      const staticTools = tl!.blobs.find((b) => b.role === "wire_tools");
      expect(staticInstr?.tombstoned).toBe(false);
      expect(staticTools?.tombstoned).toBe(false);

      // 3) Live .acp.ndjson deleted; replay export scrubbed while keeping unrelated entry
      expect(fs.existsSync(liveRunFile)).toBe(false);
      for (const file of [exportPath, legacyPath]) {
        const remaining = fs.readFileSync(file, "utf8").trim().split("\n");
        expect(remaining).toEqual([JSON.stringify({ sourceTraceId: "tr_keep_other", summary: "unrelated fixture" })]);
      }

      // 4) audit.jsonl contains zero forgotten text / ruleId and only public count-only `cognition.forgotten_t5`
      const auditText = fs.readFileSync(app.db.auditPath, "utf8");
      expect(auditText).not.toContain("FORGET_ME_OMEGA_991");
      expect(auditText).not.toContain(ruleId);
      expect(auditText).toContain("cognition.forgotten_t5");

      // 5) Portable tombstones.jsonl persisted on disk
      const diskTombs = app.traceStore.readTombstonesFromDisk();
      expect(diskTombs.some((t) => t.scopeKind === "item" && t.scopeValue === ruleId)).toBe(true);
      void turnResult;
    } finally {
      app.shutdown();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("6. T6 Old Backup Restore enforces tombstone union + path safety + orphaned_after_restore & TTL GC preserves fixtures/fingerprints/tombstones", async () => {
    const dataDir = makeTempDir("alcor-p1-t6-gc-");
    const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--port", "0"]), {
      provider: new MockModelProvider(),
      secretStore: new LocalFileSecretStore(dataDir),
      disableBackgroundTimers: true,
    });
    try {
      const session = app.db.getOrCreatePrimaryBotSession();
      const ruleRes = app.cognitiveIndex.upsertRuleAndSync({
        key: "resurrection_test_rule",
        body: "绝对不可在旧备份恢复后复活 RESURRECT_TOKEN_777",
        scope: {},
        visibility: { kind: "global" },
      });
      const ruleId = ruleRes.ok ? ruleRes.document.id : "";
      app.db.appendAuditEvent({
        eventType: "custom.pre_backup",
        sessionId: session.id,
        actor: "system",
        dataClass: "personal",
        payload: { ruleId, marker: "RESURRECT_TOKEN_777" },
      });

      // Take T6 Manifest Backup BEFORE forgetting
      const backup = app.forgetAndBackup.createManifestBackup("pre_forget_p1");

      // Post-backup turn (so its message won't exist after restoring the older backup -> orphaned_after_restore)
      const postBackupTurn = app.runtime.sendMessage({
        sessionId: session.id,
        content: "备份之后的一条新消息",
        userAuthored: true,
      });
      await postBackupTurn.completion;

      // Forget the rule AFTER the backup
      app.forgetAndBackup.forget({ itemId: ruleId, matchText: "RESURRECT_TOKEN_777", reason: "post_backup_forget" });

      // Test T6 Path Safety: tamper a copy of backup manifest with `../escape.txt` traversal -> MUST reject
      const badBackupDir = path.join(app.db.backupsDir, "manifest-malicious-traversal");
      fs.mkdirSync(badBackupDir, { recursive: true });
      fs.writeFileSync(
        path.join(badBackupDir, "manifest.json"),
        JSON.stringify({ version: 1, createdAt: new Date().toISOString(), reason: "bad", files: [{ relPath: "../state.json", sha256: "00", sizeBytes: 1 }] }),
        "utf8",
      );
      const badRestore = app.forgetAndBackup.restoreFromManifestBackup(badBackupDir);
      expect(badRestore.ok).toBe(false);
      expect(badRestore.corruptedFiles).toContain("../state.json");

      // Restore the valid pre-forget backup -> forgotten rule MUST NOT resurrect in vault, index, audit.jsonl, or trace!
      const restored = app.forgetAndBackup.restoreFromManifestBackup(backup.snapshotDir);
      expect(restored.ok).toBe(true);
      expect(restored.restorePaused).toBe(true);
      expect(restored.scrubbedRevokedFiles).toBeGreaterThanOrEqual(1);
      expect(restored.scrubbedAuditEvents ?? 0).toBeGreaterThanOrEqual(1);
      expect(restored.orphanedTracesAfterRestore ?? 0).toBeGreaterThanOrEqual(1);

      expect(app.cognitiveIndex.getItem(ruleId)).toBeNull();
      expect(app.cognitiveIndex.vault.readDocumentById(ruleId)).toBeNull();
      const restoredAudit = fs.readFileSync(app.db.auditPath, "utf8");
      expect(restoredAudit).not.toContain(ruleId);
      const postTl = app.traceQueries.getTimeline(postBackupTurn.traceId);
      expect(postTl?.run.status).toBe("orphaned_after_restore");

      // Test Mark-and-Sweep TTL GC: seed an old (>35d) trace, an expired regular large blob, and an expired fixture-referenced blob
      const oldTraceId = "tr_22222222-2222-4222-8222-222222222222";
      const oldDate = new Date(Date.now() - 40 * 86_400_000).toISOString();
      app.traceStore.startRun({ traceId: oldTraceId, rootKind: "user_turn", startedAt: oldDate });
      const oldSpan = app.traceStore.startSpan({ traceId: oldTraceId, kind: "turn", name: "turn.old", status: "ok", startedAt: oldDate, endedAt: oldDate });
      const expiredBlobHash = app.traceStore.putBlob({
        traceId: oldTraceId,
        spanId: oldSpan,
        role: "old_large",
        kind: "test_large",
        ttlHours: -24, // already expired
        payload: { big: "Z".repeat(25_000) },
      });
      const keptFixtureBlobHash = app.traceStore.putBlob({
        traceId: oldTraceId,
        spanId: oldSpan,
        role: "fixture_pinned",
        kind: "context_manifest",
        ttlHours: -24, // expired timestamp, but referenced by Alcor_Replay_Cases.jsonl!
        payload: { keep: "fixture_referenced_blob" },
      });
      expect(expiredBlobHash).toBeTruthy();
      expect(keptFixtureBlobHash).toBeTruthy();
      app.traceStore.flush();

      // Force `last_at` on oldTraceId back 40 days
      const tdb = app.traceStore.getReadableDb()!;
      tdb.query("UPDATE trace_runs SET root_at = ?, last_at = ? WHERE trace_id = ?").run(oldDate, oldDate, oldTraceId);

      // Reference `keptFixtureBlobHash` in `trace/exports/Alcor_Replay_Cases.jsonl`
      fs.mkdirSync(app.traceStore.exportsDir, { recursive: true });
      fs.writeFileSync(
        app.traceStore.replayExportPath,
        `${JSON.stringify({ fixtureVersion: 1, blobHashes: [keptFixtureBlobHash] })}\n`,
        "utf8",
      );

      // Dry-run GC via HTTP API
      const dryRes = await fetch(`${app.server.url}/api/traces/gc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: true, traceRetentionDays: 30 }),
      });
      expect(dryRes.status).toBe(200);
      const dryReport = ((await dryRes.json()) as { report: { dryRun: boolean; deletedRuns: number; deletedBlobs: number; preservedFixtureBlobs: number } }).report;
      expect(dryReport.dryRun).toBe(true);
      expect(dryReport.deletedRuns).toBeGreaterThanOrEqual(1);
      expect(dryReport.deletedBlobs).toBeGreaterThanOrEqual(1);
      expect(dryReport.preservedFixtureBlobs).toBeGreaterThanOrEqual(1);

      // Apply GC via HTTP API
      const applyRes = await fetch(`${app.server.url}/api/traces/gc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: false, traceRetentionDays: 30 }),
      });
      expect(applyRes.status).toBe(200);
      const applyReport = ((await applyRes.json()) as { report: { deletedRuns: number; deletedBlobs: number; preservedFixtureBlobs: number; incrementalVacuumRan: boolean } }).report;
      expect(applyReport.deletedRuns).toBeGreaterThanOrEqual(1);
      expect(applyReport.deletedBlobs).toBeGreaterThanOrEqual(1);
      expect(applyReport.preservedFixtureBlobs).toBeGreaterThanOrEqual(1);
      expect(applyReport.incrementalVacuumRan).toBe(true);

      // Verify expired blob deleted, fixture blob preserved, and fingerprints + tombstones NEVER deleted!
      expect(app.traceStore.readBlobPayload(expiredBlobHash!)).toBeNull();
      expect(app.traceStore.readBlobPayload(keptFixtureBlobHash!)).not.toBeNull();
      expect(app.traceQueries.listFingerprints(10).length).toBeGreaterThanOrEqual(1);
      const tombCount = tdb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM trace_tombstones").get()?.c ?? 0;
      expect(tombCount).toBeGreaterThanOrEqual(1);

      // Verify `bun run trace gc --dry-run --json` CLI works cleanly
      const cli = spawnSync("bun", ["run", "scripts/trace.ts", "gc", "--dry-run", "--json", "--data-dir", dataDir], {
        cwd: path.resolve(import.meta.dir, ".."),
        encoding: "utf8",
      });
      expect(cli.status).toBe(0);
      const parsedCli = JSON.parse(cli.stdout) as { dryRun: boolean };
      expect(parsedCli.dryRun).toBe(true);
    } finally {
      app.shutdown();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("7. Review regressions: P0-1 wire messageId alignment under scope filtering, P1-8 suppressed manifest taint, P1-9 backup trace/tombstones.jsonl", async () => {
    const dataDir = makeTempDir("alcor-p1-review-a-");
    const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--port", "0"]), {
      provider: new MockModelProvider(),
      secretStore: new LocalFileSecretStore(dataDir),
      disableHttpServer: true,
      disableBackgroundTimers: true,
      debugWireCapture: "24h",
    });
    try {
      const session = app.db.getOrCreatePrimaryBotSession();

      // P0-1: Seed one personal message followed by one public message, then invoke gateway under `public_only` scope.
      // Previously `wireMessageIds` indexed by pre-filter array position would assign `personalMsg.id` to `publicMsg`!
      const personalMsg = app.db.insertMessage({
        sessionId: session.id,
        role: "user",
        content: "PRIVATE_P01_SECRET_NOTE",
        status: "committed",
        dataClass: "personal",
      });
      const publicMsg = app.db.insertMessage({
        sessionId: session.id,
        role: "user",
        content: "PUBLIC_P01_HELLO_WORLD",
        status: "committed",
        dataClass: "public",
      });
      app.gateway.setSlotScope("utility", "public_only");
      const { traceId: scopeTraceId } = app.traceStore.startRun({ rootKind: "user_turn", sessionId: session.id });
      for await (const _chunk of app.gateway.streamModel({
        sessionId: session.id,
        traceId: scopeTraceId,
        roleSlot: "utility",
        instructions: "Static public system prompt",
        messages: [
          { role: "user", content: personalMsg.content, dataClass: "personal", messageId: personalMsg.id },
          { role: "user", content: publicMsg.content, dataClass: "public", messageId: publicMsg.id },
        ],
        maxOutputTokens: 128,
        metadata: { captureWireOnSuccess: true },
      })) { /* consume */ }
      app.traceStore.finishRun(scopeTraceId, "ok");

      const scopeTl = app.traceQueries.getTimeline(scopeTraceId, { includePayloads: true });
      const msgBlobs = scopeTl!.blobs.filter((b) => b.role === "wire_message_component");
      expect(msgBlobs.length).toBe(1);
      const capturedPayload = (msgBlobs[0]!.payload as { data: { messageId: string | null; content: string } }).data;
      expect(capturedPayload.messageId).toBe(publicMsg.id);
      expect(capturedPayload.content).toContain("PUBLIC_P01_HELLO_WORLD");

      // Forgetting the filtered-out personalMsg MUST NOT tombstone publicMsg's wire component; forgetting publicMsg MUST tombstone it!
      app.traceStore.forgetByTombstone({ messageIds: [personalMsg.id], reason: "forget_personal_only" });
      expect(app.traceStore.readBlobPayload(msgBlobs[0]!.blobHash)).not.toBeNull();
      app.traceStore.forgetByTombstone({ messageIds: [publicMsg.id], reason: "forget_public_msg" });
      expect(app.traceStore.readBlobPayload(msgBlobs[0]!.blobHash)).toBeNull();

      // P1-8: Suppressed memory & excluded rule candidates in ContextManifest MUST register `trace_blob_refs` taint!
      const { traceId: manTraceId } = app.traceStore.startRun({ rootKind: "user_turn", sessionId: session.id });
      const parentSpan = app.traceStore.startSpan({ traceId: manTraceId, kind: "turn", name: "turn.suppressed_taint", sessionId: session.id });
      const manifestRec = app.traceStore.recordContextManifest({
        traceId: manTraceId,
        parentSpanId: parentSpan,
        sessionId: session.id,
        messageId: publicMsg.id,
        manifest: {
          schemaVersion: 1,
          stepIndex: 1,
          instructions: { contentHash: "abc", protocolHash: "def", identityHashes: {}, tokenEstimate: 10 },
          history: { windowAnchorMessageId: null, compactionCutoffMessageId: null, messageIds: [], excludedMessageCount: 0, excludedReasons: {}, itemOrderHash: "h", currentTurnItemStart: 0 },
          memoryCandidates: [
            { id: "wiki_suppressed_secret_1", source: "cognitive_wiki", kind: "fact", version: 2, contentHash: "hhh1", score: 0.2, rank: 1, decision: "suppressed", reason: "low_score", dataClass: "personal" },
          ],
          rules: [
            { id: "rule_excluded_secret_1", ruleKey: "style.tone", version: 1, contentHash: "hhh2", decision: "excluded", reason: "scope_mismatch", dataClass: "personal" },
          ],
          dynamicBlocks: [],
          tools: [],
          tokenEstimate: { instructions: 10, tools: 0, items: 5, total: 15 },
          egress: { scope: "full_trust", dataClass: "personal", allowRestricted: false, trustedConversation: true },
          wireInputHash: "wire_hash_suppressed",
        },
      });
      expect(manifestRec.blobHash).toBeTruthy();
      app.traceStore.flush();
      expect(app.traceStore.readBlobPayload(manifestRec.blobHash!)).not.toBeNull();
      app.traceStore.forgetByTombstone({ itemIds: ["wiki_suppressed_secret_1"], reason: "forget_suppressed_memory" });
      expect(app.traceStore.readBlobPayload(manifestRec.blobHash!)).toBeNull();

      // P1-9: T6 `createManifestBackup()` MUST copy `trace/tombstones.jsonl` into the snapshot manifest!
      const backup = app.forgetAndBackup.createManifestBackup("with_trace_tombstones");
      const backupTombPath = path.join(backup.snapshotDir, "trace", "tombstones.jsonl");
      expect(fs.existsSync(backupTombPath)).toBe(true);
      const manifestJson = JSON.parse(fs.readFileSync(backup.manifestPath, "utf8")) as { files: Array<{ relPath: string }> };
      expect(manifestJson.files.some((f) => f.relPath === "trace/tombstones.jsonl")).toBe(true);
      // Verify trace.sqlite and trace/blobs/ are NOT copied into T6 backup
      expect(manifestJson.files.some((f) => f.relPath.includes("trace.sqlite") || f.relPath.startsWith("trace/blobs"))).toBe(false);
    } finally {
      await app.shutdownGracefully(500);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("8. Review regressions: P1-1 spool quarantine, P1-4 GC stale runs, P1-5 multi-hop DAG cycle, P2-1 degraded recovery", async () => {
    const dataDir = makeTempDir("alcor-p1-review-b-");
    try {
      // P1-1: Pre-seed a spool file containing 1 valid op and 1 corrupt truncated line -> valid op replays, corrupt line is quarantined into `.corrupt`!
      const spoolDayDir = path.join(dataDir, "trace", "spool", "2026-12-18");
      fs.mkdirSync(spoolDayDir, { recursive: true });
      const spoolFile = path.join(spoolDayDir, "events-001.jsonl");
      const replayedTraceId = "tr_33333333-3333-4333-8333-333333333333";
      const validOp = {
        priority: "critical",
        kind: "start_run",
        run: { traceId: replayedTraceId, rootKind: "user_turn", fingerprintId: null, at: new Date().toISOString() },
      };
      fs.writeFileSync(spoolFile, `${JSON.stringify(validOp)}\n{"kind":"start_run","broken_truncated_json\n`, "utf8");

      const store = new TraceStore({ dataDir });
      try {
        expect(fs.existsSync(spoolFile)).toBe(false);
        expect(fs.existsSync(`${spoolFile}.corrupt`)).toBe(true);
        expect(fs.readFileSync(`${spoolFile}.corrupt`, "utf8")).toContain("broken_truncated_json");
        const rdb = store.getReadableDb()!;
        expect(rdb.query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM trace_runs WHERE trace_id = ?").get(replayedTraceId)?.c).toBe(1);

        // P1-5: Multi-hop DAG cycle detection (A -> B -> C -> A rejected even before flush!)
        const tA = "tr_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const tB = "tr_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        const tC = "tr_cccccccc-cccc-4ccc-8ccc-cccccccccccc";
        expect(store.addLink({ fromTraceId: tA, toTraceId: tB, relation: "task_followup" })).toBe(true);
        expect(store.addLink({ fromTraceId: tB, toTraceId: tC, relation: "task_followup" })).toBe(true);
        // Unflushed 3-hop cycle MUST be rejected immediately
        expect(store.addLink({ fromTraceId: tC, toTraceId: tA, relation: "task_followup" })).toBe(false);
        store.flush();
        // Persisted 3-hop cycle MUST also be rejected
        expect(store.addLink({ fromTraceId: tC, toTraceId: tA, relation: "retry_of" })).toBe(false);

        // P1-4: GC cleans expired `.acp.ndjson` in `trace/runs/` while preserving fresh ones
        const staleDir = path.join(store.runsDir, "tr_44444444-4444-4444-8444-444444444444");
        fs.mkdirSync(staleDir, { recursive: true });
        const staleRunFile = path.join(staleDir, "att_stale.acp.ndjson");
        fs.writeFileSync(staleRunFile, '{"seq":1}\n', "utf8");
        const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
        fs.utimesSync(staleRunFile, tenDaysAgo, tenDaysAgo);

        const freshDir = path.join(store.runsDir, "tr_55555555-5555-4555-8555-555555555555");
        fs.mkdirSync(freshDir, { recursive: true });
        const freshRunFile = path.join(freshDir, "att_fresh.acp.ndjson");
        fs.writeFileSync(freshRunFile, '{"seq":1}\n', "utf8");

        const gcDry = store.runGc({ dryRun: true, acpRetentionDays: 7 });
        expect(gcDry.deletedRunFiles).toBe(1);
        expect(fs.existsSync(staleRunFile)).toBe(true);

        const gcApply = store.runGc({ dryRun: false, acpRetentionDays: 7 });
        expect(gcApply.deletedRunFiles).toBe(1);
        expect(fs.existsSync(staleRunFile)).toBe(false);
        expect(fs.existsSync(freshRunFile)).toBe(true);
      } finally {
        store.close();
      }

      // P2-1: Corrupt sidecar recovers and clears `degraded = false` once healthy batch commits, while keeping `lastDegradedReason`!
      fs.writeFileSync(path.join(dataDir, "trace", "trace.sqlite"), "NOT_A_VALID_SQLITE_DB_HEADER", "utf8");
      const recoveredStore = new TraceStore({ dataDir });
      try {
        const recoveredRun = recoveredStore.startRun({ rootKind: "user_turn" });
        recoveredStore.finishRun(recoveredRun.traceId, "ok");
        recoveredStore.flush();
        const health = recoveredStore.getHealth();
        expect(health.ok).toBe(true);
        expect(health.degraded).toBe(false);
        expect(health.reason).toBeNull();
        expect(health.lastDegradedReason).toBeTruthy();
        expect(health.lastDegradedAt).toBeTruthy();
      } finally {
        recoveredStore.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("9. Review regressions: P1-2/P1-3 ACP crash-safe archive & tail preservation, P1-7 handoff error span closure, P1-10 mid-stream error headers", async () => {
    const dataDir = makeTempDir("alcor-p1-review-c-");
    try {
      // P1-3: `compactNdjsonForArchive()` preserves head + critical middle + tail frames when > maxBytes!
      const headFrame = JSON.stringify({ seq: 1, at: "2026-12-18T00:00:00Z", direction: "meta", rpcId: null, method: "attempt/start", eventKind: "attempt_start", payloadHash: "a", payload: { ok: true } });
      const midCritical = JSON.stringify({ seq: 50, at: "2026-12-18T00:01:00Z", direction: "inbound", rpcId: 9, method: "session/request_permission", eventKind: "permission_request", payloadHash: "b", payload: { important: "MID_PERM_MARKER" } });
      const tailFrame = JSON.stringify({ seq: 999, at: "2026-12-18T00:05:00Z", direction: "meta", rpcId: null, method: "attempt/finish", eventKind: "attempt_finish", payloadHash: "c", payload: { status: "ok", marker: "TAIL_FINISH_MARKER" } });
      const fillerLines = Array.from({ length: 120 }, (_, i) =>
        JSON.stringify({ seq: i + 2, at: "2026-12-18T00:00:01Z", direction: "inbound", rpcId: null, method: "session/update", eventKind: "agent_delta_batch", payloadHash: "x", payload: { filler: "F".repeat(300) } }),
      );
      const hugeNdjson = [headFrame, ...fillerLines.slice(0, 60), midCritical, ...fillerLines.slice(60), tailFrame].join("\n") + "\n";
      const compacted = compactNdjsonForArchive(hugeNdjson, 8_192);
      expect(Buffer.byteLength(compacted, "utf8")).toBeLessThanOrEqual(8_192);
      expect(compacted).toContain("attempt_start");
      expect(compacted).toContain("MID_PERM_MARKER");
      expect(compacted).toContain("TAIL_FINISH_MARKER");
      expect(compacted).toContain('"truncated":true');

      // P1-2: If sidecar is closed/uncommitted during `finalize()`, `.acp.ndjson` MUST stay on disk, and startup recovery archives it cleanly!
      const store1 = new TraceStore({ dataDir });
      const trId = "tr_66666666-6666-4666-8666-666666666666";
      const spId = store1.startSpan({ traceId: trId, kind: "acp_execute", name: "acp.test" });
      const recorder = new AcpFrameRecorder({
        traceStore: store1,
        traceId: trId,
        spanId: spId,
        workSessionId: "sess_w1",
        attemptId: "att_crash_safe_1",
        agentId: "agy",
      });
      recorder.record({ direction: "outbound", rpcId: 1, method: "session/prompt", payload: { prompt: "keep me safe" } });
      store1.close(); // simulate sidecar unavailable during finalize
      recorder.finalize({ status: "ok", stopReason: "end_turn" });
      // Live `.acp.ndjson` MUST remain on disk because SQLite commit did NOT happen!
      expect(fs.existsSync(recorder.filePath)).toBe(true);

      const store2 = new TraceStore({ dataDir });
      try {
        const late = recoverOrphanedAcpRuns(store2);
        expect(late.recovered).toBe(1);
        expect(fs.existsSync(recorder.filePath)).toBe(false);
        expect(store2.hasPersistedBlobForSource("work_attempt", "att_crash_safe_1", "acp_frames")).toBe(true);
      } finally {
        store2.close();
      }

      // P1-10: Mid-stream SSE error in OpenAIResponsesProvider preserves initial HTTP `x-request-id` & `responseHeaders`!
      const sseStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"server_error","message":"boom mid-stream"}}}\n\n'));
          controller.close();
        },
      });
      const oaiProvider = new OpenAIResponsesProvider({
        apiKey: "sk-test-123456789012345678901234",
        model: "gpt-4.1",
        maxRetries: 0,
        fetchImpl: (async () =>
          new Response(sseStream, {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "x-request-id": "req_midstream_sse_777",
              "openai-processing-ms": "42",
            },
          })) as unknown as typeof fetch,
      });
      let caughtErr: Record<string, unknown> | null = null;
      try {
        for await (const _chunk of oaiProvider.stream({
          instructions: "test",
          messages: [{ role: "user", content: "hi" }],
          maxOutputTokens: 64,
        })) { /* consume */ }
      } catch (err) {
        caughtErr = err as Record<string, unknown>;
      }
      expect(caughtErr).not.toBeNull();
      expect(caughtErr!.providerRequestId).toBe("req_midstream_sse_777");
      expect((caughtErr!.responseHeaders as Record<string, string>)["openai-processing-ms"]).toBe("42");
      const directStreamErr = providerStreamError("anthropic", { type: "overloaded_error" }, { providerRequestId: "req_anth_888", responseHeaders: { "anthropic-request-id": "req_anth_888" } }) as unknown as Record<string, unknown>;
      expect(directStreamErr.providerRequestId).toBe("req_anth_888");

      // P1-7: When `digestForParent()` model call throws, `work_handoff` span & run MUST finish as `error` (never stuck `running`)!
      const appDir = makeTempDir("alcor-p1-handoff-err-");
      let callCount = 0;
      const failHandoffProvider: ModelProvider = {
        name: "mock-fail-handoff",
        model: "mock-1",
        isMock: true,
        async *stream(req) {
          callCount += 1;
          if (req.instructions.includes("[WORKER RESULT HANDOFF]")) {
            throw new Error("simulated handoff provider failure");
          }
          yield {
            type: "completed",
            text: "worker task output ready",
            usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 },
            finishReason: "stop",
          } satisfies ModelStreamChunk;
        },
      };
      const app = bootstrapAssistant(loadConfig(["--data-dir", appDir, "--port", "0"]), {
        provider: failHandoffProvider,
        disableBackgroundTimers: true,
        disableHttpServer: true,
      });
      try {
        const mainSession = app.db.getOrCreatePrimaryBotSession();
        const spawned = app.workSessions.spawnWorkSession({
          parentSessionId: mainSession.id,
          title: "Handoff Error Closure Test",
          goal: "Finish worker output then trigger handoff error",
        });
        await spawned.completion;
        await app.workSessions.waitForDelivery(spawned.workSession.id);
        expect(callCount).toBeGreaterThanOrEqual(2);
        const handoffRuns = app.traceQueries.findTraces({ taskId: spawned.workSession.id, limit: 10 }).filter((t) => t.rootKind === "work_handoff");
        expect(handoffRuns.length).toBe(1);
        expect(handoffRuns[0]!.status).toBe("error");
        const handoffTl = app.traceQueries.getTimeline(handoffRuns[0]!.traceId);
        const handoffSpan = handoffTl!.spans.find((s) => s.kind === "work_handoff");
        expect(handoffSpan).toBeDefined();
        expect(handoffSpan!.status).toBe("error");
        expect(handoffSpan!.errorCode).toBe("work_handoff_model_error");
        expect(handoffSpan!.endedAt).toBeTruthy();
      } finally {
        await app.shutdownGracefully(500);
        fs.rmSync(appDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
