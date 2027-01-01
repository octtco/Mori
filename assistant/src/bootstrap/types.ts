import type { DecisionPointStore } from "../agent/eval/decision_point_store.ts";
import type { AcpCapabilityStore } from "../agent/orchestration/acp_capability_store.ts";
import type { CompanionOrchestrator } from "../agent/orchestration/companion_orchestrator.ts";
import type { DeviceNodeHub, DeviceNodeHubOptions } from "../agent/orchestration/device_node_hub.ts";
import type { DreamingAuditAgent } from "../agent/orchestration/dreaming_auditor.ts";
import type { DreamingService, DreamGitDiffSummary, DreamRunResult } from "../agent/orchestration/dreaming_service.ts";
import type { AcpExecutor, AcpExecutorConfig } from "../agent/orchestration/executors/acp_executor.ts";
import type { WorkExecutorRouter } from "../agent/orchestration/executors/executor_router.ts";
import type { ForgetAndBackupService } from "../agent/orchestration/forget_and_backup.ts";
import type { LearningWorker, LearningProposalExtractor, PinnedModelCheck } from "../agent/orchestration/learning_worker.ts";
import type { MultiDeviceSyncService } from "../agent/orchestration/multi_device_sync.ts";
import type { ObjectRegistryService } from "../agent/orchestration/object_registry.ts";
import type { LorebookService, LorebookServiceOptions } from "../agent/orchestration/lorebook_service.ts";
import type { SideChatStateService, SideChatStateServiceOptions } from "../agent/orchestration/side_chat_state_service.ts";
import type { PersonaMemoryService, PersonaMemoryServiceOptions } from "../agent/orchestration/persona_memory_service.ts";
import type { RecoveryWatchdog } from "../agent/orchestration/recovery_watchdog.ts";
import type {
  AutoEvolutionRunner,
  AutoEvolutionImplementerOptions,
  AutoEvolutionImplementerResult,
  AutoEvolutionOutcomeEvent,
  AutoEvolutionReviewerOptions,
  AutoEvolutionReviewerResult,
} from "../agent/orchestration/auto_evolution_runner.ts";
import type {
  SelfEvolutionService,
  SelfEvolutionHealthCheckResult,
  SelfEvolutionProposal,
  SelfEvolutionVerifyResult,
} from "../agent/orchestration/self_evolution_service.ts";
import type { WorkDistillationService } from "../agent/orchestration/work_distillation.ts";
import type { CognitiveIndex } from "../agent/cognition/cognitive_index.ts";
import type { FeedbackLedger } from "../agent/cognition/feedback_ledger.ts";
import type { MarkdownVault } from "../agent/cognition/markdown_vault.ts";
import type { SegmentedContextStore } from "../agent/core/segmented_context.ts";
import type { PermissionPolicyManager } from "../agent/core/permission_policy.ts";
import type { AssistantRuntime } from "../agent/core/turn_loop.ts";
import type { NotificationManager } from "../agent/execution/notifications.ts";
import type { RoutineManager } from "../agent/execution/routines.ts";
import type { LocalImageService, ImageFetch } from "../agent/execution/local_image_service.ts";
import type { SideChatManager } from "../agent/execution/side_chats.ts";
import type { WorkSessionManager } from "../agent/execution/work_sessions.ts";
import type {
  BrowserAdapter,
  ContextContributor,
  LifecycleHooks,
  MemoryModule,
  SyncTransportAdapter,
  TaskExecutor,
} from "../agent/extensions/types.ts";
import type { IdentityStore } from "../agent/identity/identity_store.ts";
import type { LegacyFileMemoryMigrationReport } from "../agent/memory/vault_memory_adapter.ts";
import type { ModelSettingsManager } from "../agent/providers/model_settings.ts";
import type { InlineCardsService } from "../agent/cards/inline_cards_service.ts";
import type { RunningAssistantServer } from "../agent/server/server.ts";
import type { PimBackend } from "../agent/tools/macos_pim.ts";
import type { TraceQueryService } from "../agent/observability/trace_queries.ts";
import type { TraceStore, DebugWireCaptureMode } from "../agent/observability/trace_store.ts";
import type { ReversibleWorkspace } from "../agent/tools/workspace.ts";
import type { CredentialBroker, SecretStoreBackend } from "../kernel/cred_broker.ts";
import type { BackupService, KernelDatabase } from "../kernel/db.ts";
import type { BudgetLedger, KernelGateway } from "../kernel/gateway.ts";
import type { KernelToolGateway } from "../kernel/tool_gateway.ts";
import type { LocalDeviceIdentity, ModelProvider, RecoveryReport, TopicBoostSlot } from "../types.ts";

export type ProviderMode = "auto" | "openai" | "mock";

export interface AssistantConfig {
  dataDir: string; migrationsDir: string; host: string; port: number; providerMode: ProviderMode;
  openaiModel: string; openaiBaseUrl: string; dailyBudgetUsd: number; researchDailyBudgetUsd: number;
  turnBudgetUsd: number; maxOutputTokens: number; maxBackups: number; maxConcurrentSessions: number; backupOnly: boolean;
  maxToolSteps: number; maxWorkerToolSteps: number;
  acpHardStallSec: number; acpSoftStallSec: number;
}

