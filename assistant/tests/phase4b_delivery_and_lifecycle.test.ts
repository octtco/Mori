import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProviderRequest, RuntimeEvent } from "../src/types.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function setup(reply: (body: string, req: ModelProviderRequest) => Promise<string> = async (body) => body,
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "phase4b-"))) {
  const pushes: string[] = [], requests: ModelProviderRequest[] = [], events: RuntimeEvent[] = [];
  const app = bootstrapAssistant({ ...loadConfig([], {}), dataDir, providerMode: "mock" }, {
    disableHttpServer: true, disableBackgroundTimers: true, deliveryCoalesceMs: 60_000,
    env: { ASSISTANT_PIM_BACKEND: "memory" }, secretStore: new LocalFileSecretStore(dataDir),
    fetchImpl: (async (_, init) => {
      pushes.push(String(init?.body));
      return new Response("{}");
    }) as typeof fetch,
    taskExecutor: { name: "test", async execute({ workSession, prompt }) {
      return { outputText: prompt.includes("更新版") ? "更新版" : "产出-" + workSession.title, toolExecutions: [], aborted: false };
    } },
    provider: { name: "test", model: "test", isMock: true, async *stream(req) {
      requests.push(req);
      const text = await reply(req.messages.at(-1)!.content, req);
      yield { type: "completed", text, usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, estimatedCostUsd: 0 } };
    } },
  });
  cleanup.push(async () => { await app.shutdownGracefully(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  app.notifications.updateSettings({ enabled: true, deviceKey: "phase4b-test-device" });
  app.runtime.subscribe((e) => events.push(e));
  const parent = app.db.getOrCreatePrimaryBotSession().id;
  const { workSessions: manager } = app;
  const spawn = (title: string, opts: Partial<Parameters<typeof manager.spawnWorkSession>[0]> = {}) =>
    manager.spawnWorkSession({ title, goal: title, parentSessionId: parent, fromCompanionTool: true, ...opts });
  const messages = (id = parent) => app.db.listMessages(id).filter((m) => m.metadata.workerDigest);
  const detail = (id: string) => manager.getWorkSessionDetail(id);
  const completed = () => events.filter((e) => e.type === "work.updated" && e.status === "completed");
  const api = async (route: string, body = {}, expectedStatus = 200) => {
    const url = new URL(route, "http://phase4b.test");
    const unused = (): never => { throw new Error("unexpected settings request"); };
    const res = await handleApiRequest(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, {
      ...app, startedAt: new Date().toISOString(), getConnectionSettings: unused, updateConnectionSettings: unused, clearConnectionSecret: unused,
    });
    expect(res.status).toBe(expectedStatus);
  };
  return { ...app, dataDir, parent, manager, spawn, messages, detail, completed, requests, pushes, events, api };
}

test("P4-A01 五项 L1 在主聊忙时共享等待器，事务 A 后不抢话，空闲后一次摘要、一次 Bark", async () => {
  const app = setup(async () => "五项汇报");
  const idle = Promise.withResolvers<void>();
  let waits = 0;
  app.runtime.waitForSessionIdle = async (id) => { expect(id).toBe(app.parent); waits++; await idle.promise; };
  app.db.insertMessage({ sessionId: app.parent, role: "user", content: "历史私密聊天", status: "committed" });
  const runs = Array.from({ length: 5 }, (_, i) => app.spawn("任务" + i));
  await Promise.all(runs.map((r) => r.completion));
  for (const { workSession: { id } } of runs) {
    const { spec, artifacts } = app.detail(id);
    expect(spec.deliveryIntent).toMatchObject({ state: "pending", attentionLevel: "L1", kind: "completed" });
    expect(spec.deliveryIntent?.deliveryKey).toBe(id + ":1:completed:" + spec.lastOutcome?.attemptId);
    expect(app.db.listWorkAttempts(id, 1)[0]?.artifactId).toBe(artifacts[0]!.id);
  }
  const flush = app.manager.flushPendingDeliveries();
  expect(waits).toBe(1);
  expect(app.messages()).toHaveLength(0);
  expect(app.completed()).toHaveLength(0);
  expect(app.requests).toHaveLength(0);
  idle.resolve();
  await flush;
  expect(app.requests).toHaveLength(1);
  expect(app.requests[0]!.messages).toHaveLength(1);
  expect(JSON.stringify(app.requests)).not.toContain("历史私密聊天");
  expect(app.messages()).toHaveLength(1);
  const msg = app.messages()[0]!;
  const batch = msg.metadata.workerDeliveryBatch as { items: unknown[]; deliveryBatchId: string; highestAttentionLevel: string };
  expect(batch.items).toHaveLength(5);
  expect(batch.highestAttentionLevel).toBe("L1");
  expect(msg.metadata.workerDigest).toEqual(batch.items[0]);
  expect(app.completed()).toHaveLength(5);
  for (const run of runs) expect(app.detail(run.workSession.id).spec.deliveryIntent).toMatchObject({
    state: "delivered", deliveredMessageId: msg.id, batchId: batch.deliveryBatchId,
  });
  expect(app.pushes).toHaveLength(1);
  expect(app.pushes[0]).toContain("任务已完成");
  expect(app.pushes[0]).not.toContain("五项汇报");
  app.runtime.emit({ type: "message.created", sessionId: app.parent, message: msg });
  expect(app.pushes).toHaveLength(1);
});

test("P4-A02 两项澄清独立交付，保留各自的操作卡与建议，恢复只影响目标任务", async () => {
  const app = setup();
  const ids = ["几点", "哪里"].map((question) => {
    const { id } = app.db.createSession({ kind: "work", parentSessionId: app.parent,
      taskSpecJson: JSON.stringify({ parentSessionId: app.parent, goal: question }) });
    app.manager.requestClarification(id, { question, objective: false, reversible: true, answerFromContext: question + "建议" });
    return id;
  });
  await app.manager.flushPendingDeliveries();
  expect(app.messages()).toHaveLength(2);
  for (const [i, question] of ["几点", "哪里"].entries()) {
    const meta = app.messages()[i]!.metadata;
    expect(meta.workerDeliveryBatch).toBeUndefined();
    expect(meta.workClarification).toMatchObject({ workSessionId: ids[i], question, suggestedAnswer: question + "建议" });
    expect(meta.workSessionCard).toMatchObject({ workSessionId: ids[i], status: "paused" });
    expect(meta.factCard?.status).toBe("paused");
  }
  app.manager.controlWorkSession(ids[0]!, "resume", "八点");
  await app.manager.waitForDelivery(ids[0]!);
  expect(app.detail(ids[0]!).session.status).toBe("completed");
  expect(app.detail(ids[1]!).spec.pendingClarification?.question).toBe("哪里");
});

for (const action of ["cancel", "update", "unknown"] as const) {
  test("P4-A03 摘要中单项 " + action + "，丢弃整份过期文案并重算", async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let calls = 0;
    const app = setup(async (body) => {
      if (++calls === 1) { entered.resolve(); await release.promise; return "过期摘要"; }
      return body;
    });
    const a = app.spawn("保留"), b = app.spawn("旧内容");
    const id = b.workSession.id;
    await Promise.all([a.completion, b.completion]);
    const flush = app.manager.flushPendingDeliveries();
    await entered.promise;
    expect(app.detail(id).spec.deliveryIntent?.state).toBe("claimed");
    if (action === "unknown") app.toolGateway.ledger.createApproval({ sessionId: id, kind: "unknown_side_effect",
      title: "核实", summary: "?", details: {}, bindingHash: "test" });
    else app.manager.controlWorkSession(id, action, "更新版");
    expect(app.completed()).toHaveLength(0);
    release.resolve();
    await flush;
    await app.manager.waitForDelivery(id);
    expect(calls).toBeGreaterThanOrEqual(2);
    const body = app.messages().map((m) => m.content).join("");
    expect(body).toContain("产出-保留");
    expect(body).not.toContain("产出-旧内容");
    expect(body).not.toContain("过期摘要");
    expect(app.completed()).toHaveLength(action === "update" ? 2 : 1);
    if (action === "update") expect(body).toContain("更新版");
    if (action === "cancel") expect(app.detail(id).spec.deliveryIntent?.state).toBe("suppressed");
    if (action === "unknown") {
      expect(app.detail(id).spec.lastOutcome?.kind).toBe("unknown");
      expect(app.detail(id).spec.deliveryIntent?.attentionLevel).toBe("L2");
      expect(body).toContain("核实外部结果");
    }
  });
}

test("P4-A04 崩溃边界，启动续投 pending，Watchdog 只接管过期租约且重复扫描不重发", async () => {
  const first = setup();
  const a = first.spawn("待投"), b = first.spawn("已认领");
  await Promise.all([a.completion, b.completion]);
  const id = b.workSession.id;
  const claim = first.detail(id).spec;
  Object.assign(claim.deliveryIntent!, { state: "claimed", batchId: "other", leaseUntil: new Date(Date.now() + 60_000).toISOString() });
  first.db.updateSessionTaskSpec(id, JSON.stringify(claim));
  first.shutdown();
  const app = setup(undefined, first.dataDir);
  await app.manager.flushPendingDeliveries();
  expect(app.messages()).toHaveLength(1);
  expect(app.detail(id).spec.deliveryIntent?.state).toBe("claimed");
  claim.deliveryIntent!.leaseUntil = new Date(0).toISOString();
  app.db.updateSessionTaskSpec(id, JSON.stringify(claim));
  await app.recoveryWatchdog.runSweep();
  await app.manager.flushPendingDeliveries();
  await app.recoveryWatchdog.runSweep();
  await app.manager.flushPendingDeliveries();
  expect(app.messages()).toHaveLength(2);
  expect(app.detail(id).spec.deliveryIntent).toMatchObject({ state: "delivered", deliveredMessageId: app.messages()[1]!.id });
  expect(app.db.listWorkAttempts(id)).toHaveLength(1);
});

test("P4-A05 四元组隔离与跨项目 handoff，受限任务零云端调用", async () => {
  const app = setup(async () => "合批正文禁止交接");
  const side = app.db.createSession({ kind: "bot", channel: "web_sidechat" });
  const a = app.spawn("主项", { projectId: "a" });
  const runs = [a, app.spawn("同桶私有材料", { projectId: "a" }), app.spawn("跨项目", { projectId: "b" }),
    app.spawn("需外发授权", { projectId: "a", allowRestrictedModelEgress: true }),
    app.spawn("不同密级", { projectId: "a", dataClass: "public" }),
    app.spawn("机密", { projectId: "a", dataClass: "restricted", allowRestrictedModelEgress: true }),
    app.spawn("旁聊", { projectId: "a", parentSessionId: side.id })];
  await Promise.all(runs.map((r) => r.completion));
  await app.manager.flushPendingDeliveries();
  expect(app.messages()).toHaveLength(5);
  expect(app.messages(side.id)).toHaveLength(1);
  expect(app.requests).toHaveLength(5);
  expect(app.messages().filter((m) => m.metadata.workerDeliveryBatch)).toHaveLength(1);
  expect(app.messages().find((m) => m.dataClass === "restricted")?.content).toContain("产出-");
  const localOnly = app.detail(runs[5]!.workSession.id).artifacts[0]!.content;
  expect(JSON.stringify(app.requests)).not.toContain(localOnly);
  const target = app.spawn("交接", { projectId: "b", handoffFromWorkSessionId: a.workSession.id });
  await target.completion;
  const ctx = JSON.stringify(app.detail(target.workSession.id).spec.handoffContext);
  expect(ctx).toContain("产出-主项");
  expect(ctx).not.toContain("合批正文禁止交接");
  expect(ctx).not.toContain("同桶私有材料");
});

for (const enabled of [true, false]) {
  test("P4-A06 审批归属与独立开关 enabled=" + enabled, async () => {
    const app = setup();
    app.notifications.updateSettings({ notifyOnApprovalRequired: enabled, notifyOnWorkPaused: true });
    app.manager.setTaskExecutor({ name: "approval", async execute({ workSession }) {
      const approval = app.toolGateway.ledger.createApproval({ sessionId: workSession.id, kind: "tool_approval",
        title: "敏感标题", summary: "审批", details: { acpPermission: true }, bindingHash: "test" });
      app.runtime.emit({ type: "inbox.updated", approvalId: approval.id });
      return { outputText: "", aborted: false, toolExecutions: [], pendingApprovalId: approval.id };
    } });
    const run = app.spawn("后台审批");
    await run.completion;
    await app.manager.flushPendingDeliveries();
    expect(app.detail(run.workSession.id).spec.deliveryIntent?.approvalAlreadyNotified).toBe(enabled);
    expect(app.pushes).toHaveLength(enabled ? 1 : 0);
    if (enabled) expect(app.pushes[0]).toContain("待你确认");
    expect(app.messages()).toHaveLength(1);
  });
}

test("P4-A07 T5 同步撤销在途摘要并重新交付幸存项，已交付批次按项清理", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const app = setup(async (body, req) => {
    if (!signal) { signal = req.signal; entered.resolve(); await release.promise; return "撤销前正文"; }
    return body;
  });
  const src = app.db.insertMessage({ sessionId: app.parent, role: "user", content: "撤回原话", status: "committed" });
  const a = app.spawn("撤回项", { sourceKind: "user_turn", sourceMessageIds: [src.id], callerScope: "full_trust" });
  const b = app.spawn("正常项"), c = app.spawn("兄弟项");
  await Promise.all([a.completion, b.completion, c.completion]);
  const flush = app.manager.flushPendingDeliveries();
  await entered.promise;
  const handoff = app.traceQueries.findTraces({ limit: 20 }).find((t) => t.rootKind === "work_handoff")!;
  expect(handoff.status).toBe("running");
  app.forgetAndBackup.forget({ sourceRef: "message:" + src.id });
  expect(signal?.aborted).toBe(true);
  release.resolve();
  await flush;
  const timeline = app.traceQueries.getTimeline(handoff.traceId)!;
  expect(timeline.run.status).toBe("aborted");
  const span = timeline.spans.find((s) => s.kind === "work_handoff")!;
  expect(span).toMatchObject({ status: "aborted", errorCode: "work_handoff_aborted" });
  expect(span.endedAt).toBeTruthy();
  expect(app.detail(a.workSession.id).spec.deliveryIntent).toBeNull();
  expect(app.messages()).toHaveLength(1);
  expect(JSON.stringify(app.messages())).not.toMatch(/撤回项|撤销前正文/);
  app.forgetAndBackup.forget({ sourceRef: "session:" + b.workSession.id });
  expect(JSON.stringify(app.messages())).not.toContain(b.workSession.id);
  expect(JSON.stringify(app.messages())).toContain(c.workSession.id);
  expect(app.detail(c.workSession.id).spec.deliveryIntent?.state).toBe("delivered");
});

