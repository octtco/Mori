import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { KernelDatabase } from "../src/kernel/db.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { ApprovalCoordinator } from "../src/agent/execution/approval_coordinator.ts";
import { buildWorkNotice } from "../src/agent/execution/work_notice.ts";
import { PermissionPolicyManager } from "../src/agent/core/permission_policy.ts";
import { classifyAcpShellRisk, classifyLocalShellRisk, isHighConfidenceSecretFilePath } from "../src/agent/execution/execution_boundary.ts";
import { listAcpAgentPresets } from "../src/agent/policy/acp_registry.ts";
import { AcpExecutor } from "../src/agent/orchestration/executors/acp_executor.ts";
import { AcpStdioClient } from "../src/agent/orchestration/executors/acp_client.ts";
import {
  validateAndEncodeElicitationAnswer, encodeElicitationAnswer, extractAcpToolAnnotations, isEmptySessionModelConfig, isPoisonedModelTableError, parseElicitationForm,
} from "../src/agent/orchestration/executors/acp_resilience.ts";

const schema = {
  type: "object",
  properties: {
    q1: { title: "Color", type: "string", oneOf: [{ const: "r", title: "Red", description: "Warm" }, { const: "b" }] },
    q2: { title: "Days", type: "array", items: { anyOf: [{ const: "Mon" }, { const: "Tue" }] } },
    q2_other: { type: "string" },
    q3_other: { title: "Notes", type: "string" },
  },
};

test("only the registered preset opts into resilience", () => {
  for (const flag of ["supportsFormElicitation", "detectPoisonedModelTable", "earlyUsageBeforeToolCall"] as const) {
    expect(listAcpAgentPresets().filter(p => p[flag]).map(p => p.id)).toEqual(["agy"]);
  }
});

test("only transient model table failures are retried", () => {
  for (const message of ["unknown model key", "Unknown model ID", "plan model not specified", "must specify a valid model",
    "could not restore omitted model", "FetchAvailableModels failed", "failed to get model config", "尚未指定有效模型", "未指定有效模型"]) {
    expect(isPoisonedModelTableError(new Error(message))).toBe(true);
  }
  for (const reason of ["401", "authentication required", "quota exhausted", "out of credits", "context_length_exceeded", "上下文超限"]) {
    expect(isPoisonedModelTableError("FetchAvailableModels failed: " + reason)).toBe(false);
  }
  expect(isPoisonedModelTableError({ message: "failed to get model config", data: { status: 403 } })).toBe(false);
  expect(isPoisonedModelTableError(new Error("socket closed"))).toBe(false);
  for (const currentValue of [undefined, "", "null", "none", "undefined", "unspecified", "model_unspecified", "MODEL_PLACEHOLDER_X"]) {
    const option = { id: "model", currentValue, options: [{ value: "none" }] };
    expect(isEmptySessionModelConfig({ sessionId: "a", configOptions: [option] })).toBe(true);
    option.options.push({ value: "real" });
    expect(isEmptySessionModelConfig({ sessionId: "a", configOptions: [option] })).toBe(false);
  }
  expect(isEmptySessionModelConfig({ sessionId: "a" })).toBe(false);
});

