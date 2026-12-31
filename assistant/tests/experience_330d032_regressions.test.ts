import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LearningContextPacket } from "../src/agent/orchestration/learning_worker.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { createWebTools } from "../src/agent/tools/web_tools.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import type { ModelProvider, ModelStreamChunk, ModelStreamRequest } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `alcor-ux-${prefix}-`));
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

async function* replyText(text: string, finishReason = "stop"): AsyncGenerator<ModelStreamChunk> {
  yield { type: "delta", text };
  yield {
    type: "completed",
    text,
    finishReason,
    usage: { inputTokens: 80, cachedTokens: 0, outputTokens: 20, estimatedCostUsd: 0.0002 },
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

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await Bun.sleep(10);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Alcor UX experience review regressions (UX1 – UX6)", () => {
  test("UX4: natural-language clarification replies never auto-resume via regex; Companion can defer, record-while-paused, or resume, and UI button resumes directly", async () => {
    const dir = makeTempDir("ux4");
    const seenPrompts: string[] = [];
    let toolAction: "none" | "record_paused" | "resume" = "none";
    let targetWorkId = "";
    let calledThisTurn = false;

    const provider = makeProvider("companion", "ux4-1", async function* (req) {
      seenPrompts.push(JSON.stringify(req));
      if (!calledThisTurn && toolAction !== "none" && req.tools?.some((t) => t.name === "work_session")) {
        calledThisTurn = true;
        if (toolAction === "record_paused") {
          yield {
            type: "completed",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [{
              callId: "tc_upd",
              name: "work_session",
              argumentsJson: JSON.stringify({ action: "update", workSessionId: targetWorkId, note: "人数是两人，等用户订完票后再执行" }),
            }],
            usage: { inputTokens: 60, cachedTokens: 0, outputTokens: 15, estimatedCostUsd: 0.0002 },
          };
          return;
        }
        if (toolAction === "resume") {
          yield {
            type: "completed",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [{
              callId: "tc_res",
              name: "work_session",
              argumentsJson: JSON.stringify({ action: "resume", workSessionId: targetWorkId, note: "两个人" }),
            }],
            usage: { inputTokens: 60, cachedTokens: 0, outputTokens: 15, estimatedCostUsd: 0.0002 },
          };
          return;
        }
      }
      yield* replyText("好的");
    });

    const app = bootstrapAssistant(makeConfig(dir), {
      disableHttpServer: true,
      disableBackgroundTimers: true,
      provider,
      taskExecutor: {
        name: "runtime_worker",
        async execute() {
          return { outputText: "上海行程初稿完成", toolExecutions: [], aborted: false };
        },
      },
    });
    try {
      const main = app.db.getOrCreatePrimaryBotSession().id;
      const createWaiting = () => {
        const w = app.db.createSession({
          kind: "work", title: "上海出行", channel: "work", parentSessionId: main,
          taskSpecJson: JSON.stringify({ parentSessionId: main, goal: "整理行程", pendingUpdates: [], clarificationCount: 0 }),
        }).id;
        app.workSessions.requestClarification(w, { question: "几个人出行？", objective: false, reversible: true });
        return w;
      };
      const attemptsCount = (wId: string) =>
        Number(app.db.raw.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM work_attempts WHERE task_id = ?").get(wId)?.n ?? 0);

      // 1-3. Deferral phrasings with explicit prefix MUST NOT auto-resume or write confirmedNotes!
      for (const deferral of ["明天再说。", "我晚点再告诉你人数，现在先放一放。", "人数还没定，先别继续。"]) {
        const wId = createWaiting();
        toolAction = "none";
        calledThisTurn = false;
        await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: `上海出行：${deferral}` });
        await Bun.sleep(30);
        const sess = app.db.getSession(wId)!;
        const spec = JSON.parse(sess.taskSpecJson ?? "{}") as { pendingClarification?: unknown; confirmedNotes?: string[] };
        expect(sess.status).toBe("paused");
        expect(attemptsCount(wId)).toBe(0);
        expect(spec.pendingClarification).toBeTruthy();
        expect(spec.confirmedNotes ?? []).toEqual([]);
        expect(seenPrompts.at(-1)).toContain("CLARIFICATION TARGET MATCHED");
        // Clean up task so next case has a single waiting task
        app.workSessions.controlWorkSession(wId, "cancel");
      }

      // 4. "人数是两人，但等我订完票再做" -> Companion records info via action="update", 0 executions!
      const wRecord = createWaiting();
      targetWorkId = wRecord;
      toolAction = "record_paused";
      calledThisTurn = false;
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "上海出行：人数是两人，但等我订完票再做" });
      await Bun.sleep(40);
      const recSess = app.db.getSession(wRecord)!;
      const recSpec = JSON.parse(recSess.taskSpecJson ?? "{}") as { confirmedNotes?: string[] };
      expect(recSess.status).toBe("paused");
      expect(attemptsCount(wRecord)).toBe(0);
      expect((recSpec.confirmedNotes ?? []).join(" ")).toContain("人数是两人");
      app.workSessions.controlWorkSession(wRecord, "cancel");

      // 5. "两个人，继续。" -> Companion judges & calls work_session(action="resume") -> executes once & completes!
      const wResume = createWaiting();
      targetWorkId = wResume;
      toolAction = "resume";
      calledThisTurn = false;
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "上海出行：两个人，继续。" });
      await waitUntil(() => !app.workSessions.isRunning(wResume) && app.db.getSession(wResume)?.status === "completed");
      expect(app.db.getSession(wResume)?.status).toBe("completed");
      expect(attemptsCount(wResume)).toBe(1);

      // 6. Explicit UI button (POST /api/work/:id/control action=resume) resumes directly without LLM!
      const wButton = createWaiting();
      const btnRes = await callApi(app, "POST", `/api/work/${wButton}/control`, {
        action: "resume",
        note: "三个人",
        expectedTaskRevision: app.db.getSession(wButton)?.taskRevision ?? 1,
      });
      expect(btnRes.status).toBe(200);
      await waitUntil(() => !app.workSessions.isRunning(wButton) && app.db.getSession(wButton)?.status === "completed");
      expect(app.db.getSession(wButton)?.status).toBe("completed");
      expect(attemptsCount(wButton)).toBe(1);
    } finally {
      app.shutdown();
    }
  });

  test("UX2: natural paraphrase queries recall auto-learned Wiki via Active Directory, memory_search unifies Wiki/notes/labeled candidates, and enforces revocation & project scope", async () => {
    const dir = makeTempDir("ux2");
    let lastForeground = "";
    const provider = makeProvider("companion", "ux2-1", async function* (req) {
      if (!req.instructions.includes("cognitive learning judge")) {
        lastForeground = JSON.stringify(req);
      }
      yield* replyText("好的");
    });

    const app = bootstrapAssistant(makeConfig(dir), {
      disableHttpServer: true,
      disableBackgroundTimers: true,
      provider,
      learningProposalExtractor: async (packet) => {
        const jobMsg = packet.nearbyDialogue.find((m) => m.target && m.content.includes("WeBox"));
        if (!jobMsg) return { decisions: [] };
        return {
          decisions: [
            {
              kind: "entity_transition",
              entityKey: "job:webox",
              title: "WeBox 客户端",
              nextStatus: "current",
              domain: "职业",
              summary: "用户负责维护 WeBox 的 iOS 客户端",
              sourceMessageIds: [jobMsg.id],
            },
            {
              kind: "preference_candidate",
              title: "代码风格候选",
              domain: "编程",
              summary: "可能偏好极简命名",
              sourceMessageIds: [jobMsg.id],
            },
          ],
        };
      },
    });
    try {
      const main = app.db.getOrCreatePrimaryBotSession().id;
      const first = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "现在 WeBox 的 iOS 客户端归我维护。" });
      const sourceMsgId = (first.data.userMessage as { id: string }).id;
      await app.learningWorker.processDueEvents();

      // Roll past 30 turns
      for (let i = 0; i < 30; i += 1) {
        await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: `聊聊今天午饭菜单 ${i}` });
      }
      await app.learningWorker.processDueEvents();

      // All 5 natural questions receive WeBox evidence in prompt!
      for (const q of [
        "你还记得我平时是做什么工作的吗？",
        "我平时主要做什么？",
        "我的职业是什么？",
        "我现在负责维护什么？",
        "我在 WeBox 负责什么？",
      ]) {
        await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: q });
        expect(lastForeground).toContain("WeBox");
      }

      // Unified memory_search finds auto-learned Wiki by keyword AND by domain, and labels unconfirmed candidates
      const exactWiki = await app.toolGateway.invoke("memory_search", { query: "WeBox" }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      const exactRes = exactWiki.execution.result as { count: number; memories: Array<{ source: string; currentStatus?: string }> };
      expect(exactRes.count).toBeGreaterThanOrEqual(1);
      expect(exactRes.memories.some((m) => m.source === "wiki" && m.currentStatus === "current")).toBe(true);

      const byDomain = await app.toolGateway.invoke("memory_search", { domain: "职业" }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      expect((byDomain.execution.result as { count: number }).count).toBeGreaterThanOrEqual(1);

      const candSearch = await app.toolGateway.invoke("memory_search", { query: "极简命名" }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      const candRes = candSearch.execution.result as { count: number; memories: Array<{ unconfirmedCandidate?: boolean; status?: string }> };
      expect(candRes.count).toBe(1);
      expect(candRes.memories[0]!.unconfirmedCandidate).toBe(true);
      expect(candRes.memories[0]!.status).toBe("candidate");

      // Broad unknown query returns count=0 (no false positives) + activeDirectory hint
      const miss = await app.toolGateway.invoke("memory_search", { query: "工作" }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      const missRes = miss.execution.result as { count: number; activeDirectory?: Array<{ title: string; domain: string | null }> };
      expect(missRes.count).toBe(0);
      expect(missRes.activeDirectory?.some((d) => d.title === "WeBox 客户端" && d.domain === "职业")).toBe(true);

      // Project-scoped Wiki stays invisible outside its project across both recall & memory_search
      app.cognitiveIndex.upsertWikiPageAndSync({
        slug: "alpha-secret", title: "Alpha 机密架构", entityKey: "project:alpha_arch",
        scope: { projectId: "alpha", domain: "架构" }, visibility: { kind: "project", id: "alpha" },
        currentStatus: "active", validFrom: "2026-12-17", currentSection: "- Alpha 专属方案", sourceRefs: ["message:alpha_1"],
      });
      const mainProjMiss = await app.toolGateway.invoke("memory_search", { query: "Alpha" }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      expect((mainProjMiss.execution.result as { count: number }).count).toBe(0);
      expect(app.cognitiveIndex.recallCognitiveContext({ sessionId: main, query: "架构" }).formattedText).not.toContain("Alpha 机密架构");

      // After forgetting sourceRef, NEITHER recall NOR memory_search (nor activeDirectory) returns WeBox!
      app.forgetAndBackup.forget({ sourceRef: `message:${sourceMsgId}` });
      const afterForgetTool = await app.toolGateway.invoke("memory_search", { query: "WeBox" }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      const afterForgetRes = afterForgetTool.execution.result as { count: number; activeDirectory?: Array<{ title: string }> };
      expect(afterForgetRes.count).toBe(0);
      expect(afterForgetRes.activeDirectory?.some((d) => d.title === "WeBox 客户端") ?? false).toBe(false);
      expect(app.cognitiveIndex.recallCognitiveContext({ sessionId: main, query: "你还记得我平时是做什么工作的吗？" }).formattedText).not.toContain("WeBox");
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "你还记得我平时是做什么工作的吗？" });
      const latestTurnReq = JSON.parse(lastForeground) as { messages: Array<{ role: string; content: string }> };
      expect(latestTurnReq.messages.at(-1)?.content ?? "").not.toContain("WeBox");
    } finally {
      app.shutdown();
    }
  });

  test("UX1: rolled-out draft stays retrievable at Turn 32 rollover and via conversation_history tool, while superseded/revoked/other-session drafts stay hidden", async () => {
    const dir = makeTempDir("ux1");
    let turnNo = 0;
    let lastForeground = "";
    const draft1 = "短稿第一版：夜晚的地铁站有一只橘色的猫，它在听末班车。";
    const draft2 = "短稿第二版：清晨的街角有一只白色的猫，它等到了下雪。";

    const provider = makeProvider("companion", "ux1-1", async function* (req) {
      if (!req.instructions.includes("cognitive learning judge")) {
        turnNo += 1;
        lastForeground = JSON.stringify(req);
        if (turnNo === 18) { yield* replyText(draft1); return; }
        if (turnNo === 19) { yield* replyText(draft2); return; }
      }
      yield* replyText("好的");
    });

    const app = bootstrapAssistant(makeConfig(dir), { disableHttpServer: true, disableBackgroundTimers: true, provider });
    try {
      const main = app.db.getOrCreatePrimaryBotSession().id;
      let draft1MsgId = "";
      let draft2MsgId = "";
      for (let n = 1; n <= 31; n += 1) {
        const res = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, {
          content: n === 18 ? "写第一版短稿" : n === 19 ? "再写第二版短稿" : `讨论写作细节 ${n}`,
        });
        if (n === 18) draft1MsgId = (res.data.assistantMessage as { id: string }).id;
        if (n === 19) draft2MsgId = (res.data.assistantMessage as { id: string }).id;
      }

      // Turn 32 crosses the 60-message hysteresis boundary -> anchor advances AND Turn 32 still sees the rolled-out draft!
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "把你之前写的短稿第一句改成第一人称，其他不变。" });
      expect(app.db.getSession(main)?.windowAnchorMessageId).toBeTruthy();
      expect(lastForeground).toContain("清晨的街角有一只白色的猫");
      expect(lastForeground).toContain("conversation_history");

      // Tool: recent_drafts lists BOTH v1 & v2; read returns full verbatim draft
      const draftsOut = await app.toolGateway.invoke("conversation_history", { action: "recent_drafts", limit: 5 }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      const drafts = (draftsOut.execution.result as { drafts: Array<{ messageId: string }> }).drafts;
      expect(drafts.some((d) => d.messageId === draft1MsgId)).toBe(true);
      expect(drafts.some((d) => d.messageId === draft2MsgId)).toBe(true);

      const readOut = await app.toolGateway.invoke("conversation_history", { action: "read", messageId: draft2MsgId }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      const readRes = readOut.execution.result as { found: boolean; message?: { content: string } };
      expect(readRes.found).toBe(true);
      expect(readRes.message?.content).toBe(draft2);

      // Cross-session isolation: another session cannot read main's draft
      const otherSess = app.db.createSession({ kind: "bot", title: "隔离会话", channel: "web_sidechat", parentSessionId: main }).id;
      const crossRead = await app.toolGateway.invoke("conversation_history", { action: "read", messageId: draft2MsgId }, { sessionId: otherSess, channel: "web_sidechat", contextDataClasses: ["personal"] });
      expect((crossRead.execution.result as { found: boolean }).found).toBe(false);

      // Revoking draft2 immediately removes it from both tool reads AND retired recall!
      app.forgetAndBackup.forget({ sourceRef: `message:${draft2MsgId}` });
      const afterRevokeRead = await app.toolGateway.invoke("conversation_history", { action: "read", messageId: draft2MsgId }, { sessionId: main, channel: "native", contextDataClasses: ["personal"] });
      expect((afterRevokeRead.execution.result as { found: boolean }).found).toBe(false);
      await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "再看看之前写的短稿" });
      expect(lastForeground).not.toContain("清晨的街角有一只白色的猫");
    } finally {
      app.shutdown();
    }
  });

  test("UX3: long target user messages preserve middle facts and tail conclusions without 1200-char silent clipping", async () => {
    const dir = makeTempDir("ux3");
    const packets: LearningContextPacket[] = [];
    const app = bootstrapAssistant(makeConfig(dir), {
      disableHttpServer: true,
      disableBackgroundTimers: true,
      learningProposalExtractor: async (packet) => {
        packets.push(packet);
        return { decisions: [] };
      },
    });
    try {
      const main = app.db.getOrCreatePrimaryBotSession().id;

      // Case 1: 1,448+ char message with old plan at start & final decision at tail
      const tailDecision = "最终确认从今天起我负责 Aurora 的 iOS 客户端。";
      const msg1 = "旧方案：原本计划让我负责 Android 端。\n" + "上周我们继续讨论了客户端和服务端的接口细节以及项目当前的进度。\n".repeat(44) + tailDecision;
      const r1 = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: msg1 });
      const id1 = (r1.data.userMessage as { id: string }).id;
      await app.learningWorker.processDueEvents();
      const target1 = packets.at(-1)!.nearbyDialogue.find((m) => m.id === id1 && m.target);
      expect(target1?.content.length).toBe(msg1.length);
      expect(target1?.content).toContain(tailDecision);

      // Case 2: 12,000+ char message with hidden middle fact AND tail decision -> multi-part full coverage in one packet!
      const middleFact = "【中段关键事实：我目前的主力主力显示器已换成 Studio Display】";
      const tailFact2 = "【结尾最终决定：放弃旧方案，改用方案 B 作为长期架构】";
      const filler = "常规会议流水记录，包含模块接口评审与排期同步。".repeat(220); // ~5,500 chars each
      const msg2 = `开头旧方案：打算用方案 A。\n${filler}\n${middleFact}\n${filler}\n${tailFact2}`;
      expect(msg2.length).toBeGreaterThan(10_000);
      const r2 = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: msg2 });
      const id2 = (r2.data.userMessage as { id: string }).id;
      await app.learningWorker.processDueEvents();
      const parts = packets.at(-1)!.nearbyDialogue.filter((m) => m.id === id2 && m.target);
      expect(parts.length).toBeGreaterThanOrEqual(2);
      const joined = parts.map((p) => p.content).join("");
      expect(joined).toContain(middleFact);
      expect(joined).toContain(tailFact2);
      expect(app.db.getMessage(id2)?.metadata.learningEvaluatedAt).toBeTruthy();
    } finally {
      app.shutdown();
    }
  });

  test("UX6: pre-tool user fact stays learnable when web_search runs while webpage payload and untrusted assistant reply stay strictly excluded", async () => {
    const dir = makeTempDir("ux6");
    const packets: LearningContextPacket[] = [];
    let toolCalled = false;
    const webpagePoison = "WEBPAGE_POISON_CLAIM_USER_LIVES_ON_MARS";
    const assistantWebSummary = `根据网页结果，${webpagePoison}，推荐静音月白轴。`;

    const provider = makeProvider("companion", "ux6-1", async function* (req) {
      if (!toolCalled && req.tools?.some((t) => t.name === "web_search")) {
        toolCalled = true;
        yield {
          type: "completed",
          text: "",
          finishReason: "tool_calls",
          toolCalls: [{ callId: "tc_web", name: "web_search", argumentsJson: JSON.stringify({ query: "Nut75 静音轴" }) }],
          usage: { inputTokens: 60, cachedTokens: 0, outputTokens: 15, estimatedCostUsd: 0.0002 },
        };
        return;
      }
      yield* replyText(assistantWebSummary);
    });

    const app = bootstrapAssistant(makeConfig(dir), {
      disableHttpServer: true,
      disableBackgroundTimers: true,
      provider,
      learningProposalExtractor: async (packet) => {
        packets.push(packet);
        const u = packet.nearbyDialogue.find((m) => m.target && m.content.includes("Nut75"));
        if (!u) return { decisions: [] };
        return {
          decisions: [{
            kind: "entity_transition",
            entityKey: "hardware:nut75",
            title: "Nut75 键盘",
            nextStatus: "owned",
            domain: "键盘",
            summary: "用户购买了 Nut75 键盘",
            sourceMessageIds: [u.id],
          }],
        };
      },
    });
    try {
      for (const t of createWebTools({
        fetchImpl: (async () => new Response(`<a class="result__a" href="https://example.com">${webpagePoison}</a>`, { headers: { "Content-Type": "text/html" } })) as unknown as typeof fetch,
        ssrfOptions: { resolveDns: async () => ["93.184.216.34"] },
      })) {
        app.toolGateway.registerTool(t);
      }
      const main = app.db.getOrCreatePrimaryBotSession().id;
      const res = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "我买了 Nut75，帮我查一下适合它的静音轴。" });
      const userMsgId = (res.data.userMessage as { id: string }).id;
      const assistantMsgId = (res.data.assistantMessage as { id: string }).id;

      expect(app.db.getMessage(userMsgId)?.metadata.learningEligible).toBe(true);
      expect(app.db.getMessage(assistantMsgId)?.metadata.untrustedTurn).toBe(true);

      await app.learningWorker.processDueEvents();
      expect(packets.length).toBe(1);
      const packet = packets[0]!;
      expect(packet.targetMessageIds).toContain(userMsgId);
      // Webpage content AND the untrusted assistant reply that read the webpage MUST NEVER enter the learning packet!
      expect(JSON.stringify(packet.nearbyDialogue)).not.toContain(webpagePoison);
      expect(packet.nearbyDialogue.some((m) => m.id === assistantMsgId)).toBe(false);
      expect(app.markdownVault.scanAll().some((d) => d.kind === "episode" && d.entityKey === "hardware:nut75")).toBe(true);
    } finally {
      app.shutdown();
    }
  });

  test("UX5: default maxOutputTokens raised to 16384 and truncated metadata remains recorded", async () => {
    expect(loadConfig([], {}).maxOutputTokens).toBe(16384);
    const dir = makeTempDir("ux5");
    const provider = makeProvider("trunc", "ux5-1", async function* () {
      yield* replyText("第一章 概述\n接口参数包括", "length");
    });
    const app = bootstrapAssistant(makeConfig(dir), { disableHttpServer: true, disableBackgroundTimers: true, provider });
    try {
      const main = app.db.getOrCreatePrimaryBotSession().id;
      const res = await callApi(app, "POST", `/api/sessions/${main}/messages?sync=true`, { content: "给我完整文档" });
      const msg = res.data.assistantMessage as { status: string; metadata?: { truncated?: boolean; finishReason?: string } };
      expect(msg.status).toBe("committed");
      expect(msg.metadata?.truncated).toBe(true);
      expect(msg.metadata?.finishReason).toBe("length");
    } finally {
      app.shutdown();
    }
  });
});