for (const format of ["manifest", "sqlite"]) {
  test("P4-A08 T6 " + format + " 恢复门禁，解除暂停后显式续投", async () => {
    const app = setup();
    const run = app.spawn("待恢复");
    await run.completion;
    const gen = app.manager.getOwnerGeneration();
    if (format === "manifest") {
      const snapshot = app.forgetAndBackup.createManifestBackup("4b");
      await app.api("/api/backups/manifest/restore", { snapshotDir: snapshot.snapshotDir });
    } else {
      const snapshot = app.backupService.createBackup("4b");
      await app.api("/api/backups/restore", { filename: snapshot.filename });
    }
    expect(app.manager.getOwnerGeneration()).toBeGreaterThan(gen);
    expect(app.db.getState("restore_paused")).toBe("true");
    await app.recoveryWatchdog.runSweep();
    await app.manager.flushPendingDeliveries();
    expect(app.messages()).toHaveLength(0);
    expect(app.requests).toHaveLength(0);
    expect(app.pushes).toHaveLength(0);
    await app.api("/api/system/clear-restore-pause");
    await app.manager.flushPendingDeliveries();
    expect(app.messages()).toHaveLength(1);
    expect(app.detail(run.workSession.id).spec.deliveryIntent?.state).toBe("delivered");
  });
}


