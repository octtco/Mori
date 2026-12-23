import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { countIndependentCandidateSupport, MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import {
  buildConversationItems,
  buildRecentActiveSideChatHint,
  buildStaticInstructions,
  collectDynamicTurnContext,
  type ContextMessage,
} from "../src/agent/core/context_builder.ts";
import { isLowSignalAckForLearning } from "../src/agent/core/turn_loop.ts";
import { shouldRecordWsCloseError } from "../src/agent/server/server.ts";
import {
  createPimTools,
  InMemoryPimBackend,
  MacOSPimBackend,
  type CalendarEvent,
  type PimCommandRunner,
} from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import type {
  ModelConversationItem,
  ModelProvider,
  ModelProviderRequest,
  ModelStreamChunk,
} from "../src/types.ts";

process.env.ASSISTANT_DISABLE_KEYCHAIN = "1";
const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const SRC_DIR = path.resolve(import.meta.dir, "../src");

const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeCaptureProvider(requests: ModelProviderRequest[]): ModelProvider {
  return {
    name: "p1-capture",
    model: "mock-p1",
    isMock: true,
    async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
      requests.push(structuredClone({ ...req, signal: undefined, onRetry: undefined }));
      yield {
        type: "completed",
        text: "收到。",
        usage: { inputTokens: 60, cachedTokens: 30, outputTokens: 8, estimatedCostUsd: 0 },
        finishReason: "stop",
      };
    },
  };
}

