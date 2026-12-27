import type { SessionStatus, WorkAttemptRecord } from "../../types.ts";

export type WorkAttemptStatus = WorkAttemptRecord["status"];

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

export type ExecutionOutcome =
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
    };

export interface ReducedAttemptState {
  attemptStatus: WorkAttemptStatus;
  sessionStatus: SessionStatus;
  traceStatus: "ok" | "error" | "aborted" | "paused";
  traceErrorCode: string | null;
  pauseReason: string | null;
  errorText: string | null;
}

/**
 * Single authoritative reduction from an `ExecutionOutcome` to DB attempt status,
 * client-compatible session status, and observability trace status.
 */
export function reduceExecutionOutcome(outcome: ExecutionOutcome): ReducedAttemptState {
  switch (outcome.kind) {
    case "succeeded":
      return {
        attemptStatus: "completed",
        sessionStatus: "completed",
        traceStatus: "ok",
        traceErrorCode: null,
        pauseReason: null,
        errorText: null,
      };
    case "blocked":
      return {
        attemptStatus: "paused",
        sessionStatus: "paused",
        traceStatus: (
          outcome.reason === "approval_expired"
          || outcome.reason === "permission_denied"
          || outcome.reason === "isolation_unavailable"
          || outcome.reason === "scope_violation"
        ) ? "error" : "paused",
        traceErrorCode: `work_blocked_${outcome.reason}`,
        pauseReason: outcome.detail,
        errorText: outcome.detail,
      };
    case "failed":
      return {
        attemptStatus: "failed",
        sessionStatus: "paused",
        traceStatus: "error",
        traceErrorCode: outcome.errorCode ?? "work_attempt_failed",
        pauseReason: outcome.reason,
        errorText: outcome.reason,
      };
    case "cancelled":
      return {
        attemptStatus: outcome.reason === "superseded" ? "superseded" : "cancelled",
        sessionStatus: "cancelled",
        traceStatus: "aborted",
        traceErrorCode: outcome.reason === "superseded" ? "work_attempt_superseded" : "work_attempt_cancelled",
        pauseReason: outcome.detail ?? null,
        errorText: outcome.detail ?? null,
      };
    case "unknown":
      return {
        attemptStatus: "paused",
        sessionStatus: "paused",
        traceStatus: "paused",
        traceErrorCode: "work_unknown_side_effect",
        pauseReason: outcome.detail,
        errorText: outcome.detail,
      };
    case "no_change":
      return {
        attemptStatus: "paused",
        sessionStatus: "paused",
        traceStatus: "error",
        traceErrorCode: "work_no_change",
        pauseReason: outcome.detail,
        errorText: outcome.detail,
      };
  }
}

export interface AcpOutcomeDerivationInput {
  taskId: string;
  attemptId: string;
  taskRevision: number;
  stopReason: string;
  cancelled?: boolean;
  cancellationSource?: "user" | "superseded" | "approval_release" | "permission_denied" | "approval_expired" | "provider" | "shutdown";
  promptError?: string;
  promptErrorCode?: string | null;
  pauseDetail?: string;
  backgroundApprovalBlocked?: { approvalId: string; toolTitle: string } | null;
  permissionExpiredCount: number;
  permissionDeniedCount: number;
  lastPermissionFailure?: { kind: "expired" | "denied"; toolTitle: string; approvalId?: string | null } | null;
  changedFiles: string[];
  headSha?: string | null;
  toolSucceededCount: number;
  toolFailedCount: number;
  /** True ONLY when a real tool execution or permission recovery succeeded AFTER the last permission denial/expiry. */
  recoveredAfterPermissionFailure?: boolean;
  finalMessageText: string;
  negotiatedMode?: string | null;
  isolationVerified?: boolean;
}

/**
 * Derives an authoritative `ExecutionOutcome` from structured ACP runtime signals.
 * Prevents approval expirations, permission denials, and background blocks from
 * silently completing as `succeeded` when the agent exits with `end_turn`.
 */
