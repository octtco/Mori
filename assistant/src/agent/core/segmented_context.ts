import fs from "node:fs";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern, resolveEffectiveDataClass, toStoredDataClass } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { DataClass, MessageRecord, MessageRole, StoredDataClass } from "../../types.ts";
import { redactSecretString } from "../observability/redaction.ts";
import { clearedToolOutput, EXCLUDE_CLEAR_TOOLS } from "./context_builder.ts";
import { estimateTokens } from "../model_wire/token_estimation.ts";

// --- Constants & Limits ---

export const CONTEXT_SEGMENTS_STATE_PREFIX = "context_segments_v1:";
export const CONTEXT_WORKING_STATE_PREFIX = "context_working_state_v1:";

const MAX_RANGES_PER_CALL = 8;
const MAX_TOPIC_CHARS = 160;
const MAX_BULLETS_PER_SECTION = 20;
const MAX_BULLET_CHARS = 400;

const MAX_WORKING_GOAL_CHARS = 600;
const MAX_WORKING_NOTES = 20;
const MAX_WORKING_NOTE_CHARS = 400;
const MAX_WORKING_TODOS = 30;
const MAX_WORKING_TODO_TEXT_CHARS = 240;
const MAX_WORKING_TODO_ID_CHARS = 64;
const MAX_WORKING_SOURCE_MESSAGE_IDS = 64;
const MAX_WORKING_STATE_BYTES = 12 * 1024;
const MAX_WORKING_STATE_TOKENS = 2048;

const DEFAULT_OUTLINE_LIMIT = 80;
const MAX_OUTLINE_LIMIT = 200;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
const DEFAULT_READ_MAX_CHARS = 6_000;
const MAX_READ_MAX_CHARS = 12_000;
const PREVIEW_MAX_CHARS = 140;

const WORKING_STATE_START = "[WORKING STATE — active goal, notes & todos (separate from compressed history)]";
const WORKING_STATE_END = "[/WORKING STATE]";

const VALID_TODO_STATUSES = new Set<ContextWorkingTodo["status"]>(["pending", "in_progress", "done", "blocked"]);
const SHORT_REF_RE = /^m(\d+)$/i;

// --- Exported Contracts ---

export const COMPRESSION_BLOCK_SECURITY_VERSION = 2;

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

export interface ContextCompressionRangeInput {
  startRef: string;
  endRef: string;
  topic: string;
  state: string[];
  decisions?: string[];
  constraints?: string[];
  refs?: string[];
}

export interface ContextWorkingTodo {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "done" | "blocked";
}

export interface ContextWorkingState {
  sessionId: string;
  goal: string;
  notes: string[];
  todos: ContextWorkingTodo[];
  dataClass?: StoredDataClass;
  sourceMessageIds?: string[];
  updatedAt: string;
}

export interface ContextWorkingStatePatch {
  goal?: string;
  notes?: string[];
  todos?: Array<{
    id?: string;
    text: string;
    status?: "pending" | "in_progress" | "done" | "blocked";
  }>;
  clear?: boolean;
}

export interface ContextOutlineEntry {
  kind: "compressed_block" | "message";
  ref: string;
  blockId?: string;
  messageId?: string;
  range?: string;
  startRef?: string;
  endRef?: string;
  role: MessageRole | "compressed_segment";
  topic?: string;
  coveredCount?: number;
  createdAt: string;
  dataClass: StoredDataClass;
  preview: string;
  estimatedTokens: number;
  compressible: boolean;
}

export interface ContextOutlineSnapshot {
  sessionId: string;
  generatedAt: string;
  totalMessages: number;
  activeBlockCount: number;
  uncompressedCount: number;
  compressedMessageCount: number;
  protectedTailStartRef: string | null;
  contextWindowTokens: number;
  estimatedRawTokens: number;
  estimatedProjectedTokens: number;
  savedTokens: number;
  occupancyRatio: number;
  truncated: boolean;
  entries: ContextOutlineEntry[];
}

export interface ContextReadRangeItem {
  ref: string;
  messageId: string;
  role: MessageRole;
  createdAt: string;
  dataClass: StoredDataClass;
  content: string;
}

export interface ContextReadRangeResult {
  sessionId: string;
  rangeLabel: string;
  totalMatched: number;
  truncated: boolean;
  items: ContextReadRangeItem[];
}

export interface ContextProjectionResult {
  projectedMessages: MessageRecord[];
  activeBlocks: ContextCompressionBlock[];
  hiddenMessageIds: Set<string>;
  refByMessageId: Map<string, string>;
  estimatedRawTokens: number;
  estimatedProjectedTokens: number;
}

export interface CompressRangesResult {
  blocks: ContextCompressionBlock[];
  supersededBlockIds: string[];
  estimatedTokensSaved: number;
}

