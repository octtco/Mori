import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import { toolTaskContext } from "./permission_policy.ts";
import type { KernelGateway } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity, computeApprovalBindingHash, type KernelToolGateway } from "../../kernel/tool_gateway.ts";
import type { ApprovalRequestRecord, ReasoningEffort, SessionRecord, StoredDataClass } from "../../types.ts";
import { isValidReasoningEffort } from "../providers/reasoning_capability.ts";

export class ModelBindingConflictError extends Error {
  constructor() { super("Model binding changed. Refresh and confirm your selection."); }
}

export interface ChatOptions {
  presetId?: string;
  expectedBindingRevision?: number;
  allowCrossProviderRestricted?: boolean;
  effort?: ReasoningEffort;
  slot?: "companion" | "worker" | "utility";
  model?: string;
  provider?: string;
}

// A conversation may opt into an existing trusted slot, never a new endpoint or a broader scope.
export function chatOptions(value: unknown, session: SessionRecord, gateway: KernelGateway): ChatOptions | undefined {
  const policy = resolveSideChatCapabilities(session);
  if (policy.corrupt) throw new Error("Invalid side chat configuration.");
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value) || session.kind !== "bot") throw new Error("Invalid chat options.");
  const { effort, slot, provider, model, presetId, expectedBindingRevision, allowCrossProviderRestricted } = value as ChatOptions;
  const fields = ["slot", "provider", "model", "effort", "presetId", "expectedBindingRevision", "allowCrossProviderRestricted"];
  if (Object.keys(value).some(k => !fields.includes(k))
    || (expectedBindingRevision !== undefined && (!Number.isSafeInteger(expectedBindingRevision) || expectedBindingRevision < 0))
    || (allowCrossProviderRestricted !== undefined && typeof allowCrossProviderRestricted !== "boolean")) throw new Error("Invalid chat options.");
  if (effort !== undefined && !isValidReasoningEffort(effort)) throw new Error("Invalid reasoning effort.");
  const allowStandardCloudSwitch = policy.spec?.mode === "standard"
    && policy.spec.privacyMode === "standard"
    && !policy.isIsolated;
  if (presetId !== undefined) {
    if (typeof presetId !== "string" || !/^[\w-]{1,128}$/.test(presetId)
      || [slot, provider, model].some(v => v !== undefined)
      || session.channel.startsWith("eval")
      || (session.channel === "web_sidechat" && !allowStandardCloudSwitch)) throw new Error("Invalid conversation preset.");
    return { presetId, effort, expectedBindingRevision, allowCrossProviderRestricted };
  }
  if (policy.spec && !allowStandardCloudSwitch && (slot || provider || model)) throw new Error("Side chat model is locked.");
  if (slot === undefined) return { effort, expectedBindingRevision, allowCrossProviderRestricted };
  const validSlots = allowStandardCloudSwitch ? ["companion", "worker", "utility"] : ["worker", "utility"];
  if (!validSlots.includes(slot)) throw new Error("Invalid chat model slot.");
  const base = gateway.getSlotInfo("companion"), target = gateway.getSlotInfo(slot);
  if ((!allowStandardCloudSwitch && session.lockedProvider)
    || (slot !== "companion" && target.inherited)
    || target.channelDataScope !== "full_trust"
    || base.channelDataScope !== "full_trust"
    || provider !== base.name
    || target.name !== provider
    || target.model !== model) throw new Error("当前模型不可用于此对话，请重新选择。");
  return { effort, slot, provider, model, expectedBindingRevision };
}

const tool = "reminder_agent_inbox";
export function proposeReminder(gateway: KernelToolGateway, session: SessionRecord, args: Record<string, unknown>, dataClass: StoredDataClass, messageId?: string) {
  const desc = gateway.getDescriptor(tool);
  if (!desc || session.kind !== "bot" || session.status === "cancelled") throw new Error("提醒不可用。");
  const rule = gateway.policy.resolveEffectivePermission(desc);
  if (!rule.enabled || rule.mode === "deny") throw new Error("提醒权限已关闭。");
  if (typeof args.title !== "string" || !args.title.trim() || args.title.length > 160 || (args.notes !== undefined && (typeof args.notes !== "string" || args.notes.length > 600))) throw new Error("请检查提醒标题和备注。");
  const draft = { ...(typeof args.targetList === "string" && { targetList: args.targetList.trim() }), title: args.title.trim(), notes: args.notes ?? "", dueIso: typeof args.dueIso === "string" ? args.dueIso : "" };
  if (classifyLocalSensitivity(JSON.stringify(draft)).level === "secret") throw new Error("请移除敏感凭证后重试。");
  return gateway.ledger.createApproval({ kind: "confirmation", sessionId: session.id, title: "确认提醒内容", summary: draft.targetList ? `${draft.targetList} · ${draft.title}` : draft.title,
    details: { reminderDraft: draft, dataClass, messageId }, bindingHash: computeApprovalBindingHash(tool, draft) });
}

