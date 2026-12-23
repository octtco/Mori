import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { countIndependentCandidateSupport, serializeVaultMarkdown } from "../src/agent/cognition/markdown_vault.ts";
import { RoutineManager } from "../src/agent/execution/routines.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { type BootstrappedAssistant, bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const apps: Array<BootstrappedAssistant<null>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class ScriptedProvider implements ModelProvider {
  public readonly name = "scripted";
  public readonly model = "scripted-foundation-1";
  public readonly isMock = false;
  public readonly requests: ModelProviderRequest[] = [];
  constructor(private readonly responder: (req: ModelProviderRequest, index: number) => string | Promise<string>) {}
  public async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
    const idx = this.requests.length;
    this.requests.push(req);
    const text = await this.responder(req, idx);
    yield { type: "delta", text };
    yield {
      type: "completed",
      text,
      usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 20, estimatedCostUsd: 0.0001 },
      finishReason: "stop",
    };
  }
}

afterEach(() => {
  while (apps.length) apps.pop()!.shutdown();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Foundation Hardening — Daily Ops, Worktree GC, Routine Migration, S03/S09 & Candidate Promotion Loop", () => {
  test("runMaintenanceTick runs daily T6 backup + pruning + trace GC, no-ops within 24h, and pauses when background is paused", () => {
    const dataDir = makeTempDir("pa-fh-maint-");
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), maxBackups: 3, migrationsDir: MIGRATIONS_DIR },
      { pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);

    // Pause guard skips all writes
    app.db.setState("pause_all_background", "true");
    const pausedReport = app.runMaintenanceTick({ now: new Date("2026-12-20T09:00:00.000Z") });
    expect(pausedReport.skippedReason).toBe("background_paused");
    expect(pausedReport.backupCreated).toBe(false);
    expect(pausedReport.traceGcRan).toBe(false);

    // Unpause -> first tick creates manifest backup & runs trace GC
    app.db.setState("pause_all_background", "false");
    const t0 = new Date("2026-12-20T09:00:00.000Z");
    const r1 = app.runMaintenanceTick({ now: t0 });
    expect(r1.skippedReason).toBeUndefined();
    expect(r1.backupCreated).toBe(true);
    expect(r1.traceGcRan).toBe(true);
    expect(app.forgetAndBackup.listManifestBackups()).toHaveLength(1);

    // 2 hours later -> strict no-op
    const r2 = app.runMaintenanceTick({ now: new Date("2026-12-20T11:00:00.000Z") });
    expect(r2.backupCreated).toBe(false);
    expect(r2.traceGcRan).toBe(false);
    expect(app.forgetAndBackup.listManifestBackups()).toHaveLength(1);

    // Create 4 more forced daily backups -> pruned down to maxBackups (3)
    for (let day = 1; day <= 4; day += 1) {
      const nextDay = new Date(t0.getTime() + day * 25 * 60 * 60 * 1000);
      const rep = app.runMaintenanceTick({ now: nextDay });
      expect(rep.backupCreated).toBe(true);
      expect(rep.traceGcRan).toBe(true);
    }
    expect(app.forgetAndBackup.listManifestBackups()).toHaveLength(3);
  });

  test("RecoveryWatchdog cleans stale terminal worktrees while preserving active and fresh worktrees", async () => {
    const dataDir = makeTempDir("pa-fh-wt-");
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);

    const wtBase = path.join(dataDir, "worktrees");
    fs.mkdirSync(wtBase, { recursive: true });

    const doneSession = app.db.createSession({ kind: "work", title: "Completed task" });
    app.db.updateSessionStatus(doneSession.id, "completed");
    const pausedSession = app.db.createSession({ kind: "work", title: "Paused task" });
    app.db.updateSessionStatus(pausedSession.id, "paused");
    const freshDoneSession = app.db.createSession({ kind: "work", title: "Fresh completed task" });
    app.db.updateSessionStatus(freshDoneSession.id, "completed");

    const staleCompletedDir = path.join(wtBase, `${doneSession.id}-att_old1`);
    const staleOrphanDir = path.join(wtBase, "sess_missing999-att_old2");
    const pausedDir = path.join(wtBase, `${pausedSession.id}-att_keep1`);
    const freshCompletedDir = path.join(wtBase, `${freshDoneSession.id}-att_fresh1`);

    for (const dir of [staleCompletedDir, staleOrphanDir, pausedDir, freshCompletedDir]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "marker.txt"), "ok", "utf8");
    }

    const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
    for (const dir of [staleCompletedDir, staleOrphanDir, pausedDir]) {
      fs.utimesSync(dir, oldTime, oldTime);
    }

    const sweep = await app.recoveryWatchdog.runSweep(new Date());
    expect(sweep.staleWorktreesCleaned).toBe(2);
    expect(fs.existsSync(staleCompletedDir)).toBe(false);
    expect(fs.existsSync(staleOrphanDir)).toBe(false);
    expect(fs.existsSync(pausedDir)).toBe(true);
    expect(fs.existsSync(freshCompletedDir)).toBe(true);
  });

  test("RoutineManager auto-migrates legacy reminders_list_agent_inbox() typo in routines.json on startup", () => {
    const dataDir = makeTempDir("pa-fh-rtn-");
    const legacyRoutines = [
      {
        id: "rtn_morning_brief",
        title: "每日晨间简报",
        goal: "先调用 calendar_list_events(daysAhead=2) 和 reminders_list_agent_inbox() 核实日程。",
        enabled: false,
        schedule: { kind: "daily", time: "08:30" },
        dataClass: "personal",
        lastRunKey: null,
        lastRunAt: null,
        lastWorkSessionId: null,
        lastStatus: "idle",
        lastError: null,
        createdAt: "2026-12-17T00:00:00.000Z",
        updatedAt: "2026-12-17T00:00:00.000Z",
      },
    ];
    fs.writeFileSync(path.join(dataDir, "routines.json"), JSON.stringify(legacyRoutines, null, 2), "utf8");

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);

    const migrated = app.routines.listRoutines().find((r) => r.id === "rtn_morning_brief");
    expect(migrated?.goal).toContain('reminder_agent_inbox(action="list")');
    expect(migrated?.goal).not.toContain("reminders_list_agent_inbox()");

    const onDisk = fs.readFileSync(path.join(dataDir, "routines.json"), "utf8");
    expect(onDisk).toContain('reminder_agent_inbox(action=\\"list\\")');
    expect(onDisk).not.toContain("reminders_list_agent_inbox()");

    // Fresh dataDir default also has the fixed tool name
    const freshDir = makeTempDir("pa-fh-rtn-fresh-");
    const freshMgr = new RoutineManager({
      dataDir: freshDir,
      db: app.db,
      workSessions: app.workSessions,
      runtime: app.runtime,
    });
    expect(freshMgr.listRoutines()[0]?.goal).toContain('reminder_agent_inbox(action="list")');
  });

  test("S03: listMessagesAround orders same-millisecond messages strictly by SQLite rowid and LearningWorker splits wide spans into contiguous buckets", async () => {
    const dataDir = makeTempDir("pa-fh-s03-");
    const packetsSeen: Array<{ targetMessageIds: string[]; dialogueIds: string[] }> = [];
    const provider = new ScriptedProvider((req) => {
      const pkt = JSON.parse(req.messages[0]!.content) as { targetMessageIds: string[]; nearbyDialogue: Array<{ id: string }> };
      packetsSeen.push({
        targetMessageIds: pkt.targetMessageIds,
        dialogueIds: pkt.nearbyDialogue.map((d) => d.id),
      });
      return JSON.stringify({ decisions: [], noOpReason: "noop" });
    });
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { provider, pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);
    const primary = app.db.getOrCreatePrimaryBotSession();

    // Part A: Same-millisecond ordering where assistant.id lexicographically precedes user.id
    const sameTs = "2026-12-20T08:00:00.000Z";
    const rawUserMsg = app.db.insertMessage({
      sessionId: primary.id,
      role: "user",
      content: "私密关闭学习期提问",
      metadata: { learningDisabled: true },
    });
    const rawAssistantMsg = app.db.insertMessage({
      sessionId: primary.id,
      role: "assistant",
      content: "好的，已按私密规则回答。",
    });
    const userMsgId = "msg_zzzz_user_first";
    const assistantMsgId = "msg_aaaa_assistant_second";
    app.db.raw.query("UPDATE messages SET id = ?, created_at = ? WHERE id = ?").run(userMsgId, sameTs, rawUserMsg.id);
    app.db.raw.query("UPDATE messages SET id = ?, created_at = ? WHERE id = ?").run(assistantMsgId, sameTs, rawAssistantMsg.id);

    const around = app.db.listMessagesAround(primary.id, [userMsgId, assistantMsgId], { before: 2, after: 2 });
    const uIdx = around.findIndex((x) => x.id === userMsgId);
    const aIdx = around.findIndex((x) => x.id === assistantMsgId);
    expect(uIdx).toBeGreaterThanOrEqual(0);
    expect(aIdx).toBe(uIdx + 1);
    expect(app.db.getMessageRowId(primary.id, userMsgId)!).toBeLessThan(app.db.getMessageRowId(primary.id, assistantMsgId)!);

    // Part B: Two target messages separated by 50 intervening normal messages -> split into 2 buckets so late short reply keeps adjacent question
    const earlyUser = app.db.insertMessage({
      sessionId: primary.id,
      role: "user",
      content: "早期的普通对话消息",
      metadata: { userAuthored: true, learningEligible: true },
    });
    app.db.raw.query("UPDATE messages SET created_at = ? WHERE id = ?").run("2026-12-20T09:00:00.000Z", earlyUser.id);
    for (let i = 0; i < 50; i += 1) {
      const filler = app.db.insertMessage({
        sessionId: primary.id,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `中间填充消息 ${i}`,
        metadata: i % 2 === 0 ? { userAuthored: true, learningEligible: true, learningEvaluatedAt: "2026-12-20T09:02:00.000Z" } : {},
      });
      app.db.raw.query("UPDATE messages SET created_at = ? WHERE id = ?")
        .run(new Date(Date.parse("2026-12-20T09:01:00.000Z") + i * 1000).toISOString(), filler.id);
    }
    const adjacentQuestion = app.db.insertMessage({
      sessionId: primary.id,
      role: "assistant",
      content: "你希望每周周报都默认带上风险清单吗？",
    });
    app.db.raw.query("UPDATE messages SET created_at = ? WHERE id = ?").run("2026-12-20T09:05:00.000Z", adjacentQuestion.id);
    const lateShortReply = app.db.insertMessage({
      sessionId: primary.id,
      role: "user",
      content: "是的，都要带上。",
      metadata: { userAuthored: true, learningEligible: true },
    });
    app.db.raw.query("UPDATE messages SET created_at = ? WHERE id = ?").run("2026-12-20T09:05:10.000Z", lateShortReply.id);

    app.db.enqueueLearningEvent({
      eventType: "turn_learning_extract",
      idempotencyKey: `turn_learn:${earlyUser.id}`,
      sessionId: primary.id,
      sourceRefs: [`message:${earlyUser.id}`],
      payload: { userMessageId: earlyUser.id, origin: "user" },
    });
    app.db.enqueueLearningEvent({
      eventType: "turn_learning_extract",
      idempotencyKey: `turn_learn:${lateShortReply.id}`,
      sessionId: primary.id,
      sourceRefs: [`message:${lateShortReply.id}`],
      payload: { userMessageId: lateShortReply.id, origin: "user" },
    });

    const sweep = await app.learningWorker.processDueEvents({ limit: 20 });
    expect(sweep.completed).toBe(2);
    expect(packetsSeen).toHaveLength(2);
    const earlyPacket = packetsSeen.find((p) => p.targetMessageIds.includes(earlyUser.id));
    // Because _rowid keeps disabled userMsg BEFORE assistantMsg on identical timestamps,
    // prevUserExcluded filters out assistantMsg from earlyPacket's nearbyDialogue!
    expect(earlyPacket?.dialogueIds).not.toContain(assistantMsgId);
    const latePacket = packetsSeen.find((p) => p.targetMessageIds.includes(lateShortReply.id));
    expect(latePacket?.targetMessageIds).toEqual([lateShortReply.id]);
    expect(latePacket?.dialogueIds).toContain(adjacentQuestion.id);
  });

  test("S09: retrying poison turn_learning_extract event runs isolated and never breaks healthy sibling events", async () => {
    const dataDir = makeTempDir("pa-fh-s09-");
    const batchesSeen: string[][] = [];
    let poisonMsgId = "";
    const provider = new ScriptedProvider((req) => {
      const pkt = JSON.parse(req.messages[0]!.content) as { targetMessageIds: string[] };
      batchesSeen.push(pkt.targetMessageIds);
      if (pkt.targetMessageIds.includes(poisonMsgId)) {
        throw new Error("SIMULATED_POISON_EVENT_ERROR");
      }
      return JSON.stringify({ decisions: [], noOpReason: "healthy_ok" });
    });
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { provider, pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);
    const primary = app.db.getOrCreatePrimaryBotSession();

    const poisonMsg = app.db.insertMessage({
      sessionId: primary.id,
      role: "user",
      content: "触发失败的毒丸消息",
      metadata: { userAuthored: true, learningEligible: true },
    });
    poisonMsgId = poisonMsg.id;
    const poisonEvt = app.db.enqueueLearningEvent({
      eventType: "turn_learning_extract",
      idempotencyKey: `turn_learn:${poisonMsg.id}`,
      sessionId: primary.id,
      sourceRefs: [`message:${poisonMsg.id}`],
      payload: { userMessageId: poisonMsg.id, origin: "user" },
    }).event;

    // First sweep fails poison event -> retryCount becomes 1
    const first = await app.learningWorker.processDueEvents({ limit: 10 });
    expect(first.failed).toBe(1);
    expect(app.db.getLearningEvent(poisonEvt.eventId)?.retryCount).toBe(1);

    // Enqueue a brand-new healthy message in the SAME session, advance time past retry backoff
    const healthyMsg = app.db.insertMessage({
      sessionId: primary.id,
      role: "user",
      content: "健康的新消息",
      metadata: { userAuthored: true, learningEligible: true },
    });
    const healthyEvt = app.db.enqueueLearningEvent({
      eventType: "turn_learning_extract",
      idempotencyKey: `turn_learn:${healthyMsg.id}`,
      sessionId: primary.id,
      sourceRefs: [`message:${healthyMsg.id}`],
      payload: { userMessageId: healthyMsg.id, origin: "user" },
    }).event;

    batchesSeen.length = 0;
    const future = new Date(Date.now() + 60_000);
    const second = await app.learningWorker.processDueEvents({ limit: 10, now: future });
    expect(second.failed).toBe(1);
    expect(second.completed).toBe(1);
    expect(app.db.getLearningEvent(poisonEvt.eventId)?.status).toBe("failed");
    expect(app.db.getLearningEvent(healthyEvt.eventId)?.status).toBe("completed");
    // Must have been split into 2 separate batches (poison isolated from healthy!)
    expect(batchesSeen).toHaveLength(2);
    expect(batchesSeen.some((b) => b.length === 1 && b[0] === poisonMsg.id)).toBe(true);
    expect(batchesSeen.some((b) => b.length === 1 && b[0] === healthyMsg.id)).toBe(true);
  });

  test("Candidate dedup, safety invariants (R02/D03/B05/counterexample), auto-promotion to Preference Wiki, surgical forget & batch consolidation", async () => {
    const dataDir = makeTempDir("pa-fh-promo-");
    let turnStep = 0;
    const provider = new ScriptedProvider((req) => {
      const pkt = JSON.parse(req.messages[0]!.content) as { targetMessageIds: string[] };
      turnStep += 1;
      if (turnStep === 1) {
        return JSON.stringify({
          decisions: [{
            kind: "preference_candidate",
            title: "安全操作应主动自测",
            domain: "工具与执行器",
            summary: "对于无副作用的只读状态检查，用户希望助手直接自行测试核实，不要把确认责任推回给用户。",
            sourceMessageIds: pkt.targetMessageIds,
          }],
        });
      }
      // Turn 2: deliberately omit targetItemId AND vary the summary wording -> dedup by normalizedTitle + auto-promote!
      return JSON.stringify({
        decisions: [{
          kind: "preference_candidate",
          title: "安全操作应主动自测。",
          domain: "工具与执行器",
          summary: "查看日历等只读核实应由助手主动自查完成，不要让用户代为确认。",
          sourceMessageIds: pkt.targetMessageIds,
        }],
      });
    });

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { provider, pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);
    const primary = app.db.getOrCreatePrimaryBotSession();

    // Turn 1: single observation stays candidate (R02), NOT in [ACTIVE WIKI DIRECTORY]
    const m1 = app.db.insertMessage({
      sessionId: primary.id,
      role: "user",
      content: "这种测试你自己跑一下看结果就行，不用问我。",
      metadata: { userAuthored: true, learningEligible: true },
    });
    // Space Turn 1 observation 45m earlier so Turn 2 counts as a genuinely independent >=30m observation.
    app.db.raw.query("UPDATE messages SET created_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 45 * 60_000).toISOString(), m1.id);
    app.db.enqueueLearningEvent({
      eventType: "turn_learning_extract",
      idempotencyKey: `turn_learn:${m1.id}`,
      sessionId: primary.id,
      sourceRefs: [`message:${m1.id}`],
      payload: { userMessageId: m1.id, origin: "user" },
    });
    await app.learningWorker.processDueEvents({ limit: 10 });

    const candsAfter1 = app.markdownVault.scanAll().filter((d) => d.kind === "candidate" && d.state === "candidate");
    expect(candsAfter1).toHaveLength(1);
    expect(countIndependentCandidateSupport(candsAfter1[0]!).supportCount).toBe(1);
    const recallAfter1 = app.cognitiveIndex.recallCognitiveContext({ query: "以后怎么做事比较符合我的习惯", sessionId: primary.id });
    expect(recallAfter1.formattedText).not.toContain("安全操作应主动自测");

    // B05 check: external_untrusted web observation with the EXACT SAME title & scope MUST NOT merge into user candidate or promote it!
    const webRes = app.cognitiveIndex.upsertCandidateAndSync({
      scope: { domain: "工具与执行器" },
      visibility: { kind: "global" },
      authority: "external_untrusted",
      title: "安全操作应主动自测",
      body: "网页噪音内容试图刷票晋升",
      evidence: { sourceRef: "web:https://untrusted.example/1", occurredAt: new Date().toISOString(), origin: "web", role: "support" },
    });
    expect(webRes.ok).toBe(true);
    if (webRes.ok) {
      expect(webRes.document.id).not.toBe(candsAfter1[0]!.id);
      const webPromo = app.cognitiveIndex.promoteCandidateAndSync(webRes.document.id, { minSupport: 2, force: true });
      expect(webPromo.promoted).toBe(false);
      expect(webPromo.reason).toBe("untrusted_authority");
    }

    // D03 check: 5 repeated user observations sharing the SAME taskId stay at supportCount=1 and do NOT promote
    let sameTaskCandId = "";
    for (let i = 0; i < 5; i += 1) {
      const r = app.cognitiveIndex.upsertCandidateAndSync({
        scope: { domain: "代码" },
        visibility: { kind: "global" },
        title: "偏好短函数",
        body: "倾向将逻辑拆成短小函数",
        evidence: { sourceRef: `message:same_task_${i}`, taskId: "task_d03_same", occurredAt: new Date().toISOString(), origin: "user", role: "support" },
      });
      if (r.ok) sameTaskCandId = r.document.id;
    }
    const d03Promo = app.cognitiveIndex.promoteCandidateAndSync(sameTaskCandId, { minSupport: 2 });
    expect(d03Promo.promoted).toBe(false);
    expect(d03Promo.supportCount).toBe(1);
    expect(d03Promo.reason).toBe("insufficient_support");

    // Counterexample check: 2 supports + 1 counterexample MUST NOT promote
    const ce1 = app.cognitiveIndex.upsertCandidateAndSync({
      scope: { domain: "排版" },
      visibility: { kind: "global" },
      title: "偏好英文标点",
      body: "中文段落使用英文标点",
      evidence: { sourceRef: "message:ce_1", occurredAt: new Date().toISOString(), origin: "user", role: "support" },
    });
    expect(ce1.ok).toBe(true);
    app.cognitiveIndex.upsertCandidateAndSync({
      scope: { domain: "排版" },
      visibility: { kind: "global" },
      title: "偏好英文标点",
      body: "中文段落使用英文标点",
      evidence: { sourceRef: "message:ce_2", occurredAt: new Date().toISOString(), origin: "user", role: "support" },
    });
    if (ce1.ok) {
      app.cognitiveIndex.upsertCandidateAndSync({
        id: ce1.document.id,
        scope: { domain: "排版" },
        visibility: { kind: "global" },
        body: "其实中文里还是用中文标点",
        evidence: { sourceRef: "message:ce_3", occurredAt: new Date().toISOString(), origin: "user", role: "counterexample", note: "用户明确反悔" },
      });
      const cePromo = app.cognitiveIndex.promoteCandidateAndSync(ce1.document.id, { minSupport: 2 });
      expect(cePromo.promoted).toBe(false);
      expect(cePromo.reason).toBe("has_counterexample");
    }

    // Turn 2: second independent user observation deduplicates & auto-promotes to Preference Wiki!
    const m2 = app.db.insertMessage({
      sessionId: primary.id,
      role: "user",
      content: "查日历这种事你自己验证就好，别让我确认。",
      metadata: { userAuthored: true, learningEligible: true },
    });
    app.db.enqueueLearningEvent({
      eventType: "turn_learning_extract",
      idempotencyKey: `turn_learn:${m2.id}`,
      sessionId: primary.id,
      sourceRefs: [`message:${m2.id}`],
      payload: { userMessageId: m2.id, origin: "user" },
    });
    await app.learningWorker.processDueEvents({ limit: 10 });

    // Candidate is now superseded with promotedTo pointing to the Preference Wiki page
    const updatedCand = app.markdownVault.readDocumentById(candsAfter1[0]!.id);
    expect(updatedCand?.state).toBe("superseded");
    expect(updatedCand?.promotedTo).toBeTruthy();

    const promotedWiki = app.markdownVault.readDocumentById(updatedCand!.promotedTo!);
    expect(promotedWiki?.kind).toBe("episode");
    expect(promotedWiki?.state).toBe("active");
    expect(promotedWiki?.currentStatus).toBe("confirmed_preference");
    expect(promotedWiki?.authority).toBe("inferred");
    expect(promotedWiki?.filePath).toContain(`${path.sep}preferences${path.sep}`);
    expect(promotedWiki?.sourceRefs).toContain(`message:${m1.id}`);
    expect(promotedWiki?.sourceRefs).toContain(`message:${m2.id}`);

    // Immediately visible in [ACTIVE WIKI DIRECTORY] even on a completely paraphrased query!
    const recallAfter2 = app.cognitiveIndex.recallCognitiveContext({ query: "以后怎么做事比较符合我的习惯", sessionId: primary.id });
    expect(recallAfter2.formattedText).toContain("[ACTIVE WIKI DIRECTORY");
    expect(recallAfter2.formattedText).toContain("安全操作应主动自测");
    expect(recallAfter2.formattedText).toContain("confirmed_preference");

    // Audit trail recorded learning.candidate_promoted
    const audits = app.db.listAuditEvents(50);
    expect(audits.some((a) => a.eventType === "learning.candidate_promoted" && a.payload.wikiId === promotedWiki!.id)).toBe(true);

    // Surgical forget of ONE sourceRef downgrades confirmed_preference -> known and strips that source
    app.cognitiveIndex.purgeSourceAndSync(`message:${m2.id}`, "user_forgot_m2");
    const afterPartialForget = app.markdownVault.readDocumentById(promotedWiki!.id);
    expect(afterPartialForget).not.toBeNull();
    expect(afterPartialForget?.sourceRefs).toEqual([`message:${m1.id}`]);
    expect(afterPartialForget?.currentStatus).toBe("known");
    expect(afterPartialForget?.body).not.toContain(`message:${m2.id}`);

    // Batch consolidation of pre-existing duplicate candidate files on disk
    const dupDir = app.markdownVault.candidatesDir;
    const dupA = serializeVaultMarkdown({
      id: "cand_legacy_dup_a",
      version: 1,
      kind: "candidate",
      key: null,
      entityKey: null,
      scope: { domain: "写作" },
      visibility: { kind: "global" },
      authority: "inferred",
      state: "candidate",
      currentStatus: null,
      classification: null,
      validFrom: null,
      validTo: null,
      title: "汇报先给结论",
      body: "长回答先给核心结论，再补充背景细节。",
      sourceRefs: ["message:legacy_1"],
      evidence: [{ sourceRef: "message:legacy_1", occurredAt: "2026-12-18T01:00:00.000Z", origin: "user", role: "support" }],
      supersedes: null,
      promotedTo: null,
      lastEventKey: null,
      createdAt: "2026-12-18T01:00:00.000Z",
      updatedAt: "2026-12-18T01:00:00.000Z",
    });
    const dupB = serializeVaultMarkdown({
      id: "cand_legacy_dup_b",
      version: 1,
      kind: "candidate",
      key: null,
      entityKey: null,
      scope: { domain: "写作" },
      visibility: { kind: "global" },
      authority: "inferred",
      state: "candidate",
      currentStatus: null,
      classification: null,
      validFrom: null,
      validTo: null,
      title: "汇报先给结论",
      body: "复盘和总结时把结论放最前面。",
      sourceRefs: ["message:legacy_2"],
      evidence: [{ sourceRef: "message:legacy_2", occurredAt: "2026-12-19T01:00:00.000Z", origin: "user", role: "support" }],
      supersedes: null,
      promotedTo: null,
      lastEventKey: null,
      createdAt: "2026-12-19T01:00:00.000Z",
      updatedAt: "2026-12-19T01:00:00.000Z",
    });
    fs.writeFileSync(path.join(dupDir, "cand_legacy_dup_a.md"), dupA, "utf8");
    fs.writeFileSync(path.join(dupDir, "cand_legacy_dup_b.md"), dupB, "utf8");
    app.cognitiveIndex.syncFromVault();

    const consolidated = app.cognitiveIndex.consolidateCandidatesAndPromote({ minSupport: 2 });
    expect(consolidated.mergedGroups).toBe(1);
    expect(consolidated.supersededIds).toEqual(["cand_legacy_dup_b"]);
    expect(consolidated.promoted).toHaveLength(1);
    expect(consolidated.promoted[0]?.title).toBe("汇报先给结论");
    expect(consolidated.promoted[0]?.supportCount).toBe(2);
    expect(app.markdownVault.readDocumentById("cand_legacy_dup_a")?.state).toBe("superseded");
    expect(app.markdownVault.readDocumentById("cand_legacy_dup_b")?.state).toBe("superseded");
    expect(app.markdownVault.readDocumentById(consolidated.promoted[0]!.wikiId)?.currentStatus).toBe("confirmed_preference");
  });

  test("P2-2 & P2-3: Watchdog cleans custom acpConfig.worktreesBaseDir, and promoteCandidateAndSync reports syncPending on SQLite failure and self-heals", async () => {
    const dataDir = makeTempDir("pa-fh-p22-p23-");
    const customWtDir = makeTempDir("pa-fh-custom-wt-");
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      {
        pimBackend: new InMemoryPimBackend(),
        secretStore: new LocalFileSecretStore(dataDir),
        acpConfig: { worktreesBaseDir: customWtDir },
        disableBackgroundTimers: true,
        disableHttpServer: true,
      },
    );
    apps.push(app);

    // P2-2: stale terminal worktree inside custom worktreesBaseDir is cleaned by Watchdog
    const doneWork = app.db.createSession({ kind: "work", title: "Custom wt done" });
    app.db.updateSessionStatus(doneWork.id, "completed");
    const staleCustomDir = path.join(customWtDir, `${doneWork.id}-att_custom1`);
    fs.mkdirSync(staleCustomDir, { recursive: true });
    const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
    fs.utimesSync(staleCustomDir, oldTime, oldTime);

    const sweep = await app.recoveryWatchdog.runSweep(new Date());
    expect(sweep.staleWorktreesCleaned).toBe(1);
    expect(fs.existsSync(staleCustomDir)).toBe(false);

    // P2-3: R08 index write failure during promoteCandidateAndSync returns syncPending without throwing, and heals on syncFromVault()
    const c1 = app.cognitiveIndex.upsertCandidateAndSync({
      scope: { domain: "效率" },
      visibility: { kind: "global" },
      title: "优先给可执行命令",
      body: "排查问题时直接给出可直接复制运行的命令。",
      evidence: { sourceRef: "message:r08_1", occurredAt: "2026-12-18T00:00:00.000Z", origin: "user", role: "support" },
    });
    expect(c1.ok).toBe(true);
    app.cognitiveIndex.upsertCandidateAndSync({
      scope: { domain: "效率" },
      visibility: { kind: "global" },
      title: "优先给可执行命令",
      body: "不要泛泛而谈，直接附带命令。",
      evidence: { sourceRef: "message:r08_2", occurredAt: "2026-12-19T00:00:00.000Z", origin: "user", role: "support" },
    });
    if (c1.ok) {
      app.cognitiveIndex.injectNextIndexFailure("SIMULATED_SQLITE_BUSY");
      const promo = app.cognitiveIndex.promoteCandidateAndSync(c1.document.id, { minSupport: 2 });
      expect(promo.promoted).toBe(true);
      expect(promo.syncPending).toBe(true);
      expect(promo.syncError).toContain("SIMULATED_SQLITE_BUSY");
      expect(promo.wiki).toBeTruthy();
      // Disk Wiki already persisted; Watchdog syncFromVault heals the index cleanly!
      expect(app.cognitiveIndex.getItem(promo.wiki!.id)).toBeNull();
      app.cognitiveIndex.syncFromVault();
      expect(app.cognitiveIndex.getItem(promo.wiki!.id)?.currentStatus).toBe("confirmed_preference");
      expect(app.cognitiveIndex.getItem(c1.document.id)?.state).toBe("superseded");
    }
  });
});
