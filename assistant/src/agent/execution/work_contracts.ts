import type {
  NodeExecutionPolicy, SessionRecord, StoredDataClass, StructuredFactCard, TraceRootKind, WorkHandoffContext,
} from "../../types.ts";
import type { TemporaryConstraintOverride } from "../cognition/constraint_resolver.ts";
import type { ExecutionModeIntent, ExecutionOutcome, ExecutionSource } from "../contracts/execution.ts";

export class WorkControlConflictError extends Error {
  public readonly currentTaskRevision: number;
  constructor(message: string, currentTaskRevision: number) {
    super(message);
    this.name = "WorkControlConflictError";
    this.currentTaskRevision = currentTaskRevision;
  }
}

export interface ArtifactRecord {
  id: string; sessionId: string; title: string; kind: "markdown" | "text" | "json" | "file_ref";
  content: string; version: number; dataClass: StoredDataClass; createdAt: string; updatedAt: string;
}

export type WorkExecutorChoice = "internal" | "acp" | "agy_cli" | "agy" | "claude_code" | "codex" | "opencode" | "pi" | "custom";
export const VALID_EXECUTOR_CHOICES = new Set<string>(["internal", "acp", "agy_cli", "agy", "claude_code", "codex", "opencode", "pi", "custom"]);
export const VALID_NODE_POLICIES = new Set<NodeExecutionPolicy>(["local", "any_online", "pinned_node"]);

type DeliveryTrace = { traceId: string; spanId: string; rootKind: TraceRootKind };
export interface WorkDeliveryIntent {
  eventId: string;
  deliveryKey: string;
  attentionLevel: "L0" | "L1" | "L2";
  kind: "completed" | "paused" | "clarification" | "waiting_for_device" | "failed" | "cancelled";
  state: "pending" | "claimed" | "delivered" | "suppressed";
  batchId?: string | null;
  leaseUntil?: string | null;
  deliveredMessageId?: string | null;
  approvalId?: string | null;
  approvalAlreadyNotified?: boolean;
  factCard?: StructuredFactCard;
  summaryPayload?: { output: string; length: number; artifactId?: string; trace?: DeliveryTrace; midTaskDisconnect?: boolean };
  createdAt: string;
  updatedAt: string;
}

export type DeliveryItem = { work: SessionRecord; spec: WorkTaskSpec; intent: WorkDeliveryIntent; parentId: string };

export interface WorkReview {
  attemptId: string;
  verdict: "passed" | "failed" | "inconclusive";
  blockers: string[];
  advisories: string[];
  evidenceUnverified?: boolean;
}

export interface WorkAcceptance {
  attemptId: string;
  status: "passed" | "advisory" | "needs_human" | "reworking";
  defects: string[];
  review?: WorkReview;
}

export interface WorkLiveProgress {
  stage: "starting" | "thinking" | "tool" | "streaming" | "stalled" | "finishing";
  toolName?: string | null;
  stepState?: string | null;
  textSnippet?: string | null;
  thoughtSnippet?: string | null;
  stalled?: boolean;
  updatedAt: string;
}

export interface WorkScopeViolation {
  violatedFiles: string[];
  reason: string;
}

export interface WorkTaskSpec {
  deliveryIntent?: WorkDeliveryIntent | null;
  sourceKind?: ExecutionSource;
  approvalGrantId?: string;
  sourceMessageIds?: string[];
  sourceRevision?: number;
  reworkCount?: number;
  continuationCount?: number;
  internalReworkInstruction?: string;
  lastAcceptance?: WorkAcceptance;
  shadowReview?: WorkReview;
  goal: string; parentSessionId: string | null; pendingUpdates: Array<{ id?: string; text: string; createdAt: string }>;
  pendingRevision?: number | null;
  confirmedNotes?: string[]; pauseReason?: string;
  projectId?: string | null; taskKind?: string | null; domain?: string | null;
  temporaryOverrides?: TemporaryConstraintOverride[]; sharedSideChatRuleIds?: string[];
  profile?: "general" | "coding"; clarificationCount?: number; allowRestrictedModelEgress?: boolean;
  pendingClarification?: { question: string; requestedAt: string; suggestedAnswer?: string } | null;
  confirmedAnswers?: Record<string, string>;
  executor?: WorkExecutorChoice;
  acpAgentId?: string | null;
  cwd?: string | null;
  requireHardBudgetCap?: boolean;
  externalConversationId?: string | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  changedFiles?: string[];
  diffSummary?: string | null;
  handoffFromWorkSessionId?: string | null;
  handoffContext?: WorkHandoffContext | null;
  nodeId?: string;
  requestedNodeId?: string | null;
  nodePolicy?: NodeExecutionPolicy;
  waitingForNodeId?: string | null;
  waitingForDeviceSince?: string | null;
  waitingForDeviceReason?: string | null;
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  scopeViolation?: WorkScopeViolation | null;
  scopeStatus?: "scope_verified" | "scope_unverified" | "scope_violation";
  locationHints?: string[];
  executionModeIntent?: ExecutionModeIntent;
  requireVerifiedBoundary?: boolean;
  backgroundApprovalPolicy?: "wait" | "pause_and_release";
  pendingApprovalId?: string | null;
  lastOutcome?: ExecutionOutcome | null;
  lastFinalMessageText?: string | null;
  lastExecutionBoundary?: {
    agentId?: string | null;
    environment: "readonly" | "isolated" | "host";
    verified: boolean;
    negotiatedMode: string | null;
  } | null;
  /** Immutable patch-provenance binding stamped at spawn time for read-only cross-review sessions. */
  reviewBinding?: {
    proposalId: string;
    headSha: string;
    patchSha256: string;
  } | null;
}
