import type { RootCause } from "./evolution_candidates.ts";
import type { StructuredReviewFinding } from "../execution/structured_review.ts";
import type { PathFenceViolation } from "./evolution_path_fence.ts";

export const SELF_EVOLUTION_STATUSES = [
  "draft",
  "implementing",
  "verifying",
  "reviewing",
  "awaiting_approval",
  "apply_blocked",
  "needs_attention",
  "merging",
  "applied",
  "rolled_back",
  "rollback_failed",
  "rejected",
  "failed",
] as const;

export type SelfEvolutionStatus = (typeof SELF_EVOLUTION_STATUSES)[number];

export const SELF_EVOLUTION_APPLY_BLOCK_CODES = [
  "dirty_main_working_tree", "main_repo_status_failed", "main_head_read_failed", "git_merge_failed", "git_merge_cleanup_failed",
  "evolution_branch_missing", "evolution_worktree_missing", "toctou_worktree_head_mismatch", "toctou_dirty_worktree",
  "toctou_binding_hash_mismatch", "toctou_commit_drift", "pre_merge_path_fence_blocked",
  "cross_review_invalid", "verify_gate_invalid", "metadata_missing", "approval_invalid",
] as const;

export type SelfEvolutionApplyBlockCode = (typeof SELF_EVOLUTION_APPLY_BLOCK_CODES)[number];

export interface SelfEvolutionApplyBlock {
  code: SelfEvolutionApplyBlockCode;
  reason: string;
  retryable: boolean;
  blockedAt: string;
}

export type SelfEvolutionAttentionCode =
  | "diff_budget_exceeded"
  | "revision_cap_reached"
  | "no_change"
  | "revision_no_change"
  | "review_protocol_error"
  | "review_incomplete"
  | "approval_required"
  | "permission_denied"
  | "approval_expired"
  | "implement_failed"
  | "verify_failed";

export const SELF_EVOLUTION_CATEGORIES = [
  "agent_code_fix",
  "acp_routing",
  "memory_or_prompt",
] as const;

export type SelfEvolutionCategory = (typeof SELF_EVOLUTION_CATEGORIES)[number];

export function isSelfEvolutionStatus(value: unknown): value is SelfEvolutionStatus {
  return typeof value === "string" && (SELF_EVOLUTION_STATUSES as readonly string[]).includes(value);
}

export function isSelfEvolutionCategory(value: unknown): value is SelfEvolutionCategory {
  return typeof value === "string" && (SELF_EVOLUTION_CATEGORIES as readonly string[]).includes(value);
}

export interface SelfEvolutionVerifySummary {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  outputPreview: string;
  artifactPath: string;
  ranAt: string;
}

export interface SelfEvolutionCrossReview {
  reviewerAgentId: string;
  verdict: "approved" | "changes_requested";
  summary: string;
  findings: string[];
  structuredFindings?: StructuredReviewFinding[];
  blockerCount?: number;
  advisoryCount?: number;
  headSha?: string | null;
  patchSha256?: string | null;
  readonlyBoundaryVerified?: boolean;
  reviewAttemptId?: string | null;
  workSessionId: string | null;
  allowSameAgentFallback: boolean;
  reviewedAt: string;
  decisionPointSummary?: string;
}

export const DIFF_LIMITS = { prodFiles: 5, prodNetAdded: 200, totalAdded: 800, newRuntimeDeps: 0 };
export type Metric = keyof typeof DIFF_LIMITS;
export type DiffBudget = Record<Metric, number> & { exceeded: Metric[]; splitSuggestions: string[] };

export interface SelfEvolutionProposal {
  rootCauseKey?: string;
  diffBudget?: DiffBudget;
  id: string;
  title: string;
  summary: string;
  rationale: string;
  category: SelfEvolutionCategory;
  status: SelfEvolutionStatus;
  evidenceRefs: string[];
  implementerAgentId: string | null;
  reviewerAgentId: string | null;
  targetFiles: string[];
  sessionId: string | null;
  baseCommitSha: string | null;
  headSha: string | null;
  patchSha256: string | null;
  branchName: string | null;
  worktreePath: string | null;
  changedFiles: string[];
  pathFencePassed: boolean;
  pathFenceViolations: PathFenceViolation[];
  verifyPassed: boolean;
  verifySummary: SelfEvolutionVerifySummary | null;
  crossReview: SelfEvolutionCrossReview | null;
  approvalId: string | null;
  preMergeHeadSha: string | null;
  mergedCommitSha: string | null;
  rollbackReason: string | null;
  rollbackBlockedReason: string | null;
  applyBlock?: SelfEvolutionApplyBlock | null;
  requiresManualIntervention: boolean;
  attentionCode?: SelfEvolutionAttentionCode | null;
  attentionReason?: string | null;
  retentionExpiresAt?: string | null;
  recoveryPatchPath?: string | null;
  rejectionReason: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSelfEvolutionProposalInput extends RootCause {
  title: string;
  summary: string;
  rationale: string;
  category?: SelfEvolutionCategory;
  evidenceRefs: string[];
  implementerAgentId?: string;
  reviewerAgentId?: string;
  targetFiles?: string[];
  sessionId?: string;
}
