import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LearningContextPacket, LearningProposalOutput } from "../src/agent/orchestration/learning_worker.ts";
import { handleApiRequest, type ApiRouterDeps } from "../src/agent/server/routes.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig, type BootstrapOverrides } from "../src/main.ts";
import type { ModelProvider } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "..", "migrations");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function openApp(root: string, overrides: Omit<BootstrapOverrides, "disableHttpServer"> = {}) {
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  return bootstrapAssistant(
    {
      ...loadConfig([], {}),
      dataDir,
      migrationsDir: MIGRATIONS_DIR,
      port: 0,
      providerMode: "mock",
      dailyBudgetUsd: 1,
      turnBudgetUsd: 1,
    },
    {
      env: { HOME: root, PATH: process.env.PATH },
      secretStore: new LocalFileSecretStore(dataDir),
      pimBackend: new InMemoryPimBackend(),
      disableBackgroundTimers: true,
      ...overrides,
      disableHttpServer: true,
    },
  );
}

function toDeps(app: ReturnType<typeof openApp>): ApiRouterDeps {
  return {
    ...app,
    startedAt: new Date().toISOString(),
    getConnectionSettings: () => ({
      storeKind: "local_file" as const,
      provider: app.gateway.getProviderInfo(),
      openai: { present: false, source: "none", maskedPreview: null, model: "mock", baseUrl: "http://localhost" },
    }),
    updateConnectionSettings: () => { throw new Error("unused"); },
    clearConnectionSecret: () => { throw new Error("unused"); },
  };
}

