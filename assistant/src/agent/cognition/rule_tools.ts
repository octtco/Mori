import { randomUUID } from "node:crypto";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { ToolHandler } from "../../kernel/tool_gateway.ts";
import type { CognitiveAudience, CognitiveScope, CognitiveVisibility } from "../../types.ts";
import type { CognitiveIndex } from "./cognitive_index.ts";
import { CONVERSATIONAL_GLOBAL_DOMAINS, resolveConstraints } from "./constraint_resolver.ts";

function formatAppliesTo(visibility: CognitiveVisibility, scope: CognitiveScope): string {
  const parts: string[] = [];
  if (visibility.kind === "side_chat") parts.push(`side_chat:${visibility.id ?? "current"}`);
  else if (visibility.kind === "project") parts.push(`project:${visibility.id ?? scope.projectId ?? "unknown"}`);
  else parts.push("global");
  if (scope.projectId && visibility.kind !== "project") parts.push(`projectId=${scope.projectId}`);
  if (scope.taskKind) parts.push(`taskKind=${scope.taskKind}`);
  if (scope.domain) parts.push(`domain=${scope.domain}`);
  if (scope.audience) parts.push(`audience=${scope.audience}`);
  return parts.length === 1 && visibility.kind === "global" ? "global (all chats)" : parts.join(", ");
}

