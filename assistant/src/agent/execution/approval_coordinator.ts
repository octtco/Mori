import type { AcpStructuredQuestion } from "../contracts/acp.ts";
import { ElicitationValidationError, validateAndEncodeElicitationAnswer } from "./elicitation_answer.ts";
import fs from "node:fs";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { SideEffectLedger } from "../../kernel/tool_gateway.ts";
import type { ApprovalRequestRecord, MessageRecord, SessionRecord } from "../../types.ts";
import { isHardRedLineAllowPattern, type PermissionPolicyManager } from "../core/permission_policy.ts";
import type {
  AcpPermissionPort, ApprovalDecision, ApprovalRuntimePort, ResolutionOptions, WorkApprovalPort,
} from "../contracts/approval.ts";
import type { WorkNotice } from "../contracts/execution.ts";
import { redactSecretString } from "../observability/redaction.ts";
import type { WorkTaskSpec } from "./work_contracts.ts";

interface Permission {
  workSessionId: string;
  agentId: string;
  toolKind: string;
  riskLevel?: string;
  targets?: string[];
  cwd: string;
  worktreePath?: string;
  exactActionFingerprint: string;
  taskRevision: number;
  attemptId: string;
  resumableBackground: boolean;
  permissionFamilyKey?: string;
  rememberablePattern?: string;
  canRemember: boolean;
  grantConsumedAt?: string;
}
function permission(a: ApprovalRequestRecord) {
  return (a.details.acpElicitation ? a.details : a.details.acpPermission) as Permission;
}

// Chat is a separate, durable projection. Never copy argv, options, paths or trace payloads into it.
export function inlineAcpApproval(a: ApprovalRequestRecord): ApprovalRequestRecord {
  const { agentId, toolKind, canRemember, rememberablePattern, riskLevel } = permission(a);
  const title = "ACP 权限审批 · " + agentId + " · " + toolKind;
  return { ...a, title, summary: "请在审批卡中核对操作详情。", decisionNote: null,
    details: {
      riskLevel: a.details.riskLevel ?? riskLevel,
      ...(a.details.acpElicitation === true ? { acpElicitation: true } : {}),
      acpPermission: { agentId, toolKind, workSessionId: a.sessionId, canRemember,
        rememberablePattern: rememberablePattern ?? null },
    } };
}

export class ApprovalCoordinator {
  constructor(private db: KernelDatabase, private ledger: SideEffectLedger, private runtime: ApprovalRuntimePort,
    private work: WorkApprovalPort, private executor: AcpPermissionPort, private policy: PermissionPolicyManager) {}

  chatSessionId(owner: SessionRecord) {
    if (owner.kind === "bot") return owner.id;
    if (owner.kind !== "work") return null;
    if (owner.parentSessionId) return owner.parentSessionId;
    // Scheduled evolution has no conversational parent. Its notices belong to the primary chat.
    const source = owner.taskSpecJson && (JSON.parse(owner.taskSpecJson) as WorkTaskSpec).sourceKind;
    return source === "evolution" || source === "evolution_review" ? this.db.getOrCreatePrimaryBotSession().id : null;
  }

  private post(a: ApprovalRequestRecord, resolution?: WorkNotice) {
    const owner = this.db.getSession(a.sessionId);
    if (!owner) return;
    const parent = this.chatSessionId(owner);
    if (!parent) return;
    const key = resolution ? "resolutionMessageId" : "chatMessageId";
    if (a.details[key]) return;
    const card = inlineAcpApproval(a);
    const notice = resolution ?? this.work.approvalNotice(a);
    const title = redactSecretString(owner.title).value.slice(0, 100);
    const workSessionId = a.sessionId;
    const message = this.db.insertMessage({
      sessionId: parent, role: "assistant", status: "committed", dataClass: owner.dataClass,
      content: notice.summary,
      metadata: {
        ...(!resolution ? { inlineApprovals: [card] } : {}),
        workerDigest: { workSessionId, title, finalStatus: "paused", approvalId: a.id, attentionLevel: "L2",
          kind: "paused", pauseReason: notice.summary, notice },
        workSessionCard: { workSessionId, title, status: "paused" },
      },
    });
    this.ledger.updateApprovalDetails(a.id, { ...a.details, [key]: message.id, workNotice: notice });
    return message;
  }

  private emit(a: ApprovalRequestRecord, message?: MessageRecord) {
    if (message) {
      this.runtime.emit({ type: "message.created", sessionId: message.sessionId, message });
      this.runtime.emit({ type: "message.completed", sessionId: message.sessionId, message });
    }
    this.runtime.emit({ type: "inbox.updated", approvalId: a.id });
    const owner = this.db.getSession(a.sessionId);
    if (owner?.kind === "work") this.runtime.emit({ type: "work.updated", sessionId: owner.id, status: owner.status });
  }

