import type { SessionStatus, WorkAttemptRecord } from "../../types.ts";
import { buildWorkNotice, classifyWorkAction, isWorkActionKind, type WorkNotice } from "./work_notice.ts";
import type { DiagnosticInput } from "./work_diagnostics.ts";
import { redactSecretString } from "../observability/redaction.ts";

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

interface ExecutionReport {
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

export interface ReducedAttemptState extends ExecutionReport {
  attemptStatus: WorkAttemptStatus;
  sessionStatus: SessionStatus;
  traceStatus: "ok" | "error" | "aborted" | "paused";
  traceErrorCode: string | null;
  pauseReason: string | null;
  errorText: string | null;
}

function pauseReport(outcome: Exclude<ExecutionOutcome, { kind: "succeeded" | "cancelled" }>) {
  const input = outcome.diagnostic;
  const action = input?.actionKind ?? outcome.notice?.actionKind;
  const detail = outcome.kind === "failed" ? outcome.reason : outcome.detail;
  let code: string = outcome.kind;
  if (outcome.kind === "blocked") {
    code = outcome.reason;
    if (code === "exhausted_steps") {
      if (input?.stopReason === "acp_idle_stall") code = "acp_idle_stall";
      else if (["length", "max_tokens", "max_output_tokens"].includes(input?.stopReason ?? "")) code = "output_truncated";
      else if (detail.startsWith("浏览器已交由用户接管")) code = "browser_handoff";
    }
  } else if (outcome.kind === "failed") {
    code = outcome.errorCode ?? "failed";
    if (code === "failed" && /timed out|执行超时/i.test(detail)) code = "execution_timeout";
    if (code === "failed" && detail.endsWith("(V05).")) code = "restricted_egress";
  }
  const notice = buildWorkNotice(code, isWorkActionKind(action) ? action : undefined);
  const diagnostic = { ...input, code, actionKind: notice.actionKind, errorMessage: input?.errorMessage ?? detail };
  return { notice, diagnostic, pauseReason: notice.summary, errorText: notice.summary };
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
        ...pauseReport(outcome),
      };
    case "failed":
      return {
        attemptStatus: "failed",
        sessionStatus: "paused",
        traceStatus: "error",
        traceErrorCode: outcome.errorCode ?? "work_attempt_failed",
        ...pauseReport(outcome),
      };
    case "cancelled":
      return {
        attemptStatus: outcome.reason === "superseded" ? "superseded" : "cancelled",
        sessionStatus: "cancelled",
        traceStatus: "aborted",
        traceErrorCode: outcome.reason === "superseded" ? "work_attempt_superseded" : "work_attempt_cancelled",
        pauseReason: outcome.reason === "user" ? "用户已取消任务。" : "任务已被新版本取代。",
        errorText: outcome.reason === "user" ? "用户已取消任务。" : "任务已被新版本取代。",
      };
    case "unknown":
      return {
        attemptStatus: "paused",
        sessionStatus: "paused",
        traceStatus: "paused",
        traceErrorCode: "work_unknown_side_effect",
        ...pauseReport(outcome),
      };
    case "no_change":
      return {
        attemptStatus: "paused",
        sessionStatus: "paused",
        traceStatus: "error",
        traceErrorCode: "work_no_change",
        ...pauseReport(outcome),
      };
  }
}

export interface AcpActionInfo {
  toolTitle: string;
  command?: string | null;
  toolKind?: string;
}

export interface AcpOutcomeDerivationInput {
  taskId: string;
  attemptId: string;
  taskRevision: number;
  stopReason: string;
  cancelled?: boolean;
  cancellationSource?: "user" | "superseded" | "approval_release" | "permission_denied" | "approval_expired" | "provider" | "shutdown";
  promptError?: string;
  stack?: string;
  lastAction?: AcpActionInfo;
  promptErrorCode?: string | null;
  pauseDetail?: string;
  backgroundApprovalBlocked?: (AcpActionInfo & { approvalId: string }) | null;
  permissionExpiredCount: number;
  permissionDeniedCount: number;
  lastPermissionFailure?: (AcpActionInfo & { kind: "expired" | "denied"; approvalId?: string | null }) | null;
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
  const outcome = decideAcpOutcome(input);
  if (outcome.kind !== "blocked" && outcome.kind !== "failed") return outcome;
  const permission = outcome.kind === "blocked" && ["approval_required", "approval_expired", "permission_denied"].includes(outcome.reason);
  const action = permission ? input.backgroundApprovalBlocked ?? input.lastPermissionFailure : input.lastAction;
  const command = action?.command === undefined ? action?.toolTitle : action.command ?? undefined;
  outcome.diagnostic = {
    command, actionKind: classifyWorkAction(command, action?.toolKind), stopReason: input.stopReason,
    errorMessage: input.promptError ?? input.pauseDetail, stack: input.stack,
  };
  const { notice, diagnostic } = pauseReport(outcome);
  // Keep the full redacted signal until the store can also remove managed secrets before clipping.
  for (const key of ["command", "errorMessage", "stack", "stopReason"] as const) {
    const value = diagnostic[key];
    if (value) diagnostic[key] = redactSecretString(value).value;
  }
  return outcome.kind === "blocked"
    ? { ...outcome, detail: notice.summary, notice, diagnostic }
    : { ...outcome, reason: notice.summary, notice, diagnostic };
}

function decideAcpOutcome(input: AcpOutcomeDerivationInput): ExecutionOutcome {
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
    const approvalId = input.backgroundApprovalBlocked?.approvalId;
    return {
      ...base,
      kind: "blocked",
      reason: "approval_required",
      approvalId,
      detail: "后台任务等待人工审批。",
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
    return {
      ...base,
      kind: "blocked",
      reason: expired ? "approval_expired" : "permission_denied",
      approvalId: input.lastPermissionFailure?.approvalId ?? null,
      detail: expired ? "权限审批已过期。" : "操作权限被拒绝。",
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