test("L0 主动暂停和取消不通知，孤儿、初始离线、执行中断线、执行异常各发一条 L2", async () => {
  const app = setup();
  const paused = app.spawn("静默暂停"), cancelled = app.spawn("静默取消");
  app.manager.controlWorkSession(paused.workSession.id, "pause");
  app.manager.controlWorkSession(cancelled.workSession.id, "cancel");
  await Promise.all([paused.completion, cancelled.completion]);
  for (const run of [paused, cancelled]) expect(app.detail(run.workSession.id).spec.deliveryIntent)
    .toMatchObject({ state: "suppressed", attentionLevel: "L0" });
  const orphan = app.db.createSession({ kind: "work", parentSessionId: app.parent, title: "孤儿",
    taskSpecJson: JSON.stringify({ parentSessionId: app.parent, goal: "孤儿" }) });
  await app.recoveryWatchdog.runSweep();
  let offline = true;
  app.manager.setTaskExecutor({
    name: "remote_node",
    resolveNodeRoute: () => ({ status: offline ? "offline" : "ready", targetNodeId: "mac", isLocal: false }),
    async execute() {
      offline = true;
      return { outputText: "", toolExecutions: [], aborted: false, deviceOffline: true, waitingForNodeId: "mac" };
    },
  });
  const queued = app.spawn("离线", { nodeId: "mac" });
  offline = false;
  const disconnected = app.spawn("断线", { nodeId: "mac" });
  await disconnected.completion;
  app.manager.setTaskExecutor({ name: "throwing", async execute() { throw new Error("异常中止"); } });
  const failed = app.spawn("异常");
  await expect(failed.completion).rejects.toThrow("异常中止");
  await app.manager.flushPendingDeliveries();
  expect(app.messages()).toHaveLength(4);
  expect(app.detail(orphan.id).spec.lastOutcome).toMatchObject({ kind: "blocked", reason: "needs_human" });
  expect(app.detail(failed.workSession.id).spec.deliveryIntent).toMatchObject({ kind: "failed", state: "delivered" });
  expect(app.db.listWorkAttempts(queued.workSession.id)).toHaveLength(0);
  expect(app.db.listWorkAttempts(disconnected.workSession.id)[0]?.status).toBe("paused");
  for (const run of [queued, disconnected]) {
    const { deliveryIntent: intent } = app.detail(run.workSession.id).spec;
    expect(intent).toMatchObject({ kind: "waiting_for_device", attentionLevel: "L2", state: "delivered" });
    expect(app.db.getMessage(intent!.deliveredMessageId!)?.metadata.waitingForDevice)
      .toMatchObject({ workSessionId: run.workSession.id, waitingForNodeId: "mac" });
  }
  expect(app.requests).toHaveLength(0);
  expect(app.completed()).toHaveLength(0);
});