export interface MaintenanceTickReport {
  skippedReason?: string;
  backupCreated: boolean;
  backupsPruned: number;
  traceGcRan: boolean;
  traceGcDeletedRuns: number;
  traceGcDeletedBlobs: number;
  traceGcDeletedRunFiles: number;
  expiredReplaysDeleted?: number;
  expiredSpillsDeleted?: number;
  expiredSpillsReclaimedBytes?: number;
  dreamTriggered?: boolean;
  dreamRan?: boolean;
  dreamTask?: Promise<DreamRunResult | null>;
  staleNodesReaped?: number;
}

export interface BootstrappedAssistant<Server = RunningAssistantServer> {
  config: AssistantConfig; db: KernelDatabase; backupService: BackupService; credBroker: CredentialBroker;
  budgetLedger: BudgetLedger; gateway: KernelGateway; toolGateway: KernelToolGateway; permissionPolicy: PermissionPolicyManager; workspace: ReversibleWorkspace;
  browserAdapter: BrowserAdapter;
  pimBackend: PimBackend; memoryStore: MemoryModule; markdownVault: MarkdownVault; cognitiveIndex: CognitiveIndex; feedbackLedger: FeedbackLedger; identity: IdentityStore; modelSettings: ModelSettingsManager;
  localImageService: LocalImageService;
  lorebook: LorebookService;
  sideChatState: SideChatStateService; sideChats: SideChatManager; personaMemory: PersonaMemoryService; runtime: AssistantRuntime; workSessions: WorkSessionManager; orchestrator: CompanionOrchestrator;
  learningWorker: LearningWorker; recoveryWatchdog: RecoveryWatchdog; forgetAndBackup: ForgetAndBackupService;
  multiDeviceSync: MultiDeviceSyncService; objectRegistry: ObjectRegistryService;
  acpExecutor: AcpExecutor; executorRouter: WorkExecutorRouter; acpCapabilityStore: AcpCapabilityStore;
  deviceNodeHub: DeviceNodeHub;
  dreamingService: DreamingService; dreamingAuditor: DreamingAuditAgent; decisionPointStore: DecisionPointStore; workDistillation: WorkDistillationService; selfEvolution: SelfEvolutionService; autoEvolutionRunner: AutoEvolutionRunner;
  segmentedContext: SegmentedContextStore;
  legacyMemoryMigration: LegacyFileMemoryMigrationReport | null; server: Server;
  notifications: NotificationManager; routines: RoutineManager; inlineCards: InlineCardsService;
  traceStore: TraceStore; traceQueries: TraceQueryService;
  recoveryReport: RecoveryReport;
  runMaintenanceTick: (options?: { now?: Date; force?: boolean }) => MaintenanceTickReport;
  shutdown: () => void; shutdownGracefully: (timeoutMs?: number, reason?: string) => Promise<void>;
}

export interface BootstrapOverrides {
  localImageFetch?: ImageFetch;
  browserAdapter?: BrowserAdapter;
  provider?: ModelProvider; env?: Record<string, string | undefined>; pimBackend?: PimBackend;
  secretStore?: SecretStoreBackend; memoryModule?: MemoryModule; taskExecutor?: TaskExecutor;
  contextContributors?: ContextContributor[]; lifecycleHooks?: LifecycleHooks;
  /** Reserved Phase 3 Soft Topic rerank hook (defaults to No-Topic baseline). */
  topicBoost?: TopicBoostSlot;
  /** Reserved Multi-Device Offline-First & Bidirectional Sync hooks. */
  syncAdapter?: SyncTransportAdapter;
  acpConfig?: AcpExecutorConfig;
  deviceNodeHubOptions?: DeviceNodeHubOptions;
  repoRoot?: string;
  dreamingGitDiffRunner?: (repoRoot: string, sinceSha: string | null) => DreamGitDiffSummary;
  disableAgenticDreamingAudit?: boolean;
  selfEvolutionVerifyRunner?: (worktreePath: string) => Promise<SelfEvolutionVerifyResult>;
  selfEvolutionPostMergeHealthCheck?: (proposal: SelfEvolutionProposal) => Promise<SelfEvolutionHealthCheckResult>;
  autoEvolutionImplementerRunner?: (proposal: SelfEvolutionProposal, worktreePath: string, options?: AutoEvolutionImplementerOptions) => Promise<AutoEvolutionImplementerResult>;
  autoEvolutionReviewerRunner?: (proposal: SelfEvolutionProposal, worktreePath: string, options?: AutoEvolutionReviewerOptions) => Promise<AutoEvolutionReviewerResult>;
  autoEvolutionSelectAgentPair?: (draft: { category: string; title: string; summary: string; rationale: string; evidenceRefs: string[]; suggestedFiles: string[] }, roster: unknown) => { implementerAgentId: string; reviewerAgentId: string } | null;
  onEvolutionOutcome?: (event: AutoEvolutionOutcomeEvent) => void;
  disableAutoEvolution?: boolean;
  learningIntervalMs?: number;
  watchdogIntervalMs?: number;
  deliveryCoalesceMs?: number;
  deviceIdentity?: Partial<Pick<LocalDeviceIdentity, "deviceId" | "label" | "platform">>;
  suppressPushWhenDeviceFocused?: boolean;
  hysteresisWindow?: { minMessages?: number; maxMessages?: number };
  checkPinnedModel?: PinnedModelCheck;
  learningProposalExtractor?: LearningProposalExtractor;
  fetchImpl?: typeof fetch;
  disableBackgroundTimers?: boolean; disableHttpServer?: boolean;
  personaMemoryOptions?: PersonaMemoryServiceOptions;
  lorebookOptions?: LorebookServiceOptions;
  sideChatStateOptions?: SideChatStateServiceOptions;
  debugWireCapture?: DebugWireCaptureMode;
}
