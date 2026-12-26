import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { RuntimeTaskExecutor } from "../src/agent/execution/work_sessions.ts";
import { FileMemory } from "../src/agent/memory/file_memory.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { BudgetExceededError, BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import { IndeterminateSideEffectError } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamRequest, ModelToolCall } from "../src/types.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-dec12-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const usage = { inputTokens: 20, cachedTokens: 0, outputTokens: 5, estimatedCostUsd: 0 };
const call = (name: string, args = {}): ModelToolCall => ({ name, callId: crypto.randomUUID(), argumentsJson: JSON.stringify(args) });
const worker = (r: ModelProviderRequest) => r.instructions.includes("[WORK SESSION MODE");
const handoff = (r: ModelProviderRequest) => r.instructions.includes("[WORKER RESULT HANDOFF]");
const last = (r: ModelProviderRequest) => r.messages.at(-1)!.content;
type Reply = string | ModelToolCall;

function setup(reply: (request: ModelProviderRequest) => Reply | Promise<Reply> = () => "正常结束", dataDir = tempDir()) {
  const requests: ModelProviderRequest[] = [];
  const provider: ModelProvider = {
    name: "review", model: "capture", isMock: true,
    async *stream(req) {
      requests.push(req);
      const answer = await reply(req);
      yield typeof answer === "string" ? { type: "completed", text: answer, usage }
        : { type: "completed", text: "", toolCalls: [answer], usage };
    },
  };
  const app = bootstrapAssistant({ ...loadConfig([], {}), dataDir, providerMode: "mock" }, {
    provider, disableHttpServer: true, disableBackgroundTimers: true, env: { ASSISTANT_PIM_BACKEND: "memory" },
    secretStore: { kind: "local_file", get: () => null, set: () => {}, delete: () => {} },
  });
  let closed = false;
  const close = () => { if (!closed) app.shutdown(); closed = true; };
  cleanup.push(close);
  const parent = app.db.getOrCreatePrimaryBotSession();
  const spawn = (title = "旅行计划", goal = "安排上海三日游") => app.workSessions.spawnWorkSession({
    parentSessionId: parent.id, title, goal, fromCompanionTool: true,
  });
  const api = async (pathname: string, body?: object) => {
    const url = new URL(pathname, "http://localhost");
    const unused = (): never => { throw new Error("Unexpected connection settings request"); };
    const response = await handleApiRequest(new Request(url, body ? { method: "POST", body: JSON.stringify(body) } : {}), url, {
      ...app, startedAt: new Date().toISOString(), getConnectionSettings: unused, updateConnectionSettings: unused, clearConnectionSecret: unused,
    });
    expect(response.status).toBe(200);
    return response;
  };
  return { ...app, parent, requests, spawn, api, close };
}

type App = ReturnType<typeof setup>;
async function finished(app: App, id: string) {
  for (let n = 0; n < 200 && app.db.getSession(id)?.status === "active"; n++) await Bun.sleep(5);
  expect(app.db.getSession(id)?.status).toBe("completed");
}

function waiting(app: App, title: string) {
  const w = app.db.createSession({ kind: "work", title, channel: "work", taskSpecJson: JSON.stringify({
    parentSessionId: app.parent.id, goal: "安排上海三日游", pendingUpdates: [],
  }) });
  app.workSessions.requestClarification(w.id, { question: "几个人出行？", objective: false, reversible: true });
  return w.id;
}

function registerWrite(app: App, execute: () => void) {
  app.toolGateway.registerTool({
    descriptor: { name: "book_once", description: "test", parameters: { type: "object", properties: {} },
      defaultPermission: "auto_allow", egressTarget: "local", sideEffect: true, resultDataClass: "personal" },
    async execute() { execute(); return { output: "已订票 T42" }; },
  });
}