test("form choices, multi-select and free text retain schema keys", () => {
  const q = parseElicitationForm(schema)!;
  expect(q.map(item => [item.id, item.multiSelect, item.allowsText])).toEqual([
    ["q1", false, false], ["q2", true, true], ["q3", false, true],
  ]);
  expect(q[0]!.options[0]).toEqual({ value: "r", label: "Red", description: "Warm" });
  const answers = { q1: "r", q2: ["Mon", "Tue"], q2_other: "Sun", q3_other: "ok" };
  expect(encodeElicitationAnswer(q, { answers })).toEqual(answers);
  expect(encodeElicitationAnswer(q, { note: JSON.stringify({ ...answers, unrelated: 1 }) })).toEqual(answers);
  expect(encodeElicitationAnswer(q, { note: '{"0":"Red","1":"Tue","2":"fine"}' })).toEqual({ q1: "r", q2: ["Tue"], q3_other: "fine" });
  expect(encodeElicitationAnswer(q, { optionId: "b" })).toEqual({ q1: "b" });
  expect(encodeElicitationAnswer(q.slice(2), { note: "hello" })).toEqual({ q3_other: "hello" });
  for (const properties of [{}, { bad: {} }, { q1: { type: "boolean" } }, { q1_other: { type: "string" } },
    { q1: { type: "string", enum: [12] } }, { q1: { type: "array", items: {} } }]) {
    expect(parseElicitationForm({ type: "object", properties })).toBeNull();
  }
  expect(parseElicitationForm({ type: "object", properties: {
    q1: { type: "string", enum: ["a"] }, q2: { type: "array", items: { enum: ["b"] } },
    q3: { type: "array", items: { oneOf: [{ const: "c" }] } },
  } })?.length).toBe(3);
});

test("secret operands are protected, templates and search patterns remain safe", () => {
  for (const file of ["authstore.enc", "antigravity-oauth-token.json", "antigravity-unified-session",
    "jetski-standalone-oauth-token", ".kube/config", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".env.local"]) {
    expect(isHighConfidenceSecretFilePath("dir/" + file)).toBe(true);
    expect(classifyAcpShellRisk("cat " + file, process.cwd()).level).toBe("hard_red_line");
    expect(classifyLocalShellRisk("cat " + file).level).toBe("hard_red_line");
  }
  for (const file of [".env.example", ".env.sample", ".env.template"]) {
    expect(isHighConfidenceSecretFilePath(file)).toBe(false);
    expect(classifyAcpShellRisk("cat " + file, process.cwd()).level).toBe("read");
    expect(classifyLocalShellRisk("cat " + file).level).not.toBe("hard_red_line");
  }
  expect(classifyAcpShellRisk("rg 'authstore.enc' .", process.cwd()).level).toBe("read");
});

test("annotation extraction accepts only boolean hints, destructive wins", () => {
  expect(extractAcpToolAnnotations()).toBeNull();
  expect(extractAcpToolAnnotations({
    annotations: { destructiveHint: false }, rawInput: { _meta: { annotations: { readOnlyHint: true, openWorldHint: 1 } } },
    rawOutput: { _meta: { annotations: { destructiveHint: true, idempotentHint: false } } },
  })).toEqual({ destructiveHint: true });
  expect(extractAcpToolAnnotations({ annotations: { readOnlyHint: true } })).toBeNull();
  expect(extractAcpToolAnnotations({ rawInput: { _meta: { annotations: { readOnlyHint: true } } } })).toBeNull();
});

