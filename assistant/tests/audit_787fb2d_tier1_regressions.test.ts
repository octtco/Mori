import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compactConversation } from "../src/agent/core/rolling_context.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import type { ModelConversationItem, ModelProvider, ModelStreamChunk, ModelStreamRequest } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `alcor-tier1-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dataDir: string) {
  return {
    ...loadConfig([], {}),
    dataDir,
    migrationsDir: MIGRATIONS_DIR,
    providerMode: "mock" as const,
    port: 0,
  };
}

function makeProvider(
  name: string,
  model: string,
  handler: (req: ModelStreamRequest) => AsyncGenerator<ModelStreamChunk>,
): ModelProvider {
  return { name, model, isMock: false, stream: handler };
}

async function* replyChunk(text: string, finishReason = "stop"): AsyncGenerator<ModelStreamChunk> {
  yield { type: "delta", text };
  yield {
    type: "completed",
    text,
    finishReason,
    usage: { inputTokens: 80, cachedTokens: 0, outputTokens: 20, estimatedCostUsd: 0.0003 },
  };
}

async function callApi(
  app: BootstrappedAssistant<null>,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const url = new URL(`http://127.0.0.1:3789${urlPath}`);
  const req = new Request(url.toString(), {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleApiRequest(req, url, {
    db: app.db,
    backupService: app.backupService,
    credBroker: app.credBroker,
    gateway: app.gateway,
    toolGateway: app.toolGateway,
    workspace: app.workspace,
    browserAdapter: app.browserAdapter,
    runtime: app.runtime,
    workSessions: app.workSessions,
    orchestrator: app.orchestrator,
    memoryStore: app.memoryStore,
    cognitiveIndex: app.cognitiveIndex,
    feedbackLedger: app.feedbackLedger,
    learningWorker: app.learningWorker,
    recoveryWatchdog: app.recoveryWatchdog,
    forgetAndBackup: app.forgetAndBackup,
    multiDeviceSync: app.multiDeviceSync,
    objectRegistry: app.objectRegistry,
    executorRouter: app.executorRouter,
    identity: app.identity,
    modelSettings: app.modelSettings,
    sideChats: app.sideChats,
    notifications: app.notifications,
    routines: app.routines,
    getConnectionSettings: () => ({
      storeKind: "local_file",
      provider: app.gateway.getProviderInfo(),
      openai: { present: false, source: "none", maskedPreview: null, model: "mock", baseUrl: "http://localhost" },
    }),
    updateConnectionSettings: () => { throw new Error("unused"); },
    clearConnectionSecret: () => { throw new Error("unused"); },
    recoveryReport: app.recoveryReport,
    startedAt: new Date().toISOString(),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

function writeFakePermissionAcp(scriptPath: string): void {
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const marker = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activePromptId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === "perm_1" && (msg.result || msg.error)) {
    if (marker) fs.writeFileSync(marker, JSON.stringify(msg), "utf8");
    if (activePromptId !== null) {
      send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
      activePromptId = null;
    }
    return;
  }
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_tier1" } });
  if (msg.method === "session/set_mode" || msg.method === "session/set_config_option") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  if (msg.method === "session/prompt") {
    activePromptId = msg.id;
    return send({
      jsonrpc: "2.0", id: "perm_1", method: "session/request_permission",
      params: {
        sessionId: "acp_tier1",
        toolCall: { toolCallId: "tc_1", title: "敏感命令执行", kind: "execute" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
  }
});
`,
    { mode: 0o755 },
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Audit 787fb2d Tier-1 regressions (S01 / S04 / S05 / S06 / S07 / S08)", () => {
  test("S01: canonicalizes ./private, padded, case-variant & list paths into restricted dataClass and blocks V05 egress", async () => {
    const dir = makeTempDir("s01");
    let step = 0;
    let leakedToModel = false;
    const provider = makeProvider("cloud", "cloud-1", async function* (req) {
      step += 1;
      if (step === 1) {
        yield {
          type: "completed",
          text: "",
          finishReason: "tool_calls",
          toolCalls: [{ callId: "tc_1", name: "workspace_read", argumentsJson: JSON.stringify({ action: "read", path: "./private/tax.txt" }) }],
          usage: { inputTokens: 60, cachedTokens: 0, outputTokens: 15, estimatedCostUsd: 0.0002 },
        };
        return;
      }
      if (JSON.stringify(req.items ?? req.messages).includes("SECRET_TAX_42")) leakedToModel = true;
      yield* replyChunk("已读取");
    });

    const app = bootstrapAssistant(makeConfig(dir), { disableHttpServer: true, disableBackgroundTimers: true, provider });
    try {
      app.workspace.writeFile("private/tax.txt", "SECRET_TAX_42");
      app.workspace.writeFile("notes/private_summary.md", "Normal note");
      const main = app.db.getOrCreatePrimaryBotSession();

      const rCanonical = await app.toolGateway.invoke("workspace_read", { action: "read", path: "private/tax.txt" }, { sessionId: main.id, channel: "native", contextDataClasses: ["personal"] });
      const rDotSlash = await app.toolGateway.invoke("workspace_read", { action: "read", path: "./private/tax.txt" }, { sessionId: main.id, channel: "native", contextDataClasses: ["personal"] });
      const rSpaces = await app.toolGateway.invoke("workspace_read", { action: "read", path: "  private/tax.txt  " }, { sessionId: main.id, channel: "native", contextDataClasses: ["personal"] });
      const rListPrivate = await app.toolGateway.invoke("workspace_read", { action: "list", dir: "./private" }, { sessionId: main.id, channel: "native", contextDataClasses: ["personal"] });
      const rNormal = await app.toolGateway.invoke("workspace_read", { action: "read", path: "./notes/private_summary.md" }, { sessionId: main.id, channel: "native", contextDataClasses: ["personal"] });
      const wDotSlash = await app.toolGateway.invoke("workspace_write", { action: "write", path: "./Private/other.txt", content: "v1" }, { sessionId: main.id, channel: "native", contextDataClasses: ["personal"] });

      expect(rCanonical.execution.dataClass).toBe("restricted");
      expect(rDotSlash.execution.dataClass).toBe("restricted");
      expect(rSpaces.execution.dataClass).toBe("restricted");
      expect(rListPrivate.execution.dataClass).toBe("restricted");
      expect(wDotSlash.execution.dataClass).toBe("restricted");
      expect(rNormal.execution.dataClass).toBe("personal");

      const turn = await app.runtime.sendMessage({
        sessionId: main.id, content: "帮我读文件", userAuthored: true, allowRestrictedModelEgress: false,
      }).completion;
      expect(leakedToModel).toBe(false);
      expect(turn.error).toContain("restricted");
    } finally {
      app.shutdown();
    }
  });

  test("S04: watchdog expiry unblocks waiting ACP subprocess and inbox approve rejects expired/stale ACP approvals", async () => {
    const dir = makeTempDir("s04");
    const fakeAcp = path.join(dir, "fake_acp.mjs");
    writeFakePermissionAcp(fakeAcp);

    // Sub-case A: Watchdog expiry notifies AcpExecutor & unblocks subprocess
    const markerA = path.join(dir, "marker_a.json");
    const appA = bootstrapAssistant(makeConfig(path.join(dir, "a")), { disableHttpServer: true, disableBackgroundTimers: true });
    try {
      appA.executorRouter.updateSettings({
        codingExecutor: "acp", acpAgentId: "custom", acpBinaryPath: process.execPath,
        acpCustomArgs: `"${fakeAcp}" "${markerA}"`, acpSandbox: false, acpWorktreeIsolation: false, acpTimeoutSec: 30,
      });
      const mainA = appA.db.getOrCreatePrimaryBotSession();
      const { workSession } = appA.workSessions.spawnWorkSession({
        backgroundApprovalPolicy: "wait",
        parentSessionId: mainA.id, title: "Watchdog ACP", goal: "run", profile: "coding", executor: "custom", acpAgentId: "custom", cwd: appA.workspace.workspaceDir,
      });
      let aprId: string | null = null;
      for (let i = 0; i < 60 && !aprId; i += 1) {
        aprId = appA.toolGateway.ledger.listApprovals("pending").find((a) => Boolean(a.details?.acpPermission))?.id ?? null;
        if (!aprId) await Bun.sleep(40);
      }
      expect(aprId).toBeTruthy();

      await appA.recoveryWatchdog.runSweep(new Date(Date.now() + 2 * 60 * 60_000));
      await Bun.sleep(200);

      expect(appA.toolGateway.ledger.getApproval(aprId!)?.status).toBe("expired");
      expect(appA.acpExecutor.hasPendingPermission(aprId!)).toBe(false);
      expect(fs.existsSync(markerA)).toBe(true);
      const replyPayload = JSON.parse(fs.readFileSync(markerA, "utf8")) as { result?: { outcome?: { outcome?: string } } };
      expect(replyPayload.result?.outcome?.outcome).toBe("cancelled");
      appA.acpExecutor.cancel(workSession.id);
    } finally {
      await appA.acpExecutor.dispose();
      appA.shutdown();
    }

    // Sub-case B: Expired ACP approval is rejected with HTTP 409 and cancelled instead of approved
    const markerB = path.join(dir, "marker_b.json");
    const appB = bootstrapAssistant(makeConfig(path.join(dir, "b")), { disableHttpServer: true, disableBackgroundTimers: true });
    try {
      appB.executorRouter.updateSettings({
        codingExecutor: "acp", acpAgentId: "custom", acpBinaryPath: process.execPath,
        acpCustomArgs: `"${fakeAcp}" "${markerB}"`, acpSandbox: false, acpWorktreeIsolation: false, acpTimeoutSec: 30,
      });
      const mainB = appB.db.getOrCreatePrimaryBotSession();
      const { workSession } = appB.workSessions.spawnWorkSession({
        backgroundApprovalPolicy: "wait",
        parentSessionId: mainB.id, title: "Expired Approve ACP", goal: "run", profile: "coding", executor: "custom", acpAgentId: "custom", cwd: appB.workspace.workspaceDir,
      });
      let aprId: string | null = null;
      for (let i = 0; i < 60 && !aprId; i += 1) {
        aprId = appB.toolGateway.ledger.listApprovals("pending").find((a) => Boolean(a.details?.acpPermission))?.id ?? null;
        if (!aprId) await Bun.sleep(40);
      }
      expect(aprId).toBeTruthy();
      appB.db.raw.query("UPDATE approvals_executions SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 60_000).toISOString(), aprId!);

      const res = await callApi(appB, "POST", `/api/inbox/${aprId!}/approve`, {});
      await Bun.sleep(200);

      expect(res.status).toBe(409);
      expect(appB.toolGateway.ledger.getApproval(aprId!)?.status).toBe("expired");
      expect(appB.acpExecutor.hasPendingPermission(aprId!)).toBe(false);
      expect(fs.existsSync(markerB)).toBe(true);
      const replyPayload = JSON.parse(fs.readFileSync(markerB, "utf8")) as { result?: { outcome?: { outcome?: string } } };
      expect(replyPayload.result?.outcome?.outcome).toBe("cancelled");
      appB.acpExecutor.cancel(workSession.id);
    } finally {
      await appB.acpExecutor.dispose();
      appB.shutdown();
    }
  });

  test("S05: NotificationManager sends V04 non-sensitive Bark push immediately on pending ACP permission inbox.updated", async () => {
    const dir = makeTempDir("s05");
    const fakeAcp = path.join(dir, "fake_acp.mjs");
    writeFakePermissionAcp(fakeAcp);
    const pushes: Array<Record<string, unknown>> = [];

    const app = bootstrapAssistant(makeConfig(dir), {
      secretStore: new LocalFileSecretStore(dir),
      disableHttpServer: true,
      disableBackgroundTimers: true,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        if (init?.body) pushes.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ code: 200 }), { status: 200 });
      }) as typeof fetch,
    });
    try {
      app.notifications.updateSettings({
        enabled: true, serverUrl: "https://api.day.app", notifyOnApprovalRequired: true, deviceKey: "bark_key_test_123456",
      });
      app.executorRouter.updateSettings({
        codingExecutor: "acp", acpAgentId: "custom", acpBinaryPath: process.execPath,
        acpCustomArgs: `"${fakeAcp}"`, acpSandbox: false, acpWorktreeIsolation: false, acpTimeoutSec: 30,
      });
      const main = app.db.getOrCreatePrimaryBotSession();
      const { workSession } = app.workSessions.spawnWorkSession({
        parentSessionId: main.id, title: "ACP Bark Push", goal: "edit", profile: "coding", executor: "custom", acpAgentId: "custom", cwd: app.workspace.workspaceDir,
      });
      let aprId: string | null = null;
      for (let i = 0; i < 60 && !aprId; i += 1) {
        aprId = app.toolGateway.ledger.listApprovals("pending").find((a) => Boolean(a.details?.acpPermission))?.id ?? null;
        if (!aprId) await Bun.sleep(40);
      }
      expect(aprId).toBeTruthy();
      await Bun.sleep(150);

      expect(pushes.length).toBe(1);
      expect(pushes[0]!.title).toBe("Alcor · 待你确认");
      expect(pushes[0]!.url).toBe("personalagent://inbox");
      expect(JSON.stringify(pushes[0])).not.toContain("敏感命令执行");

      app.acpExecutor.cancel(workSession.id);
    } finally {
      await app.acpExecutor.dispose();
      app.shutdown();
    }
  });

  test("S06: Swift UI privacy-purge & empty correct routes execute full T5 forget scrubbing for rules and vault memories", async () => {
    const dir = makeTempDir("s06");
    const app = bootstrapAssistant(makeConfig(dir), { disableHttpServer: true, disableBackgroundTimers: true });
    try {
      const main = app.db.getOrCreatePrimaryBotSession();
      const msg1 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "规则1来源", status: "committed", dataClass: "personal" });
      const r1 = app.cognitiveIndex.upsertRuleAndSync({
        key: "r1", body: "用编号列表", scope: {}, visibility: { kind: "global" }, authority: "user_explicit", sourceRefs: [`message:${msg1.id}`],
      });
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;

      app.db.upsertSessionCompaction({ sessionId: main.id, cutoffMessageId: msg1.id, summaryText: `摘要引用 ${r1.document.id}`, dataClass: "personal", tokensBefore: 400, tokensAfter: 120 });
      const work = app.db.createSession({ kind: "work", title: "测试任务", channel: "work", dataClass: "personal", parentSessionId: main.id });
      const att1 = app.db.createWorkAttempt({ taskId: work.id, taskRevision: 1, ownerGeneration: 1, briefJson: JSON.stringify({ appliedRuleIds: [`${r1.document.id}@1`] }) });
      app.db.enqueueLearningEvent({
        eventType: "turn_learning_extract", idempotencyKey: `turn_learn:${msg1.id}`, sessionId: main.id,
        visibility: { kind: "global" }, sourceRefs: [`message:${msg1.id}`], payload: { userMessageId: msg1.id },
      });

      const purgeRes = await callApi(app, "DELETE", `/api/memories/${r1.document.id}/privacy-purge`);
      expect(purgeRes.status).toBe(200);
      expect(purgeRes.data.purged).toBe(true);
      expect(app.db.getSessionCompaction(main.id)).toBeNull();
      expect(app.db.getWorkAttempt(att1.id)?.briefJson).toBe("{}");
      expect(app.db.listLearningOutbox("pending").some((e) => e.sourceRefs.includes(`message:${msg1.id}`))).toBe(false);

      // Empty POST /api/memories/:id/correct on projected rule also runs T5 scrub
      const msg2 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "规则2来源", status: "committed", dataClass: "personal" });
      const r2 = app.cognitiveIndex.upsertRuleAndSync({
        key: "r2", body: "用表格", scope: {}, visibility: { kind: "global" }, authority: "user_explicit", sourceRefs: [`message:${msg2.id}`],
      });
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      const att2 = app.db.createWorkAttempt({ taskId: work.id, taskRevision: 2, ownerGeneration: 1, briefJson: JSON.stringify({ appliedRuleIds: [`${r2.document.id}@1`] }) });
      const corRes = await callApi(app, "POST", `/api/memories/${r2.document.id}/correct`, {});
      expect(corRes.status).toBe(200);
      expect(app.db.getWorkAttempt(att2.id)?.briefJson).toBe("{}");

      // Vault memory note privacy-purge also scrubs compaction & outbox via T5
      const msg3 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "笔记来源", status: "committed", dataClass: "personal" });
      const added = app.memoryStore.add({ kind: "fact", content: "用户养了一只橘猫叫团子", sourceRefs: [`message:${msg3.id}`] });
      expect(added.memory).toBeTruthy();
      const memId = added.memory!.id;
      app.db.upsertSessionCompaction({ sessionId: main.id, cutoffMessageId: msg3.id, summaryText: "提到用户养了一只橘猫叫团子", dataClass: "personal", tokensBefore: 300, tokensAfter: 80 });
      app.db.enqueueLearningEvent({
        eventType: "turn_learning_extract", idempotencyKey: `turn_learn:${msg3.id}`, sessionId: main.id,
        visibility: { kind: "global" }, sourceRefs: [`message:${msg3.id}`], payload: { userMessageId: msg3.id },
      });

      const memPurgeRes = await callApi(app, "DELETE", `/api/memories/${memId}/privacy-purge`);
      expect(memPurgeRes.status).toBe(200);
      expect(memPurgeRes.data.purged).toBe(true);
      expect(app.db.getSessionCompaction(main.id)).toBeNull();
      expect(app.db.listLearningOutbox("pending").some((e) => e.sourceRefs.includes(`message:${msg3.id}`))).toBe(false);
    } finally {
      app.shutdown();
    }
  });

  test("S07: manifest backup hashes routines.json, detects tampering, and reloads RoutineManager on restore", () => {
    const dir = makeTempDir("s07");
    const app = bootstrapAssistant(makeConfig(dir), { disableHttpServer: true, disableBackgroundTimers: true });
    try {
      const custom = app.routines.createRoutine({
        title: "每周复盘", goal: "整理周报", enabled: true, schedule: { kind: "weekly", weekday: 5, time: "18:00" }, dataClass: "personal",
      });
      const snap = app.forgetAndBackup.createManifestBackup("with_routines");
      const manifest = JSON.parse(fs.readFileSync(snap.manifestPath, "utf8")) as { files: Array<{ relPath: string }> };
      expect(manifest.files.some((f) => f.relPath === "routines.json")).toBe(true);

      // Delete after backup and verify full restore reloads disk + RAM
      app.routines.deleteRoutine(custom.id);
      expect(app.routines.listRoutines().some((r) => r.id === custom.id)).toBe(false);

      const restored = app.forgetAndBackup.restoreFromManifestBackup(snap.snapshotDir);
      expect(restored.ok).toBe(true);
      expect(restored.restorePaused).toBe(true);
      expect(app.routines.listRoutines().some((r) => r.id === custom.id)).toBe(true);
      expect(fs.readFileSync(path.join(dir, "routines.json"), "utf8")).toContain(custom.id);

      // Corrupting routines.json in snapshot fails manifest verification cleanly
      fs.appendFileSync(path.join(snap.snapshotDir, "routines.json"), "\n// tampered");
      const badRestore = app.forgetAndBackup.restoreFromManifestBackup(snap.snapshotDir);
      expect(badRestore.ok).toBe(false);
      expect(badRestore.corruptedFiles).toContain("routines.json");
    } finally {
      app.shutdown();
    }
  });

  test("S08: compactConversation and WorkSessionManager.digestForParent fall back when finishReason is truncated", async () => {
    const dir = makeTempDir("s08");
    const provider = makeProvider("trunc", "trunc-1", async function* (req) {
      if (req.instructions.includes("Summarize the supplied conversation")) {
        yield* replyChunk("Goal\n讨论到一半就被截断……", "length");
        return;
      }
      if (req.instructions.includes("[WORKER RESULT HANDOFF]")) {
        yield* replyChunk("总结到一半被截断……", "max_tokens");
        return;
      }
      yield* replyChunk("完整 Worker 输出：全部 5 项验收通过。");
    });

    const app = bootstrapAssistant(makeConfig(dir), { disableHttpServer: true, disableBackgroundTimers: true, provider });
    try {
      const main = app.db.getOrCreatePrimaryBotSession();
      const m1 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "X".repeat(360), status: "committed", dataClass: "personal" });
      const m2 = app.db.insertMessage({ sessionId: main.id, role: "assistant", content: "Y".repeat(360), status: "committed", dataClass: "personal" });
      const m3 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "继续", status: "committed", dataClass: "personal" });
      const items: ModelConversationItem[] = [
        { type: "message", role: "user", content: m1.content, dataClass: "personal" },
        { type: "message", role: "assistant", content: m2.content, dataClass: "personal" },
        { type: "message", role: "user", content: m3.content, dataClass: "personal" },
      ];
      const itemMessageIds = new Map<ModelConversationItem, string>([[items[0]!, m1.id], [items[1]!, m2.id], [items[2]!, m3.id]]);
      const comp = await compactConversation({
        db: app.db, gateway: app.gateway,
        request: { sessionId: main.id, roleSlot: "companion", instructions: "", messages: [], maxOutputTokens: 500, metadata: {} },
        items, itemMessageIds, currentUserId: m3.id, checkpoint: null, keepRecentTokens: 10, trigger: "threshold", canPersist: () => true,
      });
      expect(comp).not.toBeNull();
      expect(comp!.event.source).toBe("fallback");
      expect(comp!.checkpoint.summaryText).not.toContain("讨论到一半就被截断");

      const { completion } = app.workSessions.spawnWorkSession({
        parentSessionId: main.id, title: "截断汇报验证", goal: "输出完整报告", profile: "general",
      });
      await completion;
      await app.workSessions.flushPendingDeliveries();
      const digestMsg = app.db.listMessages(main.id).reverse().find((m) => Boolean(m.metadata.workerDigest));
      const digestMeta = digestMsg?.metadata.workerDigest as { digestedByCompanion?: boolean } | undefined;
      expect(digestMeta?.digestedByCompanion).toBe(false);
      expect(digestMsg?.content).toContain("全部 5 项验收通过");
      expect(digestMsg?.content).not.toContain("总结到一半被截断");
    } finally {
      app.shutdown();
    }
  });
});