test("R01: work_only keeps original goal, answers, approved results and bounded notes, never unrelated chat", async () => {
  const app = setup();
  const id = waiting(app, "旅行计划");
  app.db.insertMessage({ sessionId: app.parent.id, role: "user", status: "committed", content: "无关的月食聊天" });
  app.workSessions.controlWorkSession(id, "update", "两人同行", { clearPendingClarification: true });
  expect(app.workSessions.getWorkSessionDetail(id).spec.pendingClarification).toBeNull();
  app.workSessions.controlWorkSession(id, "resume", "只坐高铁");
  await finished(app, id);
  app.workSessions.deliverApprovedToolOutput(id, "lookup", "车次 G123");
  await finished(app, id);
  app.workSessions.controlWorkSession(id, "pause");
  app.workSessions.controlWorkSession(id, "resume", "改为周末");
  await finished(app, id);
  const turns = app.requests.filter(worker);
  expect(turns).toHaveLength(3);
  for (const req of turns) {
    expect(req.messages).toHaveLength(1);
    for (const text of ["安排上海三日游", "几个人出行", "两人同行", "只坐高铁"]) expect(last(req)).toContain(text);
    expect(JSON.stringify(req)).not.toContain("无关的月食聊天");
  }
  expect(last(turns[1]!)).toContain("车次 G123");
  expect(last(turns[2]!)).toContain("车次 G123");
  expect(last(turns[2]!)).toContain("改为周末");
  expect(app.workSessions.getWorkSessionDetail(id).spec.pendingUpdates).toEqual([]);
});

test("R01 + R02: approval cannot answer an open question; large results are bounded on later passes", async () => {
  const app = setup();
  const id = waiting(app, "高铁票");
  const delivered = app.workSessions.deliverApprovedToolOutput(id, "lookup", "车次 G123" + "X".repeat(10_000));
  expect(delivered.resumed).toBe(false);
  expect(app.db.getSession(id)?.status).toBe("paused");
  app.workSessions.controlWorkSession(id, "resume", "两人");
  await finished(app, id);
  const notes = app.workSessions.getWorkSessionDetail(id).spec.confirmedNotes!;
  expect(notes.join("")).toContain("车次 G123");
  expect(notes.join("")).toContain("两人");
  expect(notes.join("").length).toBeLessThan(1000);
});

test("R02: real bot context exposes waiting question; unrelated chat and ambiguous references do not resume", async () => {
  const app = setup();
  const one = waiting(app, "旅行计划");
  await app.workSessions.waitForDelivery(one);
  const before = app.db.getSession(one);
  await app.runtime.sendMessage({ sessionId: app.parent.id, content: "换个话题，帮我解释月食" }).completion;
  expect(app.db.getSession(one)).toEqual(before);
  const context = last(app.requests[0]!);
  for (const text of [one, "旅行计划", "几个人出行", 'action="resume"']) expect(context).toContain(text);
  const two = waiting(app, "第二趟行程");
  for (const msg of ["两位", "回复任务：两位", "旅行计划和第二趟行程", "[系统通知：旅行计划]"]) {
    expect(app.workSessions.matchClarificationReference(app.parent.id, msg)).toBeNull();
  }
  // UX4: Prefix matching resolves the target task for Companion WITHOUT silently resuming on natural language.
  expect(app.workSessions.matchClarificationReference(app.parent.id, `${two}：三人`)?.workSessionId).toBe(two);
  expect(app.db.getSession(two)?.status).toBe("paused");
  app.workSessions.controlWorkSession(two, "resume", "三人");
  await finished(app, two);
  expect(app.db.getSession(one)).toEqual(before);
  expect(app.workSessions.matchClarificationReference(app.parent.id, "旅行计划：两人")?.workSessionId).toBe(one);
  expect(app.db.getSession(one)?.status).toBe("paused");
  app.workSessions.controlWorkSession(one, "resume", "两人");
  await finished(app, one);
  expect(app.workSessions.buildLiveWorkMap(app.parent.id)).toBeNull();
});

test("R02: Companion can resume via work_session with the actual answer in note", async () => {
  let id = "", sent = false;
  const app = setup((r) => {
    if (!worker(r) && !handoff(r) && !sent) {
      sent = true;
      return call("work_session", { action: "resume", workSessionId: id, note: "三人同行" });
    }
    return "已处理";
  });
  id = waiting(app, "旅行计划");
  await app.runtime.sendMessage({ sessionId: app.parent.id, content: "三人同行" }).completion;
  await finished(app, id);
  expect(app.workSessions.getWorkSessionDetail(id).spec.pendingClarification).toBeNull();
  expect(last(app.requests.find(worker)!)).toContain("三人同行");
});