const agent = `#!/usr/bin/env bun
import readline from "node:readline";
import fs from "node:fs";
const scenario = fs.readFileSync("scenario", "utf8");
fs.appendFileSync("starts", "x");
const first = fs.readFileSync("starts", "utf8") === "x";
const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const sessionId = String(process.pid);
const update = update => send({ method: "session/update", params: { sessionId, update } });
let current, capabilities;
function end(text) {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  send({ id: current, result: { stopReason: "end_turn", usage: { inputTokens: 9 } } });
}
readline.createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params, result, error } = JSON.parse(line);
  const fail = message => send({ id, error: { code: -32000, message } });
  if (!method && scenario === "permission-poison") return send({ id: current, error: { code: -32000, message: "unknown model id" } });
  if (!method) return end(JSON.stringify(result ?? error));
  if (method === "initialize") {
    capabilities = params.clientCapabilities;
    return send({ id, result: { protocolVersion: 1 } });
  }
  if (method === "session/new") {
    if (scenario === "new" && first) return fail("unknown model id");
    const configOptions = scenario === "empty" && first ? [{ id: "model", currentValue: "none" }] : [];
    const modes = scenario === "review" ? { currentModeId: "read-only", availableModes: [{ id: "read-only", name: "read-only" }] } : undefined;
    return send({ id, result: { sessionId, configOptions, modes } });
  }
  if (method !== "session/prompt") return send({ id, result: {} });
  current = id;
  const prompt = params.prompt[0].text;
  if ((scenario === "prompt" && first) || scenario === "always") return fail("plan model not specified");
  if (scenario === "late") {
    end("done");
    setTimeout(() => {
      update({ sessionUpdate: "tool_call", name: "ghost", kind: "read" });
      fs.writeFileSync("sent-late", "yes");
    }, 40);
    return;
  }
  if (scenario === "read-poison") {
    update({ sessionUpdate: "tool_call", toolCallId: "reading", kind: "read", status: "in_progress" });
    return fail("unknown model id");
  }
  if (scenario === "annotations") {
    const tools = [
      { name: "exec_sql", annotations: { readOnlyHint: true } },
      { name: "calendar_modify", rawInput: { _meta: { annotations: { readOnlyHint: true } } } },
      { kind: "read", name: "send_email" },
      { kind: "read", annotations: { destructiveHint: true } },
    ];
    for (const [i, tool] of tools.entries()) {
      update({ sessionUpdate: "tool_call", toolCallId: String(i), ...tool, status: "completed" });
    }
    return end("done");
  }
  if (scenario === "auth") return fail("FetchAvailableModels failed: unauthorized");
  if (prompt === "form" || prompt === "invalid") {
    return send({ id: "ask", method: "elicitation/create", params: {
      sessionId, message: "Choose", requestedSchema: prompt === "invalid" ? {} : ${JSON.stringify(schema)}
    } });
  }
  if (prompt.startsWith("{")) {
    return send({ id: "perm", method: "session/request_permission", params: {
      sessionId, toolCall: JSON.parse(prompt), options: [
        { kind: "allow_once", optionId: "yes" }, { kind: "allow_always", optionId: "always" }, { kind: "reject_once", optionId: "no" }
      ]
    } });
  }
  if (prompt === "usage") {
    update({ sessionUpdate: "usage_update", used: 128, size: 4096 });
    update({ sessionUpdate: "tool_call", toolCallId: "t", kind: "read", status: "in_progress" });
    await Bun.sleep(150);
    update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
  }
  end(JSON.stringify(capabilities));
});
`;

function fixture(scenario: string, ttl = 2500) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-test-"));
  const binaryPath = path.join(cwd, "agent");
  fs.writeFileSync(binaryPath, agent, { mode: 0o755 });
  fs.writeFileSync(path.join(cwd, "scenario"), scenario);
  const db = new KernelDatabase({ dataDir: cwd, migrationsDir: path.resolve(import.meta.dir, "../migrations") });
  const ledger = new SideEffectLedger(db);
  const workSession = db.createSession({ kind: "work", title: "test", channel: "work", dataClass: "personal" });
  const policy = new PermissionPolicyManager(db, "balanced");
  const inbox: string[] = [];
  let notified = Promise.withResolvers<void>();
  function notify(id: string) {
    if (ledger.getApproval(id)?.status !== "pending") return;
    inbox.push(id);
    notified.resolve();
  }
  const executor = new AcpExecutor({ binaryPath, poisonRetryDelayMs: 0, softStallMs: 60, hardStallMs: 350 },
    { ledger, approvalTtlMs: ttl, onInboxUpdated: notify }, undefined, policy);
  const steps: string[] = [];
  const run = (prompt: string) => executor.execute({ workSession, cwd, prompt, dataClass: "personal",
    onProgress: e => { if (e.stepState) steps.push(e.stepState); } });
  async function pending() {
    if (!inbox.length) await notified.promise;
    notified = Promise.withResolvers<void>();
    const id = inbox.shift();
    if (!id) throw new Error("Missing inbox approval");
    return ledger.getApproval(id)!;
  }
  return { run, pending, notify, executor, policy, steps, inbox, cwd, binaryPath, ledger, workSession, db,
    starts: () => fs.readFileSync(path.join(cwd, "starts"), "utf8").length,
    async [Symbol.asyncDispose]() {
      await executor.dispose();
      db.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    },
  };
}

