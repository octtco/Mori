export const DEFAULT_BOT_ID = "primary";

export type DataClass = "public" | "personal" | "restricted" | "secret";
export type StoredDataClass = "public" | "personal" | "restricted";
export type EgressTarget = "local" | "openai_model" | "search_mcp" | "telegram";
export type SessionKind = "bot" | "work";
export type SessionStatus = "active" | "paused" | "completed" | "cancelled";
export type MessageRole = "user" | "assistant" | "system";
export type MessageStatus = "streaming" | "committed" | "interrupted" | "error";
export type AuditActor = "kernel" | "agent" | "user" | "system";
export type BudgetStatus = "reserved" | "settled" | "released" | "stale_recovered";
export type ModelRoleSlot = "companion" | "worker" | "utility";
export type TelemetryTaskKind = "main_chat" | "side_chat" | "work_session" | "web_distill" | "other";
export type ChannelDataScope = "full_trust" | "work_only" | "public_only";
export type BudgetPool = "foreground" | "background_research";
export type TurnOutcomeSignal = "normal" | "retried" | "aborted" | "user_corrected" | "tool_failed" | "error";
export type SupportedImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export interface ReasoningCapability {
  mode: "none" | "toggle" | "levels";
  supported: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  source: "inferred" | "custom";
}
export type PermissionMode = "auto_allow" | "scoped" | "single_approval" | "deny";
export type ToolExecutionStatus = "planned" | "awaiting_approval" | "approved" | "pending" | "completed" | "failed" | "unknown" | "rejected";
export type ApprovalState = "not_required" | "waiting" | "approved" | "rejected" | "expired" | "revoked";
export type ExecutionState = "not_started" | "dispatching" | "succeeded" | "failed" | "unknown" | "cancelled";
export type BudgetCapMode = "hard_cap" | "observable" | "unknown";
export type CognitiveAudience = "companion" | "side_chat" | "worker" | "external_executor";
export type CognitiveKind = "rule" | "episode" | "note" | "side_chat" | "candidate" | "skill";
export type CognitiveAuthority = "user_explicit" | "inferred" | "external_untrusted";
export type CognitiveState = "active" | "candidate" | "disabled" | "superseded" | "paused_external_edit" | "paused_external_delete" | "malformed";

/** Reserved field type for future sensitivity classification (V1 always null / omitted; zero V1 logic). */
export type SensitivityClassificationReserved = string | null;

export interface CognitiveEvidenceEntry {
  sourceRef: string;
  /** Optional full set of sourceRefs when a single logical observation cites multiple messages in one burst (R11). */
  sourceRefs?: string[];
  taskId?: string;
  occurredAt: string;
  origin: "user" | "web" | "tool" | "system";
  role: "support" | "counterexample";
  note?: string;
}

/** Reserved Phase 2 external executor capability contract (pi-agent-core / codex app-server / ACP). */
export interface ExecutorCapabilities {
  supportsSteer?: boolean;
  supportsFollowUp?: boolean;
  supportsWorktreeIsolation?: boolean;
  supportsReadOnlyMcp?: boolean;
}

/** Phase 1.5 stable object identity, links & durable right-rail preference records. */
export type RegisteredObjectKind = "file" | "artifact" | "rule" | "wiki" | "note" | "candidate" | "memory" | "side_chat" | "work";

export interface ObjectRegistryRecord {
  objectId: string;
  kind: RegisteredObjectKind;
  stableKey: string;
  currentPath: string | null;
  inodeKey: string | null;
  contentHash: string | null;
  title: string;
  updatedAt: string;
}

export interface ObjectLinkRecord {
  fromObjectId: string;
  toObjectId: string;
  relation: string;
  createdAt: string;
}

export interface RailUserPrefRecord {
  objectId: string;
  pinned: boolean;
  pinOrder: number;
  hidden: boolean;
  lastVisitedAt: string | null;
  updatedAt: string;
}

export type ObjectRefPlaceholder = ObjectRegistryRecord;
export type RailUserPrefPlaceholder = RailUserPrefRecord;

/**
 * Reserved Phase 3 Soft Topic reranking & diversity contract (V1.3 §3.3).
 * Phase 1 runs No-Topic baseline; Phase 3 plugs in soft TopicCluster with betaMax <= 0.20 + global diversity slots.
 */
export interface TopicBoostSlot {
  readonly name: string;
  readonly betaMax: number;
  readonly globalDiversitySlots: number;
  scoreBoost(item: CognitiveIndexRecord, context: { sessionId: string; projectId?: string | null; query: string }): number;
}

// --- Reserved Multi-Device Offline-First & Bidirectional Sync Contracts ---

export type DevicePlatform = "macos" | "ios" | "ipados" | "watchos" | "linux" | "web" | "cli" | "unknown";

/** Per-request / per-connection client device identity parsed from optional headers or WS query. */
export interface DeviceContext {
  deviceId: string;
  platform: DevicePlatform;
  label?: string;
  clientVersion?: string;
}

/** Persistent replica identity of this local Alcor backend instance (stored in state.json; never synced). */
export interface LocalDeviceIdentity {
  deviceId: string;
  label: string;
  platform: DevicePlatform;
  createdAt: string;
}

/** Connected WebSocket client snapshot for multi-device presence & focus-aware notification routing. */
export interface ConnectedDeviceSnapshot {
  connectionId: string;
  device: DeviceContext;
  connectedAt: string;
  lastSeenAt: string;
  focused: boolean;
  activeSessionId?: string;
}