test("R03: real DB reopen pauses only active work; double resume runs once and replays no completed write", async () => {
  const dir = tempDir(), first = setup(undefined, dir);
  const id = first.db.createSession({ kind: "work", channel: "work", taskSpecJson: JSON.stringify({ goal: "上海出差", confirmedNotes: ["只坐高铁"], pendingUpdates: [{ text: "周一出发" }] }) }).id;
  const done = first.db.createSession({ kind: "work" });
  first.db.updateSessionStatus(done.id, "completed");
  let writes = 0;
  registerWrite(first, () => writes++);
  await first.toolGateway.invoke("book_once", {}, { sessionId: id, channel: "work", contextDataClasses: ["personal"] });
  first.close();
  let steps = 0;
  const app = setup(() => steps++ === 0 ? call("book_once") : "核对完毕", dir);
  registerWrite(app, () => writes++);
  expect(app.recoveryReport.pausedWorkSessions).toBe(1);
  expect(app.db.listAuditEvents().some((e) => e.eventType === "recovery.work_sessions_paused")).toBe(true);
  expect(app.db.getSession(id)?.status).toBe("paused");
  expect(app.db.getSession(done.id)?.status).toBe("completed");
  expect(app.db.getSession(app.parent.id)?.status).toBe("active");
  app.workSessions.controlWorkSession(id, "resume");
  app.workSessions.controlWorkSession(id, "resume");
  await finished(app, id);
  expect(steps).toBe(2);
  expect(app.db.listMessages(id).filter((m) => m.role === "user")).toHaveLength(1);
  for (const text of ["上海出差", "只坐高铁", "周一出发", "book_once", "completed", "T42"]) expect(last(app.requests[0]!)).toContain(text);
  expect(writes).toBe(1);
});

test("R04: timeout stays unknown until resolve-unknown, then explicit resume does not reissue the write", async () => {
  let steps = 0, attempts = 0;
  const app = setup((r) => worker(r) && steps++ % 2 === 0 ? call("book_once") : "已完成");
  registerWrite(app, () => { attempts++; throw new IndeterminateSideEffectError("timeout"); });
  const { workSession: { id }, completion } = app.spawn();
  await completion;
  await app.workSessions.waitForDelivery(id);
  const detail = app.workSessions.getWorkSessionDetail(id);
  expect(detail.session.status).toBe("paused");
  expect(detail.factCard).toMatchObject({ status: "unknown", unknownCount: 1 });
  const msg = app.db.listMessages(app.parent.id).at(-1)!;
  expect(msg.content).toContain("核实外部结果");
  expect(msg.metadata.factCard?.status).toBe("unknown");
  const approval = app.toolGateway.ledger.listApprovals("pending")[0]!;
  expect(approval.kind).toBe("unknown_side_effect");
  await app.api(`/api/inbox/${approval.id}/resolve-unknown`, { outcome: "completed", note: "票已收到" });
  expect(app.toolGateway.ledger.getExecution(approval.toolExecutionId!)?.status).toBe("completed");
  expect(app.toolGateway.ledger.listApprovals("pending")).toHaveLength(0);
  expect(app.db.getSession(id)?.status).toBe("paused");
  app.workSessions.controlWorkSession(id, "resume");
  await finished(app, id);
  const workerReqs = app.requests.filter(worker);
  expect(workerReqs).toHaveLength(2);
  expect(last(workerReqs.at(-1)!)).toContain("票已收到");
  expect(attempts).toBe(1);
});

for (const isolated of ["execution", "approval"]) {
  test(`R04: unresolved ${isolated} alone prevents completion`, async () => {
    const app = setup();
    app.workSessions.setTaskExecutor({ name: "isolated", async execute({ workSession: { id: sessionId } }) {
      if (isolated === "execution") app.toolGateway.ledger.createExecution({ sessionId, toolName: "external", args: {}, argsHash: "x", status: "unknown", permissionMode: "auto_allow", sideEffect: true, dataClass: "personal" });
      else app.toolGateway.ledger.createApproval({ sessionId, kind: "unknown_side_effect", title: "核实", summary: "?", details: {}, bindingHash: "x" });
      return { outputText: "结束", aborted: false, toolExecutions: [] };
    } });
    const run = app.spawn();
    await run.completion;
    const detail = app.workSessions.getWorkSessionDetail(run.workSession.id);
    expect(detail.session.status).toBe("paused");
    expect(detail.factCard.unknownCount).toBe(1);
  });
}

