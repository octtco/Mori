import type { SideEffectLedger } from "../../kernel/tool_gateway.ts";
import type { ApprovalRequestRecord, DeviceContext, RuntimeEvent, SessionRecord } from "../../types.ts";
import type { WorkNotice } from "./execution.ts";

export interface ApprovalRuntimePort {
  emit(event: RuntimeEvent): void;
}

export interface WorkApprovalPort {
  approvalNotice(approval: ApprovalRequestRecord, detail?: string): WorkNotice;
  finishApprovalPause(approval: ApprovalRequestRecord, notice: WorkNotice): void;
  controlWorkSession(id: string, action: "resume", note: string, options: { approvalGrantId: string }): void;
  getActiveAttemptId(id: string): string | null;
  isRunning(id: string): boolean;
}

export interface AcpPermissionPort {
  hasPendingPermission(approvalId: string): boolean;
  resolvePermission(
    approvalId: string, decision: "approved" | "rejected" | "cancelled" | "expired",
    optionId?: string, options?: Pick<ResolutionOptions, "allowSimilar" | "remember" | "note" | "answers">,
  ): boolean;
  grantSessionApprovalKey(workSessionId: string, permissionFamilyKey: string): void;
}

export type ApprovalDecision = "approve" | "reject" | "expire" | "revoke";
export interface ResolutionOptions {
  note?: string;
  answers?: Record<string, unknown>;
  remember?: boolean;
  allowSimilar?: boolean;
  optionId?: string;
  device?: DeviceContext;
  viaChat?: boolean;
}

export interface ApprovalCoordinatorPort {
  create(input: Parameters<SideEffectLedger["createApproval"]>[0]): ApprovalRequestRecord;
  resolve(id: string, decision: ApprovalDecision, options?: ResolutionOptions): {
    approval: ApprovalRequestRecord;
    acpDelivered: boolean;
    error?: string | null;
    resumedWorkSessionId?: string;
    resumeBlockedReason?: string;
  };
  consume(id: string, workId: string, revision: number, attemptId: string, agentId: string, cwd: string, fingerprint: string): boolean;
  chatSessionId(owner: SessionRecord): string | null;
  recover(now?: number): void;
}
