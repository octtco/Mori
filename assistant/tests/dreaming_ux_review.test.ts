import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CognitiveIndex } from "../src/agent/cognition/cognitive_index.ts";
import { FeedbackLedger } from "../src/agent/cognition/feedback_ledger.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import { PermissionPolicyManager } from "../src/agent/core/permission_policy.ts";
import type { TaskExecutionRequest, TaskExecutionResult, TaskExecutor } from "../src/agent/extensions/types.ts";
import { TraceQueryService } from "../src/agent/observability/trace_queries.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import { AcpCapabilityStore } from "../src/agent/orchestration/acp_capability_store.ts";
import {
  classifyTracePainPoint,
  DreamingService,
  type DreamUxFrictionEpisode,
} from "../src/agent/orchestration/dreaming_service.ts";
import { AcpExecutor } from "../src/agent/orchestration/executors/acp_executor.ts";
import { WorkExecutorRouter } from "../src/agent/orchestration/executors/executor_router.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import type {
  ChannelDataScope,
  ModelProvider,
  ModelStreamChunk,
  ModelStreamRequest,
  StoredDataClass,
} from "../src/types.ts";

process.env.ASSISTANT_DISABLE_KEYCHAIN = "1";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStubExecutor(): TaskExecutor {
  return {
    name: "stub_internal",
    budgetCapMode: "hard_cap",
    async execute(req: TaskExecutionRequest): Promise<TaskExecutionResult> {
      return { outputText: `OK:${req.prompt.slice(0, 20)}`, toolExecutions: [], aborted: false };
    },
  };
}

