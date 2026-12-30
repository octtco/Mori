import { redactSecretString } from "../observability/redaction.ts";
import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { KernelToolGateway } from "../../kernel/tool_gateway.ts";
import type { DeviceContext, MessageRecord, PresentedTaskEntry, SessionRecord } from "../../types.ts";
import type { AssistantRuntime } from "../core/turn_loop.ts";
import type { WorkSessionManager } from "../execution/work_sessions.ts";

export type FastPathControlResult =
  | { handled: false }
  | {
      handled: true;
      fastPath: true;
      action: "approved" | "rejected" | "approval_failed" | "revoked_approval" | "cancelled_task" | "paused_task" | "aborted_stream" | "disambiguation_needed";
      session: SessionRecord;
      userMessage: MessageRecord;
      assistantMessage: MessageRecord;
      revokedApprovalIds?: string[];
      targetTaskId?: string;
      verifiedStates?: Array<{ executionId: string; status: string; executionState?: string }>;
    };

const META_OR_QUOTED_RE = /(?:帮我写|怎么写|写一句|写一段|翻译|意思是|举例|解释|改成|润色|「|」|“|”|")/;
// A: Strictly separate reversible pause/hold-send utterances from explicit terminal cancel!
const DIRECT_PAUSE_RE = /^(?:别发了|不要发了|别执行了|先别发|停止|停一下|停下|暂停|暂停一下|先停一下|先暂停|撤回|别动了)[！!。.\s]*$/;
const DIRECT_CANCEL_RE = /^(?:取消|不用发了|算了不用了)[！!。.\s]*$/;
const ORDINAL_CANCEL_RE = /^(?:刚才|上面|前面)?第\s*([一二三四五六七八九十\d]+)\s*个?(?:任务|事务)?\s*(?:不用了|取消|停掉|停了|别做了|删掉|算了)[！!。.\s]*$/;

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function parseOrdinal(token: string): number | null {
  if (/^\d+$/.test(token)) {
    const n = Number(token);
    return Number.isInteger(n) && n >= 1 ? n : null;
  }
  return CN_NUM[token] ?? null;
}

/**
 * L3 Unified Companion Orchestrator — 0ms deterministic control fast-path (V1.3 §3.1 / C09 / R05).
 * Runs BEFORE `steerSession` / `queueTurn` so urgent stop/cancel utterances never sit behind a
 * 30s streaming turn or append-only worker queue, while never false-triggering on ordinary prose.
 */
export class CompanionOrchestrator {
  constructor(
    private readonly db: KernelDatabase,
    private readonly toolGateway: KernelToolGateway,
    private readonly runtime: AssistantRuntime,
    private readonly workSessions: WorkSessionManager,
    private readonly onApprovalRevoked?: (approvalId: string) => void,
  ) {}

  private persistFastPathExchange(
    session: SessionRecord,
    userContent: string,
    assistantContent: string,
    meta: Record<string, unknown>,
    requestMeta?: { originDevice?: DeviceContext; clientMutationId?: string; clientPayloadDigest?: string },
  ) {
    const localNode = this.db.getLocalDeviceIdentity();
    const originDevice: DeviceContext = requestMeta?.originDevice ?? {
      deviceId: localNode.deviceId, platform: localNode.platform, label: localNode.label,
    };
    const userMessage = this.db.insertMessage({
      sessionId: session.id, role: "user", content: userContent, status: "committed", dataClass: "personal",
      metadata: {
        controlFastPath: true,
        originDevice,
        syncClock: this.db.tickSyncClock(),
        ...(requestMeta?.clientMutationId ? { clientMutationId: requestMeta.clientMutationId, clientPayloadDigest: requestMeta.clientPayloadDigest } : {}),
      },
    });
    this.runtime.emit({ type: "message.created", sessionId: session.id, message: userMessage, originDeviceId: originDevice.deviceId });
    const assistantMessage = this.db.insertMessage({
      sessionId: session.id, role: "assistant", content: assistantContent, status: "committed", dataClass: "personal",
      metadata: {
        controlFastPath: true,
        originDevice: { deviceId: localNode.deviceId, platform: localNode.platform, label: localNode.label },
        syncClock: this.db.tickSyncClock(),
        ...meta,
      },
    });
    this.runtime.emit({ type: "message.created", sessionId: session.id, message: assistantMessage });
    this.runtime.emit({ type: "message.completed", sessionId: session.id, message: assistantMessage });
    return { userMessage, assistantMessage };
  }

  private revoke(id: string, note: string) {
    const ledger = this.toolGateway.ledger;
    if (this.workSessions.approvals && ledger.getApproval(id)?.details.acpPermission) {
      this.workSessions.approvals.resolve(id, "revoke", { note });
      return { execution: null };
    }
    const result = ledger.revokeApproval(id, note);
    this.onApprovalRevoked?.(id);
    this.runtime.emit({ type: "inbox.updated", approvalId: id });
    return result;
  }

  public async tryHandleControlFastPath(
    sessionId: string,
    rawContent: string,
    requestMeta?: { originDevice?: DeviceContext; clientMutationId?: string; clientPayloadDigest?: string },
  ): Promise<FastPathControlResult> {
    const trimmed = rawContent.trim();
    if (!trimmed || trimmed.length > 36 || META_OR_QUOTED_RE.test(trimmed)) return { handled: false };

    const session = this.db.getSession(sessionId);
    if (!session || session.kind !== "bot" || resolveSideChatCapabilities(session).isIsolated) return { handled: false };

    const reply = /^(批准并继续|批准|同意|拒绝)(?:\s*第\s*([一二三四五六七八九十\d]+)\s*个?)?[！!。.\s]*$/.exec(trimmed);
    const coordinator = this.workSessions.approvals;
    if (reply && coordinator) {
      const ordinal = reply[2] && parseOrdinal(reply[2]);
      const target = session.lastPresentedTaskList?.find(entry => entry.index === ordinal);
      if (reply[2] && (!target || this.db.hasNewerUserMessageAfter(sessionId, target.presentedAt))) return { handled: false };
      const pending = this.toolGateway.ledger.listApprovals("pending").filter(a => {
        if (target && a.id !== target.taskId && a.sessionId !== target.taskId) return false;
        if (a.sessionId === sessionId) return true;
        const owner = this.db.getSession(a.sessionId);
        return owner?.kind === "work" && coordinator.chatSessionId(owner) === sessionId;
      });
      if (!pending.some(a => a.details.acpPermission)) return { handled: false };
      if (pending.length > 1) {
        const presentedAt = new Date().toISOString();
        const list = pending.map((a, i) => ({ index: i + 1, taskId: a.id, presentedAt,
          title: redactSecretString(this.db.getSession(a.sessionId)?.title ?? "待确认操作").value.slice(0, 100)
            + "（" + a.id.slice(-6) + "）" }));
        this.db.setLastPresentedTaskList(sessionId, list);
        const text = list.map(item => item.index + ". " + item.title).join("\n") + "\n请指定序号，例如「批准第二个」或「拒绝第二个」。";
        const exchange = this.persistFastPathExchange(session, trimmed, text, { fastPathAction: "disambiguation_needed" }, requestMeta);
        return { handled: true, fastPath: true, action: "disambiguation_needed", session: this.db.getSession(sessionId)!, ...exchange };
      }
      const approvalId = pending[0]!.id;
      const reject = reply[1] === "拒绝";
      const result = coordinator.resolve(approvalId, reject ? "reject" : "approve", { device: requestMeta?.originDevice, viaChat: true });
      const failure = result.error ?? ("resumeBlockedReason" in result ? result.resumeBlockedReason : undefined);
      const action = failure ? "approval_failed" : reject ? "rejected" : "approved";
      const exchange = this.persistFastPathExchange(session, trimmed, failure ?? (reject ? "已拒绝本次操作。" : "已批准本次操作，任务继续执行。"),
        { fastPathAction: action, approvalId }, requestMeta);
      return { handled: true, fastPath: true, action, session, ...exchange };
    }

    // 1. Ordinal task/approval cancel (R05: "刚才第二个不用了") strictly via persisted `last_presented_task_list_json`.
    const ordMatch = ORDINAL_CANCEL_RE.exec(trimmed);
    if (ordMatch) {
      const ordinal = parseOrdinal(ordMatch[1]!);
      const snapshot: PresentedTaskEntry[] = session.lastPresentedTaskList ?? [];
      const target = ordinal ? snapshot.find((entry) => entry.index === ordinal) : undefined;
      if (!target) return { handled: false };

      // A05 / R13 freshness check: O(1) indexed query (never full-scans 100k messages!) to avoid hijacking
      // conversational ordinal references ("第一个不用了") after user moved on with intervening messages!
      if (target.presentedAt && this.db.hasNewerUserMessageAfter(sessionId, target.presentedAt)) {
        return { handled: false };
      }

      // Support ordinal cancellation of a disambiguated pending approval (A15 / R06 follow-up).
      const targetApproval = this.toolGateway.ledger.getApproval(target.taskId);
      if (targetApproval && targetApproval.status === "pending" && targetApproval.kind !== "unknown_side_effect") {
        const approvalOwner = this.db.getSession(targetApproval.sessionId);
        const isSideCaller = session.channel === "web_sidechat";
        // R06: Enforce identical side-chat isolation so isolated side-chats CANNOT revoke orphan/main approvals!
        const ownerMatches = targetApproval.sessionId === sessionId
          || (approvalOwner?.kind === "work" && (isSideCaller
            ? approvalOwner.parentSessionId === sessionId
            : (approvalOwner.parentSessionId === sessionId || !approvalOwner.parentSessionId)));
        if (!ownerMatches) return { handled: false };
        const { execution } = this.revoke(targetApproval.id, "用户通过序号控制快路径取消待确认操作");
        const verifiedStates: Array<{ executionId: string; status: string; executionState?: string }> = [];
        if (execution) {
          if (execution.status === "unknown" || execution.executionState === "unknown") {
            const v = await this.toolGateway.verifyUnknownExecution(execution.id);
            verifiedStates.push({ executionId: v.execution.id, status: v.execution.status, executionState: v.execution.executionState });
          } else {
            verifiedStates.push({ executionId: execution.id, status: execution.status, executionState: execution.executionState });
          }
        }
        const isAcpPermission = Boolean(targetApproval.details?.acpPermission);
        const receipt = verifiedStates.length > 0
          ? `已撤销原列表第 ${ordinal} 项待确认操作「${target.title}」，经核实该动作尚未实际发送。`
          : isAcpPermission
            ? `已撤销原列表第 ${ordinal} 项外部代理权限请求「${target.title}」，并已通知外部代理取消。`
            : `已撤销原列表第 ${ordinal} 项待确认操作「${target.title}」（该确认项尚未进入外部执行）。`;
        const { userMessage, assistantMessage } = this.persistFastPathExchange(session, trimmed, receipt, {
          fastPathAction: "revoked_approval", revokedApprovalIds: [targetApproval.id], verifiedStates,
        }, requestMeta);
        return {
          handled: true, fastPath: true, action: "revoked_approval",
          session: this.db.getSession(sessionId) ?? session, userMessage, assistantMessage,
          revokedApprovalIds: [targetApproval.id], verifiedStates,
        };
      }

      const targetSession = this.db.getSession(target.taskId);
      if (!targetSession || targetSession.kind !== "work") return { handled: false };
      // A05 & A06: ONLY active/paused tasks visible to this session can be cancelled by ordinal!
      if (targetSession.status !== "active" && targetSession.status !== "paused") return { handled: false };
      let ownerId = targetSession.parentSessionId ?? null;
      if (!ownerId && targetSession.taskSpecJson) {
        try { ownerId = (JSON.parse(targetSession.taskSpecJson) as { parentSessionId?: string | null }).parentSessionId ?? null; } catch { /* ignore */ }
      }
      const isSideCaller = session.channel === "web_sidechat";
      const visible = isSideCaller ? ownerId === sessionId : (ownerId === sessionId || ownerId === null);
      if (!visible) return { handled: false };

      const revokedApprovalIds: string[] = [];
      for (const a of this.toolGateway.ledger.listApprovals("pending")) {
        if (a.sessionId !== target.taskId || a.kind === "unknown_side_effect") continue;
        this.revoke(a.id, "用户通过序号控制快路径取消任务");
        revokedApprovalIds.push(a.id);
      }
      const ctrl = this.workSessions.controlWorkSession(target.taskId, "cancel", "用户通过序号控制快路径取消");
      const receipt = `已取消原列表第 ${ordinal} 项任务「${target.title}」（${ctrl.effectTiming}），其他并行任务不受影响。`;
      const { userMessage, assistantMessage } = this.persistFastPathExchange(session, trimmed, receipt, {
        fastPathAction: "cancelled_task", targetTaskId: target.taskId, revokedApprovalIds,
      }, requestMeta);
      return {
        handled: true, fastPath: true, action: "cancelled_task",
        session: this.db.getSession(sessionId) ?? session, userMessage, assistantMessage,
        targetTaskId: target.taskId, revokedApprovalIds,
      };
    }

    // 2. Direct urgent stop/pause/cancel (C09 / A): separate reversible pause & send-revoke from terminal cancel!
    const isTerminalCancel = DIRECT_CANCEL_RE.test(trimmed);
    const isPauseOrHold = !isTerminalCancel && DIRECT_PAUSE_RE.test(trimmed);
    if (!isTerminalCancel && !isPauseOrHold) return { handled: false };

    const childWorkSessions = this.db.listSessions("work")
      .filter((w) => (w.parentSessionId === sessionId || (w.taskSpecJson && w.taskSpecJson.includes(sessionId))) && w.status === "active");
    const relatedSessionIds = new Set<string>([sessionId, ...childWorkSessions.map((w) => w.id)]);
    // Also include paused child work sessions that still hold waiting approvals.
    for (const w of this.db.listSessions("work")) {
      if (w.parentSessionId === sessionId || (w.taskSpecJson && w.taskSpecJson.includes(sessionId))) relatedSessionIds.add(w.id);
    }

    const waitingApprovals = this.toolGateway.ledger.listApprovals("pending")
      .filter((a) => a.kind !== "unknown_side_effect" && relatedSessionIds.has(a.sessionId));
    const fgActive = this.runtime.isSessionActive(sessionId);

    if (waitingApprovals.length === 0 && childWorkSessions.length === 0 && !fgActive) {
      return { handled: false };
    }

    // 2a. Pending waiting approvals: revoke send/execution permission immediately; pause owning work on hold/pause, cancel ONLY on explicit cancel!
    if (waitingApprovals.length > 0) {
      // A15: Whenever >1 independent waiting approvals exist (even within the same session!), NEVER bulk-cancel on an ambiguous stop!
      if (waitingApprovals.length > 1) {
        const presentedAt = new Date().toISOString();
        const list = waitingApprovals.map((a, i) => ({ index: i + 1, taskId: a.id, title: a.title, presentedAt }));
        this.db.setLastPresentedTaskList(sessionId, list);
        const receipt = `当前有 ${waitingApprovals.length} 项待确认操作（${list.map((x) => `${x.index}. ${x.title}`).join("；")}），请说明要取消第几个。`;
        const { userMessage, assistantMessage } = this.persistFastPathExchange(session, trimmed, receipt, { fastPathAction: "disambiguation_needed" }, requestMeta);
        return { handled: true, fastPath: true, action: "disambiguation_needed", session: this.db.getSession(sessionId) ?? session, userMessage, assistantMessage };
      }

      const revokedApprovalIds: string[] = [];
      const verifiedStates: Array<{ executionId: string; status: string; executionState?: string }> = [];
      let affectedTaskId: string | undefined;

      for (const a of waitingApprovals) {
        const { execution } = this.revoke(a.id, "用户立即停止（0ms 控制快路径）");
        revokedApprovalIds.push(a.id);
        if (execution) {
          if (execution.status === "unknown" || execution.executionState === "unknown") {
            const v = await this.toolGateway.verifyUnknownExecution(execution.id);
            verifiedStates.push({ executionId: v.execution.id, status: v.execution.status, executionState: v.execution.executionState });
          } else {
            verifiedStates.push({ executionId: execution.id, status: execution.status, executionState: execution.executionState });
          }
        }
        const owner = this.db.getSession(a.sessionId);
        if (owner?.kind === "work" && owner.status !== "cancelled") {
          if (isTerminalCancel) {
            this.workSessions.controlWorkSession(owner.id, "cancel", "关联待批操作已取消");
          } else {
            // A: Revoking a send/execution approval on "先别发"/"停一下" pauses the work session so drafts stay editable!
            this.workSessions.controlWorkSession(owner.id, "pause", "关联待批操作已撤销，任务已暂停，草稿可继续修改");
          }
          affectedTaskId = owner.id;
        } else if (a.sessionId === sessionId && fgActive) {
          this.runtime.abortSession(sessionId);
        }
      }

      const hasVerifiedExecutions = verifiedStates.length > 0;
      const allCancelledBeforeSend = hasVerifiedExecutions && verifiedStates.every((v) => v.executionState === "cancelled" || v.status === "rejected");
      const taskTail = affectedTaskId
        ? (isTerminalCancel ? "关联任务已取消。" : "关联任务已暂停，草稿可继续编辑或稍后恢复。")
        : "";
      const receipt = !hasVerifiedExecutions
        ? `已撤销待确认操作（共 ${revokedApprovalIds.length} 项，该确认项尚未进入外部执行）。${taskTail}`
        : allCancelledBeforeSend
          ? `已撤销发送/执行许可（共 ${revokedApprovalIds.length} 项），经核实该动作尚未实际发送，已安全拦停。${taskTail}`
          : `已撤销许可（共 ${revokedApprovalIds.length} 项），当前核实状态：${verifiedStates.map((v) => `${v.executionId}=${v.executionState ?? v.status}`).join("、")}。${taskTail}`;
      const { userMessage, assistantMessage } = this.persistFastPathExchange(session, trimmed, receipt, {
        fastPathAction: "revoked_approval", revokedApprovalIds, verifiedStates, targetTaskId: affectedTaskId,
      }, requestMeta);
      return {
        handled: true, fastPath: true, action: "revoked_approval",
        session: this.db.getSession(sessionId) ?? session, userMessage, assistantMessage,
        revokedApprovalIds, verifiedStates, targetTaskId: affectedTaskId,
      };
    }

    // 2b. Both foreground streaming AND background work active -> stop foreground immediately without blindly killing background!
    if (fgActive && childWorkSessions.length > 0) {
      this.runtime.abortSession(sessionId);
      const presentedAt = new Date().toISOString();
      const list = childWorkSessions.map((w, i) => ({ index: i + 1, taskId: w.id, title: w.title, presentedAt }));
      this.db.setLastPresentedTaskList(sessionId, list);
      const bgDesc = list.map((x) => `${x.index}. ${x.title}`).join("；");
      const receipt = `已立即停止当前前台生成。另检测到 ${list.length} 项后台任务仍在运行（${bgDesc}），尚未改动；如需暂停或取消请直接说明。`;
      const { userMessage, assistantMessage } = this.persistFastPathExchange(session, trimmed, receipt, {
        fastPathAction: "aborted_stream",
      }, requestMeta);
      return {
        handled: true, fastPath: true, action: "aborted_stream",
        session: this.db.getSession(sessionId) ?? session, userMessage, assistantMessage,
      };
    }

    // 2c. Single active child work session -> pause on pause/hold ("停一下"/"先别发"), cancel ONLY on explicit terminal cancel ("取消")!
    if (childWorkSessions.length === 1 && !fgActive) {
      const target = childWorkSessions[0]!;
      if (isTerminalCancel) {
        const ctrl = this.workSessions.controlWorkSession(target.id, "cancel", "用户通过控制快路径取消");
        const receipt = `已取消正在进行的任务「${target.title}」（${ctrl.effectTiming}）。`;
        const { userMessage, assistantMessage } = this.persistFastPathExchange(session, trimmed, receipt, {
          fastPathAction: "cancelled_task", targetTaskId: target.id,
        }, requestMeta);
        return {
          handled: true, fastPath: true, action: "cancelled_task",
          session: this.db.getSession(sessionId) ?? session, userMessage, assistantMessage, targetTaskId: target.id,
        };
      }
      const ctrl = this.workSessions.controlWorkSession(target.id, "pause", "用户通过快速停止暂停任务");
      const receipt = `已立即暂停正在进行的任务「${target.title}」（${ctrl.effectTiming}），随时可以继续或修改。`;
      const { userMessage, assistantMessage } = this.persistFastPathExchange(session, trimmed, receipt, {
        fastPathAction: "paused_task", targetTaskId: target.id,
      }, requestMeta);
      return {
        handled: true, fastPath: true, action: "paused_task",
        session: this.db.getSession(sessionId) ?? session, userMessage, assistantMessage, targetTaskId: target.id,
      };
    }
    if (childWorkSessions.length > 1 && !fgActive) {
      const presentedAt = new Date().toISOString();
      const list = childWorkSessions.map((w, i) => ({ index: i + 1, taskId: w.id, title: w.title, presentedAt }));
      this.db.setLastPresentedTaskList(sessionId, list);
      const verb = isTerminalCancel ? "取消" : "暂停或取消";
      const receipt = `当前有 ${list.length} 项进行中的后台任务（${list.map((x) => `${x.index}. ${x.title}`).join("；")}），请说明要${verb}第几个。`;
      const { userMessage, assistantMessage } = this.persistFastPathExchange(session, trimmed, receipt, { fastPathAction: "disambiguation_needed" }, requestMeta);
      return { handled: true, fastPath: true, action: "disambiguation_needed", session: this.db.getSession(sessionId) ?? session, userMessage, assistantMessage };
    }

    // 2d. Active foreground streaming turn -> abort foreground immediately.
    if (fgActive) {
      this.runtime.abortSession(sessionId);
      const receipt = "已立即停止当前生成。";
      const { userMessage, assistantMessage } = this.persistFastPathExchange(session, trimmed, receipt, { fastPathAction: "aborted_stream" }, requestMeta);
      return {
        handled: true, fastPath: true, action: "aborted_stream",
        session: this.db.getSession(sessionId) ?? session, userMessage, assistantMessage,
      };
    }

    return { handled: false };
  }
}