test("父会话在摘要期间开始新轮次，晚到补充要求先于交付生效", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const chatting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const app = setup(async (body, req) => {
    if (!req.instructions.includes("[WORKER RESULT HANDOFF]")) {
      chatting.resolve();
      await finish.promise;
      return "主聊回复";
    }
    if (body.includes("更新版")) return "新汇报";
    started.resolve();
    await release.promise;
    return "过期汇报";
  });
  const run = app.spawn("计划");
  await run.completion;
  const flush = app.manager.flushPendingDeliveries();
  await started.promise;
  const turn = app.runtime.sendMessage({ sessionId: app.parent, content: "补充要求" });
  await chatting.promise;
  const waiting = Promise.withResolvers<void>();
  const waitIdle = app.runtime.waitForSessionIdle.bind(app.runtime);
  app.runtime.waitForSessionIdle = (id) => { waiting.resolve(); return waitIdle(id); };
  release.resolve();
  await waiting.promise;
  expect(app.messages()).toHaveLength(0);
  app.manager.controlWorkSession(run.workSession.id, "update", "更新版");
  finish.resolve();
  await turn.completion;
  await flush;
  await app.manager.waitForDelivery(run.workSession.id);
  expect(app.messages().map((m) => m.content)).toEqual(["新汇报"]);
  expect(app.completed()).toHaveLength(1);
});

