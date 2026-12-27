import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildStaticInstructions, collectDynamicTurnContext, createAcpRosterContextContributor,
} from "../src/agent/core/context_builder.ts";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { formatCrossWorkerHandoffBlock, WorkSessionManager } from "../src/agent/execution/work_sessions.ts";
import type { TaskExecutionRequest, TaskExecutionResult, TaskExecutor } from "../src/agent/extensions/types.ts";
import { IdentityStore } from "../src/agent/identity/identity_store.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import { KernelToolGateway, PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type {
  ModelProvider, ModelProviderRequest, ModelStreamChunk, WorkCompletionOutcome,
} from "../src/types.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCaptureProvider(requests: ModelProviderRequest[], reply = "ok"): ModelProvider {
  return {
    name: "mock-capture",
    model: "mock-model-1",
    isMock: true,
    async *stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
      requests.push(request);
      yield {
        type: "completed",
        text: reply,
        usage: { inputTokens: 20, cachedTokens: 10, outputTokens: 5, estimatedCostUsd: 0 },
      };
    },
  };
}

interface StubExecutionSpec extends TaskExecutionResult {
  branch?: string | null;
  agentId?: string | null;
  nodeId?: string | null;
}

class RecordingTaskExecutor implements TaskExecutor {
  public readonly name: string;
  public readonly budgetCapMode = "observable" as const;
  public readonly requests: TaskExecutionRequest[] = [];
  private readonly handler: (req: TaskExecutionRequest) => Promise<StubExecutionSpec>;

  constructor(name: string, handler: (req: TaskExecutionRequest) => Promise<StubExecutionSpec>) {
    this.name = name;
    this.handler = handler;
  }

  public resolveExecutionTarget(params: { profile?: "general" | "coding"; explicitExecutor?: string }) {
    const isExternal = Boolean(params.explicitExecutor && params.explicitExecutor !== "internal");
    return {
      executorName: isExternal ? this.name : "runtime_worker",
      budgetCapMode: isExternal ? ("observable" as const) : ("hard_cap" as const),
      isExternal,
    };
  }

  public async execute(request: TaskExecutionRequest): Promise<TaskExecutionResult> {
    this.requests.push(request);
    return this.handler(request);
  }
}