test("R05: tool call at cap pauses, records metadata and progress; a final answer at the same cap completes", async () => {
  let looping = true;
  const app = setup((req) => worker(req) && looping ? call("workspace_read", { action: "list" }) : "正常结束");
  const runtime = new AssistantRuntime({ db: app.db, gateway: app.gateway, toolGateway: app.toolGateway, maxWorkerToolSteps: 1 });
  app.workSessions.setTaskExecutor(new RuntimeTaskExecutor(runtime));
  const { workSession: { id }, completion } = app.spawn();
  await completion;
  expect(app.db.getSession(id)?.status).toBe("paused");
  const msg = app.db.listMessages(id).at(-1)!;
  expect(msg.metadata.stepLimitReached).toBe(true);
  expect(msg.content).toContain("步数上限");
  expect(msg.content).not.toContain("这几步操作已经跑完了");
  expect(app.db.listMessages(app.parent.id).at(-1)?.content).toMatch(/步数上限.*进度已保存.*恢复/);
  looping = false;
  app.workSessions.controlWorkSession(id, "resume");
  await finished(app, id);
  expect(app.db.listMessages(id).at(-1)?.metadata.stepLimitReached).toBeUndefined();
});

async function drain(gateway: KernelGateway, request: ModelStreamRequest) {
  for await (const _ of gateway.streamModel(request)) { /* collect charges through completion */ }
}

test("R06: same turn sums settled and in-flight reservations, not other turns or released rows", async () => {
  const app = setup();
  const budget = new BudgetLedger(app.db, { turnLimitUsd: 0.05, dailyLimitUsd: 0.12 });
  let calls = 0;
  const provider: ModelProvider = { name: "meter", model: "test", isMock: false, async *stream() {
    calls++;
    yield { type: "completed", text: "ok", usage: { ...usage, estimatedCostUsd: 0.04 } };
  } };
  const gateway = new KernelGateway({ db: app.db, budget, provider, maxOutputTokensCap: 500 });
  const req = { sessionId: app.parent.id, messageId: "turn-1", instructions: "", messages: [], maxOutputTokens: 64, estimatedReserveUsd: 0.04 };
  await drain(gateway, req);
  await expect(drain(gateway, { ...req, stepIndex: 2 })).rejects.toThrow(BudgetExceededError);
  const hold = budget.reserve({ sessionId: req.sessionId, provider: "meter", model: "test", turnKey: "turn-2", reserveUsd: 0.02 });
  await expect(drain(gateway, { ...req, messageId: "turn-2" })).rejects.toThrow(/turn limit/);
  budget.release(hold.id);
  await drain(gateway, { ...req, messageId: "turn-2" });
  await expect(drain(gateway, { ...req, messageId: "turn-3", estimatedReserveUsd: 0.05 })).rejects.toThrow(/Daily budget/);
  expect(calls).toBe(2);
  expect(budget.getSummary()).toMatchObject({ settledUsd: 0.08, reservedUsd: 0 });
});

