import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CognitiveIndex } from "../src/agent/cognition/cognitive_index.ts";
import { FeedbackLedger } from "../src/agent/cognition/feedback_ledger.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import {
  evaluateFileScopeGuard,
  extractCanonicalChangedPaths,
  extractScopeConstraintsFromGoal,
  type WorkLiveProgress,
} from "../src/agent/execution/work_sessions.ts";
import type { TaskExecutionRequest, TaskExecutor } from "../src/agent/extensions/types.ts";
import { newSpanId, newTraceId, runWithTraceContext } from "../src/agent/observability/trace_context.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import { AcpCapabilityStore } from "../src/agent/orchestration/acp_capability_store.ts";
import type { DeviceNodeHub } from "../src/agent/orchestration/device_node_hub.ts";
import { AcpExecutor, normalizeAcpDiffPath, type AcpExecutorConfig, type AcpTaskExecutionResult } from "../src/agent/orchestration/executors/acp_executor.ts";
import { COMPANION_GROUNDING_PROTOCOL } from "../src/agent/identity/kernel_prompt.ts";
import {
  clearAcpProbeCache,
  probeAgentAsync,
  probeAgentsAsync,
} from "../src/agent/orchestration/executors/acp_registry.ts";
import { WorkExecutorRouter } from "../src/agent/orchestration/executors/executor_router.ts";
import { RemoteNodeExecutor } from "../src/agent/orchestration/executors/remote_node_executor.ts";
import { RecoveryWatchdog } from "../src/agent/orchestration/recovery_watchdog.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { cleanupWorktreeIsolation, inspectWorktreeChanges, prepareWorktreeIsolation } from "../src/kernel/process_control.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { RuntimeEvent } from "../src/types.ts";

const migrationsDir = path.resolve(import.meta.dir, "../migrations");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestApp(tmpDir: string, acpConfig?: AcpExecutorConfig) {
  const cfg = loadConfig(["--data-dir", tmpDir, "--port", "0", "--provider", "mock"], {});
  return bootstrapAssistant(cfg, {
    acpConfig,
    secretStore: new LocalFileSecretStore(tmpDir),
    disableHttpServer: true,
    disableBackgroundTimers: true,
  });
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout ?? "").trim();
}

/**
 * Mock ACP v1 server binary supporting hardening scenarios:
 * - `[STALL_SILENT]`: stays silent until cancelled
 * - `[WAIT_PERMISSION]`: sends `session/request_permission` and resolves only after approval
 * - `[EMIT_TOOLS_AND_COMMIT]`: emits ok + failed tool_call/tool_call_update frames and commits a file in cwd
 */