test("T6 等待在途摘要退出，快照中的旧租约在解除暂停后可重新认领", async () => {
  const entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let first = true;
  const app = setup(async (_, req) => {
    if (!first) return "恢复后";
    first = false;
    req.signal!.addEventListener("abort", () => aborted.resolve(), { once: true });
    entered.resolve();
    await release.promise;
    return "恢复前";
  });
  const run = app.spawn("恢复竞态");
  await run.completion;
  const flush = app.manager.flushPendingDeliveries();
  await entered.promise;
  const snapshot = app.backupService.createBackup("claimed");
  let restored = false;
  const restore = app.api("/api/backups/restore", { filename: snapshot.filename }).then(() => { restored = true; });
  await aborted.promise;
  expect(restored).toBe(false);
  expect(app.db.getState("restore_paused")).toBe("true");
  release.resolve();
  await Promise.all([flush, restore]);
  expect(app.messages()).toHaveLength(0);
  expect(app.pushes).toHaveLength(0);
  expect(app.detail(run.workSession.id).spec.deliveryIntent?.state).toBe("pending");
  await app.api("/api/system/clear-restore-pause");
  await app.manager.flushPendingDeliveries();
  expect(app.messages().map((m) => m.content)).toEqual(["恢复后"]);
});

test("关闭通知开关后合批、暂停及澄清均保持静默", async () => {
  const app = setup();
  app.notifications.updateSettings({ notifyOnWorkCompleted: false, notifyOnWorkPaused: false, notifyOnClarification: false });
  await Promise.all([app.spawn("一").completion, app.spawn("二").completion]);
  const pending = app.spawn("请确认");
  app.manager.requestClarification(pending.workSession.id, { question: "时间？", objective: false, reversible: true });
  await pending.completion;
  app.manager.setTaskExecutor({ name: "blocked", async execute() {
    return { outputText: "", error: "出错", aborted: false, toolExecutions: [] };
  } });
  await app.spawn("失败").completion;
  await app.manager.flushPendingDeliveries();
  expect(app.messages()).toHaveLength(3);
  expect(app.pushes).toHaveLength(0);
});