export function deriveAcpExecutionOutcome(input: AcpOutcomeDerivationInput): ExecutionOutcome {
  const base = {
    taskId: input.taskId,
    attemptId: input.attemptId,
    taskRevision: input.taskRevision,
    evidence: {
      finalMessageText: input.finalMessageText,
      changedFiles: input.changedFiles,
      headSha: input.headSha ?? null,
      toolSucceededCount: input.toolSucceededCount,
      toolFailedCount: input.toolFailedCount,
      permissionDeniedCount: input.permissionDeniedCount,
      approvalExpiredCount: input.permissionExpiredCount,
      approvalId: input.backgroundApprovalBlocked?.approvalId ?? input.lastPermissionFailure?.approvalId ?? null,
      negotiatedMode: input.negotiatedMode ?? null,
      isolationVerified: input.isolationVerified,
    } satisfies ExecutionEvidence,
  };

  const source = input.cancellationSource ?? (input.cancelled ? "user" : undefined);
  if (source === "user" || source === "superseded") {
    return { ...base, kind: "cancelled", reason: source, detail: source === "user" ? "用户已取消任务。" : "任务已被新版本取代。" };
  }

  if (input.backgroundApprovalBlocked || source === "approval_release") {
    const { approvalId, toolTitle } = input.backgroundApprovalBlocked ?? {};
    return {
      ...base,
      kind: "blocked",
      reason: "approval_required",
      approvalId,
      detail: approvalId ? "后台任务等待人工审批（" + approvalId + "：" + toolTitle + "），已释放执行进程；批准后可继续执行。"
        : "后台任务等待人工审批，已释放执行进程。",
    };
  }

  // Guard against silent false-completion (B1): once a permission is denied or expires,
  // earlier read-only approvals or plain-text refusal prose MUST NOT mask the failure into `succeeded`.
  // Only verified work succeeding AFTER the last permission failure can recover `succeeded`.
  if (source === "permission_denied" || source === "approval_expired"
    || ((input.permissionExpiredCount > 0 || input.permissionDeniedCount > 0)
      && (input.stopReason === "cancelled" || !input.recoveredAfterPermissionFailure))) {
    const expired = source === "approval_expired" || (source !== "permission_denied"
      && input.permissionExpiredCount > 0 && input.lastPermissionFailure?.kind !== "denied");
    const toolLabel = input.lastPermissionFailure?.toolTitle ? `「${input.lastPermissionFailure.toolTitle}」` : "";
    return {
      ...base,
      kind: "blocked",
      reason: expired ? "approval_expired" : "permission_denied",
      approvalId: input.lastPermissionFailure?.approvalId ?? null,
      detail: expired
        ? `权限审批${toolLabel}已过期，任务已暂停。`
        : `操作${toolLabel}权限被拒绝，任务已暂停。`,
    };
  }

  if (source === "shutdown") {
    return { ...base, kind: "failed", errorCode: "acp_shutdown", reason: "服务关闭，代理执行中断。", retryable: true };
  }
  if (source === "provider" || (input.stopReason === "cancelled" && !input.promptErrorCode)) {
    return { ...base, kind: "failed", errorCode: "acp_provider_cancelled", reason: "外部代理自行中断了执行，任务未完成。", retryable: true };
  }

  if (input.promptError) {
    if (input.promptErrorCode === "isolation_unavailable") {
      return {
        ...base,
        kind: "blocked",
        reason: "isolation_unavailable",
        detail: input.promptError,
      };
    }
    if (input.pauseDetail) {
      return {
        ...base,
        kind: "blocked",
        reason: "exhausted_steps",
        detail: input.pauseDetail,
      };
    }
    return {
      ...base,
      kind: "failed",
      reason: input.promptError,
      errorCode: input.promptErrorCode ?? "acp_execution_error",
      retryable: input.promptErrorCode === "acp_execution_timeout" || input.promptErrorCode === "acp_idle_stall",
    };
  }

  if (input.stopReason === "refusal") {
    return {
      ...base,
      kind: "failed",
      reason: "外部编码代理拒绝执行当前请求（stopReason=refusal）。",
      errorCode: "acp_refusal",
      retryable: false,
    };
  }

  if (input.stopReason !== "end_turn") {
    return {
      ...base,
      kind: "blocked",
      reason: "exhausted_steps",
      detail: input.pauseDetail || `外部编码代理以非完成状态结束（stopReason=${input.stopReason}）。`,
    };
  }

  return { ...base, kind: "succeeded" };
}
