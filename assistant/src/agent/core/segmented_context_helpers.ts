import { detectInlineSecretPattern, resolveEffectiveDataClass } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { DataClass, MessageRecord, StoredDataClass } from "../../types.ts";
import { redactSecretString } from "../observability/redaction.ts";
import {
  clearedToolOutput, EXCLUDE_CLEAR_TOOLS, type ContextWorkingState, type ContextWorkingTodo,
} from "./context_contracts.ts";
import { estimateTokens } from "../model_wire/token_estimation.ts";

const MAX_WORKING_SOURCE_MESSAGE_IDS = 64;
const PREVIEW_MAX_CHARS = 140;

const WORKING_STATE_START = "[WORKING STATE — active goal, notes & todos (separate from compressed history)]";
const WORKING_STATE_END = "[/WORKING STATE]";

export const VALID_TODO_STATUSES: ReadonlySet<ContextWorkingTodo["status"]> = new Set([
  "pending", "in_progress", "done", "blocked",
]);

export interface ContextCompressionBlock {
  securityVersion?: number;
  blockId: string;
  sessionId: string;
  startMessageId: string;
  endMessageId: string;
  startRef: string;
  endRef: string;
  topic: string;
  state: string[];
  decisions: string[];
  constraints: string[];
  refs: string[];
  coveredMessageIds: string[];
  archivedUserRefs: string[];
  dataClass: StoredDataClass;
  renderedSummary: string;
  supersedesBlockIds: string[];
  active: boolean;
  createdAt: string;
}

export type SegmentedContextErrorCode =
  | "INVALID_INPUT"
  | "SECRET_DETECTED"
  | "SESSION_NOT_FOUND"
  | "REF_NOT_FOUND"
  | "INVALID_RANGE"
  | "PROTECTED_TAIL"
  | "PARTIAL_BLOCK_OVERLAP"
  | "OVERLAPPING_RANGES"
  | "TURN_BOUNDARY_SPLIT"
  | "RESTRICTED_DENIED"
  | "BUDGET_EXCEEDED";

export class SegmentedContextError extends Error {
  public readonly code: SegmentedContextErrorCode;
  public readonly suggestedStartRef?: string;
  public readonly suggestedEndRef?: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: SegmentedContextErrorCode,
    message: string,
    extra?: { suggestedStartRef?: string; suggestedEndRef?: string; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = "SegmentedContextError";
    this.code = code;
    this.suggestedStartRef = extra?.suggestedStartRef;
    this.suggestedEndRef = extra?.suggestedEndRef;
    this.details = extra?.details;
  }
}

export interface IndexSpan {
  startIdx: number;
  endIdx: number;
}

export function formatMessageRef(oneBasedIndex: number): string {
  return `m${String(Math.max(1, Math.trunc(oneBasedIndex))).padStart(5, "0")}`;
}

export function formatBlockId(oneBasedSeq: number): string {
  return `b${String(Math.max(1, Math.trunc(oneBasedSeq))).padStart(5, "0")}`;
}

export function parseBlockNumber(blockId: string): number {
  const match = /^b(\d+)$/i.exec(blockId.trim());
  return match ? Number(match[1]) : 0;
}

export function containsInlineSecret(texts: readonly string[]): boolean {
  if (texts.length === 0) return false;
  if (detectInlineSecretPattern(texts)) return true;
  for (const text of texts) {
    if (text && classifyLocalSensitivity(text).level === "secret") return true;
  }
  return false;
}

export function redactForDisplay(text: string): string {
  if (!text) return "";
  const redacted = redactSecretString(text).value;
  if (detectInlineSecretPattern([redacted]) || classifyLocalSensitivity(redacted).level === "secret") {
    return "[REDACTED:SECRET]";
  }
  return redacted;
}