/** Multi-device notification target contract (reserved for APNs / multi-Bark / local desktop routing). */
export interface NotificationTarget {
  targetId: string;
  deviceId: string;
  platform: DevicePlatform;
  channel: "bark" | "apns" | "local_desktop" | "webhook";
  enabled: boolean;
}

/**
 * Classifies every Alcor storage domain for offline-first multi-device bidirectional sync.
 * Derived SQLite indexes, raw WAL files, live execution locks, and secrets are strictly device-local.
 */
export type SyncEntityClass =
  | "syncable_asset"
  | "syncable_tombstone_gset"
  | "syncable_append_log"
  | "device_local_only";

export const SYNC_DOMAIN_POLICY: Readonly<Record<string, SyncEntityClass>> = {
  "memory/**/*.md": "syncable_asset",
  "identity/*.md": "syncable_asset",
  "memory_meta/revocations.jsonl": "syncable_tombstone_gset",
  "sessions": "syncable_append_log",
  "messages": "syncable_append_log",
  "side_chats": "syncable_append_log",
  "delivery_feedback": "syncable_append_log",
  "object_registry": "syncable_asset",
  "object_links": "syncable_asset",
  "rail_user_prefs": "syncable_asset",
  "assistant.sqlite": "device_local_only",
  "cognitive_index": "device_local_only",
  "lexical_terms": "device_local_only",
  "cognitive_fts": "device_local_only",
  "approvals_executions": "device_local_only",
  "work_attempts": "device_local_only",
  "budget_ledger": "device_local_only",
  "learning_outbox": "device_local_only",
  "tool_spills": "device_local_only",
  "tool_replay": "device_local_only",
  "side_chat_images": "device_local_only",
  "side_chat_states": "device_local_only",
  "keychain_secrets": "device_local_only",
  "local_device_identity": "device_local_only",
} as const;

export interface SyncCursor {
  peerDeviceId: string;
  lastSyncedClock: string | null;
  lastEventSeq?: number;
  updatedAt: string;
}

export interface SyncMarkdownDocumentPayload {
  id: string;
  relPath: string;
  rawMarkdown: string;
  contentHash: string;
  baseHash: string | null;
  originDeviceId: string | null;
  syncClock: string | null;
  updatedAt: string;
}

export interface SyncRevocationPayload {
  revokedAt: string;
  itemId: string;
  sourceRefs: string[];
  contentHash: string;
  reason: string;
  originDeviceId?: string;
  syncClock?: string;
}

export interface SyncSideChatMetadata {
  parentSessionId: string;
  anchorMessageId: string | null;
  topic: string;
  status: "active" | "distilled" | "archived";
  distilledSummary: string | null;
  distilledRefs: string[];
}

