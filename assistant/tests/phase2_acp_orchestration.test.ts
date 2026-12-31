import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileMemory } from "../src/agent/memory/file_memory.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Creates a real executable mock ACP v1 JSON-RPC 2.0 over stdio agent binary.
 * Supports `--version`, `login --status`, and `acp` (or `--custom-acp-flag`) server mode:
 * - `initialize`, `session/new`, `session/load`, `session/set_mode`, `session/set_config_option`,
 *   `session/prompt` (including concurrent in-flight steering!), `session/cancel`
 * - Emits `session/update` (`agent_message_chunk`, `tool_call`, `tool_call_update` with `diff`)
 * - Sends `session/request_permission` when prompt contains `[REQUIRE_PERMISSION]`
 * - Waits for in-flight steer when prompt contains `[WAIT_FOR_STEER]`
 * - Mutates worktree files when prompt contains `[EDIT_WORKTREE]`
 * - Spawns a stubborn grandchild sleep process when prompt contains `[SPAWN_GRANDCHILD_AND_HANG]`
 */
function createMockAcpBinary(dir: string, logFile: string, grandchildPidFile: string): string {
  const binPath = path.join(dir, "mock-agy");
  const script = `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const grandchildPidFile = ${JSON.stringify(grandchildPidFile)};
const appendLog = (entry) => fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");

if (args.includes("--version")) {
  console.log("agy 2.0.0-mock-acp");
  process.exit(0);
}
if (args[0] === "login" && args.includes("--status")) {
  console.log("Logged in as test@example.com (Antigravity ACP)");
  process.exit(0);
}

appendLog({
  event: "boot",
  args,
  cwd: process.cwd(),
  envKeys: Object.keys(process.env).sort(),
  leakedSecrets: {
    openai: process.env.OPENAI_API_KEY ?? null,
    anthropic: process.env.ANTHROPIC_API_KEY ?? null,
    bark: process.env.BARK_KEY ?? null,
    alcorToken: process.env.ASSISTANT_API_TOKEN ?? null,
  },
});

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let rpcId = 1000;
const pendingClientReplies = new Map();
const sessions = new Map();
let activeTurn = null;
let steerResolver = null;
let lastSteerText = null;
let cancelled = false;

const askClient = (method, params) => new Promise((resolve) => {
  const id = rpcId++;
  pendingClientReplies.set(String(id), resolve);
  send({ jsonrpc: "2.0", id, method, params });
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // Response to an Agent -> Client request (e.g. session/request_permission)
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pendingClientReplies.get(String(msg.id));
    if (fn) {
      pendingClientReplies.delete(String(msg.id));
      fn(msg.result ?? msg.error ?? null);
    }
    return;
  }

  if (msg.method === "initialize") {
    appendLog({ event: "initialize", params: msg.params });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "2.0.0-mock" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sid = "acp_sess_" + Math.random().toString(16).slice(2, 10);
    sessions.set(sid, { cwd: msg.params?.cwd ?? process.cwd(), mode: "default", config: {} });
    appendLog({ event: "session/new", sessionId: sid, cwd: msg.params?.cwd, mcpServers: msg.params?.mcpServers ?? [] });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/load") {
    const sid = String(msg.params?.sessionId ?? "acp_loaded");
    sessions.set(sid, { cwd: msg.params?.cwd ?? process.cwd(), mode: "default", config: {}, loaded: true });
    appendLog({ event: "session/load", sessionId: sid, cwd: msg.params?.cwd });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/set_mode") {
    appendLog({ event: "session/set_mode", sessionId: msg.params?.sessionId, modeId: msg.params?.modeId });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_config_option") {
    appendLog({ event: "session/set_config_option", sessionId: msg.params?.sessionId, configId: msg.params?.configId, value: msg.params?.value });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    cancelled = true;
    appendLog({ event: "session/cancel", sessionId: msg.params?.sessionId });
    if (steerResolver) { steerResolver(null); steerResolver = null; }
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = String(msg.params?.sessionId ?? "");
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const promptText = blocks.map((b) => b?.text ?? "").join("\\n");
    appendLog({ event: "session/prompt", sessionId: sid, promptText, inFlight: Boolean(activeTurn) });

    // Concurrent in-flight steering prompt!
    if (activeTurn) {
      lastSteerText = promptText;
      if (steerResolver) { steerResolver(promptText); steerResolver = null; }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    activeTurn = { id: msg.id, sid };
    cancelled = false;
    lastSteerText = null;

    try {
      if (promptText.includes("[SPAWN_GRANDCHILD_AND_HANG]")) {
        const grandchild = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
        fs.writeFileSync(grandchildPidFile, String(grandchild.pid ?? ""));
        // Also open a pending permission request to verify cancel revokes it cleanly
        void askClient("session/request_permission", {
          sessionId: sid,
          title: "Dangerous command",
          description: "Run sleep test",
          toolCall: { toolCallId: "tc_hang", title: "Run sleep", kind: "execute" },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        });
        await new Promise((r) => setTimeout(r, 30_000));
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: cancelled ? "cancelled" : "end_turn" } });
        return;
      }

      if (promptText.includes("[REQUIRE_PERMISSION]")) {
        const permReply = await askClient("session/request_permission", {
          sessionId: sid,
          title: "Run database migration",
          description: "Execute migration script in isolated workspace",
          toolCall: {
            toolCallId: "tc_perm_1",
            title: "Run database migration",
            name: "run_shell",
            kind: "execute",
            locations: [{ path: "migrations/004.sql" }],
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        });
        appendLog({ event: "permission_result", permReply });
        const chosen = permReply?.outcome?.optionId ?? permReply?.outcome?.outcome ?? "none";
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PERMISSION_DECISION=" + chosen + "\\n" } },
          },
        });
      }

      if (promptText.includes("[WAIT_FOR_STEER]")) {
        const steered = await new Promise((resolve) => {
          steerResolver = resolve;
          setTimeout(() => { if (steerResolver) { steerResolver = null; resolve(null); } }, 5000);
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STEER_RECEIVED=" + (steered ?? lastSteerText ?? "NONE") } },
          },
        });
      }

      if (promptText.includes("[EDIT_WORKTREE]")) {
        fs.writeFileSync(path.join(process.cwd(), "app.ts"), "export const version = 2; // edited via ACP worktree\\n");
        fs.writeFileSync(path.join(process.cwd(), "new_feature.ts"), "export const feature = 'acp-isolated';\\n");
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc_edit_1",
              title: "Edit app.ts",
              name: "write_file",
              kind: "edit",
              status: "completed",
              content: [{ type: "diff", path: "app.ts", oldText: "version = 1", newText: "version = 2" }],
            },
          },
        });
      }

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_read_1",
            title: "Inspect workspace",
            name: "read_file",
            kind: "read",
            status: "completed",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ACP_DONE(" + sid + "): " + promptText.slice(0, 60) },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 120, outputTokens: 48, thinkingTokens: 10, cacheReadTokens: 60, totalTokens: 178 },
        },
      });
    } finally {
      activeTurn = null;
    }
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

function readLogEntries(logFile: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe("Phase 2 — Unified ACP Orchestration Layer, Phase 1B Startup & FileMemory Consolidation", () => {
  test("drives agy acp & custom ACP via JSON-RPC v1, enforces V06/C08, pools warm sessions & resumes via session/load", async () => {
    const root = makeTempDir("alcor-acp-e2e-");
    const logFile = path.join(root, "acp-log.jsonl");
    const pidFile = path.join(root, "grandchild.pid");
    const mockBin = createMockAcpBinary(root, logFile, pidFile);
    const dataDir = path.join(root, "data");

    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir, port: 0, providerMode: "mock" },
      {
        disableBackgroundTimers: true,
        env: {
          ...process.env,
          AGY_BIN: mockBin,
          OPENAI_API_KEY: "sk-secret-openai-never-leak",
          ANTHROPIC_API_KEY: "sk-ant-secret-never-leak",
          BARK_KEY: "bark-secret-never-leak",
          ASSISTANT_API_TOKEN: "alcor-token-never-leak",
        },
      },
    );

    try {
      const base = app.server.url.replace(/\/+$/, "");
      const authHeaders = { "Content-Type": "application/json", Authorization: "Bearer alcor-token-never-leak" };

      // 1. Probe ACP status & preset registry
      const probeRes = await fetch(`${base}/api/settings/executors/acp/probe`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ agentId: "agy" }),
      });
      expect(probeRes.status).toBe(200);
      const probeJson = await probeRes.json() as { acpStatus: { protocol: string; available: boolean; authenticated: boolean; commandPreview: string } };
      expect(probeJson.acpStatus.protocol).toBe("acp_v1");
      expect(probeJson.acpStatus.available).toBe(true);
      expect(probeJson.acpStatus.authenticated).toBe(true);
      expect(probeJson.acpStatus.commandPreview).toContain("acp --process-per-session");

      // 2. Enable unified ACP coding executor via REST
      const putRes = await fetch(`${base}/api/settings/executors`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          codingExecutor: "acp",
          acpAgentId: "agy",
          acpMode: "accept-edits",
          acpEffort: "high",
          acpSandbox: true,
          acpWorktreeIsolation: false,
        }),
      });
      expect(putRes.status).toBe(200);
      const snap = await putRes.json() as { settings: { codingExecutor: string; acpAgentId: string }; acpPresets: Array<{ id: string }> };
      expect(snap.settings.codingExecutor).toBe("acp");
      expect(snap.settings.acpAgentId).toBe("agy");
      expect(snap.acpPresets.map((p) => p.id)).toContain("claude_code");
      expect(snap.acpPresets.map((p) => p.id)).toContain("codex");

      // 3. C08: hardBudget coding task MUST be rejected by observable ACP executor
      const hardRes = await fetch(`${base}/api/work/spawn`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "Hard cap task", goal: "Refactor API", profile: "coding", hardBudget: true }),
      });
      expect(hardRes.status).toBe(400);
      expect(await hardRes.text()).toContain("hard_cap");

      // 4. V06 Audience isolation: project rule included, side-chat rule excluded
      app.cognitiveIndex.upsertRuleAndSync({
        key: "webox_ts_rule",
        scope: { projectId: "webox" },
        visibility: { kind: "project", id: "webox" },
        authority: "user_explicit",
        body: "所有公开函数必须显式标注返回类型",
      });
      app.cognitiveIndex.upsertRuleAndSync({
        key: "private_side_rule",
        scope: { projectId: "webox" },
        visibility: { kind: "side_chat", id: "side_secret_99" },
        authority: "user_explicit",
        body: "SIDE_CHAT_SECRET_NEVER_TO_ACP",
      });

      // 5. Run first coding work session over ACP v1
      const spawnRes = await fetch(`${base}/api/work/spawn?sync=true`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          title: "Refactor auth",
          goal: "Refactor auth helper cleanly",
          profile: "coding",
          projectId: "webox",
        }),
      });
      expect(spawnRes.status).toBe(201);
      const { detail } = await spawnRes.json() as { detail: { session: { id: string; status: string }; spec: { externalConversationId?: string }; artifacts: Array<{ content: string }> } };
      expect(detail.session.status).toBe("completed");
      expect(detail.spec.externalConversationId).toMatch(/^acp_sess_/);
      expect(detail.artifacts[0]?.content).toContain("ACP_DONE");

      const firstSessionId = detail.spec.externalConversationId!;
      const logs1 = readLogEntries(logFile);
      const boot1 = logs1.find((e) => e.event === "boot") as { pid: number; args: string[]; leakedSecrets: Record<string, string | null> };
      expect(boot1.args).toContain("acp");
      expect(boot1.args).toContain("--process-per-session");
      expect(boot1.args).toContain("--sandbox");
      expect(boot1.leakedSecrets).toEqual({ openai: null, anthropic: null, bark: null, alcorToken: null });
      // Non-isolated CWD forces safe default mode guardrail!
      expect(logs1.some((e) => e.event === "session/set_mode" && e.modeId === "default")).toBe(true);
      expect(logs1.some((e) => e.event === "session/set_config_option" && e.configId === "thought_level" && e.value === "High")).toBe(true);
      const prompt1 = logs1.find((e) => e.event === "session/prompt") as { promptText: string };
      expect(prompt1.promptText).toContain("所有公开函数必须显式标注返回类型");
      expect(prompt1.promptText).not.toContain("SIDE_CHAT_SECRET_NEVER_TO_ACP");

      // 6. Warm session pool reuse on immediate follow-up (same child PID, zero cold start!)
      app.workSessions.controlWorkSession(detail.session.id, "resume", "Add unit tests too", { allowCompletedFollowUp: true });
      await waitFor(() => {
        const s = app.db.getSession(detail.session.id);
        const prompts = readLogEntries(logFile).filter((e) => e.event === "session/prompt");
        return s?.status === "completed" && prompts.length >= 2;
      });
      const logs2 = readLogEntries(logFile);
      expect(logs2.filter((e) => e.event === "boot")).toHaveLength(1); // Reused warm process!

      // 7. Evict warm process (simulates TTL/restart), resume again -> fresh PID restores via `session/load`!
      await app.acpExecutor.dispose();
      app.workSessions.controlWorkSession(detail.session.id, "resume", "Verify after restart", { allowCompletedFollowUp: true });
      await waitFor(() => {
        const s = app.db.getSession(detail.session.id);
        const loads = readLogEntries(logFile).filter((e) => e.event === "session/load");
        return s?.status === "completed" && loads.length >= 1;
      });
      const loadEvent = readLogEntries(logFile).find((e) => e.event === "session/load") as { pid: number; sessionId: string };
      expect(loadEvent.sessionId).toBe(firstSessionId);
      expect(loadEvent.pid).not.toBe(boot1.pid);

      // 8. Custom ACP CLI preset works through the exact same client without protocol changes
      const customPut = await fetch(`${base}/api/settings/executors`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          codingExecutor: "acp",
          acpAgentId: "custom",
          acpBinaryPath: mockBin,
          acpCustomArgs: "--custom-acp-flag",
        }),
      });
      expect(customPut.status).toBe(200);
      const customSpawn = await fetch(`${base}/api/work/spawn?sync=true`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "Custom ACP task", goal: "Run via custom ACP preset", profile: "coding" }),
      });
      expect(customSpawn.status).toBe(201);
      const customBoots = readLogEntries(logFile).filter((e) => e.event === "boot" && Array.isArray(e.args) && (e.args as string[]).includes("--custom-acp-flag"));
      expect(customBoots.length).toBeGreaterThanOrEqual(1);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("bridges ACP session/request_permission to Alcor Inbox approval card and supports real-time in-flight Steer", async () => {
    const root = makeTempDir("alcor-acp-perm-steer-");
    const logFile = path.join(root, "acp-log.jsonl");
    const pidFile = path.join(root, "grandchild.pid");
    const mockBin = createMockAcpBinary(root, logFile, pidFile);
    const dataDir = path.join(root, "data");

    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir, port: 0, providerMode: "mock" },
      {
        disableBackgroundTimers: true,
        env: { ...process.env, AGY_BIN: mockBin },
      },
    );

    try {
      const base = app.server.url.replace(/\/+$/, "");
      app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpWorktreeIsolation: false });

      const { workSession, completion } = app.workSessions.spawnWorkSession({
        backgroundApprovalPolicy: "wait",
        title: "Migration + live steer",
        goal: "[REQUIRE_PERMISSION] [WAIT_FOR_STEER] Apply schema change",
        profile: "coding",
      });

      // 1. Wait for ACP `session/request_permission` to surface as a pending Alcor Inbox card
      const pendingApproval = await waitFor(() =>
        app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === workSession.id && Boolean(a.details?.acpPermission)),
      );
      expect(pendingApproval.kind).toBe("confirmation");
      expect(pendingApproval.details.acpPermission).toMatchObject({ toolTitle: "Run database migration" });
      expect(pendingApproval.title).not.toContain("Run database migration");
      expect(pendingApproval.summary).toContain("需要审批");

      // 2. Approve via REST `/api/inbox/:id/approve` -> unblocks ACP child process!
      const approveRes = await fetch(`${base}/api/inbox/${encodeURIComponent(pendingApproval.id)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: "Approved in Alcor Inbox" }),
      });
      expect(approveRes.status).toBe(200);
      const approveJson = await approveRes.json() as { acpDelivered: boolean };
      expect(approveJson.acpDelivered).toBe(true);

      // Wait until mock agent processed permission reply and entered [WAIT_FOR_STEER]
      await waitFor(() => readLogEntries(logFile).some((e) => e.event === "permission_result"));

      // 3. Send real-time in-flight Steer via `controlWorkSession("update")` while turn is still active!
      const ctrl = app.workSessions.controlWorkSession(workSession.id, "update", "Also include rollback SQL");
      expect(ctrl.effectTiming).toContain("已收到补充要求并已持久化排队");

      await completion;
      const detail = app.workSessions.getWorkSessionDetail(workSession.id);
      expect(detail.session.status).toBe("completed");
      expect(detail.artifacts[0]?.content).toContain("PERMISSION_DECISION=allow_once");
      expect(detail.artifacts[0]?.content).toContain("STEER_RECEIVED=Also include rollback SQL");
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("isolates ACP coding edits inside a detached Git worktree without touching user's dirty working tree", async () => {
    const root = makeTempDir("alcor-acp-wt-");
    const repoDir = path.join(root, "repo");
    const dataDir = path.join(root, "data");
    const logFile = path.join(root, "acp-log.jsonl");
    const pidFile = path.join(root, "grandchild.pid");
    const mockBin = createMockAcpBinary(root, logFile, pidFile);

    fs.mkdirSync(repoDir, { recursive: true });
    const git = (args: string[]) => spawnSync("/usr/bin/git", ["-C", repoDir, ...args], {
      env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@local", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@local" },
      encoding: "utf8",
    });
    git(["init", "-q"]);
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const version = 1;\n");
    fs.writeFileSync(path.join(repoDir, "notes.txt"), "initial\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "initial commit"]);
    fs.writeFileSync(path.join(repoDir, "notes.txt"), "USER_UNCOMMITTED_WORK_DO_NOT_TOUCH\n");

    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir, providerMode: "mock" },
      { disableHttpServer: true, disableBackgroundTimers: true, env: { ...process.env, AGY_BIN: mockBin } },
    );

    try {
      app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpMode: "accept-edits", acpWorktreeIsolation: true });
      const { workSession, completion } = app.workSessions.spawnWorkSession({
        title: "Worktree ACP edit",
        goal: "[EDIT_WORKTREE] Bump version cleanly",
        profile: "coding",
        cwd: repoDir,
      });
      await completion;

      const detail = app.workSessions.getWorkSessionDetail(workSession.id);
      expect(detail.session.status).toBe("completed");
      expect(detail.spec.worktreePath).toBeTruthy();
      expect(detail.spec.worktreePath).not.toBe(repoDir);
      // Isolated worktree negotiates workspace-write.
      expect(readLogEntries(logFile).some((e) => e.event === "session/set_mode" && e.modeId === "workspace-write")).toBe(true);
      // Main repo stays spotless and user's dirty file is preserved
      expect(fs.readFileSync(path.join(repoDir, "notes.txt"), "utf8")).toBe("USER_UNCOMMITTED_WORK_DO_NOT_TOUCH\n");
      expect(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8")).toBe("export const version = 1;\n");
      expect(fs.existsSync(path.join(repoDir, "new_feature.ts"))).toBe(false);
      // Isolated worktree contains the ACP edits & artifact documents them
      expect(fs.readFileSync(path.join(detail.spec.worktreePath!, "app.ts"), "utf8")).toContain("edited via ACP worktree");
      expect(fs.existsSync(path.join(detail.spec.worktreePath!, "new_feature.ts"))).toBe(true);
      expect(detail.artifacts[0]?.content).toContain("Git Worktree 隔离改动");
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("cancel kills entire detached POSIX process group (zero orphans, C06), revokes ACP permissions & enforces V05", async () => {
    const root = makeTempDir("alcor-acp-kill-");
    const logFile = path.join(root, "acp-log.jsonl");
    const pidFile = path.join(root, "grandchild.pid");
    const mockBin = createMockAcpBinary(root, logFile, pidFile);
    const dataDir = path.join(root, "data");

    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir, providerMode: "mock" },
      { disableHttpServer: true, disableBackgroundTimers: true, env: { ...process.env, AGY_BIN: mockBin } },
    );

    try {
      app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpWorktreeIsolation: false });

      // 1. V05: Restricted data blocked before spawning ACP
      const restricted = app.workSessions.spawnWorkSession({
        title: "Secret payroll",
        goal: "Process sensitive payroll",
        profile: "coding",
        dataClass: "restricted",
      });
      await restricted.completion;
      const rDetail = app.workSessions.getWorkSessionDetail(restricted.workSession.id);
      expect(rDetail.session.status).toBe("paused");
      expect(rDetail.spec.pauseReason).toContain("受限任务");
      expect(app.workSessions.diagnostics.readForWork(restricted.workSession.id, rDetail.spec.lastOutcome!.notice!.diagnosticId!)?.errorMessage)
        .toContain("V05");

      // 2. C06: Cancel kills process group + revokes pending ACP permission card
      const hung = app.workSessions.spawnWorkSession({
        backgroundApprovalPolicy: "wait",
        title: "Long hanging ACP task",
        goal: "[SPAWN_GRANDCHILD_AND_HANG] Simulate runaway subprocess",
        profile: "coding",
      });
      const grandchildPid = await waitFor(() => {
        if (!fs.existsSync(pidFile)) return null;
        const n = Number(fs.readFileSync(pidFile, "utf8").trim());
        return Number.isInteger(n) && n > 0 ? n : null;
      });
      // Wait for pending permission card too
      const pendingPerm = await waitFor(() =>
        app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === hung.workSession.id && Boolean(a.details?.acpPermission)),
      );
      expect(pendingPerm.status).toBe("pending");

      app.workSessions.controlWorkSession(hung.workSession.id, "cancel", "User aborted");
      await hung.completion;

      // Grandchild process must be dead (ESRCH)
      const isDead = await waitFor(() => {
        try { process.kill(grandchildPid, 0); return false; }
        catch (err) { return (err as NodeJS.ErrnoException).code === "ESRCH"; }
      }, 4000);
      expect(isDead).toBe(true);
      expect(app.toolGateway.ledger.getApproval(pendingPerm.id)?.status).toBe("expired");

      // 3. RecoveryWatchdog cleans orphaned ACP permission cards left by a dead/previous process
      const orphanApproval = app.toolGateway.ledger.createApproval({
        kind: "confirmation",
        sessionId: hung.workSession.id,
        title: "Stale ACP approval from previous run",
        summary: "Process died before user replied",
        bindingHash: "orphan_acp_binding_999",
        details: { acpPermission: { requestId: 999, workSessionId: hung.workSession.id, agentId: "agy" } },
      });
      const sweep = await app.recoveryWatchdog.runSweep();
      expect(sweep.orphanedAcpPermissionsCleaned).toBe(1);
      expect(app.toolGateway.ledger.getApproval(orphanApproval.id)?.status).toBe("expired");
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("starts LearningWorker & RecoveryWatchdog in main.ts and migrates legacy FileMemory losslessly into MarkdownVault", async () => {
    const root = makeTempDir("alcor-phase1b-consolidation-");
    const dataDir = path.join(root, "data");
    const legacyMemDir = path.join(dataDir, "memory");

    // Pre-populate legacy FileMemory V1 files on disk before boot
    const legacy = new FileMemory({ memoryDir: legacyMemDir, enableGitSnapshots: false });
    const legacyPref = legacy.add({ kind: "preference", content: "写技术方案尽量给对比表", scope: "global", dataClass: "personal" }).memory!;
    const legacyWrong = legacy.add({ kind: "fact", content: "喜欢喝冰美式", dataClass: "personal" }).memory!;
    legacy.correct(legacyWrong.id, { correctedTruth: "更喜欢喝热拿铁" });
    const originalMemoriesContent = fs.readFileSync(legacy.memoriesFile, "utf8");

    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir, providerMode: "mock" },
      {
        disableHttpServer: true,
        disableBackgroundTimers: false,
        learningIntervalMs: 120,
        watchdogIntervalMs: 120,
      },
    );

    try {
      // 1. Legacy FileMemory migrated once losslessly into MarkdownVault; old file left untouched (read-only archive)
      expect(app.memoryStore.name).toBe("vault_memory_v1");
      expect(app.legacyMemoryMigration?.alreadyMigrated).toBe(false);
      expect(app.legacyMemoryMigration?.importedMemories).toBe(2);
      expect(app.legacyMemoryMigration?.importedCorrections).toBe(1);
      expect(app.memoryStore.list({ status: "active" }).map((m) => m.content)).toEqual(
        expect.arrayContaining(["写技术方案尽量给对比表", "更喜欢喝热拿铁"]),
      );
      // Old memories.md was NOT overwritten; new writes go strictly into MarkdownVault (`memory/notes/mem_*.md`)
      const added = app.memoryStore.add({ kind: "fact", content: "当前主开发机是 MacBook Pro M4" });
      expect(added.memory).toBeTruthy();
      expect(fs.readFileSync(legacy.memoriesFile, "utf8")).toBe(originalMemoriesContent);
      expect(fs.existsSync(path.join(app.markdownVault.notesDir, `${added.memory!.id}.md`))).toBe(true);
      // Revoked claim from legacy corrections.md still blocks resurrection!
      expect(app.memoryStore.add({ kind: "fact", content: "喜欢喝冰美式" }).memory).toBeNull();
      // Migrated legacyPref ID survives exact lookup
      expect(app.markdownVault.readDocumentById(legacyPref.id)?.body).toBe("写技术方案尽量给对比表");

      // 2. LearningWorker timer is live in main.ts and consumes due events automatically
      let handledByLiveWorker = false;
      app.learningWorker.registerEventHandler("boot_live_check", () => {
        handledByLiveWorker = true;
      });
      const primary = app.db.getOrCreatePrimaryBotSession();
      app.db.enqueueLearningEvent({
        eventType: "boot_live_check",
        idempotencyKey: "live_check_1",
        sessionId: primary.id,
        visibility: { kind: "global" },
        sourceRefs: [],
        payload: {},
      });
      await waitFor(() => handledByLiveWorker, 3000);
      expect(handledByLiveWorker).toBe(true);

      // 3. RecoveryWatchdog timer is live in main.ts and cleans expired approvals automatically
      const expiredCard = app.toolGateway.ledger.createApproval({
        kind: "confirmation",
        sessionId: primary.id,
        title: "Already expired card",
        summary: "Should be auto-cleaned by live watchdog",
        bindingHash: "expired_watchdog_binding_1",
        details: {},
        expiresAt: new Date(Date.now() - 5000).toISOString(),
      });
      await waitFor(() => app.toolGateway.ledger.getApproval(expiredCard.id)?.status === "expired", 3000);
      expect(app.toolGateway.ledger.getApproval(expiredCard.id)?.status).toBe("expired");
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

test("V06.1 ACP dispatch, live steer and resume revalidate the bound turn without forwarding history", async () => {
  const root = makeTempDir("alcor-v061-");
  const log = path.join(root, "acp.jsonl");
  const mock = createMockAcpBinary(root, log, path.join(root, "child.pid"));
  const app = bootstrapAssistant({ ...loadConfig([], {}), dataDir: path.join(root, "data"), providerMode: "mock" },
    { disableHttpServer: true, disableBackgroundTimers: true, env: { ...process.env, AGY_BIN: mock } });
  try {
    app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpWorktreeIsolation: false });
    const parentSessionId = app.db.getOrCreatePrimaryBotSession().id;
    const message = (content: string) => app.db.insertMessage({
      sessionId: parentSessionId, role: "user", content, status: "committed", dataClass: "personal",
    });
    message("unrelated-history");
    const first = message("trigger-body sk-abcdefghijklmnopqrst");
    const { workSession, completion } = app.workSessions.spawnWorkSession({
      parentSessionId, title: "V06.1", goal: "[WAIT_FOR_STEER] Draft plan", profile: "coding",
      sourceKind: "user_turn", sourceMessageIds: [first.id], callerScope: "full_trust",
    });
    const prompts = () => readLogEntries(log).filter((e) => e.event === "session/prompt").map((e) => String(e.promptText));
    const initial = await waitFor(() => prompts()[0]);
    expect(initial).toContain("trigger-body");
    expect(initial).not.toContain("sk-abcdefghijklmnopqrst");
    expect(initial).not.toContain("unrelated-history");
    const update = message("steer-body");
    app.workSessions.controlWorkSession(workSession.id, "update", "Include tests", {
      callerScope: "full_trust", sourceMessageIds: [update.id],
    });
    await completion;
    expect(prompts()[1]).toContain("steer-body");
    expect(prompts()[1]).not.toContain("trigger-body");
    app.db.updateMessage(first.id, { metadata: { superseded: true } });
    const resume = message("resume-body");
    app.workSessions.controlWorkSession(workSession.id, "resume", "Follow up", {
      callerScope: "full_trust", sourceMessageIds: [resume.id], allowCompletedFollowUp: true,
    });
    const resumed = await waitFor(() => prompts()[2]);
    expect(resumed).toContain("resume-body");
    expect(resumed).toContain("steer-body");
    expect(resumed).not.toContain("trigger-body");
    expect(app.workSessions.getWorkSessionDetail(workSession.id).spec.sourceRevision).toBe(3);
  } finally {
    await app.shutdownGracefully();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);