export interface SegmentedContextStoreDeps {
  db: KernelDatabase;
  isMessageRevoked?: (messageId: string) => boolean;
  now?: () => Date;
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

// --- Internal Persistence Envelopes & Helpers ---

interface PersistedSegmentsEnvelope {
  schemaVersion: 1;
  nextBlockSeq: number;
  blocks: ContextCompressionBlock[];
}

interface IndexedSessionTimeline {
  messages: MessageRecord[];
  refByMessageId: Map<string, string>;
  indexByMessageId: Map<string, number>;
  messageByRef: Map<string, MessageRecord>;
}

interface IndexSpan {
  startIdx: number;
  endIdx: number;
}

interface ActiveBlockSpan extends IndexSpan {
  block: ContextCompressionBlock;
}

export function formatMessageRef(oneBasedIndex: number): string {
  return `m${String(Math.max(1, Math.trunc(oneBasedIndex))).padStart(5, "0")}`;
}

export function formatBlockId(oneBasedSeq: number): string {
  return `b${String(Math.max(1, Math.trunc(oneBasedSeq))).padStart(5, "0")}`;
}

function segmentsStateKey(sessionId: string): string {
  return `${CONTEXT_SEGMENTS_STATE_PREFIX}${sessionId}`;
}

function workingStateKey(sessionId: string): string {
  return `${CONTEXT_WORKING_STATE_PREFIX}${sessionId}`;
}

function parseBlockNumber(blockId: string): number {
  const match = /^b(\d+)$/i.exec(blockId.trim());
  return match ? Number(match[1]) : 0;
}

function containsInlineSecret(texts: readonly string[]): boolean {
  if (texts.length === 0) return false;
  if (detectInlineSecretPattern(texts)) return true;
  for (const text of texts) {
    if (text && classifyLocalSensitivity(text).level === "secret") return true;
  }
  return false;
}

function redactForDisplay(text: string): string {
  if (!text) return "";
  const redacted = redactSecretString(text).value;
  if (detectInlineSecretPattern([redacted]) || classifyLocalSensitivity(redacted).level === "secret") {
    return "[REDACTED:SECRET]";
  }
  return redacted;
}

function redactPreview(text: string, maxChars = PREVIEW_MAX_CHARS): string {
  const singleLine = redactForDisplay(text).replace(/\s+/gu, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`;
}

function messageTokenEstimator(messages: readonly MessageRecord[], cutoffId?: string | null) {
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

function renderCompressedSegmentSummary(params: {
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

function cloneBlock(block: ContextCompressionBlock): ContextCompressionBlock {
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

function cloneWorkingState(state: ContextWorkingState): ContextWorkingState {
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

function normalizeSourceMessageIds(ids: readonly string[] | undefined): string[] {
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

function normalizeTargetMessageIds(messageIds: readonly string[]): Set<string> {
  const targetIds = new Set<string>();
  for (const raw of messageIds) {
    if (typeof raw !== "string") continue;
    const stripped = stripMessageRefPrefix(raw);
    if (stripped) targetIds.add(stripped);
  }
  return targetIds;
}

function normalizeStringList(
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

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function computeAtomicTurnToolGroups(messages: readonly MessageRecord[]): IndexSpan[] {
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

function collectMessageDataClasses(msg: MessageRecord): DataClass[] {
  const classes: DataClass[] = [msg.dataClass];
  if (Array.isArray(msg.metadata.toolTrace)) {
    for (const entry of msg.metadata.toolTrace) {
      if (entry.dataClass) classes.push(entry.dataClass);
    }
  }
  return classes;
}

function isMessageRestricted(msg: MessageRecord): boolean {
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

// --- SegmentedContextStore ---

export class SegmentedContextStore {
  private readonly db: KernelDatabase;
  private readonly isMessageRevoked?: (messageId: string) => boolean;
  private readonly now: () => Date;
  private readonly touchedSessionIds = new Set<string>();

  constructor(deps: SegmentedContextStoreDeps) {
    this.db = deps.db;
    this.isMessageRevoked = deps.isMessageRevoked;
    this.now = deps.now ?? (() => new Date());
  }

  public formatWorkingStateBlock(state: ContextWorkingState | null | undefined): string | null {
    return formatWorkingStateBlock(state);
  }

  public getLatestUserMessageId(sessionId: string): string | null {
    const messages = this.db.listMessages(sessionId);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!;
      if (msg.role === "user" && (msg.status === "committed" || msg.status === "streaming")) {
        return msg.id;
      }
    }
    return null;
  }

  private buildTimelineFromMessages(messages: readonly MessageRecord[]): IndexedSessionTimeline {
    const list = Array.isArray(messages) ? [...messages] : [];
    const refByMessageId = new Map<string, string>();
    const indexByMessageId = new Map<string, number>();
    const messageByRef = new Map<string, MessageRecord>();
    for (let i = 0; i < list.length; i += 1) {
      const msg = list[i]!;
      const ref = formatMessageRef(i + 1);
      refByMessageId.set(msg.id, ref);
      indexByMessageId.set(msg.id, i);
      messageByRef.set(ref, msg);
    }
    return { messages: list, refByMessageId, indexByMessageId, messageByRef };
  }

  public resolveRefs(sessionId: string): IndexedSessionTimeline {
    return this.buildTimelineFromMessages(this.db.listMessages(sessionId));
  }

  public listBlocks(sessionId: string, options?: { includeInactive?: boolean }): ContextCompressionBlock[] {
    const env = this.loadSegmentsEnvelope(sessionId);
    const filtered = options?.includeInactive ? env.blocks : env.blocks.filter((b) => b.active);
    return filtered.map(cloneBlock);
  }

  public hasActiveBlocks(sessionId: string): boolean {
    const env = this.loadSegmentsEnvelope(sessionId);
    return env.blocks.some((b) => b.active);
  }

  public getBlock(sessionId: string, blockId: string): ContextCompressionBlock | null {
    const normalized = blockId.trim().toLowerCase();
    if (!normalized) return null;
    const env = this.loadSegmentsEnvelope(sessionId);
    const found = env.blocks.find((b) => b.blockId.toLowerCase() === normalized);
    return found ? cloneBlock(found) : null;
  }

  public compressRanges(
    sessionId: string,
    ranges: ContextCompressionRangeInput[],
    options?: { allowRestricted?: boolean; protectedTailMessageIds?: readonly string[] },
  ): CompressRangesResult {
    const session = this.db.getSession(sessionId);
    if (!session) {
      throw new SegmentedContextError("SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    }
    if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > MAX_RANGES_PER_CALL) {
      throw new SegmentedContextError(
        "INVALID_INPUT",
        `ranges must contain between 1 and ${MAX_RANGES_PER_CALL} items.`,
      );
    }

    const timeline = this.resolveRefs(sessionId);
    const { messages } = timeline;
    const estimateMessageTokens = messageTokenEstimator(messages, session.toolClearCutoffMessageId);
    const envelope = this.loadSegmentsEnvelope(sessionId);
    const activeBlockSpans = this.computeValidActiveBlockSpans(envelope.blocks, timeline);
    const atomicToolGroups = computeAtomicTurnToolGroups(messages);

    const effectiveProtectedStartIdx = this.computeProtectedTailStartIndex(messages, options?.protectedTailMessageIds);
    const protectedSet = new Set((options?.protectedTailMessageIds ?? []).filter(Boolean));
    const allowRestricted = options?.allowRestricted === true;

    interface ValidatedRange {
      startIdx: number;
      endIdx: number;
      startRef: string;
      endRef: string;
      topic: string;
      state: string[];
      decisions: string[];
      constraints: string[];
      refs: string[];
      coveredMessages: MessageRecord[];
      supersededBlocks: ContextCompressionBlock[];
      dataClass: StoredDataClass;
    }

    // Phase 1: Validate EVERY range strictly BEFORE mutating persisted state (all-or-nothing).
    const validated: ValidatedRange[] = [];

    for (let i = 0; i < ranges.length; i += 1) {
      const raw = ranges[i];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new SegmentedContextError("INVALID_INPUT", `ranges[${i}] must be an object.`);
      }
      if (typeof raw.startRef !== "string" || typeof raw.endRef !== "string") {
        throw new SegmentedContextError("INVALID_INPUT", `ranges[${i}] requires string startRef and endRef.`);
      }
      if (typeof raw.topic !== "string") {
        throw new SegmentedContextError("INVALID_INPUT", `ranges[${i}].topic must be a string.`);
      }
      const topic = raw.topic.replace(/[\r\n]+/g, " ").trim();
      if (!topic || topic.length > MAX_TOPIC_CHARS) {
        throw new SegmentedContextError(
          "INVALID_INPUT",
          `ranges[${i}].topic must be non-empty and at most ${MAX_TOPIC_CHARS} characters.`,
        );
      }

      const state = normalizeStringList(raw.state, `ranges[${i}].state`, {
        requiredNonEmpty: true,
        maxItems: MAX_BULLETS_PER_SECTION,
        maxItemChars: MAX_BULLET_CHARS,
      });
      const decisions = normalizeStringList(raw.decisions, `ranges[${i}].decisions`, {
        requiredNonEmpty: false,
        maxItems: MAX_BULLETS_PER_SECTION,
        maxItemChars: MAX_BULLET_CHARS,
      });
      const constraints = normalizeStringList(raw.constraints, `ranges[${i}].constraints`, {
        requiredNonEmpty: false,
        maxItems: MAX_BULLETS_PER_SECTION,
        maxItemChars: MAX_BULLET_CHARS,
      });
      const refs = normalizeStringList(raw.refs, `ranges[${i}].refs`, {
        requiredNonEmpty: false,
        maxItems: MAX_BULLETS_PER_SECTION,
        maxItemChars: MAX_BULLET_CHARS,
      });

      const allSummaryTexts = [topic, ...state, ...decisions, ...constraints, ...refs];
      if (containsInlineSecret(allSummaryTexts)) {
        throw new SegmentedContextError(
          "SECRET_DETECTED",
          `ranges[${i}] contains inline secret/credential patterns and was rejected before storage.`,
        );
      }

      const startIdx = this.resolveRefIndex(raw.startRef, timeline);
      if (startIdx < 0) {
        throw new SegmentedContextError(
          "REF_NOT_FOUND",
          `startRef '${raw.startRef}' does not resolve to a visible message in session '${sessionId}'.`,
        );
      }
      const endIdx = this.resolveRefIndex(raw.endRef, timeline);
      if (endIdx < 0) {
        throw new SegmentedContextError(
          "REF_NOT_FOUND",
          `endRef '${raw.endRef}' does not resolve to a visible message in session '${sessionId}'.`,
        );
      }
      if (startIdx > endIdx) {
        throw new SegmentedContextError(
          "INVALID_RANGE",
          `startRef '${raw.startRef}' (${formatMessageRef(startIdx + 1)}) must be <= endRef '${raw.endRef}' (${formatMessageRef(endIdx + 1)}).`,
        );
      }

      // Check protected tail (latest committed user message & beyond, in-flight streaming turn, explicit protectedTailMessageIds).
      if (effectiveProtectedStartIdx >= 0 && endIdx >= effectiveProtectedStartIdx) {
        const protectedRef = formatMessageRef(effectiveProtectedStartIdx + 1);
        const suggestedEndRef = effectiveProtectedStartIdx > startIdx
          ? formatMessageRef(effectiveProtectedStartIdx)
          : undefined;
        throw new SegmentedContextError(
          "PROTECTED_TAIL",
          `Range ${formatMessageRef(startIdx + 1)}..${formatMessageRef(endIdx + 1)} covers protected tail/in-flight turn starting at ${protectedRef}.`,
          suggestedEndRef ? { suggestedStartRef: formatMessageRef(startIdx + 1), suggestedEndRef } : undefined,
        );
      }
      if (effectiveProtectedStartIdx < 0) {
        throw new SegmentedContextError(
          "PROTECTED_TAIL",
          "Cannot compress messages before a committed user turn exists in this session.",
        );
      }

      const coveredMessages = messages.slice(startIdx, endIdx + 1);
      for (const msg of coveredMessages) {
        if (msg.status === "streaming" || protectedSet.has(msg.id)) {
          throw new SegmentedContextError(
            "PROTECTED_TAIL",
            `Range covers protected or in-flight message '${timeline.refByMessageId.get(msg.id) ?? msg.id}'.`,
          );
        }
        if (this.isMessageRevoked?.(msg.id)) {
          throw new SegmentedContextError(
            "INVALID_RANGE",
            `Range includes revoked message '${timeline.refByMessageId.get(msg.id) ?? msg.id}' which cannot be compressed.`,
          );
        }
      }

      // Fixed-point boundary check across existing active blocks AND atomic assistant/tool-trace groups.
      let fixStart = startIdx;
      let fixEnd = endIdx;
      let hitBlockPartial = false;
      let hitTurnBoundary = false;
      let changed = true;
      while (changed) {
        changed = false;
        for (const span of activeBlockSpans) {
          if (fixStart <= span.endIdx && fixEnd >= span.startIdx) {
            if (span.startIdx < fixStart) {
              fixStart = span.startIdx;
              hitBlockPartial = true;
              changed = true;
            }
            if (span.endIdx > fixEnd) {
              fixEnd = span.endIdx;
              hitBlockPartial = true;
              changed = true;
            }
          }
        }
        for (const group of atomicToolGroups) {
          if (fixStart <= group.endIdx && fixEnd >= group.startIdx) {
            if (group.startIdx < fixStart) {
              fixStart = group.startIdx;
              hitTurnBoundary = true;
              changed = true;
            }
            if (group.endIdx > fixEnd) {
              fixEnd = group.endIdx;
              hitTurnBoundary = true;
              changed = true;
            }
          }
        }
      }

      if (fixStart !== startIdx || fixEnd !== endIdx) {
        const suggestedStartRef = formatMessageRef(fixStart + 1);
        const suggestedEndRef = formatMessageRef(fixEnd + 1);
        const code: SegmentedContextErrorCode = hitBlockPartial ? "PARTIAL_BLOCK_OVERLAP" : "TURN_BOUNDARY_SPLIT";
        const reason = hitBlockPartial
          ? "partially overlaps an existing active compression block"
          : hitTurnBoundary
            ? "splits an atomic assistant/tool-trace turn group"
            : "crosses an indivisible boundary";
        const tailCaveat = fixEnd >= effectiveProtectedStartIdx
          ? " (note: expanded end reaches the protected tail/in-flight turn and cannot be compressed yet)"
          : "";
        throw new SegmentedContextError(
          code,
          `Range ${formatMessageRef(startIdx + 1)}..${formatMessageRef(endIdx + 1)} ${reason}. Suggested range: ${suggestedStartRef}..${suggestedEndRef}${tailCaveat}.`,
          { suggestedStartRef, suggestedEndRef },
        );
      }

      const supersededBlocks = activeBlockSpans
        .filter((span) => span.startIdx >= startIdx && span.endIdx <= endIdx)
        .map((span) => span.block);

      // V05 restricted guard & non-downgrading sensitivity propagation (includes session.dataClass floor).
      const allClasses: DataClass[] = [session.dataClass];
      for (const msg of coveredMessages) allClasses.push(...collectMessageDataClasses(msg));
      for (const block of supersededBlocks) allClasses.push(block.dataClass);
      const effectiveDataClass = toStoredDataClass(resolveEffectiveDataClass(allClasses));
      if (effectiveDataClass === "restricted" && !allowRestricted) {
        throw new SegmentedContextError(
          "RESTRICTED_DENIED",
          `Range ${formatMessageRef(startIdx + 1)}..${formatMessageRef(endIdx + 1)} includes restricted content and requires explicit allowRestricted authorization.`,
        );
      }

      validated.push({
        startIdx,
        endIdx,
        startRef: formatMessageRef(startIdx + 1),
        endRef: formatMessageRef(endIdx + 1),
        topic,
        state,
        decisions,
        constraints,
        refs,
        coveredMessages,
        supersededBlocks,
        dataClass: effectiveDataClass,
      });
    }

    // Check pairwise non-overlap across all ranges in the same call.
    validated.sort((a, b) => a.startIdx - b.startIdx || a.endIdx - b.endIdx);
    for (let i = 1; i < validated.length; i += 1) {
      const prev = validated[i - 1]!;
      const curr = validated[i]!;
      if (prev.endIdx >= curr.startIdx) {
        throw new SegmentedContextError(
          "OVERLAPPING_RANGES",
          `Ranges ${prev.startRef}..${prev.endRef} and ${curr.startRef}..${curr.endRef} overlap within the same compress_context call.`,
        );
      }
    }

    // Phase 2: Atomic state transition & single persistence write.
    const createdAt = this.now().toISOString();
    let nextSeq = Math.max(
      envelope.nextBlockSeq,
      envelope.blocks.reduce((max, b) => Math.max(max, parseBlockNumber(b.blockId)), 0) + 1,
    );
    const supersededIdSet = new Set<string>();
    const createdBlocks: ContextCompressionBlock[] = [];
    let estimatedTokensSaved = 0;

    for (const item of validated) {
      const blockId = formatBlockId(nextSeq);
      nextSeq += 1;

      const coveredMessageIds = item.coveredMessages.map((m) => m.id);
      const archivedUserRefs = item.coveredMessages
        .filter((m) => m.role === "user")
        .map((m) => timeline.refByMessageId.get(m.id)!)
        .filter(Boolean);
      const supersedesBlockIds = item.supersededBlocks.map((b) => b.blockId);
      for (const id of supersedesBlockIds) supersededIdSet.add(id);

      const renderedSummary = renderCompressedSegmentSummary({
        blockId,
        startRef: item.startRef,
        endRef: item.endRef,
        topic: item.topic,
        state: item.state,
        decisions: item.decisions,
        constraints: item.constraints,
        refs: item.refs,
        archivedUserRefs,
        coveredCount: coveredMessageIds.length,
      });

      const block: ContextCompressionBlock = {
        securityVersion: COMPRESSION_BLOCK_SECURITY_VERSION,
        blockId,
        sessionId,
        startMessageId: item.coveredMessages[0]!.id,
        endMessageId: item.coveredMessages.at(-1)!.id,
        startRef: item.startRef,
        endRef: item.endRef,
        topic: item.topic,
        state: item.state,
        decisions: item.decisions,
        constraints: item.constraints,
        refs: item.refs,
        coveredMessageIds,
        archivedUserRefs,
        dataClass: item.dataClass,
        renderedSummary,
        supersedesBlockIds,
        active: true,
        createdAt,
      };
      createdBlocks.push(block);

      // Compute token savings against previous projected view of this span.
      const prevCoveredBySuperseded = new Set<string>();
      let prevProjectedTokens = 0;
      for (const oldBlock of item.supersededBlocks) {
        prevProjectedTokens += estimateTokens(oldBlock.renderedSummary);
        for (const mid of oldBlock.coveredMessageIds) prevCoveredBySuperseded.add(mid);
      }
      for (const msg of item.coveredMessages) {
        if (!prevCoveredBySuperseded.has(msg.id)) {
          prevProjectedTokens += estimateMessageTokens(msg);
        }
      }
      const nextTokens = estimateTokens(renderedSummary);
      estimatedTokensSaved += Math.max(0, prevProjectedTokens - nextTokens);
    }

    const updatedBlocks: ContextCompressionBlock[] = envelope.blocks.map((existing) =>
      supersededIdSet.has(existing.blockId) ? { ...cloneBlock(existing), active: false } : cloneBlock(existing),
    );
    updatedBlocks.push(...createdBlocks);

    this.saveSegmentsEnvelope(sessionId, {
      schemaVersion: 1,
      nextBlockSeq: nextSeq,
      blocks: updatedBlocks,
    });

    const overallDataClass = toStoredDataClass(resolveEffectiveDataClass(createdBlocks.map((b) => b.dataClass)));
    this.db.appendAuditEvent({
      eventType: "context.segments_compressed",
      sessionId,
      actor: "agent",
      dataClass: overallDataClass,
      payload: {
        blockIds: createdBlocks.map((b) => b.blockId),
        supersededBlockIds: Array.from(supersededIdSet),
        coveredCount: createdBlocks.reduce((acc, b) => acc + b.coveredMessageIds.length, 0),
        estimatedTokensSaved,
      },
    });

    return {
      blocks: createdBlocks.map(cloneBlock),
      supersededBlockIds: Array.from(supersededIdSet),
      estimatedTokensSaved,
    };
  }

  public projectMessages(
    sessionId: string,
    messages: readonly MessageRecord[],
    options?: {
      includeRefTags?: boolean;
      allowRestricted?: boolean;
      protectedMessageIds?: readonly string[];
      /** Optional already-loaded anchored window messages; avoids full `db.listMessages()` scan unless a block spans before the window. */
      windowMessages?: readonly MessageRecord[];
    },
  ): ContextProjectionResult {
    const session = this.db.getSession(sessionId);
    const sessionRestricted = session?.dataClass === "restricted";
    const estimateMessageTokens = messageTokenEstimator(messages, session?.toolClearCutoffMessageId);
    const estimatedRawTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    const envelope = this.loadSegmentsEnvelope(sessionId);
    const allowRestricted = options?.allowRestricted === true;
    const protectedIdSet = new Set((options?.protectedMessageIds ?? []).filter(Boolean));
    const inputIds = new Set(messages.map((m) => m.id));

    const overlappingActiveBlocks = envelope.blocks.filter(
      (block) =>
        block.active
        && block.securityVersion === COMPRESSION_BLOCK_SECURITY_VERSION
        && !((sessionRestricted || block.dataClass === "restricted") && !allowRestricted)
        && block.coveredMessageIds.some((id) => inputIds.has(id)),
    );

    // W2-2 Fast Path 1: zero overlapping active blocks and no canonical ref tags requested -> 0 full DB scans!
    if (overlappingActiveBlocks.length === 0 && !options?.includeRefTags) {
      const refByMessageId = new Map<string, string>();
      for (let i = 0; i < messages.length; i += 1) {
        refByMessageId.set(messages[i]!.id, formatMessageRef(i + 1));
      }
      return {
        projectedMessages: [...messages],
        activeBlocks: [],
        hiddenMessageIds: new Set<string>(),
        refByMessageId,
        estimatedRawTokens,
        estimatedProjectedTokens: estimatedRawTokens,
      };
    }

    // W2-2 Fast Path 2: use already-loaded anchored window messages when all overlapping active blocks are
    // contained completely within the window (only falling back to full DB scan if a block spans before the anchor
    // or if global canonical ref tags are requested).
    const candidateWindow = options?.windowMessages ?? messages;
    const candidateIdSet = new Set(candidateWindow.map((m) => m.id));
    const allOverlappingWithinWindow = overlappingActiveBlocks.every((block) =>
      block.coveredMessageIds.every((id) => candidateIdSet.has(id)),
    );
    const windowHasCommittedUser = this.findLatestCommittedUserIndex(candidateWindow) >= 0;
    const canUseWindowTimeline = !options?.includeRefTags && allOverlappingWithinWindow && windowHasCommittedUser;

    const timeline = canUseWindowTimeline
      ? this.buildTimelineFromMessages(candidateWindow)
      : this.resolveRefs(sessionId);
    const refByMessageId = new Map<string, string>();
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      const canonicalRef = timeline.refByMessageId.get(msg.id);
      if (canonicalRef) {
        refByMessageId.set(msg.id, canonicalRef);
      } else {
        refByMessageId.set(msg.id, formatMessageRef(i + 1));
      }
    }

    const effectiveTailStartIdx = this.computeProtectedTailStartIndex(timeline.messages);

    const eligibleBlocks: ContextCompressionBlock[] = [];
    const blockByCoveredId = new Map<string, ContextCompressionBlock>();

    for (const block of overlappingActiveBlocks) {
      if (!this.isBlockCurrentlyValid(block, timeline)) continue;
      const coversProtected = block.coveredMessageIds.some((id) => {
        if (protectedIdSet.has(id)) return true;
        if (effectiveTailStartIdx >= 0) {
          const idx = timeline.indexByMessageId.get(id);
          if (idx !== undefined && idx >= effectiveTailStartIdx) return true;
        }
        return false;
      });
      if (coversProtected) continue;
      eligibleBlocks.push(block);
      for (const id of block.coveredMessageIds) {
        blockByCoveredId.set(id, block);
      }
    }

    if (eligibleBlocks.length === 0) {
      return {
        projectedMessages: [...messages],
        activeBlocks: [],
        hiddenMessageIds: new Set<string>(),
        refByMessageId,
        estimatedRawTokens,
        estimatedProjectedTokens: estimatedRawTokens,
      };
    }

    const projectedMessages: MessageRecord[] = [];
    const hiddenMessageIds = new Set<string>();
    const emittedBlockIds = new Set<string>();
    const appliedBlocks: ContextCompressionBlock[] = [];

    for (const msg of messages) {
      const block = blockByCoveredId.get(msg.id);
      if (block) {
        hiddenMessageIds.add(msg.id);
        if (!emittedBlockIds.has(block.blockId)) {
          emittedBlockIds.add(block.blockId);
          appliedBlocks.push(cloneBlock(block));
          projectedMessages.push({
            id: `seg_${block.blockId}`,
            sessionId,
            role: "user",
            content: block.renderedSummary,
            status: "committed",
            dataClass: sessionRestricted ? "restricted" : block.dataClass,
            metadata: {
              compressedSegment: {
                blockId: block.blockId,
                startRef: block.startRef,
                endRef: block.endRef,
                topic: block.topic,
                coveredCount: block.coveredMessageIds.length,
              },
            },
            createdAt: block.createdAt,
            updatedAt: block.createdAt,
          });
        }
        continue;
      }

      if (options?.includeRefTags && msg.role === "user") {
        const ref = refByMessageId.get(msg.id);
        projectedMessages.push(ref ? { ...msg, metadata: { ...msg.metadata, contextRef: ref } } : msg);
      } else {
        projectedMessages.push(msg);
      }
    }

    const estimatedProjectedTokens = projectedMessages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    return {
      projectedMessages,
      activeBlocks: appliedBlocks,
      hiddenMessageIds,
      refByMessageId,
      estimatedRawTokens,
      estimatedProjectedTokens,
    };
  }

  public invalidateBlocksForMessages(
    sessionId: string | null,
    messageIds: readonly string[],
    reason = "message_invalidated",
  ): number {
    const targetIds = normalizeTargetMessageIds(messageIds);
    if (targetIds.size === 0) return 0;

    const targetSessions = sessionId
      ? [sessionId]
      : this.collectAllSegmentSessionIds();

    let totalRemoved = 0;

    for (const sid of targetSessions) {
      const raw = this.db.getState(segmentsStateKey(sid));
      if (!raw) continue;
      const envelope = this.parseSegmentsEnvelope(raw);
      if (envelope.blocks.length === 0) {
        this.db.deleteState(segmentsStateKey(sid));
        continue;
      }

      // Compute short refs ONLY for messages that actually belong to this session `sid` (A06 isolation).
      const timeline = this.resolveRefs(sid);
      const targetIdPatterns = Array.from(targetIds).map(
        (id) => new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(id)}(?![A-Za-z0-9_])`),
      );
      const localShortRefPatterns: RegExp[] = [];
      for (const mid of targetIds) {
        const shortRef = timeline.refByMessageId.get(mid);
        if (shortRef) {
          localShortRefPatterns.push(new RegExp(`\\b${escapeRegExp(shortRef)}\\b`, "i"));
        }
      }

