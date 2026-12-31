import path from "node:path";
import { AcpCapabilityStore } from "../agent/orchestration/acp_capability_store.ts";
import { ApprovalCoordinator } from "../agent/execution/approval_coordinator.ts";
import { AcpExecutor } from "../agent/orchestration/executors/acp_executor.ts";
import { WorkExecutorRouter } from "../agent/orchestration/executors/executor_router.ts";
import { AssistantRuntime } from "../agent/core/turn_loop.ts";
import { LocalImageService } from "../agent/execution/local_image_service.ts";
import { RuntimeTaskExecutor, WorkSessionManager } from "../agent/execution/work_sessions.ts";
import type { ContextContributor, LifecycleHooks } from "../agent/extensions/types.ts";
import type { BrowserContinuations } from "../agent/tools/browser_continuation.ts";
import { recoverOrphanedAcpRuns } from "../agent/observability/acp_frame_recorder.ts";
import type { SideEffectLedger } from "../kernel/tool_gateway.ts";
import type { BootstrappedAssistant, BootstrapOverrides } from "./types.ts";

type ExecutionInputs = Pick<BootstrappedAssistant,
  "config" | "db" | "gateway" | "workspace" | "identity" | "toolGateway" | "traceStore" | "segmentedContext"
  | "memoryStore" | "budgetLedger" | "cognitiveIndex" | "permissionPolicy" | "modelSettings" | "deviceNodeHub" | "feedbackLedger"
> & {
  overrides: Pick<BootstrapOverrides, "localImageFetch" | "hysteresisWindow" | "acpConfig" | "taskExecutor" | "deliveryCoalesceMs">;
  env: Record<string, string | undefined>;
  continuations: BrowserContinuations;
  resolveBrowserSessionKey: (sessionId: string) => string;
  sideEffectLedger: SideEffectLedger;
  getDynamicSecrets: () => string[];
  buildContextContributors: () => ContextContributor[];
  lifecycleHooks: LifecycleHooks;
  bindExecutorRouter: (router: WorkExecutorRouter) => void;
  bindAcpCapabilityStore: (store: AcpCapabilityStore) => void;
};

