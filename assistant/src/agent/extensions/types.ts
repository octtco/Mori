import type { ToolHandler } from "../../kernel/tool_gateway.ts";
import type {
  BudgetCapMode, ChannelDataScope, CognitiveVisibility, ContextContributionDiagnostics, DevicePlatform, ExecutorCapabilities, MessageRecord, NodeExecutionPolicy, SessionRecord,
  StoredDataClass, SyncCursor, SyncDeltaBundle, SyncMergeReport, ToolExecutionRecord, WorkHandoffContext,
} from "../../types.ts";
import type { ExecutionBoundary, ExecutionModeIntent, ExecutionOutcome, ExecutionSource } from "../contracts/execution.ts";

// 1. MemoryModule — swappable cognitive memory layer
export type MemoryKind = "fact" | "preference" | "hypothesis" | "task_lesson";

export interface MemoryRecord {
  id: string; kind: MemoryKind; content: string; scope: string | null;
  status: "active" | "corrected" | "retired"; dataClass: StoredDataClass;
  visibility?: CognitiveVisibility;
  sourceRefs: string[]; createdAt: string; updatedAt: string;
}

export interface CorrectionRecord {
  id: string; memoryId: string | null; rejectedClaim: string; correctedTruth: string | null; createdAt: string;
}

export interface MemoryAddInput {
  kind: MemoryKind; content: string; scope?: string | null; dataClass?: StoredDataClass;
  visibility?: CognitiveVisibility; sourceRefs?: string[];
}
export interface MemoryAddResult { memory: MemoryRecord | null; blockedReason?: string; }
export interface MemoryRecallResult { text: string; recalledMemoryIds: string[]; dataClass: StoredDataClass; diagnostics?: ContextContributionDiagnostics; }

export interface MemoryModule {
  readonly name: string;
  add(input: MemoryAddInput): MemoryAddResult;
  list(filter?: { kind?: MemoryKind; status?: MemoryRecord["status"]; sessionId?: string; includeSideChats?: boolean }): MemoryRecord[];
  search(query: string, options?: { kinds?: MemoryKind[]; maxDataClass?: StoredDataClass; limit?: number; sessionId?: string; includeSideChats?: boolean }): MemoryRecord[];
  recall(params: { session: SessionRecord; userQuery: string; scope: ChannelDataScope; allowRestricted?: boolean }): MemoryRecallResult | null;
  correct(id: string, input?: { correctedTruth?: string }): { corrected: MemoryRecord; correction: CorrectionRecord; replacement: MemoryRecord | null };
  purge(id: string): { purged: boolean };
  listCorrections(limit?: number): CorrectionRecord[];
  recordRevokedClaim(claim: string, reason: string): void;
  createTools(): ToolHandler[];
}

// 2. ContextContributor — dynamic context appended after static system prefix
export interface ContextContributionInput { session: SessionRecord; userQuery: string; scope: ChannelDataScope; allowRestricted?: boolean; }
export interface ContextContribution { text: string; dataClass: StoredDataClass; recalledMemoryIds?: string[]; diagnostics?: ContextContributionDiagnostics; }
export interface ContextContributor {
  readonly name: string;
  contribute(input: ContextContributionInput): ContextContribution | null;
}

// 3. LifecycleHooks — post-turn & idle extension points
export interface TurnCompletedEvent {
  session: SessionRecord; userMessage: MessageRecord; assistantMessage: MessageRecord; toolExecutions: ToolExecutionRecord[];
}
export interface LifecycleHooks {
  onTurnCompleted?: (event: TurnCompletedEvent) => void;
  onIdle?: (session: SessionRecord) => void;
}