function createHardeningMockAcpBinary(
  dir: string,
  name = "mock-acp-hardening",
  options: { rejectConfig?: boolean } = {},
): string {
  const binPath = path.join(dir, name);
  const rejectConfigLiteral = options.rejectConfig === true ? "true" : "false";
  const script = `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import readline from "node:readline";

const REJECT_CONFIG = ${rejectConfigLiteral};

const args = process.argv.slice(2);
if (args.includes("--version")) {
  if (process.env.MOCK_SLOW_VERSION_MS) {
    await Bun.sleep(Number(process.env.MOCK_SLOW_VERSION_MS));
  }
  console.log("mock-acp 3.1.0");
  process.exit(0);
}
if (args[0] === "login" && args.includes("--status")) {
  if (process.env.MOCK_AUTH_FAIL === "1") {
    console.error("Not logged in");
    process.exit(1);
  }
  console.log("Logged in as hardening@example.com");
  process.exit(0);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let rpcId = 500;
const pendingReplies = new Map();
let sessionCwd = process.cwd();

const askClient = (method, params) => new Promise((resolve) => {
  const id = rpcId++;
  pendingReplies.set(String(id), resolve);
  send({ jsonrpc: "2.0", id, method, params });
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pendingReplies.get(String(msg.id));
    if (fn) {
      pendingReplies.delete(String(msg.id));
      fn(msg.result ?? msg.error ?? null);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Hardening Mock ACP", version: "3.1.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32602, message: "Invalid params: session not found on server" },
    });
    return;
  }

  if (msg.method === "session/new") {
    sessionCwd = msg.params?.cwd || process.cwd();
    const sid = "sess_hard_" + Math.random().toString(16).slice(2, 8);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/set_mode") {
    if (REJECT_CONFIG && msg.params.modeId !== "workspace-write") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "mode unsupported" } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    }
    return;
  }

  if (msg.method === "session/set_config_option") {
    if (REJECT_CONFIG) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "model option unsupported" } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    }
    return;
  }

  if (msg.method === "session/cancel") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const text = (msg.params?.prompt || []).map((p) => p.text || "").join("\\n");

    if (text.includes("[STALL_SILENT]")) {
      return;
    }

    if (text.includes("[WAIT_PERMISSION]")) {
      const perm = await askClient("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc_perm_1", title: "Run guarded command", kind: "execute" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      });
      const outcome = perm?.outcome?.outcome || "cancelled";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm_outcome=" + outcome } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: outcome === "selected" ? "end_turn" : "cancelled" } });
      return;
    }

    if (text.includes("[EMIT_TOOLS_AND_COMMIT]")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: "tc_read_1", title: "read_file", kind: "read", status: "in_progress" },
        },
      });
      await Bun.sleep(15);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc_read_1", title: "read_file", kind: "read", status: "completed" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: "tc_lint_2", title: "run_linter", kind: "execute", status: "in_progress" },
        },
      });
      await Bun.sleep(10);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc_lint_2", title: "run_linter", kind: "execute", status: "failed" },
        },
      });
      if (fs.existsSync(path.join(sessionCwd, ".git"))) {
        fs.writeFileSync(path.join(sessionCwd, "reused_change.txt"), "edited inside reused worktree\\n", "utf8");
        spawnSync("git", ["add", "reused_change.txt"], { cwd: sessionCwd });
        spawnSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "worktree edit"], { cwd: sessionCwd });
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tools_and_commit_done" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("[READ_OUTSIDE_AND_WRITE_CN]")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_read_skill",
            title: "Read file '/Users/lelele/.agents/skills/ego-browser/SKILL.md'",
            kind: "read",
            status: "completed",
            locations: [{ path: "/Users/lelele/.agents/skills/ego-browser/SKILL.md" }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_search_ext",
            title: "Search docs",
            kind: "search",
            status: "completed",
            locations: [{ path: "/etc/hosts" }],
          },
        },
      });
      const outRel = "设计灵感库/配色/美式海报-6OVwi19EptZ.md";
      const outAbs = path.join(sessionCwd, outRel);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, "# 美式海报配色\\n", "utf8");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_write_cn",
            name: "write_file",
            title: "Write palette note",
            kind: "edit",
            status: "completed",
            locations: [{ path: outAbs }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "saved:" + outAbs } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text.slice(0, 40) } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

describe("ACP Reliability, Async Probing, Health Routing, Live Progress & Scope Guard Hardening", () => {
  test("loadConfig defaults, caps and orders ACP idle thresholds in seconds", () => {
    const thresholds = (hard?: string, soft?: string) => {
      const config = loadConfig([], { ASSISTANT_ACP_HARD_STALL_SEC: hard, ASSISTANT_ACP_SOFT_STALL_SEC: soft });
      return [config.acpHardStallSec, config.acpSoftStallSec];
    };
    expect(thresholds()).toEqual([420, 180]);
    expect(thresholds("600", "400")).toEqual([600, 400]);
    expect(thresholds("121")).toEqual([121, 60]);
    expect(thresholds("0")).toEqual([0, 0]);
    expect(thresholds("0", "45")).toEqual([0, 45]);
    expect(thresholds("120", "0")).toEqual([120, 0]);
    expect(thresholds("1801")).toEqual([1800, 180]);
    expect(thresholds("0", "1801")).toEqual([0, 1800]);
    expect(thresholds("601", "601")).toEqual([601, 300]);
    expect(thresholds("121", "122")).toEqual([121, 60]);
    for (const invalid of ["", "  ", "-1", "1.5", "NaN", "30s"]) {
      expect(thresholds(invalid, invalid)).toEqual([420, 180]);
      expect(thresholds("121", invalid)).toEqual([121, 60]);
    }
  });

  test("bootstrap derives a soft warning from a hard-only ACP stall override", async () => {
    const tmpDir = makeTempDir("alcor-acp-hard-only-");
    const app = makeTestApp(tmpDir, { hardStallMs: 200 });
    try {
      app.acpExecutor.updateConfig({ agentId: "agy", binaryPath: createHardeningMockAcpBinary(tmpDir), worktreeIsolation: false });
      let warned = false;
      const result = await app.acpExecutor.execute({
        workSession: app.db.createSession({ kind: "work", title: "hard-only" }),
        prompt: "[STALL_SILENT]", dataClass: "personal", cwd: tmpDir,
        onProgress: ({ stepState }) => { if (stepState?.startsWith("stalled:")) warned = true; },
      });
      expect({ warned, stopReason: result.stopReason }).toEqual({ warned: true, stopReason: "acp_idle_stall" });
    } finally {
      await app.shutdownGracefully();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("1. Two-tier stall watchdog fires soft warning then hard acp_idle_stall, PAUSES during pendingPermissions, and settles unanswered permissions on explicit expiresAt timer", async () => {
    const tmpDir = makeTempDir("alcor-acp-watchdog-");
    const db = new KernelDatabase({ dataDir: tmpDir, migrationsDir });
    const ledger = new SideEffectLedger(db);
    const traceStore = new TraceStore({ dataDir: tmpDir });
    const binPath = createHardeningMockAcpBinary(tmpDir);
    const executor = new AcpExecutor(
      {
        agentId: "agy",
        binaryPath: binPath,
        worktreeIsolation: false,
        timeoutSec: 2,
        softStallMs: 120,
        hardStallMs: 280,
      },
      { ledger, approvalTtlMs: 5_000 },
      traceStore,
    );
    try {
      const workSession = db.createSession({ kind: "work", title: "stall-test", channel: "work", dataClass: "personal" });

      // 1a. Silent stall triggers soft warning progress event and then hard acp_idle_stall abort
      const progressEvents: Array<{ stepState?: string }> = [];
      const stallRes = await executor.execute({
        workSession,
        prompt: "[STALL_SILENT] do nothing",
        dataClass: "personal",
        cwd: tmpDir,
        onProgress: (ev) => {
          progressEvents.push({ stepState: ev.stepState });
        },
      });
      expect(stallRes.stopReason).toBe("acp_idle_stall");
      expect(stallRes.aborted).toBe(false);
      expect(stallRes.pauseDetail).toContain("acp_idle_stall");
      expect(progressEvents.some((e) => e.stepState?.startsWith("stalled:"))).toBe(true);

      // 1b. Pending human permission PAUSES both idle-stall AND overall timeoutSec countdown!
      // Short timeoutSec (0.35s) + hardStallMs (0.2s), hold approval pending for 0.45s before approving!
      const pauseExecutor = new AcpExecutor(
        {
          agentId: "agy",
          binaryPath: binPath,
          worktreeIsolation: false,
          timeoutSec: 0.35,
          softStallMs: 90,
          hardStallMs: 200,
        },
        {
          ledger,
          approvalTtlMs: 5_000,
          onInboxUpdated: (approvalId) => {
            setTimeout(() => {
              expect(pauseExecutor.hasPendingPermissionForSession(workSession.id)).toBe(true);
              pauseExecutor.resolvePermission(approvalId, "approved", "allow_once");
            }, 450);
          },
        },
        traceStore,
      );
      try {
        const permRes = await pauseExecutor.execute({
          workSession,
          prompt: "[WAIT_PERMISSION] wait longer than stall+timeout while awaiting approval",
          dataClass: "personal",
          cwd: tmpDir,
        });
        expect(permRes.aborted).toBe(false);
        expect(permRes.error).toBeUndefined();
        expect(permRes.outputText).toContain("perm_outcome=selected");
      } finally {
        await pauseExecutor.dispose();
      }

      // 1c. Unanswered permission settles automatically on explicit expiresAt timer
      const expireExecutor = new AcpExecutor(
        {
          agentId: "agy",
          binaryPath: binPath,
          worktreeIsolation: false,
          timeoutSec: 5,
          softStallMs: 2_000,
          hardStallMs: 4_000,
        },
        { ledger, approvalTtlMs: 200 },
        traceStore,
      );
      try {
        const expRes = await expireExecutor.execute({
          workSession,
          prompt: "[WAIT_PERMISSION] never answered",
          dataClass: "personal",
          cwd: tmpDir,
        });
        expect(expireExecutor.getPendingPermissionCount()).toBe(0);
        expect(expRes.outputText).toContain("perm_outcome=cancelled");
      } finally {
        await expireExecutor.dispose();
      }
    } finally {
      await executor.dispose();
      traceStore.flush();
      traceStore.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("2. AcpExecutor emits real acp_tool child spans, computes real baseCommit on reused worktreePath, widens session/load fallback (-32602), and captures configWarnings", async () => {
    const tmpDir = makeTempDir("alcor-acp-spans-");
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, ["init"]);
    fs.writeFileSync(path.join(repoDir, "init.txt"), "initial\n", "utf8");
    runGit(repoDir, ["add", "init.txt"]);
    runGit(repoDir, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"]);
    const expectedBaseCommit = runGit(repoDir, ["rev-parse", "HEAD"]);

    const db = new KernelDatabase({ dataDir: tmpDir, migrationsDir });
    const traceStore = new TraceStore({ dataDir: tmpDir });
    const binPath = createHardeningMockAcpBinary(tmpDir, "mock-acp-reject-cfg", { rejectConfig: true });
    const executor = new AcpExecutor(
      {
        agentId: "agy",
        binaryPath: binPath,
        mode: "accept-edits",
        model: "custom-unsupported-model",
        worktreeIsolation: true,
        timeoutSec: 10,
      },
      undefined,
      traceStore,
    );
    try {
      const workSession = db.createSession({ kind: "work", title: "span-wt-test", channel: "work", dataClass: "personal" });
      const traceId = newTraceId();
      const rootSpanId = newSpanId();
      traceStore.startRun({ traceId, rootKind: "user_turn", sessionId: workSession.id, taskId: workSession.id });
      traceStore.startSpan({ spanId: rootSpanId, traceId, kind: "work_attempt", name: "work.attempt.test", status: "running" });

      const res = await runWithTraceContext({ traceId, spanId: rootSpanId, rootKind: "user_turn" }, () =>
        executor.execute({
          workSession,
          prompt: "[EMIT_TOOLS_AND_COMMIT] run tools and commit",
          dataClass: "personal",
          cwd: repoDir,
          worktreePath: repoDir, // Reused existing worktree path!
          externalConversationId: "stale_acp_sess_404", // Forces session/load -> -32602 -> fallback session/new!
        }),
      );
      traceStore.finishSpan({ spanId: rootSpanId, traceId, status: "ok" });
      traceStore.finishRun(traceId, "ok");
      traceStore.flush();

      expect(res.aborted).toBe(false);
      expect(res.outputText).toContain("tools_and_commit_done");
      // Reused worktree computed real baseCommit and detected the committed file!
      expect(res.handoffMetadata?.baseCommit).toBe(expectedBaseCommit);
      expect(res.changedFiles).toContain("reused_change.txt");
      // Config rejections captured instead of silently swallowed!
      expect(res.configWarnings?.length).toBeGreaterThanOrEqual(1);
      expect(res.executionBoundary?.negotiatedMode).toBe("workspace-write");
      expect(res.configWarnings?.some((w) => w.includes("session/set_config_option"))).toBe(true);

      // Real acp_tool child spans persisted in trace_spans!
      const traceDb = traceStore.getReadableDb()!;
      const spans = traceDb
        .query<{ kind: string; name: string; status: string }, [string]>(
          "SELECT kind, name, status FROM trace_spans WHERE trace_id = ?",
        )
        .all(traceId);
      const toolSpans = spans.filter((s) => s.kind === "acp_tool");
      expect(toolSpans.length).toBeGreaterThanOrEqual(2);
      expect(toolSpans.some((s) => s.name.includes("read_file") && s.status === "ok")).toBe(true);
      expect(toolSpans.some((s) => s.name.includes("run_linter") && s.status === "error")).toBe(true);
    } finally {
      await executor.dispose();
      traceStore.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("3. Async probing does not block the event loop, caches for 60s with forceRefresh, renders cache-stable roster without volatile timestamp, caps 50 outcomes/agent, and routes around circuit-open agents", async () => {
    const tmpDir = makeTempDir("alcor-acp-async-");
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const mockAgy = createHardeningMockAcpBinary(binDir, "agy");
    const mockCodex = createHardeningMockAcpBinary(binDir, "codex-acp");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: tmpDir,
      PATH: `${binDir}:/usr/bin:/bin`,
      MOCK_SLOW_VERSION_MS: "180",
    };

    clearAcpProbeCache();
    // 3a. Non-blocking async probe lets event-loop timers tick freely during slow subprocess
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 20);
    const firstStatus = await probeAgentAsync({ agentId: "codex", binaryPath: mockCodex }, env);
    clearInterval(interval);
    expect(firstStatus.available).toBe(true);
    expect(firstStatus.authenticated).toBe(false);
    expect(firstStatus.authStatus).toBe("unverified_binary_only");
    expect(ticks).toBeGreaterThanOrEqual(3);

    // Second call hits 60s in-memory TTL cache (< 15ms)
    const tCache = performance.now();
    const cachedStatus = await probeAgentAsync({ agentId: "codex", binaryPath: mockCodex }, env);
    const cacheMs = performance.now() - tCache;
    expect(cachedStatus.version).toBe(firstStatus.version);
    expect(cacheMs).toBeLessThan(15);

    // Parallel probeAgentsAsync probes multiple agents honestly
    const fastEnv: NodeJS.ProcessEnv = { ...env, MOCK_SLOW_VERSION_MS: "0" };
    const allStatuses = await probeAgentsAsync(
      [
        { agentId: "agy", binaryPath: mockAgy },
        { agentId: "codex", binaryPath: mockCodex },
      ],
      fastEnv,
      { forceRefresh: true },
    );
    expect(allStatuses.agy.available).toBe(true);
    expect(allStatuses.agy.authenticated).toBe(true);
    expect(allStatuses.agy.authStatus).toBe("verified");
    expect(allStatuses.codex.available).toBe(true);
    expect(allStatuses.codex.authenticated).toBe(false);
    expect(allStatuses.codex.authStatus).toBe("unverified_binary_only");

    // 3b. Cache-stable roster + 50-outcome cap + health-aware router failover
    const db = new KernelDatabase({ dataDir: tmpDir, migrationsDir });
    const executedAgents: string[] = [];
    const spyAcpExecutor = new AcpExecutor({ env: fastEnv });
    const origExec = spyAcpExecutor.execute.bind(spyAcpExecutor);
    spyAcpExecutor.execute = async (req: TaskExecutionRequest): Promise<AcpTaskExecutionResult> => {
      executedAgents.push(req.agentId ?? "default");
      return { outputText: `ran:${req.agentId ?? "default"}`, toolExecutions: [], aborted: false };
    };
    const dummyInternal: TaskExecutor = {
      name: "internal_stub",
      execute: async () => ({ outputText: "internal", toolExecutions: [], aborted: false }),
    };
    const router = new WorkExecutorRouter(db, dummyInternal, spyAcpExecutor, { defaultCodingExecutor: "acp" });
    router.updateSettings({
      codingExecutor: "acp",
      acpAgentId: "agy",
      acpProfiles: {
        agy: { enabled: true, binaryPath: mockAgy, nodeId: "local" },
        codex: { enabled: true, binaryPath: mockCodex, nodeId: "local" },
      },
    });
    const feedback = new FeedbackLedger(db);
    const vault = new MarkdownVault(tmpDir);
    const cogIndex = new CognitiveIndex(db, vault);
    const capStore = new AcpCapabilityStore(db, router, feedback, undefined, cogIndex);
    try {
      await capStore.refreshStatusesAsync({ forceRefresh: true });
      const roster1 = capStore.renderRosterForPrompt();
      expect(roster1).toContain("[AVAILABLE ACP ROSTER]");
      expect(roster1).not.toContain("generated=");
      expect(roster1).toContain("lastProbed=");
      expect(roster1).toContain("auth=unverified_binary_only");

      // Crossing a wall-clock second MUST produce byte-for-byte identical roster (Prompt Cache stability!)
      await Bun.sleep(1050);
      const roster2 = capStore.renderRosterForPrompt();
      expect(roster2).toBe(roster1);

      // Cap persisted outcomes to 50 per agent
      for (let i = 0; i < 65; i += 1) {
        capStore.recordWorkOutcome({
          workSessionId: `ws_codex_${i}`,
          status: "completed",
          executor: "acp_orchestrator",
          agentId: "codex",
          durationMs: 100,
        });
      }
      const rawPersisted = JSON.parse(db.getState("acp_capability_cards_v1")!) as {
        outcomes: Array<{ agentId: string }>;
      };
      const codexOutcomes = rawPersisted.outcomes.filter((o) => o.agentId === "codex");
      expect(codexOutcomes.length).toBe(50);

      // 3 consecutive recent failures on default `agy` trip circuit_open -> router auto-selects healthy `codex`!
      for (let i = 0; i < 3; i += 1) {
        capStore.recordWorkOutcome({
          workSessionId: `ws_agy_fail_${i}`,
          status: "failed",
          executor: "acp_orchestrator",
          agentId: "agy",
          errorText: "exit code 1",
        });
      }
      const snapAfterFail = capStore.getRosterSnapshot();
      const agyCard = snapAfterFail.entries.find((e) => e.agentId === "agy")!;
      expect(agyCard.health).toBe("circuit_open");
      expect(agyCard.consecutiveFailures).toBe(3);
      expect(capStore.renderRosterForPrompt()).toContain("health=circuit_open");

      const autoWork = db.createSession({
        kind: "work",
        title: "auto-coding-task",
        channel: "work",
        dataClass: "personal",
        taskSpecJson: JSON.stringify({ goal: "code", profile: "coding" }),
      });
      await router.execute({ workSession: autoWork, prompt: "write code", dataClass: "personal" });
      expect(executedAgents[executedAgents.length - 1]).toBe("codex");

      // Explicit agent selection STILL honors explicit choice (never silently overrides user choice!)
      const explicitWork = db.createSession({
        kind: "work",
        title: "explicit-agy-task",
        channel: "work",
        dataClass: "personal",
        taskSpecJson: JSON.stringify({ goal: "code", profile: "coding", acpAgentId: "agy" }),
      });
      await router.execute({ workSession: explicitWork, prompt: "write code", dataClass: "personal", agentId: "agy" });
      expect(executedAgents[executedAgents.length - 1]).toBe("agy");
    } finally {
      spyAcpExecutor.execute = origExec;
      await router.dispose();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("4. WorkSessionManager emits throttled live progress on work.updated, stamps handoffTraceId + links task_followup -> work_handoff, and enforces ACP File-Scope Guard", async () => {
    // Pure unit checks for goal extraction & scope guard matching (including real git status --short prefixes!)
    const extracted = extractScopeConstraintsFromGoal("请优化配置，不要修改 README.md，只修改 src/config.ts。");
    expect(extracted.forbiddenPaths).toEqual(["README.md"]);
    expect(extracted.allowedPaths).toEqual(["src/config.ts"]);
    expect(evaluateFileScopeGuard(["src/config.ts"], ["src/config.ts"], ["README.md"])).toBeNull();
    const viol = evaluateFileScopeGuard(["README.md", "src/other.ts"], ["src/config.ts"], ["README.md"]);
    expect(viol?.violatedFiles).toEqual(["README.md", "src/other.ts"]);

    // P0 regression guard: real `git status --short` porcelain entries (`M`, `??`, `A `, `D `, `R  a -> b`, quoted UTF-8/spaces)
    expect(extractCanonicalChangedPaths("M calc.ts")).toEqual(["calc.ts"]);
    expect(extractCanonicalChangedPaths(" M ./calc.ts")).toEqual(["calc.ts"]);
    expect(extractCanonicalChangedPaths("?? new.ts")).toEqual(["new.ts"]);
    expect(extractCanonicalChangedPaths("A  src/added.ts")).toEqual(["src/added.ts"]);
    expect(extractCanonicalChangedPaths("D  src/deleted.ts")).toEqual(["src/deleted.ts"]);
    expect(extractCanonicalChangedPaths("R  old.ts -> new.ts")).toEqual(["old.ts", "new.ts"]);
    expect(extractCanonicalChangedPaths('RM "dir/old file.ts" -> "dir/new file.ts"')).toEqual(["dir/old file.ts", "dir/new file.ts"]);
    expect(extractCanonicalChangedPaths('?? "docs/\\346\\265\\213\\350\\257\\225.md"')).toEqual(["docs/测试.md"]);

    // allowedPaths: ["calc.ts"] + ["M calc.ts"] MUST PASS (no false positive!)
    expect(evaluateFileScopeGuard(["M calc.ts"], ["calc.ts"], [".git", "package-lock.json"])).toBeNull();
    expect(evaluateFileScopeGuard(["?? new.ts", 'M "dir/my file.ts"'], ["new.ts", "dir/my file.ts"])).toBeNull();

    // forbiddenPaths: ["calc.ts"] + ["M calc.ts"] MUST FAIL as forbiddenHits (no false-negative bypass!)
    const forbiddenOnlyViol = evaluateFileScopeGuard(["M calc.ts"], undefined, ["calc.ts"]);
    expect(forbiddenOnlyViol).not.toBeNull();
    expect(forbiddenOnlyViol?.violatedFiles).toEqual(["calc.ts"]);
    expect(forbiddenOnlyViol?.reason).toContain("修改了禁止触碰的文件：calc.ts");

    // Combined allowedPaths + forbiddenPaths classifies `M calc.ts` under forbiddenHits (not outOfScopeHits)
    const combinedViol = evaluateFileScopeGuard(["M calc.ts"], ["calc.test.ts"], ["calc.ts"]);
    expect(combinedViol?.violatedFiles).toEqual(["calc.ts"]);
    expect(combinedViol?.reason).toContain("修改了禁止触碰的文件：calc.ts");
    expect(combinedViol?.reason).not.toContain("修改了允许范围之外的文件");

    // Renames (`R  old.ts -> new.ts`) check BOTH source and destination against allowedPaths & forbiddenPaths
    const renameOutOfScope = evaluateFileScopeGuard(["R  old.ts -> new.ts"], ["new.ts"]);
    expect(renameOutOfScope?.violatedFiles).toEqual(["old.ts"]);
    const renameForbidden = evaluateFileScopeGuard(["R  old.ts -> calc.ts"], undefined, ["calc.ts"]);
    expect(renameForbidden?.violatedFiles).toEqual(["calc.ts"]);
    const quotedForbidden = evaluateFileScopeGuard(['M "dir/my file.ts"'], undefined, ["dir/my file.ts"]);
    expect(quotedForbidden?.violatedFiles).toEqual(["dir/my file.ts"]);

    const tmpDir = makeTempDir("alcor-acp-work-guard-");
    const app = makeTestApp(tmpDir);
    try {
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const progressReceived: WorkLiveProgress[] = [];
      const unsub = app.runtime.subscribe((ev: RuntimeEvent & { progress?: WorkLiveProgress }) => {
        if (ev.type === "work.updated" && ev.progress) {
          progressReceived.push(ev.progress);
        }
      });

      let mode: "progress_ok" | "violate_scope" = "progress_ok";
      const stubExecutor: TaskExecutor = {
        name: "stub_acp_progress",
        budgetCapMode: "observable",
        execute: async (req) => {
          req.onProgress?.({ thoughtDelta: "analyzing repository" });
          await Bun.sleep(10);
          req.onProgress?.({ toolName: "edit_file" });
          req.onProgress?.({ textDelta: "applying patch" });
          await Bun.sleep(10);
          req.onProgress?.({ stepState: "stalled:120s" });
          if (mode === "violate_scope") {
            return {
              outputText: "Modified forbidden file",
              toolExecutions: [],
              aborted: false,
              gitChangedFiles: ["README.md", "src/allowed.ts"],
            };
          }
          return {
            outputText: "Completed cleanly inside scope",
            toolExecutions: [],
            aborted: false,
            gitChangedFiles: ["src/allowed.ts"],
          };
        },
      };
      app.workSessions.setTaskExecutor(stubExecutor);

      // 4a. Live progress + handoffTraceId + task_followup -> work_handoff link
      const okSpawn = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "作用域内重构",
        goal: "只修改 src/allowed.ts",
      });
      await okSpawn.completion;
      await app.workSessions.waitForDelivery(okSpawn.workSession.id);
      unsub();

      expect(progressReceived.length).toBeGreaterThanOrEqual(1);
      expect(progressReceived.some((p) => p.stalled === true && p.stage === "stalled")).toBe(true);

      const finalOk = app.db.getSession(okSpawn.workSession.id)!;
      expect(finalOk.status).toBe("completed");
      const parentMsgs = app.db.listMessages(mainSession.id);
      const digestMsg = parentMsgs.findLast(
        (m) => (m.metadata.workerDigest as { workSessionId?: string } | undefined)?.workSessionId === okSpawn.workSession.id,
      );
      expect(digestMsg).toBeTruthy();
      const digestMeta = digestMsg!.metadata.workerDigest as { handoffTraceId?: string | null };
      expect(typeof digestMeta.handoffTraceId).toBe("string");
      expect(digestMsg!.metadata.traceId).toBe(digestMeta.handoffTraceId ?? undefined);

      // Verify follow-up resume pass uses task_followup and links to work_handoff!
      app.workSessions.controlWorkSession(okSpawn.workSession.id, "resume", "再复核一次边界条件", { allowCompletedFollowUp: true });
      for (let i = 0; i < 60 && app.workSessions.isRunning(okSpawn.workSession.id); i += 1) {
        await Bun.sleep(25);
      }
      await app.workSessions.waitForDelivery(okSpawn.workSession.id);
      app.traceStore.flush();
      const traceDb = app.traceStore.getReadableDb()!;
      const followupRuns = traceDb
        .query<{ trace_id: string; root_kind: string }, [string]>(
          "SELECT trace_id, root_kind FROM trace_runs WHERE task_id = ?",
        )
        .all(okSpawn.workSession.id);
      expect(followupRuns.some((r) => r.root_kind === "task_followup")).toBe(true);
      expect(followupRuns.some((r) => r.root_kind === "work_handoff")).toBe(true);

      // 4b. Addendum #77 File-Scope Guard intercepts forbidden file edit -> pauses instead of completing!
      mode = "violate_scope";
      const violSpawn = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "禁止修改README测试",
        goal: "修改 src/allowed.ts，不要修改 README.md",
      });
      await violSpawn.completion;
      await app.workSessions.waitForDelivery(violSpawn.workSession.id);

      const finalViol = app.db.getSession(violSpawn.workSession.id)!;
      expect(finalViol.status).toBe("paused");
      const violDetail = app.workSessions.getWorkSessionDetail(violSpawn.workSession.id);
      expect(violDetail.spec.scopeViolation?.violatedFiles).toContain("README.md");
      expect(violDetail.spec.pauseReason).toContain("越界");
      expect(violDetail.spec.lastOutcome).toMatchObject({ kind: "blocked", reason: "scope_violation", notice: { code: "scope_violation" } });
      const violMsg = app.db.listMessages(mainSession.id).findLast(
        (m) => (m.metadata.workerDigest as { workSessionId?: string } | undefined)?.workSessionId === violSpawn.workSession.id,
      );
      expect(violMsg?.content).toContain("越界");
      expect(
        app.db.listAuditEvents(50).some((e) => e.eventType === "work.scope_violation" && e.sessionId === violSpawn.workSession.id),
      ).toBe(true);
    } finally {
      app.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("5. RemoteNodeExecutor emits remote_acp_dispatch spans and RecoveryWatchdog cleans 7-day abandoned paused worktrees while protecting active approvals & evolution proposals", async () => {
    const tmpDir = makeTempDir("alcor-acp-remote-wd-");
    const db = new KernelDatabase({ dataDir: tmpDir, migrationsDir });
    const traceStore = new TraceStore({ dataDir: tmpDir });
    try {
      // 5a. RemoteNodeExecutor trace spans (ok + error)
      const stubHub = {
        resolveTargetNode: () => ({ status: "ready", targetNodeId: "mac-studio", isLocal: false }),
        dispatchTask: async (_nodeId: string, params: { prompt: string }) => {
          if (params.prompt.includes("[FAIL]")) {
            return { ok: false, error: "remote crash", outputText: "", aborted: false };
          }
          return { ok: true, outputText: "remote ok", aborted: false, agentId: "codex" };
        },
        steerTask: async () => false,
        cancelTask: () => false,
      } as unknown as DeviceNodeHub;

      const remoteExec = new RemoteNodeExecutor(stubHub, { traceStore });
      const workSession = db.createSession({
        kind: "work",
        title: "remote-span-test",
        channel: "work",
        dataClass: "personal",
        taskSpecJson: JSON.stringify({ goal: "remote", nodeId: "mac-studio", nodePolicy: "pinned_node", acpAgentId: "codex" }),
      });

      const traceId = newTraceId();
      const parentSpanId = newSpanId();
      traceStore.startRun({ traceId, rootKind: "user_turn", sessionId: workSession.id, taskId: workSession.id });
      traceStore.startSpan({ spanId: parentSpanId, traceId, kind: "work_attempt", name: "work.attempt.remote", status: "running" });
      const okRes = await runWithTraceContext({ traceId, spanId: parentSpanId, rootKind: "user_turn" }, () =>
        remoteExec.execute({ workSession, prompt: "run remote", dataClass: "personal", nodeId: "mac-studio", nodePolicy: "pinned_node" }),
      );
      expect(okRes.outputText).toBe("remote ok");
      const errRes = await runWithTraceContext({ traceId, spanId: parentSpanId, rootKind: "user_turn" }, () =>
        remoteExec.execute({ workSession, prompt: "[FAIL] boom", dataClass: "personal", nodeId: "mac-studio", nodePolicy: "pinned_node" }),
      );
      expect(errRes.error).toContain("remote crash");
      traceStore.finishSpan({ spanId: parentSpanId, traceId, status: "ok" });
      traceStore.finishRun(traceId, "ok");
      traceStore.flush();

      const traceDb = traceStore.getReadableDb()!;
      const remoteSpans = traceDb
        .query<{ name: string; status: string }, [string]>(
          "SELECT name, status FROM trace_spans WHERE trace_id = ? AND name LIKE 'remote.acp.dispatch.%'",
        )
        .all(traceId);
      expect(remoteSpans).toHaveLength(2);
      expect(remoteSpans.some((s) => s.status === "ok")).toBe(true);
      expect(remoteSpans.some((s) => s.status === "error")).toBe(true);

      // 5b. RecoveryWatchdog 7-day stale paused worktree GC with protection guards
      const app = makeTestApp(path.join(tmpDir, "wd-app"));
      try {
        const wtBase = path.join(tmpDir, "worktrees");
        fs.mkdirSync(wtBase, { recursive: true });

        const abandonedSess = app.db.createSession({ kind: "work", title: "abandoned", channel: "work", dataClass: "personal" });
        app.db.updateSessionStatus(abandonedSess.id, "paused");
        const approvalSess = app.db.createSession({ kind: "work", title: "has-approval", channel: "work", dataClass: "personal" });
        app.db.updateSessionStatus(approvalSess.id, "paused");
        const evoSess = app.db.createSession({ kind: "work", title: "has-evo", channel: "work", dataClass: "personal" });
        app.db.updateSessionStatus(evoSess.id, "paused");

        app.toolGateway.ledger.createApproval({
          kind: "confirmation",
          sessionId: approvalSess.id,
          title: "Pending approval",
          summary: "Protect worktree",
          details: {},
          bindingHash: "h1",
        });
        app.db.setState(
          "self_evolution_proposals_v1",
          JSON.stringify({ proposals: [{ id: "evo_1", status: "implementing", workSessionId: evoSess.id }] }),
        );

        const abandonedDir = path.join(wtBase, `${abandonedSess.id}-att1`);
        const approvalDir = path.join(wtBase, `${approvalSess.id}-att1`);
        const evoDir = path.join(wtBase, `${evoSess.id}-att1`);
        for (const d of [abandonedDir, approvalDir, evoDir]) {
          fs.mkdirSync(d, { recursive: true });
          fs.writeFileSync(path.join(d, "f.txt"), "data");
        }

        const futureNow = new Date(Date.now() + 8 * 24 * 3_600_000);
        const watchdog = new RecoveryWatchdog(
          app.db,
          app.toolGateway,
          app.cognitiveIndex,
          app.workSessions,
          undefined,
          undefined,
          app.traceStore,
          wtBase,
          3_600_000,
          7 * 24 * 3_600_000,
        );
        const report = await watchdog.runSweep(futureNow);
        expect(report.staleWorktreesCleaned).toBe(1);
        expect(fs.existsSync(abandonedDir)).toBe(false);
        expect(fs.existsSync(approvalDir)).toBe(true);
        expect(fs.existsSync(evoDir)).toBe(true);
        expect(
          app.db.listAuditEvents(50).some((e) => e.eventType === "watchdog.stale_paused_worktree_cleaned" && e.sessionId === abandonedSess.id),
        ).toBe(true);
      } finally {
        app.shutdown();
      }
    } finally {
      traceStore.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("6. Scope guard regressions: gitignored workspace skips parent repo worktree, git status expands UTF-8 untracked paths (-uall), and read-only locations never pollute changedFiles", async () => {
    const tmpDir = makeTempDir("alcor-acp-scope-regressions-");
    const repoDir = path.join(tmpDir, "repo");
    const ignoredWorkspace = path.join(repoDir, "data", "assistant", "workspace");
    const wtBase = path.join(tmpDir, "worktrees");
    fs.mkdirSync(path.join(ignoredWorkspace, "设计灵感库", "配色"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "data/\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "README.md"), "# repo\n", "utf8");
    fs.writeFileSync(path.join(ignoredWorkspace, "设计灵感库", "配色", "美式复古.md"), "# existing\n", "utf8");
    runGit(repoDir, ["init"]);
    runGit(repoDir, ["add", ".gitignore", "README.md"]);
    runGit(repoDir, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init"]);

    // 6a. Gitignored targetDir (like data/assistant/workspace) MUST NOT isolate into enclosing code repo worktree
    const ignoredHandle = prepareWorktreeIsolation({
      targetDir: ignoredWorkspace,
      worktreesBaseDir: wtBase,
      label: "ignored-ws",
    });
    expect(ignoredHandle.isolated).toBe(false);
    expect(ignoredHandle.reason).toBe("target_dir_gitignored");
    expect(ignoredHandle.worktreePath).toBe(path.resolve(ignoredWorkspace));

    // 6a-2. Untracked (not ignored) targetDir inside an unrelated enclosing git repo (like data/.git + assistant/workspace) MUST ALSO skip worktree isolation
    const untrackedWorkspace = path.join(repoDir, "untracked_assistant", "workspace");
    fs.mkdirSync(path.join(untrackedWorkspace, "设计灵感库", "配色"), { recursive: true });
    fs.writeFileSync(path.join(untrackedWorkspace, "设计灵感库", "配色", "existing.md"), "# existing\n", "utf8");
    const untrackedHandle = prepareWorktreeIsolation({
      targetDir: untrackedWorkspace,
      worktreesBaseDir: wtBase,
      label: "untracked-ws",
    });
    expect(untrackedHandle.isolated).toBe(false);
    expect(untrackedHandle.reason).toBe("target_dir_untracked");
    expect(untrackedHandle.worktreePath).toBe(path.resolve(untrackedWorkspace));

    // 6b. Real git repo root STILL isolates, and inspectWorktreeChanges expands nested Chinese untracked files without octal escaping
    const isolatedHandle = prepareWorktreeIsolation({
      targetDir: repoDir,
      worktreesBaseDir: wtBase,
      label: "repo-utf8-status",
    });
    expect(isolatedHandle.isolated).toBe(true);
    try {
      const nestedCnFile = path.join(isolatedHandle.worktreePath, "设计灵感库", "配色", "美式海报-6OVwi19EptZ.md");
      fs.mkdirSync(path.dirname(nestedCnFile), { recursive: true });
      fs.writeFileSync(nestedCnFile, "# palette\n", "utf8");
      const summary = inspectWorktreeChanges(isolatedHandle);
      expect(summary.hasChanges).toBe(true);
      expect(summary.changedFiles).toContain("?? 设计灵感库/配色/美式海报-6OVwi19EptZ.md");
      expect(summary.changedFiles.some((f) => f.includes("\\350"))).toBe(false);
      expect(evaluateFileScopeGuard(summary.changedFiles, ["设计灵感库/配色/"])).toBeNull();
    } finally {
      cleanupWorktreeIsolation(isolatedHandle, { force: true });
    }

    // 6c. normalizeAcpDiffPath relativizes in-cwd paths (including not-yet-created files) while keeping external edits absolute
    expect(normalizeAcpDiffPath(path.join(ignoredWorkspace, "设计灵感库/配色/new.md"), ignoredWorkspace)).toBe("设计灵感库/配色/new.md");
    expect(normalizeAcpDiffPath("/tmp/outside-secret.txt", ignoredWorkspace)).toBe("/tmp/outside-secret.txt");
    expect(evaluateFileScopeGuard([normalizeAcpDiffPath("/tmp/outside-secret.txt", ignoredWorkspace)], ["设计灵感库/配色/"])).not.toBeNull();

    // 6d. End-to-end AcpExecutor: read-only locations outside cwd never pollute changedFiles; writes land directly in gitignored workspace
    const db = new KernelDatabase({ dataDir: path.join(tmpDir, "db"), migrationsDir });
    const binPath = createHardeningMockAcpBinary(tmpDir, "mock-acp-scope");
    const executor = new AcpExecutor({
      agentId: "codex",
      binaryPath: binPath,
      mode: "accept-edits",
      worktreeIsolation: true,
      worktreesBaseDir: wtBase,
      timeoutSec: 15,
    });
    try {
      const ws1 = db.createSession({ kind: "work", title: "ignored-ws-run", channel: "work", dataClass: "personal" });
      const res1 = await executor.execute({
        workSession: ws1,
        prompt: "[READ_OUTSIDE_AND_WRITE_CN]",
        verifyFileScope: true,
        dataClass: "personal",
        cwd: ignoredWorkspace,
      });
      expect(res1.aborted).toBe(false);
      expect(res1.error).toBeUndefined();
      expect(res1.worktreePath).toBeNull();
      expect(fs.existsSync(path.join(ignoredWorkspace, "设计灵感库", "配色", "美式海报-6OVwi19EptZ.md"))).toBe(true);
      expect(res1.changedFiles).toBeUndefined();
      expect(res1.locationHints).toEqual(["设计灵感库/配色/美式海报-6OVwi19EptZ.md"]);
      expect(evaluateFileScopeGuard(res1.changedFiles ?? [], ["设计灵感库/配色/"])).toBeNull();

      // Same scenario in a real tracked repo -> isolated worktree + exact UTF-8 changedFiles + zero read-only pollution
      const ws2 = db.createSession({ kind: "work", title: "tracked-repo-run", channel: "work", dataClass: "personal" });
      const res2 = await executor.execute({
        workSession: ws2,
        prompt: "[READ_OUTSIDE_AND_WRITE_CN]",
        verifyFileScope: true,
        dataClass: "personal",
        cwd: repoDir,
      });
      expect(res2.aborted).toBe(false);
      expect(res2.error).toBeUndefined();
      expect(res2.worktreePath).toBeTruthy();
      expect(res2.gitChangedFiles).toEqual(["设计灵感库/配色/美式海报-6OVwi19EptZ.md"]);
      expect(res2.changedFiles?.some((f) => f.includes("SKILL.md") || f.includes("/etc/hosts"))).toBe(false);
      expect(evaluateFileScopeGuard(res2.changedFiles ?? [], ["设计灵感库/配色/"])).toBeNull();
    } finally {
      await executor.dispose();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 6e. Kernel prompt clarifies normal signed-in browser navigation is authorized browsing
    expect(COMPANION_GROUNDING_PROTOCOL).toContain("normal authorized browsing");
    expect(COMPANION_GROUNDING_PROTOCOL).toContain("Keep the user's normal browser session active");
  });
});