function createApp(options: { provider?: ModelProvider; withHttpServer?: boolean; researchDailyBudgetUsd?: number } = {}): BootstrappedAssistant<any> {
  const dataDir = makeTempDir("alcor-p1-fixes-");
  const config = {
    ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}),
    migrationsDir: MIGRATIONS_DIR,
    ...(options.researchDailyBudgetUsd !== undefined ? { researchDailyBudgetUsd: options.researchDailyBudgetUsd } : {}),
  };
  const baseOverrides = {
    provider: options.provider,
    pimBackend: new InMemoryPimBackend(),
    secretStore: new LocalFileSecretStore(dataDir),
    disableBackgroundTimers: true,
  };
  const app = options.withHttpServer
    ? bootstrapAssistant(config, { ...baseOverrides, disableHttpServer: false })
    : bootstrapAssistant(config, { ...baseOverrides, disableHttpServer: true });
  cleanups.push(() => app.shutdownGracefully(1000));
  return app;
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Daily Reflection P1 Fix #1 — macOS Calendar local timezone + isAllDay + auto-recompile", () => {
  test("macos_pim_helper.swift formats output with TimeZone.current, exposes isAllDay, and parses both UTC Z and local offsets", () => {
    const swiftSrc = fs.readFileSync(path.join(SRC_DIR, "agent", "tools", "macos_pim_helper.swift"), "utf8");
    expect(swiftSrc).toContain("let isAllDay: Bool");
    expect(swiftSrc).toContain("isAllDay: ev.isAllDay");
    expect(swiftSrc).toContain("f.timeZone = TimeZone.current");
    expect(swiftSrc).toContain("localIsoOutputFormatter.string(from: date)");
    expect(swiftSrc).toContain("isoParserFractional.date(from: trimmed) ?? isoParserPlain.date(from: trimmed)");
  });

  test("MacOSPimBackend recompiles helper automatically when .swift source hash changes, propagates isAllDay on EventKit & JXA, and preserves it in calendar_list_events", async () => {
    const tmpDir = makeTempDir("alcor-pim-hash-");
    const appPath = path.join(tmpDir, "AlcorPimHelper.app");
    const srcPath = path.join(tmpDir, "macos_pim_helper.swift");
    fs.writeFileSync(srcPath, "// version 1\n", "utf8");

    let compileCount = 0;
    let capturedJxaScript = "";
    const runner: PimCommandRunner = async (cmd) => {
      if (cmd[0] === "/usr/bin/swiftc") {
        compileCount += 1;
        const outIdx = cmd.indexOf("-o");
        if (outIdx >= 0 && cmd[outIdx + 1]) {
          fs.writeFileSync(cmd[outIdx + 1]!, "#!/bin/sh\nexit 0\n", "utf8");
        }
        return { exitCode: 0, signalCode: null, stdout: "", stderr: "", timedOut: false };
      }
      if (cmd[0] === "/usr/bin/security" || cmd[0] === "/usr/bin/codesign") {
        return { exitCode: 0, signalCode: null, stdout: "", stderr: "", timedOut: false };
      }
      if (cmd[0] === "/usr/bin/open") {
        const outIdx = cmd.indexOf("--out");
        const outPath = cmd[outIdx + 1]!;
        fs.writeFileSync(outPath, JSON.stringify({
          ok: true,
          data: [
            {
              id: "evt_allday_1",
              calendarName: "节假日",
              title: "冬至",
              startIso: "2026-12-23T00:00:00+08:00",
              endIso: "2026-12-23T23:59:59+08:00",
              isAllDay: true,
              notes: "",
            },
          ],
        }), "utf8");
        return { exitCode: 0, signalCode: null, stdout: "", stderr: "", timedOut: false };
      }
      if (cmd[0] === "osascript") {
        const scriptIdx = cmd.indexOf("-e");
        capturedJxaScript = scriptIdx >= 0 ? (cmd[scriptIdx + 1] ?? "") : "";
        return {
          exitCode: 0,
          signalCode: null,
          stdout: JSON.stringify([
            {
              id: "evt_jxa_allday",
              calendarName: "个人",
              title: "全天出差",
              startIso: "2026-12-23T00:00:00+08:00",
              endIso: "2026-12-23T23:59:59+08:00",
              isAllDay: true,
              notes: "",
            },
          ]),
          stderr: "",
          timedOut: false,
        };
      }
      return { exitCode: 1, signalCode: null, stdout: "", stderr: "unexpected", timedOut: false };
    };

    // First build compiles once
    const backend1 = new MacOSPimBackend({ helperAppPath: appPath, helperSourcePath: srcPath, commandRunner: runner });
    const events1 = await backend1.listUpcomingEvents(3);
    expect(compileCount).toBe(1);
    expect(events1).toHaveLength(1);
    expect(events1[0]!.isAllDay).toBe(true);
    expect(events1[0]!.startIso).toBe("2026-12-23T00:00:00+08:00");

    // Unchanged source reuses cached binary without recompiling
    const backend2 = new MacOSPimBackend({ helperAppPath: appPath, helperSourcePath: srcPath, commandRunner: runner });
    await backend2.listUpcomingEvents(3);
    expect(compileCount).toBe(1);

    // Updating .swift source triggers automatic recompilation via SHA-256 mismatch
    fs.writeFileSync(srcPath, "// version 2 with isAllDay + local TZ\n", "utf8");
    const backend3 = new MacOSPimBackend({ helperAppPath: appPath, helperSourcePath: srcPath, commandRunner: runner });
    await backend3.listUpcomingEvents(3);
    expect(compileCount).toBe(2);

    // JXA fallback includes alldayEvent + local timezone offset formatter (never raw UTC .toISOString())
    const jxaBackend = new MacOSPimBackend({ disableEventKit: true, commandRunner: runner });
    const jxaEvents = await jxaBackend.listUpcomingEvents(3);
    expect(jxaEvents[0]!.isAllDay).toBe(true);
    expect(capturedJxaScript).toContain("alldayEvent");
    expect(capturedJxaScript).toContain("getTimezoneOffset");
    expect(capturedJxaScript).not.toContain("toISOString()");

    // calendar_list_events tool preserves isAllDay & ongoing local all-day event on InMemoryPimBackend
    const mem = new InMemoryPimBackend();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 0);
    const allDayEvent: CalendarEvent = await mem.createCalendarEvent({
      calendarName: "个人",
      title: "年假",
      startIso: todayStart.toISOString(),
      endIso: todayEnd.toISOString(),
      isAllDay: true,
    });
    expect(allDayEvent.isAllDay).toBe(true);
    const listTool = createPimTools(mem).find((t) => t.descriptor.name === "calendar_list_events")!;
    const toolRes = await listTool.execute(
      { daysAhead: 2 },
      { sessionId: "sess_1", idempotencyKey: "k_cal_allday", contextDataClass: "personal" },
    );
    const out = toolRes.output as { events: CalendarEvent[] };
    expect(out.events).toHaveLength(1);
    expect(out.events[0]!.title).toBe("年假");
    expect(out.events[0]!.isAllDay).toBe(true);
  });

  if (process.platform === "darwin" && fs.existsSync("/usr/bin/swiftc")) {
    test("updated real macos_pim_helper.swift compiles cleanly on macOS", async () => {
      const tmpDir = makeTempDir("alcor-pim-swift-p1-");
      const appPath = path.join(tmpDir, "AlcorPimHelperP1.app");
      const backend = new MacOSPimBackend({ helperAppPath: appPath, signIdentity: "-" });
      const built = await backend.ensureEventKitHelper();
      expect(built).toBe(appPath);
      expect(fs.existsSync(path.join(appPath, "Contents", "MacOS", "AlcorPimHelper"))).toBe(true);
    }, 30_000);
  }
});