test("R06: conservative text, image and output estimates block before upstream; mock defaults to zero and normal chat fits", async () => {
  const app = setup();
  let calls = 0;
  const budget = new BudgetLedger(app.db, { dailyLimitUsd: 0.05, turnLimitUsd: 1 });
  const provider: ModelProvider = { name: "meter", model: "test", isMock: false, async *stream() {
    calls++; yield { type: "completed", text: "ok", usage };
  } };
  const gateway = new KernelGateway({ db: app.db, budget, provider, maxOutputTokensCap: 4096 });
  const req = { sessionId: app.parent.id, instructions: "", messages: [], maxOutputTokens: 64 };
  await expect(drain(gateway, { ...req, maxOutputTokens: 4096 })).rejects.toThrow(/Daily budget/);
  await expect(drain(gateway, { ...req, instructions: "X".repeat(60_000) })).rejects.toThrow(/Daily budget/);
  await expect(drain(gateway, { ...req, messages: [{ role: "user", content: "image", dataClass: "public", images: Array(9).fill({ mimeType: "image/png", dataBase64: "AA==" }) }] })).rejects.toThrow(/Daily budget/);
  expect(calls).toBe(0);
  // A realistic 60k-char live chat step (with 2048 maxOutputTokens) must fit cleanly under default $0.50 turn budget.
  const normalBudget = new BudgetLedger(app.db, { dailyLimitUsd: 5, turnLimitUsd: 0.5 });
  const normalGateway = new KernelGateway({ db: app.db, budget: normalBudget, provider, maxOutputTokensCap: 4096 });
  await drain(normalGateway, { ...req, messageId: "live-chat-turn", instructions: "X".repeat(60_000), maxOutputTokens: 2048 });
  expect(calls).toBe(1);
  const mock = new KernelGateway({ db: app.db, budget, provider: { ...provider, isMock: true }, maxOutputTokensCap: 4096 });
  await drain(mock, { ...req, maxOutputTokens: 4096 });
  expect(calls).toBe(2);
  expect(app.db.raw.query("SELECT reserved_usd FROM budget_ledger ORDER BY created_at DESC LIMIT 1").get()).toEqual({ reserved_usd: 0 });
});

test("R07: purge scrubs reference and normalized matches, preserves unrelated corrections across reload + Git", () => {
  const memoryDir = tempDir(), store = new FileMemory({ memoryDir });
  const correct = (content: string, correctedTruth: string) => store.correct(store.add({ kind: "fact", content }).memory!.id, { correctedTruth });
  const target = correct("旧的项目代号", "Saffron782").replacement!;
  correct("另一个过时代号", "SAFFRON-782");
  correct("曾经使用大号字体", "现在使用小号字体");
  const history = () => execFileSync("/usr/bin/git", ["-C", memoryDir, "log", "--all", "-p"], { encoding: "utf8" });
  expect(history()).toContain("Saffron782");
  expect(store.purge(target.id).purged).toBe(true);
  const reloaded = new FileMemory({ memoryDir });
  expect(reloaded.listCorrections().filter((c) => c.correctedTruth === null).map((c) => c.rejectedClaim).sort()).toEqual(["旧的项目代号", "另一个过时代号"].sort());
  expect(reloaded.listCorrections().some((c) => c.correctedTruth === "现在使用小号字体")).toBe(true);
  expect(reloaded.list({ status: "active" }).map((m) => m.content)).toEqual(["现在使用小号字体"]);
  expect(reloaded.search("Saffron782")).toHaveLength(0);
  for (const text of [history(), fs.readFileSync(reloaded.memoriesFile, "utf8"), fs.readFileSync(reloaded.correctionsFile, "utf8")]) {
    expect(text).not.toMatch(/saffron-?782/i);
  }
});

test("R08 + R01: updates during the pass and during digest each run once, stale digest never delivered", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let digests = 0;
  const app = setup(async (r) => {
    if (handoff(r) && ++digests === 1) { started.resolve(); await release.promise; return "过期汇报"; }
    return "最终汇报";
  });
  const prompts: string[] = [];
  app.workSessions.setTaskExecutor({ name: "race", async execute({ workSession, prompt }) {
    prompts.push(prompt);
    if (prompts.length === 1) app.workSessions.controlWorkSession(workSession.id, "update", "不去博物馆");
    return { outputText: `第${prompts.length}份结果`, aborted: false, toolExecutions: [] };
  } });
  const run = app.spawn();
  const delivery = app.workSessions.waitForDelivery(run.workSession.id);
  await started.promise;
  app.workSessions.controlWorkSession(run.workSession.id, "update", "加上外滩");
  release.resolve();
  await run.completion;
  await delivery;
  expect(prompts).toHaveLength(3);
  expect(prompts[1]).toContain("不去博物馆");
  for (const text of ["安排上海三日游", "不去博物馆", "加上外滩"]) expect(prompts[2]).toContain(text);
  expect(digests).toBe(2);
  expect(app.db.listMessages(app.parent.id).map((m) => m.content)).toEqual(["最终汇报"]);
  expect(app.workSessions.getWorkSessionDetail(run.workSession.id).spec.pendingUpdates).toEqual([]);
  expect(app.db.getSession(run.workSession.id)?.status).toBe("completed");
});

