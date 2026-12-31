import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LearningContextPacket, LearningProposalDecision } from "../src/agent/orchestration/learning_worker.ts";
import { handleApiRequest, type ApiRouterDeps } from "../src/agent/server/routes.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig, type BootstrapOverrides } from "../src/main.ts";
import type { ModelProviderRequest } from "../src/types.ts";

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
    getConnectionSettings: () => { throw new Error("unused"); },
    updateConnectionSettings: () => { throw new Error("unused"); },
    clearConnectionSecret: () => { throw new Error("unused"); },
  };
}

async function sendHttp(app: ReturnType<typeof openApp>, sessionId: string, content: string) {
  const url = new URL(`http://local/api/sessions/${sessionId}/messages?sync=true`);
  const res = await handleApiRequest(
    new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content }) }),
    url,
    toDeps(app),
  );
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()) as { userMessage: { id: string }; assistantMessage: { id: string; content: string } };
}

describe("GPT f98b3ed Audit Regressions (F01–F11 + Bounded DB Window + Coalesced Batching)", () => {
  test("F01: distinct entities with shared suffix, duplicate explicit slug, or truncated long prefix never overwrite on disk across rebuild & restart", async () => {
    const root = makeTempDir("alcor-f01-");
    let nextDecisions: Array<Partial<LearningProposalDecision>> = [];
    const makeProvider = () => ({
      name: "fixture",
      model: "local",
      isMock: false,
      async *stream(req: ModelProviderRequest) {
        if (req.instructions.includes("cognitive learning judge")) {
          const packet = JSON.parse(req.messages.at(-1)!.content) as LearningContextPacket;
          const targetId = packet.targetMessageIds[0]!;
          const decisions = nextDecisions.map((d) => ({ sourceMessageIds: [targetId], ...d }));
          yield { type: "completed" as const, text: JSON.stringify({ decisions }), finishReason: "stop", usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
          return;
        }
        yield { type: "completed" as const, text: "好的", finishReason: "stop", usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
      },
    });

    let app = openApp(root, { provider: makeProvider() });
    try {
      const s = app.db.getOrCreatePrimaryBotSession().id;
      const runCase = async (msg: string, decision: Partial<LearningProposalDecision>) => {
        nextDecisions = [decision];
        await sendHttp(app, s, msg);
        const r = await app.learningWorker.processDueEvents();
        expect(r.failed).toBe(0);
      };

      // 1. Same suffix across namespaces (`keyboard:orion` vs `mouse:orion`)
      await runCase("我买了 Orion 牌键盘。", { kind: "entity_transition", entityKey: "keyboard:orion", title: "Orion 键盘", nextStatus: "owned", summary: "持有 Orion 键盘" });
      await runCase("我还买了 Orion 牌鼠标。", { kind: "entity_transition", entityKey: "mouse:orion", title: "Orion 鼠标", nextStatus: "owned", summary: "持有 Orion 鼠标" });

      // 2. Explicit duplicate slug from model
      await runCase("项目 A 启动。", { kind: "entity_transition", entityKey: "project:alpha", slug: "shared-slug", title: "项目 A", nextStatus: "active", summary: "项目 A 进行中" });
      await runCase("项目 B 启动。", { kind: "entity_transition", entityKey: "project:beta", slug: "shared-slug", title: "项目 B", nextStatus: "active", summary: "项目 B 进行中" });

      // 3. Truncated 32-char prefix collision
      const longPrefix = "hardware:super-long-shared-prefix-device-name";
      await runCase("设备 1 入手。", { kind: "entity_transition", entityKey: `${longPrefix}-01`, title: "长前缀设备 1", nextStatus: "owned", summary: "设备 1" });
      await runCase("设备 2 入手。", { kind: "entity_transition", entityKey: `${longPrefix}-02`, title: "长前缀设备 2", nextStatus: "owned", summary: "设备 2" });

      // 4. Direct MarkdownVault collision guard (even without LearningWorker!)
      const d1 = app.cognitiveIndex.upsertWikiPageAndSync({ slug: "direct-same", category: "entities", entityKey: "direct:one", scope: {}, visibility: { kind: "global" }, title: "直写实体 1", currentSection: "- 一", sourceRefs: ["s:1"] });
      const d2 = app.cognitiveIndex.upsertWikiPageAndSync({ slug: "direct-same", category: "entities", entityKey: "direct:two", scope: {}, visibility: { kind: "global" }, title: "直写实体 2", currentSection: "- 二", sourceRefs: ["s:2"] });
      expect(d1.ok && d2.ok && d1.document.filePath !== d2.document.filePath).toBe(true);

      const beforeKeys = app.markdownVault.scanAll().filter((d) => d.kind === "episode").map((d) => d.entityKey).sort();
      expect(beforeKeys).toHaveLength(8);

      // Survives index rebuild + full restart
      app.cognitiveIndex.rebuildFromScratch();
      expect(app.cognitiveIndex.listItems({ kind: "episode", state: "active" })).toHaveLength(8);
      app.shutdown();
      app = openApp(root, { provider: makeProvider() });
      expect(app.cognitiveIndex.listItems({ kind: "episode", state: "active" })).toHaveLength(8);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("F02 & F04: counterexample links to original candidate (and blocks cross-scope mutation); mid-inference deleted target is never recreated", async () => {
    const root = makeTempDir("alcor-f02-f04-");
    let replyFn: (p: LearningContextPacket) => LearningProposalDecision[] = () => [];
    const app = openApp(root, {
      provider: {
        name: "fixture",
        model: "local",
        isMock: false,
        async *stream(req: ModelProviderRequest) {
          if (req.instructions.includes("cognitive learning judge")) {
            const p = JSON.parse(req.messages.at(-1)!.content) as LearningContextPacket;
            yield { type: "completed" as const, text: JSON.stringify({ decisions: replyFn(p) }), finishReason: "stop", usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
            return;
          }
          yield { type: "completed" as const, text: "好的", finishReason: "stop", usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
        },
      },
    });
    try {
      const s = app.db.getOrCreatePrimaryBotSession().id;

      // F02: Create global candidate -> cross-scope side_chat counterexample MUST be rejected -> same-scope counterexample links in-place & suppresses recall!
      replyFn = (p) => [{ kind: "preference_candidate", title: "键盘羽毛图案", domain: "hardware/keyboard", summary: "用户喜欢键盘上的羽毛图案", sourceMessageIds: p.targetMessageIds }];
      await sendHttp(app, s, "我喜欢键盘上的羽毛图案。");
      await app.learningWorker.processDueEvents();
      const origCand = app.markdownVault.scanAll().find((d) => d.kind === "candidate")!;
      expect(origCand).toBeTruthy();
      expect(app.cognitiveIndex.recallCognitiveContext({ sessionId: s, query: "键盘羽毛图案" }).candidates).toHaveLength(1);

      // Cross-scope side_chat counterexample MUST NOT mutate global candidate!
      const side = app.sideChats.createSideChat({ parentSessionId: s, topic: "旁聊" });
      replyFn = (p) => [{ kind: "counterexample", targetItemId: origCand.id, expectedVersion: origCand.version, summary: "旁聊里说错了", sourceMessageIds: p.targetMessageIds }];
      await sendHttp(app, side.sessionId, "刚才在旁聊说错了。");
      await app.learningWorker.processDueEvents();
      expect(app.cognitiveIndex.recallCognitiveContext({ sessionId: s, query: "键盘羽毛图案" }).candidates).toHaveLength(1);

      // Same-scope counterexample attaches in-place (preserving original body & 1 candidate doc!) and removes from recall
      replyFn = (p) => [{ kind: "counterexample", targetItemId: origCand.id, expectedVersion: origCand.version, summary: "羽毛图案是同事的偏好，撤回原说法", sourceMessageIds: p.targetMessageIds }];
      await sendHttp(app, s, "上一句是我替同事写的。");
      await app.learningWorker.processDueEvents();
      const updatedCands = app.markdownVault.scanAll().filter((d) => d.kind === "candidate");
      expect(updatedCands).toHaveLength(1);
      expect(updatedCands[0]!.id).toBe(origCand.id);
      expect(updatedCands[0]!.body).toBe("用户喜欢键盘上的羽毛图案");
      expect(updatedCands[0]!.evidence?.some((e) => e.role === "counterexample" && e.note?.includes("同事"))).toBe(true);
      expect(app.cognitiveIndex.recallCognitiveContext({ sessionId: s, query: "键盘羽毛图案" }).candidates).toHaveLength(0);

      // F04: Item deleted during inference MUST stay deleted (late update with targetItemId NEVER creates a new item!)
      replyFn = (p) => [{ kind: "entity_transition", entityKey: "keyboard:nut75", title: "Nut75", nextStatus: "owned", summary: "持有 Nut75", sourceMessageIds: p.targetMessageIds }];
      await sendHttp(app, s, "我买了 Nut75。");
      await app.learningWorker.processDueEvents();
      const kbDoc = app.markdownVault.scanAll().find((d) => d.entityKey === "keyboard:nut75")!;
      expect(kbDoc).toBeTruthy();

      const m2 = await sendHttp(app, s, "之前那把键盘已经卖了。");
      replyFn = () => {
        app.forgetAndBackup.forget({ itemId: kbDoc.id, reason: "mid_inference_delete" });
        return [{
          kind: "entity_transition",
          entityKey: "keyboard:nut75",
          title: "Nut75",
          targetItemId: kbDoc.id,
          expectedVersion: kbDoc.version,
          nextStatus: "retired",
          summary: "Nut75 已售出",
          sourceMessageIds: [m2.userMessage.id],
        }];
      };
      await app.learningWorker.processDueEvents();
      expect(app.markdownVault.scanAll().filter((d) => d.kind === "episode")).toHaveLength(0);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("F03, F05, F06, F09, F10, F11: disabled/steered/revoked turns excluded from packets, strict schema & truncation guards, multi-source provenance & restore", async () => {
    const root = makeTempDir("alcor-f03-f11-");
    const packets: LearningContextPacket[] = [];
    let replyFn: (p: LearningContextPacket) => unknown[] = () => [];
    let finishReason = "stop";
    let holdForeground: (() => Promise<void>) | null = null;

    const app = openApp(root, {
      hysteresisWindow: { minMessages: 4, maxMessages: 8 },
      provider: {
        name: "fixture",
        model: "local",
        isMock: false,
        async *stream(req: ModelProviderRequest) {
          if (req.instructions.includes("cognitive learning judge")) {
            const p = JSON.parse(req.messages.at(-1)!.content) as LearningContextPacket;
            packets.push(p);
            yield { type: "completed" as const, text: JSON.stringify({ decisions: replyFn(p) }), finishReason, usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
            return;
          }
          if (holdForeground) await holdForeground();
          yield { type: "completed" as const, text: "好的", finishReason: "stop", usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
        },
      },
    });
    try {
      const s = app.db.getOrCreatePrimaryBotSession().id;

      // F03 + F09: Disabled send AND disabled steer never enter future packets or compaction targets
      app.learningWorker.setAutoLearningEnabled(false);
      await sendHttp(app, s, "关闭期间普通消息 bluewhale42");
      let release!: () => void;
      let started!: () => void;
      const waitGate = new Promise<void>((r) => { release = r; });
      const readyGate = new Promise<void>((r) => { started = r; });
      holdForeground = async () => { started(); await waitGate; };
      const activeTurn = app.runtime.sendMessage({ sessionId: s, content: "帮我起草清单" });
      await readyGate;
      const steered = app.runtime.steerSession({ sessionId: s, content: "关闭期间插话 amberbook43" });
      expect(steered.mode).toBe("steered");
      expect(app.db.getMessage(steered.userMessage.id)?.metadata.learningEligible).toBe(false);
      release();
      holdForeground = null;
      await activeTurn.completion;

      app.learningWorker.setAutoLearningEnabled(true);
      replyFn = () => [];
      for (let i = 0; i < 7; i += 1) {
        await sendHttp(app, s, `恢复后正常对话 ${i}`);
        await app.learningWorker.processDueEvents();
      }
      expect(packets.some((p) => JSON.stringify(p.nearbyDialogue).includes("bluewhale42"))).toBe(false);
      expect(packets.some((p) => p.targetMessageIds.includes(steered.userMessage.id))).toBe(false);
      expect(packets.some((p) => JSON.stringify(p.nearbyDialogue).includes("amberbook43"))).toBe(false);

      // F11: Revoked source message omitted from subsequent learning judge packets
      const revMsg = await sendHttp(app, s, "敏感草稿代号 amberbook58");
      await app.learningWorker.processDueEvents();
      app.forgetAndBackup.forget({ sourceRef: `message:${revMsg.userMessage.id}` });
      await sendHttp(app, s, "你好呀");
      await app.learningWorker.processDueEvents();
      expect(JSON.stringify(packets.at(-1)!.nearbyDialogue)).not.toContain("amberbook58");

      // F05: Incomplete placeholder decision rejected & not marked evaluated
      replyFn = (p) => [{ kind: "entity_transition", sourceMessageIds: p.targetMessageIds }];
      const f05Msg = await sendHttp(app, s, "今天天气不错。");
      const f05Report = await app.learningWorker.processDueEvents();
      expect(f05Report.failed).toBe(1);
      expect(app.markdownVault.scanAll().filter((d) => d.kind === "episode")).toHaveLength(0);
      expect(app.db.getMessage(f05Msg.userMessage.id)?.metadata.learningEvaluatedAt).toBeUndefined();

      // F06: Truncated learning answer (`finishReason="length"`) never commits & stays unevaluated
      finishReason = "length";
      replyFn = (p) => [{ kind: "entity_transition", entityKey: "keyboard:trunc", title: "截断键盘", nextStatus: "owned", summary: "截断测试", sourceMessageIds: p.targetMessageIds }];
      const f06Msg = await sendHttp(app, s, "我买了一把截断测试键盘。");
      const f06Report = await app.learningWorker.processDueEvents();
      expect(f06Report.failed).toBe(1);
      expect(app.markdownVault.scanAll().filter((d) => d.kind === "episode")).toHaveLength(0);
      expect(app.db.getMessage(f06Msg.userMessage.id)?.metadata.learningEvaluatedAt).toBeUndefined();
      finishReason = "stop";

      // F10: Multi-source compaction retains ALL cited sources & survives backup/forget of either source!
      const mA = app.db.insertMessage({ sessionId: s, role: "user", content: "我正在做一个项目。", status: "committed", dataClass: "personal", metadata: { learningEligible: true } });
      const mB = app.db.insertMessage({ sessionId: s, role: "user", content: "这个项目代号星轨。", status: "committed", dataClass: "personal", metadata: { learningEligible: true } });
      app.db.enqueueLearningEvent({
        eventType: "pre_compaction_flush", idempotencyKey: "f10_multi_src", sessionId: s,
        sourceRefs: [`message:${mA.id}`, `message:${mB.id}`], visibility: { kind: "global" },
        payload: { compactedCount: 2, requiresModel: true },
      });
      replyFn = () => [{ kind: "entity_transition", entityKey: "project:star", title: "项目星轨", nextStatus: "active", summary: "正在推进星轨项目", sourceMessageIds: [mA.id, mB.id] }];
      await app.learningWorker.processDueEvents();
      const starDoc = app.markdownVault.scanAll().find((d) => d.entityKey === "project:star")!;
      expect([...starDoc.sourceRefs].sort()).toEqual([`message:${mA.id}`, `message:${mB.id}`].sort());

      // Backup with both sources -> forget first source -> restore -> revoked joint statement stays scrubbed!
      const snap = app.forgetAndBackup.createManifestBackup("f10-multi");
      app.forgetAndBackup.forget({ sourceRef: `message:${mA.id}` });
      expect(app.markdownVault.readDocumentById(starDoc.id)).toBeNull();
      const restored = app.forgetAndBackup.restoreFromManifestBackup(snap.snapshotDir);
      expect(restored.ok).toBe(true);
      expect(app.markdownVault.readDocumentById(starDoc.id)).toBeNull();
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("F07, F08 & Perf: deferred clarification stays paused; superseded answer cannot auto-confirm; bounded DB read & coalesced turn batching", async () => {
    const root = makeTempDir("alcor-f07-f08-perf-");
    let workRuns = 0;
    let learningModelCalls = 0;
    const app = openApp(root, {
      provider: {
        name: "fixture",
        model: "local",
        isMock: false,
        async *stream(req: ModelProviderRequest) {
          if (req.instructions.includes("cognitive learning judge")) {
            learningModelCalls += 1;
            yield { type: "completed" as const, text: JSON.stringify({ decisions: [] }), finishReason: "stop", usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
            return;
          }
          yield { type: "completed" as const, text: "好的", finishReason: "stop", usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
        },
      },
      taskExecutor: {
        name: "runtime_worker",
        async execute() {
          workRuns += 1;
          return { outputText: "草稿", toolExecutions: [], aborted: false };
        },
      },
    });
    try {
      const s = app.db.getOrCreatePrimaryBotSession().id;

      // F07: Deferred clarification with title prefix stays paused!
      const tripId = app.db.createSession({
        kind: "work", title: "上海出行", channel: "work", parentSessionId: s,
        taskSpecJson: JSON.stringify({ parentSessionId: s, goal: "整理行程", pendingUpdates: [], clarificationCount: 0 }),
      }).id;
      app.workSessions.requestClarification(tripId, { question: "几个人出行？", objective: false, reversible: true });
      await sendHttp(app, s, "上海出行：人数还没定，先别继续。");
      await Bun.sleep(40);
      expect(app.db.getSession(tripId)?.status).toBe("paused");
      expect(workRuns).toBe(0);

      // F08: Earlier decision superseded by later user message without repeating old keyword cannot auto-confirm!
      await sendHttp(app, s, "报告用英文。");
      await sendHttp(app, s, "刚才的决定作废，改成中文。");
      const repId = app.db.createSession({
        kind: "work", title: "报告", channel: "work", parentSessionId: s,
        taskSpecJson: JSON.stringify({ parentSessionId: s, goal: "起草报告", pendingUpdates: [], clarificationCount: 0 }),
      }).id;
      const clarRes = await app.toolGateway.invoke(
        "work_request_clarification",
        { question: "报告用什么语言？", objective: true, reversible: true, answerFromContext: "英文" },
        { sessionId: repId, channel: "work", contextDataClasses: ["personal"] },
      );
      expect((clarRes.execution.result as { status: string; answer?: string }).status).toBe("paused");
      expect((clarRes.execution.result as { answer?: string }).answer).not.toBe("英文");

      // Perf & Coalescing: 2,000 historical rows + 3 queued turns -> ZERO full `listMessages` scans AND 1 coalesced LLM call!
      const ins = app.db.raw.query("INSERT INTO messages (id,session_id,role,content,status,data_class,metadata_json,created_at,updated_at) VALUES (?,?,'user',?,'committed','personal','{\"learningEligible\":true,\"learningEvaluatedAt\":\"2025-01-01T00:00:00Z\"}',?,?)");
      app.db.raw.transaction(() => {
        for (let i = 1; i <= 2000; i += 1) {
          const ts = new Date(Date.UTC(2020, 0, 1) + i * 1000).toISOString();
          ins.run(`hist_${i}`, s, `历史消息 ${i}`, ts, ts);
        }
      })();
      let fullScanCalls = 0;
      const origList = app.db.listMessages.bind(app.db);
      app.db.listMessages = ((...args: Parameters<typeof origList>) => {
        fullScanCalls += 1;
        return origList(...args);
      }) as typeof app.db.listMessages;

      await sendHttp(app, s, "连续消息 A");
      await sendHttp(app, s, "连续消息 B");
      await sendHttp(app, s, "连续消息 C");
      learningModelCalls = 0;
      fullScanCalls = 0;
      const sweep = await app.learningWorker.processDueEvents({ limit: 20 });
      expect(sweep.failed).toBe(0);
      expect(fullScanCalls).toBe(0);
      expect(learningModelCalls).toBe(1); // Coalesced all pending same-scope turns into ONE model call!
    } finally {
      await app.workSessions.quiesce();
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