function createHarness(options: {
  provider?: ModelProvider;
  channelDataScope?: ChannelDataScope;
  researchDailyLimitUsd?: number;
  dailyLimitUsd?: number;
  includeGateway?: boolean;
} = {}) {
  const dataDir = makeTempDir("alcor-dream-ux-");
  const fakeHome = path.join(dataDir, "fake_home");
  fs.mkdirSync(fakeHome, { recursive: true });

  const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
  const vault = new MarkdownVault(dataDir);
  const cognitiveIndex = new CognitiveIndex(db, vault);
  const feedbackLedger = new FeedbackLedger(db);
  const traceStore = new TraceStore({ dataDir, flushIntervalMs: 60_000 });
  const traceQueries = new TraceQueryService(traceStore, (lim) => db.listAuditEvents(lim));
  const budget = new BudgetLedger(db, {
    dailyLimitUsd: options.dailyLimitUsd ?? 5,
    turnLimitUsd: 0.5,
    researchDailyLimitUsd: options.researchDailyLimitUsd ?? 0.5,
  });

  const gateway = options.includeGateway === false
    ? undefined
    : new KernelGateway({
        db,
        budget,
        provider: options.provider ?? new MockModelProvider(),
        maxOutputTokensCap: 16384,
      });
  if (gateway && options.channelDataScope) {
    gateway.setSlotConfig("companion", {
      provider: options.provider ?? new MockModelProvider(),
      channelDataScope: options.channelDataScope,
    });
  }

  const acpExecutor = new AcpExecutor({
    agentId: "codex",
    mode: "default",
    worktreeIsolation: false,
    env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
  });
  const executorRouter = new WorkExecutorRouter(db, makeStubExecutor(), acpExecutor);
  const acpCapabilityStore = new AcpCapabilityStore(db, executorRouter, feedbackLedger, traceStore, cognitiveIndex);

  const dreaming = new DreamingService({
    dataDir,
    db,
    cognitiveIndex,
    feedbackLedger,
    acpCapabilityStore,
    traceQueries,
    traceStore,
    gateway,
    repoRoot: dataDir,
    gitDiffRunner: () => ({ headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", diffStat: "" }),
  });

  return {
    dataDir,
    db,
    vault,
    cognitiveIndex,
    feedbackLedger,
    traceStore,
    traceQueries,
    budget,
    gateway,
    acpCapabilityStore,
    dreaming,
    cleanup() {
      traceStore.close();
      db.close();
    },
  };
}

function seedSideChat(db: KernelDatabase, parentSessionId: string, topic: string, dataClass: StoredDataClass = "personal") {
  const session = db.createSession({
    kind: "bot",
    channel: "web_sidechat",
    title: topic,
    dataClass,
  });
  const now = new Date().toISOString();
  db.raw.query(
    "INSERT INTO side_chats (session_id, parent_session_id, anchor_message_id, topic, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?)",
  ).run(session.id, parentSessionId, topic, now, now);
  return session;
}

describe("DreamingService — Non-Code-Fix Pain Point Classification", () => {
  test("classifies WS disconnects/inactivity timeouts & HTTP 404 as client_connectivity and approval expiries as expected_human_wait without agent_code_fix proposals", async () => {
    // Direct unit checks for classifyTracePainPoint()
    expect(
      classifyTracePainPoint({
        errorCode: "ws.abnormal_close",
        spanKind: "ws_connect",
        spanName: "ws.close_abnormal",
        toolName: null,
        sampleMessage: null,
      }),
    ).toBe("client_connectivity");

    expect(
      classifyTracePainPoint({
        errorCode: "ws.close_abnormal",
        spanKind: "ws_connect",
        spanName: "ws.close_abnormal",
        toolName: null,
        sampleMessage: "WebSocket closed (1006)",
      }),
    ).toBe("client_connectivity");

    expect(
      classifyTracePainPoint({
        errorCode: "client.ws_disconnect",
        spanKind: "client_diagnostic",
        spanName: "client.ws_disconnect",
        toolName: null,
        sampleMessage: "Socket dropped on sleep",
      }),
    ).toBe("client_connectivity");

    expect(
      classifyTracePainPoint({
        errorCode: "ws_inactivity_timeout",
        spanKind: "ws_connect",
        spanName: "ws.close",
        toolName: null,
        sampleMessage: "WS inactivity timeout after 120s",
      }),
    ).toBe("client_connectivity");

    expect(
      classifyTracePainPoint({
        errorCode: "acp_permission_expired",
        spanKind: "approval",
        spanName: "acp.permission",
        toolName: null,
        sampleMessage: "Approval request expired past expiresAt.",
      }),
    ).toBe("expected_human_wait");

    expect(
      classifyTracePainPoint({
        errorCode: "span_error",
        spanKind: "approval_resolved",
        spanName: "approval.resolved.expired",
        toolName: null,
        sampleMessage: null,
      }),
    ).toBe("expected_human_wait");

    expect(
      classifyTracePainPoint({
        errorCode: "timeout",
        spanKind: "approval",
        spanName: "approval.wait",
        toolName: null,
        sampleMessage: "Approval request expired past expiresAt.",
      }),
    ).toBe("expected_human_wait");

    expect(
      classifyTracePainPoint({
        errorCode: "http_404",
        spanKind: "http_request",
        spanName: "GET /api/sessions/missing",
        toolName: null,
        sampleMessage: "Session not found",
        httpStatus: 404,
      }),
    ).toBe("client_connectivity");

    expect(
      classifyTracePainPoint({
        errorCode: "span_error",
        spanKind: "http_request",
        spanName: "GET /favicon.ico",
        toolName: null,
        sampleMessage: "HTTP 404 Not Found",
      }),
    ).toBe("client_connectivity");

    // Genuine runtime bugs remain runtime_bug.
    expect(
      classifyTracePainPoint({
        errorCode: "http_500",
        spanKind: "http_request",
        spanName: "POST /api/chat",
        toolName: null,
        sampleMessage: "Unhandled exception",
        httpStatus: 500,
      }),
    ).toBe("runtime_bug");

    // End-to-end DreamingService run with WS abnormal close, client.ws_disconnect,
    // approval expiries, HTTP 404, and 1 genuine runtime_bug!
    const h = createHarness();
    try {
      const now = new Date();
      const at = (offsetMs: number) => new Date(now.getTime() - offsetMs).toISOString();

      // 1) ws.abnormal_close
      const wsTrace = h.traceStore.startRun({ rootKind: "ws_connect", startedAt: at(120_000) }).traceId;
      h.traceStore.startSpan({
        traceId: wsTrace,
        kind: "ws_connect",
        name: "ws.close_abnormal",
        status: "error",
        startedAt: at(120_000),
        endedAt: at(120_000),
        errorCode: "ws.abnormal_close",
        summary: { code: 1006, reason: "WS inactivity timeout" },
      });
      h.traceStore.finishRun(wsTrace, "error", at(120_000));

      // 2) client.ws_disconnect
      const diagTrace = h.traceStore.startRun({ rootKind: "client_diagnostic", startedAt: at(110_000) }).traceId;
      h.traceStore.startSpan({
        traceId: diagTrace,
        kind: "client_diagnostic",
        name: "client.ws_disconnect",
        status: "error",
        startedAt: at(110_000),
        endedAt: at(110_000),
        errorCode: "client.ws_disconnect",
        summary: { summary: "Client WS disconnected after wake from sleep" },
      });
      h.traceStore.finishRun(diagTrace, "error", at(110_000));

      // 3) acp_permission_expired & approval.resolved.expired
      const expTrace1 = h.traceStore.startRun({ rootKind: "task_followup", startedAt: at(100_000) }).traceId;
      h.traceStore.startSpan({
        traceId: expTrace1,
        kind: "approval",
        name: "acp.permission",
        status: "aborted",
        startedAt: at(100_000),
        endedAt: at(99_000),
        errorCode: "acp_permission_expired",
        summary: { decision: "expired", reason: "Approval request expired past expiresAt." },
      });
      h.traceStore.finishRun(expTrace1, "ok", at(99_000));

      const expTrace2 = h.traceStore.startRun({ rootKind: "approval_resolution", startedAt: at(95_000) }).traceId;
      h.traceStore.startSpan({
        traceId: expTrace2,
        kind: "approval_resolved",
        name: "approval.resolved.expired",
        status: "error",
        startedAt: at(95_000),
        endedAt: at(95_000),
        summary: { status: "expired", note: "Approval request expired past expiresAt." },
      });
      h.traceStore.finishRun(expTrace2, "error", at(95_000));

      // 4) http_404 on http_request span (matching routes.ts shape: summary.status = 404)
      const http404Trace = h.traceStore.startRun({ rootKind: "http_request", startedAt: at(90_000) }).traceId;
      h.traceStore.startSpan({
        traceId: http404Trace,
        kind: "http_request",
        name: "GET /api/sessions/nonexistent",
        status: "error",
        startedAt: at(90_000),
        endedAt: at(89_990),
        errorCode: "http_404",
        summary: { method: "GET", path: "/api/sessions/nonexistent", status: 404 },
      });
      h.traceStore.finishRun(http404Trace, "error", at(89_990));

      // 5) Genuine runtime bug (positive control)
      const bugTrace = h.traceStore.startRun({ rootKind: "user_turn", startedAt: at(80_000) }).traceId;
      h.traceStore.startSpan({
        traceId: bugTrace,
        kind: "tool",
        name: "tool.workspace_read",
        status: "error",
        startedAt: at(80_000),
        endedAt: at(79_500),
        errorCode: "E_WORKSPACE_CRASH",
        summary: { toolName: "workspace_read", errorMessage: "Unexpected parser crash" },
      });
      h.traceStore.finishRun(bugTrace, "error", at(79_500));
      h.traceStore.flush();

      const res = await h.dreaming.runDream({ force: true, now });
      expect(res.ran).toBe(true);
      const report = res.report!;

      expect(report.tracePainPoints.find((p) => p.errorCode === "ws.abnormal_close")?.classification).toBe("client_connectivity");
      expect(report.tracePainPoints.find((p) => p.errorCode === "client.ws_disconnect")?.classification).toBe("client_connectivity");
      expect(report.tracePainPoints.find((p) => p.errorCode === "http_404")?.classification).toBe("client_connectivity");
      expect(report.tracePainPoints.find((p) => p.errorCode === "acp_permission_expired")?.classification).toBe("expected_human_wait");
      expect(report.tracePainPoints.find((p) => p.spanName === "approval.resolved.expired")?.classification).toBe("expected_human_wait");
      expect(report.tracePainPoints.find((p) => p.errorCode === "E_WORKSPACE_CRASH")?.classification).toBe("runtime_bug");

      // ONLY the genuine runtime_bug generates an agent_code_fix proposal (NEVER WS, 404, or expired approval!).
      const codeFixProposals = report.evolutionProposals.filter((p) => p.category === "agent_code_fix");
      expect(codeFixProposals).toHaveLength(1);
      expect(codeFixProposals[0]!.title).toContain("E_WORKSPACE_CRASH");
      expect(codeFixProposals[0]!.suggestedFiles).toContain("assistant/src/agent/tools/workspace.ts");
      expect(codeFixProposals[0]!.suggestedFiles).not.toContain("assistant/src/agent/core/turn_loop.ts");

      // Non-code-fix client_connectivity issues are surfaced in ## Notes (both dream_*.md and reflections mirror).
      expect(report.notes.some((n) => n.includes("ws.abnormal_close") && n.includes("client_connectivity"))).toBe(true);
      expect(report.notes.some((n) => n.includes("client.ws_disconnect") && n.includes("client_connectivity"))).toBe(true);
      expect(report.notes.some((n) => n.includes("http_404") && n.includes("client_connectivity"))).toBe(true);

      const md = fs.readFileSync(report.reportMarkdownPath, "utf8");
      const mirrorMd = fs.readFileSync(report.reflectionMarkdownPath!, "utf8");
      expect(md).toBe(mirrorMd);
      expect(md).toContain("## Notes");
      expect(md).toContain("ws.abnormal_close");
      expect(md).toContain("http_404");
    } finally {
      h.cleanup();
    }
  });
});

describe("DreamingService — Conversation UX & Soft-Friction Review", () => {
  test("detects all 5 soft-friction signals on status=ok turns, excludes approval-wait turns, and renders Markdown + mirror", async () => {
    const h = createHarness();
    try {
      const primary = h.db.getOrCreatePrimaryBotSession();
      const now = new Date();
      const at = (offsetMs: number) => new Date(now.getTime() - offsetMs).toISOString();

      // Episode 1: IntelligentUI blindness + 5 tool calls + user follow-up frustration (ALL status="ok"!)
      const u1 = h.db.insertMessage({
        sessionId: primary.id,
        role: "user",
        content: "帮我用卡片展示本周的日程概览",
        dataClass: "personal",
      });
      const trIui = h.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: primary.id,
        messageId: u1.id,
        startedAt: at(180_000),
      }).traceId;
      const a1 = h.db.insertMessage({
        sessionId: primary.id,
        role: "assistant",
        content: "我先去网上搜索了一下 simple-intelligent-ui 的组件规范，看起来这里不支持直接渲染。",
        dataClass: "personal",
        metadata: { traceId: trIui },
      });
      h.db.insertMessage({
        sessionId: primary.id,
        role: "user",
        content: "不对，为什么不用已经接入的 IntelligentUI？",
        dataClass: "personal",
      });

      h.traceStore.startSpan({
        traceId: trIui,
        kind: "tool",
        name: "tool.web_search",
        status: "ok",
        sessionId: primary.id,
        messageId: a1.id,
        startedAt: at(179_000),
        endedAt: at(176_000),
        summary: { toolName: "web_search", argsSummary: JSON.stringify({ query: "simple-intelligent-ui card spec" }) },
      });
      for (let i = 0; i < 4; i += 1) {
        h.traceStore.startSpan({
          traceId: trIui,
          kind: "tool",
          name: "tool.local_fs_read",
          status: "ok",
          sessionId: primary.id,
          messageId: a1.id,
          startedAt: at(175_000 - i * 1000),
          endedAt: at(174_500 - i * 1000),
          summary: { toolName: "local_fs_read", argsSummary: JSON.stringify({ action: "find", query: `ui_${i}` }) },
        });
      }
      h.traceStore.finishRun(trIui, "ok", at(170_000));

      // Episode 2: 48s empty search on a status="ok" user turn -> high_step_or_empty_tool_loop + slow_user_turn!
      const trSlowSearch = h.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: primary.id,
        startedAt: at(150_000),
      }).traceId;
      h.traceStore.startSpan({
        traceId: trSlowSearch,
        kind: "tool",
        name: "tool.local_fs_read",
        status: "ok",
        sessionId: primary.id,
        startedAt: at(149_000),
        endedAt: at(101_000), // 48,000ms!
        summary: { toolName: "local_fs_read", matchCount: 0, outputPreview: "{\"matches\":[]}" },
      });
      h.traceStore.finishRun(trSlowSearch, "ok", at(100_000)); // 50,000ms total active user turn!

      // Episode 3: Approval-wait turn (90s total, 82s waiting on human approval -> 8s active) MUST NOT trigger slow_user_turn!
      const trApprovalWait = h.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: primary.id,
        startedAt: at(95_000),
      }).traceId;
      h.traceStore.startSpan({
        traceId: trApprovalWait,
        kind: "approval_created",
        name: "approval.created.tool_approval",
        status: "ok",
        sessionId: primary.id,
        startedAt: at(93_000),
        endedAt: at(93_000),
      });
      h.traceStore.startSpan({
        traceId: trApprovalWait,
        kind: "approval_resolved",
        name: "approval.resolved.approved",
        status: "ok",
        sessionId: primary.id,
        startedAt: at(11_000),
        endedAt: at(11_000),
        summary: { approvalWaitMs: 82_000 },
      });
      h.traceStore.finishRun(trApprovalWait, "ok", at(5_000));

      // Episode 4: Tool empty-result detour loop (2 empty searches, <4 tools, <15s, status="ok")
      const trEmptyLoop = h.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: primary.id,
        startedAt: at(60_000),
      }).traceId;
      for (let i = 0; i < 2; i += 1) {
        h.traceStore.startSpan({
          traceId: trEmptyLoop,
          kind: "tool",
          name: "tool.local_fs_read",
          status: "ok",
          sessionId: primary.id,
          startedAt: at(59_000 - i * 1000),
          endedAt: at(58_500 - i * 1000),
          summary: { toolName: "local_fs_read", resultCount: 0, outputPreview: "{\"files\":[]}" },
        });
      }
      h.traceStore.finishRun(trEmptyLoop, "ok", at(57_000));

      // Episode 5: Defensive permission policy change (balanced -> autonomous loosened; autonomous -> strict tightened must NOT flag)
      const policyMgr = new PermissionPolicyManager(h.db);
      policyMgr.setProfile("autonomous"); // balanced -> autonomous (loosening!)
      policyMgr.setProfile("strict"); // autonomous -> strict (tightening -> NOT defensive loosening!)

      h.traceStore.flush();

      const res = await h.dreaming.runDream({ force: true, now });
      expect(res.ran).toBe(true);
      const report = res.report!;
      const episodes = report.uxFrictionEpisodes ?? [];

      const iuiEp = episodes.find((e) => e.traceId === trIui);
      expect(iuiEp).toBeDefined();
      expect(iuiEp!.signals).toContain("user_correction_or_frustration");
      expect(iuiEp!.signals).toContain("builtin_capability_web_lookup");
      expect(iuiEp!.signals).toContain("high_step_or_empty_tool_loop");
      expect(iuiEp!.toolCallCount).toBe(5);
      expect(iuiEp!.followUpUserSnippet).toContain("为什么不用已经接入的 IntelligentUI");

      const slowEp = episodes.find((e) => e.traceId === trSlowSearch);
      expect(slowEp).toBeDefined();
      expect(slowEp!.signals).toContain("high_step_or_empty_tool_loop");
      expect(slowEp!.signals).toContain("slow_user_turn");
      expect(slowEp!.maxToolDurationMs).toBe(48_000);

      // Approval wait turn MUST NOT appear as slow_user_turn!
      expect(episodes.some((e) => e.traceId === trApprovalWait)).toBe(false);

      // Empty-result detour loop caught!
      const emptyLoopEp = episodes.find((e) => e.traceId === trEmptyLoop);
      expect(emptyLoopEp).toBeDefined();
      expect(emptyLoopEp!.signals).toContain("high_step_or_empty_tool_loop");

      // Defensive policy loosening caught ONCE (only balanced -> autonomous, NOT autonomous -> strict)!
      const policyEps = episodes.filter((e) => e.signals.includes("defensive_policy_change"));
      expect(policyEps).toHaveLength(1);
      expect(policyEps[0]!.summary).toContain("balanced -> autonomous");

      // Markdown rendering in BOTH dream_*.md and mirrored reflections/YYYY-MM-DD_alcor.md!
      const md = fs.readFileSync(report.reportMarkdownPath, "utf8");
      const mirrorMd = fs.readFileSync(report.reflectionMarkdownPath!, "utf8");
      expect(md).toBe(mirrorMd);
      expect(md).toContain("## Conversation UX & Soft-Friction Review");
      expect(md).toContain("user_correction_or_frustration");
      expect(md).toContain("builtin_capability_web_lookup");
      expect(md).toContain("high_step_or_empty_tool_loop");
      expect(md).toContain("slow_user_turn");
      expect(md).toContain("defensive_policy_change");
      expect(md).toContain(trIui);
      expect(md).toContain(primary.id);
    } finally {
      h.cleanup();
    }
  });

  test("strictly excludes restricted messages, restricted/side-chat sessions, and restricted trace blobs, and scrubs inline secrets", async () => {
    let capturedPrompt = "";
    const captureProvider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelStreamRequest): AsyncGenerator<ModelStreamChunk> {
        capturedPrompt += req.messages.map((m) => m.content).join("\n");
        yield {
          type: "completed",
          text: JSON.stringify({
            summary: "仅基于脱敏主会话片段的体验复盘。",
            findings: [
              {
                title: "内置能力自知不足",
                blindSpot: "助手外网检索了内置能力关键词。",
                minimalImprovement: "在系统提示中显式声明内置能力工具契约。",
                evidenceRefs: ["msg:primary"],
                suggestedArea: "prompt",
              },
            ],
          }),
          usage: { inputTokens: 120, cachedTokens: 0, outputTokens: 80, estimatedCostUsd: 0.001 },
          finishReason: "stop",
        };
      },
    };

    const h = createHarness({ provider: captureProvider });
    try {
      const primary = h.db.getOrCreatePrimaryBotSession();
      const sideChat = seedSideChat(h.db, primary.id, "私密旁聊");
      const restrictedSession = h.db.createSession({
        kind: "bot",
        channel: "web",
        title: "受限会话",
        dataClass: "restricted",
      });
      const sideWork = h.db.createSession({
        kind: "work",
        channel: "work",
        title: "旁聊任务",
        dataClass: "personal",
        parentSessionId: sideChat.id,
        taskSpecJson: JSON.stringify({ goal: "SIDE_WORK_UX_CANARY", parentSessionId: sideChat.id }),
      });

      const now = new Date();
      const at = (offsetMs: number) => new Date(now.getTime() - offsetMs).toISOString();

      // 1) Restricted message inside primary session (MUST be excluded!)
      h.db.insertMessage({
        sessionId: primary.id,
        role: "assistant",
        content: "RESTRICTED_MSG_ASSISTANT_CANARY",
        dataClass: "restricted",
      });
      h.db.insertMessage({
        sessionId: primary.id,
        role: "user",
        content: "不对，怎么这么笨 RESTRICTED_MSG_FOLLOWUP_CANARY",
        dataClass: "restricted",
      });

      // 2) Side-chat session messages + trace (MUST be excluded!)
      h.db.insertMessage({
        sessionId: sideChat.id,
        role: "assistant",
        content: "SIDECHAT_UX_ASSISTANT_CANARY",
        dataClass: "personal",
      });
      h.db.insertMessage({
        sessionId: sideChat.id,
        role: "user",
        content: "不对，为什么不用 IntelligentUI？SIDECHAT_UX_FOLLOWUP_CANARY",
        dataClass: "personal",
      });
      const trSide = h.traceStore.startRun({ rootKind: "user_turn", sessionId: sideChat.id, startedAt: at(80_000) }).traceId;
      h.traceStore.startSpan({
        traceId: trSide,
        kind: "tool",
        name: "tool.web_search",
        status: "ok",
        sessionId: sideChat.id,
        startedAt: at(79_000),
        endedAt: at(60_000),
        summary: { toolName: "web_search", argsSummary: "alcor SIDECHAT_TRACE_UX_CANARY" },
      });
      h.traceStore.finishRun(trSide, "ok", at(50_000));

      // 3) Restricted session messages (MUST be excluded!)
      h.db.insertMessage({
        sessionId: restrictedSession.id,
        role: "assistant",
        content: "RESTRICTED_SESS_ASSISTANT_CANARY",
        dataClass: "restricted",
      });
      h.db.insertMessage({
        sessionId: restrictedSession.id,
        role: "user",
        content: "wrong, try again RESTRICTED_SESS_FOLLOWUP_CANARY",
        dataClass: "restricted",
      });

      // 4) Side-chat-owned work session trace (MUST be excluded!)
      const trSideWork = h.traceStore.startRun({ rootKind: "task_followup", sessionId: sideWork.id, taskId: sideWork.id, startedAt: at(70_000) }).traceId;
      h.traceStore.startSpan({
        traceId: trSideWork,
        kind: "tool",
        name: "tool.web_fetch",
        status: "ok",
        sessionId: sideWork.id,
        taskId: sideWork.id,
        startedAt: at(69_000),
        endedAt: at(50_000),
        summary: { toolName: "web_fetch", argsSummary: "https://example.com/alcor/SIDE_WORK_TRACE_CANARY" },
      });
      h.traceStore.finishRun(trSideWork, "ok", at(49_000));

      // 5) Trace on primary session with a restricted blob (MUST be excluded!)
      const trBlobRestricted = h.traceStore.startRun({ rootKind: "user_turn", sessionId: primary.id, startedAt: at(60_000) }).traceId;
      const spBlob = h.traceStore.startSpan({
        traceId: trBlobRestricted,
        kind: "tool",
        name: "tool.web_search",
        status: "ok",
        sessionId: primary.id,
        startedAt: at(59_000),
        endedAt: at(40_000),
        summary: { toolName: "web_search", argsSummary: "alcor RESTRICTED_BLOB_TRACE_CANARY" },
      });
      h.traceStore.putBlob({
        traceId: trBlobRestricted,
        spanId: spBlob,
        role: "tool_output",
        kind: "json",
        dataClass: "restricted",
        payload: { secret: "RESTRICTED_BLOB_PAYLOAD_CANARY" },
      });
      h.traceStore.finishRun(trBlobRestricted, "ok", at(30_000));

      // 6) Positive control: normal primary session turn containing inline secrets (MUST be included AND scrubbed!)
      h.db.insertMessage({
        sessionId: primary.id,
        role: "user",
        content: "帮我查一下 Alcor 卡片配置，密钥是 sk-proj-supersecretkey1234567890abcdef",
        dataClass: "personal",
      });
      h.db.insertMessage({
        sessionId: primary.id,
        role: "assistant",
        content: "我调用了搜索，但没有找到。",
        dataClass: "personal",
        metadata: {
          toolTrace: [
            {
              callId: "c1",
              toolName: "web_search",
              argsPreview: "alcor intelligentui token=ghp_1234567890abcdefghij1234567890ab",
              status: "completed",
              dataClass: "public",
            },
          ],
        },
      });
      h.db.insertMessage({
        sessionId: primary.id,
        role: "user",
        content: "不对，再试试，Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_secretval",
        dataClass: "personal",
      });

      h.traceStore.flush();

      const res = await h.dreaming.runDream({ force: true, now });
      expect(res.ran).toBe(true);
      const report = res.report!;
      expect(report.uxFrictionEpisodes?.length).toBe(1);

      const md = fs.readFileSync(report.reportMarkdownPath, "utf8");
      const allSurfaces = `${JSON.stringify(report)}\n${md}\n${capturedPrompt}`;

      // Zero leakage from restricted / side-chat / side-work / restricted-blob sources!
      for (const canary of [
        "RESTRICTED_MSG_ASSISTANT_CANARY",
        "RESTRICTED_MSG_FOLLOWUP_CANARY",
        "SIDECHAT_UX_ASSISTANT_CANARY",
        "SIDECHAT_UX_FOLLOWUP_CANARY",
        "SIDECHAT_TRACE_UX_CANARY",
        "RESTRICTED_SESS_ASSISTANT_CANARY",
        "RESTRICTED_SESS_FOLLOWUP_CANARY",
        "SIDE_WORK_UX_CANARY",
        "SIDE_WORK_TRACE_CANARY",
        "RESTRICTED_BLOB_TRACE_CANARY",
        "RESTRICTED_BLOB_PAYLOAD_CANARY",
      ]) {
        expect(allSurfaces).not.toContain(canary);
      }

      // Zero inline secrets across JSON report, Markdown, and LLM UX reflection prompt!
      for (const secret of [
        "sk-proj-supersecretkey1234567890abcdef",
        "ghp_1234567890abcdefghij1234567890ab",
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_secretval",
      ]) {
        expect(allSurfaces).not.toContain(secret);
      }
      expect(allSurfaces).toContain("[REDACTED:");
    } finally {
      h.cleanup();
    }
  });
});