export function redactPreview(text: string, maxChars = PREVIEW_MAX_CHARS): string {
  const singleLine = redactForDisplay(text).replace(/\s+/gu, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function messageTokenEstimator(messages: readonly MessageRecord[], cutoffId?: string | null) {
  const cutoff = cutoffId ? messages.findIndex(m => m.id === cutoffId) : -1;
  const cleared = new Set(messages.slice(0, cutoff + 1).map(m => m.id));
  return (msg: MessageRecord) => {
    const trace = msg.metadata.toolTrace;
    if (!trace?.length) return estimateTokens(msg.content);
    let chars = 0;
    for (const e of trace) {
      const previewChars = e.outputPreview?.length ?? 0;
      const outputChars = cleared.has(msg.id) && !EXCLUDE_CLEAR_TOOLS.has(e.toolName)
        ? clearedToolOutput(e).length
        : (e.replayId && e.outputChars !== undefined ? e.outputChars : previewChars);
      chars += outputChars - previewChars;
    }
    return estimateTokens(msg.content) + Math.max(0, estimateTokens(trace) + Math.ceil(chars / 4));
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();
}

function escapeSegmentBodyLine(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replaceAll("</compressed_segment>", "<\\/compressed_segment>")
    .trim();
}

export function renderCompressedSegmentSummary(params: {
  blockId: string;
  startRef: string;
  endRef: string;
  topic: string;
  state: readonly string[];
  decisions: readonly string[];
  constraints: readonly string[];
  refs: readonly string[];
  archivedUserRefs: readonly string[];
  coveredCount: number;
}): string {
  const formatBullets = (items: readonly string[]): string[] =>
    items.length > 0 ? items.map((item) => `- ${escapeSegmentBodyLine(item)}`) : ["- None"];

  const userRefsLabel = params.archivedUserRefs.length > 0 ? params.archivedUserRefs.join(", ") : "none";
  const lines = [
    `<compressed_segment id="${escapeXmlAttr(params.blockId)}" range="${escapeXmlAttr(`${params.startRef}..${params.endRef}`)}" topic="${escapeXmlAttr(params.topic)}">`,
    "## State",
    ...formatBullets(params.state),
    "",
    "## Decisions",
    ...formatBullets(params.decisions),
    "",
    "## Constraints",
    ...formatBullets(params.constraints),
    "",
    "## Refs",
    ...formatBullets(params.refs),
    "",
    `Archived user refs: ${userRefsLabel} | Messages: ${params.coveredCount}`,
    "</compressed_segment>",
  ];
  return lines.join("\n");
}

export function cloneBlock(block: ContextCompressionBlock): ContextCompressionBlock {
  return {
    ...block,
    state: [...block.state],
    decisions: [...block.decisions],
    constraints: [...block.constraints],
    refs: [...block.refs],
    coveredMessageIds: [...block.coveredMessageIds],
    archivedUserRefs: [...block.archivedUserRefs],
    supersedesBlockIds: [...block.supersedesBlockIds],
  };
}

export function cloneWorkingState(state: ContextWorkingState): ContextWorkingState {
  return {
    sessionId: state.sessionId,
    goal: state.goal,
    notes: [...state.notes],
    todos: state.todos.map((t) => ({ ...t })),
    ...(state.dataClass ? { dataClass: state.dataClass } : {}),
    ...(state.sourceMessageIds && state.sourceMessageIds.length > 0
      ? { sourceMessageIds: [...state.sourceMessageIds] }
      : {}),
    updatedAt: state.updatedAt,
  };
}

function stripMessageRefPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("source:message:")) {
    return trimmed.slice("source:message:".length).trim();
  }
  if (trimmed.startsWith("message:")) {
    return trimmed.slice("message:".length).trim();
  }
  return trimmed;
}

export function normalizeSourceMessageIds(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const ordered = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const stripped = stripMessageRefPrefix(raw);
    if (!stripped) continue;
    if (ordered.has(stripped)) ordered.delete(stripped);
    ordered.add(stripped);
  }
  const out = Array.from(ordered);
  return out.length > MAX_WORKING_SOURCE_MESSAGE_IDS
    ? out.slice(-MAX_WORKING_SOURCE_MESSAGE_IDS)
    : out;
}

export function normalizeTargetMessageIds(messageIds: readonly string[]): Set<string> {
  const targetIds = new Set<string>();
  for (const raw of messageIds) {
    if (typeof raw !== "string") continue;
    const stripped = stripMessageRefPrefix(raw);
    if (stripped) targetIds.add(stripped);
  }
  return targetIds;
}