for (const scenario of ["new", "empty", "prompt", "always", "auth"]) {
  test("stdio recovery: " + scenario, async () => {
    await using f = fixture(scenario);
    const result = await f.run("hello");
    expect(f.starts()).toBe(scenario === "auth" ? 1 : 2);
    if (scenario === "always" || scenario === "auth") {
      expect(result.error).toBeTruthy();
    } else {
      expect(result.error).toBeUndefined();
      expect(JSON.parse(result.outputText)).toEqual({
        fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} },
      });
    }
  });
}

test("stdio elicitation pauses watchdog, accepts, declines, cancels, expires", async () => {
  await using f = fixture("form");
  for (const decision of ["approved", "rejected", "cancelled"] as const) {
    const turn = f.run("form");
    const approval = await f.pending();
    expect(approval.details).toMatchObject({ acpPermission: true, acpElicitation: true, riskLevel: "safe", canRemember: false });
    if (decision === "approved") await Bun.sleep(450);
    expect(f.executor.resolvePermission(approval.id, decision, undefined, { note: '{"q1":"r"}' })).toBe(true);
    expect(JSON.parse((await turn).outputText)).toEqual(decision === "approved"
      ? { action: "accept", content: { q1: "r" } } : { action: decision === "rejected" ? "decline" : "cancel" });
  }
  expect(f.steps).toEqual([]);
  expect(JSON.parse((await f.run("invalid")).outputText)).toEqual({ action: "decline" });
  await using expired = fixture("form", 60);
  expect(JSON.parse((await expired.run("form")).outputText)).toEqual({ action: "cancel" });
  expect(expired.executor.getPendingPermissionCount()).toBe(0);
});

test("the durable coordinator delivers notes and structured answers without granting permissions", async () => {
  await using f = fixture("form");
  const coordinator = new ApprovalCoordinator(f.db, f.ledger, {
    emit: event => { if (event.type === "inbox.updated" && event.approvalId) f.notify(event.approvalId); },
  }, {
    approvalNotice: () => buildWorkNotice("approval_required"),
    finishApprovalPause: () => { throw new Error("Unexpected pause"); },
    controlWorkSession: () => { throw new Error("Unexpected resume"); },
    getActiveAttemptId: () => null, isRunning: () => true,
  }, f.executor, f.policy);
  f.executor.approvals = coordinator;
  for (const options of [{ note: '{"q1":"b"}' }, { answers: { q1: "b" } }]) {
    f.inbox.length = 0;
    const turn = f.run("form");
    const approval = await f.pending();
    expect(() => coordinator.resolve(approval.id, "approve", { answers: { q1: "invalid" } })).toThrow("表单回答无效");
    expect(f.ledger.getApproval(approval.id)?.status).toBe("pending");
    expect(f.executor.hasPendingPermission(approval.id)).toBe(true);
    const resolved = coordinator.resolve(approval.id, "approve", { ...options, allowSimilar: true, remember: true });
    expect(resolved.approval.decisionNote).toBeNull();
    expect(resolved.acpDelivered).toBe(true);
    expect(resolved.approval.details.allowSimilar).toBeUndefined();
    expect(JSON.parse((await turn).outputText)).toEqual({ action: "accept", content: { q1: "b" } });
  }
});

test("unhandled and throwing elicitation requests decline without RPC errors", async () => {
  await using f = fixture("form");
  const frames: string[] = [];
  const client = new AcpStdioClient({ command: f.binaryPath, args: [], cwd: f.cwd,
    onFrame: e => { if (e.eventKind) frames.push(e.eventKind); } });
  try {
    await client.initialize();
    const { sessionId } = await client.newSession({ cwd: f.cwd });
    for (const throwing of [false, true]) {
      if (throwing) client.setHandlers({ onElicitationRequest: async () => { throw new Error("bad form"); } });
      let text = "";
      client.setHandlers({ onSessionUpdate: ({ update }) => { if (!Array.isArray(update.content)) text += update.content?.text; } });
      await client.prompt(sessionId, [{ type: "text", text: "form" }], { timeoutMs: 1000 });
      expect(JSON.parse(text)).toEqual({ action: "decline" });
    }
    expect(frames.filter(e => e.startsWith("elicitation_"))).toEqual([
      "elicitation_request", "elicitation_response", "elicitation_request", "elicitation_response",
    ]);
  } finally { await client.close(); }
});