test("审批 Bark 晚于事务 A，主聊恢复空闲后事务 B 仍记录去重标记", async () => {
  const app = setup();
  const idle = Promise.withResolvers<void>();
  app.runtime.waitForSessionIdle = () => idle.promise;
  app.manager.setTaskExecutor({ name: "approval", async execute({ workSession }) {
    const { id } = app.toolGateway.ledger.createApproval({ sessionId: workSession.id, kind: "tool_approval",
      title: "确认", summary: "审批", details: { acpPermission: true }, bindingHash: "test" });
    return { outputText: "", aborted: false, toolExecutions: [], pendingApprovalId: id };
  } });
  const run = app.spawn("晚到审批");
  await run.completion;
  const spec = app.detail(run.workSession.id).spec;
  expect(spec.deliveryIntent?.approvalAlreadyNotified).toBe(false);
  app.runtime.emit({ type: "inbox.updated", approvalId: spec.pendingApprovalId! });
  expect(app.pushes).toHaveLength(1);
  idle.resolve();
  await app.manager.flushPendingDeliveries();
  expect(app.detail(run.workSession.id).spec.deliveryIntent?.approvalAlreadyNotified).toBe(true);
  expect(app.messages()[0]!.metadata.workerDigest).toMatchObject({ approvalAlreadyNotified: true });
  expect(app.pushes).toHaveLength(1);
});

test("主聊忙时补充澄清只记录笔记，收窄问题保留 L2，明确清除才撤销", async () => {
  const app = setup();
  const idle = Promise.withResolvers<void>();
  app.runtime.waitForSessionIdle = () => idle.promise;
  const ask = () => {
    const { id } = app.db.createSession({ kind: "work", parentSessionId: app.parent,
      taskSpecJson: JSON.stringify({ parentSessionId: app.parent, goal: "安排" }) });
    app.manager.requestClarification(id, { question: "何时何地？", objective: false, reversible: true });
    return id;
  };
  const partial = ask(), cleared = ask(), noNote = ask();
  const key = app.detail(partial).spec.deliveryIntent!.deliveryKey;
  app.manager.controlWorkSession(partial, "update", "周五");
  expect(app.detail(partial).spec.pendingClarification?.question).toBe("何时何地？");
  app.manager.controlWorkSession(partial, "update", "下午", { remainingQuestion: "地点？" });
  app.manager.controlWorkSession(cleared, "update", "周五在家", { clearPendingClarification: true });
  app.manager.controlWorkSession(noNote, "update", undefined, { clearPendingClarification: true });
  expect(app.detail(partial).spec.deliveryIntent).toMatchObject({ deliveryKey: key, state: "pending" });
  for (const id of [cleared, noNote]) {
    expect(app.detail(id).spec.pendingClarification).toBeNull();
    expect(app.detail(id).spec.deliveryIntent?.state).toBe("suppressed");
  }
  idle.resolve();
  await app.manager.flushPendingDeliveries();
  for (const id of [partial, cleared, noNote]) {
    expect(app.detail(id).session.status).toBe("paused");
    expect(app.db.listWorkAttempts(id)).toHaveLength(0);
  }
  expect(app.messages()).toHaveLength(1);
  expect(app.messages()[0]!.metadata.workClarification).toMatchObject({ workSessionId: partial, question: "地点？" });
  expect(app.messages()[0]!.content).toContain("地点？");
  expect(app.messages()[0]!.content).not.toContain("何时何地");
});

test("暂停任务的临时约束更新保留同一 L2 事件并按新修订交付", async () => {
  const app = setup();
  const idle = Promise.withResolvers<void>();
  app.runtime.waitForSessionIdle = () => idle.promise;
  const { id } = app.db.createSession({ kind: "work", parentSessionId: app.parent,
    taskSpecJson: JSON.stringify({ parentSessionId: app.parent, goal: "行程" }) });
  app.manager.requestClarification(id, { question: "日期？", objective: false, reversible: true });
  const eventId = app.detail(id).spec.deliveryIntent!.eventId;
  app.manager.controlWorkSession(id, "update", undefined, { temporaryOverride: { instruction: "仅列出周末" } });
  idle.resolve();
  await app.manager.flushPendingDeliveries();
  expect(app.detail(id).spec.deliveryIntent).toMatchObject({ eventId, deliveryKey: id + ":2:" + eventId, state: "delivered" });
  expect(app.messages()).toHaveLength(1);
  expect(app.detail(id).session.status).toBe("paused");
  expect(app.db.listWorkAttempts(id)).toHaveLength(0);
});

