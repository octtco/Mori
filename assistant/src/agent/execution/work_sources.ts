import type { KernelDatabase } from "../../kernel/db.ts";
import type { ChannelDataScope, MessageRecord } from "../../types.ts";
import type { MarkdownVault } from "../cognition/markdown_vault.ts";
import { redactSecretString } from "../observability/redaction.ts";

export function isWorkSourceRevoked(vault: MarkdownVault, sessionId: string, messageIds: readonly string[]): boolean {
  const sessionRef = "session:" + sessionId;
  if (sessionId && (vault.isRevoked({ itemId: "source:" + sessionRef }) || vault.isRevoked({ itemId: sessionRef }))) return true;
  return messageIds.some((id) => Boolean(vault.isRevoked({ itemId: "source:message:" + id })
    || vault.isRevoked({ sourceRefs: [id, "message:" + id], matchItemDerivedSources: true })));
}

export function resolveAuthorizedSourceContext(
  db: KernelDatabase, vault: MarkdownVault,
  params: {
    parentSessionId: string | null; sourceMessageIds: readonly string[];
    callerScope?: ChannelDataScope; external: boolean; allowRestricted?: boolean;
  },
): MessageRecord[] {
  const { parentSessionId, callerScope, external } = params;
  if (!parentSessionId || !callerScope || !params.sourceMessageIds.length) return [];
  const parent = db.getSession(parentSessionId);
  if (!parent || parent.kind !== "bot" || (external && parent.channel === "web_sidechat")) return [];
  if (isWorkSourceRevoked(vault, parentSessionId, [])) return [];
  const messages: MessageRecord[] = [];
  for (const id of new Set(params.sourceMessageIds)) {
    const m = db.getMessage(id);
    if (!m || m.sessionId !== parentSessionId || m.role !== "user" || m.status !== "committed") continue;
    const meta = m.metadata;
    if (meta.superseded || meta.systemContinuation || meta.untrustedToolResult || meta.userAuthored === false
      || (!meta.userAuthored && m.content.trim().startsWith("[系统通知："))) continue;
    if (callerScope === "public_only" && m.dataClass !== "public") continue;
    if (m.dataClass === "restricted" && (external || !params.allowRestricted || callerScope !== "full_trust")) continue;
    if (isWorkSourceRevoked(vault, "", [id])) continue;
    messages.push({ ...m, content: redactSecretString(m.content).value });
  }
  return messages;
}

export function stripTaskSourceBlock(text: string): string {
  const clean = text.replace(/\n?\n?\[ALCOR_TASK_SOURCE\]\n[\s\S]*?\n\[\/ALCOR_TASK_SOURCE\]/g, "");
  // Gateway wire previews may end inside the JSON line or its closing marker.
  return text.length === 1500 ? clean.replace(/\n?\n?\[ALCOR_TASK_SOURCE\]\n\["[^\n]*(?:\n[^\n]*)?$/, "") : clean;
}

export function formatTaskSource(messages: readonly MessageRecord[]): string {
  if (!messages.length) return "";
  return "\n\n[ALCOR_TASK_SOURCE]\n" + JSON.stringify(messages.map((m) => m.content)) + "\n[/ALCOR_TASK_SOURCE]";
}