describe("DreamingService — Optional Fail-Open LLM UX Reflection", () => {
  test("caps input to top <= 30 sanitized episodes and <= 60,000 chars, uses background_research + maxOutputTokens 16384, and renders findings", async () => {
    const capturedRequests: ModelStreamRequest[] = [];
    const provider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelStreamRequest): AsyncGenerator<ModelStreamChunk> {
        capturedRequests.push(req);
        yield {
          type: "completed",
          text: JSON.stringify({
            summary: "多个零报错回合出现高频工具盲搜与内置能力外网检索。",
            findings: [
              {
                title: "内置能力未优先本地自查",
                blindSpot: "在处理 IntelligentUI 请求时多次调用 web_search。",
                minimalImprovement: "在工具选择引导中明示内置卡片契约，禁止外网检索内置能力。",
                evidenceRefs: ["trace:ep_1"],
                suggestedArea: "prompt",
              },
              {
                title: "搜索前缺少路径缩小策略",
                blindSpot: "连续调用多次工具且单次搜索耗时超过 15 秒。",
                minimalImprovement: "优先按项目目录定向列举再查找。",
                evidenceRefs: ["trace:ep_2"],
                suggestedArea: "tool_contract",
              },
            ],
          }),
          usage: { inputTokens: 320, cachedTokens: 0, outputTokens: 160, estimatedCostUsd: 0.002 },
          finishReason: "stop",
        };
      },
    };

    const h = createHarness({ provider });
    try {
      const primary = h.db.getOrCreatePrimaryBotSession();
      const now = new Date();
      const at = (offsetMs: number) => new Date(now.getTime() - offsetMs).toISOString();

      // Seed 10 verbose high-friction zero-error user turns (total well over 6 episodes & 3,500 chars!)
      for (let i = 0; i < 10; i += 1) {
        const u = h.db.insertMessage({
          sessionId: primary.id,
          role: "user",
          content: `第 ${i} 轮请求：${"请帮我查找项目文件并渲染交互式视图卡片 ".repeat(8)}`,
          dataClass: "personal",
        });
        const tid = h.traceStore.startRun({
          rootKind: "user_turn",
          sessionId: primary.id,
          messageId: u.id,
          startedAt: at(300_000 - i * 10_000),
        }).traceId;
        const a = h.db.insertMessage({
          sessionId: primary.id,
          role: "assistant",
          content: `第 ${i} 轮回复：${"我尝试调用了多次外部搜索和文件查找但没有命中目标 ".repeat(8)}`,
          dataClass: "personal",
          metadata: { traceId: tid },
        });
        h.db.insertMessage({
          sessionId: primary.id,
          role: "user",
          content: `不对，为什么不用已经接入的 IntelligentUI？第 ${i} 次重试！${"细节补充 ".repeat(12)}`,
          dataClass: "personal",
        });
        h.traceStore.startSpan({
          traceId: tid,
          kind: "tool",
          name: "tool.web_search",
          status: "ok",
          sessionId: primary.id,
          messageId: a.id,
          startedAt: at(299_000 - i * 10_000),
          endedAt: at(282_000 - i * 10_000), // 17s
          summary: { toolName: "web_search", argsSummary: JSON.stringify({ query: `simple-intelligent-ui ep_${i}` }) },
        });
        h.traceStore.finishRun(tid, "ok", at(280_000 - i * 10_000));
      }
      h.traceStore.flush();

      const res = await h.dreaming.runDream({ force: true, now });
      expect(res.ran).toBe(true);
      const report = res.report!;
      expect(report.tracePainPoints).toHaveLength(0); // Zero hard errors!
      expect((report.uxFrictionEpisodes ?? []).length).toBeGreaterThanOrEqual(8);

      // Exactly 1 gateway call for UX reflection (painPoints === 0 -> runOptionalGatewayNote skipped!)
      expect(capturedRequests).toHaveLength(1);
      const uxReq = capturedRequests[0]!;
      expect(uxReq.maxOutputTokens).toBe(16384);
      expect(uxReq.messages).toHaveLength(1);
      const promptContent = uxReq.messages[0]!.content;
      expect(promptContent.length).toBeLessThanOrEqual(60_000);

      // Extract JSON array from prompt to verify strictly <= 30 episodes!
      const jsonStart = promptContent.indexOf("[");
      expect(jsonStart).toBeGreaterThan(-1);
      const parsedEpisodes = JSON.parse(promptContent.slice(jsonStart)) as Array<{ id: string }>;
      expect(parsedEpisodes.length).toBeGreaterThanOrEqual(1);
      expect(parsedEpisodes.length).toBeLessThanOrEqual(30);

      // Verify turn_trace recorded pool & dataClass properly!
      const uxTurnTrace = h.db.listTurnTraces(10).find((t) => t.queryPreview === "dreaming_ux_reflection");
      expect(uxTurnTrace).toBeDefined();
      expect(uxTurnTrace!.dataClass).toBe("personal");
      expect(uxTurnTrace!.metadata.pool).toBe("background_research");

      // Verify findings stored in report & rendered in Markdown + reflection mirror!
      expect(report.uxReflectionSummary).toContain("高频工具盲搜");
      expect(report.uxReflectionFindings).toHaveLength(2);
      const md = fs.readFileSync(report.reportMarkdownPath, "utf8");
      const mirrorMd = fs.readFileSync(report.reflectionMarkdownPath!, "utf8");
      expect(md).toBe(mirrorMd);
      expect(md).toContain("### UX Reflection Findings");
      expect(md).toContain("内置能力未优先本地自查");
      expect(md).toContain("搜索前缺少路径缩小策略");
    } finally {
      h.cleanup();
    }
  });

  test("skips runOptionalUxReflection gracefully when no gateway, mock, public_only, no episodes, budget exceeded, or provider throws", async () => {
    const sampleEpisode: DreamUxFrictionEpisode = {
      id: "trace:tr_sample",
      signals: ["builtin_capability_web_lookup"],
      sessionId: "sess_1",
      traceId: "tr_sample",
      messageId: null,
      at: new Date().toISOString(),
      durationMs: 12_000,
      toolCallCount: 4,
      maxToolDurationMs: 5_000,
      toolsUsed: ["web_search"],
      userSnippet: "帮我做一个卡片",
      assistantSnippet: "我搜了一下",
      followUpUserSnippet: "为什么不用内置能力",
      summary: "对内置能力发起外网检索：web_search(simple-intelligent-ui)",
      severity: 7,
    };

    // 1) No gateway
    const hNoGw = createHarness({ includeGateway: false });
    try {
      expect(await hNoGw.dreaming.runOptionalUxReflection([sampleEpisode])).toEqual({ summary: null, findings: [] });
    } finally {
      hNoGw.cleanup();
    }

    // 2) Mock provider
    const hMock = createHarness({ provider: new MockModelProvider() });
    try {
      expect(await hMock.dreaming.runOptionalUxReflection([sampleEpisode])).toEqual({ summary: null, findings: [] });
    } finally {
      hMock.cleanup();
    }

    // 3) public_only channelDataScope -> 0 calls
    let publicOnlyCalls = 0;
    const realProvider = (onCall: () => void): ModelProvider => ({
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(): AsyncGenerator<ModelStreamChunk> {
        onCall();
        yield {
          type: "completed",
          text: "{\"summary\":\"ok\",\"findings\":[]}",
          usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0.0001 },
          finishReason: "stop",
        };
      },
    });
    const hPublicOnly = createHarness({
      provider: realProvider(() => { publicOnlyCalls += 1; }),
      channelDataScope: "public_only",
    });
    try {
      expect(await hPublicOnly.dreaming.runOptionalUxReflection([sampleEpisode])).toEqual({ summary: null, findings: [] });
      expect(publicOnlyCalls).toBe(0);
    } finally {
      hPublicOnly.cleanup();
    }

    // 4) 0 episodes -> 0 calls
    let emptyEpCalls = 0;
    const hEmpty = createHarness({ provider: realProvider(() => { emptyEpCalls += 1; }) });
    try {
      expect(await hEmpty.dreaming.runOptionalUxReflection([])).toEqual({ summary: null, findings: [] });
      expect(emptyEpCalls).toBe(0);
    } finally {
      hEmpty.cleanup();
    }

    // 5) Research budget exhausted (0 USD AND tiny remaining USD triggering BudgetExceededError) -> 0 calls & fail-open
    let zeroBudgetCalls = 0;
    const hZeroBudget = createHarness({
      provider: realProvider(() => { zeroBudgetCalls += 1; }),
      researchDailyLimitUsd: 0,
    });
    try {
      expect(await hZeroBudget.dreaming.runOptionalUxReflection([sampleEpisode])).toEqual({ summary: null, findings: [] });
      expect(zeroBudgetCalls).toBe(0);
    } finally {
      hZeroBudget.cleanup();
    }

    let tinyBudgetCalls = 0;
    const hTinyBudget = createHarness({
      provider: realProvider(() => { tinyBudgetCalls += 1; }),
      researchDailyLimitUsd: 0.00001,
    });
    try {
      expect(await hTinyBudget.dreaming.runOptionalUxReflection([sampleEpisode])).toEqual({ summary: null, findings: [] });
      expect(tinyBudgetCalls).toBe(0);
    } finally {
      hTinyBudget.cleanup();
    }

    // 6) Provider throws 503 outage -> fail-open cleanly!
    const throwingProvider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(): AsyncGenerator<ModelStreamChunk> {
        if (false) yield { type: "delta", text: "" };
        throw new Error("Upstream 503 Service Unavailable");
      },
    };
    const hFailOpen = createHarness({ provider: throwingProvider });
    try {
      expect(await hFailOpen.dreaming.runOptionalUxReflection([sampleEpisode])).toEqual({ summary: null, findings: [] });
    } finally {
      hFailOpen.cleanup();
    }
  });
});

