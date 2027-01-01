export type ExecutionSource = "user_turn" | "routine" | "api" | "evolution" | "evolution_review";

export type ExecutionModeIntent = "readonly" | "workspace_write" | "host_default" | "trusted";

export type AcpPermissionDecisionSource =
  | "host_policy"
  | "provider_native"
  | "explicit_approval"
  | "isolated_execution"
  | "unobserved";

export interface ExecutionBoundary {
  environment: "readonly" | "isolated" | "host";
  readRoots: readonly string[];
  writeRoots: readonly string[];
  network: "none" | "restricted" | "host";
  credentials: "none" | "host";
  sandboxed: boolean;
  verified: boolean;
  negotiatedMode: string | null;
  verificationDetail: string;
}

export interface NegotiatedAcpModePlan {
  matchedModeId: string | null;
  alreadyActive: boolean;
  fromAvailableModes: boolean;
  reason: string;
}

export type WorkActionKind = "git_commit" | "git_push" | "git_commit_push" | "script" | "file_write" | "command" | "unknown";

export interface WorkNotice {
  version: 1;
  code: string;
  summary: string;
  actionKind?: WorkActionKind;
  nextAction?: "resume" | "retry" | "review" | "open_work";
  diagnosticId?: string;
}

export interface WorkDiagnostic {
  command?: string;
  errorMessage?: string;
  stack?: string;
  exitCode?: number;
  stopReason?: string;
  truncated?: boolean;
  actionKind?: WorkActionKind;
  code?: string;
  createdAt: string;
}

export type DiagnosticInput = Omit<WorkDiagnostic, "createdAt">;

export type ExecutionOutcomeKind =
  | "succeeded"
  | "blocked"
  | "failed"
  | "cancelled"
  | "unknown"
  | "no_change";

export type ExecutionBlockReason =
  | "approval_required"
  | "approval_expired"
  | "permission_denied"
  | "isolation_unavailable"
  | "scope_violation"
  | "device_offline"
  | "background_paused"
  | "clarification_required"
  | "needs_human"
  | "exhausted_steps";

export interface ExecutionEvidence {
  finalMessageText?: string;
  changedFiles?: string[];
  headSha?: string | null;
  patchSha256?: string | null;
  toolSucceededCount?: number;
  toolFailedCount?: number;
  permissionDeniedCount?: number;
  approvalExpiredCount?: number;
  approvalId?: string | null;
  negotiatedMode?: string | null;
  isolationVerified?: boolean;
}

export interface ExecutionReport {
  notice?: WorkNotice;
  diagnostic?: DiagnosticInput;
}

export type ExecutionOutcome = ExecutionReport & (
  | {
      kind: "succeeded";
      taskId?: string;
      attemptId?: string;
      taskRevision?: number;
      evidence?: ExecutionEvidence;
    }
  | {
      kind: "blocked";
      taskId?: string;
      attemptId?: string;
      taskRevision?: number;
      reason: ExecutionBlockReason;
      detail: string;
      approvalId?: string | null;
      evidence?: ExecutionEvidence;
    }
  | {
      kind: "failed";
      taskId?: string;
      attemptId?: string;
      taskRevision?: number;
      reason: string;
      errorCode?: string;
      retryable: boolean;
      evidence?: ExecutionEvidence;
    }
  | {
      kind: "cancelled";
      taskId?: string;
      attemptId?: string;
      taskRevision?: number;
      reason: "user" | "superseded";
      detail?: string;
      evidence?: ExecutionEvidence;
    }
  | {
      kind: "unknown";
      taskId?: string;
      attemptId?: string;
      taskRevision?: number;
      detail: string;
      operationIds: string[];
      evidence?: ExecutionEvidence;
    }
  | {
      kind: "no_change";
      taskId?: string;
      attemptId?: string;
      taskRevision?: number;
      detail: string;
      evidence?: ExecutionEvidence;
    });