test("已认领的澄清在二次等待主聊时收窄，正文和卡片均使用事务 B 的问题", async () => {
  const app = setup();
  const waiting = Promise.withResolvers<void>(), idle = Promise.withResolvers<void>();
  app.runtime.isSessionActive = () => true;
  let waits = 0;
  app.runtime.waitForSessionIdle = async () => {
    if (++waits === 2) { waiting.resolve(); await idle.promise; }
  };
  const { id } = app.db.createSession({ kind: "work", parentSessionId: app.parent,
    taskSpecJson: JSON.stringify({ parentSessionId: app.parent, goal: "行程" }) });
  app.manager.requestClarification(id, { question: "日期和地点？", objective: false, reversible: true });
  await waiting.promise;
  expect(app.detail(id).spec.deliveryIntent?.state).toBe("claimed");
  app.manager.controlWorkSession(id, "update", "明天", { remainingQuestion: "地点？" });
  idle.resolve();
  await app.manager.waitForDelivery(id);
  expect(app.messages()[0]!.metadata.workClarification).toMatchObject({ question: "地点？" });
  expect(app.messages()[0]!.content).not.toContain("日期和地点");
  expect(app.db.listWorkAttempts(id)).toHaveLength(0);
});

for (const enabled of [false, true]) {
  test("unknown 更新保持暂停，晚到的审批通知只遵守审批开关 enabled=" + enabled, async () => {
    const app = setup();
    const idle = Promise.withResolvers<void>();
    app.runtime.waitForSessionIdle = () => idle.promise;
    app.notifications.updateSettings({ notifyOnApprovalRequired: enabled, notifyOnWorkPaused: true });
    let approvalId = "", executions = 0;
    app.manager.setTaskExecutor({ name: "unknown", async execute({ workSession }) {
      executions++;
      approvalId = app.toolGateway.ledger.createApproval({ sessionId: workSession.id, kind: "unknown_side_effect",
        title: "核实", summary: "未知结果", details: {}, bindingHash: "test" }).id;
      return { outputText: "", aborted: false, toolExecutions: [] };
    } });
    const run = app.spawn("核实外部操作");
    await run.completion;
    const id = run.workSession.id, before = app.detail(id).spec;
    expect(before.pendingApprovalId).toBeNull();
    expect(before.lastOutcome?.kind).toBe("unknown");
    expect(before.deliveryIntent).toMatchObject({ approvalId, state: "pending", approvalAlreadyNotified: false });
    app.manager.controlWorkSession(id, "update", "先记录，不要重试");
    expect(app.detail(id).session.status).toBe("paused");
    expect(app.detail(id).spec.lastOutcome).toEqual(before.lastOutcome);
    expect(app.detail(id).spec.deliveryIntent?.state).toBe("pending");
    app.runtime.emit({ type: "inbox.updated", approvalId });
    expect(app.pushes).toHaveLength(enabled ? 1 : 0);
    idle.resolve();
    await app.manager.waitForDelivery(id);
    expect(executions).toBe(1);
    expect(app.detail(id).spec.deliveryIntent).toMatchObject({ approvalId, state: "delivered", approvalAlreadyNotified: enabled });
    expect(app.messages()).toHaveLength(1);
    expect(app.messages()[0]!.metadata.workerDigest).toMatchObject({ approvalId, finalStatus: "unknown", approvalAlreadyNotified: enabled });
    expect(app.pushes).toHaveLength(enabled ? 1 : 0);
    if (enabled) expect(app.pushes[0]).toContain("待你确认");
  });
}

test("重启先恢复远程运行中的 attempt，普通孤儿单独暂停，设备上线只续跑远程任务", async () => {
  const first = setup();
  const create = (nodeId: string) => {
    const { id } = first.db.createSession({ kind: "work", parentSessionId: first.parent, title: nodeId,
      taskSpecJson: JSON.stringify({ parentSessionId: first.parent, goal: "恢复 " + nodeId, nodeId,
        nodePolicy: nodeId === "local" ? "local" : "pinned_node" }) });
    first.db.createWorkAttempt({ taskId: id, taskRevision: 1, ownerGeneration: first.manager.getOwnerGeneration() });
    return id;
  };
  const remote = create("mac"), local = create("local");
  first.shutdown();
  const app = setup(undefined, first.dataDir);
  expect(app.recoveryReport.pausedWorkSessions).toBe(2);
  expect(app.detail(remote).spec.waitingForNodeId).toBe("mac");
  expect(app.db.listWorkAttempts(remote)[0]!.status).toBe("paused");
  expect(app.detail(local).spec.deliveryIntent?.kind).toBe("paused");
  await app.manager.flushPendingDeliveries();
  expect(app.detail(remote).spec.deliveryIntent).toMatchObject({ kind: "waiting_for_device", state: "delivered" });
  expect(app.messages()).toHaveLength(2);
  expect(app.manager.drainWaitingForDevice("mac")).toEqual([remote]);
  await app.manager.waitForDelivery(remote);
  expect(app.detail(remote).session.status).toBe("completed");
  expect(app.db.listWorkAttempts(remote)).toHaveLength(2);
  expect(app.detail(local).session.status).toBe("paused");
});

