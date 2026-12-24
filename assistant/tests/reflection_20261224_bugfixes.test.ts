import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cardAnswerText } from "../src/agent/cards/siu/lifecycle.ts";
import { DecisionPointRunner } from "../src/agent/eval/decision_point_runner.ts";
import { AutoEvolutionRunner } from "../src/agent/orchestration/auto_evolution_runner.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import type { ModelProvider } from "../src/types.ts";

process.env.ASSISTANT_DISABLE_KEYCHAIN = "1";
const dirs: string[] = [];
const apps: Array<BootstrappedAssistant<any>> = [];

function makeTempApp(provider?: ModelProvider) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-bugfix-1224-"));
  dirs.push(dir);
  const cfg = { ...loadConfig(), dataDir: dir, providerMode: "mock" as const };
  const app = bootstrapAssistant(cfg, {
    disableHttpServer: true,
    disableBackgroundTimers: true,
    ...(provider ? { provider } : {}),
  });
  apps.push(app);
  return { dir, app };
}

afterEach(() => {
  while (apps.length > 0) {
    try { apps.pop()!.shutdown(); } catch { /* ignore shutdown race */ }
  }
  while (dirs.length > 0) {
    try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore cleanup race */ }
  }
});

describe("2026-12-24 Reflection Bugfixes Regression Suite", () => {
  test("Bug 1: DecisionPointRunner gateway traces record root_kind='replay' with isolated eval sessionId (never user_turn)", async () => {
    const fakeProvider: ModelProvider = {
      name: "fake_eval",
      model: "fake-eval-1",
      isMock: false,
      async *stream(req) {
        const isJudge = req.instructions.includes("Decision-Point Continuation Judge");
        const text = isJudge
          ? JSON.stringify({ verdict: "pass", reason: "调用了合理工具" })
          : "已核实处理。";
        yield {
          type: "completed",
          text,
          usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 },
          finishReason: "stop",
        };
      },
    };
    const { dir, app } = makeTempApp(fakeProvider);
    const primary = app.db.getOrCreatePrimaryBotSession();
    app.db.insertMessage({ sessionId: primary.id, role: "user", content: "总结下进度", status: "committed", dataClass: "personal" });
    const bad = app.db.insertMessage({ sessionId: primary.id, role: "assistant", content: "<card><text>总结</text></card>", status: "committed", dataClass: "personal" });
    const dp = app.decisionPointStore.captureFromMessage({
      sessionId: primary.id,
      assistantMessageId: bad.id,
      source: "manual_pin",
      signals: ["unnecessary_inline_card"],
    }).item!;

    const runner = new DecisionPointRunner({ dataDir: dir, db: app.db, gateway: app.gateway });
    const rep = await runner.runEvaluation([dp], { label: "test", instructions: "plain prose", tools: [] }, { persist: false });
    expect(rep.passed).toBe(1);

    const runs = app.traceQueries.findTraces({ limit: 20 });
    const replayRuns = runs.filter((r) => r.rootKind === "replay");
    expect(replayRuns.length).toBeGreaterThanOrEqual(2);
    for (const r of replayRuns) {
      expect(r.status).toBe("ok");
      expect(r.sessionId).toBeNull();
    }
    expect(runs.filter((r) => r.rootKind === "user_turn").length).toBe(0);
  });

  test("Bug 2: AutoEvolutionRunner daily cap uses local calendar date instead of UTC midnight", () => {
    const { app } = makeTempApp();
    // Construct two local dates: yesterday 17:00 local and today 03:30 local (same UTC day in UTC+8!).
    const d1 = new Date(2026, 11, 22, 17, 0, 0);
    const d2 = new Date(2026, 11, 23, 3, 30, 0);
    app.db.setState(
      "auto_evolution_state_v1",
      JSON.stringify({
        enabled: true,
        maxProposalsPerDay: 1,
        dailyCounts: { "2026-12-22": 1 },
        processedDraftKeys: {},
        lastRunAt: d1.toISOString(),
        lastSummary: "done",
      }),
    );

    const runnerAtD1 = new AutoEvolutionRunner({
      db: app.db,
      selfEvolution: app.selfEvolution,
      dreamingService: app.dreamingService,
      acpCapabilityStore: app.acpCapabilityStore,
      implementerRunner: async () => ({ ok: true }),
      reviewerRunner: async () => ({ verdict: "approved", summary: "ok" }),
      now: () => d1,
    });
    expect(runnerAtD1.getSettingsSnapshot().todayCount).toBe(1);

    const runnerAtD2 = new AutoEvolutionRunner({
      db: app.db,
      selfEvolution: app.selfEvolution,
      dreamingService: app.dreamingService,
      acpCapabilityStore: app.acpCapabilityStore,
      implementerRunner: async () => ({ ok: true }),
      reviewerRunner: async () => ({ verdict: "approved", summary: "ok" }),
      now: () => d2,
    });
    expect(runnerAtD2.getSettingsSnapshot().todayCount).toBe(0);
  });

  test("Bug 3: Dreaming detects truncated UX reflection JSON cleanly and records positive elapsed span durations", async () => {
    const truncatedProvider: ModelProvider = {
      name: "trunc_mock",
      model: "trunc-1",
      isMock: false,
      async *stream() {
        await new Promise((r) => setTimeout(r, 25));
        yield {
          type: "completed",
          text: '{"summary":"截断测试","findings":[{"title":"未写完',
          usage: { inputTokens: 100, cachedTokens: 0, outputTokens: 2400, estimatedCostUsd: 0 },
          finishReason: "length",
        };
      },
    };
    const { app } = makeTempApp(truncatedProvider);
    const session = app.db.getOrCreatePrimaryBotSession();
    app.db.insertMessage({ sessionId: session.id, role: "user", content: "总结下进度", status: "committed", dataClass: "personal" });
    app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "<card><text>总结</text></card>", status: "committed", dataClass: "personal" });

    const fixedNow = new Date("2026-12-24T03:00:00+08:00");
    const res = await app.dreamingService.runDream({ force: true, windowHours: 24, now: fixedNow });
    expect(res.ran).toBe(true);
    expect(res.report?.uxReflectionFindings).toEqual([]);
    expect(res.report?.uxReflectionSummary).toContain("截断");
    expect(res.report?.uxReflectionSummary).not.toContain('{"summary"');
    expect(res.report?.notes.some((n) => n.includes("截断"))).toBe(true);

    const dreamTraceId = res.report?.traceId;
    expect(dreamTraceId).toBeTruthy();
    const timeline = app.traceQueries.getTimeline(dreamTraceId!, { depth: 1 });
    const rootSpan = timeline?.spans.find((s) => s.name === "dreaming.run");
    const synthSpan = timeline?.spans.find((s) => s.name === "dreaming.synthesis");
    expect((rootSpan?.durationMs ?? 0)).toBeGreaterThan(0);
    expect((synthSpan?.durationMs ?? 0)).toBeGreaterThan(0);
    expect((synthSpan?.summary as Record<string, unknown> | undefined)?.uxReflectionTruncated).toBe(true);
  });

  test("Bug 4: workspace_read returns structured image metadata instead of UTF-8 binary garbage for PNG files", async () => {
    const { app } = makeTempApp();
    const shotDir = path.join(app.workspace.workspaceDir, "browser_screenshots");
    fs.mkdirSync(shotDir, { recursive: true });
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
      0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    fs.writeFileSync(path.join(shotDir, "sample.png"), pngBytes);

    const primary = app.db.getOrCreatePrimaryBotSession();
    const res = await app.toolGateway.invoke(
      "workspace_read",
      { action: "read", path: "browser_screenshots/sample.png" },
      { sessionId: primary.id, messageId: null, channel: "cli", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(res.execution.status).toBe("completed");
    const out = res.execution.result as Record<string, unknown>;
    expect(out.binary).toBe(true);
    expect(out.isImage).toBe(true);
    expect(out.mimeType).toBe("image/png");
    expect(out.content).toBeUndefined();
    expect(String(out.note)).toContain("二进制图片");
  });

  test("Bug 5: work_session(action='spawn') deduplicates active matching worker spawned shortly before (retry safety)", async () => {
    const { app } = makeTempApp();
    const primary = app.db.getOrCreatePrimaryBotSession();
    // Insert a currently-active work session simulating an in-flight worker spawned seconds ago before a main-chat retry.
    const existing = app.db.createSession({
      kind: "work",
      channel: "internal",
      title: "排查卡片 Markdown 渲染问题",
      dataClass: "personal",
      taskSpecJson: JSON.stringify({
        goal: "排查前端卡片里 Markdown 星号没有渲染的问题",
        parentSessionId: primary.id,
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodeId: "local",
        nodePolicy: "local",
        pendingUpdates: [],
      }),
    });

    const dup = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "排查卡片 Markdown 渲染问题",
        goal: "排查前端卡片里 Markdown 星号没有渲染的问题并给出结论",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
      },
      { sessionId: primary.id, messageId: null, channel: "cli", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(dup.execution.status).toBe("completed");
    const dupOut = dup.execution.result as Record<string, unknown>;
    expect(dupOut.reused).toBe(true);
    expect(dupOut.workSessionId).toBe(existing.id);

    // Distinct task in parallel is NOT suppressed.
    const distinct = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "整理每周健康运动计划",
        goal: "汇总本周跑步配速与恢复计划",
        profile: "general",
      },
      { sessionId: primary.id, messageId: null, channel: "cli", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(distinct.execution.status).toBe("completed");
    const distinctOut = distinct.execution.result as Record<string, unknown>;
    expect(distinctOut.reused).toBeUndefined();
    expect(distinctOut.workSessionId).not.toBe(existing.id);
  });

  test("Bonus polish: card choice receipt omits auto-generated internal field name like f1", () => {
    const card: any = {
      header: { title: { content: "你做自媒体最想获得什么？" } },
      body: {
        elements: [
          {
            tag: "select_static",
            name: "f1",
            options: [{ value: "growth", text: { content: "稳定涨粉" } }],
          },
        ],
      },
    };
    const msg = cardAnswerText(
      card,
      {
        status: "done",
        values: { f1: "growth" },
        result: { action: { kind: "option", field: "f1", option: "growth" } } as any,
        actions: [],
      },
      { locale: "zh" },
    );
    expect(msg).toBe("用户在卡片「你做自媒体最想获得什么？」中选了「稳定涨粉」。");
    expect(msg).not.toContain("f1");
  });
});