// The draft is not an execution. Only the final timestamp enters the normal permission/side-effect pipeline.
export async function confirmReminder(gateway: KernelToolGateway, session: SessionRecord, approval: ApprovalRequestRecord, time: unknown) {
  const draft = approval.details.reminderDraft as Record<string, unknown>;
  if (approval.kind !== "confirmation" || session.kind !== "bot" || approval.toolExecutionId || session.id !== approval.sessionId
    || computeApprovalBindingHash(tool, draft) !== approval.bindingHash) throw new Error("提醒内容已更改，请重新创建。");
  const raw = time ?? draft.dueIso;
  const ms = typeof raw === "string" ? Date.parse(raw) : NaN;
  if (raw !== "" && (!Number.isFinite(ms) || ms < (Math.floor(Date.now() / 60000) + 1) * 60000 || ms > Date.UTC(9999, 11, 31, 23, 59))) throw new Error("请选择下一分钟以后的有效时间。");
  const dueIso = raw === "" ? undefined : new Date(ms).toISOString();
  const { ledger } = gateway;
  // Claim synchronously, before any await. An interrupted submission must never be replayed blindly.
  ledger.resolveApproval(approval.id, "approved");
  const details = { ...approval.details, dueIso };
  ledger.updateApprovalDetails(approval.id, { ...details, executionStatus: "unknown" });
  const args = { action: "add", title: draft.title, notes: draft.notes,
    ...(typeof draft.targetList === "string" && { targetList: draft.targetList }), ...(dueIso && { dueIso }) };
  const outcome = await toolTaskContext.run({ authorization: "explicit", interaction: "foreground" }, () => gateway.invoke(tool, args, {
    sessionId: session.id, channel: session.channel, idempotencyKey: approval.id,
    messageId: typeof approval.details.messageId === "string" ? approval.details.messageId : undefined,
    contextDataClasses: [session.dataClass, approval.details.dataClass === "restricted" ? "restricted" : "personal"],
  }));
  const result = outcome.execution.result as { item?: { dueIso?: string }; deduplicated?: boolean } | undefined;
  ledger.updateApprovalDetails(approval.id, { ...details, executionStatus: outcome.execution.status,
    dueIso: result?.deduplicated ? result.item?.dueIso ?? null : dueIso, deduplicated: result?.deduplicated === true,
    executionId: outcome.execution.id, nextApproval: outcome.approval?.id });
  return { outcome, approval: ledger.getApproval(approval.id) };
}

// Re-read the execution when a separate permission decision or a manual verification has since arrived.
export function reminderReceipt(gateway: KernelToolGateway, record: ApprovalRequestRecord): ApprovalRequestRecord {
  if (!record.details.reminderDraft) return record;
  const approval = gateway.ledger.getApproval(record.id) ?? record;
  const details = approval.details;
  if (typeof details.executionId !== "string") return approval;
  const execution = gateway.ledger.getExecution(details.executionId);
  if (!execution || execution.toolName !== tool || execution.sessionId !== approval.sessionId) return approval;
  const result = execution.result as { item?: { dueIso?: string; agentTag?: string }; deduplicated?: boolean; verifiedByIdempotencyTag?: string } | null;
  const cancellation = typeof details.cancellationId === "string" ? gateway.ledger.getExecution(details.cancellationId) : null;
  const ended = cancellation?.status === "completed" && (cancellation.result as { updated?: boolean })?.updated === true;
  return { ...approval, details: { ...details, executionStatus: execution.status,
    verified: !!result?.verifiedByIdempotencyTag, deduplicated: !!result?.deduplicated,
    dueIso: result?.item ? result.item.dueIso ?? null : details.dueIso, cancelled: ended,
    canCancel: execution.status === "completed" && !result?.deduplicated && !!result?.item?.agentTag && !details.cancelling && (!cancellation || cancellation.status === "failed"),
    cancellationStatus: cancellation?.status } };
}

export async function cancelReminder(gateway: KernelToolGateway, session: SessionRecord, draft: ApprovalRequestRecord) {
  const current = reminderReceipt(gateway, draft);
  if (!current.details.canCancel || current.sessionId !== session.id) throw new Error("此提醒不可取消，请在提醒事项中核实。");
  const original = gateway.ledger.getExecution(String(current.details.executionId))!;
  const agentTag = (original.result as { item: { agentTag: string } }).item.agentTag;
  if (agentTag !== `[PA-KEY:${draft.id}]`) throw new Error("这不是本次创建的提醒。");
  gateway.ledger.updateApprovalDetails(draft.id, { ...draft.details, cancelling: true });
  try {
    const outcome = await gateway.invoke(tool, { action: "complete", agentTag, ...(typeof original.args.targetList === "string" && { targetList: original.args.targetList }) }, {
      sessionId: session.id, channel: session.channel, contextDataClasses: [original.dataClass], idempotencyKey: `cancel:${draft.id}`,
    });
    gateway.ledger.updateApprovalDetails(draft.id, { ...draft.details, cancelling: false, cancellationId: outcome.execution.id });
    return reminderReceipt(gateway, draft);
  } catch (err) {
    gateway.ledger.updateApprovalDetails(draft.id, { ...draft.details, cancelling: false });
    throw err;
  }
}