describe("DreamingService — Zero-Write Fingerprint Discipline with UX Episodes", () => {
  test("preserves unchanged_fingerprint zero-write skipping when 0 episodes & after recording soft-friction episodes", async () => {
    let providerCalls = 0;
    const provider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(): AsyncGenerator<ModelStreamChunk> {
        providerCalls += 1;
        yield {
          type: "completed",
          text: JSON.stringify({
            summary: "复盘完成。",
            findings: [
              {
                title: "减少盲搜",
                blindSpot: "未先定位目录。",
                minimalImprovement: "先列目录。",
                evidenceRefs: ["trace:ux_fp"],
              },
            ],
          }),
          usage: { inputTokens: 80, cachedTokens: 0, outputTokens: 40, estimatedCostUsd: 0.0005 },
          finishReason: "stop",
        };
      },
    };

    const h = createHarness({ provider });
    try {
      const t0 = new Date();
      const reportsDir = path.join(h.dataDir, "dreaming", "reports");

      // 1) Initial quiet run -> 0 episodes, 0 pain points, 0 gateway calls, oneLineNotice === null
      const r1 = await h.dreaming.runDream({ now: t0 });
      expect(r1.ran).toBe(true);
      expect(r1.report!.uxFrictionEpisodes).toEqual([]);
      expect(r1.report!.oneLineNotice).toBeNull();
      expect(providerCalls).toBe(0);

      const filesAfterR1 = fs.readdirSync(reportsDir).length;
      const stateAfterR1 = h.db.getState("dreaming_state_v1");

      // 2) After cooldown (5h) with still 0 episodes & 0 pain points -> unchanged_fingerprint & 0 writes!
      const r2 = await h.dreaming.runDream({ now: new Date(t0.getTime() + 5 * 3_600_000) });
      expect(r2.ran).toBe(false);
      expect(r2.skippedReason).toBe("unchanged_fingerprint");
      expect(fs.readdirSync(reportsDir).length).toBe(filesAfterR1);
      expect(h.db.getState("dreaming_state_v1")).toBe(stateAfterR1);

      // 3) New zero-error soft-friction episode occurs -> breaks fingerprint & runs UX review!
      const primary = h.db.getOrCreatePrimaryBotSession();
      h.db.insertMessage({
        sessionId: primary.id,
        role: "assistant",
        content: "我没找到这个文件。",
        dataClass: "personal",
      });
      h.db.insertMessage({
        sessionId: primary.id,
        role: "user",
        content: "怎么这么笨，就在桌面里怎么找不到？",
        dataClass: "personal",
      });

      const t3 = new Date(t0.getTime() + 10 * 3_600_000);
      const r3 = await h.dreaming.runDream({ now: t3 });
      expect(r3.ran).toBe(true);
      expect(r3.report!.uxFrictionEpisodes?.length).toBe(1);
      expect(providerCalls).toBe(1);

      const filesAfterR3 = fs.readdirSync(reportsDir).length;
      const stateAfterR3 = h.db.getState("dreaming_state_v1");
      const auditCountBeforeR4 = h.db.listAuditEvents(500).length;
      const traceRunsBeforeR4 = h.traceQueries.findTraces({ limit: 500 }).length;
      const mainWalPath = `${path.join(h.dataDir, "assistant.sqlite")}-wal`;
      const traceWalPath = `${h.traceStore.getHealth().sidecarPath}-wal`;
      const mainWalSizeBeforeR4 = fs.existsSync(mainWalPath) ? fs.statSync(mainWalPath).size : 0;
      const traceWalSizeBeforeR4 = fs.existsSync(traceWalPath) ? fs.statSync(traceWalPath).size : 0;

      // 4) Follow-up run 5h later with NO new activity -> MUST skip via unchanged_fingerprint
      // (confirming dreaming_ux_reflection turn_trace & dreaming.completed audit cause ZERO self-loop & 0 SQLite/trace/audit writes!).
      const r4 = await h.dreaming.runDream({ now: new Date(t3.getTime() + 5 * 3_600_000) });
      expect(r4.ran).toBe(false);
      expect(r4.skippedReason).toBe("unchanged_fingerprint");
      expect(fs.readdirSync(reportsDir).length).toBe(filesAfterR3);
      expect(h.db.getState("dreaming_state_v1")).toBe(stateAfterR3);
      expect(h.db.listAuditEvents(500).length).toBe(auditCountBeforeR4);
      expect(h.traceQueries.findTraces({ limit: 500 }).length).toBe(traceRunsBeforeR4);
      expect(fs.existsSync(mainWalPath) ? fs.statSync(mainWalPath).size : 0).toBe(mainWalSizeBeforeR4);
      expect(fs.existsSync(traceWalPath) ? fs.statSync(traceWalPath).size : 0).toBe(traceWalSizeBeforeR4);
      expect(providerCalls).toBe(1);
    } finally {
      h.cleanup();
    }
  });
});
