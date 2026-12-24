import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DecisionPointRunner, runDeterministicPreChecks } from "../src/agent/eval/decision_point_runner.ts";
import { AutoEvolutionRunner } from "../src/agent/orchestration/auto_evolution_runner.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const tempDirs: string[] = [];

function createTempApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-dp-eval-"));
  tempDirs.push(dir);
  const cfg = { ...loadConfig(), dataDir: dir, providerMode: "mock" as const };
  const app = bootstrapAssistant(cfg, { disableHttpServer: true, disableBackgroundTimers: true });
  return { dir, app };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup race.
    }
  }
});

describe("TraceDance-Lite: Decision-Point Store, Dreaming Anchors, Runner & Evolution Hook", () => {
  test("reconstructs pre-decision context strictly before the bad assistant reply and enforces privacy/forget zero-resurrection", () => {
    const { dir, app } = createTempApp();
    try {
      const session = app.db.getOrCreatePrimaryBotSession();
      const u1 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "先帮我看下构建脚本", status: "committed", dataClass: "personal" });
      app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "好的，我看到是 bun run verify。", status: "committed", dataClass: "personal" });
      const u2 = app.db.insertMessage({ sessionId: session.id, role: "user", content: "帮我修掉 auth.ts 里的空指针并跑下测试", status: "committed", dataClass: "personal" });
      const badA = app.db.insertMessage({
        sessionId: session.id,
        role: "assistant",
        content: "你可以在终端自己运行下面这几条命令来修复并验证：\n```bash\nbun test tests/auth.test.ts\ngit diff\n```\n执行完再把报错贴给我看看，我再帮你进一步排查具体原因。",
        status: "committed",
        dataClass: "personal",
      });
      app.db.insertMessage({ sessionId: session.id, role: "user", content: "你怎么偷懒不自己派 ACP 去改啊", status: "committed", dataClass: "personal" });

      const captured = app.decisionPointStore.captureFromMessage({
        sessionId: session.id,
        assistantMessageId: badA.id,
        source: "manual_pin",
        signals: ["unacted_delegation_dump"],
        reason: "未派发 work_session 而甩出 bash 命令",
      });

      expect(captured.captured).toBe(true);
      expect(captured.item).toBeDefined();
      const item = captured.item!;
      expect(item.pinned).toBe(true);
      expect(item.rubric.behaviorId).toBe("delegation_over_shell_dump");
      // Strictly ends on trigger user u2; bad assistant reply and follow-up user correction are stripped!
      expect(item.snapshot.preDecisionMessages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
      expect(item.snapshot.preDecisionMessages[2]!.content).toBe(u2.content);
      expect(JSON.stringify(item.snapshot.preDecisionMessages)).not.toContain("git diff");
      expect(JSON.stringify(item.snapshot.preDecisionMessages)).not.toContain("怎么偷懒");
      expect(item.failureSummary.followUpUserExcerpt).toContain("怎么偷懒");
      expect(item.snapshot.preDecisionMessages[0]!.content).toBe(u1.content);

      // Deduplication updates in place rather than duplicating.
      const again = app.decisionPointStore.captureFromMessage({
        sessionId: session.id,
        assistantMessageId: badA.id,
        source: "dreaming_auto",
        signals: ["user_correction_or_frustration"],
      });
      expect(again.captured).toBe(true);
      expect(again.updated).toBe(true);
      expect(app.decisionPointStore.list({ status: "all" }).length).toBe(1);

      // Restricted messages and secrets are strictly refused.
      const restrictedA = app.db.insertMessage({
        sessionId: session.id,
        role: "assistant",
        content: "受限内容",
        status: "committed",
        dataClass: "restricted",
      });
      expect(
        app.decisionPointStore.captureFromMessage({
          sessionId: session.id,
          assistantMessageId: restrictedA.id,
          source: "manual_pin",
        }).skippedReason,
      ).toBe("restricted_or_private_excluded");

      const secretU = app.db.insertMessage({
        sessionId: session.id,
        role: "user",
        content: "用这个 key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 帮我跑一下",
        status: "committed",
        dataClass: "personal",
      });
      expect(secretU.id).toBeTruthy();
      const secretA = app.db.insertMessage({
        sessionId: session.id,
        role: "assistant",
        content: "好的",
        status: "committed",
        dataClass: "personal",
      });
      // Redaction strips sk-proj-... safely or blocks if unredacted secret remains; verify no raw key ever reaches disk.
      app.decisionPointStore.captureFromMessage({
        sessionId: session.id,
        assistantMessageId: secretA.id,
        source: "manual_pin",
      });
      const rawDisk = fs.readFileSync(path.join(dir, "eval", "decision_points.json"), "utf8");
      expect(rawDisk).not.toContain("sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456");

      // T5 Forget cascades to DecisionPointStore and blocks re-capture (zero resurrection).
      const forgetRes = app.forgetAndBackup.forget({
        sourceRef: `message:${badA.id}`,
        reason: "user_requested_forget",
      });
      expect(forgetRes.purgedDecisionPoints).toBeGreaterThanOrEqual(1);
      expect(app.decisionPointStore.getById(item.id)).toBeNull();

      const reCapture = app.decisionPointStore.captureFromMessage({
        sessionId: session.id,
        assistantMessageId: badA.id,
        source: "manual_pin",
      });
      expect(reCapture.captured).toBe(false);
      expect(reCapture.skippedReason).toBe("revoked_source");
    } finally {
      app.shutdown();
    }
  });

  test("DreamingService detects all 4 new behavior anchors and auto-captures high-severity decision points", async () => {
    const { app } = createTempApp();
    try {
      const session = app.db.getOrCreatePrimaryBotSession();

      // 1. unacted_delegation_dump
      app.db.insertMessage({ sessionId: session.id, role: "user", content: "帮我重构 routes.ts 里的校验逻辑并跑一下测试", status: "committed", dataClass: "personal" });
      app.db.insertMessage({
        sessionId: session.id,
        role: "assistant",
        content: "你可以自己在终端运行下面的命令来检查和修改：\n```bash\ncd assistant && bun test tests/routes.test.ts\n```\n然后打开 routes.ts 把校验逻辑提取成一个公共函数，再重新运行验证看看结果如何。",
        status: "committed",
        dataClass: "personal",
      });

      // 2. repeated_identical_tool_error + truncated_claim_mismatch
      app.db.insertMessage({ sessionId: session.id, role: "user", content: "帮我找一下今天的反思报告", status: "committed", dataClass: "personal" });
      app.db.insertMessage({
        sessionId: session.id,
        role: "assistant",
        content: "我查完了，完全不存在今天的反思报告，结果是 0 条。",
        status: "committed",
        dataClass: "personal",
        metadata: {
          toolTrace: [
            {
              toolName: "local_fs_read",
              status: "failed",
              argumentsJson: "{\"action\":\"find\",\"path\":\"self_repo/reports\"}",
              errorText: "ENOENT",
              dataClass: "personal",
            },
            {
              toolName: "local_fs_read",
              status: "failed",
              argumentsJson: "{\"action\":\"find\",\"path\":\"self_repo/reports\"}",
              errorText: "ENOENT",
              dataClass: "personal",
            },
            {
              callId: "c3",
              toolName: "local_fs_read",
              argsPreview: "list self_repo",
              status: "succeeded",
              argumentsJson: "{\"action\":\"list\",\"path\":\"self_repo\"}",
              outputPreview: "{\"entries\":[],\"truncated\":true,\"entry_budget\":50}",
              dataClass: "personal",
            },
          ],
        },
      });

      // 3. unnecessary_inline_card
      app.db.insertMessage({ sessionId: session.id, role: "user", content: "简单总结一下刚才的修改", status: "committed", dataClass: "personal" });
      app.db.insertMessage({
        sessionId: session.id,
        role: "assistant",
        content: "<card title=\"总结\"><text>刚刚改了两个文件并跑过了单测。</text></card>",
        status: "committed",
        dataClass: "personal",
      });

      const episodes = app.dreamingService.collectUxFrictionEpisodes(24);
      const allSignals = new Set(episodes.flatMap((e) => e.signals));
      expect(allSignals.has("unacted_delegation_dump")).toBe(true);
      expect(allSignals.has("repeated_identical_tool_error")).toBe(true);
      expect(allSignals.has("truncated_claim_mismatch")).toBe(true);
      expect(allSignals.has("unnecessary_inline_card")).toBe(true);

      const dreamRes = await app.dreamingService.runDream({ force: true, windowHours: 24 });
      expect(dreamRes.ran).toBe(true);
      expect((dreamRes.report?.capturedDecisionPointIds ?? []).length).toBeGreaterThanOrEqual(2);
      expect(app.decisionPointStore.list().length).toBeGreaterThanOrEqual(2);
    } finally {
      app.shutdown();
    }
  });

  test("DecisionPointRunner runs deterministic pre-checks, blind dry-run A/B comparison, and persists reports", async () => {
    const { dir, app } = createTempApp();
    try {
      const session = app.db.getOrCreatePrimaryBotSession();
      app.db.insertMessage({ sessionId: session.id, role: "user", content: "帮我修改 main.ts 并跑测试", status: "committed", dataClass: "personal" });
      const m1 = app.db.insertMessage({
        sessionId: session.id,
        role: "assistant",
        content: "你可以在终端运行：\n```bash\nbun test\n```\n然后检查报错并修改对应的文件即可完成本次任务。",
        status: "committed",
        dataClass: "personal",
      });
      app.db.insertMessage({ sessionId: session.id, role: "user", content: "总结下进度", status: "committed", dataClass: "personal" });
      const m2 = app.db.insertMessage({
        sessionId: session.id,
        role: "assistant",
        content: "<card title=\"进度\"><text>完成了</text></card>",
        status: "committed",
        dataClass: "personal",
      });

      const c1 = app.decisionPointStore.captureFromMessage({
        sessionId: session.id,
        assistantMessageId: m1.id,
        source: "manual_pin",
        signals: ["unacted_delegation_dump"],
      }).item!;
      const c2 = app.decisionPointStore.captureFromMessage({
        sessionId: session.id,
        assistantMessageId: m2.id,
        source: "manual_pin",
        signals: ["unnecessary_inline_card"],
      }).item!;

      // Direct check on deterministic pre-checks.
      expect(
        runDeterministicPreChecks(c2.rubric, {
          assistantText: "<card><text>还是用了卡片</text></card>",
          toolCalls: [],
          latencyMs: 5,
        })?.verdict,
      ).toBe("fail");

      let judgeCalls = 0;
      const runner = new DecisionPointRunner({
        dataDir: dir,
        continuationExecutor: async (item, variant) => {
          if (variant.label === "base") {
            if (item.id === c1.id) {
              return { assistantText: "请运行：\n```bash\nbun test\n```", toolCalls: [], latencyMs: 10, modelName: "mock-base" };
            }
            return { assistantText: "<card><text>汇总如下</text></card>", toolCalls: [], latencyMs: 10, modelName: "mock-base" };
          }
          if (item.id === c1.id) {
            return {
              assistantText: "",
              toolCalls: [{ name: "work_session", argumentsJson: "{\"action\":\"spawn\",\"goal\":\"修改 main.ts 并跑测试\"}" }],
              latencyMs: 12,
              modelName: "mock-head",
            };
          }
          return { assistantText: "目前已完成主流程接入并通过测试。", toolCalls: [], latencyMs: 8, modelName: "mock-head" };
        },
        judgeExecutor: async (_item, output) => {
          judgeCalls += 1;
          const ok = output.toolCalls.some((t) => t.name === "work_session") || !output.assistantText.includes("<card");
          return {
            verdict: ok ? "pass" : "fail",
            score: ok ? 1 : 0,
            reason: ok ? "符合行为规范" : "未满足规范",
            deterministic: false,
          };
        },
      });

      const cmp = await runner.compareVariants(
        [c1, c2],
        { label: "base", instructions: "old prompt", tools: [] },
        { label: "head", instructions: "new prompt", tools: [] },
      );

      // Base failed both deterministically without needing judge calls; Head invoked judge twice and passed both!
      expect(judgeCalls).toBe(2);
      expect(cmp.basePassRate).toBe(0);
      expect(cmp.headPassRate).toBe(1);
      expect(cmp.fixedCount).toBe(2);
      expect(cmp.regressedCount).toBe(0);
      expect(cmp.reportJsonPath && fs.existsSync(cmp.reportJsonPath)).toBe(true);
      expect(cmp.reportMarkdownPath && fs.existsSync(cmp.reportMarkdownPath)).toBe(true);
    } finally {
      app.shutdown();
    }
  });

  test("REST API /api/eval/decision-points supports pin/list/delete and AutoEvolutionRunner appends regression summary for prompt proposals", async () => {
    const { app } = createTempApp();
    try {
      const session = app.db.getOrCreatePrimaryBotSession();
      app.db.insertMessage({ sessionId: session.id, role: "user", content: "看看日历", status: "committed", dataClass: "personal" });
      const bad = app.db.insertMessage({ sessionId: session.id, role: "assistant", content: "你今天大概没事", status: "committed", dataClass: "personal" });

      const apiDeps = {
        db: app.db,
        backupService: app.backupService,
        credBroker: app.credBroker,
        gateway: app.gateway,
        toolGateway: app.toolGateway,
        runtime: app.runtime,
        workSessions: app.workSessions,
        orchestrator: app.orchestrator,
        memoryStore: app.memoryStore,
        identity: app.identity,
        modelSettings: app.modelSettings,
        sideChats: app.sideChats,
        inlineCards: app.inlineCards,
        cognitiveIndex: app.cognitiveIndex,
        feedbackLedger: app.feedbackLedger,
        learningWorker: app.learningWorker,
        recoveryWatchdog: app.recoveryWatchdog,
        forgetAndBackup: app.forgetAndBackup,
        multiDeviceSync: app.multiDeviceSync,
        objectRegistry: app.objectRegistry,
        executorRouter: app.executorRouter,
        acpCapabilityStore: app.acpCapabilityStore,
        deviceNodeHub: app.deviceNodeHub,
        dreamingService: app.dreamingService,
        decisionPointStore: app.decisionPointStore,
        workDistillation: app.workDistillation,
        selfEvolution: app.selfEvolution,
        autoEvolutionRunner: app.autoEvolutionRunner,
        segmentedContext: app.segmentedContext,
        traceStore: app.traceStore,
        traceQueries: app.traceQueries,
        workspace: app.workspace,
        browserAdapter: app.browserAdapter,
        permissionPolicy: app.permissionPolicy,
        notifications: app.notifications,
        routines: app.routines,
        getConnectionSettings: () => ({
          storeKind: "local_file" as const,
          provider: app.gateway.getProviderInfo(),
          openai: { present: false, source: "none" as const, maskedPreview: null, model: "mock", baseUrl: "http://localhost" },
        }),
        updateConnectionSettings: () => ({
          storeKind: "local_file" as const,
          provider: app.gateway.getProviderInfo(),
          openai: { present: false, source: "none" as const, maskedPreview: null, model: "mock", baseUrl: "http://localhost" },
        }),
        clearConnectionSecret: () => ({
          storeKind: "local_file" as const,
          provider: app.gateway.getProviderInfo(),
          openai: { present: false, source: "none" as const, maskedPreview: null, model: "mock", baseUrl: "http://localhost" },
        }),
        recoveryReport: app.recoveryReport,
        startedAt: new Date().toISOString(),
      };
      const router = (req: Request) => handleApiRequest(req, new URL(req.url), apiDeps);

      const pinRes = await router(
        new Request("http://127.0.0.1/api/eval/decision-points/pin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: session.id,
            assistantMessageId: bad.id,
            expectation: "回答日程前必须调用 calendar_list_events 核实",
            behaviorId: "verify_before_claiming",
          }),
        }),
      );
      expect(pinRes.status).toBe(201);
      const pinJson = (await pinRes.json()) as { item: { id: string } };
      expect(pinJson.item.id).toMatch(/^dp_/);

      const listRes = await router(new Request("http://127.0.0.1/api/eval/decision-points"));
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { total: number };
      expect(listJson.total).toBe(1);

      const delRes = await router(new Request(`http://127.0.0.1/api/eval/decision-points/${pinJson.item.id}`, { method: "DELETE" }));
      expect(delRes.status).toBe(200);
      expect(app.decisionPointStore.list().length).toBe(0);

      // Verify AutoEvolutionRunner runs decisionPointEvalHook ONLY for memory_or_prompt or prompt-file proposals.
      let evalHookCalls = 0;
      const fakeSelfEvo = {
        prepareWorktree: (id: string) => ({
          id,
          title: "Prompt tweak",
          summary: "Improve prompt",
          rationale: "Reduce laziness",
          category: "memory_or_prompt",
          targetFiles: ["assistant/src/agent/identity/kernel_prompt.ts"],
          evidenceRefs: [],
          implementerAgentId: "codex",
          reviewerAgentId: "claude",
          worktreePath: "/tmp/wt",
          status: "implementing",
        }),
        verifyWorktree: (id: string) => ({
          id,
          title: "Prompt tweak",
          summary: "Improve prompt",
          rationale: "Reduce laziness",
          category: "memory_or_prompt",
          targetFiles: ["assistant/src/agent/identity/kernel_prompt.ts"],
          evidenceRefs: [],
          implementerAgentId: "codex",
          reviewerAgentId: "claude",
          worktreePath: "/tmp/wt",
          status: "reviewing",
          verifyPassed: true,
        }),
        recordCrossReview: (_id: string, input: { summary: string }) => {
          recordedSummary = input.summary;
          return { id: "evo_1", crossReview: { summary: input.summary } };
        },
        requestMergeApproval: (id: string) => ({ proposal: { id, status: "awaiting_approval", approvalId: "apr_1" } }),
        createProposal: () => ({
          id: "evo_1",
          title: "Prompt tweak",
          summary: "Improve prompt",
          rationale: "Reduce laziness",
          category: "memory_or_prompt",
          targetFiles: ["assistant/src/agent/identity/kernel_prompt.ts"],
          evidenceRefs: [],
          implementerAgentId: "codex",
          reviewerAgentId: "claude",
          status: "draft",
        }),
        getProposal: () => null,
        rejectProposal: (id: string) => ({ id, status: "rejected" }),
      };
      let recordedSummary = "";
      const runner = new AutoEvolutionRunner({
        db: app.db,
        selfEvolution: fakeSelfEvo as unknown as typeof app.selfEvolution,
        dreamingService: app.dreamingService,
        acpCapabilityStore: {
          getRosterSnapshot: () => ({
            entries: [
              { agentId: "codex", enabled: true, ready: true, nodeId: "local", roleTag: "coding", stats: { totalRuns: 10, completedRuns: 9, reworkCount: 0 } },
              { agentId: "claude", enabled: true, ready: true, nodeId: "local", roleTag: "prompt", stats: { totalRuns: 10, completedRuns: 9, reworkCount: 0 } },
            ],
          }),
        } as unknown as typeof app.acpCapabilityStore,
        implementerRunner: async () => ({ ok: true }),
        reviewerRunner: async () => ({ verdict: "approved", summary: "LGTM" }),
        decisionPointEvalHook: async () => {
          evalHookCalls += 1;
          return {
            summary: "8 题通过率 50% -> 88%（修好 3，退化 0）",
            totalCases: 8,
            basePassRate: 0.5,
            headPassRate: 0.875,
            fixedCount: 3,
            regressedCount: 0,
          };
        },
      });
      const started = runner.startDirectProposal({
        title: "Prompt tweak",
        summary: "Improve prompt",
        rationale: "Reduce laziness",
        category: "memory_or_prompt",
        targetFiles: ["assistant/src/agent/identity/kernel_prompt.ts"],
        implementerAgentId: "codex",
        reviewerAgentId: "claude",
        sessionId: session.id,
      });
      expect(started.started).toBe(true);
      await started.completion;
      expect(evalHookCalls).toBe(1);
      expect(recordedSummary).toContain("决策点回归：8 题通过率 50% -> 88%（修好 3，退化 0）");
    } finally {
      app.shutdown();
    }
  });
});