export function createRuleTools(
  db: KernelDatabase,
  cognitiveIndex: CognitiveIndex,
  onRevokeItem?: (itemId: string, reason: string) => unknown,
): ToolHandler[] {
  return [
    {
      descriptor: {
        name: "rule_write",
        description:
          "同步写入用户明确确认的长期约定到 Markdown 真源（memory/rules 或未共享旁聊隔离目录）。仅用于跨会话长期生效的偏好/规则，绝不要把单次临时决定写成长期规则。全局聊天/表达风格偏好请省略 domain、projectId 和 taskKind（若在全局规则上传入 communication/chat/general/style/response/writing 等通用对话域会自动归一化为全局生效）。返回 appliesTo、activeInCurrentSession 与 excludedReason 以便如实告知用户。",
        parameters: {
          type: "object",
          properties: {
            key: { type: "string", minLength: 1, maxLength: 120 },
            body: { type: "string", minLength: 1, maxLength: 2000 },
            projectId: { type: "string", maxLength: 80, description: "仅当规则限定于特定项目时填写；全局聊天偏好请省略。" },
            taskKind: { type: "string", maxLength: 80, description: "仅当规则限定于特定任务类型（如 release_note）时填写；全局聊天偏好请省略。" },
            domain: { type: "string", maxLength: 80, description: "仅当规则限定于特定专业领域时填写；全局聊天/回复风格偏好请省略此字段。" },
            visibilityKind: { type: "string", enum: ["global", "project", "side_chat"] },
            idempotencyKey: { type: "string", maxLength: 120 },
          },
          required: ["key", "body"],
          additionalProperties: false,
        },
        defaultPermission: "auto_allow",
        sideEffect: true,
        cognitionWrite: true,
        egressTarget: "local",
        resultDataClass: "personal",
      },
      execute: async (args, ctx) => {
        const session = db.getSession(ctx.sessionId);
        const isSideChat = session?.channel === "web_sidechat";
        const projectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim().toLowerCase() : undefined;
        const taskKind = typeof args.taskKind === "string" && args.taskKind.trim() ? args.taskKind.trim().toLowerCase() : undefined;
        const rawDomain = typeof args.domain === "string" && args.domain.trim() ? args.domain.trim().toLowerCase() : undefined;

        let visibility: CognitiveVisibility;
        if (isSideChat) {
          // Hard boundary (A09 / R04): rules written inside a side chat stay physically isolated in that side_chat.
          visibility = { kind: "side_chat", id: ctx.sessionId };
        } else if (args.visibilityKind === "global") {
          visibility = { kind: "global" };
        } else if (projectId) {
          visibility = { kind: "project", id: projectId };
        } else {
          visibility = { kind: "global" };
        }

        // P0-1: Normalize broad conversational domains on unrestricted global/side_chat rules so user style
        // preferences (e.g. domain="communication" / "style" / "chat") are never silently black-holed.
        const shouldNormalizeDomain = Boolean(
          rawDomain
          && CONVERSATIONAL_GLOBAL_DOMAINS.has(rawDomain)
          && !projectId
          && !taskKind
          && (visibility.kind === "global" || visibility.kind === "side_chat"),
        );
        const domain = shouldNormalizeDomain ? undefined : rawDomain;

        const scope: CognitiveScope = {
          ...(projectId ? { projectId } : {}),
          ...(taskKind ? { taskKind } : {}),
          ...(domain ? { domain } : {}),
        };

        const sourceRef = ctx.messageId
          ? `message:${ctx.messageId}`
          : `rule_call:${ctx.sessionId}:${randomUUID().replace(/-/g, "").slice(0, 10)}`;
        const res = cognitiveIndex.upsertRuleAndSync({
          key: String(args.key),
          body: String(args.body),
          scope,
          visibility,
          authority: "user_explicit",
          sourceRefs: [sourceRef],
          idempotencyKey: typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
        });
        if (!res.ok) throw new Error(res.reason);

        const audience: CognitiveAudience = isSideChat
          ? "side_chat"
          : session?.kind === "work"
            ? "worker"
            : "companion";
        const resolution = resolveConstraints(
          cognitiveIndex,
          {
            conversationId: ctx.sessionId,
            sideChatId: isSideChat ? ctx.sessionId : null,
            projectId: session?.projectId ?? null,
            taskKind: session?.taskKind ?? null,
            taskRevision: session?.taskRevision ?? 1,
          },
          audience,
        );
        const isApplied = resolution.applied.some((r) => r.itemId === res.document.id);
        const isCandidate = resolution.candidates.some((r) => r.itemId === res.document.id);
        const excludedEntry = resolution.excluded.find((e) => e.rule.itemId === res.document.id);
        const suppressedEntry = resolution.suppressed.find((s) => s.rule.itemId === res.document.id);
        const conflictEntry = resolution.conflicts.find((c) => c.competingRules.some((r) => r.itemId === res.document.id));
        const activeInCurrentSession = isApplied || isCandidate;
        const excludedReason = activeInCurrentSession
          ? null
          : (excludedEntry?.reason ?? suppressedEntry?.reason ?? (conflictEntry ? `conflict:${conflictEntry.ruleKey}` : "not_matched"));
        const appliesTo = formatAppliesTo(res.document.visibility, res.document.scope);

        return {
          output: {
            ruleId: res.document.id,
            version: res.document.version,
            key: res.document.key,
            scope: res.document.scope,
            visibility: res.document.visibility,
            contentHash: res.document.contentHash,
            unchanged: res.unchanged,
            syncPending: res.syncPending === true,
            appliesTo,
            activeInCurrentSession,
            excludedReason,
            ...(shouldNormalizeDomain && rawDomain ? { normalizedFromDomain: rawDomain } : {}),
          },
          dataClass: "personal",
        };
      },
    },
    {
      descriptor: {
        name: "rule_revoke",
        description: "撤销并彻底遗忘一条已存在的长期约定（写入撤销墓碑并移除文件与索引）。",
        parameters: {
          type: "object",
          properties: {
            ruleId: { type: "string", minLength: 1, maxLength: 120 },
            reason: { type: "string", maxLength: 200 },
          },
          required: ["ruleId"],
          additionalProperties: false,
        },
        defaultPermission: "auto_allow",
        sideEffect: true,
        cognitionWrite: true,
        egressTarget: "local",
        resultDataClass: "personal",
      },
      execute: async (args) => {
        const ruleId = String(args.ruleId);
        const reason = typeof args.reason === "string" ? args.reason : "user_revoked";
        if (onRevokeItem) {
          const report = onRevokeItem(ruleId, reason);
          return { output: { revoked: true, report }, dataClass: "personal" };
        }
        const res = cognitiveIndex.revokeAndForget(ruleId, reason);
        return { output: res, dataClass: "personal" };
      },
    },
  ];
}