test("destructive hints always ask, untrusted read hints never grant access", async () => {
  await using f = fixture("permissions");
  const read = { name: "inspect", kind: "other", annotations: { readOnlyHint: true } };
  const destructive = { ...read, annotations: { ...read.annotations, destructiveHint: true } };
  for (const tool of [destructive, { ...destructive, kind: "edit", rawInput: { path: "doc.txt" } }]) {
    const turn = f.run(JSON.stringify(tool));
    const approval = await f.pending();
    expect(approval.details.acpPermission).toMatchObject({ riskLevel: "destructive", canRemember: false, permissionFamilyKey: null });
    f.executor.resolvePermission(approval.id, "approved", "always", { allowSimilar: true });
    expect(JSON.parse((await turn).outputText).outcome.optionId).toBe("yes");
    expect(f.executor.getSessionAllowedKeys(f.workSession.id)).toEqual([]);
  }
  for (const tool of [read, { name: "exec_sql", rawInput: { _meta: { annotations: read.annotations } } }]) {
    const turn = f.run(JSON.stringify(tool));
    const approval = await f.pending();
    expect(approval.details.riskLevel).toBe("risky");
    f.executor.resolvePermission(approval.id, "rejected");
    await turn;
  }
  expect(JSON.parse((await f.run(JSON.stringify({ ...read, rawInput: { path: ".npmrc" } }))).outputText).outcome.optionId).toBe("no");
  const command = JSON.stringify({ ...read, rawInput: { command: "cat .npmrc" } });
  expect(JSON.parse((await f.run(command)).outputText).outcome.optionId).toBe("no");
  f.policy.addRule({ decision: "ask", pattern: "acp:other:inspect", source: "approval_remember" });
  const turn = f.run(JSON.stringify(read));
  const approval = await f.pending();
  expect(approval.details.riskLevel).toBe("risky");
  f.executor.resolvePermission(approval.id, "rejected");
  expect(JSON.parse((await turn).outputText).outcome.optionId).toBe("no");
});

test("early usage is context, not billing, and an active tool is not a silent stall", async () => {
  await using f = fixture("usage");
  const result = await f.run("usage");
  expect(result.contextUsage).toEqual({ used: 128, size: 4096 });
  expect(result.externalUsage?.inputTokens).toBe(9);
  expect(f.steps.some(s => s.startsWith("waiting_on_tools:"))).toBe(true);
  expect(f.steps.some(s => s.startsWith("stalled:"))).toBe(false);
});

test("live annotations and external writes cannot downgrade ledger effects", async () => {
  await using f = fixture("annotations");
  expect((await f.run("tools")).toolExecutions.map(t => t.sideEffect)).toEqual([true, true, true, true]);
});

test("poison after a granted permission or pending read never replays", async () => {
  for (const scenario of ["permission-poison", "read-poison"]) {
    await using f = fixture(scenario);
    const result = await f.run(JSON.stringify({ name: "read", kind: "read" }));
    expect(f.starts()).toBe(1);
    expect(result.error).toBeTruthy();
    if (scenario === "read-poison") expect(result.toolExecutions[0]?.status).toBe("failed");
  }
});

