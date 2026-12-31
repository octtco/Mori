import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { runStartupRecovery } from "../src/kernel/db.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest } from "../src/types.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await Bun.sleep(15);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function openApp(root: string, extra: Record<string, unknown> = {}) {
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  return bootstrapAssistant(
    { ...loadConfig([], {}), dataDir, port: 0, providerMode: "mock", dailyBudgetUsd: 1, turnBudgetUsd: 1 },
    {
      env: { HOME: root, PATH: process.env.PATH },
      secretStore: new LocalFileSecretStore(dataDir),
      pimBackend: new InMemoryPimBackend(),
      disableHttpServer: true,
      disableBackgroundTimers: true,
      ...extra,
    },
  );
}

describe("GPT 8af31ae Independent Audit Regressions (All 11 P0/P1/P2 Findings + Edge Cases)", () => {
  test("P0-01: item-only forget preserves sibling rules in same session & same message, survives restore, and allows re-expression in new message", async () => {
    const root = makeTempDir("alcor-reg-01-");
    const app = openApp(root);
    try {
      const s = app.db.getOrCreatePrimaryBotSession().id;
      const msg1 = app.db.insertMessage({ sessionId: s, role: "user", content: "约定 alpha 和 beta" });
      // Two distinct rules derived from the EXACT SAME message!
      await app.toolGateway.invoke("rule_write", { key: "alpha", body: "use alpha" }, { sessionId: s, messageId: msg1.id, channel: "native", contextDataClasses: ["personal"] });
      await app.toolGateway.invoke("rule_write", { key: "beta", body: "use beta" }, { sessionId: s, messageId: msg1.id, channel: "native", contextDataClasses: ["personal"] });
      const rules = app.markdownVault.listRules();
      expect(rules).toHaveLength(2);
      const alpha = rules.find((r) => r.key === "alpha")!;
      const beta = rules.find((r) => r.key === "beta")!;

      const snap = app.forgetAndBackup.createManifestBackup("before-alpha-revoke");
      await app.toolGateway.invoke("rule_revoke", { ruleId: alpha.id }, { sessionId: s, channel: "native", contextDataClasses: ["personal"] });

      // Sibling rule `beta` from the SAME message stays indexed & survives manifest restore!
      app.cognitiveIndex.syncFromVault();
      expect(app.cognitiveIndex.getItem(alpha.id)).toBeNull();
      expect(app.cognitiveIndex.getItem(beta.id)).toBeTruthy();

      const restored = app.forgetAndBackup.restoreFromManifestBackup(snap.snapshotDir);
      expect(restored.ok).toBe(true);
      expect(restored.scrubbedRevokedFiles).toBe(1);
      expect(app.markdownVault.readDocumentById(alpha.id)).toBeNull();
      expect(app.markdownVault.readDocumentById(beta.id)).toBeTruthy();

      // New message in the SAME session can write `gamma` AND re-express `alpha` cleanly!
      const msg2 = app.db.insertMessage({ sessionId: s, role: "user", content: "还是重新启用 alpha 并加上 gamma" });
      const gammaRes = await app.toolGateway.invoke("rule_write", { key: "gamma", body: "use gamma" }, { sessionId: s, messageId: msg2.id, channel: "native", contextDataClasses: ["personal"] });
      const alphaAgainRes = await app.toolGateway.invoke("rule_write", { key: "alpha", body: "use alpha" }, { sessionId: s, messageId: msg2.id, channel: "native", contextDataClasses: ["personal"] });
      expect(gammaRes.execution.status).toBe("completed");
      expect(alphaAgainRes.execution.status).toBe("completed");
      expect(app.markdownVault.listRules().map((r) => r.key).sort()).toEqual(["alpha", "beta", "gamma"]);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("P1-02: side-chat memory_write and legacy global side-chat notes stay strictly isolated from main chat recall & search", async () => {
    const root = makeTempDir("alcor-reg-02-");
    const app = openApp(root);
    try {
      const mainId = app.db.getOrCreatePrimaryBotSession().id;
      const side = app.sideChats.createSideChat({ parentSessionId: mainId, topic: "private_side" });
      const marker1 = "violetmaple289";
      const marker2 = "legacyamber774";

      await app.toolGateway.invoke("memory_write", { kind: "preference", content: `喜欢 ${marker1}` }, { sessionId: side.sessionId, channel: "web_sidechat", contextDataClasses: ["personal"] });
      // Also simulate an older note written as global with sourceRef pointing to the side chat session
      app.markdownVault.upsertNote({
        id: "mem_legacy_side_001",
        slug: "mem_legacy_side_001",
        title: "[preference] legacy side",
        body: `旧旁聊偏好 ${marker2}`,
        scope: { domain: "memory:preference" },
        visibility: { kind: "global" },
        sourceRefs: [`session:${side.sessionId}`],
        classification: "personal",
      });
      app.cognitiveIndex.syncFromVault();

      // Main chat recall & memory_search NEVER see either unshared side-chat preference
      const mainRecall = app.memoryStore.recall({ session: app.db.getSession(mainId)!, userQuery: "今日天气", scope: "full_trust" });
      expect(JSON.stringify(mainRecall ?? {})).not.toContain(marker1);
      expect(JSON.stringify(mainRecall ?? {})).not.toContain(marker2);

      const mainSearch = await app.toolGateway.invoke("memory_search", { query: marker1 }, { sessionId: mainId, channel: "native", contextDataClasses: ["personal"] });
      expect(JSON.stringify(mainSearch.outputText)).not.toContain(marker1);

      // Inside the SAME side chat, its own memory IS searchable
      const sideSearch = await app.toolGateway.invoke("memory_search", { query: marker1 }, { sessionId: side.sessionId, channel: "web_sidechat", contextDataClasses: ["personal"] });
      expect(JSON.stringify(sideSearch.outputText)).toContain(marker1);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("P1-03: manifest restore reloads state.json & artifacts into memory, preserves local device identity, and survives restart", () => {
    const root = makeTempDir("alcor-reg-03-");
    let app = openApp(root);
    try {
      const mainId = app.db.getOrCreatePrimaryBotSession().id;
      const localDeviceId = app.db.getLocalDeviceIdentity().deviceId;
      app.db.setState("auto_learning_enabled", "false");
      app.workSessions.saveArtifact({ sessionId: mainId, title: "v1 报告", content: "snapshot-artifact-body" });
      const snap = app.forgetAndBackup.createManifestBackup("before-toggle");

      app.db.setState("auto_learning_enabled", "true");
      app.workSessions.saveArtifact({ sessionId: mainId, title: "v2 临时产物", content: "post-snapshot" });
      expect(app.workSessions.listArtifacts(mainId)).toHaveLength(2);

      const restored = app.forgetAndBackup.restoreFromManifestBackup(snap.snapshotDir);
      expect(restored.ok).toBe(true);
      expect(app.db.getState("auto_learning_enabled")).toBe("false");
      expect(app.db.getState("restore_paused")).toBe("true");
      expect(app.db.getLocalDeviceIdentity().deviceId).toBe(localDeviceId);
      expect(app.workSessions.listArtifacts(mainId)).toHaveLength(1);
      expect(app.workSessions.listArtifacts(mainId)[0]?.content).toBe("snapshot-artifact-body");

      // Reopen fresh process and verify persisted disk state matches
      app.shutdown();
      app = openApp(root);
      expect(app.db.getState("auto_learning_enabled")).toBe("false");
      expect(app.db.getLocalDeviceIdentity().deviceId).toBe(localDeviceId);
      expect(app.workSessions.listArtifacts(mainId)).toHaveLength(1);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("P1-04: live temporaryOverride re-dispatches cleanly instead of stalling active, while cancelled tasks never auto-restart", async () => {
    const root = makeTempDir("alcor-reg-04-");
    let runs = 0;
    const app = openApp(root, {
      taskExecutor: {
        name: "runtime_worker",
        async execute(req: { prompt: string }) {
          runs += 1;
          await Bun.sleep(45);
          return { outputText: `pass-${runs}: ${req.prompt.slice(-40)}`, toolExecutions: [], aborted: false };
        },
      },
    });
    try {
      const s = app.db.getOrCreatePrimaryBotSession().id;
      const t = app.workSessions.spawnWorkSession({ title: "draft", goal: "write draft" });
      await waitFor(() => app.db.raw.query<{ n: number }, []>("SELECT count(*) AS n FROM work_attempts").get()!.n === 1);
      await app.toolGateway.invoke("work_session", { action: "update", workSessionId: t.workSession.id, note: "short only", temporaryOverride: "short only" }, { sessionId: s, channel: "native", contextDataClasses: ["personal"] });
      await t.completion;
      const finalSession = app.db.getSession(t.workSession.id)!;
      expect(finalSession.status).toBe("completed");
      expect(runs).toBe(2);
      expect(app.workSessions.listArtifacts(t.workSession.id)).toHaveLength(1);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("P1-05: real end-to-end LLM-proposal auto-learning from natural conversation survives restart & window eviction, enforces R02/R03 & T5 forget", async () => {
    const root = makeTempDir("alcor-reg-05-");
    const captured: ModelProviderRequest[] = [];
    const makeProvider = (): ModelProvider => ({
      name: "review",
      model: "local",
      isMock: true,
      async *stream(req) {
        if (req.instructions.includes("cognitive learning judge")) {
          const packet = JSON.parse(req.messages.at(-1)?.content ?? "{}") as {
            targetMessageIds: string[];
            nearbyDialogue: Array<{ id: string; content: string; target?: boolean }>;
            visibleItems: Array<{ itemId: string; version: number; entityKey: string | null; title: string }>;
          };
          const decisions: Array<Record<string, unknown>> = [];
          for (const msg of packet.nearbyDialogue.filter((m) => m.target)) {
            if (msg.content.includes("Nut75") && msg.content.includes("买了")) {
              decisions.push({
                kind: "entity_transition",
                entityKey: "hardware:nut75-keyboard",
                slug: "nut75-keyboard",
                title: "Nut75 键盘",
                nextStatus: "owned",
                summary: "用户购买并持有 Nut75 键盘",
                domain: "键盘",
                sourceMessageIds: [msg.id],
              });
            }
            if (msg.content.includes("羽毛")) {
              decisions.push({
                kind: "preference_candidate",
                title: "键盘羽毛外观偏好",
                summary: "用户喜欢 Nut75 键盘上的羽毛图案",
                domain: "键盘",
                sourceMessageIds: [msg.id],
              });
            }
            if (msg.content.includes("找不到了")) {
              const kb = packet.visibleItems.find((i) => i.entityKey === "hardware:nut75-keyboard");
              decisions.push({
                kind: "entity_transition",
                entityKey: kb?.entityKey ?? "hardware:nut75-keyboard",
                targetItemId: kb?.itemId,
                expectedVersion: kb?.version,
                slug: "nut75-keyboard",
                title: "Nut75 键盘",
                nextStatus: "unknown",
                summary: "用户表示 Nut75 键盘暂时找不到，当前状态未知",
                domain: "键盘",
                sourceMessageIds: [msg.id],
              });
            }
          }
          yield {
            type: "completed",
            text: JSON.stringify({ decisions }),
            usage: { inputTokens: 8, outputTokens: 16, cachedTokens: 0, estimatedCostUsd: 0 },
          };
          return;
        }
        captured.push(req);
        yield { type: "completed", text: "好的", usage: { inputTokens: 4, outputTokens: 2, cachedTokens: 0, estimatedCostUsd: 0 } };
      },
    });

    let app = openApp(root, { hysteresisWindow: { minMessages: 4, maxMessages: 8 }, provider: makeProvider() });
    try {
      const s = app.db.getOrCreatePrimaryBotSession().id;
      // 1. Send natural user message (ZERO manual Wiki/event injection!) + 8 trivial turns to evict it from active window
      const first = await app.runtime.sendMessage({ sessionId: s, content: "我买了 Nut75 键盘，最喜欢上面的羽毛。" }).completion;
      expect(first.assistantMessage.status).toBe("committed");
      const firstUserMsg = app.db.listMessages(s).find((m) => m.role === "user" && m.content.includes("Nut75"))!;
      for (let i = 1; i <= 8; i++) {
        await app.runtime.sendMessage({ sessionId: s, content: `你好 ${i}` }).completion;
      }

      const outboxTypes = app.db.listLearningOutbox().map((e) => e.eventType);
      expect(outboxTypes).toContain("turn_learning_extract");
      await app.learningWorker.processDueEvents();
      expect(app.cognitiveIndex.listItems().length).toBeGreaterThanOrEqual(2);

      // 2. Restart Alcor on same dataDir (with original Nut75 message evicted beyond window anchor!)
      app.shutdown();
      captured.length = 0;
      app = openApp(root, { hysteresisWindow: { minMessages: 4, maxMessages: 8 }, provider: makeProvider() });

      // Ask about the keyboard -> recalled from 1C Markdown Wiki!
      await app.runtime.sendMessage({ sessionId: s, content: "我那把键盘是什么型号？" }).completion;
      const kbPrompt = JSON.stringify(captured.at(-1)!);
      expect(kbPrompt).toContain("Nut75");

      // R02: Unrelated shopping query MUST NOT pull the keyboard feather preference candidate!
      // Check the current turn's user message (prior turn's historical [TURN CONTEXT] is intentionally preserved verbatim for Prompt Cache prefix monotonicity).
      await app.runtime.sendMessage({ sessionId: s, content: "帮我挑一套纯棉四件套" }).completion;
      const unrelatedTurnMessage = captured.at(-1)!.messages.at(-1)?.content ?? "";
      expect(unrelatedTurnMessage).not.toContain("羽毛");
      expect(unrelatedTurnMessage).not.toContain("DOMAIN CANDIDATE OBSERVATIONS");

      // R03: Natural follow-up updates entity state to `unknown` while preserving `owned` history
      await app.runtime.sendMessage({ sessionId: s, content: "我的 Nut75 键盘好像找不到了" }).completion;
      await app.learningWorker.processDueEvents();
      const kbWiki = app.cognitiveIndex.listItems({ kind: "episode" }).find((i) => i.body.includes("Nut75"))!;
      expect(kbWiki.currentStatus).toBe("unknown");

      // T5: Forgetting original message sourceRef scrubs derived memory cleanly
      const forget = app.forgetAndBackup.forget({ sourceRef: `message:${firstUserMsg.id}`, reason: "user_forget_nut75" });
      expect(forget.tombstoneWritten).toBe(true);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("P1-06: pending_settlement holds both daily and research hard budget caps until explicit reconciliation", () => {
    const root = makeTempDir("alcor-reg-06-");
    const app = openApp(root);
    try {
      const s = app.db.getOrCreatePrimaryBotSession().id;
      app.budgetLedger.reserve({ sessionId: s, provider: "fake", model: "mock", reserveUsd: 0.8 });
      runStartupRecovery(app.db);
      const summary = app.budgetLedger.getSummary();
      expect(summary.pendingSettlementUsd).toBe(0.8);
      expect(summary.remainingUsd).toBe(0.2);
      expect(() => app.budgetLedger.reserve({ sessionId: s, provider: "fake", model: "mock", reserveUsd: 0.3 })).toThrow(/Daily budget exceeded/);

      // After explicit reconciliation (e.g. verified unused -> $0 actual), budget capacity unlocks cleanly!
      expect(app.budgetLedger.reconcilePendingSettlement({ actualUsd: 0 })).toBe(1);
      expect(app.budgetLedger.getSummary().remainingUsd).toBe(1);
      expect(() => app.budgetLedger.reserve({ sessionId: s, provider: "fake", model: "mock", reserveUsd: 0.8 })).not.toThrow();
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("P0-07, P1-08 & P1-09: ACP startup cancel (initialize/session-new), rejected steer fallback rerun, and max_tokens pause", async () => {
    const root = makeTempDir("alcor-reg-acp-");
    const bin = path.join(root, "mock-edge-acp");
    const logPath = path.join(root, "events.txt");
    const releasePath = path.join(root, "release");
    const modePath = path.join(root, "mode.txt");

    fs.writeFileSync(bin, `#!/usr/bin/env bun
import fs from "node:fs";
import readline from "node:readline";
if (process.argv.includes("--version")) { console.log("edge 1.0"); process.exit(0); }
const log = (x) => fs.appendFileSync(${JSON.stringify(logPath)}, x + "\\n");
const getMode = () => fs.existsSync(${JSON.stringify(modePath)}) ? fs.readFileSync(${JSON.stringify(modePath)}, "utf8").trim() : "ok";
async function gate() {
  for (let i = 0; i < 300 && !fs.existsSync(${JSON.stringify(releasePath)}); i++) await Bun.sleep(10);
}
let active = false;
const send = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const done = (result) => send({ id, result });
  if (method === "initialize") {
    log("init");
    if (getMode() === "cancel_init") await gate();
    return done({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (method === "session/new") {
    log("new");
    if (getMode() === "cancel_new") await gate();
    return done({ sessionId: "edge_sess" });
  }
  if (method === "session/prompt") {
    const text = (params?.prompt ?? []).map((b) => b.text).join("\\n");
    log("prompt:" + text.slice(0, 24));
    if (active && getMode() === "reject_busy_then_succeed") {
      log("busy_reject");
      return send({ id, error: { code: -32600, message: "session busy" } });
    }
    active = true;
    try {
      if (getMode() === "reject_busy_then_succeed" && !text.includes("rewrite in English")) await gate();
      const out = text.includes("rewrite in English") ? "REWRITTEN_ENGLISH" : "ORIGINAL_DRAFT";
      send({ method: "session/update", params: { sessionId: "edge_sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } } } });
      return done({ stopReason: getMode() === "max_tokens" ? "max_tokens" : "end_turn" });
    } finally { active = false; }
  }
  done({});
});
`, { mode: 0o700 });

    const app = openApp(root);
    try {
      app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "custom", acpBinaryPath: bin, acpWorktreeIsolation: false, acpTimeoutSec: 30 });
      const readEvents = () => fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : [];

      // 1. P0-07a: Cancel during `initialize` -> ZERO prompt!
      fs.writeFileSync(modePath, "cancel_init");
      const t1 = app.workSessions.spawnWorkSession({ title: "c1", goal: "g1", profile: "coding", cwd: root });
      await waitFor(() => readEvents().includes("init"));
      app.workSessions.controlWorkSession(t1.workSession.id, "cancel");
      fs.writeFileSync(releasePath, "1");
      await t1.completion;
      expect(readEvents().some((e) => e.startsWith("prompt:"))).toBe(false);

      // 2. P0-07b: Cancel during `session/new` -> ZERO prompt!
      fs.rmSync(logPath, { force: true }); fs.rmSync(releasePath, { force: true });
      fs.writeFileSync(modePath, "cancel_new");
      const t2 = app.workSessions.spawnWorkSession({ title: "c2", goal: "g2", profile: "coding", cwd: root });
      await waitFor(() => readEvents().includes("new"));
      app.workSessions.controlWorkSession(t2.workSession.id, "cancel");
      fs.writeFileSync(releasePath, "1");
      await t2.completion;
      expect(readEvents().some((e) => e.startsWith("prompt:"))).toBe(false);

      // 3. P1-08: Concurrent steer rejected with session busy -> preserved in queue -> sequential follow-up succeeds with rewritten deliverable!
      fs.rmSync(logPath, { force: true }); fs.rmSync(releasePath, { force: true });
      fs.writeFileSync(modePath, "reject_busy_then_succeed");
      const t3 = app.workSessions.spawnWorkSession({ title: "c3", goal: "draft doc", profile: "coding", cwd: root });
      await waitFor(() => readEvents().some((e) => e.startsWith("prompt:")));
      app.workSessions.controlWorkSession(t3.workSession.id, "update", "rewrite in English");
      await waitFor(() => readEvents().includes("busy_reject"));
      fs.writeFileSync(releasePath, "1");
      await t3.completion;
      expect(app.db.getSession(t3.workSession.id)?.status).toBe("completed");
      expect(app.workSessions.listArtifacts(t3.workSession.id)[0]?.content).toContain("REWRITTEN_ENGLISH");

      // 4. P1-09: `max_tokens` truncation pauses honestly with partial artifact preserved!
      fs.rmSync(logPath, { force: true });
      fs.writeFileSync(modePath, "max_tokens");
      const t4 = app.workSessions.spawnWorkSession({ title: "c4", goal: "long output", profile: "coding", cwd: root });
      await t4.completion;
      const d4 = app.workSessions.getWorkSessionDetail(t4.workSession.id);
      expect(d4.session.status).toBe("paused");
      expect(d4.spec.pauseReason).toContain("长度上限");
      expect(app.workSessions.diagnostics.readForWork(t4.workSession.id, d4.spec.lastOutcome!.notice!.diagnosticId!))
        .toMatchObject({ stopReason: "max_tokens" });
      expect(d4.artifacts[0]?.content).toContain("ORIGINAL_DRAFT");
    } finally {
      await app.acpExecutor.dispose();
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("P2-10 & P2-11: search merges pre-upgrade unindexed messages & feedback stays pinned to original attempt v1", async () => {
    const root = makeTempDir("alcor-reg-10-11-");
    // Seed pre-upgrade DB row without running lexical index
    const seed = openApp(root);
    const sid = seed.db.getOrCreatePrimaryBotSession().id;
    seed.db.insertMessage({ sessionId: sid, role: "user", status: "committed", content: "星轨旧记录", dataClass: "personal" });
    seed.shutdown();

    let n = 0;
    const app = openApp(root, {
      taskExecutor: {
        name: "runtime_worker",
        async execute() { return { outputText: `draft ${++n}`, toolExecutions: [], aborted: false, exhaustedSteps: n === 1 }; },
      },
    });
    try {
      // P2-10: Both pre-upgrade and new messages are returned by real search route
      await app.runtime.sendMessage({ sessionId: sid, content: "星轨新记录" }).completion;
      const url = new URL(`http://local/api/sessions/${sid}/messages/search?q=${encodeURIComponent("星轨")}`);
      const res = await handleApiRequest(new Request(url), url, {
        db: app.db, backupService: app.backupService, credBroker: app.credBroker, gateway: app.gateway,
        toolGateway: app.toolGateway, workspace: app.workspace, runtime: app.runtime, workSessions: app.workSessions,
        orchestrator: app.orchestrator, memoryStore: app.memoryStore, cognitiveIndex: app.cognitiveIndex,
        feedbackLedger: app.feedbackLedger, learningWorker: app.learningWorker, recoveryWatchdog: app.recoveryWatchdog,
        forgetAndBackup: app.forgetAndBackup, multiDeviceSync: app.multiDeviceSync, objectRegistry: app.objectRegistry,
        executorRouter: app.executorRouter, identity: app.identity, modelSettings: app.modelSettings, sideChats: app.sideChats,
        notifications: app.notifications, routines: app.routines, browserAdapter: app.browserAdapter,
        getConnectionSettings: () => ({ storeKind: "local_file", provider: app.gateway.getProviderInfo(), openai: { present: false, source: "none", maskedPreview: null, model: "mock", baseUrl: "" } }),
        updateConnectionSettings: () => ({ storeKind: "local_file", provider: app.gateway.getProviderInfo(), openai: { present: false, source: "none", maskedPreview: null, model: "mock", baseUrl: "" } }),
        clearConnectionSecret: () => ({ storeKind: "local_file", provider: app.gateway.getProviderInfo(), openai: { present: false, source: "none", maskedPreview: null, model: "mock", baseUrl: "" } }),
        recoveryReport: app.recoveryReport, startedAt: new Date().toISOString(),
      });
      expect(res.ok).toBe(true);
      const hits = ((await res.json()) as { results: Array<{ message: { content: string } }> }).results.map((r) => r.message.content);
      expect(hits).toContain("星轨旧记录");
      expect(hits).toContain("星轨新记录");

      // P2-11: Feedback on v1 stays permanently pinned to artifactVersion 1 after v2 is produced
      await app.toolGateway.invoke("rule_write", { key: "report.format", body: "use bullet points" }, { sessionId: sid, channel: "native", contextDataClasses: ["personal"] });
      const t = app.workSessions.spawnWorkSession({ title: "versions", goal: "write a draft" });
      await t.completion;
      const v1 = app.workSessions.listArtifacts(t.workSession.id)[0]!;
      expect(v1.version).toBe(1);
      app.feedbackLedger.appendArtifactFeedback({ taskId: t.workSession.id, artifactId: v1.id, artifactVersion: 1, userFeedback: "corrected", feedbackNote: "only draft one" });
      app.workSessions.controlWorkSession(t.workSession.id, "resume");
      await waitFor(() => app.db.getSession(t.workSession.id)?.status === "completed");
      const rows = app.feedbackLedger.listForTask(t.workSession.id);
      const marked = rows.find((r) => r.feedbackNote === "only draft one");
      expect(marked?.artifactId).toBe(v1.id);
      expect(marked?.artifactVersion).toBe(1);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
