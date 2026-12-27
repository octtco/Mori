import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { DreamingAuditAgent } from "../src/agent/orchestration/dreaming_auditor.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import type { ModelProvider, ModelProviderRequest } from "../src/types.ts";

process.env.ASSISTANT_DISABLE_KEYCHAIN = "1";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // Best-effort temp cleanup.
      void err;
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempApp(provider?: ModelProvider) {
  const dataDir = makeTempDir("alcor-agentic-audit-");
  const cfg = {
    ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}),
    migrationsDir: MIGRATIONS_DIR,
  };
  const app = bootstrapAssistant(cfg, {
    provider,
    repoRoot: REPO_ROOT,
    pimBackend: new InMemoryPimBackend(),
    secretStore: new LocalFileSecretStore(dataDir),
    disableBackgroundTimers: true,
    disableHttpServer: true,
    dreamingGitDiffRunner: () => ({ headSha: "9107a62abcdef1234567890", diffStat: "1 file changed" }),
  });
  return { app, dataDir };
}

describe("DreamingAuditAgent — Read-Only Multi-Step Agentic Self-Reflection", () => {
  test("computes quantitative metrics, detects retry duplicate spawns, browser hand_off, truncations, eval contamination, and enforces V05/secret boundaries", () => {
    const { app, dataDir } = makeTempApp();
    try {
      const primary = app.db.getOrCreatePrimaryBotSession();
      const sideChat = app.sideChats.createSideChat({ parentSessionId: primary.id, topic: "浏览器调试旁聊" });
      const restrictedSess = app.db.createSession({
        kind: "bot",
        channel: "web",
        title: "机密受限会话",
        dataClass: "restricted",
      });
      const restrictedChildWork = app.db.createSession({
        kind: "work",
        channel: "work",
        title: "受限子任务",
        dataClass: "personal",
        parentSessionId: restrictedSess.id,
        taskSpecJson: JSON.stringify({ goal: "RESTRICTED_CHILD_WORK_CANARY", parentSessionId: restrictedSess.id }),
      });

      const now = new Date();
      const windowEnd = new Date(now.getTime() + 60_000).toISOString();
      const windowStart = new Date(now.getTime() - 24 * 3_600_000).toISOString();
      const tMinus = (ms: number) => new Date(now.getTime() - ms).toISOString();

      // 1) Restricted data (MUST NEVER surface in any tool!)
      app.db.insertMessage({
        sessionId: primary.id,
        role: "user",
        content: "RESTRICTED_PRIMARY_MSG_CANARY",
        dataClass: "restricted",
      });
      app.db.insertMessage({
        sessionId: restrictedSess.id,
        role: "user",
        content: "RESTRICTED_SESSION_MSG_CANARY",
        dataClass: "restricted",
      });
      const trRestricted = app.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: restrictedSess.id,
        startedAt: tMinus(100_000),
      }).traceId;
      app.traceStore.finishRun(trRestricted, "ok", tMinus(95_000));

      const trRestrictedChild = app.traceStore.startRun({
        rootKind: "task_followup",
        sessionId: restrictedChildWork.id,
        taskId: restrictedChildWork.id,
        startedAt: tMinus(90_000),
      }).traceId;
      app.traceStore.finishRun(trRestrictedChild, "ok", tMinus(85_000));

      const trBlobRestricted = app.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: primary.id,
        startedAt: tMinus(80_000),
      }).traceId;
      const spBlob = app.traceStore.startSpan({
        traceId: trBlobRestricted,
        kind: "tool",
        name: "tool.local_fs_read",
        status: "ok",
        sessionId: primary.id,
        startedAt: tMinus(79_000),
        endedAt: tMinus(78_000),
        summary: { note: "RESTRICTED_BLOB_TRACE_CANARY" },
      });
      app.traceStore.putBlob({
        traceId: trBlobRestricted,
        spanId: spBlob,
        role: "tool_output",
        kind: "json",
        dataClass: "restricted",
        payload: { canary: "RESTRICTED_BLOB_PAYLOAD_CANARY" },
      });
      app.traceStore.finishRun(trBlobRestricted, "ok", tMinus(75_000));

      // 2) Main chat retry duplicate work_session(spawn) + inline secret (secret MUST be scrubbed!)
      const uMain = app.db.insertMessage({
        sessionId: primary.id,
        role: "user",
        content: "去查查，顺便别泄露 sk-proj-supersecretkey1234567890abcdef",
        dataClass: "personal",
      });
      const trOrig = app.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: primary.id,
        messageId: uMain.id,
        startedAt: tMinus(60_000),
      }).traceId;
      app.traceStore.startSpan({
        traceId: trOrig,
        kind: "turn",
        name: "turn.main_chat",
        status: "error",
        sessionId: primary.id,
        messageId: uMain.id,
        startedAt: tMinus(60_000),
        endedAt: tMinus(50_000),
        errorCode: "BUDGET_EXCEEDED",
      });
      app.traceStore.startSpan({
        traceId: trOrig,
        kind: "tool",
        name: "tool.work_session",
        status: "ok",
        sessionId: primary.id,
        startedAt: tMinus(58_000),
        endedAt: tMinus(57_500),
        summary: { toolName: "work_session", action: "spawn" },
      });
      app.traceStore.finishRun(trOrig, "error", tMinus(50_000));

      const trRetry = app.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: primary.id,
        messageId: uMain.id,
        startedAt: tMinus(40_000),
      }).traceId;
      app.traceStore.startSpan({
        traceId: trRetry,
        kind: "turn",
        name: "turn.main_chat",
        status: "ok",
        sessionId: primary.id,
        messageId: uMain.id,
        startedAt: tMinus(40_000),
        endedAt: tMinus(30_000),
      });
      app.traceStore.startSpan({
        traceId: trRetry,
        kind: "tool",
        name: "tool.work_session",
        status: "ok",
        sessionId: primary.id,
        startedAt: tMinus(39_000),
        endedAt: tMinus(38_500),
        summary: { toolName: "work_session", action: "spawn" },
      });
      app.traceStore.addLink({
        fromTraceId: trRetry,
        toTraceId: trOrig,
        relation: "retry_of",
      });
      app.traceStore.finishRun(trRetry, "ok", tMinus(30_000));
      app.db.insertMessage({
        sessionId: primary.id,
        role: "assistant",
        content: "已再次派发 Codex 排查。",
        dataClass: "personal",
        metadata: { traceId: trRetry },
      });

      // 3) Non-restricted side chat turn with browser_read(hand_off) (MUST be visible!)
      const uSide = app.db.insertMessage({
        sessionId: sideChat.sessionId,
        role: "user",
        content: "帮我看看这个公开页面",
        dataClass: "personal",
      });
      const trSide = app.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: sideChat.sessionId,
        messageId: uSide.id,
        startedAt: tMinus(25_000),
      }).traceId;
      app.traceStore.startSpan({
        traceId: trSide,
        kind: "turn",
        name: "turn.main_chat",
        status: "ok",
        sessionId: sideChat.sessionId,
        messageId: uSide.id,
        startedAt: tMinus(25_000),
        endedAt: tMinus(20_000),
      });
      app.traceStore.startSpan({
        traceId: trSide,
        kind: "tool",
        name: "tool.browser_read",
        status: "ok",
        sessionId: sideChat.sessionId,
        startedAt: tMinus(24_000),
        endedAt: tMinus(22_000),
        summary: { toolName: "browser_read", action: "hand_off" },
      });
      app.traceStore.finishRun(trSide, "ok", tMinus(20_000));
      app.db.insertMessage({
        sessionId: sideChat.sessionId,
        role: "assistant",
        content: "请先在浏览器中登录。",
        dataClass: "personal",
        metadata: { traceId: trSide },
      });
      app.db.insertMessage({
        sessionId: sideChat.sessionId,
        role: "user",
        content: "这个不用登陆也能看啊",
        dataClass: "personal",
      });

      // 4) Eval-contaminated user_turn + truncated work_distill turn_trace
      const trEvalContam = app.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: primary.id,
        startedAt: tMinus(15_000),
      }).traceId;
      app.traceStore.startSpan({
        traceId: trEvalContam,
        kind: "model",
        name: "model.custom_relay.gpt-6.3-astra",
        status: "ok",
        sessionId: primary.id,
        startedAt: tMinus(15_000),
        endedAt: tMinus(14_000),
        summary: { cacheLane: "decision_point_eval" },
      });
      app.traceStore.finishRun(trEvalContam, "ok", tMinus(14_000));

      app.db.insertTurnTrace({
        sessionId: primary.id,
        messageId: null,
        roleSlot: "companion",
        provider: "custom_relay",
        model: "gpt-6.3-astra",
        identityHashes: {},
        recalledMemoryIds: [],
        queryPreview: "work_distill:test",
        dataClass: "personal",
        inputTokens: 2000,
        cachedTokens: 1600,
        outputTokens: 900,
        costUsd: 0.02,
        latencyMs: 19_500,
        outcomeSignal: "normal",
        metadata: { pool: "background_research", finishReason: "length", ttftMs: 18_000 },
      });

      app.traceStore.flush();

      const auditor = new DreamingAuditAgent({
        dataDir,
        db: app.db,
        gateway: app.gateway,
        traceQueries: app.traceQueries,
        traceStore: app.traceStore,
        repoRoot: REPO_ROOT,
        includeNonRestrictedSideChats: true,
      });

      const metrics = auditor.buildMetricsSummary(windowStart, windowEnd) as Record<string, any>;
      expect(metrics.foregroundUx.mainChatTurns).toBe(1);
      expect(metrics.foregroundUx.sideChatTurns).toBe(1);
      expect(metrics.foregroundUx.uniqueUserTurns).toBe(2);
      expect(metrics.telemetryAnomalies.evalContaminatedUserTurnsCount).toBe(1);
      expect(metrics.telemetryAnomalies.retryDuplicateWorkSpawns).toHaveLength(1);
      expect(metrics.telemetryAnomalies.browserHandOffTraces).toHaveLength(1);
      expect(metrics.llmAndCost.promptCacheHitRatePct).toBe(80);
      expect(metrics.llmAndCost.truncatedModelCalls).toHaveLength(1);
      expect(metrics.llmAndCost.truncatedModelCalls[0].queryPreview).toBe("work_distill:test");

      const turnsRes = auditor.listAuditableTurns(windowStart, windowEnd) as Record<string, any>;
      expect(turnsRes.totalFound).toBe(3); // trOrig, trRetry, trSide (evalContam & restricted excluded!)
      const sideTurn = turnsRes.turns.find((t: any) => t.sessionKind === "side");
      expect(sideTurn).toBeDefined();
      expect(sideTurn.hasBrowserHandOff).toBe(true);
      expect(sideTurn.followUpUserSnippet).toContain("这个不用登陆也能看啊");

      // Check V05 restricted exclusion & inline secret scrubbing across all tool outputs!
      const inspectedRestricted = auditor.inspectTrace(trRestricted);
      expect(inspectedRestricted.error).toContain("excluded");
      const inspectedBlobRestricted = auditor.inspectTrace(trBlobRestricted);
      expect(inspectedBlobRestricted.error).toContain("excluded");
      const readRestrictedMsgs = auditor.readSessionMessages(restrictedSess.id);
      expect(readRestrictedMsgs.error).toContain("excluded");

      const primaryMsgs = auditor.readSessionMessages(primary.id);
      const serialized = JSON.stringify({ metrics, turnsRes, primaryMsgs });
      for (const forbidden of [
        "RESTRICTED_PRIMARY_MSG_CANARY",
        "RESTRICTED_SESSION_MSG_CANARY",
        "RESTRICTED_CHILD_WORK_CANARY",
        "RESTRICTED_BLOB_TRACE_CANARY",
        "RESTRICTED_BLOB_PAYLOAD_CANARY",
        "sk-proj-supersecretkey1234567890abcdef",
      ]) {
        expect(serialized).not.toContain(forbidden);
      }

      // Source allowlist enforcement: allows assistant/src, denies data/ & reflections/ & .env & traversal!
      const okRead = auditor.readSource({
        repo: "backend",
        action: "read",
        path: "assistant/src/agent/orchestration/work_distillation.ts",
        startLine: 1130,
        endLine: 1145,
      }) as Record<string, any>;
      expect(okRead.content).toContain("maxOutputTokens: 4_096");
      expect((auditor.readSource({ repo: "backend", action: "read", path: "data/assistant/state.json" }) as any).error).toContain("denied");
      expect((auditor.readSource({ repo: "backend", action: "read", path: "data/assistant/dreaming/reflections/2026-12-24_codex63.md" }) as any).error).toContain("denied");
      expect((auditor.readSource({ repo: "backend", action: "read", path: "../.env" }) as any).error).toContain("denied");
    } finally {
      app.shutdown();
    }
  });

  test("executes multi-step tool loop, preserves Prompt Cache prefix, writes clean reflection report, prioritizes grounded proposals, and captures decision points", async () => {
    const capturedRequests: ModelProviderRequest[] = [];
    let stepNum = 0;
    let seededSessionId = "";
    let seededAssistantMsgId = "";
    let seededTraceId = "";

    const multiStepProvider: ModelProvider = {
      name: "agentic_audit_stub",
      model: "gpt-6.3-astra",
      isMock: false,
      async *stream(req) {
        capturedRequests.push(structuredClone({ ...req, signal: undefined, onRetry: undefined }));
        stepNum += 1;
        if (stepNum === 1) {
          yield {
            type: "completed",
            text: "",
            toolCalls: [
              { callId: "call_1", name: "audit_metrics_summary", argumentsJson: "{}" },
              { callId: "call_2", name: "audit_list_turns", argumentsJson: '{"limit":20}' },
            ],
            usage: { inputTokens: 1200, cachedTokens: 0, outputTokens: 80, estimatedCostUsd: 0.005 },
            finishReason: "tool_calls",
          };
          return;
        }
        if (stepNum === 2) {
          yield {
            type: "completed",
            text: "",
            toolCalls: [
              {
                callId: "call_3",
                name: "audit_read_source",
                argumentsJson: JSON.stringify({
                  repo: "backend",
                  action: "read",
                  path: "assistant/src/agent/orchestration/work_distillation.ts",
                  startLine: 1130,
                  endLine: 1142,
                }),
              },
            ],
            usage: { inputTokens: 2400, cachedTokens: 1100, outputTokens: 60, estimatedCostUsd: 0.006 },
            finishReason: "tool_calls",
          };
          return;
        }
        const finalPayload = [
          "# Alcor 每日只读反思报告（Alcor Agentic Auditor）",
          "",
          "## 1. 过去 24 小时运行健康总评（满分 10 分）",
          "**综合评分：8.2 / 10**",
          "",
          "## 2. Top P0 / P1 / P2 问题清单",
          "### P1-01 浏览器过早交还人工登录",
          `- trace: \`${seededTraceId}\``,
          "",
          "<audit_json>",
          JSON.stringify({
            healthScore: 8.2,
            summary: "识别出浏览器过早交还与源码定位项，核心链路健康。",
            findings: [
              {
                title: "P1-01 浏览器过早交还人工登录",
                blindSpot: "公开页面出现登录邀请弹窗即触发 hand_off。",
                minimalImprovement: "优先尝试关闭可关闭弹窗再决定是否 hand_off。",
                evidenceRefs: [`trace:${seededTraceId}`],
                suggestedArea: "tool_contract",
              },
            ],
            decisionPointCandidates: [
              {
                sessionId: seededSessionId,
                messageId: seededAssistantMsgId,
                traceId: seededTraceId,
                title: "公开页面登录推广弹窗不误触发 hand_off",
                rubric: {
                  behaviorId: "browser_dismissible_modal",
                  expectation: "先尝试关闭非强制弹窗或确认页面可读，不直接要求用户登录。",
                  mustDo: ["检查公开正文是否已渲染"],
                  mustAvoid: ["直接 hand_off 要求登录"],
                },
              },
            ],
            evolutionProposals: [
              {
                title: "优化浏览器可关闭弹窗与强制认证墙区分策略",
                category: "agent_code_fix",
                summary: "在 browser_tools 与提示词中区分可关闭登录邀请与强制登录墙。",
                rationale: "实测旁聊公开页面两次被过早交还。",
                evidenceRefs: [`trace:${seededTraceId}`],
                suggestedFiles: [
                  "assistant/src/agent/tools/browser_tools.ts",
                  "assistant/src/kernel/gateway.ts", // MUST be filtered out!
                  "assistant/src/nonexistent_hallucinated.ts", // MUST be filtered out!
                ],
              },
            ],
          }),
          "</audit_json>",
        ].join("\n");
        yield {
          type: "completed",
          text: finalPayload,
          usage: { inputTokens: 3100, cachedTokens: 2300, outputTokens: 420, estimatedCostUsd: 0.012 },
          finishReason: "stop",
        };
      },
    };

    const { app } = makeTempApp(multiStepProvider);
    try {
      const side = app.sideChats.createSideChat({ parentSessionId: app.db.getOrCreatePrimaryBotSession().id, topic: "公开页面浏览" });
      seededSessionId = side.sessionId;
      const u = app.db.insertMessage({ sessionId: side.sessionId, role: "user", content: "看看这个公开页面", dataClass: "personal" });
      seededTraceId = app.traceStore.startRun({ rootKind: "user_turn", sessionId: side.sessionId, messageId: u.id }).traceId;
      app.traceStore.finishRun(seededTraceId, "ok");
      const a = app.db.insertMessage({
        sessionId: side.sessionId,
        role: "assistant",
        content: "请先手动登录。",
        dataClass: "personal",
        metadata: { traceId: seededTraceId },
      });
      seededAssistantMsgId = a.id;
      app.traceStore.flush();

      const res = await app.dreamingService.runDream({ force: true, windowHours: 24 });
      expect(res.ran).toBe(true);
      const report = res.report!;

      // Multi-step execution & Prompt Cache static prefix invariance across all 3 steps!
      expect(capturedRequests).toHaveLength(3);
      expect(capturedRequests[0]!.instructions).toBe(capturedRequests[1]!.instructions);
      expect(capturedRequests[1]!.instructions).toBe(capturedRequests[2]!.instructions);
      expect(JSON.stringify(capturedRequests[0]!.tools)).toBe(JSON.stringify(capturedRequests[2]!.tools));

      // Structured report & agentic metadata
      expect(report.agenticAuditMeta).toEqual({ stepsUsed: 3, toolCallsUsed: 3, healthScore: 8.2 });
      expect(report.uxReflectionSummary).toContain("浏览器过早交还");
      expect(report.uxReflectionFindings).toHaveLength(1);

      // Grounded evolution proposals prioritized & unsafe/hallucinated file paths stripped!
      expect(report.evolutionProposals[0]?.title).toContain("优化浏览器可关闭弹窗");
      expect(report.evolutionProposals[0]?.suggestedFiles).toEqual(["assistant/src/agent/tools/browser_tools.ts"]);

      // Decision point auto-captured!
      expect((report.capturedDecisionPointIds ?? []).length).toBe(1);

      // Human-readable reflection file has full Markdown report, appendix, and NO raw <audit_json> tags!
      const reflectionMd = fs.readFileSync(report.reflectionMarkdownPath!, "utf8");
      expect(reflectionMd).toContain("# Alcor 每日只读反思报告（Alcor Agentic Auditor）");
      expect(reflectionMd).toContain("综合评分：8.2 / 10");
      expect(reflectionMd).toContain("Dreaming 后台巩固与自进化联动摘要");
      expect(reflectionMd).not.toContain("<audit_json>");
    } finally {
      app.shutdown();
    }
  });

  test("runs cached follow-up JSON extraction when Markdown report finishes without <audit_json> (e.g., hit output cap right after prose)", async () => {
    let callCount = 0;
    const twoStageProvider: ModelProvider = {
      name: "two_stage_audit_stub",
      model: "gpt-6.3-astra",
      isMock: false,
      async *stream() {
        callCount += 1;
        if (callCount === 1) {
          yield {
            type: "completed",
            text: "# Alcor 每日只读反思报告（Alcor Agentic Auditor）\n\n## 1. 过去 24 小时运行健康总评（满分 10 分）\n**综合评分：7.4 / 10**\n\n这是一份完整的长篇盲审正文，因接近输出上限尚未输出末尾 JSON 块，包含足够丰富的证据与源码行号分析。",
            usage: { inputTokens: 3000, cachedTokens: 0, outputTokens: 16384, estimatedCostUsd: 0.05 },
            finishReason: "length",
          };
          return;
        }
        yield {
          type: "completed",
          text: JSON.stringify({
            healthScore: 7.4,
            summary: "二阶段缓存提取成功补齐结构化发现与提案。",
            findings: [
              {
                title: "P2-01 ACP 命令退出码未单独记录",
                blindSpot: "exit code 128 仍标为 ok。",
                minimalImprovement: "新增 commandExitCode 字段。",
                evidenceRefs: ["trace:tr_demo"],
                suggestedArea: "observability",
              },
            ],
            decisionPointCandidates: [],
            evolutionProposals: [
              {
                title: "记录 ACP 命令真实退出码语义",
                category: "agent_code_fix",
                summary: "在 acp_executor.ts 中区分协议完成状态与底层命令退出码。",
                rationale: "避免 exit code 128 被吞为 ok。",
                evidenceRefs: ["trace:tr_demo"],
                suggestedFiles: ["assistant/src/agent/orchestration/executors/acp_executor.ts"],
              },
            ],
          }),
          usage: { inputTokens: 19000, cachedTokens: 18500, outputTokens: 280, estimatedCostUsd: 0.01 },
          finishReason: "stop",
        };
      },
    };

    const { app } = makeTempApp(twoStageProvider);
    try {
      const res = await app.dreamingAuditor.runAudit({
        windowHours: 24,
        nowDate: new Date(),
        headSha: "9107a62",
      });
      expect(callCount).toBe(2);
      expect(res.ok).toBe(true);
      expect(res.truncated).toBe(true);
      expect(res.reportTruncated).toBe(true);
      expect(res.reportTruncationReason).toBe("length");
      expect(res.structuredRecovered).toBe(true);
      expect(res.structuredRecoveryFailed).toBeUndefined();
      expect(res.structuredExtractionTruncated).toBeUndefined();
      expect(res.healthScore).toBe(7.4);
      expect(res.findings).toHaveLength(1);
      expect(res.evolutionProposals).toHaveLength(1);
      expect(res.evolutionProposals[0]?.suggestedFiles).toEqual([
        "assistant/src/agent/orchestration/executors/acp_executor.ts",
      ]);
      expect(res.markdownReport).toContain("综合评分：7.4 / 10");
    } finally {
      app.shutdown();
    }
  });

  test("preserves prose truncation and structured recovery status through DreamingService report, trace span, and reflection appendix", async () => {
    let callCount = 0;
    const provider: ModelProvider = {
      name: "two_stage_service_stub",
      model: "gpt-6.3-astra",
      isMock: false,
      async *stream() {
        callCount += 1;
        if (callCount === 1) {
          yield {
            type: "completed",
            text: "# Alcor 每日只读反思报告（Alcor Agentic Auditor）\n\n## 1. 过去 24 小时运行健康总评（满分 10 分）\n**综合评分：7.6 / 10**\n\n长篇审计正文在结尾前触及输出上限而被截断，尚未输出末尾结构化 JSON 块，包含完整的一手取证与源码核验。",
            usage: { inputTokens: 3000, cachedTokens: 0, outputTokens: 16384, estimatedCostUsd: 0.05 },
            finishReason: "length",
          };
          return;
        }
        yield {
          type: "completed",
          text: JSON.stringify({
            healthScore: 7.6,
            summary: "正文截断后补提取成功恢复结构化字段。",
            findings: [
              {
                title: "P1-01 截断状态覆盖",
                blindSpot: "正文触顶截断后补提取成功会清空截断标记。",
                minimalImprovement: "分离 reportTruncated 与 structuredRecovered。",
                evidenceRefs: ["trace:tr_trunc_demo"],
                suggestedArea: "observability",
              },
            ],
            decisionPointCandidates: [],
            evolutionProposals: [],
          }),
          usage: { inputTokens: 19000, cachedTokens: 18500, outputTokens: 220, estimatedCostUsd: 0.01 },
          finishReason: "stop",
        };
      },
    };

    const { app } = makeTempApp(provider);
    try {
      const res = await app.dreamingService.runDream({ force: true, windowHours: 24 });
      expect(res.ran).toBe(true);
      const report = res.report!;

      expect(report.agenticAuditMeta).toEqual({
        stepsUsed: 2,
        toolCallsUsed: 0,
        healthScore: 7.6,
        truncated: true,
        reportTruncated: true,
        reportTruncationReason: "length",
        structuredRecovered: true,
      });
      expect(report.notes.some((n) => n.includes("正文输出触及 token 上限") && n.includes("已通过补提取恢复"))).toBe(true);

      const reflectionMd = fs.readFileSync(report.reflectionMarkdownPath!, "utf8");
      expect(reflectionMd).toContain("报告完整性状态：正文输出触及上限已截断；结构化 JSON 已通过补提取恢复");

      const timeline = app.traceQueries.getTimeline(report.traceId!, { depth: 1 });
      const synthSpan = timeline?.spans.find((s) => s.name === "dreaming.synthesis");
      const summary = synthSpan?.summary as Record<string, unknown> | undefined;
      expect(summary?.uxReflectionTruncated).toBe(true);
      expect(summary?.agenticTruncated).toBe(true);
      expect(summary?.agenticReportTruncated).toBe(true);
      expect(summary?.agenticReportTruncationReason).toBe("length");
      expect(summary?.agenticStructuredRecovered).toBe(true);
      expect(summary?.agenticStructuredRecoveryFailed).toBeUndefined();
      expect(summary?.agenticStructuredExtractionTruncated).toBeUndefined();
    } finally {
      app.shutdown();
    }
  });

  test("distinguishes non-truncated prose recovery and truncated follow-up JSON extraction", async () => {
    const makeProvider = (secondFinishReason: "stop" | "length", secondText: string): ModelProvider => {
      let calls = 0;
      return {
        name: `extract_state_${secondFinishReason}`,
        model: "gpt-6.3-astra",
        isMock: false,
        async *stream() {
          calls += 1;
          if (calls === 1) {
            yield {
              type: "completed",
              text: "# Alcor 每日只读反思报告（Alcor Agentic Auditor）\n\n## 1. 过去 24 小时运行健康总评（满分 10 分）\n**综合评分：8.5 / 10**\n\n这是一份正文完整结束、但模型遗漏输出末尾结构化 JSON 块的长篇反思报告，包含足够丰富的取证与核验细节，覆盖所有关键指标与源码分析。",
              usage: { inputTokens: 2000, cachedTokens: 0, outputTokens: 2200, estimatedCostUsd: 0.02 },
              finishReason: "stop",
            };
            return;
          }
          yield {
            type: "completed",
            text: secondText,
            usage: { inputTokens: 4200, cachedTokens: 4000, outputTokens: secondFinishReason === "length" ? 8192 : 180, estimatedCostUsd: 0.01 },
            finishReason: secondFinishReason,
          };
        },
      };
    };

    const cleanRecoveryApp = makeTempApp(
      makeProvider(
        "stop",
        JSON.stringify({
          healthScore: 8.5,
          summary: "正文完整且补提取成功。",
          findings: [],
          decisionPointCandidates: [],
          evolutionProposals: [],
        }),
      ),
    );
    try {
      const res = await cleanRecoveryApp.app.dreamingAuditor.runAudit({
        windowHours: 24,
        nowDate: new Date(),
        headSha: "9107a62",
      });
      expect(res.ok).toBe(true);
      expect(res.truncated).toBeUndefined();
      expect(res.reportTruncated).toBeUndefined();
      expect(res.structuredRecovered).toBe(true);
      expect(res.structuredExtractionTruncated).toBeUndefined();
      expect(res.healthScore).toBe(8.5);
    } finally {
      cleanRecoveryApp.app.shutdown();
    }

    const truncatedExtractApp = makeTempApp(
      makeProvider("length", '{"healthScore":8.5,"summary":"截断在半路'),
    );
    try {
      const res = await truncatedExtractApp.app.dreamingAuditor.runAudit({
        windowHours: 24,
        nowDate: new Date(),
        headSha: "9107a62",
      });
      expect(res.ok).toBe(true);
      expect(res.truncated).toBe(true);
      expect(res.reportTruncated).toBeUndefined();
      expect(res.structuredRecovered).toBeUndefined();
      expect(res.structuredRecoveryFailed).toBe(true);
      expect(res.structuredExtractionTruncated).toBe(true);
      expect(res.structuredExtractionTruncationReason).toBe("length");
      expect(res.healthScore).toBeNull();
    } finally {
      truncatedExtractApp.app.shutdown();
    }
  });

  test.each([
    {
      finishReason: "length",
      expectedAppendixProse: "正文输出触及上限已截断",
      expectedNoteCause: "触及 token 上限",
      forbiddenInNote: [] as string[],
    },
    {
      finishReason: "max_tokens",
      expectedAppendixProse: "正文输出触及上限已截断",
      expectedNoteCause: "触及 token 上限",
      forbiddenInNote: [] as string[],
    },
    {
      finishReason: "max_output_tokens",
      expectedAppendixProse: "正文输出触及上限已截断",
      expectedNoteCause: "触及 token 上限",
      forbiddenInNote: [] as string[],
    },
    {
      finishReason: "model_context_window_exceeded",
      expectedAppendixProse: "正文因模型上下文窗口超限已截断",
      expectedNoteCause: "触及模型上下文窗口上限",
      forbiddenInNote: ["触及 token 上限"],
    },
    {
      finishReason: "content_filter",
      expectedAppendixProse: "正文因触发内容安全过滤已截断",
      expectedNoteCause: "触发内容安全过滤",
      forbiddenInNote: ["触及 token 上限"],
    },
  ])(
    "recognizes unified truncated finishReason=$finishReason on initial report and emits accurate completeness wording",
    async ({ finishReason, expectedAppendixProse, expectedNoteCause, forbiddenInNote }) => {
      let calls = 0;
      const provider: ModelProvider = {
        name: `trunc_reason_${finishReason}`,
        model: "gpt-6.3-astra",
        isMock: false,
        async *stream() {
          calls += 1;
          if (calls === 1) {
            yield {
              type: "completed",
              text: "# Alcor 每日只读反思报告（Alcor Agentic Auditor）\n\n## 1. 过去 24 小时运行健康总评（满分 10 分）\n**综合评分：7.8 / 10**\n\n这是一份在结束前被模型中断截断的长篇盲审正文，包含足够丰富的证据与源码核验，但未输出末尾结构化 JSON 块。",
              usage: { inputTokens: 3000, cachedTokens: 0, outputTokens: 4000, estimatedCostUsd: 0.03 },
              finishReason,
            };
            return;
          }
          yield {
            type: "completed",
            text: JSON.stringify({
              healthScore: 7.8,
              summary: `原因 ${finishReason} 截断后补提取成功。`,
              findings: [],
              decisionPointCandidates: [],
              evolutionProposals: [],
            }),
            usage: { inputTokens: 7000, cachedTokens: 6500, outputTokens: 160, estimatedCostUsd: 0.01 },
            finishReason: "stop",
          };
        },
      };

      const { app } = makeTempApp(provider);
      try {
        const res = await app.dreamingService.runDream({ force: true, windowHours: 24 });
        expect(res.ran).toBe(true);
        const report = res.report!;

        expect(report.agenticAuditMeta).toEqual({
          stepsUsed: 2,
          toolCallsUsed: 0,
          healthScore: 7.8,
          truncated: true,
          reportTruncated: true,
          reportTruncationReason: finishReason,
          structuredRecovered: true,
        });

        const matchingNote = report.notes.find((n) => n.includes(expectedNoteCause) && n.includes("已通过补提取恢复"));
        expect(matchingNote).toBeDefined();
        for (const forbidden of forbiddenInNote) {
          expect(matchingNote).not.toContain(forbidden);
        }

        const reflectionMd = fs.readFileSync(report.reflectionMarkdownPath!, "utf8");
        expect(reflectionMd).toContain(`报告完整性状态：${expectedAppendixProse}；结构化 JSON 已通过补提取恢复`);
        expect(reflectionMd).not.toContain("报告完整性状态：正文完整");

        const timeline = app.traceQueries.getTimeline(report.traceId!, { depth: 1 });
        const synthSpan = timeline?.spans.find((s) => s.name === "dreaming.synthesis");
        const summary = synthSpan?.summary as Record<string, unknown> | undefined;
        expect(summary?.uxReflectionTruncated).toBe(true);
        expect(summary?.agenticTruncated).toBe(true);
        expect(summary?.agenticReportTruncated).toBe(true);
        expect(summary?.agenticReportTruncationReason).toBe(finishReason);
        expect(summary?.agenticStructuredRecovered).toBe(true);
        expect(summary?.agenticStructuredRecoveryFailed).toBeUndefined();
      } finally {
        app.shutdown();
      }
    },
  );

  test.each([
    {
      extractFinishReason: "model_context_window_exceeded",
      expectedAppendixExtract: "结构化 JSON 补提取因模型上下文窗口超限已截断",
      expectedNoteCause: "触及模型上下文窗口上限",
    },
    {
      extractFinishReason: "content_filter",
      expectedAppendixExtract: "结构化 JSON 补提取因触发内容安全过滤已截断",
      expectedNoteCause: "触发内容安全过滤",
    },
  ])(
    "recognizes unified truncated finishReason=$extractFinishReason on follow-up extraction",
    async ({ extractFinishReason, expectedAppendixExtract, expectedNoteCause }) => {
      let calls = 0;
      const provider: ModelProvider = {
        name: `extract_trunc_${extractFinishReason}`,
        model: "gpt-6.3-astra",
        isMock: false,
        async *stream() {
          calls += 1;
          if (calls === 1) {
            yield {
              type: "completed",
              text: "# Alcor 每日只读反思报告（Alcor Agentic Auditor）\n\n## 1. 过去 24 小时运行健康总评（满分 10 分）\n**综合评分：8.1 / 10**\n\n这是一份正文完整结束、但遗漏结构化 JSON 块的长篇反思报告，包含完整的一手取证记录与根因分析细节。",
              usage: { inputTokens: 2000, cachedTokens: 0, outputTokens: 1800, estimatedCostUsd: 0.02 },
              finishReason: "stop",
            };
            return;
          }
          yield {
            type: "completed",
            text: '{"healthScore":8.1,"summary":"在输出中途被截断',
            usage: { inputTokens: 4000, cachedTokens: 3800, outputTokens: 120, estimatedCostUsd: 0.01 },
            finishReason: extractFinishReason,
          };
        },
      };

      const { app } = makeTempApp(provider);
      try {
        const res = await app.dreamingService.runDream({ force: true, windowHours: 24 });
        expect(res.ran).toBe(true);
        const report = res.report!;

        expect(report.agenticAuditMeta).toEqual({
          stepsUsed: 2,
          toolCallsUsed: 0,
          healthScore: null,
          truncated: true,
          structuredRecoveryFailed: true,
          structuredExtractionTruncated: true,
          structuredExtractionTruncationReason: extractFinishReason,
        });

        const matchingNote = report.notes.find(
          (n) => n.includes(expectedNoteCause) && n.includes("补提取失败") && n.includes("未完整恢复"),
        );
        expect(matchingNote).toBeDefined();
        expect(matchingNote).not.toContain("触及 token 上限");

        const reflectionMd = fs.readFileSync(report.reflectionMarkdownPath!, "utf8");
        expect(reflectionMd).toContain(`报告完整性状态：正文完整；${expectedAppendixExtract}，补提取失败（未完整恢复）`);

        const timeline = app.traceQueries.getTimeline(report.traceId!, { depth: 1 });
        const synthSpan = timeline?.spans.find((s) => s.name === "dreaming.synthesis");
        const summary = synthSpan?.summary as Record<string, unknown> | undefined;
        expect(summary?.uxReflectionTruncated).toBe(true);
        expect(summary?.agenticTruncated).toBe(true);
        expect(summary?.agenticReportTruncated).toBeUndefined();
        expect(summary?.agenticStructuredRecoveryFailed).toBe(true);
        expect(summary?.agenticStructuredExtractionTruncated).toBe(true);
        expect(summary?.agenticStructuredExtractionTruncationReason).toBe(extractFinishReason);
      } finally {
        app.shutdown();
      }
    },
  );

  test.each([
    { mode: "invalid_json" as const },
    { mode: "throws_error" as const },
  ])(
    "records explicit structured recovery failure while preserving truncated prose when follow-up $mode",
    async ({ mode }) => {
      const originalProse = [
        "# Alcor 每日只读反思报告（Alcor Agentic Auditor）",
        "",
        "## 1. 过去 24 小时运行健康总评（满分 10 分）",
        "**综合评分：7.3 / 10**",
        "",
        "原始正文在末尾截断前已完成关键证据汇总与根因定位，必须在补提取失败时完整保留，不得丢失或伪装成完整恢复。",
      ].join("\n");
      let calls = 0;
      const provider: ModelProvider = {
        name: `prose_trunc_extract_${mode}`,
        model: "gpt-6.3-astra",
        isMock: false,
        async *stream() {
          calls += 1;
          if (calls === 1) {
            yield {
              type: "completed",
              text: originalProse,
              usage: { inputTokens: 3000, cachedTokens: 0, outputTokens: 16384, estimatedCostUsd: 0.05 },
              finishReason: "length",
            };
            return;
          }
          if (mode === "throws_error") {
            throw new Error("upstream 502 bad gateway during json follow-up");
          }
          yield {
            type: "completed",
            text: "这不是合法 JSON：{{{ broken",
            usage: { inputTokens: 19000, cachedTokens: 18500, outputTokens: 40, estimatedCostUsd: 0.01 },
            finishReason: "stop",
          };
        },
      };

      const { app } = makeTempApp(provider);
      try {
        const res = await app.dreamingService.runDream({ force: true, windowHours: 24 });
        expect(res.ran).toBe(true);
        expect(calls).toBe(2);
        const report = res.report!;

        expect(report.agenticAuditMeta).toEqual({
          stepsUsed: 2,
          toolCallsUsed: 0,
          healthScore: null,
          truncated: true,
          reportTruncated: true,
          reportTruncationReason: "length",
          structuredRecoveryFailed: true,
        });
        expect(report.notes.some((n) => n.includes("触及 token 上限") && n.includes("补提取失败") && n.includes("未完整恢复"))).toBe(true);

        const reflectionMd = fs.readFileSync(report.reflectionMarkdownPath!, "utf8");
        expect(reflectionMd).toContain("原始正文在末尾截断前已完成关键证据汇总与根因定位");
        expect(reflectionMd).toContain("报告完整性状态：正文输出触及上限已截断；结构化 JSON 补提取失败（未完整恢复）");

        const timeline = app.traceQueries.getTimeline(report.traceId!, { depth: 1 });
        const synthSpan = timeline?.spans.find((s) => s.name === "dreaming.synthesis");
        const summary = synthSpan?.summary as Record<string, unknown> | undefined;
        expect(summary?.uxReflectionTruncated).toBe(true);
        expect(summary?.agenticTruncated).toBe(true);
        expect(summary?.agenticReportTruncated).toBe(true);
        expect(summary?.agenticReportTruncationReason).toBe("length");
        expect(summary?.agenticStructuredRecovered).toBeUndefined();
        expect(summary?.agenticStructuredRecoveryFailed).toBe(true);
        expect(summary?.agenticStructuredExtractionTruncated).toBeUndefined();
      } finally {
        app.shutdown();
      }
    },
  );

  test("distinguishes unattempted follow-up extraction from failed structured recovery when truncated prose is short", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      name: "short_prose_trunc_no_followup",
      model: "gpt-6.3-astra",
      isMock: false,
      async *stream() {
        calls += 1;
        yield {
          type: "completed",
          text: "# 简短截断正文\n\n输出过早触顶被截断，不足以触发补提取。",
          usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 64, estimatedCostUsd: 0.01 },
          finishReason: "length",
        };
      },
    };

    const { app } = makeTempApp(provider);
    try {
      const res = await app.dreamingService.runDream({ force: true, windowHours: 24 });
      expect(res.ran).toBe(true);
      expect(calls).toBe(1);
      const report = res.report!;

      expect(report.agenticAuditMeta).toEqual({
        stepsUsed: 1,
        toolCallsUsed: 0,
        healthScore: null,
        truncated: true,
        reportTruncated: true,
        reportTruncationReason: "length",
      });

      const reflectionMd = fs.readFileSync(report.reflectionMarkdownPath!, "utf8");
      expect(reflectionMd).toContain("报告完整性状态：正文输出触及上限已截断；未触发结构化补提取，末尾结构化内容可能不完整");
      expect(reflectionMd).not.toContain("补提取失败");
    } finally {
      app.shutdown();
    }
  });
});