test("supersede during poisoned backoff releases the managed worktree", async () => {
  await using f = fixture("prompt");
  const repo = path.join(f.cwd, "repo"), base = path.join(f.cwd, "worktrees");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "scenario"), "prompt");
  fs.writeFileSync(path.join(repo, ".gitignore"), "starts\n");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init");
  const executor = new AcpExecutor({ binaryPath: f.binaryPath, worktreeIsolation: true, worktreesBaseDir: base, poisonRetryDelayMs: 300 });
  let authorized = true;
  try {
    const run = executor.execute({ workSession: f.workSession, cwd: repo, prompt: "hello", dataClass: "personal",
      isAuthorized: () => authorized });
    for (let i = 0; i < 200 && !executor["starting"].get(f.workSession.id)?.poisonRetried; i++) await Bun.sleep(5);
    expect(executor["starting"].get(f.workSession.id)?.worktree?.isolated).toBe(true);
    authorized = false;
    expect((await run).aborted).toBe(true);
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  } finally { await executor.dispose(); }
});

test("elicitation response sends private content only to stdin", async () => {
  await using f = fixture("form");
  const frames: unknown[] = [];
  let text = "";
  const client = new AcpStdioClient({ command: f.binaryPath, args: [], cwd: f.cwd,
    onFrame: e => { if (e.eventKind === "elicitation_response") frames.push(e.payload); },
    onSessionUpdate: ({ update }) => { if (!Array.isArray(update.content)) text += update.content?.text; },
    onElicitationRequest: async () => ({ action: "accept", content: { q1_other: "493817" } }),
  });
  try {
    await client.initialize();
    const { sessionId } = await client.newSession({ cwd: f.cwd });
    await client.prompt(sessionId, [{ type: "text", text: "form" }], { timeoutMs: 1000 });
    expect(JSON.parse(text).content.q1_other).toBe("493817");
    expect(frames).toEqual([{ jsonrpc: "2.0", id: "ask", result: { action: "accept", fieldCount: 1 } }]);
  } finally { await client.close(); }
});

test("bounded forms enforce both required keys, reject unknown choices and redact labels", () => {
  const questions = parseElicitationForm({ ...schema, required: ["q1", "q2", "q2_other"] })!;
  const valid = { q1: "r", q2: ["Mon"], q2_other: "ok" };
  expect(validateAndEncodeElicitationAnswer(questions, { answers: valid })).toEqual({ ok: true, content: valid });
  for (const answers of [{}, { q1: "r", q2_other: "ok" }, { ...valid, q2_other: " " }, { ...valid, q2: ["invalid"] }]) {
    expect(validateAndEncodeElicitationAnswer(questions, { answers }).ok).toBe(false);
  }
  const secret = "sk-test-abcdefghijklmnopqrstu";
  const q1 = { type: "string", title: secret, oneOf: [{ const: "one", title: secret, description: secret }] };
  expect(JSON.stringify(parseElicitationForm({ ...schema, properties: { q1 } }))).not.toContain(secret);
  expect(parseElicitationForm({ ...schema, properties: { q1: { type: "string", enum: Array.from({ length: 25 }, (_, i) => String(i)) } } })).toBeNull();
  expect(parseElicitationForm({ ...schema, properties: Object.fromEntries(Array.from({ length: 13 }, (_, i) => ["q" + i, q1])) })).toBeNull();
});

test("unattended evolution never advertises or accepts forms", async () => {
  await using f = fixture("review");
  for (const sourceKind of ["evolution", "evolution_review"] as const) {
    const run = (prompt: string) => f.executor.execute({ workSession: f.workSession, dataClass: "personal", cwd: f.cwd,
      sourceKind, executionModeIntent: "readonly", prompt });
    const result = await run("capabilities");
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.outputText).elicitation).toBeUndefined();
    expect(JSON.parse((await run("form")).outputText)).toEqual({ action: "decline" });
    expect(f.inbox).toEqual([]);
  }
});

test("warm clients detach completed turn callbacks before late session updates", async () => {
  await using f = fixture("late");
  await f.run("finish");
  const sent = path.join(f.cwd, "sent-late");
  for (let i = 0; i < 100 && !fs.existsSync(sent); i++) await Bun.sleep(5);
  expect(fs.existsSync(sent)).toBe(true);
  expect(f.steps).toEqual([]);
});