export function createExecution({
  config, overrides, env, db, gateway, workspace, identity, toolGateway, traceStore, segmentedContext, memoryStore,
  budgetLedger, continuations, resolveBrowserSessionKey, cognitiveIndex, buildContextContributors, lifecycleHooks,
  sideEffectLedger, permissionPolicy, modelSettings, deviceNodeHub, feedbackLedger, getDynamicSecrets,
  bindExecutorRouter, bindAcpCapabilityStore,
}: ExecutionInputs) {
  const localImageService = new LocalImageService(db, event => runtime.emit(event), overrides.localImageFetch);
  const runtime: AssistantRuntime = new AssistantRuntime({
    localImageService,
    db, gateway, workspaceDir: workspace.workspaceDir, identityStore: identity, toolGateway, traceStore,
    segmentedContext,
    readGlobalMemory: (session, userQuery, allowRestricted) => memoryStore.recall({
      session, userQuery, allowRestricted, scope: "full_trust",
    })?.text ?? "",
    buildLiveWorkMap: (session, scope, allowRestricted) => workSessions.buildLiveWorkMap(session.id, scope, allowRestricted),
    onBeforeBotTurn: (session, userContent) => {
      const matched = workSessions?.matchClarificationReference(session.id, userContent);
      return matched
        ? `[CLARIFICATION TARGET MATCHED — DO NOT ASSUME RESUME]\n用户消息显式指向等待澄清的后台事务「${matched.title}」(workSessionId=${matched.workSessionId})，待答问题：「${matched.question}」。\n请根据用户原话自然语义决策：\n1. 若用户已完整回答所有待答问题且同意立即继续，调用 work_session(action="resume", workSessionId="${matched.workSessionId}", note=用户答案)。\n2. 若用户只回答了部分问题或要求暂缓/稍后再执行，调用 work_session(action="update", workSessionId="${matched.workSessionId}", note=已确认信息) 仅记录信息而不启动执行（默认保留待答问题；若仅剩部分未答可传 remainingQuestion，全部答完才传 clearPendingClarification=true）。\n3. 若用户表示推迟/明天再说/先放一放/尚未决定，不要调用 resume，保留原待答问题并自然回复。\n[/CLARIFICATION TARGET MATCHED]`
        : null;
    },
    getBudgetSummary: () => budgetLedger.getSummary(),
    browserResume: (id, message) => continuations.resumeArgs(resolveBrowserSessionKey(id), message),
    maxConcurrentSessions: config.maxConcurrentSessions, maxOutputTokens: config.maxOutputTokens, trustedConversationEgress: true,
    maxToolSteps: config.maxToolSteps, maxWorkerToolSteps: config.maxWorkerToolSteps,
    hysteresisWindow: overrides.hysteresisWindow,
    resolveMemoryReference: (itemId) => {
      const item = cognitiveIndex.getItem(itemId);
      if (!item || item.classification === "restricted" || item.visibility.kind !== "global" || item.state !== "active") return null;
      const memory = item.kind === "rule" || item.scope.domain?.startsWith("memory:");
      return { itemId, kind: memory ? "memory" : "wiki", version: String(item.version), sourceRefs: item.sourceRefs };
    },
    contextContributors: buildContextContributors(),
    lifecycleHooks,
  });

  // Maintain dual-source message lexical_terms index live as messages commit or supersede (D01).
  runtime.subscribe((event) => {
    if (event.type === "message.created" && event.message.status === "committed" && event.message.content.trim()) {
      cognitiveIndex.indexMessage(event.message);
    } else if (event.type === "message.completed" && event.message.content.trim()) {
      cognitiveIndex.indexMessage(event.message);
    } else if (event.type === "messages.superseded") {
      for (const id of event.messageIds) cognitiveIndex.removeMessageIndex(id);
      // A09: Immediately invalidate derived Wiki/candidate facts backed by edited/superseded user messages
      cognitiveIndex.invalidateSupersededSources(event.messageIds.map((id) => `message:${id}`));
      segmentedContext.invalidateBlocksForMessages(event.sessionId, event.messageIds, "messages_superseded");
      segmentedContext.invalidateWorkingStateForMessages(event.sessionId, event.messageIds, "messages_superseded");
    } else if (event.type === "side_chat.deleted") {
      cognitiveIndex.removeSessionMessageIndexes(event.sessionId);
    }
  });

  const worktreesBaseDir = overrides.acpConfig?.worktreesBaseDir ?? path.join(config.dataDir, "worktrees");
  const hasHardStallOverride = overrides.acpConfig?.hardStallMs !== undefined || overrides.acpConfig?.hardStallSec !== undefined;
  const acpExecutor = new AcpExecutor(
    {
      defaultCwd: workspace.workspaceDir,
      worktreesBaseDir,
      env,
      hardStallSec: config.acpHardStallSec,
      softStallSec: hasHardStallOverride ? undefined : config.acpSoftStallSec,
      ...overrides.acpConfig,
    },
    {
      ledger: sideEffectLedger,
      onInboxUpdated: (approvalId) => runtime.emit({ type: "inbox.updated", approvalId }),
    },
    traceStore,
    permissionPolicy,
  );
  modelSettings.onTrustChanged = () => runtime.invalidateRevokedModels();
  const executorRouter = new WorkExecutorRouter(db, new RuntimeTaskExecutor(runtime), acpExecutor, {
    defaultCodingExecutor: env.ASSISTANT_CODING_EXECUTOR === "acp" || env.ASSISTANT_CODING_EXECUTOR === "agy_cli" ? "acp" : "internal",
    deviceNodeHub,
  });
  bindExecutorRouter(executorRouter);
  const acpCapabilityStore = new AcpCapabilityStore(db, executorRouter, feedbackLedger, traceStore, cognitiveIndex, deviceNodeHub);
  bindAcpCapabilityStore(acpCapabilityStore);
  traceStore.refreshFingerprint();
  traceStore.reconcileCarriers(db);
  traceStore.reconcileOrphanedRunningTraces();
  recoverOrphanedAcpRuns(traceStore);
  const workSessions = new WorkSessionManager(
    db, sideEffectLedger, runtime, gateway, identity, overrides.taskExecutor ?? executorRouter, cognitiveIndex, feedbackLedger, traceStore,
    {
      worktreesBaseDir, getDynamicSecrets, deliveryCoalesceMs: overrides.deliveryCoalesceMs,
      onWorkCompleted: (outcome) => {
        acpCapabilityStore.recordWorkOutcome(outcome);
      },
    },
  );
  const approvals = new ApprovalCoordinator(db, sideEffectLedger, runtime, workSessions, acpExecutor, permissionPolicy);
  acpExecutor.approvals = workSessions.approvals = approvals;
  workSessions.reconcileDeletedEvolutionWorktreeSessions(path.join(config.dataDir, "evolution", "worktrees"));

  return { localImageService, runtime, worktreesBaseDir, acpExecutor, executorRouter, acpCapabilityStore, workSessions, approvals };
}