      const removedBlockIds: string[] = [];
      const keptBlocks: ContextCompressionBlock[] = [];

      for (const block of envelope.blocks) {
        const matches = this.blockReferencesAnyTarget(block, targetIds, targetIdPatterns, localShortRefPatterns);
        if (matches) {
          removedBlockIds.push(block.blockId);
        } else {
          keptBlocks.push(block);
        }
      }

      if (removedBlockIds.length === 0) continue;

      totalRemoved += removedBlockIds.length;
      if (keptBlocks.length === 0) {
        this.db.deleteState(segmentsStateKey(sid));
      } else {
        this.saveSegmentsEnvelope(sid, {
          schemaVersion: 1,
          nextBlockSeq: envelope.nextBlockSeq,
          blocks: keptBlocks,
        });
      }

      this.db.appendAuditEvent({
        eventType: "context.segments_invalidated",
        sessionId: sid,
        actor: "system",
        dataClass: "public",
        payload: {
          removedCount: removedBlockIds.length,
          blockIds: removedBlockIds,
          reason,
        },
      });
    }

    return totalRemoved;
  }

  public clearWorkingState(sessionId: string, reason = "working_state_cleared"): boolean {
    const key = workingStateKey(sessionId);
    if (this.db.getState(key) === null) return false;
    this.db.deleteState(key);
    this.db.appendAuditEvent({
      eventType: "context.working_state_invalidated",
      sessionId,
      actor: "system",
      dataClass: "public",
      payload: {
        reason,
      },
    });
    return true;
  }

  public clearSessionState(
    sessionId: string,
    reason = "session_purged",
  ): { removedBlocks: number; clearedWorkingState: boolean } {
    const segKey = segmentsStateKey(sessionId);
    const rawSeg = this.db.getState(segKey);
    let removedBlocks = 0;
    if (rawSeg !== null) {
      const envelope = this.parseSegmentsEnvelope(rawSeg);
      removedBlocks = envelope.blocks.length;
      const blockIds = envelope.blocks.map((b) => b.blockId);
      this.db.deleteState(segKey);
      if (removedBlocks > 0) {
        this.db.appendAuditEvent({
          eventType: "context.segments_invalidated",
          sessionId,
          actor: "system",
          dataClass: "public",
          payload: {
            removedCount: removedBlocks,
            blockIds,
            reason,
          },
        });
      }
    }
    const clearedWorkingState = this.clearWorkingState(sessionId, reason);
    return { removedBlocks, clearedWorkingState };
  }

  public invalidateWorkingStateForMessages(
    sessionId: string | null,
    messageIds: readonly string[],
    reason = "message_invalidated",
  ): number {
    const targetIds = normalizeTargetMessageIds(messageIds);
    if (targetIds.size === 0) return 0;

    const targetSessions = sessionId
      ? [sessionId]
      : this.collectAllWorkingStateSessionIds();

    const targetIdPatterns = Array.from(targetIds).map(
      (id) => new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(id)}(?![A-Za-z0-9_])`),
    );

    let totalRemoved = 0;

    for (const sid of targetSessions) {
      const raw = this.db.getState(workingStateKey(sid));
      if (!raw) continue;
      const state = this.parsePersistedWorkingState(sid, raw);
      if (!state) continue;

      let matched = Boolean(state.sourceMessageIds?.some((id) => targetIds.has(id)));

      if (!matched) {
        // Compute short refs ONLY for messages that actually belong to this session `sid` (A06 isolation).
        const timeline = this.resolveRefs(sid);
        const localShortRefPatterns: RegExp[] = [];
        for (const mid of targetIds) {
          const shortRef = timeline.refByMessageId.get(mid);
          if (shortRef) {
            localShortRefPatterns.push(new RegExp(`\\b${escapeRegExp(shortRef)}\\b`, "i"));
          }
        }
        const searchableTexts = [
          state.goal,
          ...state.notes,
          ...state.todos.flatMap((t) => [t.id, t.text]),
        ];
        for (const text of searchableTexts) {
          if (!text) continue;
          if (
            targetIdPatterns.some((re) => re.test(text))
            || localShortRefPatterns.some((re) => re.test(text))
          ) {
            matched = true;
            break;
          }
        }
      }

      if (matched && this.clearWorkingState(sid, reason)) {
        totalRemoved += 1;
      }
    }

    return totalRemoved;
  }

  public scrubWorkingStateByMatchText(
    sessionId: string | null,
    matchTokens: readonly string[],
    reason = "working_state_scrubbed",
  ): number {
    const loweredSet = new Set<string>();
    for (const raw of matchTokens) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      const minLen = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(trimmed) ? 2 : 3;
      if (trimmed.length < minLen) continue;
      if (trimmed.startsWith("session:") || trimmed.startsWith("source:session:")) continue;
      loweredSet.add(trimmed.toLowerCase());
    }
    const loweredTokens = Array.from(loweredSet);
    if (loweredTokens.length === 0) return 0;

    const matchesToken = (text: string): boolean => {
      if (!text) return false;
      const lower = text.toLowerCase();
      return loweredTokens.some((tok) => lower.includes(tok));
    };

    const targetSessions = sessionId
      ? [sessionId]
      : this.collectAllWorkingStateSessionIds();

    let scrubbedSessions = 0;

    for (const sid of targetSessions) {
      const raw = this.db.getState(workingStateKey(sid));
      if (!raw) continue;
      const state = this.parsePersistedWorkingState(sid, raw);
      if (!state) continue;

      if (state.goal && matchesToken(state.goal)) {
        if (this.clearWorkingState(sid, reason)) {
          scrubbedSessions += 1;
        }
        continue;
      }

      const nextNotes = state.notes.filter((note) => !matchesToken(note));
      const nextTodos = state.todos.filter((todo) => !matchesToken(todo.text) && !matchesToken(todo.id));
      const removedNotes = state.notes.length - nextNotes.length;
      const removedTodos = state.todos.length - nextTodos.length;
      if (removedNotes === 0 && removedTodos === 0) continue;

      const isEmpty = !state.goal && nextNotes.length === 0 && nextTodos.length === 0;
      if (isEmpty) {
        if (this.clearWorkingState(sid, reason)) {
          scrubbedSessions += 1;
        }
        continue;
      }

      const nextState: ContextWorkingState = {
        sessionId: sid,
        goal: state.goal,
        notes: nextNotes,
        todos: nextTodos,
        ...(state.dataClass ? { dataClass: state.dataClass } : {}),
        ...(state.sourceMessageIds && state.sourceMessageIds.length > 0
          ? { sourceMessageIds: [...state.sourceMessageIds] }
          : {}),
        updatedAt: this.now().toISOString(),
      };
      this.touchedSessionIds.add(sid);
      this.db.setState(workingStateKey(sid), JSON.stringify(nextState));
      this.db.appendAuditEvent({
        eventType: "context.working_state_scrubbed",
        sessionId: sid,
        actor: "system",
        dataClass: "public",
        payload: {
          removedNotes,
          removedTodos,
          reason,
        },
      });
      scrubbedSessions += 1;
    }

    return scrubbedSessions;
  }

  public clearAllStateForSqliteOnlyRestore(
    reason = "sqlite_only_restore_reset",
  ): { removedSegmentKeys: number; removedWorkingStateKeys: number } {
    const segmentSessionIds = this.collectAllSegmentSessionIds();
    const workingStateSessionIds = this.collectAllWorkingStateSessionIds();
    let removedSegmentKeys = 0;
    let removedWorkingStateKeys = 0;

    for (const sid of segmentSessionIds) {
      const key = segmentsStateKey(sid);
      if (this.db.getState(key) !== null) {
        this.db.deleteState(key);
        removedSegmentKeys += 1;
      }
    }
    for (const sid of workingStateSessionIds) {
      const key = workingStateKey(sid);
      if (this.db.getState(key) !== null) {
        this.db.deleteState(key);
        removedWorkingStateKeys += 1;
      }
    }
    this.touchedSessionIds.clear();

    if (removedSegmentKeys > 0 || removedWorkingStateKeys > 0) {
      this.db.appendAuditEvent({
        eventType: "context.state_cleared_for_restore",
        actor: "system",
        dataClass: "public",
        payload: {
          removedSegmentKeys,
          removedWorkingStateKeys,
          reason,
        },
      });
    }

    return { removedSegmentKeys, removedWorkingStateKeys };
  }

  public getOutline(
    sessionId: string,
    options?: { allowRestricted?: boolean; limit?: number; contextWindowTokens?: number },
  ): ContextOutlineSnapshot {
    const session = this.db.getSession(sessionId);
    if (!session) {
      throw new SegmentedContextError("SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    }

    const allowRestricted = options?.allowRestricted === true;
    const sessionRestricted = session.dataClass === "restricted";
    const limit = this.normalizeBoundedInt(options?.limit, DEFAULT_OUTLINE_LIMIT, 1, MAX_OUTLINE_LIMIT);
    const contextWindowTokens = this.normalizeBoundedInt(
      options?.contextWindowTokens,
      DEFAULT_CONTEXT_WINDOW_TOKENS,
      1_000,
      2_000_000,
    );

    const timeline = this.resolveRefs(sessionId);
    const protectedTailStartIdx = this.computeProtectedTailStartIndex(timeline.messages);
    const protectedTailStartRef = protectedTailStartIdx >= 0 ? formatMessageRef(protectedTailStartIdx + 1) : null;

    const envelope = this.loadSegmentsEnvelope(sessionId);
    const validActiveSpans = this.computeValidActiveBlockSpans(envelope.blocks, timeline)
      .filter((span) => allowRestricted || (!sessionRestricted && span.block.dataClass !== "restricted"));

    const blockByCoveredId = new Map<string, ActiveBlockSpan>();
    for (const span of validActiveSpans) {
      for (const id of span.block.coveredMessageIds) {
        blockByCoveredId.set(id, span);
      }
    }

    const estimateMessageTokens = messageTokenEstimator(timeline.messages, session.toolClearCutoffMessageId);
    const allEntries: ContextOutlineEntry[] = [];
    const emittedBlocks = new Set<string>();
    let totalMessages = 0;
    let activeBlockCount = 0;
    let uncompressedCount = 0;
    let estimatedRawTokens = 0;
    let estimatedProjectedTokens = 0;

    for (let i = 0; i < timeline.messages.length; i += 1) {
      const msg = timeline.messages[i]!;
      if (this.isMessageRevoked?.(msg.id)) continue;
      if (!allowRestricted && (sessionRestricted || isMessageRestricted(msg))) continue;

      totalMessages += 1;
      const msgTokens = estimateMessageTokens(msg);
      estimatedRawTokens += msgTokens;

      const blockSpan = blockByCoveredId.get(msg.id);
      if (blockSpan) {
        const { block } = blockSpan;
        if (!emittedBlocks.has(block.blockId)) {
          emittedBlocks.add(block.blockId);
          activeBlockCount += 1;
          const blockTokens = estimateTokens(block.renderedSummary);
          estimatedProjectedTokens += blockTokens;
          const previewBody = block.state[0] ? `${block.topic} — ${block.state[0]}` : block.topic;
          const effectiveBlockClass = toStoredDataClass(resolveEffectiveDataClass([session.dataClass, block.dataClass]));
          allEntries.push({
            kind: "compressed_block",
            ref: block.blockId,
            blockId: block.blockId,
            range: `${block.startRef}..${block.endRef}`,
            startRef: block.startRef,
            endRef: block.endRef,
            role: "compressed_segment",
            topic: redactPreview(block.topic, MAX_TOPIC_CHARS),
            coveredCount: block.coveredMessageIds.length,
            createdAt: block.createdAt,
            dataClass: effectiveBlockClass,
            preview: redactPreview(previewBody),
            estimatedTokens: blockTokens,
            compressible: protectedTailStartIdx >= 0 && blockSpan.endIdx < protectedTailStartIdx,
          });
        }
        continue;
      }

      uncompressedCount += 1;
      estimatedProjectedTokens += msgTokens;
      const effectiveMsgClass = toStoredDataClass(resolveEffectiveDataClass([session.dataClass, ...collectMessageDataClasses(msg)]));
      allEntries.push({
        kind: "message",
        ref: formatMessageRef(i + 1),
        messageId: msg.id,
        role: msg.role,
        createdAt: msg.createdAt,
        dataClass: effectiveMsgClass,
        preview: redactPreview(msg.content),
        estimatedTokens: msgTokens,
        compressible: protectedTailStartIdx >= 0 && i < protectedTailStartIdx && msg.status !== "streaming",
      });
    }

    const truncated = allEntries.length > limit;
    const entries = truncated ? allEntries.slice(-limit) : allEntries;
    const savedTokens = Math.max(0, estimatedRawTokens - estimatedProjectedTokens);
    const occupancyRatio = Number((estimatedProjectedTokens / contextWindowTokens).toFixed(4));

    return {
      sessionId,
      generatedAt: this.now().toISOString(),
      totalMessages,
      activeBlockCount,
      uncompressedCount,
      compressedMessageCount: Math.max(0, totalMessages - uncompressedCount),
      protectedTailStartRef,
      contextWindowTokens,
      estimatedRawTokens,
      estimatedProjectedTokens,
      savedTokens,
      occupancyRatio,
      truncated,
      entries,
    };
  }

  public readRange(
    sessionId: string,
    params: { blockId?: string; startRef?: string; endRef?: string; maxChars?: number; allowRestricted?: boolean },
  ): ContextReadRangeResult {
    const session = this.db.getSession(sessionId);
    if (!session) {
      throw new SegmentedContextError("SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    }

    const blockId = typeof params.blockId === "string" && params.blockId.trim() ? params.blockId.trim() : undefined;
    const startRef = typeof params.startRef === "string" && params.startRef.trim() ? params.startRef.trim() : undefined;
    const endRef = typeof params.endRef === "string" && params.endRef.trim() ? params.endRef.trim() : undefined;

    if (!blockId && !startRef) {
      throw new SegmentedContextError("INVALID_INPUT", "readRange requires either 'blockId' or 'startRef'.");
    }
    if (blockId && (startRef || endRef)) {
      throw new SegmentedContextError("INVALID_INPUT", "Specify either 'blockId' OR 'startRef'/'endRef', not both.");
    }

    const allowRestricted = params.allowRestricted === true;
    const sessionRestricted = session.dataClass === "restricted";
    const maxChars = this.normalizeBoundedInt(params.maxChars, DEFAULT_READ_MAX_CHARS, 1, MAX_READ_MAX_CHARS);
    const timeline = this.resolveRefs(sessionId);

    let matched: Array<{ ref: string; message: MessageRecord }> = [];
    let rangeLabel = "";

    if (blockId) {
      const block = this.getBlock(sessionId, blockId);
      if (!block) {
        throw new SegmentedContextError(
          "REF_NOT_FOUND",
          `Compression block '${blockId}' not found in session '${sessionId}'.`,
        );
      }
      rangeLabel = `${block.blockId} (${block.startRef}..${block.endRef})`;
      const coveredSet = new Set(block.coveredMessageIds);
      for (let i = 0; i < timeline.messages.length; i += 1) {
        const msg = timeline.messages[i]!;
        if (!coveredSet.has(msg.id)) continue;
        if (this.isMessageRevoked?.(msg.id)) continue;
        if (!allowRestricted && (sessionRestricted || isMessageRestricted(msg))) continue;
        matched.push({ ref: formatMessageRef(i + 1), message: msg });
      }
    } else {
      const resolvedStart = this.resolveRefIndex(startRef!, timeline);
      if (resolvedStart < 0) {
        throw new SegmentedContextError(
          "REF_NOT_FOUND",
          `startRef '${startRef}' does not resolve to a visible message in session '${sessionId}'.`,
        );
      }
      const resolvedEnd = endRef ? this.resolveRefIndex(endRef, timeline) : resolvedStart;
      if (resolvedEnd < 0) {
        throw new SegmentedContextError(
          "REF_NOT_FOUND",
          `endRef '${endRef}' does not resolve to a visible message in session '${sessionId}'.`,
        );
      }
      if (resolvedStart > resolvedEnd) {
        throw new SegmentedContextError(
          "INVALID_RANGE",
          `startRef '${startRef}' must be <= endRef '${endRef ?? startRef}'.`,
        );
      }
      rangeLabel = `${formatMessageRef(resolvedStart + 1)}..${formatMessageRef(resolvedEnd + 1)}`;
      matched = [];
      for (let i = resolvedStart; i <= resolvedEnd; i += 1) {
        const msg = timeline.messages[i]!;
        if (this.isMessageRevoked?.(msg.id)) continue;
        if (!allowRestricted && (sessionRestricted || isMessageRestricted(msg))) continue;
        matched.push({ ref: formatMessageRef(i + 1), message: msg });
      }
    }

    const items: ContextReadRangeItem[] = [];
    let remainingChars = maxChars;
    let truncated = false;

    for (const entry of matched) {
      const redactedContent = redactForDisplay(entry.message.content);
      const effectiveItemClass = toStoredDataClass(
        resolveEffectiveDataClass([session.dataClass, ...collectMessageDataClasses(entry.message)]),
      );
      if (remainingChars <= 0) {
        truncated = true;
        break;
      }
      if (redactedContent.length <= remainingChars) {
        items.push({
          ref: entry.ref,
          messageId: entry.message.id,
          role: entry.message.role,
          createdAt: entry.message.createdAt,
          dataClass: effectiveItemClass,
          content: redactedContent,
        });
        remainingChars -= redactedContent.length;
      } else {
        const clipped = remainingChars >= 2
          ? `${redactedContent.slice(0, remainingChars - 1)}…`
          : redactedContent.slice(0, remainingChars);
        items.push({
          ref: entry.ref,
          messageId: entry.message.id,
          role: entry.message.role,
          createdAt: entry.message.createdAt,
          dataClass: effectiveItemClass,
          content: clipped,
        });
        remainingChars = 0;
        truncated = true;
        break;
      }
    }

    return {
      sessionId,
      rangeLabel,
      totalMatched: matched.length,
      truncated,
      items,
    };
  }

  public getWorkingState(sessionId: string): ContextWorkingState {
    const raw = this.db.getState(workingStateKey(sessionId));
    if (!raw) {
      return { sessionId, goal: "", notes: [], todos: [], updatedAt: "" };
    }
    const parsed = this.parsePersistedWorkingState(sessionId, raw);
    if (!parsed) {
      // Corrupt working state falls back cleanly to empty state.
      return { sessionId, goal: "", notes: [], todos: [], updatedAt: "" };
    }
    // Defense-in-depth: never expose a working state linked to a revoked message.
    if (parsed.sourceMessageIds?.some((id) => this.isMessageRevoked?.(id))) {
      return { sessionId, goal: "", notes: [], todos: [], updatedAt: "" };
    }
    const session = this.db.getSession(sessionId);
    const hasContent = Boolean(parsed.goal || parsed.notes.length > 0 || parsed.todos.length > 0);
    const effectiveDataClass: StoredDataClass | undefined = session?.dataClass === "restricted" && (hasContent || parsed.dataClass)
      ? "restricted"
      : parsed.dataClass;
    return {
      sessionId,
      goal: parsed.goal,
      notes: parsed.notes,
      todos: parsed.todos,
      ...(effectiveDataClass ? { dataClass: effectiveDataClass } : {}),
      ...(parsed.sourceMessageIds && parsed.sourceMessageIds.length > 0
        ? { sourceMessageIds: parsed.sourceMessageIds }
        : {}),
      updatedAt: parsed.updatedAt,
    };
  }

  public updateWorkingState(
    sessionId: string,
    patch: ContextWorkingStatePatch,
    options?: { allowRestricted?: boolean; dataClass?: StoredDataClass; sourceMessageIds?: readonly string[] },
  ): ContextWorkingState {
    const session = this.db.getSession(sessionId);
    if (!session) {
      throw new SegmentedContextError("SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    }
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new SegmentedContextError("INVALID_INPUT", "Working state patch must be an object.");
    }

    const existing = this.getWorkingState(sessionId);
    const allowRestricted = options?.allowRestricted === true;
    const requestedDataClass = options?.dataClass;
    if ((session.dataClass === "restricted" || existing.dataClass === "restricted" || requestedDataClass === "restricted") && !allowRestricted) {
      throw new SegmentedContextError(
        "RESTRICTED_DENIED",
        "Updating working state for a restricted session or restricted state requires explicit allowRestricted authorization.",
      );
    }

    const base: ContextWorkingState = patch.clear === true
      ? { sessionId, goal: "", notes: [], todos: [], updatedAt: "" }
      : existing;

    let nextGoal = base.goal;
    if (patch.goal !== undefined) {
      if (typeof patch.goal !== "string") {
        throw new SegmentedContextError("INVALID_INPUT", "'goal' must be a string.");
      }
      const trimmed = patch.goal.replace(/[\r\n]+/g, " ").trim();
      if (trimmed.length > MAX_WORKING_GOAL_CHARS) {
        throw new SegmentedContextError(
          "INVALID_INPUT",
          `'goal' exceeds maximum length of ${MAX_WORKING_GOAL_CHARS} characters.`,
        );
      }
      nextGoal = trimmed;
    }

    let nextNotes = base.notes;
    if (patch.notes !== undefined) {
      nextNotes = normalizeStringList(patch.notes, "notes", {
        requiredNonEmpty: false,
        maxItems: MAX_WORKING_NOTES,
        maxItemChars: MAX_WORKING_NOTE_CHARS,
      });
    }

    let nextTodos = base.todos;
    if (patch.todos !== undefined) {
      if (!Array.isArray(patch.todos)) {
        throw new SegmentedContextError("INVALID_INPUT", "'todos' must be an array.");
      }
      if (patch.todos.length > MAX_WORKING_TODOS) {
        throw new SegmentedContextError(
          "INVALID_INPUT",
          `'todos' exceeds maximum count of ${MAX_WORKING_TODOS} items.`,
        );
      }
      const usedIds = new Set<string>();
      for (const item of patch.todos) {
        if (item && typeof item === "object" && typeof item.id === "string" && item.id.trim()) {
          const id = item.id.trim();
          if (id.length > MAX_WORKING_TODO_ID_CHARS) {
            throw new SegmentedContextError(
              "INVALID_INPUT",
              `Todo id exceeds maximum length of ${MAX_WORKING_TODO_ID_CHARS} characters.`,
            );
          }
          if (usedIds.has(id)) {
            throw new SegmentedContextError("INVALID_INPUT", `Duplicate todo id '${id}'.`);
          }
          usedIds.add(id);
        }
      }
      let autoIdSeq = 1;
      const allocateTodoId = (): string => {
        while (usedIds.has(`t${autoIdSeq}`)) autoIdSeq += 1;
        const allocated = `t${autoIdSeq}`;
        usedIds.add(allocated);
        autoIdSeq += 1;
        return allocated;
      };

      const built: ContextWorkingTodo[] = [];
      for (let i = 0; i < patch.todos.length; i += 1) {
        const entry = patch.todos[i];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw new SegmentedContextError("INVALID_INPUT", `todos[${i}] must be an object.`);
        }
        if (typeof entry.text !== "string") {
          throw new SegmentedContextError("INVALID_INPUT", `todos[${i}].text must be a string.`);
        }
        const text = entry.text.replace(/[\r\n]+/g, " ").trim();
        if (!text || text.length > MAX_WORKING_TODO_TEXT_CHARS) {
          throw new SegmentedContextError(
            "INVALID_INPUT",
            `todos[${i}].text must be non-empty and at most ${MAX_WORKING_TODO_TEXT_CHARS} characters.`,
          );
        }
        const status = entry.status ?? "pending";
        if (!VALID_TODO_STATUSES.has(status)) {
          throw new SegmentedContextError(
            "INVALID_INPUT",
            `todos[${i}].status must be one of pending, in_progress, done, blocked.`,
          );
        }
        const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : allocateTodoId();
        built.push({ id, text, status });
      }
      nextTodos = built;
    }

    const secretTexts = [nextGoal, ...nextNotes, ...nextTodos.flatMap((t) => [t.id, t.text])];
    if (containsInlineSecret(secretTexts)) {
      throw new SegmentedContextError(
        "SECRET_DETECTED",
        "Working state contains inline secret/credential patterns and was rejected before storage.",
      );
    }

    const nextDataClass: StoredDataClass = patch.clear === true
      ? (session.dataClass === "restricted" ? "restricted" : (requestedDataClass ?? "personal"))
      : toStoredDataClass(
          resolveEffectiveDataClass([
            session.dataClass,
            ...(existing.dataClass ? [existing.dataClass] : []),
            requestedDataClass ?? "personal",
          ]),
        );

    const updatedAt = this.now().toISOString();
    const isEmpty = !nextGoal && nextNotes.length === 0 && nextTodos.length === 0;
    if (isEmpty) {
      this.db.deleteState(workingStateKey(sessionId));
      return cloneWorkingState({
        sessionId,
        goal: nextGoal,
        notes: nextNotes,
        todos: nextTodos,
        dataClass: nextDataClass,
        updatedAt,
      });
    }

    const explicitSourceIds = options?.sourceMessageIds;
    const inferredLatestUserId = explicitSourceIds === undefined ? this.getLatestUserMessageId(sessionId) : null;
    const mergedSourceIds = normalizeSourceMessageIds(
      patch.clear === true
        ? (explicitSourceIds !== undefined
            ? explicitSourceIds
            : (inferredLatestUserId ? [inferredLatestUserId] : []))
        : [
            ...(existing.sourceMessageIds ?? []),
            ...(explicitSourceIds !== undefined
              ? explicitSourceIds
              : (inferredLatestUserId ? [inferredLatestUserId] : [])),
          ],
    );

    const nextState: ContextWorkingState = {
      sessionId,
      goal: nextGoal,
      notes: nextNotes,
      todos: nextTodos,
      dataClass: nextDataClass,
      ...(mergedSourceIds.length > 0 ? { sourceMessageIds: mergedSourceIds } : {}),
      updatedAt,
    };

    const serialized = JSON.stringify(nextState);
    const sizeBytes = Buffer.byteLength(serialized, "utf8");
    const tokenCount = estimateTokens(nextState);
    const renderedTokens = estimateTokens(formatWorkingStateBlock(nextState) ?? "");
    if (sizeBytes > MAX_WORKING_STATE_BYTES || tokenCount > MAX_WORKING_STATE_TOKENS || renderedTokens > MAX_WORKING_STATE_TOKENS) {
      throw new SegmentedContextError(
        "BUDGET_EXCEEDED",
        `Working state exceeds size/token budget (${sizeBytes} bytes, ${Math.max(tokenCount, renderedTokens)} tokens; max ${MAX_WORKING_STATE_BYTES} bytes and ${MAX_WORKING_STATE_TOKENS} tokens).`,
      );
    }

    this.touchedSessionIds.add(sessionId);
    this.db.setState(workingStateKey(sessionId), serialized);
    return cloneWorkingState(nextState);
  }

  // --- Internal Helpers ---

  private normalizeBoundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(value)));
  }

  private resolveRefIndex(ref: string, timeline: IndexedSessionTimeline): number {
    const trimmed = ref.trim();
    if (!trimmed) return -1;
    const direct = timeline.indexByMessageId.get(trimmed);
    if (direct !== undefined) return direct;
    const shortMatch = SHORT_REF_RE.exec(trimmed);
    if (shortMatch) {
      const oneBased = Number(shortMatch[1]);
      if (Number.isInteger(oneBased) && oneBased >= 1 && oneBased <= timeline.messages.length) {
        return oneBased - 1;
      }
    }
    return -1;
  }

  private findLatestCommittedUserIndex(messages: readonly MessageRecord[]): number {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (m.role === "user" && m.status === "committed") return i;
    }
    return -1;
  }

  private computeProtectedTailStartIndex(
    messages: readonly MessageRecord[],
    protectedTailMessageIds?: readonly string[],
  ): number {
    const protectedSet = new Set((protectedTailMessageIds ?? []).filter(Boolean));
    let startIdx = this.findLatestCommittedUserIndex(messages);

    const includeProtectedAt = (idx: number) => {
      let anchor = idx;
      if (messages[anchor]?.role === "assistant") {
        let cursor = anchor - 1;
        while (cursor >= 0 && messages[cursor]!.role === "assistant") {
          cursor -= 1;
        }
        if (cursor >= 0 && messages[cursor]!.role === "user") {
          anchor = cursor;
        }
      }
      if (startIdx < 0 || anchor < startIdx) {
        startIdx = anchor;
      }
    };

    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      if (msg.status === "streaming" || protectedSet.has(msg.id)) {
        includeProtectedAt(i);
      }
    }

    return startIdx;
  }

  private isBlockCurrentlyValid(block: ContextCompressionBlock, timeline: IndexedSessionTimeline): boolean {
    if (block.coveredMessageIds.length === 0) return false;
    for (const id of block.coveredMessageIds) {
      if (!timeline.indexByMessageId.has(id)) return false;
      if (this.isMessageRevoked?.(id)) return false;
    }
    return true;
  }

  private computeValidActiveBlockSpans(
    blocks: readonly ContextCompressionBlock[],
    timeline: IndexedSessionTimeline,
  ): ActiveBlockSpan[] {
    const spans: ActiveBlockSpan[] = [];
    for (const block of blocks) {
      if (!block.active) continue;
      if (!this.isBlockCurrentlyValid(block, timeline)) continue;
      let minIdx = Number.POSITIVE_INFINITY;
      let maxIdx = -1;
      for (const id of block.coveredMessageIds) {
        const idx = timeline.indexByMessageId.get(id);
        if (idx === undefined) continue;
        if (idx < minIdx) minIdx = idx;
        if (idx > maxIdx) maxIdx = idx;
      }
      if (minIdx <= maxIdx && Number.isFinite(minIdx)) {
        spans.push({ startIdx: minIdx, endIdx: maxIdx, block });
      }
    }
    spans.sort((a, b) => a.startIdx - b.startIdx || a.endIdx - b.endIdx);
    return spans;
  }

  private blockReferencesAnyTarget(
    block: ContextCompressionBlock,
    targetIds: ReadonlySet<string>,
    targetIdPatterns: readonly RegExp[],
    localShortRefPatterns: readonly RegExp[],
  ): boolean {
    if (targetIds.has(block.startMessageId) || targetIds.has(block.endMessageId)) return true;
    for (const id of block.coveredMessageIds) {
      if (targetIds.has(id)) return true;
    }
    const searchableTexts = [
      block.renderedSummary,
      block.topic,
      ...block.state,
      ...block.decisions,
      ...block.constraints,
      ...block.refs,
    ];
    for (const text of searchableTexts) {
      if (!text) continue;
      for (const re of targetIdPatterns) {
        if (re.test(text)) return true;
      }
      for (const re of localShortRefPatterns) {
        if (re.test(text)) return true;
      }
    }
    return false;
  }

  private parsePersistedWorkingState(sessionId: string, raw: string): ContextWorkingState | null {
    try {
      const parsed = JSON.parse(raw) as Partial<ContextWorkingState>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const goal = typeof parsed.goal === "string" ? parsed.goal : "";
      const notes = Array.isArray(parsed.notes)
        ? parsed.notes.filter((n): n is string => typeof n === "string")
        : [];
      const todos: ContextWorkingTodo[] = Array.isArray(parsed.todos)
        ? parsed.todos
            .filter((t): t is ContextWorkingTodo =>
              Boolean(t)
              && typeof t === "object"
              && typeof t.id === "string"
              && typeof t.text === "string"
              && VALID_TODO_STATUSES.has(t.status as ContextWorkingTodo["status"]),
            )
            .map((t) => ({ id: t.id, text: t.text, status: t.status }))
        : [];
      const storedDataClass: StoredDataClass | undefined =
        parsed.dataClass === "public" || parsed.dataClass === "personal" || parsed.dataClass === "restricted"
          ? parsed.dataClass
          : undefined;
      const sourceMessageIds = Array.isArray(parsed.sourceMessageIds)
        ? normalizeSourceMessageIds(
            parsed.sourceMessageIds.filter((id): id is string => typeof id === "string"),
          )
        : [];
      const updatedAt = typeof parsed.updatedAt === "string" ? parsed.updatedAt : "";
      return {
        sessionId,
        goal,
        notes,
        todos,
        ...(storedDataClass ? { dataClass: storedDataClass } : {}),
        ...(sourceMessageIds.length > 0 ? { sourceMessageIds } : {}),
        updatedAt,
      };
    } catch {
      // Corrupt persisted JSON falls back cleanly to null.
      return null;
    }
  }

  private collectSessionIdsWithPrefix(prefix: string): string[] {
    const sessionIds = new Set<string>(this.touchedSessionIds);
    for (const s of this.db.listSessions(undefined, { includeSideChats: true })) {
      sessionIds.add(s.id);
    }
    try {
      if (fs.existsSync(this.db.statePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.db.statePath, "utf8")) as { kv?: Record<string, unknown> };
        if (parsed.kv && typeof parsed.kv === "object") {
          for (const key of Object.keys(parsed.kv)) {
            if (key.startsWith(prefix)) {
              const sid = key.slice(prefix.length);
              if (sid) sessionIds.add(sid);
            }
          }
        }
      }
    } catch {
      // Fall back to known sessions + DB session list if state.json cannot be inspected directly.
    }
    return Array.from(sessionIds);
  }

  private collectAllSegmentSessionIds(): string[] {
    return this.collectSessionIdsWithPrefix(CONTEXT_SEGMENTS_STATE_PREFIX);
  }

  private collectAllWorkingStateSessionIds(): string[] {
    return this.collectSessionIdsWithPrefix(CONTEXT_WORKING_STATE_PREFIX);
  }

  private loadSegmentsEnvelope(sessionId: string): PersistedSegmentsEnvelope {
    const raw = this.db.getState(segmentsStateKey(sessionId));
    if (!raw) return { schemaVersion: 1, nextBlockSeq: 1, blocks: [] };
    return this.parseSegmentsEnvelope(raw);
  }

  private parseSegmentsEnvelope(raw: string): PersistedSegmentsEnvelope {
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedSegmentsEnvelope>;
      const blocks = Array.isArray(parsed.blocks)
        ? parsed.blocks.filter((b): b is ContextCompressionBlock =>
            Boolean(b) && typeof b === "object" && typeof b.blockId === "string" && Array.isArray(b.coveredMessageIds),
          )
        : [];
      const maxSeq = blocks.reduce((max, b) => Math.max(max, parseBlockNumber(b.blockId)), 0);
      const nextBlockSeq = typeof parsed.nextBlockSeq === "number" && Number.isFinite(parsed.nextBlockSeq)
        ? Math.max(Math.trunc(parsed.nextBlockSeq), maxSeq + 1, 1)
        : maxSeq + 1;
      return { schemaVersion: 1, nextBlockSeq, blocks };
    } catch {
      // Corrupt state entry falls back cleanly to empty block set.
      return { schemaVersion: 1, nextBlockSeq: 1, blocks: [] };
    }
  }

  private saveSegmentsEnvelope(sessionId: string, envelope: PersistedSegmentsEnvelope): void {
    this.touchedSessionIds.add(sessionId);
    this.db.setState(segmentsStateKey(sessionId), JSON.stringify(envelope));
  }
}