  create(input: Parameters<SideEffectLedger["createApproval"]>[0]) {
    const { approval, message } = this.db.raw.transaction(() => {
      const approval = this.ledger.createApproval(input);
      const meta = permission(approval);
      if (meta.resumableBackground) {
        const claim = this.db.raw.query(`UPDATE sessions SET task_spec_json=json_patch(task_spec_json,?)
          WHERE id=? AND kind='work' AND status='active' AND task_revision=?`)
          .run(JSON.stringify({ pendingApprovalId: approval.id, worktreePath: meta.worktreePath ?? undefined }),
            approval.sessionId, meta.taskRevision);
        if (claim.changes !== 1) throw new Error("任务已停止或换版，不能创建审批。");
      }
      return { approval, message: this.post(approval) };
    }).immediate();
    this.emit(approval, message);
    return approval;
  }

  private invalidReason(a: ApprovalRequestRecord, recovering = false) {
    const meta = permission(a);
    const ws = this.db.getSession(a.sessionId);
    if (!ws || ws.id !== meta.workSessionId || !["active", "paused"].includes(ws.status)) return "关联任务已结束或不存在。";
    if (a.taskRevision !== ws.taskRevision || a.taskRevision !== meta.taskRevision) return "任务版本已变化，请重新确认。";
    const tool = this.policy.toolRule("acp");
    if ((tool && (!tool.enabled || tool.mode === "deny"))
      || this.policy.evaluateTargets([...(meta.targets ?? []), "tool:acp", "acp"])?.decision === "deny") {
      return "当前权限规则已禁止该操作。";
    }
    if (!meta.resumableBackground) return this.executor.hasPendingPermission(a.id) ? null : "权限请求对应的进程已退出。";
    const spec = JSON.parse(ws.taskSpecJson!) as WorkTaskSpec;
    const dispatched = recovering && spec.approvalGrantId === a.id;
    if (!a.attemptId || a.attemptId !== meta.attemptId || (!dispatched && (spec.pendingApprovalId !== a.id
      || this.db.listWorkAttempts(ws.id, 1)[0]?.id !== a.attemptId))) return "任务已进入其他执行轮次，旧审批失效。";
    if (this.db.raw.query("SELECT 1 FROM approvals_executions WHERE session_id=? AND record_kind='execution' AND (status='unknown' OR execution_state='unknown') LIMIT 1")
      .get(ws.id)) return "有外部操作结果尚未核实，不能自动重试。";
    if (!meta.exactActionFingerprint || !meta.cwd || !fs.statSync(meta.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      return "原操作或工作目录已失效，无法恢复。";
    }
    return null;
  }

  resolve(id: string, decision: ApprovalDecision, options: ResolutionOptions = {}) {
    const { approval, message, error } = this.db.raw.transaction(() => {
      const a = this.ledger.getApproval(id);
      if (!a?.details.acpPermission || a.status !== "pending") throw new Error("审批已处理或不存在。");
      const meta = permission(a);
      const expired = a.expiresAt && Date.parse(a.expiresAt) <= Date.now();
      if (decision === "approve" && !expired && (this.db.getState("restore_paused") === "true"
        || this.db.getState("pause_all_background") === "true")) {
        return { approval: a, error: "后台执行已暂停，请解除暂停后再批准。" };
      }
      const error = expired ? "审批已过期，任务已暂停。" : decision === "approve" ? this.invalidReason(a) : null;
      const status = error || decision === "expire" || decision === "revoke" ? "expired"
        : decision === "approve" ? "approved" : "rejected";
      if (status === "approved" && a.details.acpElicitation) {
        const validation = validateAndEncodeElicitationAnswer(a.details.questions as AcpStructuredQuestion[], options);
        if (!validation.ok) throw new ElicitationValidationError(validation.error);
      }
      const pattern = meta.rememberablePattern;
      const remember = options.remember === true && meta.canRemember && !!pattern && !isHardRedLineAllowPattern(pattern)
        && this.policy.evaluateTargets([pattern])?.decision !== "ask";
      if (remember && status !== "expired") {
        this.policy.addRule({ decision: status === "approved" ? "allow" : "deny", pattern, source: "approval_remember" });
      }
      if (options.device) this.db.appendAuditEvent({
        eventType: "approval.device_action", sessionId: a.sessionId, actor: "user", dataClass: "public",
        payload: { approvalId: id, action: decision, device: options.device },
      });
      this.ledger.updateApprovalDetails(id, { ...a.details,
        ...(options.device ? { resolvedByDevice: options.device } : {}),
        ...(options.allowSimilar && meta.canRemember ? { allowSimilar: true } : {}),
        ...(remember ? { remember: true } : {}),
        ...(options.optionId && !a.details.acpElicitation ? { selectedOptionId: options.optionId } : {}),
      });
      const approval = this.ledger.resolveApproval(id, status, error ?? (a.details.acpElicitation ? undefined : options.note), decision === "revoke" ? "revoked" : status);
      let message: MessageRecord | undefined;
      if (status !== "approved" && meta.resumableBackground) {
        const reason = error ?? (status === "rejected" ? "操作已拒绝，任务已暂停。" : "审批已失效，任务已暂停。");
        const notice = this.work.approvalNotice(approval, reason);
        this.work.finishApprovalPause(approval, notice);
        if (decision !== "revoke" && !options.viaChat) message = this.post(approval, notice);
      }
      return { approval, message, error };
    }).immediate();
    if (approval.status === "pending") return { approval, acpDelivered: false, error };
    const meta = permission(approval);
    const response = approval.status === "approved" || approval.status === "rejected"
      ? approval.status : approval.approvalState === "revoked" ? "cancelled" : "expired";
    const acpDelivered = this.executor.resolvePermission(id, response, options.optionId, {
      note: options.note, answers: options.answers,
      allowSimilar: approval.details.allowSimilar === true, remember: approval.details.remember === true,
    });
    this.emit(approval, message);
    if (approval.status !== "approved" || !meta.resumableBackground) return { approval, acpDelivered, error };
    if (options.allowSimilar && meta.canRemember && meta.permissionFamilyKey) {
      this.executor.grantSessionApprovalKey(approval.sessionId, meta.permissionFamilyKey);
    }
    return { approval, acpDelivered, error, ...this.resume(approval) };
  }

  private resume(a: ApprovalRequestRecord) {
    try {
      const ws = this.db.getSession(a.sessionId)!;
      if (ws.status === "paused") {
        const invalid = this.invalidReason(a, true);
        if (invalid) throw new Error(invalid);
        this.work.controlWorkSession(ws.id, "resume", "已批准本次操作，请继续原任务。", { approvalGrantId: a.id });
      }
      // If the worker is still releasing, its finalizer observes the committed approval.
      return { resumedWorkSessionId: ws.id };
    } catch (err) {
      const resumeBlockedReason = redactSecretString(err instanceof Error ? err.message : String(err)).value;
      const notice = this.work.approvalNotice(a, resumeBlockedReason);
      const message = this.db.raw.transaction(() => this.post(this.ledger.getApproval(a.id)!, notice)).immediate();
      if (message) this.emit(a, message);
      return { resumeBlockedReason };
    }
  }

  consume(id: string, workId: string, revision: number, attemptId: string, agentId: string, cwd: string, fingerprint: string) {
    return this.db.raw.transaction(() => {
      const a = this.ledger.getApproval(id);
      if (!a || a.status !== "approved" || a.sessionId !== workId || a.taskRevision !== revision) return false;
      const meta = permission(a);
      if (!meta?.resumableBackground || meta.grantConsumedAt || meta.cwd !== cwd || meta.agentId !== agentId
        || meta.exactActionFingerprint !== fingerprint || a.attemptId !== meta.attemptId || meta.taskRevision !== revision
        || this.work.getActiveAttemptId(workId) !== attemptId) return false;
      const bound = this.db.raw.query("SELECT 1 FROM sessions WHERE id=? AND status='active' AND task_revision=? AND json_extract(task_spec_json,'$.approvalGrantId')=?")
        .get(workId, revision, id);
      if (!bound) return false;
      this.ledger.updateApprovalDetails(id, { ...a.details, acpPermission: { ...meta,
        grantConsumedAt: new Date().toISOString(), consumedByAttemptId: attemptId } });
      return true;
    }).immediate();
  }

  recover(now = Date.now()) {
    if (this.db.getState("restore_paused") === "true") return;
    for (const a of this.ledger.listApprovals("pending")) {
      if (!permission(a)?.workSessionId) continue;
      if (a.expiresAt && Date.parse(a.expiresAt) <= now) {
        this.resolve(a.id, "expire");
      } else if (!a.details.chatMessageId) {
        const message = this.db.raw.transaction(() => this.post(this.ledger.getApproval(a.id)!)).immediate();
        if (message) this.emit(a, message);
      }
    }
    if (this.db.getState("pause_all_background") === "true") return;
    const rows = this.db.raw.query<{ id: string }, []>(`SELECT a.id FROM approvals_executions a JOIN sessions s ON a.session_id=s.id
      WHERE a.record_kind='approval' AND a.status='approved' AND s.status='paused' AND s.task_revision=a.task_revision
        AND json_extract(a.details_json,'$.acpPermission.resumableBackground')=1
        AND json_extract(a.details_json,'$.acpPermission.grantConsumedAt') IS NULL
        AND json_extract(a.details_json,'$.resolutionMessageId') IS NULL
        AND a.id IN (json_extract(s.task_spec_json,'$.pendingApprovalId'),json_extract(s.task_spec_json,'$.approvalGrantId'))`).all();
    for (const { id } of rows) {
      const a = this.ledger.getApproval(id)!;
      if (!this.work.isRunning(a.sessionId)) this.resume(a);
    }
  }
}