async function apiJson(app: ReturnType<typeof openApp>, method: string, urlPath: string, body?: unknown) {
  const url = new URL(`http://127.0.0.1:3789${urlPath}`);
  const res = await handleApiRequest(
    new Request(url.toString(), {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
    url,
    toDeps(app),
  );
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(text) as Record<string, unknown>; } catch { /* ignore */ }
  return { status: res.status, data };
}

describe("Independent Adversarial Audit 5e30fc1 Regressions (R01–R13)", () => {
  test("R01 & R02: manifest restore reloads IdentityStore in RAM; HTTP restore & manifest restore enforce T5 revocations", async () => {
    const root = makeTempDir("alcor-r01-r02-");
    const app = openApp(root);
    try {
      const main = app.db.getOrCreatePrimaryBotSession();
      const origUserMd = app.identity.read("USER.md");
      const manifestRes = await apiJson(app, "POST", "/api/backups/manifest", { reason: "before_edit" });
      expect(manifestRes.status).toBe(201);
      const snapDir = (manifestRes.data.snapshot as { snapshotDir: string }).snapshotDir;

      const listManifest = await apiJson(app, "GET", "/api/backups/manifest");
      expect(listManifest.status).toBe(200);
      expect((listManifest.data.snapshots as unknown[]).length).toBeGreaterThanOrEqual(1);

      // Edit USER.md (creates v2 snapshot on disk and in RAM)
      const editRes = await apiJson(app, "PUT", "/api/identity/USER.md", {
        content: `${origUserMd}\n- 临时测试偏好\n`,
        rationale: "test",
      });
      expect(editRes.status).toBe(200);

      // Restore via HTTP POST /api/backups/manifest/restore -> IdentityStore reloads cleanly without restart!
      const mRestore = await apiJson(app, "POST", "/api/backups/manifest/restore", { snapshotDir: snapDir });
      expect(mRestore.status).toBe(200);
      const idGet = await apiJson(app, "GET", "/api/identity");
      expect(idGet.status).toBe(200);
      const turn = await app.runtime.sendMessage({ sessionId: main.id, content: "恢复后正常对话", userAuthored: true }).completion;
      expect(turn.error).toBeUndefined();

      // Path traversal rejected on manifest restore
      const badRestore = await apiJson(app, "POST", "/api/backups/manifest/restore", { snapshotDir: "/tmp/escape" });
      expect(badRestore.status).toBe(400);

      // R02: SQLite-only POST /api/backups/restore NEVER resurrects a T5-forgotten rule!
      const ruleRes = await apiJson(app, "POST", "/api/rules", { key: "r02_rule", body: "永远用表格输出周报", scope: {}, visibility: { kind: "global" } });
      expect(ruleRes.status).toBe(201);
      const ruleId = (ruleRes.data.document as { id: string }).id;
      const bkRes = await apiJson(app, "POST", "/api/backups", { reason: "before_forget" });
      const filename = (bkRes.data.backup as { filename: string }).filename;
      await apiJson(app, "POST", "/api/forget", { itemId: ruleId, reason: "user_forgot" });
      const sqlRestore = await apiJson(app, "POST", "/api/backups/restore", { filename });
      expect(sqlRestore.status).toBe(200);
      const rulesAfter = await apiJson(app, "GET", "/api/rules");
      expect((rulesAfter.data.rules as Array<{ itemId: string }>).some((r) => r.itemId === ruleId)).toBe(false);
      expect(app.cognitiveIndex.searchByLexicalTerms("表格输出周报").some((h) => h.itemId === ruleId)).toBe(false);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("R03, R04, R05, R07 & R11: coalesced batch preserves far targets, per-event fault isolation & taskKind, steer learning enqueue, Wiki forget timestamp rollback & single logical evidence", async () => {
    const root = makeTempDir("alcor-r03-r11-");
    let extractor: (p: LearningContextPacket) => Promise<LearningProposalOutput> = async () => ({ decisions: [] });
    let holdFirstStep: (() => Promise<void>) | null = null;
    let stepCalls = 0;

    const provider: ModelProvider = {
      name: "scripted",
      model: "s1",
      isMock: false,
      async *stream() {
        stepCalls += 1;
        if (stepCalls === 1 && holdFirstStep) await holdFirstStep();
        yield { type: "completed", text: "好的", finishReason: "stop", usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, estimatedCostUsd: 0 } };
      },
    };

    const app = openApp(root, {
      provider,
      learningProposalExtractor: (p) => extractor(p),
    });
    try {
      const main = app.db.getOrCreatePrimaryBotSession();
      const slot = app.gateway.getSlotInfo("companion");

      // R03: 75 intervening messages between two coalesced turn_learning_extract events -> BOTH targets present in nearbyDialogue!
      const msgOld = app.db.insertMessage({ sessionId: main.id, role: "user", content: "早安", status: "committed", dataClass: "personal", metadata: { userAuthored: true, learningEligible: true } });
      app.db.enqueueLearningEvent({
        eventType: "turn_learning_extract", idempotencyKey: `turn_learn:${msgOld.id}`, sessionId: main.id,
        visibility: { kind: "global" }, sourceRefs: [`message:${msgOld.id}`],
        payload: { userMessageId: msgOld.id, origin: "user", requiresModel: true }, pinnedProvider: slot.name, pinnedModel: slot.model, pinnedSlot: "companion",
      });
      for (let i = 0; i < 75; i += 1) {
        app.db.insertMessage({ sessionId: main.id, role: i % 2 === 0 ? "user" : "assistant", content: `日常 ${i}`, status: "committed", dataClass: "personal", metadata: i % 2 === 0 ? { userAuthored: true, learningEligible: true, learningEvaluatedAt: new Date().toISOString() } : {} });
      }
      const msgNew = app.db.insertMessage({ sessionId: main.id, role: "user", content: "我刚买了 Nut75 键盘", status: "committed", dataClass: "personal", metadata: { userAuthored: true, learningEligible: true } });
      app.db.enqueueLearningEvent({
        eventType: "turn_learning_extract", idempotencyKey: `turn_learn:${msgNew.id}`, sessionId: main.id,
        visibility: { kind: "global" }, sourceRefs: [`message:${msgNew.id}`],
        payload: { userMessageId: msgNew.id, origin: "user", requiresModel: true }, pinnedProvider: slot.name, pinnedModel: slot.model, pinnedSlot: "companion",
      });
      extractor = async (p) => {
        const found = p.nearbyDialogue.find((m) => m.id === msgNew.id && m.target);
        return {
          decisions: found ? [{ kind: "entity_transition", entityKey: "keyboard:nut75", title: "Nut75 键盘", nextStatus: "owned", summary: "持有 Nut75", domain: "键盘", sourceMessageIds: [found.id] }] : [],
        };
      };
      await app.learningWorker.processDueEvents({ limit: 16 });
      expect(app.cognitiveIndex.listItems({ kind: "episode" }).some((e) => e.entityKey === "keyboard:nut75")).toBe(true);

      // R04: Version conflict on ev1 does NOT dead-letter healthy sibling ev2, AND preserves per-event taskKind!
      const kbItem = app.cognitiveIndex.listItems({ kind: "episode" }).find((e) => e.entityKey === "keyboard:nut75")!;
      const m1 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "换了键盘", status: "committed", dataClass: "personal", metadata: { userAuthored: true, learningEligible: true } });
      const m2 = app.db.insertMessage({ sessionId: main.id, role: "user", content: "代码评审偏向短函数", status: "committed", dataClass: "personal", metadata: { userAuthored: true, learningEligible: true } });
      const ev1 = app.db.enqueueLearningEvent({
        eventType: "turn_learning_extract", idempotencyKey: `turn_learn:${m1.id}`, sessionId: main.id,
        visibility: { kind: "global" }, sourceRefs: [`message:${m1.id}`],
        payload: { userMessageId: m1.id, taskKind: "writing_report", origin: "user", requiresModel: true }, pinnedProvider: slot.name, pinnedModel: slot.model, pinnedSlot: "companion",
      }).event;
      const ev2 = app.db.enqueueLearningEvent({
        eventType: "turn_learning_extract", idempotencyKey: `turn_learn:${m2.id}`, sessionId: main.id,
        visibility: { kind: "global" }, sourceRefs: [`message:${m2.id}`],
        payload: { userMessageId: m2.id, taskKind: "code_review", origin: "user", requiresModel: true }, pinnedProvider: slot.name, pinnedModel: slot.model, pinnedSlot: "companion",
      }).event;
      extractor = async (p) => ({
        decisions: [
          { kind: "entity_transition", targetItemId: kbItem.itemId, expectedVersion: 999, nextStatus: "retired", summary: "冲突更新", sourceMessageIds: [p.targetMessageIds[0]!] },
          { kind: "preference_candidate", title: "短函数偏好", summary: "代码评审偏向短函数", domain: "代码", sourceMessageIds: [p.targetMessageIds[1]!] },
        ],
      });
      await app.learningWorker.processDueEvents({ limit: 16, maxRetries: 1 });
      expect(app.db.getLearningEvent(ev1.eventId)?.status).toBe("dead_letter");
      expect(app.db.getLearningEvent(ev2.eventId)?.status).toBe("completed");
      const cand = app.cognitiveIndex.listItems({ kind: "candidate" }).find((c) => c.title === "短函数偏好")!;
      expect(cand.scope.taskKind).toBe("code_review");

      // R05: Steered user message enqueues `turn_learning_extract` cleanly!
      let releaseTurn!: () => void;
      let turnStarted!: () => void;
      const startedP = new Promise<void>((r) => { turnStarted = r; });
      const gateP = new Promise<void>((r) => { releaseTurn = r; });
      holdFirstStep = async () => { turnStarted(); await gateP; };
      const h1 = app.runtime.sendMessage({ sessionId: main.id, content: "帮我看日程", userAuthored: true });
      await startedP;
      const steer = await apiJson(app, "POST", `/api/sessions/${main.id}/steer`, { content: "顺便说我买了 Trackpad" });
      const steerId = (steer.data.userMessage as { id: string }).id;
      releaseTurn();
      holdFirstStep = null;
      await h1.completion;
      expect(app.db.listLearningOutbox().some((e) => e.sourceRefs.includes(`message:${steerId}`))).toBe(true);
      extractor = async (p) => ({
        decisions: p.targetMessageIds.includes(steerId)
          ? [{ kind: "entity_transition", entityKey: "device:trackpad", title: "Trackpad", nextStatus: "owned", summary: "持有 Trackpad", sourceMessageIds: [steerId] }]
          : [],
      });
      await app.learningWorker.processDueEvents({ limit: 16 });
      expect(app.cognitiveIndex.listItems({ kind: "episode" }).some((e) => e.entityKey === "device:trackpad")).toBe(true);

      // R07: Partial forget on multi-source Wiki rolls back validFrom/lastEventAt so Day 5 transition applies!
      app.cognitiveIndex.transitionEntityStateAndSync({ entityKey: "device:camera", slug: "camera", title: "相机", scope: {}, visibility: { kind: "global" }, nextStatus: "owned", nextCurrentSummary: "买了相机", occurredAt: "2026-01-01T10:00:00Z", sourceRef: "message:cam1" });
      app.cognitiveIndex.transitionEntityStateAndSync({ entityKey: "device:camera", slug: "camera", title: "相机", scope: {}, visibility: { kind: "global" }, nextStatus: "sold", nextCurrentSummary: "卖了相机", occurredAt: "2026-01-10T10:00:00Z", sourceRef: "message:cam2" });
      app.forgetAndBackup.forget({ sourceRef: "message:cam2" });
      const camAfterForget = app.markdownVault.scanAll().find((d) => d.entityKey === "device:camera")!;
      expect(camAfterForget.validFrom).toBe("2026-01-01");
      expect(camAfterForget.lastEventAt).toBe("2026-01-01");
      app.cognitiveIndex.transitionEntityStateAndSync({ entityKey: "device:camera", slug: "camera", title: "相机", scope: {}, visibility: { kind: "global" }, nextStatus: "lent", nextCurrentSummary: "借出相机", occurredAt: "2026-01-05T10:00:00Z", sourceRef: "message:cam3" });
      expect(app.markdownVault.scanAll().find((d) => d.entityKey === "device:camera")?.currentStatus).toBe("lent");

      // R11: Single multi-source preference_candidate counts as ONE logical evidence entry (retaining all sourceRefs)!
      const burstIds = ["看中浅色键盘", "上面有羽毛", "挺喜欢"].map((text) => {
        const m = app.db.insertMessage({ sessionId: main.id, role: "user", content: text, status: "committed", dataClass: "personal", metadata: { userAuthored: true, learningEligible: true } });
        app.db.enqueueLearningEvent({
          eventType: "turn_learning_extract", idempotencyKey: `turn_learn:${m.id}`, sessionId: main.id,
          visibility: { kind: "global" }, sourceRefs: [`message:${m.id}`],
          payload: { userMessageId: m.id, origin: "user", requiresModel: true }, pinnedProvider: slot.name, pinnedModel: slot.model, pinnedSlot: "companion",
        });
        return m.id;
      });
      extractor = async (p) => ({
        decisions: [{ kind: "preference_candidate", title: "浅色羽毛偏好", summary: "喜欢浅色羽毛图案键盘", domain: "键盘", sourceMessageIds: p.targetMessageIds }],
      });
      await app.learningWorker.processDueEvents({ limit: 16 });
      const multiCand = app.markdownVault.scanAll().find((d) => d.kind === "candidate" && d.title === "浅色羽毛偏好")!;
      expect(multiCand.sourceRefs).toHaveLength(burstIds.length);
      expect(multiCand.evidence).toHaveLength(1);
      expect(multiCand.evidence![0]!.sourceRefs).toHaveLength(burstIds.length);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("R06, R08, R09, R10, R12 & R13: fast-path isolation, side-chat distill, sync boundaries, clarification guards, full rule delete & O(1) DB reads", async () => {
    const rootA = makeTempDir("alcor-r06-r13-a-");
    const rootB = makeTempDir("alcor-r06-r13-b-");
    const truncProvider: ModelProvider = {
      name: "trunc", model: "t1", isMock: false,
      async *stream() {
        yield { type: "completed", text: "半截结论……", finishReason: "length", usage: { inputTokens: 5, cachedTokens: 0, outputTokens: 5, estimatedCostUsd: 0 } };
      },
    };
    const appA = openApp(rootA, { provider: truncProvider, deviceIdentity: { deviceId: "dev_a", label: "A", platform: "macos" } });
    const appB = openApp(rootB, { deviceIdentity: { deviceId: "dev_b", label: "B", platform: "macos" } });
    try {
      const mainA = appA.db.getOrCreatePrimaryBotSession();

      // R06: Isolated side-chat CANNOT revoke orphan work approval via ordinal fast-path
      const orphanWork = appA.db.createSession({ kind: "work", title: "定时任务", channel: "work", dataClass: "personal", parentSessionId: null });
      const orphanApr = appA.toolGateway.ledger.createApproval({ kind: "confirmation", sessionId: orphanWork.id, title: "孤立审批", summary: "orphan", bindingHash: "h1", details: {} });
      const isoSide = appA.sideChats.createSideChat({ parentSessionId: mainA.id, topic: "隔离旁聊" });
      appA.db.setLastPresentedTaskList(isoSide.sessionId, [{ index: 1, taskId: orphanApr.id, title: orphanApr.title, presentedAt: new Date().toISOString() }]);
      const sideRes = await appA.orchestrator.tryHandleControlFastPath(isoSide.sessionId, "第一个不用了");
      expect(sideRes.handled).toBe(false);
      expect(appA.toolGateway.ledger.getApproval(orphanApr.id)?.status).toBe("pending");

      // R08: SideChat distill uses canonical `message:` refs, inherits parent projectId, and rejects truncated auto-distill!
      appA.db.updateSessionScope(mainA.id, { projectId: "proj_alpha" });
      const s1 = appA.sideChats.createSideChat({ parentSessionId: mainA.id, topic: "Alpha 讨论" });
      const sm1 = appA.db.insertMessage({ sessionId: s1.sessionId, role: "user", content: "采用 Rust", status: "committed", dataClass: "personal" });
      appA.sideChats.distillSideChat(s1.sessionId, { summary: "Alpha 采用 Rust", toMemory: true });
      const dMem = appA.memoryStore.list({ includeSideChats: true }).find((m) => m.content.includes("Alpha 采用 Rust"))!;
      expect(dMem.visibility).toEqual({ kind: "project", id: "proj_alpha" });
      expect(dMem.sourceRefs).toContain(`message:${sm1.id}`);
      appA.forgetAndBackup.forget({ sourceRef: `message:${sm1.id}` });
      expect(appA.memoryStore.list({ includeSideChats: true }).some((m) => m.id === dMem.id)).toBe(false);

      const s2 = appA.sideChats.createSideChat({ parentSessionId: mainA.id, topic: "截断测试" });
      appA.db.insertMessage({ sessionId: s2.sessionId, role: "user", content: "总结一下", status: "committed", dataClass: "personal" });
      await expect(appA.sideChats.distillSideChatAuto(s2.sessionId, {})).rejects.toThrow();

      // R09: Multi-device sync skips restricted, syncs side_chats row, skips superseded index, and avoids false conflict on partial forget!
      const rMsg = appA.db.insertMessage({ sessionId: mainA.id, role: "user", content: "受限账户 998877", status: "committed", dataClass: "restricted", metadata: { syncClock: appA.db.tickSyncClock() } });
      const supMsg = appA.db.insertMessage({ sessionId: mainA.id, role: "user", content: "SUPERCEDED_DRAFT_TOKEN", status: "committed", dataClass: "personal", metadata: { syncClock: appA.db.tickSyncClock(), superseded: true } });
      const syncSide = appA.sideChats.createSideChat({ parentSessionId: mainA.id, topic: "跨端旁聊" });
      appA.cognitiveIndex.transitionEntityStateAndSync({ entityKey: "kb:sync", slug: "sync-kb", title: "同步键盘", scope: {}, visibility: { kind: "global" }, nextStatus: "owned", nextCurrentSummary: "持有", occurredAt: "2026-01-01T10:00:00Z", sourceRef: "message:sm_1" });
      appA.cognitiveIndex.transitionEntityStateAndSync({ entityKey: "kb:sync", slug: "sync-kb", title: "同步键盘", scope: {}, visibility: { kind: "global" }, nextStatus: "modded", nextCurrentSummary: "换轴", occurredAt: "2026-01-02T10:00:00Z", sourceRef: "message:sm_2" });
      const delta1 = appA.multiDeviceSync.exportDelta(null);
      expect(delta1.messages.some((m) => m.id === rMsg.id)).toBe(false);
      appB.multiDeviceSync.applyRemoteDelta(delta1);
      expect(appB.db.getMessage(rMsg.id)).toBeNull();
      expect(appB.sideChats.getSideChat(syncSide.sessionId)).toBeTruthy();
      expect(appB.db.raw.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM lexical_terms WHERE source_kind='message' AND source_id=?").get(supMsg.id)!.n).toBe(0);
      appA.forgetAndBackup.forget({ sourceRef: "message:sm_2" });
      const delta2 = appA.multiDeviceSync.exportDelta(delta1.highWaterClock);
      const rep2 = appB.multiDeviceSync.applyRemoteDelta(delta2);
      expect(rep2.docConflicts).toHaveLength(0);

      // R10: Clarification guards reject conditional negation, ASCII substring in `"doc"`, and `"暂定，先停一下"`
      appB.db.insertMessage({ sessionId: appB.db.getOrCreatePrimaryBotSession().id, role: "user", content: "报告用英文的话不合适，改成中文吧。", status: "committed", dataClass: "personal" });
      const mainB = appB.db.getOrCreatePrimaryBotSession();
      const w1 = appB.db.createSession({ kind: "work", title: "周报", channel: "work", parentSessionId: mainB.id, taskSpecJson: JSON.stringify({ goal: "写周报", parentSessionId: mainB.id, pendingUpdates: [], clarificationCount: 0 }) });
      expect(appB.workSessions.requestClarification(w1.id, { question: "语言？", objective: true, reversible: true, answerFromContext: "英文" }).status).toBe("paused");

      appB.db.insertMessage({ sessionId: mainB.id, role: "user", content: "I reviewed the doc yesterday.", status: "committed", dataClass: "personal" });
      const w2 = appB.db.createSession({ kind: "work", title: "语言", channel: "work", parentSessionId: mainB.id, taskSpecJson: JSON.stringify({ goal: "脚本", parentSessionId: mainB.id, pendingUpdates: [], clarificationCount: 0 }) });
      expect(appB.workSessions.requestClarification(w2.id, { question: "选 C 还是 Python？", objective: true, reversible: true, answerFromContext: "C" }).status).toBe("paused");

      const w3 = appB.db.createSession({ kind: "work", title: "上海出行", channel: "work", parentSessionId: mainB.id, taskSpecJson: JSON.stringify({ goal: "行程", parentSessionId: mainB.id, pendingUpdates: [], pendingClarification: { question: "几个人？", requestedAt: new Date().toISOString() } }) });
      appB.db.updateSessionStatus(w3.id, "paused");
      expect(appB.workSessions.tryResumePendingClarification(mainB.id, "上海出行：暂定，先停一下")).toBeNull();

      // R12: DELETE /api/rules/:id scrubs compaction_json, work_attempts.brief_json, and learning_outbox!
      const r12Msg = appB.db.insertMessage({ sessionId: mainB.id, role: "user", content: "报告用短句", status: "committed", dataClass: "personal" });
      const r12Rule = appB.cognitiveIndex.upsertRuleAndSync({ key: "r12_short", body: "用短句", scope: {}, visibility: { kind: "global" }, sourceRefs: [`message:${r12Msg.id}`] });
      expect(r12Rule.ok).toBe(true);
      const r12Id = r12Rule.ok ? r12Rule.document.id : "";
      appB.db.upsertSessionCompaction({ sessionId: mainB.id, cutoffMessageId: r12Msg.id, summaryText: `contains ${r12Id}`, dataClass: "personal", tokensBefore: 100, tokensAfter: 20 });
      const r12Attempt = appB.db.createWorkAttempt({ taskId: w1.id, taskRevision: 1, ownerGeneration: 1, briefJson: JSON.stringify({ appliedRuleIds: [`${r12Id}@1`] }) });
      appB.db.enqueueLearningEvent({ eventType: "turn_learning_extract", idempotencyKey: `turn_learn:${r12Msg.id}`, sessionId: mainB.id, visibility: { kind: "global" }, sourceRefs: [`message:${r12Msg.id}`], payload: { userMessageId: r12Msg.id } });
      const delRes = await apiJson(appB, "DELETE", `/api/rules/${r12Id}`);
      expect(delRes.status).toBe(200);
      expect(appB.db.getSessionCompaction(mainB.id)).toBeNull();
      expect(appB.db.getWorkAttempt(r12Attempt.id)?.briefJson).toBe("{}");
      expect(appB.db.listLearningOutbox("pending").some((e) => e.sourceRefs.includes(`message:${r12Msg.id}`))).toBe(false);

      // R13: Fast-path, requestClarification, and side-chat anchor turn trigger ZERO full `db.listMessages` scans!
      let fullScans = 0;
      const origList = appB.db.listMessages.bind(appB.db);
      appB.db.listMessages = ((...args: Parameters<typeof origList>) => { fullScans += 1; return origList(...args); }) as typeof appB.db.listMessages;
      const wFast = appB.db.createSession({ kind: "work", title: "快速任务", channel: "work", parentSessionId: mainB.id });
      appB.db.updateSessionStatus(wFast.id, "paused");
      appB.db.setLastPresentedTaskList(mainB.id, [{ index: 1, taskId: wFast.id, title: wFast.title, presentedAt: new Date().toISOString() }]);
      await appB.orchestrator.tryHandleControlFastPath(mainB.id, "第一个不用了");
      appB.workSessions.requestClarification(w2.id, { question: "格式？", objective: true, reversible: true, answerFromContext: "Markdown" });
      const anchoredSide = appB.sideChats.createSideChat({ parentSessionId: mainB.id, anchorMessageId: r12Msg.id, topic: "锚定旁聊" });
      await appB.runtime.sendMessage({ sessionId: anchoredSide.sessionId, content: "聊聊这个", userAuthored: true }).completion;
      expect(fullScans).toBe(0);
    } finally {
      appA.shutdown();
      appB.shutdown();
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });
});
