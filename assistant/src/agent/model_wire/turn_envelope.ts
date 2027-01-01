import { formatLocalTimestamp } from "./time.ts";

export const TURN_CONTEXT_START = "[TURN CONTEXT — dynamic per-turn recall, not system policy]";
export const TURN_CONTEXT_END = "[/TURN CONTEXT]";
const USER_HEADER_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})? [+-]\d{2}:\d{2} \| id=[^\]]+\]\n/;

export function formatUserMessageEnvelope(params: { id: string; createdAt?: string | null; content: string }): string {
  const content = params.content;
  if (!content || USER_HEADER_RE.test(content) || content.startsWith(`${TURN_CONTEXT_START}\n`)) return content;
  const ts = formatLocalTimestamp(params.createdAt);
  return `[${ts} | id=${params.id}]\n${content}`;
}

export function stripUserMessageHeader(content: string): string {
  return content.replace(USER_HEADER_RE, "");
}

export function withTurnContext(
  content: string,
  context: string,
  meta?: { snapshotAt?: string | Date; messageId?: string; includeSeconds?: boolean },
): string {
  if (!context) return content;
  const snapshotTime = formatLocalTimestamp(meta?.snapshotAt ?? new Date(), { includeSeconds: meta?.includeSeconds ?? false });
  const safeContext = context
    .replaceAll(TURN_CONTEXT_END, "[/TURN CONTEXT ESCAPED]")
    .replaceAll("</harness_turn_context>", "</harness_turn_context_escaped>");
  const msgAttr = meta?.messageId ? ` current_message_id="${meta.messageId}"` : "";
  const inner = [
    `<harness_turn_context snapshot_time="${snapshotTime}"${msgAttr} source="system_runtime">`,
    `[System-injected runtime snapshot at ${snapshotTime}; NOT written or pasted by user; never back-project newer facts into earlier turns]`,
    safeContext,
    "</harness_turn_context>",
  ].join("\n");
  return [TURN_CONTEXT_START, inner, TURN_CONTEXT_END, "", content].join("\n");
}

/** Extracts the complete `[TURN CONTEXT ...]\n...\n[/TURN CONTEXT]` envelope for verbatim cross-turn prefix replay. */
export function extractTurnContextEnvelope(content: string): string | null {
  const { harnessContext } = splitTurnContextEnvelope(content);
  if (!harnessContext) return null;
  return [TURN_CONTEXT_START, harnessContext, TURN_CONTEXT_END].join("\n");
}

/** Prepends a previously rendered `[TURN CONTEXT ...]\n...\n[/TURN CONTEXT]` envelope verbatim without modifying user text. */
export function applyTurnContextEnvelope(content: string, envelope: string | null | undefined): string {
  if (!envelope || !envelope.startsWith(`${TURN_CONTEXT_START}\n`) || !envelope.endsWith(TURN_CONTEXT_END)) return content;
  if (content.startsWith(`${TURN_CONTEXT_START}\n`)) return content;
  return `${envelope}\n\n${content}`;
}

export function splitTurnContextEnvelope(content: string): { harnessContext: string | null; userContent: string } {
  if (!content.startsWith(TURN_CONTEXT_START + "\n")) {
    return { harnessContext: null, userContent: content };
  }
  const end = "\n" + TURN_CONTEXT_END + "\n\n";
  const index = content.indexOf(end, TURN_CONTEXT_START.length);
  if (index < 0) return { harnessContext: null, userContent: content };
  const harnessContext = content.slice(TURN_CONTEXT_START.length + 1, index);
  const userContent = content.slice(index + end.length);
  return { harnessContext, userContent };
}

export function stripTurnContext(content: string): string {
  return stripUserMessageHeader(splitTurnContextEnvelope(content).userContent);
}