describe("Daily Reflection P1 Fix #2 — Server WebSocket keepalive + inactivity downgrade", () => {
  test("server.ts enables sendPings: true and suppresses error traces for 1006 inactivity disconnects while keeping genuine abnormal closes", async () => {
    const serverSrc = fs.readFileSync(path.join(SRC_DIR, "agent", "server", "server.ts"), "utf8");
    expect(serverSrc).toMatch(/websocket:\s*\{[\s\S]*?sendPings:\s*true/);

    // Pure classification matrix
    expect(shouldRecordWsCloseError(1000, "")).toBe(false);
    expect(shouldRecordWsCloseError(1001, "Going Away")).toBe(false);
    expect(shouldRecordWsCloseError(1006, "Connection closed due to inactivity")).toBe(false);
    expect(shouldRecordWsCloseError(1006, "INACTIVITY timeout")).toBe(false);
    expect(shouldRecordWsCloseError(1006, "")).toBe(true);
    expect(shouldRecordWsCloseError(1006, "unexpected EOF")).toBe(true);
    expect(shouldRecordWsCloseError(1011, "internal server error")).toBe(true);

    // Live server check: normal close (1000) writes 0 ws_connect error traces
    const app = createApp({ withHttpServer: true });
    const ws = new WebSocket(`${app.server.url.replace(/^http/, "ws")}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WS failed to open"));
    });
    const closed = new Promise<void>((resolve) => { ws.onclose = () => resolve(); });
    ws.close(1000, "clean client shutdown");
    await closed;
    await Bun.sleep(40);
    app.traceStore.flush();
    const errs = app.traceQueries.listRecentErrors({ code: "ws.abnormal_close", limit: 10 });
    expect(errs).toHaveLength(0);
  });
});

describe("Daily Reflection P1 Fix #3 — Anti-false-promotion, low-signal ack skip & budget-raise wakeup", () => {
  test("3A: countIndependentCandidateSupport collapses <30m same-session follow-ups (incl. :29/:31 boundary), preserves taskId/cross-session/no-timestamp behavior", () => {
    // 1. 36-second follow-up in same session -> 1 independent sample (never false-promotes!)
    expect(
      countIndependentCandidateSupport({
        evidence: [
          { sourceRef: "message:m1", occurredAt: "2026-12-23T06:00:00.000Z", origin: "user", role: "support" },
          { sourceRef: "message:m2", occurredAt: "2026-12-23T06:00:36.000Z", origin: "user", role: "support" },
        ],
      }).supportCount,
    ).toBe(1);

    // 2. Modulo-boundary check (:29 vs :31 is only 2 minutes apart -> MUST stay 1!)
    expect(
      countIndependentCandidateSupport({
        evidence: [
          { sourceRef: "message:m_29", occurredAt: "2026-12-23T06:29:00.000Z", origin: "user", role: "support" },
          { sourceRef: "message:m_31", occurredAt: "2026-12-23T06:31:00.000Z", origin: "user", role: "support" },
        ],
      }).supportCount,
    ).toBe(1);

    // 3. Burst within 10m + genuine repeat >= 30m later -> 2 independent observations
    expect(
      countIndependentCandidateSupport({
        evidence: [
          { sourceRef: "message:m1", occurredAt: "2026-12-23T06:00:00.000Z", origin: "user", role: "support" },
          { sourceRef: "message:m2", occurredAt: "2026-12-23T06:05:00.000Z", origin: "user", role: "support" },
          { sourceRef: "message:m3", occurredAt: "2026-12-23T06:10:00.000Z", origin: "user", role: "support" },
          { sourceRef: "message:m4", occurredAt: "2026-12-23T06:30:00.000Z", origin: "user", role: "support" },
        ],
      }).supportCount,
    ).toBe(2);

    // 4. Distinct explicit sessions even 2 minutes apart -> 2 independent observations
    expect(
      countIndependentCandidateSupport({
        evidence: [
          { sourceRef: "message:m1", sessionId: "sess_a", occurredAt: "2026-12-23T06:00:00.000Z", origin: "user", role: "support" } as any,
          { sourceRef: "message:m2", sessionId: "sess_b", occurredAt: "2026-12-23T06:02:00.000Z", origin: "user", role: "support" } as any,
        ],
      }).supportCount,
    ).toBe(2);

    // 5. Same explicit session 5 minutes apart -> 1 observation
    expect(
      countIndependentCandidateSupport({
        evidence: [
          { sourceRef: "message:m1", sessionId: "sess_a", occurredAt: "2026-12-23T06:00:00.000Z", origin: "user", role: "support" } as any,
          { sourceRef: "message:m2", sessionId: "sess_a", occurredAt: "2026-12-23T06:05:00.000Z", origin: "user", role: "support" } as any,
        ],
      }).supportCount,
    ).toBe(1);

    // 6. Distinct taskIds remain independent; same taskId stays 1 even hours apart
    expect(
      countIndependentCandidateSupport({
        evidence: [
          { sourceRef: "message:t1", taskId: "task_1", occurredAt: "2026-12-23T06:00:00.000Z", origin: "user", role: "support" },
          { sourceRef: "message:t2", taskId: "task_2", occurredAt: "2026-12-23T06:00:05.000Z", origin: "user", role: "support" },
        ],
      }).supportCount,
    ).toBe(2);
    expect(
      countIndependentCandidateSupport({
        evidence: [
          { sourceRef: "message:t1", taskId: "task_same", occurredAt: "2026-12-23T06:00:00.000Z", origin: "user", role: "support" },
          { sourceRef: "message:t2", taskId: "task_same", occurredAt: "2026-12-23T10:00:00.000Z", origin: "user", role: "support" },
        ],
      }).supportCount,
    ).toBe(1);

    // 7. Legacy entries with no parseable timestamps remain independent by sourceRef
    expect(
      countIndependentCandidateSupport({
        evidence: [
          { sourceRef: "message:notime_1", occurredAt: "", origin: "user", role: "support" },
          { sourceRef: "message:notime_2", occurredAt: "", origin: "user", role: "support" },
        ],
      }).supportCount,
    ).toBe(2);

    // 8. End-to-end vault promotion blocks 36s follow-up, then succeeds once >=30m observation arrives
    const dataDir = makeTempDir("alcor-vault-promo-");
    const vault = new MarkdownVault(dataDir);
    const c1 = vault.upsertCandidate({
      scope: { domain: "沟通" },
      visibility: { kind: "global" },
      title: "汇报先说结论",
      body: "每次回复先说核心结论。",
      evidence: { sourceRef: "message:u1", occurredAt: "2026-12-23T06:00:00.000Z", origin: "user", role: "support" },
    });
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    vault.upsertCandidate({
      id: c1.document.id,
      scope: { domain: "沟通" },
      visibility: { kind: "global" },
      title: "汇报先说结论",
      body: "可以",
      evidence: { sourceRef: "message:u2", occurredAt: "2026-12-23T06:00:36.000Z", origin: "user", role: "support" },
    });
    const blocked = vault.promoteCandidateToPreferenceWiki(c1.document.id, { minSupport: 2 });
    expect(blocked.promoted).toBe(false);
    expect(blocked.reason).toBe("insufficient_support");
    expect(blocked.supportCount).toBe(1);

    vault.upsertCandidate({
      id: c1.document.id,
      scope: { domain: "沟通" },
      visibility: { kind: "global" },
      title: "汇报先说结论",
      body: "长汇报还是先讲结论再展开。",
      evidence: { sourceRef: "message:u3", occurredAt: "2026-12-23T06:40:00.000Z", origin: "user", role: "support" },
    });
    const promoted = vault.promoteCandidateToPreferenceWiki(c1.document.id, { minSupport: 2 });
    expect(promoted.promoted).toBe(true);
    expect(promoted.supportCount).toBe(2);
  });

  test("3B: turn_loop skips enqueueing ultra-short pure acknowledgements while keeping corrections and substantive messages", async () => {
    for (const ack of ["可以", "好", "好的", "好的！", "嗯", "哦", "行", "收到", "谢谢", "感谢", "厉害", "这么厉害", "ok", "yes", "yep", "sure", "thanks", "thx"]) {
      expect(isLowSignalAckForLearning(ack)).toBe(true);
    }
    for (const keep of ["不行", "不对", "别这样", "no", "not now", "以后先给结论", "可以，但别加糖", "我换了新键盘"]) {
      expect(isLowSignalAckForLearning(keep)).toBe(false);
    }

    const app = createApp();
    const session = app.db.getOrCreatePrimaryBotSession();

    await app.runtime.sendMessage({ sessionId: session.id, content: "可以", userAuthored: true }).completion;
    await app.runtime.sendMessage({ sessionId: session.id, content: "这么厉害！", userAuthored: true }).completion;
    await app.runtime.sendMessage({ sessionId: session.id, content: "thanks", userAuthored: true }).completion;
    expect(app.db.listLearningOutbox().filter((e) => e.eventType === "turn_learning_extract")).toHaveLength(0);

    await app.runtime.sendMessage({ sessionId: session.id, content: "不行", userAuthored: true }).completion;
    await app.runtime.sendMessage({ sessionId: session.id, content: "以后汇报先给结论再展开细节", userAuthored: true }).completion;
    const queued = app.db.listLearningOutbox().filter((e) => e.eventType === "turn_learning_extract");
    expect(queued).toHaveLength(2);
  });

  test("3C: wakeBudgetDeferredEvents wakes deferred + <=24h dead_letter BUDGET_EXCEEDED events on researchDailyBudgetUsd raise via PUT /api/settings/models", async () => {
    const app = createApp({ withHttpServer: true, researchDailyBudgetUsd: 0.2 });
    const session = app.db.getOrCreatePrimaryBotSession();
    const now = new Date();
    const futureIso = new Date(now.getTime() + 6 * 3_600_000).toISOString();
    const recentDeadIso = new Date(now.getTime() - 2 * 3_600_000).toISOString();
    const oldDeadIso = new Date(now.getTime() - 30 * 3_600_000).toISOString();

    const m1 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "消息1", metadata: { userAuthored: true, learningEligible: true } });
    const m2 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "消息2", metadata: { userAuthored: true, learningEligible: true } });
    const m3 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "消息3", metadata: { userAuthored: true, learningEligible: true } });
    const m4 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "消息4", metadata: { userAuthored: true, learningEligible: true } });
    const m5 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "消息5", metadata: { userAuthored: true, learningEligible: true } });

    const evFailedBudget = app.db.enqueueLearningEvent({ eventType: "turn_learning_extract", idempotencyKey: "wake_1", sessionId: session.id, sourceRefs: [`message:${m1.id}`], payload: { userMessageId: m1.id } }).event;
    app.db.updateLearningEvent(evFailedBudget.eventId, { status: "failed", retryCount: 2, nextRunAt: futureIso, lastError: "Background research daily budget exceeded." });

    const evPendingBudget = app.db.enqueueLearningEvent({ eventType: "turn_learning_extract", idempotencyKey: "wake_2", sessionId: session.id, sourceRefs: [`message:${m2.id}`], payload: { userMessageId: m2.id } }).event;
    app.db.updateLearningEvent(evPendingBudget.eventId, { status: "pending", retryCount: 1, nextRunAt: futureIso, lastError: "BUDGET_EXCEEDED" });

    const evDeadRecent = app.db.enqueueLearningEvent({ eventType: "turn_learning_extract", idempotencyKey: "wake_3", sessionId: session.id, sourceRefs: [`message:${m3.id}`], payload: { userMessageId: m3.id } }).event;
    app.db.raw.query("UPDATE learning_outbox SET status = 'dead_letter', retry_count = 5, next_run_at = ?, last_error = ?, updated_at = ? WHERE event_id = ?")
      .run(futureIso, "BUDGET_EXCEEDED: daily cap reached", recentDeadIso, evDeadRecent.eventId);

    const evDeadOld = app.db.enqueueLearningEvent({ eventType: "turn_learning_extract", idempotencyKey: "wake_4", sessionId: session.id, sourceRefs: [`message:${m4.id}`], payload: { userMessageId: m4.id } }).event;
    app.db.raw.query("UPDATE learning_outbox SET status = 'dead_letter', retry_count = 5, next_run_at = ?, last_error = ?, updated_at = ? WHERE event_id = ?")
      .run(futureIso, "BUDGET_EXCEEDED: yesterday", oldDeadIso, evDeadOld.eventId);

    const evOtherErr = app.db.enqueueLearningEvent({ eventType: "turn_learning_extract", idempotencyKey: "wake_5", sessionId: session.id, sourceRefs: [`message:${m5.id}`], payload: { userMessageId: m5.id } }).event;
    app.db.updateLearningEvent(evOtherErr.eventId, { status: "failed", retryCount: 2, nextRunAt: futureIso, lastError: "Optimistic version conflict" });

    // Lowering or keeping budget unchanged MUST NOT wake deferred events
    const sameRes = await fetch(`${app.server.url}/api/settings/models`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ researchDailyBudgetUsd: 0.2 }),
    });
    expect(sameRes.status).toBe(200);
    expect(app.db.getLearningEvent(evFailedBudget.eventId)?.status).toBe("failed");
    expect(app.db.getLearningEvent(evDeadRecent.eventId)?.status).toBe("dead_letter");

    // Raising researchDailyBudgetUsd wakes the 3 eligible events immediately
    const raiseRes = await fetch(`${app.server.url}/api/settings/models`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ researchDailyBudgetUsd: 1.0 }),
    });
    expect(raiseRes.status).toBe(200);
    const raiseData = await raiseRes.json() as { settings: { researchDailyBudgetUsd: number }; wokenLearningEvents?: number };
    expect(raiseData.settings.researchDailyBudgetUsd).toBe(1.0);
    expect(raiseData.wokenLearningEvents).toBe(3);

    const afterNowMs = Date.now() + 1_000;
    const woken1 = app.db.getLearningEvent(evFailedBudget.eventId)!;
    const woken2 = app.db.getLearningEvent(evPendingBudget.eventId)!;
    const woken3 = app.db.getLearningEvent(evDeadRecent.eventId)!;
    expect(woken1.status).toBe("pending");
    expect(Date.parse(woken1.nextRunAt)).toBeLessThanOrEqual(afterNowMs);
    expect(woken2.status).toBe("pending");
    expect(Date.parse(woken2.nextRunAt)).toBeLessThanOrEqual(afterNowMs);
    expect(woken3.status).toBe("pending");
    expect(woken3.retryCount).toBe(0);
    expect(Date.parse(woken3.nextRunAt)).toBeLessThanOrEqual(afterNowMs);

    // >24h dead_letter and non-budget failures stay untouched
    expect(app.db.getLearningEvent(evDeadOld.eventId)?.status).toBe("dead_letter");
    expect(app.db.getLearningEvent(evOtherErr.eventId)?.status).toBe("failed");
    expect(Date.parse(app.db.getLearningEvent(evOtherErr.eventId)!.nextRunAt)).toBeGreaterThan(afterNowMs);

    // Calling wakeBudgetDeferredEvents again is a strict 0-write no-op
    const changesBefore = Number(app.db.raw.query<{ c: number }, []>("SELECT total_changes() AS c").get()?.c ?? 0);
    expect(app.learningWorker.wakeBudgetDeferredEvents()).toBe(0);
    const changesAfter = Number(app.db.raw.query<{ c: number }, []>("SELECT total_changes() AS c").get()?.c ?? 0);
    expect(changesAfter - changesBefore).toBe(0);
  });
});

describe("Daily Reflection P1 Fix #4 — 15m / 4k cold-clear window + Recent Active Side-Chat Hint", () => {
  test("4A: buildConversationItems enforces 15m warm window and >=4,000 cold clearable chars before advancing toolClearCutoffMessageId", () => {
    const dataDir = makeTempDir("alcor-ctx-warm-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());

    const makeHistory = (sessionId: string, firstOutputChars: number): ContextMessage[] => {
      const history: ContextMessage[] = [];
      for (let i = 0; i < 6; i += 1) {
        const u = db.insertMessage({ sessionId, role: "user", content: `u-${i}`, dataClass: "personal" });
        const a = db.insertMessage({
          sessionId,
          role: "assistant",
          content: `a-${i}`,
          dataClass: "personal",
          metadata: {
            toolTrace: [
              {
                callId: `call_${i}`,
                toolName: "workspace_read",
                argsPreview: "{}",
                argumentsJson: "{}",
                status: "completed",
                outputPreview: i < 2 ? "X".repeat(firstOutputChars) : "Y".repeat(500),
                dataClass: "personal",
              },
            ],
          },
        });
        history.push({ ...u, role: "user" }, { ...a, role: "assistant" });
      }
      return history;
    };

    // Case 1: 10 minutes idle (<15m) with 6,000 clearable chars -> stays warm, NOT cleared
    const sWarm = db.createSession({ kind: "bot", title: "Warm" });
    const hWarm = makeHistory(sWarm.id, 3_000);
    db.updateSessionToolClearState(sWarm.id, { lastModelCallAt: new Date(Date.now() - 10 * 60_000).toISOString() });
    const warmItems = buildConversationItems({
      db,
      session: db.getSession(sWarm.id)!,
      history: hWarm,
      scope: "full_trust",
      availableTools: new Set(["workspace_read"]),
      itemMessageIds: new Map<ModelConversationItem, string>(),
    });
    const warmOuts = warmItems.filter((it) => it.type === "function_call_output");
    expect(warmOuts[0]!.output).toContain("XXX");
    expect(db.getSession(sWarm.id)?.toolClearCutoffMessageId).toBeNull();

    // Case 2: 16 minutes idle (>15m) but only 2,000 clearable chars (<4,000) -> NOT cleared
    const sSmallCold = db.createSession({ kind: "bot", title: "Small Cold" });
    const hSmallCold = makeHistory(sSmallCold.id, 1_000);
    db.updateSessionToolClearState(sSmallCold.id, { lastModelCallAt: new Date(Date.now() - 16 * 60_000).toISOString() });
    const smallColdItems = buildConversationItems({
      db,
      session: db.getSession(sSmallCold.id)!,
      history: hSmallCold,
      scope: "full_trust",
      availableTools: new Set(["workspace_read"]),
      itemMessageIds: new Map<ModelConversationItem, string>(),
    });
    expect(smallColdItems.filter((it) => it.type === "function_call_output")[0]!.output).toContain("XXX");
    expect(db.getSession(sSmallCold.id)?.toolClearCutoffMessageId).toBeNull();

    // Case 3: 16 minutes idle (>15m) and 6,000 clearable chars (>=4,000) -> CLEARED
    const sCold = db.createSession({ kind: "bot", title: "Cold Big" });
    const hCold = makeHistory(sCold.id, 3_000);
    db.updateSessionToolClearState(sCold.id, { lastModelCallAt: new Date(Date.now() - 16 * 60_000).toISOString() });
    const coldItems = buildConversationItems({
      db,
      session: db.getSession(sCold.id)!,
      history: hCold,
      scope: "full_trust",
      availableTools: new Set(["workspace_read"]),
      itemMessageIds: new Map<ModelConversationItem, string>(),
    });
    const coldOuts = coldItems.filter((it) => it.type === "function_call_output");
    expect(coldOuts[0]!.output).toBe("[tool output cleared; status=completed]");
    expect(coldOuts[1]!.output).toBe("[tool output cleared; status=completed]");
    expect(coldOuts[2]!.output).toContain("YYY");
    expect(db.getSession(sCold.id)?.toolClearCutoffMessageId).toBeTruthy();

    // Case 4: Warm (1m idle) with >= 40,000 clearable chars -> hot threshold STILL clears
    const sHot = db.createSession({ kind: "bot", title: "Hot Huge" });
    const hHot = makeHistory(sHot.id, 21_000);
    db.updateSessionToolClearState(sHot.id, { lastModelCallAt: new Date(Date.now() - 60_000).toISOString() });
    const hotItems = buildConversationItems({
      db,
      session: db.getSession(sHot.id)!,
      history: hHot,
      scope: "full_trust",
      availableTools: new Set(["workspace_read"]),
      itemMessageIds: new Map<ModelConversationItem, string>(),
    });
    expect(hotItems.filter((it) => it.type === "function_call_output")[0]!.output).toBe("[tool output cleared; status=completed]");
  });

  test("4B: Recent Active Side-Chat Hint emits <=200-char 1-line dynamic block on main_chat only, excludes restricted/stale/distilled/secrets, and preserves static instructions hash", async () => {
    const requests: ModelProviderRequest[] = [];
    const app = createApp({ provider: makeCaptureProvider(requests) });
    const main = app.db.getOrCreatePrimaryBotSession();

    const staticHash = sha256(
      buildStaticInstructions({
        identityStore: app.identity,
        dataDir: app.config.dataDir,
        sessionKind: "bot",
        scope: "full_trust",
      }).instructions,
    );

    // 1. Create 4 active side chats + 1 stale (>15m) + 1 distilled + 1 restricted + 1 secret + 1 blank orphan
    const sc1 = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "日历时区排查" });
    app.db.insertMessage({ sessionId: sc1.sessionId, role: "user", content: "确认全天事件是否带+08:00偏移", dataClass: "personal" });

    const sc2 = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "WS断连分析" });
    app.db.insertMessage({ sessionId: sc2.sessionId, role: "user", content: "移动端的inactivity断连降噪", dataClass: "personal" });

    const sc3 = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "提示词缓存优化" });
    app.db.insertMessage({ sessionId: sc3.sessionId, role: "user", content: "把预热窗口拉长到15分钟", dataClass: "personal" });

    const sc4Oldest = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "第四个旁聊应被截断" });
    app.db.insertMessage({ sessionId: sc4Oldest.sessionId, role: "user", content: "第四条不该进入前三", dataClass: "personal" });
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
    app.db.raw.query("UPDATE side_chats SET updated_at = ? WHERE session_id = ?").run(fiveMinAgo, sc4Oldest.sessionId);
    app.db.raw.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(fiveMinAgo, sc4Oldest.sessionId);

    const scStale = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "过期旁聊STALE_CANARY" });
    app.db.insertMessage({ sessionId: scStale.sessionId, role: "user", content: "二十年前的消息", dataClass: "personal" });
    const twentyMinAgo = new Date(Date.now() - 20 * 60_000).toISOString();
    app.db.raw.query("UPDATE side_chats SET updated_at = ? WHERE session_id = ?").run(twentyMinAgo, scStale.sessionId);
    app.db.raw.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(twentyMinAgo, scStale.sessionId);

    const scDistilled = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "已沉淀旁聊DISTILLED_CANARY" });
    app.db.insertMessage({ sessionId: scDistilled.sessionId, role: "user", content: "已经总结完", dataClass: "personal" });
    app.sideChats.distillSideChat(scDistilled.sessionId, { summary: "已完成总结" });

    const scRestricted = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "受限旁聊RESTRICTED_CANARY" });
    app.db.insertMessage({ sessionId: scRestricted.sessionId, role: "user", content: "RESTRICTED_SECRET_BODY", dataClass: "restricted" });

    const scSecret = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "密钥旁聊" });
    app.db.insertMessage({ sessionId: scSecret.sessionId, role: "user", content: "token sk-proj-abcdefghijklmnopqrstuvwxyz123456", dataClass: "personal" });

    // Blank 0-message placeholder should be skipped
    app.sideChats.createSideChat({ parentSessionId: main.id });

    // Direct helper verification
    const hint = buildRecentActiveSideChatHint(app.db, main);
    expect(hint).not.toBeNull();
    expect(hint!.text.length).toBeLessThanOrEqual(200);
    expect(hint!.text).not.toContain("\n");
    expect(hint!.text).toContain("[RECENT SIDE CHATS]");
    expect(hint!.text).toContain("日历时区排查");
    expect(hint!.text).not.toContain("STALE_CANARY");
    expect(hint!.text).not.toContain("DISTILLED_CANARY");
    expect(hint!.text).not.toContain("RESTRICTED_CANARY");
    expect(hint!.text).not.toContain("RESTRICTED_SECRET_BODY");
    expect(hint!.text).not.toContain("sk-proj-");
    expect(hint!.text).not.toContain("第四个旁聊");
    expect(hint!.text).not.toContain("新旁聊");

    // Never emitted on side_chat, public_only, or work sessions
    const sideSession = app.db.getSession(sc1.sessionId)!;
    expect(buildRecentActiveSideChatHint(app.db, sideSession)).toBeNull();
    const workSession = app.db.createSession({ kind: "work", title: "Work" });
    expect(buildRecentActiveSideChatHint(app.db, workSession)).toBeNull();

    const userMsg = app.db.insertMessage({ sessionId: main.id, role: "user", content: "查状态", dataClass: "public" });
    const publicDyn = collectDynamicTurnContext({
      db: app.db,
      session: main,
      userMessage: userMsg,
      scope: "public_only",
      contextContributors: [],
    });
    expect(publicDyn.blocks.join("\n")).not.toContain("[RECENT SIDE CHATS]");

    // End-to-end turn on main_chat puts hint inside [TURN CONTEXT] tail without changing static instructions hash
    await app.runtime.sendMessage({ sessionId: main.id, content: "帮我总览一下刚才的进展", userAuthored: true }).completion;
    expect(requests).toHaveLength(1);
    expect(sha256(requests[0]!.instructions)).toBe(staticHash);
    expect(requests[0]!.instructions).not.toContain("[RECENT SIDE CHATS]");
    const mainTurnContent = requests[0]!.messages.at(-1)!.content;
    expect(mainTurnContent).toContain("[TURN CONTEXT");
    expect(mainTurnContent).toContain("[RECENT SIDE CHATS]");
    expect(mainTurnContent).toContain("日历时区排查");

    // End-to-end turn on side_chat does NOT include [RECENT SIDE CHATS]
    await app.runtime.sendMessage({ sessionId: sc1.sessionId, content: "继续看旁聊细节", userAuthored: true }).completion;
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages.at(-1)!.content).not.toContain("[RECENT SIDE CHATS]");

    // P0-1: non-sk-* credentials (GitHub PAT, AWS key, Bearer token) must NEVER leak via side-chat hint
    const scGhp = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "GHTokenCheck" });
    app.db.insertMessage({ sessionId: scGhp.sessionId, role: "user", content: "token ghp_1234567890abcdef1234567890abcdef1234", dataClass: "personal" });
    const scAws = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "AKIAIOSFODNN7EXAMPLE" });
    app.db.insertMessage({ sessionId: scAws.sessionId, role: "user", content: "aws check", dataClass: "personal" });
    const scBearer = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "AuthCheck" });
    app.db.insertMessage({ sessionId: scBearer.sessionId, role: "user", content: "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def", dataClass: "personal" });
    const hintAfterCreds = buildRecentActiveSideChatHint(app.db, main);
    expect(hintAfterCreds?.text ?? "").not.toContain("ghp_");
    expect(hintAfterCreds?.text ?? "").not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(hintAfterCreds?.text ?? "").not.toContain("Bearer");

    // P1-1: non-primary bot session must NOT receive [RECENT SIDE CHATS]
    const nonPrimaryBot = app.db.createSession({ kind: "bot", title: "Secondary Bot", channel: "web" });
    const childOfSecondary = app.sideChats.createSideChat({ parentSessionId: nonPrimaryBot.id, topic: "非主聊旁聊" });
    app.db.insertMessage({ sessionId: childOfSecondary.sessionId, role: "user", content: "二级测试", dataClass: "personal" });
    expect(buildRecentActiveSideChatHint(app.db, nonPrimaryBot)).toBeNull();

    // P0-2: cross-turn snapshot replay MUST drop persisted [RECENT SIDE CHATS] if that side chat later gets a restricted message or is archived/distilled
    app.db.insertMessage({ sessionId: sc1.sessionId, role: "user", content: "POST_PROMOTION_RESTRICTED_DATA", dataClass: "restricted" });
    await app.runtime.sendMessage({ sessionId: main.id, content: "下一轮再问一个问题", userAuthored: true }).completion;
    expect(requests).toHaveLength(3);
    const turn3ItemsText = JSON.stringify(requests[2]!.items ?? requests[2]!.messages);
    expect(turn3ItemsText).not.toContain("日历时区排查");
    expect(turn3ItemsText).not.toContain("POST_PROMOTION_RESTRICTED_DATA");
  });

  test("P1-2 & P1-3: calendar_create_event propagates isAllDay & wakeBudgetDeferredEvents respects active lease CAS guard", async () => {
    // Verify Swift helper & JXA creation paths propagate isAllDay
    const swiftSrc = fs.readFileSync(
      path.join(import.meta.dir, "..", "src", "agent", "tools", "macos_pim_helper.swift"),
      "utf8",
    );
    expect(swiftSrc).toContain("let isAllDay: Bool?");
    expect(swiftSrc).toContain("ev.isAllDay = input.isAllDay ?? false");

    const backend = new InMemoryPimBackend();
    const tools = createPimTools(backend);
    const createTool = tools.find((t) => t.descriptor.name === "calendar_create_event")!;
    const created = (await createTool.execute(
      {
        title: "年假全天",
        startIso: "2026-12-24T00:00:00+08:00",
        endIso: "2026-12-24T23:59:59+08:00",
        isAllDay: true,
      },
      {
        sessionId: "sess_test",
        messageId: "msg_test",
        contextDataClass: "personal",
        channelDataScope: "full_trust",
        idempotencyKey: "k_allday_1",
      },
    )).output as { isAllDay?: boolean; title: string };
    expect(created.title).toBe("年假全天");
    expect(created.isAllDay).toBe(true);

    // P1-3: wakeBudgetDeferredEvents must NOT clobber an actively leased event
    const dataDir = makeTempDir("alcor-wake-cas-");
    const app = bootstrapAssistant(
      loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}),
      { disableHttpServer: true, secretStore: new LocalFileSecretStore(path.join(dataDir, "s.json")), env: { ASSISTANT_PIM_BACKEND: "memory" } },
    );
    try {
      const now = new Date();
      const futureIso = new Date(now.getTime() + 3_600_000).toISOString();
      const leaseFutureIso = new Date(now.getTime() + 600_000).toISOString();
      const primary = app.db.getOrCreatePrimaryBotSession();
      const leasedEv = app.db.enqueueLearningEvent({
        eventType: "turn_learning_extract",
        idempotencyKey: "wake_cas_leased_1",
        sessionId: primary.id,
        sourceRefs: [],
        payload: {},
      }).event;
      app.db.raw.query(
        "UPDATE learning_outbox SET status = 'failed', retry_count = 1, next_run_at = ?, lease_until = ?, last_error = 'BUDGET_EXCEEDED: research pool' WHERE event_id = ?",
      ).run(futureIso, leaseFutureIso, leasedEv.eventId);

      const woken = app.learningWorker.wakeBudgetDeferredEvents(now);
      expect(woken).toBe(0);
      const row = app.db.raw.query<{ status: string; lease_until: string | null }, [string]>(
        "SELECT status, lease_until FROM learning_outbox WHERE event_id = ?",
      ).get(leasedEv.eventId);
      expect(row?.status).toBe("failed");
      expect(row?.lease_until).toBe(leaseFutureIso);
    } finally {
      await app.shutdown();
    }
  });
});