export interface SyncSessionPayload {
  id: string;
  kind: SessionKind;
  title: string;
  status: SessionStatus;
  channel: string;
  dataClass: StoredDataClass;
  projectId?: string | null;
  taskKind?: string | null;
  parentSessionId?: string | null;
  sideChat?: SyncSideChatMetadata | null;
  isPrimary: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SyncMessagePayload {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  dataClass: StoredDataClass;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** Portable, transport-agnostic bidirectional sync bundle exchanged between offline-capable Alcor devices. */
export interface SyncDeltaBundle {
  schemaVersion: 1;
  originDevice: LocalDeviceIdentity;
  sinceClock: string | null;
  highWaterClock: string;
  exportedAt: string;
  revocations: SyncRevocationPayload[];
  documents: SyncMarkdownDocumentPayload[];
  sessions: SyncSessionPayload[];
  messages: SyncMessagePayload[];
}

export interface SyncConflictRecord {
  itemId: string;
  relPath: string;
  conflictPath: string;
  localHash: string;
  remoteHash: string;
  remoteDeviceId: string;
  reason: string;
}

export interface SyncMergeReport {
  sourceDeviceId: string;
  mergedHighWaterClock: string;
  tombstonesMerged: number;
  revokedDocsScrubbed: number;
  docsImported: number;
  docsFastForwarded: number;
  docsLocalAhead: number;
  docsUnchanged: number;
  docsSkippedRevoked: number;
  docConflicts: SyncConflictRecord[];
  sessionsImported: number;
  messagesImported: number;
  messagesSkippedDuplicate: number;
  rebuiltIndexCount: number;
}

// --- Multi-ACP Orchestration, Cross-Worker Handoff & Multi-Device Execution Contracts ---

export type NodeExecutionPolicy = "local" | "any_online" | "pinned_node";

export interface DeviceNodeCapability {
  nodeId: string;
  label: string;
  platform: DevicePlatform;
  online: boolean;
  isLocal: boolean;
  lastSeenAt: string;
  acpAgents: string[];
  capabilities?: {
    localFiles?: boolean;
    localBrowser?: boolean;
    applePim?: boolean;
    localModels?: boolean;
    worktreeIsolation?: boolean;
  };
}

export interface WorkHandoffContext {
  sourceWorkSessionId: string;
  sourceTitle: string;
  sourceExecutor: string | null;
  sourceAgentId: string | null;
  sourceStatus: SessionStatus;
  worktreePath: string | null;
  branch: string | null;
  changedFiles: string[];
  diffSummary?: string | null;
  artifactSummary: string | null;
  deliverySummary: string | null;
}

export interface WorkCompletionOutcome {
  workSessionId: string;
  status: string;
  executor: string;
  agentId?: string | null;
  nodeId: string;
  taskKind?: string | null;
  durationMs: number;
  errorText?: string | null;
}

export interface AcpTaskKindStats {
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  pausedRuns: number;
  reworkCount: number;
  avgDurationMs: number;
}

export interface AcpEmpiricalStats {
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  pausedRuns: number;
  reworkCount: number;
  avgDurationMs: number;
  byTaskKind: Record<string, AcpTaskKindStats>;
  lastRunAt: string | null;
}

export interface AcpRosterEntry {
  nodeId: string;
  agentId: string;
  displayName: string;
  enabled: boolean;
  roleTag: string;
  model: string;
  mode: string;
  effort: string;
  sandbox: boolean;
  worktreeIsolation: boolean;
  available: boolean;
  authenticated: boolean;
  ready: boolean;
  version: string | null;
  previousVersion: string | null;
  binaryPath: string | null;
  commandPreview: string;
  detail: string;
  needsResearch: boolean;
  versionChangedAt: string | null;
  lastProbedAt: string | null;
  stats: AcpEmpiricalStats;
}

export interface AcpCapabilityRosterSnapshot {
  generatedAt: string;
  defaultNodeId: string;
  defaultAgentId: string;
  codingExecutor: "internal" | "acp";
  entries: AcpRosterEntry[];
  readyCount: number;
  needsResearchAgents: string[];
  nodes?: DeviceNodeCapability[];
}

// --- Phase 2A: Offline Dreaming, Work Distillation & Self-Evolution Contracts ---

export type DreamTailNoticeSource = "dreaming" | "memory" | "evolution";

export interface DreamTailNoticeInput {
  id?: string;
  source: DreamTailNoticeSource;
  text: string;
  createdAt?: string;
}

export type DreamProposalCategory = "memory_or_prompt" | "agent_code_fix" | "acp_routing";

export type WorkDistillationErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "A06_VISIBILITY_DENIED"
  | "V05_RESTRICTED_DENIED"
  | "PUBLIC_ONLY_DENIED";

export type SelfEvolutionStatus =
  | "draft"
  | "implementing"
  | "verifying"
  | "reviewing"
  | "awaiting_approval"
  | "merging"
  | "applied"
  | "rolled_back"
  | "rollback_failed"
  | "rejected"
  | "failed";

export type SelfEvolutionCategory = "agent_code_fix" | "acp_routing" | "memory_or_prompt";

export interface CognitiveVisibility {
  kind: "global" | "project" | "side_chat";
  id?: string;
}

export interface CognitiveScope {
  projectId?: string;
  taskKind?: string;
  domain?: string;
  audience?: string;
  [key: string]: string | undefined;
}

export interface PresentedTaskEntry {
  index: number;
  taskId: string;
  title: string;
  presentedAt: string;
}

export interface WorkAttemptRecord {
  id: string;
  taskId: string;
  taskRevision: number;
  ownerGeneration: number;
  executorName: string;
  budgetCapMode: BudgetCapMode;
  status: "running" | "completed" | "paused" | "failed" | "cancelled" | "superseded";
  briefJson: string;
  artifactId: string | null;
  artifactVersion: number | null;
  artifactPath: string | null;
  archivedArtifactPath: string | null;
  errorText: string | null;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
}

export interface DeliveryFeedbackRecord {
  id: string;
  taskId: string;
  taskRevision: number;
  attemptId: string | null;
  ruleId: string | null;
  ruleVersion: number | null;
  audience: CognitiveAudience;
  decision: "applied" | "suppressed" | "conflict" | "candidate" | "excluded";
  delivered: boolean;
  artifactId: string | null;
  artifactVersion: number | null;
  verifiedFollowed: boolean | null;
  userFeedback: "unknown" | "accepted" | "edited" | "corrected" | "rejected";
  feedbackNote: string | null;
  feedbackAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LearningOutboxRecord {
  eventId: string;
  eventType: string;
  idempotencyKey: string;
  sessionId: string;
  taskId: string | null;
  taskRevision: number | null;
  visibility: CognitiveVisibility;
  sourceRefs: string[];
  payload: Record<string, unknown>;
  pinnedProvider: string | null;
  pinnedModel: string | null;
  pinnedSlot: ModelRoleSlot | null;
  status: "pending" | "leased" | "completed" | "failed" | "skipped_model_unavailable" | "dead_letter";
  retryCount: number;
  nextRunAt: string;
  leaseUntil: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CognitiveIndexRecord {
  itemId: string;
  version: number;
  kind: CognitiveKind;
  ruleKey: string | null;
  entityKey: string | null;
  scope: CognitiveScope;
  visibility: CognitiveVisibility;
  authority: CognitiveAuthority;
  state: CognitiveState;
  currentStatus: string | null;
  classification: SensitivityClassificationReserved;
  validFrom: string | null;
  validTo: string | null;
  title: string;
  body: string;
  filePath: string;
  contentHash: string;
  sourceRefs: string[];
  supersedes: string | null;
  promotedTo: string | null;
  diagnostic: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IdentityRevisionRecord {
  id: string; botId: string; docKey: "SOUL.md" | "STYLE.md" | "USER.md" | "AGENTS.md"; version: number;
  snapshotFilename: string; contentHash: string; parentHash: string | null; diffText: string;
  actor: "system_seed" | "user_editor" | "user_ui" | "agent_auto" | "agent_proposal" | "rollback";
  rationale: string | null; triggerRefs: string[]; status: "active" | "superseded" | "pending_approval" | "rejected";
  approvalId: string | null; createdAt: string; resolvedAt: string | null;
}

export type SideChatMode = "standard" | "chat_only" | "group_chat";
export type SideChatPrivacyMode = "standard" | "local_only";
export type GroupDirectorMode = "auto" | "deterministic";

export interface ModelProjection {
  endpointFingerprint: string;
  model: string;
  protocol: string;
  trustRevision: number;
}

export type ResolvedModelSnapshot = Readonly<ModelProjection & {
  presetId: string;
  providerId: string;
  providerName: string;
  vendor: string;
  normalizedBaseUrl: string;
  bindingRevision: number;
  effectiveScope: "full_trust";
  supportedEfforts: readonly ReasoningEffort[];
  contextWindow: number;
  isCrossProvider: boolean;
}>;

export type SideChatModelBinding =
  | (ModelProjection & {
      kind: "cloud_preset";
      presetId: string;
      providerId: string;
      provider: string;
      normalizedBaseUrl: string;
      bindingRevision: number;
      channelDataScope: "full_trust";
    })
  | { kind: "default_slot" } // 仅用于无 spec 且无模型锁的旧旁聊兼容
  | {
      kind: "cloud_slot";
      bindingRevision?: number;
      slot: "companion" | "worker" | "utility";
      provider: string;
      model: string;
      protocol: "mock" | "openai_responses" | "chat_completions" | "anthropic";
      normalizedBaseUrl: string;      // "" 表示官方默认端点
      channelDataScope: "full_trust";
      companionProvider: string;      // 锁定创建时 companion 厂商，防止后续改 companion 导致 worker 历史被静默裁切
    }
  | {
      kind: "local_preset";
      presetId: string;
      label: string;
      runtime: "ollama" | "mlx" | "lmstudio" | "openai_compatible";
      baseUrl: string;                // 规范化字面数字回环 URL，如 http://127.0.0.1:11434/v1
      resolvedHost: "127.0.0.1" | "::1";
      port: number;
      model: string;
      contextWindowTokens: number;
    };

export interface SideChatSpec {
  version: 2;
  mode: SideChatMode;
  privacyMode: SideChatPrivacyMode;
  modelBinding: SideChatModelBinding;
  personaId?: string | null;           // 仅 chat_only（null = Alcor）
  participantPersonaIds?: string[];    // 仅 group_chat（2..4 个去重 ID）
  includeUserProfile?: boolean;        // 仅定制人设 chat_only / group_chat，默认 false
  includeAnchorNeighbors?: boolean;
  anchorExcerpt?: string;
  scenePrompt?: string | null;         // 置顶背景/剧情设定（≤ 4000 字符）
  maxAutoReplies?: number;             // 仅 group_chat（默认 4，范围 2..6）
  illustrationMode?: "off" | "model";
  directorMode?: GroupDirectorMode;    // 仅 group_chat（默认 "auto"）
  allowCrossSessionPersonaMemory?: boolean; // 仅定制人设 chat_only / group_chat（默认 true，关闭后不参考其他会话角色记忆）
}

export type LocalModelPreset = Omit<Extract<SideChatModelBinding, { kind: "local_preset" }>, "kind">;
export interface PersonaCard {
  id: string;
  name: string;
  content: string;
  avatar?: string;
  color?: string;
  tagline?: string;
  appearance?: string;
}
export type RelayReason = "completed" | "director_stop" | "aborted" | "preempted" | "error";
export interface ActiveRelay { relayId: string; phase: "queued" | "directing" | "generating"; maxBatons: number }
export interface GroupRelayMetadata {
  relayId: string;
  batonIndex: number;
  maxBatons: number;
  isBudgetLastBaton: boolean;
  speakerPersonaId: string;
  speakerName?: string;
  speakerAvatar?: string;
  speakerColor?: string;
}
export type EventVisibility = "normal" | "isolated" | "local_only";

// The 7 interfaces below keep one property per line for `arch_guard.test.ts` TS <-> Swift DTO checks.
export interface SideChatRecord {
  corrupt?: boolean;
  corruptReason?: string;
  mode?: SideChatMode;
  privacyMode?: SideChatPrivacyMode;
  learningEligible?: boolean;
  modelBinding?: SideChatModelBinding;
  personaId?: string | null;
  participantPersonaIds?: string[];
  includeUserProfile?: boolean;
  includeAnchorNeighbors?: boolean;
  anchorExcerpt?: string;
  scenePrompt?: string | null;
  maxAutoReplies?: number;
  illustrationMode?: "off" | "model";
  directorMode?: GroupDirectorMode;
  allowCrossSessionPersonaMemory?: boolean;
  participants?: Array<Pick<PersonaCard, "id" | "name" | "avatar" | "color" | "tagline">>;
  sessionId: string;
  parentSessionId: string;
  anchorMessageId: string | null;
  spaceId: string | null;
  topic: string;
  status: "active" | "distilled" | "archived";
  distilledSummary: string | null;
  distilledRefs: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SessionRecord {
  id: string;
  botId: string;
  kind: SessionKind;
  title: string;
  status: SessionStatus;
  channel: string;
  dataClass: StoredDataClass;
  revision: number;
  taskRevision?: number;
  parentSessionId?: string | null;
  projectId?: string | null;
  taskKind?: string | null;
  windowAnchorMessageId?: string | null;
  lastPresentedTaskList?: PresentedTaskEntry[] | null;
  taskSpecJson: string | null;
  lockedSlot: ModelRoleSlot | null;
  lockedProvider: string | null;
  lockedModel: string | null;
  spaceId: string | null;
  isPrimary: boolean;
  toolClearCutoffMessageId?: string | null;
  lastModelCallAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MessageImageAttachment {
  workspacePath: string;
  basename: string;
  mimeType: SupportedImageMime;
  sizeBytes: number;
}

export interface MessageGeneratedImage {
  id: string;
  status: "pending" | "ready" | "error";
  sceneZh: string;
  style: string;
  width?: number;
  height?: number;
  seed?: number;
  tags?: string;
  zones?: string[];
  imageUrl?: string;
  mimeType?: "image/png";
  sizeBytes?: number;
  error?: string;
  createdAt: string;
  completedAt?: string;
}

export interface LocalImageSettings {
  enabled: boolean;
  comfyUrl: string;
  promptLlmUrl: string;
  promptModel: string;
  defaultStyle: "auto" | "wai" | "wai_day" | "wai_night" | "wai_glossy" | "wai_dramatic" | "wai_raw";
  maxPerTurn: number;
}

export interface MemoryReference {
  itemId: string;
  kind: "memory" | "wiki";
  version?: string;
}

export interface MemoryUpdate extends MemoryReference {
  operation: "created" | "updated" | "candidate";
  previousVersion?: string;
  sourceMessageId?: string;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  dataClass: StoredDataClass;
  metadata: Record<string, unknown> & {
    memoryRefs?: MemoryReference[];
    memoryUpdates?: MemoryUpdate[];
    inlineApprovals?: ApprovalRequestRecord[];
    toolTrace?: PersistedToolTraceEntry[];
    images?: MessageImageAttachment[];
    generatedImages?: MessageGeneratedImage[];
    reasoningSummary?: string;
    groupRelay?: GroupRelayMetadata;
    speakerPersonaId?: string;
    speakerName?: string;
    speakerAvatar?: string;
    speakerColor?: string;
    steered?: boolean;
    superseded?: boolean;
    supersededAt?: string;
    supersededReason?: string;
    revisedFromMessageId?: string;
    stepLimitReached?: boolean;
    truncated?: boolean;
    finishReason?: string;
    systemContinuation?: boolean;
    userAuthored?: boolean;
    learningEligible?: boolean;
    factCard?: StructuredFactCard;
    /** Multi-device provenance, causal HLC ordering, and weak-network retry idempotency key. */
    originDevice?: DeviceContext;
    syncClock?: string;
    clientMutationId?: string;
    /** End-to-end observability correlation (P0). */
    traceId?: string;
    _trace?: TraceCarrier;
  };
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalRequestRecord {
  id: string;
  kind: "tool_approval" | "unknown_side_effect" | "confirmation";
  sessionId: string;
  toolExecutionId: string | null;
  title: string;
  summary: string;
  details: Record<string, unknown>;
  bindingHash: string;
  status: "pending" | "approved" | "rejected" | "resolved" | "expired";
  approvalState?: ApprovalState;
  operationId?: string | null;
  taskId?: string | null;
  taskRevision?: number | null;
  attemptId?: string | null;
  targetVersion?: string | null;
  expiresAt?: string | null;
  decisionNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface ActiveLiveToolState {
  callId: string;
  toolName: string;
  summary: string;
  status: string;
  detail?: string;
  approval?: ApprovalRequestRecord;
}

export interface ActiveTurnSnapshot {
  messageId: string;
  tools: ActiveLiveToolState[];
  reasoningSummary: string;
  pendingSteerCount: number;
}

export interface PersistedToolTraceEntry {
  callId: string; toolName: string; argsPreview: string; argumentsJson?: string; status: string;
  outputPreview?: string; errorText?: string; approvalId?: string; dataClass?: StoredDataClass;
  replayId?: string; outputChars?: number;
  batchStep?: number; stepTextRange?: [number, number];
  vendorExtra?: Record<string, unknown>; admission?: "parallel" | "exclusive";
}

export interface AuditEventRecord {
  id: number; eventType: string; sessionId: string | null; actor: AuditActor;
  dataClass: StoredDataClass; payload: Record<string, unknown>; createdAt: string;
  traceId?: string | null; spanId?: string | null;
}

export type TraceRootKind =
  | "user_turn"
  | "http_request"
  | "ws_connect"
  | "approval_resolution"
  | "task_followup"
  | "routine_run"
  | "watchdog_recovery"
  | "learning_event"
  | "work_handoff"
  | "notification_delivery"
  | "client_diagnostic"
  | "replay"
  | "dreaming"
  | "self_evolution"
  | "card_action"
  | "side_distill";

export type TraceSpanKind =
  | "turn"
  | "model"
  | "provider_retry"
  | "context_manifest"
  | "tool"
  | "tool_policy"
  | "approval"
  | "approval_created"
  | "approval_resolved"
  | "work_attempt"
  | "work_handoff"
  | "acp_execute"
  | "acp_tool"
  | "acp_orphan_recovered"
  | "acp_late_archived"
  | "learning_packet"
  | "learning_proposal"
  | "vault_mutation"
  | "notification"
  | "routine"
  | "dreaming"
  | "dreaming_collect"
  | "dreaming_synthesis"
  | "dreaming_proposals"
  | "self_evolution"
  | "evolution_phase"
  | "card_action"
  | "card_values"
  | "card_freeze"
  | "side_distill"
  | "client_diagnostic"
  | "carrier_reconcile"
  | "orphan_reconciled"
  | "steer"
  | (string & {});

export type TraceLinkRelation =
  | "learning_derived_from"
  | "approval_resolution"
  | "task_followup"
  | "handoff_from"
  | "notification_for"
  | "retry_of"
  | "replay_of"
  | "client_reported_for"
  | "derived_from";

export interface TraceCarrier {
  schemaVersion: 1;
  traceId: string;
  originSpanId: string;
  rootKind: TraceRootKind;
  createdAt: string;
}

export interface ProviderRetryDetail {
  attempt: number;
  delayMs: number;
  status?: number;
  code?: string | null;
  errorName: string;
  providerRequestId?: string | null;
  retryAfterMs?: number | null;
}

export interface KernelModelTraceStart {
  traceId: string | null;
  parentSpanId: string | null;
  modelSpanId: string;
  sessionId: string;
  messageId: string | null;
  reservationId: string | null;
  roleSlot: ModelRoleSlot;
  taskKind: TelemetryTaskKind;
  stepIndex: number | null;
  provider: string;
  model: string;
  isMock: boolean;
  scope: ChannelDataScope;
  pool: BudgetPool;
  dataClass: StoredDataClass;
  cacheLane: string;
  instructionsHash: string;
  toolsHash: string;
  toolCount: number;
  messageCount: number;
  itemCount: number;
  maxOutputTokens: number;
  reasoningEffort?: ReasoningEffort;
  cachePrefixDrift: Record<string, unknown> | null;
  startedAt: string;
}

export interface KernelProviderRetryEvent {
  traceId: string | null;
  modelSpanId: string;
  sessionId: string;
  messageId: string | null;
  provider: string;
  model: string;
  detail: ProviderRetryDetail;
  at: string;
}

export interface KernelWireCaptureMessageComponent {
  messageId?: string | null;
  role: string;
  content: string;
  dataClass: string;
}

export interface KernelWireCaptureInput {
  instructionsHash: string;
  instructionsPreview: string;
  toolsHash: string;
  toolNames: string[];
  messages: KernelWireCaptureMessageComponent[];
  recalledMemoryIds: string[];
  dataClass: StoredDataClass;
}

export interface ContextManifestMemoryCandidate {
  id: string;
  source: "vault_memory" | "cognitive_wiki" | "cognitive_candidate" | "cognitive_note" | "wiki_directory" | "retired_history";
  kind: string;
  version?: number | null;
  contentHash: string;
  score?: number | null;
  rank?: number | null;
  decision: "included" | "suppressed";
  reason: string;
  dataClass: StoredDataClass;
}

export interface ContextManifestRuleCandidate {
  id: string;
  ruleKey?: string | null;
  version?: number | null;
  contentHash: string;
  decision: "applied" | "candidate" | "suppressed" | "excluded" | "conflict";
  reason: string;
  byRuleId?: string | null;
  dataClass: StoredDataClass;
}

export interface ContextManifestDynamicBlock {
  name: string;
  contentHash: string;
  tokenEstimate: number;
  dataClass: StoredDataClass;
  included: boolean;
  reason?: string;
  publicPreview?: string;
}

export interface TraceBlobSourceRef {
  sourceKind: string;
  sourceId: string;
  sourceVersion?: string | null;
  sensitive?: boolean;
}

export interface ContextContributionDiagnostics {
  memoryCandidates?: ContextManifestMemoryCandidate[];
  rules?: ContextManifestRuleCandidate[];
  sourceRefs?: TraceBlobSourceRef[];
}

export interface ContextManifest {
  schemaVersion: 1;
  stepIndex: number;
  instructions: {
    contentHash: string;
    protocolHash: string;
    identityHashes: Record<string, string>;
    tokenEstimate: number;
  };
  history: {
    windowAnchorMessageId: string | null;
    compactionCutoffMessageId: string | null;
    messageIds: string[];
    excludedMessageCount: number;
    excludedReasons: Record<string, number>;
    itemOrderHash: string;
    currentTurnItemStart: number | null;
  };
  memoryCandidates: ContextManifestMemoryCandidate[];
  rules: ContextManifestRuleCandidate[];
  dynamicBlocks: ContextManifestDynamicBlock[];
  tools: Array<{ name: string; schemaHash: string; effectiveMode: string }>;
  tokenEstimate: {
    instructions: number;
    tools: number;
    items: number;
    total: number;
  };
  egress: {
    scope: ChannelDataScope;
    dataClass: StoredDataClass;
    allowRestricted: boolean;
    trustedConversation: boolean;
  };
  segmentedContext?: {
    activeBlockCount: number;
    hiddenMessageCount: number;
    estimatedRawTokens: number;
    estimatedProjectedTokens: number;
  };
  wireInputHash: string;
}

export interface KernelToolTraceSink {
  onToolPermissionEvaluated?(event: {
    sessionId: string;
    messageId: string | null;
    toolName: string;
    argsHash: string;
    effectiveMode: string;
    ruleSource: "default" | "policy_rule" | "scope_escalated" | "scope_denied" | "disabled" | "egress_blocked" | "untrusted_blocked" | "schema_invalid" | "cancelled_session" | "deduplicated";
    reason?: string | null;
  }): void;
  onApprovalCreated?(event: {
    approvalId: string;
    executionId: string | null;
    sessionId: string;
    kind: string;
    bindingHash: string;
    taskId: string | null;
    taskRevision: number | null;
    attemptId: string | null;
    expiresAt: string | null;
    createdAt: string;
  }): void;
  onApprovalResolved?(event: {
    approvalId: string;
    executionId: string | null;
    sessionId: string;
    status: string;
    approvalState: string;
    waitMs: number | null;
    note?: string | null;
    resolvedAt: string;
  }): void;
}

export interface VaultMutationEvent {
  action: "upsert" | "revoke" | "purge_source";
  docId: string;
  kind?: CognitiveKind;
  version?: number;
  state?: CognitiveState;
  contentHash?: string;
  unchanged?: boolean;
  sourceRefs?: string[];
  reason?: string;
}

export interface KernelModelTraceComplete {
  traceId: string | null;
  modelSpanId: string;
  sessionId: string;
  messageId: string | null;
  reservationId: string | null;
  provider: string;
  model: string;
  roleSlot: ModelRoleSlot;
  taskKind: TelemetryTaskKind;
  responseId: string | null;
  providerRequestId: string | null;
  responseHeaders: Record<string, string>;
  finishReason: string | null;
  truncated: boolean;
  ttftMs: number | null;
  latencyMs: number;
  retryCount: number;
  usage: ModelUsage;
  cachePrefixDrift: Record<string, unknown> | null;
  wireCapture?: KernelWireCaptureInput;
  endedAt: string;
}

export interface KernelModelTraceError {
  traceId: string | null;
  modelSpanId: string;
  sessionId: string;
  messageId: string | null;
  reservationId: string | null;
  provider: string;
  model: string;
  roleSlot: ModelRoleSlot;
  taskKind: TelemetryTaskKind;
  outcome: "aborted" | "error";
  errorName: string;
  errorCode: string;
  errorMessage: string;
  httpStatus: number | null;
  providerErrorCode: string | null;
  providerRequestId: string | null;
  retryAfterMs: number | null;
  responseHeaders: Record<string, string>;
  rawErrorBody: string | null;
  partialChars: number;
  ttftMs: number | null;
  latencyMs: number;
  retryCount: number;
  cachePrefixDrift: Record<string, unknown> | null;
  wireCapture?: KernelWireCaptureInput;
  endedAt: string;
}

export interface KernelTraceSink {
  onModelStart?(event: KernelModelTraceStart): void;
  onProviderRetry?(event: KernelProviderRetryEvent): void;
  onModelComplete?(event: KernelModelTraceComplete): void;
  onModelError?(event: KernelModelTraceError): void;
}

export interface BudgetLedgerRecord {
  id: string; sessionId: string | null; provider: string; model: string; status: BudgetStatus; pool: BudgetPool;
  roleSlot: ModelRoleSlot; reservedUsd: number; actualUsd: number; inputTokens: number; cachedTokens: number;
  outputTokens: number; createdAt: string; settledAt: string | null;
}

export interface BudgetPoolSummary {
  dailyLimitUsd: number; settledUsd: number; reservedUsd: number; remainingUsd: number;
  unlimited?: boolean;
  pendingSettlementUsd?: number; pendingSettlementCount?: number;
  totalInputTokens: number; totalCachedTokens: number; totalOutputTokens: number; promptCacheHitRate: number;
}

export interface BudgetSummary {
  dayUtc: string; dailyLimitUsd: number; turnLimitUsd: number; settledUsd: number; reservedUsd: number; remainingUsd: number;
  unlimited?: boolean;
  pendingSettlementUsd?: number; pendingSettlementCount?: number;
  totalInputTokens: number; totalCachedTokens: number; totalOutputTokens: number; promptCacheHitRate: number;
  researchPool: BudgetPoolSummary;
}

export interface TurnTraceRecord {
  id: string; sessionId: string | null; messageId: string | null; roleSlot: ModelRoleSlot; provider: string; model: string;
  identityHashes: Record<string, string>; recalledMemoryIds: string[]; queryPreview: string | null; dataClass: StoredDataClass;
  inputTokens: number; cachedTokens: number; outputTokens: number; costUsd: number; latencyMs: number;
  outcomeSignal: TurnOutcomeSignal; metadata: Record<string, unknown>; createdAt: string;
}

export interface BackupInfo { filename: string; path: string; sizeBytes: number; createdAt: string; reason: string; }
export interface BackupVerificationResult { ok: boolean; integrity: string; tables: string[]; error?: string; }
export interface RecoveryReport {
  interruptedMessagesRecovered: number; staleBudgetReservationsRecovered: number; pausedWorkSessions: number;
  pausedWorkSessionIds?: string[];
  restorePaused: boolean; restorePausedReason: string | null;
}

export interface WireImagePart { mimeType: SupportedImageMime; dataBase64: string; basename?: string; }
export interface ModelInputMessage { role: "user" | "assistant"; content: string; dataClass: DataClass; images?: WireImagePart[]; messageId?: string; }

export interface ToolSchemaProperty {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description?: string; enum?: readonly (string | number | boolean)[];
  minLength?: number; maxLength?: number; minimum?: number; maximum?: number;
  items?: ToolSchemaProperty; properties?: ToolJsonSchema["properties"];
  required?: ToolJsonSchema["required"]; additionalProperties?: boolean;
}
export interface ToolJsonSchema {
  type: "object"; properties: Record<string, ToolSchemaProperty>;
  required?: readonly string[]; additionalProperties?: boolean;
}

export interface ToolDescriptor {
  name: string; description: string; parameters: ToolJsonSchema; defaultPermission: PermissionMode;
  sideEffect: boolean; egressTarget: EgressTarget; resultDataClass: StoredDataClass;
  untrustedOutput?: boolean; cognitionWrite?: boolean; disabledByDefault?: boolean;
  forbidAutoAllow?: boolean; nonSandboxWarning?: string;
}

export interface ModelToolCall {
  callId: string; name: string; argumentsJson: string; vendorExtra?: Record<string, unknown>;
  providerContext?: {
    openAIReasoning?: Record<string, unknown>[];
    anthropicThinking?: Array<{ type: "thinking"; thinking: string; signature: string } | { type: "redacted_thinking"; data: string }>;
    deepseekReasoning?: string;
  };
}
export type ModelConversationItem =
  | ({ type: "message" } & ModelInputMessage)
  | ({ type: "function_call"; dataClass: DataClass } & ModelToolCall)
  | { type: "function_call_output"; callId: string; output: string; dataClass: DataClass };

export interface ModelUsage { inputTokens: number; cachedTokens: number; outputTokens: number; estimatedCostUsd: number; }

export interface ModelStreamRequest {
  resolvedModel?: { provider: ModelProvider; name: string; model: string; protocol: string; isCrossProvider: boolean; endpointFingerprint: string };
  allowCrossProviderRestricted?: boolean;
  projectionIdentity?: ModelProjection;
  sessionId: string; parallelToolCalls?: boolean; reasoningEffort?: ReasoningEffort; reasoningSummary?: boolean;
  omitReasoningParameters?: boolean; messageId?: string; roleSlot?: ModelRoleSlot; pool?: BudgetPool;
  taskKind?: TelemetryTaskKind; traceId?: string; spanId?: string; stepIndex?: number; identityHashes?: Record<string, string>;
  recalledMemoryIds?: string[]; contextDataClasses?: DataClass[]; queryPreview?: string; instructions: string;
  messages: ModelInputMessage[]; items?: ModelConversationItem[]; currentTurnItemStart?: number;
  tools?: ToolDescriptor[]; maxOutputTokens: number; allowRestrictedModelEgress?: boolean;
  estimatedReserveUsd?: number; signal?: AbortSignal; metadata?: Record<string, unknown>;
}

export type ModelStreamChunk =
  | { type: "delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call"; call: ModelToolCall }
  | { type: "completed"; text: string; toolCalls?: ModelToolCall[]; usage: ModelUsage; responseId?: string; finishReason?: string; providerRequestId?: string; responseHeaders?: Record<string, string> };

export interface ModelProviderRequest {
  sessionId?: string; promptCacheKey?: string; parallelToolCalls?: boolean; currentTurnItemStart?: number;
  reasoningEffort?: ReasoningEffort; reasoningSummary?: boolean; omitReasoningParameters?: boolean; onRetry?: (detail?: ProviderRetryDetail) => void;
  instructions: string; messages: Array<Omit<ModelInputMessage, "dataClass" | "messageId">>;
  items?: Array<({ type: "message" } & Omit<ModelInputMessage, "dataClass" | "messageId">) | ({ type: "function_call" } & ModelToolCall) | { type: "function_call_output"; callId: string; output: string }>;
  tools?: ToolDescriptor[]; maxOutputTokens: number; signal?: AbortSignal;
}

export interface ModelProvider {
  readonly name: string; readonly model: string; readonly isMock: boolean;
  stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown>;
}

export interface ToolExecutionRecord {
  id: string; sessionId: string; messageId: string | null; toolName: string; args: Record<string, unknown>;
  argsHash: string; idempotencyKey: string | null; permissionMode: PermissionMode | "host_policy" | "provider_native" | "explicit_approval" | "isolated_execution" | "unobserved"; status: ToolExecutionStatus;
  approvalState?: ApprovalState; executionState?: ExecutionState;
  operationId?: string | null; taskId?: string | null; taskRevision?: number | null; attemptId?: string | null;
  targetVersion?: string | null; expiresAt?: string | null;
  sideEffect: boolean; dataClass: StoredDataClass; result: unknown; errorText: string | null;
  createdAt: string; updatedAt: string;
}

export interface StructuredFactCard {
  kind: "tool_batch" | "work_session" | "daily_brief"; title: string;
  status: "completed" | "partial" | "failed" | "awaiting_approval" | "unknown" | "running" | "paused" | "cancelled";
  succeededCount: number; failedCount: number; pendingCount: number; unknownCount: number;
  items: Array<{ label: string; status: string; detail?: string; sideEffect?: boolean }>;
  artifacts?: Array<{ id: string; title: string; kind: string }>;
}

export interface RuntimeEventEnvelope {
  eventSeq?: number;
  emittedAt?: string;
  originDeviceId?: string;
}

export type RuntimeEvent = (
  | { type: "messages.superseded"; sessionId: string; messageIds: string[] }
  | { type: "message.created"; sessionId: string; message: MessageRecord }
  | { type: "message.updated"; sessionId: string; message: MessageRecord }
  | { type: "message.delta"; sessionId: string; messageId: string; delta: string }
  | { type: "message.reasoning_delta"; sessionId: string; messageId: string; delta: string }
  | { type: "message.completed"; sessionId: string; message: MessageRecord; usage?: ModelUsage }
  | { type: "message.interrupted"; sessionId: string; message: MessageRecord; reason: string }
  | { type: "message.error"; sessionId: string; message: MessageRecord; error: string }
  | { type: "turn.steered"; sessionId: string; message: MessageRecord }
  | { type: "turn.steer_applied"; sessionId: string; messageId: string; steerMessageIds: string[] }
  | { type: "tool.started"; sessionId: string; messageId: string; callId: string; toolName: string; summary: string }
  | { type: "tool.completed"; sessionId: string; messageId: string; callId: string; toolName: string; status: string; detail?: string; approval?: ApprovalRequestRecord }
  | { type: "identity.updated"; botId?: string; docKey: IdentityRevisionRecord["docKey"]; revision: IdentityRevisionRecord }
  | { type: "side_chat.relay_started"; sessionId: string; relayId: string; maxBatons: number }
  | { type: "side_chat.relay_finished"; sessionId: string; relayId: string; reason: RelayReason; messageIds: string[] }
  | { type: "side_chat.updated"; sideChat: SideChatRecord }
  | { type: "side_chat.deleted"; sessionId: string; parentSessionId: string }
  | { type: "inbox.updated"; botId?: string; approvalId: string }
  | { type: "work.updated"; sessionId: string; status: SessionStatus; factCard?: StructuredFactCard }
  | { type: "device.updated"; nodeId: string; online: boolean; label?: string; platform?: DevicePlatform; reason?: string }
  | { type: "sync.resync_required"; reason: string; oldestEventSeq: number; latestEventSeq: number }
  | { type: "system.status"; status: Record<string, unknown> }
) & RuntimeEventEnvelope;