describe("Phase 1 — Cross-Worker Handoff, Node Routing & Dynamic ACP Roster", () => {
  test("cross-worker handoff injects bounded worktree/artifact/delivery brief into Worker B, audits work.handoff_created, and keeps raw tool logs out of main chat", async () => {
    const dataDir = makeTempDir("pa-phase1-handoff-");
    const migrationsDir = path.resolve(import.meta.dir, "../migrations");
    const requests: ModelProviderRequest[] = [];
    const provider = makeCaptureProvider(requests, "Companion summarized completion.");
    const db = new KernelDatabase({ dataDir, migrationsDir });
    try {
      const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1, researchDailyLimitUsd: 1 });
      const gateway = new KernelGateway({ db, budget, provider, maxOutputTokensCap: 2048 });
      const sideEffects = new SideEffectLedger(db);
      const toolGateway = new KernelToolGateway(db, new PermissionPolicyStore(db), sideEffects);
      const identity = new IdentityStore(db, sideEffects);
      const runtime = new AssistantRuntime({ db, gateway, identityStore: identity, toolGateway });
      const rawNoisyLog = "RAW_TOOL_STDOUT_NOISE_DO_NOT_LEAK_TO_CHAT_" + "X".repeat(300);

      let callCount = 0;
      const executor = new RecordingTaskExecutor("acp_executor", async (req) => {
        callCount += 1;
        if (callCount === 1) {
          return {
            outputText: "Implemented token bucket rate limiter in auth middleware.\n\n" + "DETAIL_LINE ".repeat(250),
            toolExecutions: [
              {
                id: "exec_raw_1",
                sessionId: req.workSession.id,
                messageId: null,
                toolName: "run_shell",
                args: { cmd: "bun test" },
                argsHash: "h1",
                idempotencyKey: null,
                permissionMode: "auto_allow",
                status: "completed",
                sideEffect: false,
                dataClass: "personal",
                result: { stdout: rawNoisyLog },
                errorText: null,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            ],
            aborted: false,
            worktreePath: "/tmp/wt/worker-a-impl",
            branch: "worktree/worker-a-rate-limit",
            changedFiles: ["assistant/src/auth/limiter.ts", "assistant/tests/limiter.test.ts"],
            diffSummary: "2 files changed, 142 insertions(+), 11 deletions(-)",
            agentId: "claude_code",
            nodeId: "local",
          };
        }
        return {
          outputText: "Code review complete: no regressions found.",
          toolExecutions: [],
          aborted: false,
          agentId: "codex",
          nodeId: req.targetDeviceId ?? "local",
        };
      });

      const outcomes: WorkCompletionOutcome[] = [];
      const workSessions = new WorkSessionManager(
        db, sideEffects, runtime, gateway, identity, executor, undefined, undefined, undefined,
        { onWorkCompleted: (outcome) => outcomes.push(outcome) },
      );
      const mainSession = db.getOrCreatePrimaryBotSession();

      // 1. Run Worker A (implementer)
      const workerA = workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Implement rate limiter",
        goal: "Add token bucket rate limiter to auth middleware.",
        profile: "coding",
        executor: "claude_code",
        acpAgentId: "claude_code",
        taskKind: "backend_refactor",
        fromCompanionTool: true,
      });
      await workerA.completion;
      await workSessions.flushPendingDeliveries();

      // Save an oversized second artifact to test strict bounded excerpts
      workSessions.saveArtifact({
        sessionId: workerA.workSession.id,
        title: "Huge Benchmark Output",
        kind: "markdown",
        content: "BENCH_DATA_".repeat(1500),
      });

      const detailA = workSessions.getWorkSessionDetail(workerA.workSession.id);
      expect(detailA.spec.worktreePath).toBe("/tmp/wt/worker-a-impl");
      expect(detailA.spec.worktreeBranch).toBe("worktree/worker-a-rate-limit");
      expect(detailA.spec.changedFiles).toEqual(["assistant/src/auth/limiter.ts", "assistant/tests/limiter.test.ts"]);
      expect(detailA.spec.nodeId).toBe("local");
      expect(detailA.spec.nodePolicy).toBe("local");

      // 2. Spawn Worker B (reviewer) with cross-worker handoff from Worker A
      const workerB = workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Review rate limiter",
        goal: "Adversarially review Worker A's changes for race conditions.",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        taskKind: "code_review",
        handoffFromWorkSessionId: workerA.workSession.id,
        nodeId: "mac-studio-1",
        nodePolicy: "pinned_node",
        fromCompanionTool: true,
      });
      await workerB.completion;
      await workSessions.flushPendingDeliveries();

      expect(executor.requests).toHaveLength(2);
      const reviewReq = executor.requests[1]!;
      expect(reviewReq.targetDeviceId).toBe("mac-studio-1");
      expect(reviewReq.prompt).toContain("[CROSS-WORKER HANDOFF]");
      expect(reviewReq.prompt).toContain(`sourceWorkSessionId: ${workerA.workSession.id}`);
      expect(reviewReq.prompt).toContain("sourceTitle: Implement rate limiter");
      expect(reviewReq.prompt).toContain("sourceAgentId: claude_code");
      expect(reviewReq.prompt).toContain("worktreePath: /tmp/wt/worker-a-impl");
      expect(reviewReq.prompt).toContain("branch: worktree/worker-a-rate-limit");
      expect(reviewReq.prompt).toContain("assistant/src/auth/limiter.ts");
      expect(reviewReq.prompt).toContain("2 files changed, 142 insertions(+), 11 deletions(-)");
      expect(reviewReq.prompt).toContain("Huge Benchmark Output");
      expect(reviewReq.prompt).toContain("[/CROSS-WORKER HANDOFF]");

      // Verify strict upper bound on handoff block size
      const detailB = workSessions.getWorkSessionDetail(workerB.workSession.id);
      expect(detailB.spec.handoffFromWorkSessionId).toBe(workerA.workSession.id);
      expect(detailB.spec.nodeId).toBe("mac-studio-1");
      expect(detailB.spec.nodePolicy).toBe("pinned_node");
      expect(detailB.spec.taskKind).toBe("code_review");
      expect(detailB.spec.handoffContext).toBeTruthy();
      const renderedBlock = formatCrossWorkerHandoffBlock(detailB.spec.handoffContext!);
      expect(renderedBlock.length).toBeLessThanOrEqual(4200);
      expect(renderedBlock.endsWith("[/CROSS-WORKER HANDOFF]")).toBe(true);

      // Verify audit event work.handoff_created
      const handoffEvents = db.listAuditEvents(50).filter((e) => e.eventType === "work.handoff_created");
      expect(handoffEvents).toHaveLength(1);
      expect(handoffEvents[0]!.sessionId).toBe(workerB.workSession.id);
      expect(handoffEvents[0]!.payload).toMatchObject({
        sourceWorkSessionId: workerA.workSession.id,
        targetWorkSessionId: workerB.workSession.id,
        sourceAgentId: "claude_code",
        targetAgentId: "codex",
        nodeId: "mac-studio-1",
        nodePolicy: "pinned_node",
        hasWorktree: true,
        changedFileCount: 2,
      });

      // Verify Companion main chat never receives raw tool logs
      const mainMessages = db.listMessages(mainSession.id);
      for (const msg of mainMessages) {
        expect(msg.content).not.toContain(rawNoisyLog);
      }

      // Verify onWorkCompleted fired accurately for both workers
      expect(outcomes).toHaveLength(2);
      expect(outcomes[0]).toMatchObject({
        workSessionId: workerA.workSession.id,
        status: "completed",
        executor: "acp_executor",
        agentId: "claude_code",
        nodeId: "local",
        taskKind: "backend_refactor",
        errorText: null,
      });
      expect(outcomes[1]).toMatchObject({
        workSessionId: workerB.workSession.id,
        status: "completed",
        executor: "acp_executor",
        agentId: "codex",
        nodeId: "mac-studio-1",
        taskKind: "code_review",
        errorText: null,
      });
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("cross-worker handoff rejects missing source, cross-visibility side chats, restricted leaks, and redacts inline secrets", async () => {
    const dataDir = makeTempDir("pa-phase1-handoff-guard-");
    const migrationsDir = path.resolve(import.meta.dir, "../migrations");
    const requests: ModelProviderRequest[] = [];
    const provider = makeCaptureProvider(requests, "ok");
    const db = new KernelDatabase({ dataDir, migrationsDir });
    try {
      const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1, researchDailyLimitUsd: 1 });
      const gateway = new KernelGateway({ db, budget, provider, maxOutputTokensCap: 2048 });
      const sideEffects = new SideEffectLedger(db);
      const toolGateway = new KernelToolGateway(db, new PermissionPolicyStore(db), sideEffects);
      const identity = new IdentityStore(db, sideEffects);
      const runtime = new AssistantRuntime({ db, gateway, identityStore: identity, toolGateway });
      const executor = new RecordingTaskExecutor("acp_executor", async () => ({
        outputText: "done",
        toolExecutions: [],
        aborted: false,
      }));
      const workSessions = new WorkSessionManager(db, sideEffects, runtime, gateway, identity, executor);
      const mainSession = db.getOrCreatePrimaryBotSession();
      const sideSession = db.createSession({ kind: "bot", title: "Private Side Chat", channel: "web_sidechat", parentSessionId: mainSession.id });
      const otherBotSession = db.createSession({ kind: "bot", title: "Second Bot Chat", channel: "native" });

      // 1. Missing source ID
      expect(() => workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Bad handoff",
        goal: "Review missing",
        handoffFromWorkSessionId: "sess_does_not_exist",
      })).toThrow(/not found/i);

      // 2. Non-work session ID
      expect(() => workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Non-work handoff",
        goal: "Review bot chat",
        handoffFromWorkSessionId: mainSession.id,
      })).toThrow(/not found/i);

      // 3. Cross-visibility: side-chat worker cannot be handed off into main chat
      const sideWorker = workSessions.spawnWorkSession({
        parentSessionId: sideSession.id,
        title: "Side worker",
        goal: "Draft private ideas",
        executor: "internal",
        fromCompanionTool: true,
      });
      await sideWorker.completion;

      expect(() => workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Main tries to read side worker",
        goal: "Steal side chat work",
        handoffFromWorkSessionId: sideWorker.workSession.id,
        executor: "internal",
      })).toThrow(/cross-visibility/i);

      // 4. Cross-visibility: main worker cannot be handed off into a side chat or different bot session
      const mainWorker = workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Main worker",
        goal: "Main chat work",
        executor: "internal",
        fromCompanionTool: true,
      });
      await mainWorker.completion;

      expect(() => workSessions.spawnWorkSession({
        parentSessionId: sideSession.id,
        title: "Side reads main",
        goal: "Cross-read",
        handoffFromWorkSessionId: mainWorker.workSession.id,
        executor: "internal",
      })).toThrow(/cross-visibility/i);

      expect(() => workSessions.spawnWorkSession({
        parentSessionId: otherBotSession.id,
        title: "Other bot reads main",
        goal: "Cross-read",
        handoffFromWorkSessionId: mainWorker.workSession.id,
        executor: "internal",
      })).toThrow(/cross-visibility/i);

      // 5. Restricted source work session cannot be handed off without explicit restricted opt-in or to external executor
      const restrictedWorker = db.createSession({
        kind: "work",
        title: "受限事务",
        channel: "work",
        dataClass: "restricted",
        parentSessionId: mainSession.id,
        taskSpecJson: JSON.stringify({ goal: "Private tax analysis", parentSessionId: mainSession.id, pendingUpdates: [] }),
      });

      expect(() => workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Unauthorized handoff",
        goal: "Summarize tax",
        handoffFromWorkSessionId: restrictedWorker.id,
        executor: "internal",
      })).toThrow(/restricted/i);

      expect(() => workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "External restricted handoff",
        goal: "Summarize tax",
        handoffFromWorkSessionId: restrictedWorker.id,
        executor: "codex",
        allowRestrictedModelEgress: true,
      })).toThrow(/external executor/i);

      // 5b. Regression: acpAgentId-without-executor MUST still resolve as external (no V05 / C08 bypass!)
      expect(() => workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Implicit acpAgentId restricted handoff",
        goal: "Summarize tax via codex without explicit executor",
        handoffFromWorkSessionId: restrictedWorker.id,
        acpAgentId: "codex",
        allowRestrictedModelEgress: true,
      })).toThrow(/external executor/i);

      expect(() => workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Implicit acpAgentId hard budget",
        goal: "Enforce hard budget rejection",
        acpAgentId: "codex",
        hardBudget: true,
      })).toThrow(/hard_cap/i);

      // 6. Secret pattern inside source artifact gets redacted before entering Worker B brief
      workSessions.saveArtifact({
        sessionId: mainWorker.workSession.id,
        title: "Config Note",
        kind: "markdown",
        content: "Accidental key sk-proj-1234567890abcdef1234567890abcdef in notes",
      });
      const safeFollower = workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Inspect config",
        goal: "Inspect artifact safely",
        handoffFromWorkSessionId: mainWorker.workSession.id,
        executor: "codex",
        fromCompanionTool: true,
      });
      await safeFollower.completion;
      await workSessions.flushPendingDeliveries();
      const lastReq = executor.requests.at(-1)!;
      expect(lastReq.prompt).toContain("[redacted sensitive content]");
      expect(lastReq.prompt).not.toContain("sk-proj-1234567890abcdef1234567890abcdef");

      // 7. public_only caller cannot hand off non-public work session
      expect(() => workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Public caller reads personal worker",
        goal: "Should be denied",
        handoffFromWorkSessionId: mainWorker.workSession.id,
        callerScope: "public_only",
        executor: "internal",
      })).toThrow(/public_only/i);

      // 8. P1-3: owned main-chat or side-chat worker can NEVER be detached via parentSessionId: null
      expect(() => workSessions.spawnWorkSession({
        parentSessionId: null,
        title: "Orphan detach from main worker",
        goal: "Bypass A06 via null parent",
        handoffFromWorkSessionId: mainWorker.workSession.id,
        executor: "internal",
      })).toThrow(/cross-visibility/i);

      expect(() => workSessions.spawnWorkSession({
        parentSessionId: null,
        title: "Orphan detach from side worker",
        goal: "Bypass A06 via null parent",
        handoffFromWorkSessionId: sideWorker.workSession.id,
        executor: "internal",
      })).toThrow(/cross-visibility/i);
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("work_session tool exposes 'pi', handoffFromWorkSessionId, nodeId, nodePolicy and reports failure outcomes via onWorkCompleted", async () => {
    const dataDir = makeTempDir("pa-phase1-tool-");
    const migrationsDir = path.resolve(import.meta.dir, "../migrations");
    const requests: ModelProviderRequest[] = [];
    const provider = makeCaptureProvider(requests, "ok");
    const db = new KernelDatabase({ dataDir, migrationsDir });
    try {
      const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1, researchDailyLimitUsd: 1 });
      const gateway = new KernelGateway({ db, budget, provider, maxOutputTokensCap: 2048 });
      const sideEffects = new SideEffectLedger(db);
      const toolGateway = new KernelToolGateway(db, new PermissionPolicyStore(db), sideEffects);
      const identity = new IdentityStore(db, sideEffects);
      const runtime = new AssistantRuntime({ db, gateway, identityStore: identity, toolGateway });
      const executor = new RecordingTaskExecutor("acp_executor", async () => ({
        outputText: "",
        toolExecutions: [],
        aborted: false,
        error: "pi process timed out",
        agentId: "pi",
      }));
      const outcomes: WorkCompletionOutcome[] = [];
      const firstOutcome = Promise.withResolvers<WorkCompletionOutcome>();
      const workSessions = new WorkSessionManager(
        db, sideEffects, runtime, gateway, identity, executor, undefined, undefined, undefined,
        {
          onWorkCompleted: (o) => {
            outcomes.push(o);
            firstOutcome.resolve(o);
          },
        },
      );

      const tools = workSessions.createTools();
      const wsTool = tools.find((t) => t.descriptor.name === "work_session")!;
      expect(wsTool).toBeTruthy();
      expect(wsTool.descriptor.parameters.properties.executor?.enum).toContain("pi");
      expect(wsTool.descriptor.parameters.properties.acpAgentId?.enum).toContain("pi");
      expect(wsTool.descriptor.parameters.properties.handoffFromWorkSessionId).toBeTruthy();
      expect(wsTool.descriptor.parameters.properties.nodeId).toBeTruthy();
      expect(wsTool.descriptor.parameters.properties.nodePolicy?.enum).toEqual(["local", "any_online", "pinned_node"]);

      const mainSession = db.getOrCreatePrimaryBotSession();
      const toolRes = await wsTool.execute(
        {
          action: "spawn",
          title: "Fast prototype with pi",
          goal: "Try quick spike",
          profile: "coding",
          executor: "pi",
          acpAgentId: "pi",
          taskKind: "quick_fix",
          nodeId: "local",
          nodePolicy: "any_online",
        },
        {
          sessionId: mainSession.id,
          idempotencyKey: "test-pi-spawn-1",
          channelDataScope: "full_trust",
          contextDataClass: "personal",
        },
      );
      const out = toolRes.output as { workSessionId: string; nodeId: string; nodePolicy: string };
      expect(out.nodeId).toBe("local");
      expect(out.nodePolicy).toBe("any_online");

      const recorded = await firstOutcome.promise;
      expect(outcomes.length).toBeGreaterThanOrEqual(1);
      expect(recorded).toMatchObject({
        workSessionId: out.workSessionId,
        status: "failed",
        executor: "acp_executor",
        agentId: "pi",
        nodeId: "local",
        taskKind: "quick_fix",
        errorText: expect.stringContaining("执行超时"),
      });
      const notice = workSessions.getWorkSessionDetail(out.workSessionId).spec.lastOutcome?.notice;
      expect(workSessions.diagnostics.readForWork(out.workSessionId, notice!.diagnosticId!)?.errorMessage).toBe("pi process timed out");

      // Regression: non-error pause (e.g., max_tokens / exhaustedSteps) emits status="paused" and errorText=null
      const pausedExecutor = new RecordingTaskExecutor("acp_orchestrator", async () => ({
        outputText: "Partial draft...",
        toolExecutions: [],
        aborted: false,
        exhaustedSteps: true,
        pauseDetail: "max_tokens reached; paused for resume",
        agentId: "codex",
      }));
      const pausedOutcome = Promise.withResolvers<WorkCompletionOutcome>();
      workSessions.setTaskExecutor(pausedExecutor);
      workSessions.setOnWorkCompleted((o) => pausedOutcome.resolve(o));
      const pausedRun = workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Paused without error",
        goal: "Draft long spec",
        acpAgentId: "codex",
        taskKind: "architecture_plan",
        fromCompanionTool: true,
      });
      await pausedRun.completion;
      await workSessions.flushPendingDeliveries();
      const pausedRec = await pausedOutcome.promise;
      expect(pausedRec).toMatchObject({
        workSessionId: pausedRun.workSession.id,
        status: "paused",
        executor: "acp_orchestrator",
        agentId: "codex",
        nodeId: "local",
        taskKind: "architecture_plan",
        errorText: null,
      });
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("dynamic [AVAILABLE ACP ROSTER] injects into [TURN CONTEXT] without mutating static system prompt prefix and omits when empty", async () => {
    const dataDir = makeTempDir("pa-phase1-roster-ctx-");
    const migrationsDir = path.resolve(import.meta.dir, "../migrations");
    const db = new KernelDatabase({ dataDir, migrationsDir });
    try {
      const sideEffects = new SideEffectLedger(db);
      const identity = new IdentityStore(db, sideEffects);
      const botSession = db.createSession({ kind: "bot", title: "Main" });
      const workSession = db.createSession({ kind: "work", title: "Worker" });
      const userMsg = db.insertMessage({ sessionId: botSession.id, role: "user", content: "Refactor auth", status: "committed", dataClass: "personal" });

      // 1. Direct collectDynamicTurnContext: omitted when empty
      const emptyDyn = collectDynamicTurnContext({
        db,
        session: botSession,
        userMessage: userMsg,
        scope: "full_trust",
        getAcpRosterText: () => "",
        contextContributors: [],
      });
      expect(emptyDyn.blocks).toEqual([]);
      expect(emptyDyn.dynamicBlocks).toEqual([]);

      // 2. Direct collectDynamicTurnContext: present when non-empty for bot session
      const rosterText = "[AVAILABLE ACP ROSTER]\n- claude_code (local, ready, v0.118.1, role=backend_refactor, 10/10 ok)\n- codex (local, ready, v2.16.1, role=strict_review, 5/5 ok)\n[/AVAILABLE ACP ROSTER]";
      const popDyn = collectDynamicTurnContext({
        db,
        session: botSession,
        userMessage: userMsg,
        scope: "full_trust",
        getAcpRosterText: () => rosterText,
        contextContributors: [],
      });
      expect(popDyn.blocks).toEqual([rosterText]);
      expect(popDyn.dynamicBlocks).toMatchObject([{ name: "acp_roster", dataClass: "public", included: true }]);

      // 3. Omitted for work sessions and public_only scope
      const workDyn = collectDynamicTurnContext({
        db,
        session: workSession,
        userMessage: userMsg,
        scope: "full_trust",
        acpRosterText: rosterText,
        contextContributors: [],
      });
      expect(workDyn.blocks).toEqual([]);

      const publicDyn = collectDynamicTurnContext({
        db,
        session: botSession,
        userMessage: userMsg,
        scope: "public_only",
        acpRosterText: rosterText,
        contextContributors: [],
      });
      expect(publicDyn.blocks).toEqual([]);

      // 4. End-to-end AssistantRuntime with createAcpRosterContextContributor: static system prompt prefix stays invariant!
      const requests: ModelProviderRequest[] = [];
      let currentRoster = "";
      const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1, researchDailyLimitUsd: 1 });
      const gateway = new KernelGateway({ db, budget, provider: makeCaptureProvider(requests, "noted"), maxOutputTokensCap: 2048 });
      const runtime = new AssistantRuntime({
        db,
        gateway,
        identityStore: identity,
        contextContributors: [createAcpRosterContextContributor(() => currentRoster)],
      });

      const staticBaseline = buildStaticInstructions({ identityStore: identity, dataDir, sessionKind: "bot", scope: "full_trust" }).instructions;

      // Turn 1: empty roster -> no [TURN CONTEXT] wrapper at all (only immutable user timestamp/id header)
      await runtime.sendMessage({ sessionId: botSession.id, content: "Hello" }).completion;
      expect(requests[0]!.instructions).toBe(staticBaseline);
      expect(requests[0]!.messages.at(-1)!.content).not.toContain("[TURN CONTEXT");
      expect(requests[0]!.messages.at(-1)!.content).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} \| id=msg_[^\]]+\]\nHello$/);

      // Turn 2: non-empty roster -> injected strictly inside [TURN CONTEXT], static instructions unchanged!
      currentRoster = rosterText;
      await runtime.sendMessage({ sessionId: botSession.id, content: "Pick an agent to review" }).completion;
      expect(requests[1]!.instructions).toBe(staticBaseline);
      expect(requests[1]!.instructions).not.toContain("AVAILABLE ACP ROSTER");
      const turn2UserContent = requests[1]!.messages.at(-1)!.content;
      expect(turn2UserContent).toContain("[TURN CONTEXT — dynamic per-turn recall, not system policy]");
      expect(turn2UserContent).toContain("[AVAILABLE ACP ROSTER]");
      expect(turn2UserContent).toContain("claude_code");
      expect(turn2UserContent).toContain("Pick an agent to review");
      // Persisted user message stays clean
      expect(db.listMessages(botSession.id).filter((m) => m.role === "user").at(-1)?.content).toBe("Pick an agent to review");
      // Prompt cache prefix drift stays null across turns!
      expect(db.listTurnTraces(10, botSession.id).map((t) => t.metadata.cachePrefixDrift)).toEqual([null, null]);
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("POST /api/work/spawn accepts pi, handoffFromWorkSessionId, nodeId, nodePolicy, taskKind and rejects invalid nodePolicy", async () => {
    const dataDir = makeTempDir("pa-phase1-spawn-route-");
    const secretStore = new LocalFileSecretStore(dataDir);
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const captured: TaskExecutionRequest[] = [];
    const stubExecutor = new RecordingTaskExecutor("acp_executor", async (req) => {
      captured.push(req);
      return {
        outputText: `Executed ${req.workSession.title}`,
        toolExecutions: [],
        aborted: false,
        worktreePath: "/tmp/wt/route-a",
        branch: "wt/route-a",
        changedFiles: ["src/demo.ts"],
        agentId: req.agentId ?? "pi",
      };
    });
    const app = bootstrapAssistant(config, {
      secretStore,
      taskExecutor: stubExecutor,
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });
    try {
      const base = app.server.url.toString().replace(/\/$/, "");
      const mainSession = app.db.getOrCreatePrimaryBotSession();

      // Reject invalid nodePolicy
      const badRes = await fetch(`${base}/api/work/spawn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentSessionId: mainSession.id,
          title: "Bad Policy",
          goal: "Should fail",
          nodePolicy: "invalid_policy",
        }),
      });
      expect(badRes.status).toBe(400);

      // Reject missing handoffFromWorkSessionId with 400
      const missingHandoffRes = await fetch(`${base}/api/work/spawn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentSessionId: mainSession.id,
          title: "Missing Handoff",
          goal: "Should fail",
          handoffFromWorkSessionId: "sess_nonexistent_source",
        }),
      });
      expect(missingHandoffRes.status).toBe(400);

      // P1-3: Reject REST handoff when parentSessionId is omitted or blank
      const orphanHandoffRes = await fetch(`${base}/api/work/spawn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Orphan Handoff",
          goal: "Must require parentSessionId",
          handoffFromWorkSessionId: "sess_any_source",
        }),
      });
      expect(orphanHandoffRes.status).toBe(400);
      expect(((await orphanHandoffRes.json()) as { error: string }).error).toContain("parentSessionId is required");

      // Spawn Worker A using "pi"
      const spawnA = await fetch(`${base}/api/work/spawn?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentSessionId: mainSession.id,
          title: "Pi Spike",
          goal: "Write demo module",
          profile: "coding",
          executor: "pi",
          acpAgentId: "pi",
          taskKind: "quick_fix",
          nodeId: "local",
          nodePolicy: "local",
        }),
      });
      expect(spawnA.status).toBe(201);
      const bodyA = (await spawnA.json()) as { detail: { session: { id: string }; spec: { executor?: string; acpAgentId?: string; nodeId?: string; nodePolicy?: string; taskKind?: string } } };
      expect(bodyA.detail.spec.executor).toBe("pi");
      expect(bodyA.detail.spec.acpAgentId).toBe("pi");
      expect(bodyA.detail.spec.nodeId).toBe("local");
      expect(bodyA.detail.spec.nodePolicy).toBe("local");
      expect(bodyA.detail.spec.taskKind).toBe("quick_fix");

      // Spawn Worker B with handoffFromWorkSessionId via REST
      const spawnB = await fetch(`${base}/api/work/spawn?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentSessionId: mainSession.id,
          title: "Review Pi Spike",
          goal: "Verify demo module",
          profile: "coding",
          executor: "codex",
          acpAgentId: "codex",
          taskKind: "code_review",
          handoffFromWorkSessionId: bodyA.detail.session.id,
          nodeId: "mac-mini-home",
          nodePolicy: "pinned_node",
        }),
      });
      expect(spawnB.status).toBe(201);
      const bodyB = (await spawnB.json()) as { detail: { spec: { handoffFromWorkSessionId?: string; nodeId?: string; nodePolicy?: string } } };
      expect(bodyB.detail.spec.handoffFromWorkSessionId).toBe(bodyA.detail.session.id);
      expect(bodyB.detail.spec.nodeId).toBe("mac-mini-home");
      expect(bodyB.detail.spec.nodePolicy).toBe("pinned_node");
      expect(captured[1]!.prompt).toContain("[CROSS-WORKER HANDOFF]");
      expect(captured[1]!.prompt).toContain("/tmp/wt/route-a");
      expect(captured[1]!.prompt).toContain("src/demo.ts");
    } finally {
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("REST /api/executors/roster, /api/executors/capabilities/refresh, /api/settings/executors/profiles/:agentId & main.ts wiring work end-to-end", async () => {
    const dataDir = makeTempDir("pa-phase1-rest-roster-");
    const mockBinDir = makeTempDir("pa-phase1-mock-bin-");
    const secretStore = new LocalFileSecretStore(dataDir);
    const mockCodexBin = path.join(mockBinDir, "mock-codex-acp");
    fs.writeFileSync(mockCodexBin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "mock-codex-acp 9.1.0"; exit 0; fi\nexit 0\n`, { mode: 0o755 });
    const mockPiBin = path.join(mockBinDir, "mock-pi-acp");
    fs.writeFileSync(mockPiBin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "mock-pi-acp 1.2.3"; exit 0; fi\nexit 0\n`, { mode: 0o755 });

    const requests: ModelProviderRequest[] = [];
    const provider = makeCaptureProvider(requests, "Companion reply");
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const stubExecutor = new RecordingTaskExecutor("acp_orchestrator", async (req) => ({
      outputText: `Completed ${req.workSession.title}`,
      toolExecutions: [],
      aborted: false,
      agentId: req.agentId ?? "codex",
      nodeId: req.targetDeviceId ?? "local",
    }));

    const app = bootstrapAssistant(config, {
      secretStore,
      provider,
      taskExecutor: stubExecutor,
      env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1" },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });
    try {
      const base = app.server.url.toString().replace(/\/$/, "");
      expect(app.acpCapabilityStore).toBeTruthy();

      // 1. Initial GET /api/executors/roster returns all 6 presets including "pi"
      const initialRosterRes = await fetch(`${base}/api/executors/roster`);
      expect(initialRosterRes.status).toBe(200);
      const initialRoster = (await initialRosterRes.json()) as {
        readyCount: number;
        entries: Array<{ agentId: string; nodeId: string; roleTag: string; ready: boolean; version: string | null; stats: { totalRuns: number; completedRuns: number; byTaskKind: Record<string, { totalRuns: number }> } }>;
      };
      expect(initialRoster.entries.map((e) => e.agentId)).toContain("pi");
      expect(initialRoster.entries.map((e) => e.agentId)).toContain("codex");
      expect(initialRoster.readyCount).toBe(0);

      // Turn 1 before refresh: no ready agents -> static prompt baseline & no [AVAILABLE ACP ROSTER]
      const primary = app.db.getOrCreatePrimaryBotSession();
      await app.runtime.sendMessage({ sessionId: primary.id, content: "Before probe" }).completion;
      const staticInstructionsBefore = requests[0]!.instructions;
      expect(staticInstructionsBefore).not.toContain("AVAILABLE ACP ROSTER");
      expect(requests[0]!.messages.at(-1)!.content).not.toContain("AVAILABLE ACP ROSTER");

      // 2. PUT /api/settings/executors/profiles/:agentId updates codex & pi profiles and rejects unknown agentId
      const badProfileRes = await fetch(`${base}/api/settings/executors/profiles/nonexistent_agent`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roleTag: "invalid" }),
      });
      expect(badProfileRes.status).toBe(400);

      const updateCodexRes = await fetch(`${base}/api/settings/executors/profiles/codex`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          binaryPath: mockCodexBin,
          roleTag: "strict_review",
          model: "gpt-5-codex",
          nodeId: "local",
        }),
      });
      expect(updateCodexRes.status).toBe(200);
      const codexSnap = (await updateCodexRes.json()) as { settings: { acpProfiles: Record<string, { binaryPath: string; roleTag: string; model: string }> } };
      expect(codexSnap.settings.acpProfiles.codex!.binaryPath).toBe(mockCodexBin);
      expect(codexSnap.settings.acpProfiles.codex!.roleTag).toBe("strict_review");
      expect(codexSnap.settings.acpProfiles.codex!.model).toBe("gpt-5-codex");

      const updatePiRes = await fetch(`${base}/api/settings/executors/profiles/pi`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          binaryPath: mockPiBin,
          roleTag: "fast_iteration",
          nodeId: "local",
        }),
      });
      expect(updatePiRes.status).toBe(200);

      // 3. POST /api/executors/capabilities/refresh probes configured mock CLIs and marks them ready
      const refreshRes = await fetch(`${base}/api/executors/capabilities/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ writeWiki: false }),
      });
      expect(refreshRes.status).toBe(200);
      const refreshed = (await refreshRes.json()) as {
        readyCount: number;
        entries: Array<{ agentId: string; ready: boolean; version: string | null; available: boolean }>;
      };
      expect(refreshed.readyCount).toBeGreaterThanOrEqual(2);
      const codexCard = refreshed.entries.find((e) => e.agentId === "codex")!;
      expect(codexCard.available).toBe(true);
      expect(codexCard.ready).toBe(true);
      expect(codexCard.version).toBe("mock-codex-acp 9.1.0");
      const piCard = refreshed.entries.find((e) => e.agentId === "pi")!;
      expect(piCard.available).toBe(true);
      expect(piCard.ready).toBe(true);
      expect(piCard.version).toBe("mock-pi-acp 1.2.3");

      // 4. Spawn & complete a codex work session -> main.ts onWorkCompleted wires into acpCapabilityStore!
      const spawnRes = await fetch(`${base}/api/work/spawn?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentSessionId: primary.id,
          title: "Codex Audit",
          goal: "Audit router endpoints",
          profile: "coding",
          executor: "codex",
          acpAgentId: "codex",
          taskKind: "code_review",
          nodeId: "local",
          nodePolicy: "local",
        }),
      });
      expect(spawnRes.status).toBe(201);

      const afterWorkRosterRes = await fetch(`${base}/api/executors/roster`);
      expect(afterWorkRosterRes.status).toBe(200);
      const afterWorkRoster = (await afterWorkRosterRes.json()) as {
        entries: Array<{ agentId: string; stats: { totalRuns: number; completedRuns: number; byTaskKind: Record<string, { totalRuns: number; completedRuns: number }> } }>;
      };
      const codexStats = afterWorkRoster.entries.find((e) => e.agentId === "codex")!.stats;
      expect(codexStats.totalRuns).toBeGreaterThanOrEqual(1);
      expect(codexStats.completedRuns).toBeGreaterThanOrEqual(1);
      expect(codexStats.byTaskKind.code_review?.completedRuns).toBeGreaterThanOrEqual(1);

      // 5. Turn 2 after refresh: Companion receives [AVAILABLE ACP ROSTER] inside [TURN CONTEXT] while static instructions stay identical!
      const reqCountBeforeTurn2 = requests.length;
      await app.runtime.sendMessage({ sessionId: primary.id, content: "Which coding agents are ready?" }).completion;
      const turn2Req = requests[reqCountBeforeTurn2]!;
      expect(turn2Req.instructions).toBe(staticInstructionsBefore);
      expect(turn2Req.instructions).not.toContain("AVAILABLE ACP ROSTER");
      const turn2User = turn2Req.messages.at(-1)!.content;
      expect(turn2User).toContain("[TURN CONTEXT — dynamic per-turn recall, not system policy]");
      expect(turn2User).toContain("[AVAILABLE ACP ROSTER]");
      expect(turn2User).toContain("codex");
      expect(turn2User).toContain("pi");
      expect(turn2User).toContain("Which coding agents are ready?");

      // 6. REST validation checks for P1-2 (customArgs secrets) and P2-2 (strict booleans)
      const badBoolRes = await fetch(`${base}/api/settings/executors/profiles/codex`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: "false" }),
      });
      expect(badBoolRes.status).toBe(400);

      const badSecretRes = await fetch(`${base}/api/settings/executors/profiles/codex`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customArgs: "--api-key sk-proj-1234567890abcdef1234567890" }),
      });
      expect(badSecretRes.status).toBe(400);

      // 7. REST P1-1 check: disabling codex via PUT /api/settings/executors/profiles/codex blocks POST /api/work/spawn with 400
      app.workSessions.setTaskExecutor(app.executorRouter);
      const disableCodexRes = await fetch(`${base}/api/settings/executors/profiles/codex`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableCodexRes.status).toBe(200);

      const spawnDisabledByExecutor = await fetch(`${base}/api/work/spawn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentSessionId: primary.id,
          title: "Disabled Codex Exec",
          goal: "Should fail 400",
          profile: "coding",
          executor: "codex",
        }),
      });
      expect(spawnDisabledByExecutor.status).toBe(400);
      expect(((await spawnDisabledByExecutor.json()) as { error: string }).error).toContain("ACP agent 'codex' is disabled");

      const spawnDisabledByAgentId = await fetch(`${base}/api/work/spawn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentSessionId: primary.id,
          title: "Disabled Codex AgentId",
          goal: "Should fail 400",
          profile: "coding",
          acpAgentId: "codex",
        }),
      });
      expect(spawnDisabledByAgentId.status).toBe(400);
      expect(((await spawnDisabledByAgentId.json()) as { error: string }).error).toContain("ACP agent 'codex' is disabled");
    } finally {
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(mockBinDir, { recursive: true, force: true });
    }
  });

  test("P2-3: keeps work_attempts, session status, pauseReason, and capability scoreboard consistent when executor.execute() throws", async () => {
    const dataDir = makeTempDir("pa-phase1-throw-state-");
    const secretStore = new LocalFileSecretStore(dataDir);
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const throwingExecutor = new RecordingTaskExecutor("acp_orchestrator", async () => {
      throw new Error("adapter crashed before returning result");
    });

    const app = bootstrapAssistant(config, {
      secretStore,
      taskExecutor: throwingExecutor,
      env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1" },
      disableBackgroundTimers: true,
      disableHttpServer: true,
    });

    try {
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const { workSession, completion } = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Throwing ACP Job",
        goal: "Verify atomic failure cleanup",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        taskKind: "code_review",
        fromCompanionTool: true,
      });

      await expect(completion).rejects.toThrow("adapter crashed before returning result");

      // work_attempts must be cleanly closed via ExecutionOutcome reducer (failed, not left running)
      const attempts = app.db.listWorkAttempts(workSession.id);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.status).toBe("failed");
      expect(attempts[0]!.finishedAt).toBeTruthy();
      expect(attempts[0]!.errorText).toContain("任务执行失败");

      // session must transition out of 'active' to 'paused' with pauseReason recorded
      const refreshedSession = app.db.getSession(workSession.id)!;
      expect(refreshedSession.status).toBe("paused");
      const detail = app.workSessions.getWorkSessionDetail(workSession.id);
      expect(detail.spec.pauseReason).toBe(attempts[0]!.errorText!);
      expect(detail.spec.lastOutcome?.notice?.code).toBe("work_attempt_exception");
      expect(app.workSessions.diagnostics.readForWork(workSession.id, detail.spec.lastOutcome!.notice!.diagnosticId!))
        .toMatchObject({ errorMessage: "adapter crashed before returning result" });

      // Capability scoreboard records exactly 1 failed run (zero double-counting!)
      const roster = app.acpCapabilityStore!.getRosterSnapshot();
      const codexStats = roster.entries.find((e) => e.agentId === "codex")!.stats;
      expect(codexStats.totalRuns).toBe(1);
      expect(codexStats.failedRuns).toBe(1);
      expect(codexStats.pausedRuns).toBe(0);
      expect(codexStats.byTaskKind.code_review?.failedRuns).toBe(1);
    } finally {
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