export function normalizeStringList(
  raw: unknown,
  fieldName: string,
  options: { requiredNonEmpty: boolean; maxItems: number; maxItemChars: number },
): string[] {
  if (raw === undefined) {
    if (options.requiredNonEmpty) {
      throw new SegmentedContextError("INVALID_INPUT", `'${fieldName}' must contain at least 1 non-empty item.`);
    }
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new SegmentedContextError("INVALID_INPUT", `'${fieldName}' must be an array of strings.`);
  }
  if (raw.length > options.maxItems) {
    throw new SegmentedContextError(
      "INVALID_INPUT",
      `'${fieldName}' exceeds maximum count of ${options.maxItems} items.`,
    );
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (typeof entry !== "string") {
      throw new SegmentedContextError("INVALID_INPUT", `'${fieldName}[${i}]' must be a string.`);
    }
    const trimmed = entry.replace(/[\r\n]+/g, " ").trim();
    if (!trimmed) continue;
    if (trimmed.length > options.maxItemChars) {
      throw new SegmentedContextError(
        "INVALID_INPUT",
        `'${fieldName}[${i}]' exceeds maximum length of ${options.maxItemChars} characters.`,
      );
    }
    out.push(trimmed);
  }
  if (out.length > options.maxItems) {
    throw new SegmentedContextError(
      "INVALID_INPUT",
      `'${fieldName}' exceeds maximum count of ${options.maxItems} items.`,
    );
  }
  if (options.requiredNonEmpty && out.length === 0) {
    throw new SegmentedContextError("INVALID_INPUT", `'${fieldName}' must contain at least 1 non-empty item.`);
  }
  return out;
}

export function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function computeAtomicTurnToolGroups(messages: readonly MessageRecord[]): IndexSpan[] {
  const groups: IndexSpan[] = [];
  let i = 0;
  while (i < messages.length) {
    if (messages[i]!.role !== "assistant") {
      i += 1;
      continue;
    }
    const assistantStart = i;
    let hasToolTrace = false;
    while (i < messages.length && messages[i]!.role === "assistant") {
      const trace = messages[i]!.metadata.toolTrace;
      if (Array.isArray(trace) && trace.length > 0) hasToolTrace = true;
      i += 1;
    }
    const assistantEnd = i - 1;
    const isConsecutiveAssistant = assistantEnd > assistantStart;
    if (hasToolTrace) {
      const linkedStart = assistantStart > 0 && messages[assistantStart - 1]!.role === "user"
        ? assistantStart - 1
        : assistantStart;
      groups.push({ startIdx: linkedStart, endIdx: assistantEnd });
    } else if (isConsecutiveAssistant) {
      groups.push({ startIdx: assistantStart, endIdx: assistantEnd });
    }
  }
  return groups;
}

export function collectMessageDataClasses(msg: MessageRecord): DataClass[] {
  const classes: DataClass[] = [msg.dataClass];
  if (Array.isArray(msg.metadata.toolTrace)) {
    for (const entry of msg.metadata.toolTrace) {
      if (entry.dataClass) classes.push(entry.dataClass);
    }
  }
  return classes;
}

export function isMessageRestricted(msg: MessageRecord): boolean {
  return resolveEffectiveDataClass(collectMessageDataClasses(msg)) === "restricted";
}

export function formatWorkingStateBlock(state: ContextWorkingState | null | undefined): string | null {
  if (!state) return null;
  const cleanLine = (raw: string): string =>
    redactForDisplay(raw)
      .replace(/[\r\n]+/g, " ")
      .replaceAll(WORKING_STATE_END, "[/WORKING STATE ESCAPED]")
      .trim();

  const goal = cleanLine(state.goal ?? "");
  const notes = (state.notes ?? []).map(cleanLine).filter(Boolean);
  const todos = (state.todos ?? [])
    .map((t) => ({
      id: cleanLine(t.id),
      text: cleanLine(t.text),
      status: VALID_TODO_STATUSES.has(t.status) ? t.status : "pending",
    }))
    .filter((t) => t.text.length > 0);

  if (!goal && notes.length === 0 && todos.length === 0) return null;

  const lines: string[] = [WORKING_STATE_START];
  if (goal) lines.push(`Goal: ${goal}`);
  if (notes.length > 0) {
    lines.push("Notes:");
    for (const note of notes) lines.push(`- ${note}`);
  }
  if (todos.length > 0) {
    lines.push("Todos:");
    for (const todo of todos) {
      const idPart = todo.id ? ` (${todo.id})` : "";
      lines.push(`- [${todo.status}]${idPart} ${todo.text}`);
    }
  }
  lines.push(WORKING_STATE_END);
  return lines.join("\n");
}