for (const event of ["cancel", "unknown"]) {
  test(`R04 + R08: ${event} during handoff overrides stale success`, async () => {
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const app = setup(async (r) => {
      if (handoff(r)) { started.resolve(); await release.promise; }
      return "过期的成功消息";
    });
    const { workSession: { id }, completion } = app.spawn();
    const delivery = app.workSessions.waitForDelivery(id);
    await started.promise;
    if (event === "cancel") app.workSessions.controlWorkSession(id, "cancel");
    else app.toolGateway.ledger.createApproval({ sessionId: id, kind: "unknown_side_effect", title: "核实", summary: "?", details: {}, bindingHash: "x" });
    release.resolve();
    await completion;
    await delivery;
    expect(app.db.getSession(id)?.status).toBe(event === "cancel" ? "cancelled" : "paused");
    const messages = app.db.listMessages(app.parent.id);
    if (event === "cancel") expect(messages).toHaveLength(0);
    else expect(messages.at(-1)?.content).toContain("核实外部结果");
    expect(messages.some((m) => m.content.includes("过期的成功消息"))).toBe(false);
  });
}

for (const mode of ["throw", "empty"]) {
  test(`R09: ${mode} auto-summary preserves transcript, memory and main chat; manual summary still works`, async () => {
    const app = setup(() => { if (mode === "throw") throw new Error("offline"); return "  "; });
    const { sessionId } = app.sideChats.createSideChat({ topic: "颜色" });
    app.db.insertMessage({ sessionId, role: "user", status: "committed", content: "我选蓝色" });
    app.db.insertMessage({ sessionId, role: "assistant", status: "committed", content: "需要示意图吗？" });
    const original = app.db.listMessages(sessionId);
    await expect(app.sideChats.distillSideChatAuto(sessionId, { toMemory: true })).rejects.toThrow(/自动总结失败.*保留.*重试.*手动/);
    expect(app.sideChats.getSideChat(sessionId)?.status).toBe("active");
    expect(app.db.listMessages(sessionId)).toEqual(original);
    expect(app.db.listMessages(app.parent.id)).toHaveLength(0);
    expect(app.memoryStore.list()).toHaveLength(0);
    const manual = await app.sideChats.distillSideChatAuto(sessionId, { toMemory: true, summary: "确定使用蓝色" });
    expect(manual.distilledSummary).toBe("确定使用蓝色");
    expect(app.memoryStore.list().map((m) => m.content)).toEqual(["确定使用蓝色"]);
  });
}

test("R09: successful mock auto-summary still distills", async () => {
  const app = setup(() => "决定采用蓝色");
  const { sessionId } = app.sideChats.createSideChat({ topic: "配色" });
  app.db.insertMessage({ sessionId, role: "user", status: "committed", content: "蓝色吧" });
  const side = await app.sideChats.distillSideChatAuto(sessionId, { toMemory: true });
  expect(side.status).toBe("distilled");
  expect(app.memoryStore.list()[0]?.content).toBe("决定采用蓝色");
});

test("Artifact: only the digest input is truncated; /api/work exposes the complete version and final marker", async () => {
  const output = "文".repeat(14_000) + "END-唯一标记";
  const app = setup((r) => worker(r) ? output : "报告摘要");
  const run = app.spawn();
  await app.workSessions.waitForDelivery(run.workSession.id);
  await run.completion;
  const marker = `[注：以上摘要输入已截断，完整正文共 ${output.length} 字符，请在「待处理与事务」查看对应产物版本]`;
  const input = last(app.requests.find(handoff)!);
  expect(input).toContain(marker);
  expect(input).not.toContain("END-唯一标记");
  expect(app.db.listMessages(app.parent.id).at(-1)?.content).toContain(marker);
  const response = await app.api("/api/work");
  const data = await response.json() as { artifacts: Array<{ content: string; sessionId: string; version: number }> };
  expect(data.artifacts[0]).toMatchObject({ sessionId: run.workSession.id, version: 1, content: output });
});