// 4. TaskExecutor — pluggable backend for Work Sessions / external Coding Agents
export interface TaskExecutionRequest {
  sourceKind?: ExecutionSource;
  approvalGrantId?: string;
  workSession: SessionRecord; prompt: string; dataClass: StoredDataClass; allowRestrictedModelEgress?: boolean;
  /** Reserved multi-device execution routing target (omit for local execution). */
  targetDeviceId?: string;
  /** Optional Phase 3 explicit node ID & multi-device routing policy. */
  nodeId?: string;
  nodePolicy?: NodeExecutionPolicy;
  /** Optional working directory, resume ID, attempt ID, agent override & hard-cap flag for external coding agents (Phase 2). */
  cwd?: string;
  agentId?: string;
  externalConversationId?: string | null;
  worktreePath?: string | null;
  attemptId?: string;
  requireHardBudgetCap?: boolean;
  /** Desired execution boundary mode intent (`readonly` for independent reviews, `workspace_write` for isolated edits). */
  executionModeIntent?: ExecutionModeIntent;
  /** When true, fail closed with `isolation_unavailable` if requested mode/boundary negotiation fails. */
  requireVerifiedBoundary?: boolean;
  verifyFileScope?: boolean;
  /** Background unattended sessions can release live child processes immediately on approval instead of waiting 30m. */
  backgroundApprovalPolicy?: "wait" | "pause_and_release";
  /** Host-owned AGENTS.md contract injected on fresh external ACP sessions to override repo defaults when conflicting. */
  agentsContract?: string;
  /** Synchronous authorization check (taskRevision + attemptId + active status) invoked before dispatching external prompts. */
  isAuthorized?: () => boolean;
  /** Re-resolve at dispatch, never serialize the projection in a task brief. */
  sourceContext?: (external: boolean) => string;
  handoffContext?: WorkHandoffContext | null;
  onProgress?: (event: { textDelta?: string; thoughtDelta?: string; toolName?: string; toolSummary?: string; stepState?: string; conversationId?: string }) => void;
}
export interface ExternalExecutorUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
}
export interface TaskExecutionResult {
  outputText: string;
  /** Text emitted in the agent's final response segment after the last tool call (unpolluted by pre-tool narration). */
  finalMessageText?: string;
  toolExecutions: ToolExecutionRecord[]; aborted: boolean; exhaustedSteps?: boolean; error?: string;
  pauseDetail?: string;
  stopReason?: string;
  truncatedReason?: string;
  /** Clean, host-observed Git baseline, never populated from remote metadata. */
  localBaseline?: { root: string; baseSha: string; headSha: string };
  /** Authoritative structured execution outcome (Phase 1 single source of truth). */
  outcome?: ExecutionOutcome;
  /** Verified execution boundary negotiated for this attempt (mode, sandbox, read/write roots). */
  executionBoundary?: ExecutionBoundary;
  /** Persisted resumable Inbox approval ID when paused/released for background approval. */
  pendingApprovalId?: string | null;
  externalConversationId?: string | null;
  worktreePath?: string | null;
  changedFiles?: string[];
  /** Host-collected Git paths. Undefined means no reliable snapshot. */
  gitChangedFiles?: string[];
  locationHints?: string[];
  diffSummary?: string;
  externalUsage?: ExternalExecutorUsage;
  deviceOffline?: boolean;
  waitingForNodeId?: string;
  nodeId?: string | null;
}
export interface TaskExecutor {
  readonly name: string;
  readonly budgetCapMode?: BudgetCapMode;
  readonly capabilities?: ExecutorCapabilities;
  resolveExecutionTarget?(params: {
    profile?: "general" | "coding";
    taskKind?: string | null;
    explicitExecutor?: string;
    acpAgentId?: string;
    allowDisabled?: boolean;
    nodeId?: string;
    nodePolicy?: NodeExecutionPolicy;
  }): {
    executorName: string;
    agentId?: string;
    budgetCapMode: BudgetCapMode;
    isExternal: boolean;
  };
  resolveNodeRoute?(params: {
    profile?: "general" | "coding";
    taskKind?: string | null;
    explicitExecutor?: string;
    acpAgentId?: string;
    nodeId?: string;
    nodePolicy?: NodeExecutionPolicy;
  }): {
    status: "ready" | "offline" | "unavailable";
    targetNodeId: string;
    isLocal: boolean;
    reason?: string;
  };
  execute(request: TaskExecutionRequest): Promise<TaskExecutionResult>;
  steer?(sessionId: string, note: string): Promise<boolean | { accepted: boolean; truncated?: boolean; stopReason?: string }>;
  cancel?(sessionId: string): boolean;
  dispose?(): Promise<void> | void;
}

// 5. BrowserAdapter — pluggable browser control backend (Ego Lite first; future built-in browser swaps only this adapter)
export interface BrowserElement {
  ref?: string;
  selector?: string;
  role?: string;
  name?: string;
  container?: string;
  form?: string;
}