for (const format of ["manifest", "sqlite"]) {
  test("T6 " + format + " 停机超时只回滚本次暂停并恢复被清空的调度", async () => {
    const app = setup();
    const run = app.spawn("超时后仍可投递");
    await run.completion;
    const manifest = format === "manifest";
    const route = manifest ? "/api/backups/manifest/restore" : "/api/backups/restore";
    const body = manifest ? { snapshotDir: app.forgetAndBackup.createManifestBackup("409").snapshotDir }
      : { filename: app.backupService.createBackup("409").filename };
    const recover = spyOn(app.manager, "recoverPendingDeliveries");
    const resume = spyOn(app.runtime, "resumeAccepting");
    const stop = manifest ? spyOn(app.runtime, "quiesce") : spyOn(app.manager, "quiesce");
    stop.mockResolvedValue(false);
    app.db.setState("restore_paused", "true");
    await app.api(route, body, 409);
    expect(app.db.getState("restore_paused")).toBe("true");
    expect(recover).not.toHaveBeenCalled();
    app.db.setState("restore_paused", "false");
    await app.api(route, body, 409);
    expect(app.db.getState("restore_paused")).toBe("false");
    expect(recover).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(2);
    stop.mockRestore();
    await app.manager.flushPendingDeliveries();
    expect(app.messages()).toHaveLength(1);
  });
}

test("T6 SQLite 非法及不存在的文件在暂停前返回 400，清单损坏则保留安全暂停", async () => {
  const app = setup();
  const stop = spyOn(app.runtime, "quiesce");
  const generation = app.manager.getOwnerGeneration();
  const before = app.db.getState("restore_paused");
  for (const filename of ["../escape.sqlite", "not-found.sqlite"]) {
    await app.api("/api/backups/restore", { filename }, 400);
    expect(app.db.getState("restore_paused")).toBe(before);
  }
  expect(stop).not.toHaveBeenCalled();
  expect(app.manager.getOwnerGeneration()).toBe(generation);
  const { snapshotDir } = app.forgetAndBackup.createManifestBackup("invalid");
  fs.writeFileSync(path.join(snapshotDir, "manifest.json"), "{");
  await app.api("/api/backups/manifest/restore", { snapshotDir }, 400);
  expect(app.db.getState("restore_paused")).toBe("true");
  expect(stop).toHaveBeenCalledTimes(1);
});

for (const failure of ["restore_paused", "waitIdle"]) {
  test("事务 B 前 " + failure + " 中断立即归还本批租约，可无延迟续投", async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const app = setup(async () => { entered.resolve(); await release.promise; return "完成"; });
    const runs = [app.spawn("第一项"), app.spawn("第二项")];
    await Promise.all(runs.map((r) => r.completion));
    const flush = app.manager.flushPendingDeliveries();
    await entered.promise;
    for (const run of runs) expect(app.detail(run.workSession.id).spec.deliveryIntent?.state).toBe("claimed");
    if (failure === "restore_paused") {
      app.db.setState("restore_paused", "true");
      release.resolve();
      await flush;
      app.db.setState("restore_paused", "false");
    } else {
      spyOn(app.runtime, "isSessionActive").mockReturnValueOnce(true);
      spyOn(app.runtime, "waitForSessionIdle").mockRejectedValueOnce(new Error("idle interrupted"));
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        release.resolve();
        await expect(flush).rejects.toThrow("idle interrupted");
        expect(log).toHaveBeenCalledWith("[work.delivery]", expect.any(Error));
      } finally { log.mockRestore(); }
    }
    for (const run of runs) expect(app.detail(run.workSession.id).spec.deliveryIntent)
      .toMatchObject({ state: "pending", batchId: null, leaseUntil: null });
    expect(app.messages()).toHaveLength(0);
    app.manager.recoverPendingDeliveries();
    await app.manager.flushPendingDeliveries();
    expect(app.messages()).toHaveLength(1);
    expect(app.completed()).toHaveLength(2);
  });
}
