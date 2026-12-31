import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import type { ModelProvider, ModelStreamChunk, ModelStreamRequest } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `alcor-rules-${prefix}-`));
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

async function* replyText(text: string): AsyncGenerator<ModelStreamChunk> {
  yield { type: "delta", text };
  yield {
    type: "completed",
    text,
    finishReason: "stop",
    usage: { inputTokens: 40, cachedTokens: 0, outputTokens: 12, estimatedCostUsd: 0.0001 },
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

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Audit 78d7ebc hardcoded-rules & NL shortcuts regressions (A / B / C1 / D / F)", () => {
  test("A: '停一下'/'先别发'/'暂停一下' pause or revoke send while keeping task resumable; '取消' terminates; concurrent fg+bg aborts fg without killing bg", async () => {
    const dir = makeTempDir("a");
    let releaseFg: () => void = () => {};
    const provider = makeProvider("companion", "a-1", async function* (req) {
      if (req.messages.at(-1)?.content.includes("LONG_FG_STREAM")) {
        yield { type: "delta", text: "生成中..." };
        await new Promise<void>((resolve) => {
          releaseFg = resolve;
          req.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        req.signal?.throwIfAborted();
      }
      yield* replyText("好的");
    });
    const app = bootstrapAssistant(makeConfig(dir), { disableHttpServer: true, disableBackgroundTimers: true, provider });
    try {
      const main = app.db.getOrCreatePrimaryBotSession().id;
      const makeWork = (title: string) =>
        app.db.createSession({
          kind: "work", title, channel: "work", parentSessionId: main,
          taskSpecJson: JSON.stringify({ parentSessionId: main, goal: "草稿", pendingUpdates: [], clarificationCount: 0 }),
        }).id;

      // 1. "停一下" pauses active task -> can resume!
      const w1 = makeWork("整理周报");
      const r1 = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "停一下" });
      expect(r1.data.action).toBe("paused_task");
      expect(app.db.getSession(w1)?.status).toBe("paused");
      expect(() => app.workSessions.controlWorkSession(w1, "resume")).not.toThrow();
      app.workSessions.controlWorkSession(w1, "cancel");

      // 2. "暂停一下" also pauses active task cleanly!
      const w2 = makeWork("整理周报2");
      const r2 = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "暂停一下" });
      expect(r2.data.action).toBe("paused_task");
      expect(app.db.getSession(w2)?.status).toBe("paused");
      app.workSessions.controlWorkSession(w2, "cancel");

      // 3. "先别发" with pending approval revokes send approval AND pauses owning work session (draft editable, not cancelled)!
      let sendCalled = 0;
      app.toolGateway.registerTool({
        descriptor: {
          name: "fake_send_mail", description: "send", defaultPermission: "single_approval",
          sideEffect: true, egressTarget: "local", resultDataClass: "personal",
          parameters: { type: "object", properties: { body: { type: "string" } }, additionalProperties: false },
        },
        execute: async () => { sendCalled += 1; return { output: { sent: true }, dataClass: "personal" }; },
      });
      const w3 = makeWork("发周报邮件");
      const inv = await app.toolGateway.invoke("fake_send_mail", { body: "draft" }, { sessionId: w3, channel: "work", contextDataClasses: ["personal"] });
      expect(inv.approval?.status).toBe("pending");
      const r3 = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "先别发" });
      expect(r3.data.action).toBe("revoked_approval");
      expect(sendCalled).toBe(0);
      expect(app.toolGateway.ledger.getApproval(inv.approval!.id)?.approvalState).toBe("revoked");
      expect(app.db.getSession(w3)?.status).toBe("paused");
      // Draft remains editable on the paused task!
      expect(() => app.workSessions.controlWorkSession(w3, "update", "把开头改温和一点")).not.toThrow();
      app.workSessions.controlWorkSession(w3, "cancel");

      // 4. "取消" terminally cancels and refuses resume!
      const w4 = makeWork("测试终态取消");
      const r4 = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "取消" });
      expect(r4.data.action).toBe("cancelled_task");
      expect(app.db.getSession(w4)?.status).toBe("cancelled");
      expect(() => app.workSessions.controlWorkSession(w4, "resume")).toThrow(/已取消/);

      // 5. Concurrent foreground streaming + active background work: "停一下" aborts foreground ONLY without killing background!
      const w5 = makeWork("并发后台任务");
      const fgTurn = app.runtime.sendMessage({ sessionId: main, content: "LONG_FG_STREAM", userAuthored: true });
      for (let i = 0; i < 40 && !app.runtime.isSessionActive(main); i += 1) await Bun.sleep(10);
      expect(app.runtime.isSessionActive(main)).toBe(true);
      const r5 = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "停一下" });
      expect(r5.data.action).toBe("aborted_stream");
      expect(app.db.getSession(w5)?.status).toBe("active");
      releaseFg();
      await fgTurn.completion;
      app.workSessions.controlWorkSession(w5, "cancel");
    } finally {
      await app.workSessions.quiesce();
      app.shutdown();
    }
  });

  test("B: LLM free-form work_session(list) NEVER binds ordinal fast-path (0 wrong cancels across mixed, reordered, partial, and unshown lists)", async () => {
    const dir = makeTempDir("b");
    let nextTool: Record<string, unknown> | null = null;
    let nextReply = "请确认任务名";
    let calls = 0;

    const provider = makeProvider("companion", "b-1", async function* () {
      calls += 1;
      if (nextTool) {
        const args = nextTool;
        nextTool = null;
        yield {
          type: "completed",
          text: "",
          finishReason: "tool_calls",
          toolCalls: [{ callId: `tc_${calls}`, name: "work_session", argumentsJson: JSON.stringify(args) }],
          usage: { inputTokens: 40, cachedTokens: 0, outputTokens: 12, estimatedCostUsd: 0.0001 },
        };
        return;
      }
      yield* replyText(nextReply);
    });

    const app = bootstrapAssistant(makeConfig(dir), { disableHttpServer: true, disableBackgroundTimers: true, provider });
    try {
      const main = app.db.getOrCreatePrimaryBotSession().id;
      const w1 = app.db.createSession({ kind: "work", title: "整理周报", channel: "work", parentSessionId: main }).id;
      const w2 = app.db.createSession({ kind: "work", title: "预订会议室", channel: "work", parentSessionId: main }).id;
      const w3 = app.db.createSession({ kind: "work", title: "校对稿件", channel: "work", parentSessionId: main }).id;

      // Case 1: Mixed status (w1 completed, w2/w3 active) -> LLM shows 1..3 -> "第二个取消" MUST NOT cancel w3!
      app.db.updateSessionStatus(w1, "completed");
      nextTool = { action: "list" };
      nextReply = "1. 整理周报（completed）\n2. 预订会议室（active）\n3. 校对稿件（active）";
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "列出任务" });
      expect(app.db.getSession(main)?.lastPresentedTaskList ?? []).toHaveLength(0);
      nextReply = "请确认要取消的任务名称。";
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "第二个取消" });
      expect(app.db.listSessions("work").filter((w) => w.status === "cancelled")).toHaveLength(0);

      // Case 2: All active, LLM displays in reversed order -> "第一个取消" MUST NOT cancel w1!
      app.db.updateSessionStatus(w1, "active");
      nextTool = { action: "list" };
      nextReply = "1. 校对稿件\n2. 预订会议室\n3. 整理周报";
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "按倒序展示任务" });
      nextReply = "请确认任务名";
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "第一个取消" });
      expect(app.db.listSessions("work").filter((w) => w.status === "cancelled")).toHaveLength(0);

      // Case 3: LLM lists only a subset OR calls list without rendering a list -> "第一个取消" cancels 0 tasks!
      nextTool = { action: "list" };
      nextReply = "目前有几个后台任务在跑，一切正常。";
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "后台还正常吗" });
      nextReply = "请说明要取消哪个任务";
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "第一个取消" });
      expect(app.db.listSessions("work").filter((w) => w.status === "cancelled")).toHaveLength(0);

      // Positive control: System-rendered disambiguation list ("取消" with >1 active tasks) DOES bind reliable 1:1 IDs!
      const disambig = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "取消" });
      expect(disambig.data.action).toBe("disambiguation_needed");
      const bound = app.db.getSession(main)?.lastPresentedTaskList ?? [];
      expect(bound).toHaveLength(3);
      const secondId = bound[1]!.taskId;
      const ord = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "第二个取消" });
      expect(ord.data.action).toBe("cancelled_task");
      expect(ord.data.targetTaskId).toBe(secondId);
      expect(app.db.getSession(secondId)?.status).toBe("cancelled");
      expect(app.db.listSessions("work").filter((w) => w.status === "cancelled")).toHaveLength(1);
    } finally {
      app.shutdown();
    }
  });

  test("C1: work_request_clarification never regex-upgrades free-text candidates (questions, source-vs-target, caveats all pause cleanly; only task-confirmed answers reuse)", async () => {
    const dir = makeTempDir("c1");
    const app = bootstrapAssistant(makeConfig(dir), { disableHttpServer: true, disableBackgroundTimers: true });
    try {
      const main = app.db.getOrCreatePrimaryBotSession().id;
      for (const utterance of [
        "报告用英文？",
        "原稿是英文，给客户的报告用中文。",
        "报告用英文，这只是个例子，最后再定。",
        "报告不要用英文。",
      ]) {
        await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: utterance });
        const w = app.db.createSession({
          kind: "work", title: "客户报告", channel: "work", parentSessionId: main,
          taskSpecJson: JSON.stringify({ parentSessionId: main, goal: "写报告", pendingUpdates: [], clarificationCount: 0 }),
        }).id;
        const r = await app.toolGateway.invoke(
          "work_request_clarification",
          { question: "给客户的报告用什么语言？", objective: true, reversible: true, answerFromContext: "英文" },
          { sessionId: w, channel: "work", contextDataClasses: ["personal"] },
        );
        expect(r.execution.result).toEqual({ status: "paused", suggestedAnswer: "英文" });
        const spec = JSON.parse(app.db.getSession(w)!.taskSpecJson!) as { confirmedNotes?: string[]; pendingClarification?: { suggestedAnswer?: string } };
        expect(spec.confirmedNotes ?? []).toEqual([]);
        expect(spec.pendingClarification?.suggestedAnswer).toBe("英文");
      }

      // Explicitly confirmed task answer IS reused without re-asking!
      const wConfirmed = app.db.createSession({
        kind: "work", title: "已确认报告", channel: "work", parentSessionId: main,
        taskSpecJson: JSON.stringify({ parentSessionId: main, goal: "写报告", pendingUpdates: [], clarificationCount: 0 }),
      }).id;
      app.workSessions.requestClarification(wConfirmed, { question: "给客户的报告用什么语言？", objective: true, reversible: true });
      await app.workSessions.waitForDelivery(wConfirmed);
      app.workSessions.controlWorkSession(wConfirmed, "update", "英文", { clearPendingClarification: true });
      const reused = app.workSessions.requestClarification(wConfirmed, {
        question: "给客户的报告用什么语言？", objective: true, reversible: true, answerFromContext: "英文",
      });
      expect(reused).toEqual({ status: "answered", answer: "英文" });
    } finally {
      app.shutdown();
    }
  });

  test("D: work_session(action='update') preserves pendingClarification by default, supports narrowing remainingQuestion, and only clears on explicit clearPendingClarification or resume", async () => {
    const dir = makeTempDir("d");
    const app = bootstrapAssistant(makeConfig(dir), {
      disableHttpServer: true,
      disableBackgroundTimers: true,
      taskExecutor: {
        name: "runtime_worker",
        async execute() { return { outputText: "出行计划完成", toolExecutions: [], aborted: false }; },
      },
    });
    try {
      const main = app.db.getOrCreatePrimaryBotSession().id;
      const w = app.db.createSession({
        kind: "work", title: "上海出行", channel: "work", parentSessionId: main,
        taskSpecJson: JSON.stringify({ parentSessionId: main, goal: "安排行程", pendingUpdates: [], clarificationCount: 0 }),
      }).id;
      app.workSessions.requestClarification(w, { question: "几个人，哪天出发？", objective: false, reversible: true });
      await app.workSessions.waitForDelivery(w);

      // 1. Default update with partial answer ("两个人") keeps pendingClarification alive & visible in LIVE WORK MAP with 0 runs!
      await app.toolGateway.invoke("work_session", { action: "update", workSessionId: w, note: "两个人" }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      const spec1 = JSON.parse(app.db.getSession(w)!.taskSpecJson!) as { pendingClarification?: { question: string } | null; confirmedNotes?: string[] };
      expect(app.db.getSession(w)?.status).toBe("paused");
      expect(spec1.pendingClarification?.question).toBe("几个人，哪天出发？");
      expect((spec1.confirmedNotes ?? []).join(" ")).toContain("两个人");
      const map1 = app.workSessions.buildLiveWorkMap(main, "full_trust", false);
      expect(map1?.text).toContain("几个人，哪天出发？");
      expect(map1?.text).toContain("两个人");
      expect(Number(app.db.raw.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM work_attempts WHERE task_id = ?").get(w)?.n ?? 0)).toBe(0);

      // 2. Narrowing via remainingQuestion updates the pending question while staying paused
      await app.toolGateway.invoke("work_session", { action: "update", workSessionId: w, remainingQuestion: "哪天出发？" }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      const spec2 = JSON.parse(app.db.getSession(w)!.taskSpecJson!) as { pendingClarification?: { question: string } | null };
      expect(spec2.pendingClarification?.question).toBe("哪天出发？");

      // 3. Explicit clearPendingClarification=true clears the question while keeping status paused (0 runs)
      await app.toolGateway.invoke("work_session", { action: "update", workSessionId: w, note: "周日出发", clearPendingClarification: true }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      const spec3 = JSON.parse(app.db.getSession(w)!.taskSpecJson!) as { pendingClarification?: { question: string } | null };
      expect(spec3.pendingClarification).toBeNull();
      expect(app.db.getSession(w)?.status).toBe("paused");
      expect(Number(app.db.raw.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM work_attempts WHERE task_id = ?").get(w)?.n ?? 0)).toBe(0);
    } finally {
      await app.workSessions.quiesce();
      app.shutdown();
    }
  });

  test("F: memory_search({ domain }) pushes domain filter into SQL before LIMIT and finds sole old domain record even after 70 newer entries in other domains", async () => {
    const dir = makeTempDir("f");
    const app = bootstrapAssistant(makeConfig(dir), { disableHttpServer: true, disableBackgroundTimers: true });
    try {
      const main = app.db.getOrCreatePrimaryBotSession().id;
      app.cognitiveIndex.transitionEntityStateAndSync({
        entityKey: "job:webox", slug: "webox-ios", title: "WeBox 客户端",
        scope: { domain: "职业" }, visibility: { kind: "global" },
        nextStatus: "current", nextCurrentSummary: "用户负责维护 WeBox 的 iOS 客户端",
        occurredAt: "2026-10-01T00:00:00.000Z", sourceRef: "message:job_1",
      });

      // Add 70 newer equipment items in another domain (`器材`)
      for (let i = 1; i <= 70; i += 1) {
        app.cognitiveIndex.transitionEntityStateAndSync({
          entityKey: `device:orion_${i}`, slug: `orion-${i}`, title: `器材 Orion${i}`,
          scope: { domain: "器材" }, visibility: { kind: "global" },
          nextStatus: "owned", nextCurrentSummary: `持有 Orion${i}`,
          occurredAt: new Date(Date.parse("2026-11-01T00:00:00.000Z") + i * 60_000).toISOString(),
          sourceRef: `message:dev_${i}`,
        });
      }

      // Default limit (8) AND limit=20 domain search MUST STILL find the sole "职业" record!
      const defaultRes = await app.toolGateway.invoke("memory_search", { domain: "职业" }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      const defaultMems = (defaultRes.execution.result as { count: number; memories: Array<{ title: string }> });
      expect(defaultMems.count).toBe(1);
      expect(defaultMems.memories[0]!.title).toBe("WeBox 客户端");

      const lim20Res = await app.toolGateway.invoke("memory_search", { domain: "职业", limit: 20 }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      expect((lim20Res.execution.result as { count: number }).count).toBe(1);

      // Direct listVisibleActiveEpisodes with domain also finds it cleanly!
      const directEps = app.cognitiveIndex.listVisibleActiveEpisodes({ domain: "职业", limit: 8 });
      expect(directEps).toHaveLength(1);
      expect(directEps[0]!.title).toBe("WeBox 客户端");
    } finally {
      app.shutdown();
    }
  });
});