export interface BrowserTabInfo {
  label: string | null; title: string; url: string; active: boolean; openedBy?: string;
}
export interface BrowserReadRequest {
  sessionKey: string; action: "navigate" | "extract" | "snapshot" | "screenshot" | "tabs" | "close";
  url?: string; pageLabel?: string; scope?: "viewport" | "full_page" | "subtree"; root?: string;
  selector?: string; offset?: number; maxChars?: number;
  spaceName?: string; saveScreenshotPath?: string; keepPages?: string[]; timeoutMs?: number;
}
export interface BrowserReadResult {
  pageVersion?: string; contentVersion?: string; elements?: BrowserElement[];
  adapter: string; action: BrowserReadRequest["action"]; spaceId: string | number | null; pageLabel: string | null;
  url?: string; title?: string; snapshot?: string; text?: string; hint?: string; sourceTruncated?: boolean; totalChars?: number; offset?: number;
  hasMore?: boolean; nextOffset?: number; screenshotPath?: string; tabs?: BrowserTabInfo[]; closed?: boolean; notice?: string;
}
export interface BrowserActRequest {
  expectedPageVersion?: string; expectedSnapshot?: string; expectedUrl?: string; expectedScope?: Pick<BrowserReadRequest, "scope" | "root">; pageVersion?: string; intent?: "consent" | "dismiss" | "continue" | "observe";
  sessionKey: string; action: "click" | "fill" | "press" | "select" | "scroll" | "wait" | "resume";
  pageLabel?: string; selector?: string; value?: string; selectBy?: "auto" | "value" | "label" | "index";
  scrollDeltaY?: number; waitForSelector?: string; waitForUrl?: string; label?: string;
  includeSnapshot?: boolean; timeoutMs?: number;
}
export interface BrowserActResult {
  pageVersion?: string; contentVersion?: string; elements?: BrowserElement[];
  adapter: string; action: BrowserActRequest["action"]; spaceId: string | number | null; pageLabel: string | null;
  url?: string; title?: string; snapshot?: string; text?: string; hint?: string; sourceTruncated?: boolean; popups?: Array<{ label: string }>;
  dialog?: { type?: string; message?: string } | null; notice?: string;
}
export interface BrowserHandOffRequest {
  sessionKey: string; reason: string; pageLabel?: string; timeoutMs?: number;
}
export interface BrowserHandOffResult {
  adapter: string; spaceId: string | number | null; pageLabel: string | null;
  url?: string; title?: string; handedOff: boolean; reason: string; notice?: string;
}
export interface BrowserAdapterStatus {
  adapter: string; available: boolean; version?: string; detail?: string;
}
export interface BrowserAdapter {
  readonly name: string;
  checkStatus(): Promise<BrowserAdapterStatus>;
  read(request: BrowserReadRequest): Promise<BrowserReadResult>;
  act(request: BrowserActRequest): Promise<BrowserActResult>;
  handOff(request: BrowserHandOffRequest): Promise<BrowserHandOffResult>;
  dispose?(): Promise<void> | void;
}

// 6. SyncTransportAdapter — reserved pluggable multi-device bidirectional sync transport (iCloud / Git / Tailscale P2P / Relay)
export interface SyncTransportAdapter {
  readonly name: string;
  pushDelta(bundle: SyncDeltaBundle): Promise<{ accepted: boolean; remoteHighWaterClock?: string; error?: string }>;
  pullDelta(cursor: SyncCursor): Promise<SyncDeltaBundle | null>;
  listPeers?(): Promise<Array<{ deviceId: string; label: string; platform: DevicePlatform; lastSeenAt?: string }>>;
  onMergeCompleted?(report: SyncMergeReport): Promise<void> | void;
}

// 7. RemoteExecutionNode — reserved multi-device capability & remote delegation descriptor
export interface DeviceCapabilityDescriptor {
  deviceId: string;
  label: string;
  platform: DevicePlatform;
  online: boolean;
  lastSeenAt: string;
  capabilities: {
    localFiles?: boolean;
    localBrowser?: boolean;
    applePim?: boolean;
    localModels?: boolean;
    codingAgents?: string[];
  };
}

export interface RemoteExecutionNode {
  readonly descriptor: DeviceCapabilityDescriptor;
  readonly executor?: TaskExecutor;
}
