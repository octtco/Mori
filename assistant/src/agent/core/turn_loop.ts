import type { MemoryReference, MemoryUpdate } from "../../types.ts";
import type { EventVisibility, GroupRelayMetadata, SideChatSpec } from "../../types.ts";
import {
  buildBatonRequest, GroupChatOrchestrator, hasExplicitDrawIntent, illustrationBudget,
  type BatonContext, type BatonResult, type Scene,
} from "../execution/group_chat_orchestrator.ts";
import { createInlineImageTagFilter } from "../execution/inline_image_tag.ts";
import type { LocalImageService } from "../execution/local_image_service.ts";
import { LiveSlotDescriptorRegistry } from "../providers/slot_registry.ts";
import { checkBinding, referencedPersonas, streamBoundModel } from "../execution/side_chat_model.ts";
import { resolveSideChatCapabilities, validateSideChatSpec } from "../cognition/side_chat_policy.ts";
import { chatOptions, ModelBindingConflictError, type ChatOptions } from "./chat_controls.ts";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { SESSION_COMPACTION_SECURITY_VERSION, type KernelDatabase } from "../../kernel/db.ts";
import { BudgetExceededError, detectInlineSecretPattern, EgressBlockedError, resolveEffectiveDataClass, type KernelGateway } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity, type KernelToolGateway } from "../../kernel/tool_gateway.ts";
import type {
  ActiveTurnSnapshot, ApprovalRequestRecord, BudgetSummary, ChannelDataScope, DeviceContext, MessageImageAttachment,
  MessageRecord, ModelConversationItem, ModelRoleSlot, ModelStreamRequest, ModelToolCall, ModelUsage, PersistedToolTraceEntry,
  ReasoningEffort, RuntimeEvent, SessionRecord, StoredDataClass, StructuredFactCard, TelemetryTaskKind,
  ToolExecutionRecord, TraceLinkRelation,
} from "../../types.ts";
import {
  buildTraceCarrier, getCurrentTraceContext, isValidTraceId, newSpanId, newTraceId, runWithTraceContext,
} from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import type { ContextContributor, LifecycleHooks } from "../extensions/types.ts";
import { freezeOpenCardsInSession, initInlineCardRecords } from "../cards/inline_cards_service.ts";
import { COMPANION_GROUNDING_PROTOCOL, type IdentityStore } from "../identity/identity_store.ts";
import { stepDownReasoningEffort } from "../providers/reasoning_capability.ts";
import {
  buildContextManifest, buildConversationItems, sameProjection, buildStaticInstructions, collectDynamicTurnContext, deriveSafeTitle,
  formatContextBudgetHint, getCachedToolSchemaMeta, isImageInputRejectionError, prepareWireItems, PRIVATE_SCOPE_TOOLS,
  readWorkspaceImage, selectContextHistoryWithDiagnostics, toolAllowedInSession,
  TURN_CONTEXT_SNAPSHOT_SECURITY_VERSION,
  type ContextMessage, type PersistedTurnContextSnapshot,
} from "./context_builder.ts";
import { checkpointItem, isTruncatedFinishReason, modelMessagesFromItems, repairConversationItemEdges } from "../model_wire/conversation.ts";
import { compactConversation, type CompactionEvent } from "./rolling_context.ts";
import { estimateTokens, resolveContextWindow } from "../model_wire/token_estimation.ts";
import { extractTurnContextEnvelope, formatUserMessageEnvelope, withTurnContext } from "../model_wire/turn_envelope.ts";
import { isContextOverflowError } from "../providers/http_retry.ts";
import type { SegmentedContextStore } from "./segmented_context.ts";
import { removeToolReplay } from "../replay/tool_replay_store.ts";
import { buildToolFactCard, executeToolBatch, formatBrowserHandOffNotice, formatHonestError, ToolRwLock, type ToolRepeatTrackerEntry } from "./tool_executor.ts";

export { buildToolFactCard } from "./tool_executor.ts";
export const COMPANION_PROTOCOL_PREFIX = COMPANION_GROUNDING_PROTOCOL;
export const DEFAULT_MAX_TOOL_STEPS = 48;
export const DEFAULT_MAX_WORKER_TOOL_STEPS = 80;

// --- Per-Session Serialization + Foreground-Reserved Concurrency Controller ---

export type ConcurrencyPriority = "foreground" | "background";
export interface ConcurrencyStats {
  maxConcurrent: number; maxBackground: number; activeForeground: number; activeBackground: number;
  activeTotal: number; queuedForeground: number; queuedBackground: number;
}

/** Strict per-session FIFO + bounded cross-session concurrency reserving >=1 dedicated foreground slot. */
export class SessionConcurrencyController {
  private readonly maxConcurrent: number;
  private readonly maxBackground: number;
  private activeForeground = 0;
  private activeBackground = 0;
  private readonly sessionQueues = new Map<string, Promise<unknown>>();
  private readonly fgWaiters: Array<() => void> = [];
  private readonly bgWaiters: Array<() => void> = [];

  constructor(maxConcurrent = 3) {
    this.maxConcurrent = Math.max(2, Math.floor(maxConcurrent));
    this.maxBackground = Math.max(1, this.maxConcurrent - 1);
  }

  public getStats(): ConcurrencyStats {
    return {
      maxConcurrent: this.maxConcurrent, maxBackground: this.maxBackground,
      activeForeground: this.activeForeground, activeBackground: this.activeBackground,
      activeTotal: this.activeForeground + this.activeBackground,
      queuedForeground: this.fgWaiters.length, queuedBackground: this.bgWaiters.length,
    };
  }

  public hasPending(id: string) { return this.sessionQueues.has(id); }

  public async waitForSessionIdle(sessionId: string): Promise<void> {
    let tail: Promise<unknown> | undefined;
    while ((tail = this.sessionQueues.get(sessionId))) await tail.catch(() => undefined);
  }

  public async waitForAllIdle(timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + Math.max(100, timeoutMs);
    while (this.sessionQueues.size > 0) {
      const rem = deadline - Date.now();
      if (rem <= 0) return false;
      const done = await Promise.race([
        Promise.allSettled(Array.from(this.sessionQueues.values())).then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), rem)),
      ]);
      if (!done) return false;
    }
    return true;
  }

  public runInSession<T>(sessionId: string, priority: ConcurrencyPriority, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    const task = prev.catch(() => undefined).then(async () => {
      await this.acquire(priority);
      try { return await fn(); } finally { this.release(priority); }
    });
    const tail = task.then(() => undefined, () => undefined).finally(() => { if (this.sessionQueues.get(sessionId) === tail) this.sessionQueues.delete(sessionId); });
    this.sessionQueues.set(sessionId, tail);
    return task;
  }

  private canAcquire(p: ConcurrencyPriority): boolean {
    return this.activeForeground + this.activeBackground < this.maxConcurrent && (p === "foreground" || this.activeBackground < this.maxBackground);
  }

  private acquire(p: ConcurrencyPriority): Promise<void> {
    if (this.canAcquire(p)) { if (p === "foreground") this.activeForeground += 1; else this.activeBackground += 1; return Promise.resolve(); }
    return new Promise<void>((resolve) => (p === "foreground" ? this.fgWaiters : this.bgWaiters).push(resolve));
  }

  private release(p: ConcurrencyPriority): void {
    if (p === "foreground") this.activeForeground = Math.max(0, this.activeForeground - 1);
    else this.activeBackground = Math.max(0, this.activeBackground - 1);
    if (this.fgWaiters.length && this.canAcquire("foreground")) { this.activeForeground += 1; this.fgWaiters.shift()!(); }
    else if (this.bgWaiters.length && this.canAcquire("background")) { this.activeBackground += 1; this.bgWaiters.shift()!(); }
  }
}

// --- Core Assistant Runtime Turn Loop ---

export interface PersonaMemoryRuntimeHooks {
  readSideChatState?: PersonaMemoryRuntimeHooks["readPersonaMemory"];
  readPersonaMemory?: (params: {
    personaId: string;
    session: SessionRecord;
    spec: SideChatSpec;
    windowTokens: number;
    baseInstructionTokens: number;
    maxOutputTokens: number;
    reservedHistoryTokens: number;
  }) => string;
  onMessagesSupersededSync?: (sessionId: string, supersededIds: readonly string[]) => void;
}

function projectionOf({ endpointFingerprint, model, protocol, trustRevision }: import("../../types.ts").ModelProjection) {
  return { endpointFingerprint, model, protocol, trustRevision };
}

export interface RuntimeOptions {
  resolveMemoryReference?: (id: string) => (MemoryReference & { sourceRefs: string[] }) | null;
  localImageService?: LocalImageService;
  readGlobalMemory?: (session: SessionRecord, query: string, allowRestricted: boolean) => string;
  readPersonaMemory?: PersonaMemoryRuntimeHooks["readPersonaMemory"];
  readSideChatState?: PersonaMemoryRuntimeHooks["readSideChatState"];
  onMessagesSupersededSync?: PersonaMemoryRuntimeHooks["onMessagesSupersededSync"];
  db: KernelDatabase; gateway: KernelGateway; identityStore?: IdentityStore; toolGateway?: KernelToolGateway;
  traceStore?: TraceStore;
  segmentedContext?: SegmentedContextStore;
  buildLiveWorkMap?: (session: SessionRecord, scope: ChannelDataScope, allowRestricted?: boolean) => string | { text: string; dataClass: StoredDataClass } | null;
  onBeforeBotTurn?: (session: SessionRecord, userContent: string) => string | null;
  workspaceDir?: string; getBudgetSummary?: () => BudgetSummary; browserResume?: (id: string, message: string) => Record<string, unknown> | undefined;
  maxConcurrentSessions?: number; maxOutputTokens?: number; maxContextMessages?: number;
  hysteresisWindow?: { minMessages?: number; maxMessages?: number };
  maxToolSteps?: number; maxWorkerToolSteps?: number; contextWindowTokens?: number;
  compactionReserveTokens?: number; compactionKeepRecentTokens?: number; trustedConversationEgress?: boolean;
  contextContributors?: ContextContributor[]; lifecycleHooks?: LifecycleHooks;
  contextAugmenter?: (p: { session: SessionRecord; userQuery: string; scope: ChannelDataScope; allowRestricted?: boolean }) => { text: string; recalledMemoryIds: string[]; dataClass: StoredDataClass } | null;
  onTurnCompleted?: (p: { session: SessionRecord; userMessage: MessageRecord; assistantMessage: MessageRecord; toolExecutions: ToolExecutionRecord[] }) => void;
}
export type AssistantRuntimeOptions = RuntimeOptions;

export interface SendMessageInput {
  transientWorkContext?: () => string;
  chat?: ChatOptions;
  sessionId: string; content: string; images?: MessageImageAttachment[]; revisedFromMessageId?: string; untrustedToolResult?: boolean;
  systemContinuation?: boolean; userAuthored?: boolean; systemDiagnostic?: boolean;
  dataClass?: StoredDataClass; allowRestrictedModelEgress?: boolean;
  originDevice?: DeviceContext; clientMutationId?: string; clientPayloadDigest?: string;
  traceId?: string; clientRequestId?: string;
  linkFrom?: { traceId: string; spanId?: string | null; relation: TraceLinkRelation };
  skipFreezeOpenCards?: boolean;
  cardSubmission?: { sourceMessageId: string; digest: string; actionId?: string | null; buttonText?: string | null };
}
export interface TurnHandle { session: SessionRecord; userMessage: MessageRecord; traceId: string; completion: Promise<TurnResult>; }
export interface TurnResult {
  assistantMessage: MessageRecord; toolExecutions: ToolExecutionRecord[]; factCard?: StructuredFactCard;
  usage?: ModelUsage; aborted: boolean; exhaustedSteps?: boolean; truncated?: boolean; finishReason?: string; error?: string;
  traceId?: string;
}
type SteerHandle = ({ mode: "started" } & TurnHandle) | { mode: "steered"; session: SessionRecord; userMessage: MessageRecord; traceId: string; completion?: never };
interface TurnInit {
  traceId: string;
  turnSpanId: string;
  clientRequestId?: string;
  transientWorkContext?: () => string;
  persistUserContext?: boolean;
}
interface PendingSteer { message: MessageRecord; images: MessageImageAttachment[]; allowRestrictedModelEgress?: boolean; }
type EventListener = (event: RuntimeEvent) => void;
type TransportListener = (event: RuntimeEvent, visibility: EventVisibility) => void;

function speakerTextFilter(name: string) {
  const escaped = name.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&");
  const prefix = new RegExp("^\\[?" + escaped + "\\]?[:：]\\s*");
  const labels = [name, "[" + name, name + "]", "[" + name + "]"];
  return (text: string, final: boolean) => {
    // Hold only the ambiguous first deltas until a label can be ruled out or stripped.
    if (!final && labels.some(label => label.startsWith(text))) return "";
    const stripped = text.replace(prefix, "");
    return final && !stripped.trim() ? text : stripped;
  };
}

const STREAM_FLUSH_INTERVAL_MS = 1_500;
const REASONING_SCAN_OVERLAP_CHARS = 256;
const PROMPT_CACHE_WARM_WINDOW_MS = 5 * 60_000;
const MAX_PERSISTED_TURN_CONTEXT_CHARS = 24_000;
const MAX_EVENT_BUFFER = 512;

export type PrefixCacheDriftReason =
  | "none"
  | "model_changed"
  | "instructions_changed"
  | "tools_changed"
  | "anchor_moved"
  | "compaction"
  | "item_mutated"
  | "prefix_shrunk";

export interface PrefixCacheCheckResult {
  provider: string;
  model: string;
  instructionsHash: string;
  toolsHash: string;
  itemsPrefixHash: string;
  previousItemCount: number;
  currentItemCount: number;
  longestCommonPrefixItems: number;
  firstDivergentItemIndex: number | null;
  commonPrefixRatio: number;
  driftReason: PrefixCacheDriftReason;
  cachePrefixDrift: Record<string, unknown> | null;
}

interface PrefixCacheSnapshot {
  provider: string;
  model: string;
  instructionsHash: string;
  toolsHash: string;
  windowAnchorMessageId: string | null;
  compactionCutoffMessageId: string | null;
  itemHashes: string[];
  itemsPrefixHash: string;
}

function hashWireItem(item: ModelConversationItem): string {
  const sig = item.type === "message"
    ? `m:${item.role}:${item.content}:${item.images?.map((im) => `${im.mimeType}:${im.dataBase64.length}:${im.basename ?? ""}`).join(",") ?? ""}`
    : item.type === "function_call"
      ? `fc:${item.callId}:${item.name}:${item.argumentsJson}`
      : `fco:${item.callId}:${item.output}`;
  return createHash("sha256").update(sig, "utf8").digest("hex").slice(0, 16);
}

/**
 * Agent-layer KV prefix cache monitor (zero kernel edits): compares instructionsHash, toolsHash,
 * and per-item wire hashes against the previous step/turn to detect real prefix divergence.
 */
export class PrefixCacheTracker {
  private readonly snapshots = new Map<string, PrefixCacheSnapshot>();
  private readonly lastResults = new Map<string, PrefixCacheCheckResult>();

  public checkAndRecord(params: {
    sessionId: string;
    roleSlot: ModelRoleSlot;
    provider: string;
    model: string;
    instructionsHash: string;
    toolsHash: string;
    windowAnchorMessageId: string | null;
    compactionCutoffMessageId: string | null;
    items: readonly ModelConversationItem[];
  }): PrefixCacheCheckResult {
    const key = `${params.sessionId}:${params.roleSlot}`;
    const itemHashes = params.items.map(hashWireItem);
    const itemsPrefixHash = createHash("sha256").update(itemHashes.join("|"), "utf8").digest("hex").slice(0, 16);
    const prev = this.snapshots.get(key);

    let result: PrefixCacheCheckResult;
    if (!prev) {
      result = {
        provider: params.provider,
        model: params.model,
        instructionsHash: params.instructionsHash,
        toolsHash: params.toolsHash,
        itemsPrefixHash,
        previousItemCount: 0,
        currentItemCount: itemHashes.length,
        longestCommonPrefixItems: 0,
        firstDivergentItemIndex: null,
        commonPrefixRatio: 1,
        driftReason: "none",
        cachePrefixDrift: null,
      };
    } else {
      const minLen = Math.min(prev.itemHashes.length, itemHashes.length);
      let lcp = 0;
      while (lcp < minLen && prev.itemHashes[lcp] === itemHashes[lcp]) lcp += 1;
      const firstDivergentItemIndex = lcp < prev.itemHashes.length ? lcp : null;
      const commonPrefixRatio = prev.itemHashes.length > 0 ? Number((lcp / prev.itemHashes.length).toFixed(4)) : 1;

      let driftReason: PrefixCacheDriftReason = "none";
      if (prev.provider !== params.provider || prev.model !== params.model) driftReason = "model_changed";
      else if (prev.instructionsHash !== params.instructionsHash) driftReason = "instructions_changed";
      else if (prev.toolsHash !== params.toolsHash) driftReason = "tools_changed";
      else if (prev.compactionCutoffMessageId !== params.compactionCutoffMessageId) driftReason = "compaction";
      else if (prev.windowAnchorMessageId !== params.windowAnchorMessageId) driftReason = "anchor_moved";
      else if (lcp < prev.itemHashes.length) {
        driftReason = itemHashes.length < prev.itemHashes.length && lcp === itemHashes.length
          ? "prefix_shrunk"
          : "item_mutated";
      }

      result = {
        provider: params.provider,
        model: params.model,
        instructionsHash: params.instructionsHash,
        toolsHash: params.toolsHash,
        itemsPrefixHash,
        previousItemCount: prev.itemHashes.length,
        currentItemCount: itemHashes.length,
        longestCommonPrefixItems: lcp,
        firstDivergentItemIndex,
        commonPrefixRatio,
        driftReason,
        cachePrefixDrift: driftReason === "none"
          ? null
          : {
              reason: driftReason,
              firstDivergentItemIndex,
              longestCommonPrefixItems: lcp,
              previousItemCount: prev.itemHashes.length,
              currentItemCount: itemHashes.length,
              commonPrefixRatio,
            },
      };
    }

    this.snapshots.delete(key);
    this.snapshots.set(key, {
      provider: params.provider,
      model: params.model,
      instructionsHash: params.instructionsHash,
      toolsHash: params.toolsHash,
      windowAnchorMessageId: params.windowAnchorMessageId,
      compactionCutoffMessageId: params.compactionCutoffMessageId,
      itemHashes,
      itemsPrefixHash,
    });
    this.lastResults.delete(key);
    this.lastResults.set(key, result);
    if (this.snapshots.size > 512) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest) {
        this.snapshots.delete(oldest);
        this.lastResults.delete(oldest);
      }
    }
    return result;
  }

  public getLastCheck(sessionId: string, roleSlot: ModelRoleSlot = "companion"): PrefixCacheCheckResult | null {
    return this.lastResults.get(`${sessionId}:${roleSlot}`) ?? null;
  }
}
function isReasoningRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { status, body, message } = err as { status?: number; body?: string; message?: string };
  if (status !== 400) return false;
  const text = [body, message].join("\n");
  return /reasoning|thinking|effort|output_config|budget_tokens|unknown parameter/i.test(text)
    || /\blevels?\b.{0,40}\b(?:not supported|unsupported|invalid)\b/i.test(text)
    || /\bvalid levels?\b/i.test(text)
    || /\b(?:none|minimal|low|medium|high|xhigh|max)\b.{0,24}\b(?:not supported|unsupported|invalid)\b/i.test(text);
}
function isSystemSyntheticMessage(msg: Pick<MessageRecord, "content" | "metadata">): boolean {
  if (msg.metadata.systemContinuation === true || msg.metadata.systemDiagnostic === true) return true;
  if (msg.metadata.userAuthored === false) return true;
  if (msg.metadata.userAuthored === true) return false;
  return msg.content.trim().startsWith("[系统通知：");
}
const LOW_SIGNAL_ACK_ZH_RE = /^(?:可以|好|好的|好呀|好哦|好哒|嗯|嗯嗯|哦|哦哦|行|行的|收到|谢谢|感谢|厉害|这么厉害|牛|赞|明白|了解)$/;
const LOW_SIGNAL_ACK_EN_RE = /^(?:ok|okay|yes|yep|yeah|yup|sure|thanks|thx|ty|cool|nice|great)$/;
const LOW_SIGNAL_CORRECTION_RE = /(?:不|别|错|改|换|停|算了|取消|忘|删|重来|不对|不是|\bno\b|\bnot\b|\bstop\b|\bwrong\b|\bcancel\b|\bnever\b)/i;

/**
 * Returns true for ultra-short pure acknowledgements / chitchat (e.g. `"可以"`, `"这么厉害"`, `"ok"`, `"thanks"`)
 * without correction keywords so background learning stops wasting 0%-cache calls on pure acks.
 */
export function isLowSignalAckForLearning(content: string): boolean {
  const stripped = content
    .trim()
    .replace(/^[\s.,!?。，！？~～…、]+|[\s.,!?。，！？~～…、]+$/g, "");
  if (!stripped) return true;
  if (LOW_SIGNAL_CORRECTION_RE.test(stripped)) return false;
  if (LOW_SIGNAL_ACK_EN_RE.test(stripped.toLowerCase())) return true;
  return Array.from(stripped).length <= 4 && LOW_SIGNAL_ACK_ZH_RE.test(stripped);
}

function isMessageStructurallyEligibleForLearning(msg: Pick<MessageRecord, "role" | "content" | "dataClass" | "metadata">): boolean {
  if (msg.role !== "user") return false;
  if (msg.dataClass === "restricted") return false;
  if (msg.metadata.superseded === true) return false;
  if (msg.metadata.controlFastPath === true) return false;
  if (msg.metadata.untrustedToolResult === true) return false;
  if (isSystemSyntheticMessage(msg)) return false;
  const trimmed = msg.content.trim();
  if (!trimmed || trimmed.startsWith("/tool")) return false;
  return true;
}

export class AssistantRuntime {
  private readonly db: KernelDatabase;
  private readonly gateway: KernelGateway;
  private readonly segmentedContext?: SegmentedContextStore;
  private readonly workspaceDir: string;
  private readonly concurrency: SessionConcurrencyController;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeTraceIds = new Map<string, string>();
  private readonly pendingSteers = new Map<string, PendingSteer[]>();
  private readonly activeSnapshots = new Map<string, ActiveTurnSnapshot>();
  private prefixCacheTracker = new PrefixCacheTracker();
  private readonly listeners = new Set<EventListener>();
  private readonly envelopedListeners = new Set<TransportListener>();
  private acceptingTurns = true;
  private eventSeq = 0;
  readonly groups: GroupChatOrchestrator;
  private readonly deletingSessions = new Set<string>();
  private eventEpoch = `ep_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  private readonly eventBuffer: Array<{ readonly event: RuntimeEvent; readonly visibility: EventVisibility }> = [];

  constructor(private readonly opts: RuntimeOptions) {
    this.db = opts.db;
    this.gateway = opts.gateway;
    this.segmentedContext = opts.segmentedContext;
    this.workspaceDir = opts.workspaceDir ?? path.join(opts.db.dataDir, "workspace");
    this.concurrency = new SessionConcurrencyController(opts.maxConcurrentSessions ?? 3);
    this.groups = new GroupChatOrchestrator(this.db, this.gateway, this, this.concurrency);
  }

  public subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Transport-level subscription receiving events stamped with monotonic `eventSeq`, `emittedAt`, and `originDeviceId`. */
  public subscribeEnveloped(listener: TransportListener): () => void {
    this.envelopedListeners.add(listener);
    return () => { this.envelopedListeners.delete(listener); };
  }

  public emit(event: RuntimeEvent, options?: { visibility?: EventVisibility }): void {
    const sessionId = event.type === "side_chat.updated" ? event.sideChat.sessionId : "sessionId" in event ? event.sessionId : null;
    const visibility = options?.visibility ?? (sessionId
      ? resolveSideChatCapabilities(this.db.getSession(sessionId)).eventVisibility
      : "normal");
    const stamped: RuntimeEvent = {
      ...event,
      eventSeq: ++this.eventSeq,
      emittedAt: event.emittedAt ?? new Date().toISOString(),
      originDeviceId: event.originDeviceId ?? this.db.getLocalDeviceIdentity().deviceId,
    };
    this.eventBuffer.push(Object.freeze({ event: Object.freeze(stamped), visibility }));
    if (this.eventBuffer.length > MAX_EVENT_BUFFER) {
      this.eventBuffer.splice(0, this.eventBuffer.length - MAX_EVENT_BUFFER);
    }
    if (event.type === "tool.started" || event.type === "tool.completed") {
      const snap = this.activeSnapshots.get(event.sessionId);
      if (snap?.messageId === event.messageId) {
        if (event.type === "tool.started") snap.tools.push({ callId: event.callId, toolName: event.toolName, summary: event.summary, status: "running" });
        else {
          const tool = snap.tools.findLast((e) => e.callId === event.callId && e.status === "running");
          if (tool) Object.assign(tool, { status: event.status, detail: event.detail, approval: event.approval });
          else snap.tools.push({ callId: event.callId, toolName: event.toolName, summary: event.toolName, status: event.status, detail: event.detail, approval: event.approval });
        }
      }
    }
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* Subscriber errors never crash runtime. */ }
    }
    for (const listener of this.envelopedListeners) {
      try { listener(stamped, visibility); } catch { /* Transport subscriber errors never crash runtime. */ }
    }
  }

  public getLatestEventSeq(): number { return this.eventSeq; }
  public getEventEpoch(): string { return this.eventEpoch; }

  public getEventsSince(
    afterEventSeq: number,
    afterEventEpoch?: string | null,
    filter?: { includeLocalOnly?: boolean; normalOnly?: boolean },
  ): {
    events: RuntimeEvent[];
    gapDetected: boolean;
    gapReason?: "cursor_evicted" | "cursor_ahead_of_server" | "process_restarted";
    oldestEventSeq: number;
    latestEventSeq: number;
    eventEpoch: string;
  } {
    const cursor = Number.isFinite(afterEventSeq) ? Math.max(0, Math.trunc(afterEventSeq)) : 0;
    const latestEventSeq = this.eventSeq;
    const oldestEventSeq = this.eventBuffer[0]?.event.eventSeq ?? latestEventSeq;
    const reqEpoch = typeof afterEventEpoch === "string" && afterEventEpoch.trim() ? afterEventEpoch.trim() : null;
    if (reqEpoch && reqEpoch !== this.eventEpoch) {
      return {
        events: [],
        gapDetected: true,
        gapReason: "process_restarted",
        oldestEventSeq,
        latestEventSeq,
        eventEpoch: this.eventEpoch,
      };
    }
    if (cursor > latestEventSeq) {
      return {
        events: [],
        gapDetected: true,
        gapReason: "cursor_ahead_of_server",
        oldestEventSeq,
        latestEventSeq,
        eventEpoch: this.eventEpoch,
      };
    }
    if (cursor === latestEventSeq) {
      return { events: [], gapDetected: false, oldestEventSeq, latestEventSeq, eventEpoch: this.eventEpoch };
    }
    const gapDetected = this.eventBuffer.length > 0 && cursor > 0 && cursor < oldestEventSeq - 1;
    const events: RuntimeEvent[] = [];
    if (!gapDetected) {
      for (const { event, visibility } of this.eventBuffer) {
        if ((event.eventSeq ?? 0) <= cursor) continue;
        if (filter?.normalOnly && visibility !== "normal") continue;
        if (filter?.includeLocalOnly === false && visibility === "local_only") continue;
        events.push(event);
      }
    }
    return {
      events,
      gapDetected,
      ...(gapDetected ? { gapReason: "cursor_evicted" as const } : {}),
      oldestEventSeq,
      latestEventSeq,
      eventEpoch: this.eventEpoch,
    };
  }

  public getConcurrencyStats(): ConcurrencyStats { return this.concurrency.getStats(); }
  public isSessionActive(sessionId: string): boolean { return this.activeControllers.has(sessionId) || !!this.groups.active(sessionId); }
  public getActiveTurnSnapshot(sessionId: string): ActiveTurnSnapshot | null {
    const s = this.activeSnapshots.get(sessionId);
    return s ? structuredClone(s) : null;
  }
  public getLastPrefixCacheCheck(sessionId: string, roleSlot: ModelRoleSlot = "companion"): PrefixCacheCheckResult | null {
    return this.prefixCacheTracker.getLastCheck(sessionId, roleSlot);
  }
  public waitForSessionIdle(sessionId: string): Promise<void> { return this.concurrency.waitForSessionIdle(sessionId); }

  public assertSessionAdmission(id: string) {
    this.assertAcceptingTurns();
    if (this.deletingSessions.has(id)) throw new Error("Session is being deleted.");
  }
  public closeSession(id: string) {
    this.assertSessionAdmission(id);
    this.deletingSessions.add(id);
    this.abortSession(id);
    return this.concurrency.hasPending(id) ? this.waitForSessionIdle(id) : undefined;
  }
  public forgetSession(id: string) {
    this.deletingSessions.delete(id);
    this.groups.forget(id);
    this.clearSessionEvents(id);
  }
  public clearSessionEvents(id: string) {
    for (let i = this.eventBuffer.length - 1; i >= 0; i--) {
      const e = this.eventBuffer[i]!.event;
      if (e.type === "side_chat.updated" ? e.sideChat.sessionId === id : "sessionId" in e && e.sessionId === id) this.eventBuffer.splice(i, 1);
    }
  }
  public resetAfterRestore() {
    this.abortAll();
    this.groups.reset();
    this.activeTraceIds.clear();
    this.deletingSessions.clear();
    this.prefixCacheTracker = new PrefixCacheTracker();
    this.eventBuffer.length = this.eventSeq = 0;
    this.eventEpoch = "ep_" + randomUUID().replace(/-/g, "").slice(0, 12);
  }

  public abortSession(sessionId: string, expectedRelayId?: string): boolean {
    if (expectedRelayId !== undefined || this.groups.active(sessionId)) return this.groups.abort(sessionId, expectedRelayId);
    const c = this.activeControllers.get(sessionId);
    if (!c) return false;
    c.abort();
    return true;
  }

  public abortAll(): void {
    this.opts.localImageService?.cancelAll();
    this.groups.abortAll();
    for (const c of this.activeControllers.values()) c.abort();
    this.activeControllers.clear(); this.activeSnapshots.clear(); this.pendingSteers.clear();
  }

  public async quiesce(timeoutMs = 5000): Promise<boolean> {
    this.acceptingTurns = false;
    this.opts.localImageService?.cancelAll();
    this.groups.abortAll();
    for (const c of this.activeControllers.values()) c.abort();
    this.pendingSteers.clear();
    return this.concurrency.waitForAllIdle(timeoutMs);
  }
  public resumeAccepting(): void { this.acceptingTurns = true; }

  public assertAcceptingTurns(): void {
    if (!this.acceptingTurns) throw new Error("Runtime is temporarily paused for maintenance/restore.");
  }

  onSideBindingChanged?: (sessionId: string) => void;
  private readonly activePresets = new Map<string, ReturnType<typeof LiveSlotDescriptorRegistry.resolve>>();

  public invalidateRevokedModels() {
    for (const [sessionId, { snapshot }] of this.activePresets) {
      try {
        const live = LiveSlotDescriptorRegistry.resolve(this.gateway, snapshot.presetId);
        if (sameProjection(snapshot, live.snapshot)) continue;
      } catch { /* Missing preset or credential invalidates the active turn. */ }
      this.activeControllers.get(sessionId)?.abort(new Error("Model authorization revoked."));
    }
  }

  private commitBinding(session: SessionRecord, chat: ChatOptions | undefined) {
    const { spec } = resolveSideChatCapabilities(session);
    const current = spec?.modelBinding;
    if (!spec || spec.mode !== "standard" || !current || (current.kind !== "cloud_slot" && current.kind !== "cloud_preset")) return session;
    const revision = current.bindingRevision ?? 0;
    if (chat?.expectedBindingRevision !== undefined && chat.expectedBindingRevision !== revision) throw new ModelBindingConflictError();
    let binding: typeof current;
    if (chat?.presetId && (current.kind !== "cloud_preset" || current.presetId !== chat.presetId)) {
      binding = LiveSlotDescriptorRegistry.resolve(this.gateway, chat.presetId, revision + 1).binding;
    } else if (chat?.slot && (current.kind !== "cloud_slot" || current.slot !== chat.slot)) {
      binding = { ...LiveSlotDescriptorRegistry.snapshot(this.gateway, session.id, chat.slot), bindingRevision: revision + 1 };
    } else return session;
    const next = validateSideChatSpec({ ...spec, modelBinding: binding });
    this.db.updateSessionTaskSpec(session.id, JSON.stringify({ sideChat: next }));
    return this.db.lockSessionModel(session.id, binding.kind === "cloud_slot" ? binding.slot : "companion",
      binding.provider, binding.model, { forceRebind: true });
  }

  public prepareMessage(input: SendMessageInput) {
    this.assertSessionAdmission(input.sessionId);
    let session = this.db.getSession(input.sessionId);
    if (!session) throw new Error("Session not found.");
    const policy = resolveSideChatCapabilities(session);
    if (policy.corrupt || (!policy.allowAttachments && input.images?.length)) throw new Error("Invalid side chat request.");
    const chat = chatOptions(input.chat, session, this.gateway);
    const images = (input.images ?? []).map(({ workspacePath }) => readWorkspaceImage(this.workspaceDir, workspacePath, false).attachment);
    const trimmed = input.content.trim() || (images.length ? "请查看我发送的图片。" : "");
    if (!trimmed) throw new Error("Message content cannot be empty.");
    if (session.kind === "work" && this.db.getState("restore_paused") === "true") {
      throw new Error("Background work sessions are paused after database restore; verify state and resume first.");
    }
    if (session.kind === "work" && this.db.getState("pause_all_background") === "true") {
      throw new Error("Global background pause switch is active; resume background execution in settings first.");
    }
    const scan = classifyLocalSensitivity([trimmed, ...images.map(({ basename }) => basename)].join("\n"));
    if (scan.level === "secret") throw new EgressBlockedError("Message contains sensitive secret patterns and was rejected before storage.", "secret");
    const dataClass = policy.forcedDataClass ?? (scan.level === "restricted" ? "restricted" : input.dataClass ?? session.dataClass);
    if (policy.spec) checkBinding(this.db, this.gateway, session.id, policy.spec);
    const projection = chat?.presetId && !policy.spec
      ? projectionOf(LiveSlotDescriptorRegistry.resolve(this.gateway, chat.presetId).snapshot) : undefined;
    const members = policy.spec ? referencedPersonas(this.db, policy.spec) : [];
    return { session, images, content: trimmed, dataClass, policy, members, chat, projection };
  }

  public steerSession(input: SendMessageInput): SteerHandle {
    if (!this.isSessionActive(input.sessionId) || resolveSideChatCapabilities(this.db.getSession(input.sessionId)).isIsolated) return { mode: "started", ...this.sendMessage(input) };
    const { session, images, content, dataClass } = this.prepareMessage(input);
    if (input.chat?.presetId || this.activePresets.has(session.id) || input.chat?.slot || input.chat?.expectedBindingRevision !== undefined) {
      return { mode: "started", ...this.sendMessage(input) };
    }
    const localNode = this.db.getLocalDeviceIdentity();
    const originDevice: DeviceContext = input.originDevice ?? { deviceId: localNode.deviceId, platform: localNode.platform, label: localNode.label };
    const activeTraceId = this.activeTraceIds.get(session.id)
      ?? (input.traceId && isValidTraceId(input.traceId) ? input.traceId : newTraceId());
    const steerSpanId = newSpanId();
    const steerCarrier = buildTraceCarrier({ traceId: activeTraceId, originSpanId: steerSpanId, rootKind: "user_turn" });
    const steerMeta: Record<string, unknown> = {
      steered: true,
      originDevice,
      syncClock: this.db.tickSyncClock(),
      traceId: activeTraceId,
      _trace: steerCarrier,
      ...(input.clientMutationId ? { clientMutationId: input.clientMutationId, clientPayloadDigest: input.clientPayloadDigest } : {}),
      allowRestrictedModelEgress: input.allowRestrictedModelEgress === true,
      ...(input.chat && { chat: input.chat }),
      ...(images.length ? { images } : {}),
      ...(input.systemContinuation && { systemContinuation: true }),
      ...(input.userAuthored && { userAuthored: true }),
    };
    // F09: Stamp `learningEligible` at steer creation time identically to `sendMessage`
    // so messages steered while auto-learning is OFF never become learning targets later!
    if (session.kind === "bot") {
      steerMeta.learningEligible = this.db.getState("auto_learning_enabled") !== "false"
        && isMessageStructurallyEligibleForLearning({ role: "user", content, dataClass, metadata: steerMeta });
    }
    if (session.kind === "bot" && resolveSideChatCapabilities(session).allowInlineCards && !input.systemContinuation && !input.skipFreezeOpenCards) {
      freezeOpenCardsInSession(this.db, session.id, "用户已发送新消息", (ev) => this.emit(ev));
    }
    const userMessage = this.db.insertMessage({
      sessionId: session.id, role: "user", content, status: "committed", dataClass,
      metadata: steerMeta,
    });
    this.opts.traceStore?.startSpan({
      spanId: steerSpanId,
      traceId: activeTraceId,
      kind: "steer",
      name: "turn.steer_enqueued",
      status: "ok",
      endedAt: new Date().toISOString(),
      sessionId: session.id,
      messageId: userMessage.id,
      summary: { clientRequestId: input.clientRequestId ?? null, charCount: content.length },
    });
    const queue = this.pendingSteers.get(session.id) ?? [];
    queue.push({ message: userMessage, images, allowRestrictedModelEgress: input.allowRestrictedModelEgress });
    this.pendingSteers.set(session.id, queue);
    const snap = this.activeSnapshots.get(session.id);
    if (snap) snap.pendingSteerCount = queue.length;
    this.emit({ type: "message.created", sessionId: session.id, message: userMessage, originDeviceId: originDevice.deviceId });
    this.emit({ type: "turn.steered", sessionId: session.id, message: userMessage, originDeviceId: originDevice.deviceId });
    return { mode: "steered", session, userMessage, traceId: activeTraceId };
  }

  public sendMessage(input: SendMessageInput): TurnHandle {
    const prepared = this.prepareMessage(input);
    const { images, content, dataClass, policy } = prepared;
    let { session, chat } = prepared;
    const originalSpec = session.taskSpecJson;
    if (policy.spec?.mode === "group_chat") throw new Error("Group chat requires a relay.");
    if (!policy.isIsolated && session.title === "新对话" && this.db.listMessages(session.id).length === 0) {
      const nextTitle = deriveSafeTitle(content, session.id, dataClass === "restricted" || session.dataClass === "restricted");
      this.db.updateSessionTitle(session.id, nextTitle);
      session.title = nextTitle;
    }
    const localNode = this.db.getLocalDeviceIdentity();
    const originDevice: DeviceContext = input.originDevice ?? { deviceId: localNode.deviceId, platform: localNode.platform, label: localNode.label };
    const inherited = getCurrentTraceContext();
    const traceId = (input.traceId && isValidTraceId(input.traceId) ? input.traceId : undefined)
      ?? (session.kind === "work" && inherited?.traceId ? inherited.traceId : undefined)
      ?? newTraceId();
    const turnSpanId = newSpanId();
    const carrier = buildTraceCarrier({ traceId, originSpanId: turnSpanId, rootKind: "user_turn" });
    const precomputedMeta: Record<string, unknown> = {
      originDevice,
      syncClock: this.db.tickSyncClock(),
      traceId,
      _trace: carrier,
      ...(input.clientMutationId ? { clientMutationId: input.clientMutationId, clientPayloadDigest: input.clientPayloadDigest } : {}),
      ...(images.length ? { images } : {}),
      allowRestrictedModelEgress: input.allowRestrictedModelEgress === true,
      ...(input.chat && { chat: input.chat }),
      ...(input.untrustedToolResult && { untrustedToolResult: true }),
      ...(input.systemContinuation && { systemContinuation: true }),
      ...(input.systemDiagnostic && { systemDiagnostic: true }),
      ...(input.userAuthored !== undefined ? { userAuthored: input.userAuthored } : {}),
      ...(input.revisedFromMessageId ? { revisedFromMessageId: input.revisedFromMessageId } : {}),
      ...(input.cardSubmission ? { cardSubmission: input.cardSubmission } : {}),
    };
    if (session.kind === "bot") {
      precomputedMeta.learningEligible = !input.systemDiagnostic
        && policy.allowLearning
        && this.db.getState("auto_learning_enabled") !== "false"
        && isMessageStructurallyEligibleForLearning({ role: "user", content, dataClass, metadata: precomputedMeta });
    }
    const userMessage = this.db.raw.transaction(() => {
      session = this.commitBinding(this.db.getSession(session.id)!, chat);
      const binding = resolveSideChatCapabilities(session).spec?.modelBinding;
      if (binding?.kind === "cloud_preset" || binding?.kind === "cloud_slot") {
        chat = { ...chat, expectedBindingRevision: binding.bindingRevision ?? 0 };
        if (binding.kind === "cloud_preset") chat.presetId = binding.presetId;
      }
      if (chat) precomputedMeta.chat = chat;
      if (binding?.kind === "cloud_preset") precomputedMeta.modelProjection = projectionOf(binding);
      else if (prepared.projection) precomputedMeta.modelProjection = prepared.projection;
      return this.db.insertMessage({
        sessionId: session.id, role: "user", content, status: "committed", dataClass, metadata: precomputedMeta,
      });
    }).immediate();
    if (policy.spec && session.taskSpecJson !== originalSpec) this.onSideBindingChanged?.(session.id);
    if (session.kind === "bot" && resolveSideChatCapabilities(session).allowInlineCards && !input.systemContinuation && !input.systemDiagnostic && !input.skipFreezeOpenCards) {
      freezeOpenCardsInSession(this.db, session.id, "用户已发送新消息", (ev) => this.emit(ev));
    }
    if (this.opts.traceStore) {
      this.opts.traceStore.startRun({
        traceId,
        rootKind: "user_turn",
        clientRequestId: policy.allowGlobalDiagnostics ? input.clientRequestId ?? input.clientMutationId ?? null : null,
        sessionId: session.id,
        messageId: userMessage.id,
        taskId: session.kind === "work" ? session.id : null,
        taskRevision: session.kind === "work" ? (session.taskRevision ?? 1) : null,
      });
      if (policy.allowGlobalDiagnostics && input.linkFrom && isValidTraceId(input.linkFrom.traceId)) {
        this.opts.traceStore.addLink({
          fromTraceId: input.linkFrom.traceId,
          toTraceId: traceId,
          fromSpanId: input.linkFrom.spanId ?? null,
          toSpanId: turnSpanId,
          relation: input.linkFrom.relation,
        });
      }
    }
    this.emit({ type: "message.created", sessionId: session.id, message: userMessage, originDeviceId: originDevice.deviceId });
    return {
      session,
      userMessage,
      traceId,
      completion: this.queueTurn(session, userMessage, policy.allowCloudEgress && input.allowRestrictedModelEgress, {
        traceId, turnSpanId, clientRequestId: input.clientRequestId, transientWorkContext: input.transientWorkContext, persistUserContext: true,
      }),
    };
  }

  public retryUserMessage(params: {
    sessionId: string; userMessageId: string; allowRestrictedModelEgress?: boolean;
    traceId?: string; clientRequestId?: string;
    linkFrom?: { traceId: string; spanId?: string | null; relation: TraceLinkRelation };
  }): TurnHandle {
    this.assertSessionAdmission(params.sessionId);
    const session = this.db.getSession(params.sessionId);
    const policy = resolveSideChatCapabilities(session);
    if (policy.corrupt || policy.spec?.mode === "group_chat") throw new Error("Invalid retry target.");
    const userMessage = this.db.getMessage(params.userMessageId);
    if (!session || session.kind === "work") throw new Error("Invalid conversation session.");
    if (!userMessage || userMessage.sessionId !== session.id || userMessage.role !== "user" || userMessage.metadata.superseded) {
      throw new Error("User message not found.");
    }
    this.segmentedContext?.invalidateBlocksForMessages(session.id, [userMessage.id], "message_retried_latest_turn");
    this.segmentedContext?.invalidateWorkingStateForMessages(session.id, [userMessage.id], "message_retried_latest_turn");
    const traceId = params.traceId && isValidTraceId(params.traceId) ? params.traceId : newTraceId();
    const turnSpanId = newSpanId();
    if (this.opts.traceStore) {
      this.opts.traceStore.startRun({
        traceId,
        rootKind: "user_turn",
        clientRequestId: policy.allowGlobalDiagnostics ? params.clientRequestId ?? null : null,
        sessionId: session.id,
        messageId: userMessage.id,
      });
      const prevTraceId = params.linkFrom?.traceId ?? (typeof userMessage.metadata.traceId === "string" ? userMessage.metadata.traceId : undefined);
      if (policy.allowGlobalDiagnostics && prevTraceId && isValidTraceId(prevTraceId) && prevTraceId !== traceId) {
        this.opts.traceStore.addLink({
          fromTraceId: prevTraceId,
          toTraceId: traceId,
          fromSpanId: params.linkFrom?.spanId ?? null,
          toSpanId: turnSpanId,
          relation: params.linkFrom?.relation ?? "retry_of",
        });
      }
    }
    return {
      session,
      userMessage,
      traceId,
      completion: this.queueTurn(session, userMessage, policy.allowCloudEgress && params.allowRestrictedModelEgress, { traceId, turnSpanId, clientRequestId: params.clientRequestId }),
    };
  }

  get modelTraceStore() { return this.opts.traceStore; }

  public setPersonaMemoryHooks(hooks: PersonaMemoryRuntimeHooks): void {
    this.opts.readPersonaMemory = hooks.readPersonaMemory;
    this.opts.readSideChatState = hooks.readSideChatState;
    this.opts.onMessagesSupersededSync = hooks.onMessagesSupersededSync;
  }

  public notifyMessagesSupersededSync(sessionId: string, supersededIds: readonly string[]): void {
    for (const id of supersededIds) {
      const msg = this.db.getMessage(id);
      if (msg?.sessionId !== sessionId || msg.role !== "assistant") continue;
      for (const trace of msg.metadata.toolTrace ?? []) {
        if (trace.replayId) removeToolReplay(this.db.dataDir, trace.replayId);
      }
    }
    if (supersededIds.length > 0) {
      this.opts.localImageService?.purgeMessageImages(sessionId, supersededIds);
      this.opts.onMessagesSupersededSync?.(sessionId, supersededIds);
    }
  }

  public batonRequest(scene: Scene, signal: AbortSignal, traceId: string, baton?: GroupRelayMetadata | "director") {
    const { spec, session } = scene;
    const director = baton === "director";
    const alcor = !director && spec.mode !== "group_chat" && !spec.personaId;
    const policy = resolveSideChatCapabilities(session);
    const query = scene.history.findLast(m => m.role === "user")?.content ?? "";
    let batonContext: BatonContext;
    if (director) {
      batonContext = { kind: "director" };
    } else if (alcor) {
      const identity = this.opts.identityStore
        ? [this.opts.identityStore.read("SOUL.md"), this.opts.identityStore.read("STYLE.md")].filter(doc => doc.trim()).join("\n\n")
        : "";
      const profile = this.opts.identityStore?.read("USER.md") ?? "";
      const globalMemory = this.opts.readGlobalMemory?.(session, query, false) ?? "";
      batonContext = { kind: "alcor", identity, profile, globalMemory };
    } else {
      const relayMeta = baton;
      const speakerId = relayMeta?.speakerPersonaId ?? spec.personaId ?? "";
      // Always re-read latest side-chat spec from DB so mid-relay privacy/memory toggles apply to the very next baton.
      const liveSession = this.db.getSession(session.id);
      const liveSpec = resolveSideChatCapabilities(liveSession).spec;
      if (!liveSession || !liveSpec) throw new Error("Side chat unavailable.");
      const profile = liveSpec.includeUserProfile ? this.opts.identityStore?.read("USER.md") ?? "" : "";
      const { readPersonaMemory, readSideChatState } = this.opts;
      const speaker = { personaId: speakerId, session: liveSession, spec: liveSpec };
      batonContext = {
        kind: "persona",
        speakerId,
        profile,
        baton: relayMeta,
        readState: speakerId && readSideChatState
          ? budget => readSideChatState({ ...speaker, ...budget })
          : undefined,
        readMemory: speakerId && readPersonaMemory
          ? budget => readPersonaMemory({ ...speaker, ...budget })
          : undefined,
      };
    }
    if (!policy.includeOwnLocalHistory && !scene.allowRestricted) {
      scene = { ...scene, history: scene.history.filter(m => m.dataClass !== "restricted" || m.id === scene.triggerId) };
    }
    return buildBatonRequest(scene, {
      batonContext,
      output: this.opts.maxOutputTokens ?? 4096,
      window: this.opts.contextWindowTokens,
      workspaceDir: this.workspaceDir,
    }, signal, traceId);
  }

  public async executeSingleBaton(scene: Scene, signal: AbortSignal, traceId: string, groupRelay?: GroupRelayMetadata): Promise<BatonResult> {
    const sessionId = scene.session.id;
    const speakerId = groupRelay?.speakerPersonaId ?? scene.spec.personaId;
    const card = scene.members.find(member => member.id === speakerId);
    const filterSpeaker = card && speakerTextFilter(card.name);
    const images = this.opts.localImageService;
    const filter = createInlineImageTagFilter();
    let budget = 0;
    let finalText = "";
    let firstDelta = true;
    let message: MessageRecord | undefined;
    let content = "";
    try {
      signal.throwIfAborted();
      if (scene.spec.illustrationMode === "model" && images) {
        const settings = images.getSettings();
        if (settings.enabled) budget = illustrationBudget(scene, groupRelay, settings.maxPerTurn);
      }
      const req = this.batonRequest(scene, signal, traceId, groupRelay);
      const dataClass = resolveSideChatCapabilities(scene.session).forcedDataClass
        ?? resolveEffectiveDataClass([...req.contextDataClasses!, ...req.messages.map(m => m.dataClass)]) as StoredDataClass;
      const speaker = card && {
        speakerPersonaId: card.id,
        speakerName: card.name,
        speakerAvatar: card.avatar,
        speakerColor: card.color,
      };
      message = this.db.insertMessage({
        sessionId, role: "assistant", content, dataClass, status: "streaming",
        metadata: { traceId, ...speaker, groupRelay: groupRelay && { ...groupRelay, ...speaker }, learningEligible: false },
      });
      this.emit({ type: "message.created", sessionId, message });
      req.messageId = message.id;
      let completed = false, finishReason: string | undefined, usage: ModelUsage | undefined;
      signal.throwIfAborted();
      for await (const chunk of streamBoundModel(this.db, this.gateway, req, this.opts.traceStore)) {
        signal.throwIfAborted();
        if (chunk.type === "tool_call" || (chunk.type === "completed" && chunk.toolCalls?.length)) throw new Error("Tools disabled.");
        if (chunk.type === "delta") {
          const clean = filter.push(chunk.text);
          content += clean;
          const delta = firstDelta && filterSpeaker ? filterSpeaker(content, false) : clean;
          if (!delta) continue;
          firstDelta = false;
          this.emit({ type: "message.delta", sessionId, messageId: message.id, delta });
        }
        if (chunk.type === "completed") {
          completed = true;
          finalText = chunk.text;
          usage = chunk.usage;
          finishReason = chunk.finishReason;
        }
      }
      signal.throwIfAborted();
      // Some providers only return the authoritative text in the completed frame.
      const result = filter.finish(finalText);
      const tail = filter.finish().cleanContent.slice(content.length);
      if (tail) {
        const tailDelta = firstDelta && filterSpeaker ? filterSpeaker(content + tail, true) : (firstDelta ? content + tail : tail);
        if (tailDelta) this.emit({ type: "message.delta", sessionId, messageId: message.id, delta: tailDelta });
      }
      content = result.cleanContent;
      if (result.directives.length) content = content.replace(/\n{3,}/g, "\n\n").trimEnd();
      if (!completed || !content.trim()) throw new Error("Incomplete model response.");
      if (filterSpeaker) content = filterSpeaker(content, true);
      message = this.db.updateMessage(message.id, { content, status: "committed",
        metadata: { finishReason, truncated: isTruncatedFinishReason(finishReason) } });
      this.emit({ type: "message.completed", sessionId, message, usage });
      if (images && budget && !signal.aborted) {
        const target = { sessionId, messageId: message.id, personas: scene.members, speakerPersonaId: speakerId ?? undefined, automatic: true };
        if (result.directives.length) {
          for (const directive of result.directives.slice(0, budget)) {
            try {
              message = images.scheduleIllustration({ ...target, ...directive });
            } catch {
              console.warn("Side chat illustration request rejected.");
            }
          }
        } else {
          const userMessage = scene.history.findLast(m => m.role === "user")?.content ?? "";
          try {
            images.evaluateAndIllustrate({ ...target, userMessage, assistantReply: content, explicitDrawRequest: hasExplicitDrawIntent(userMessage) });
            if (groupRelay) scene.directorReservations = (scene.directorReservations ?? 0) + 1;
          } catch {
            console.warn("Side chat illustration request rejected.");
          }
        }
      }
      return { kind: "committed", message };
    } catch {
      const error = "side_chat_generation_failed";
      if (message) {
        content = filter.finish().cleanContent;
        if (filterSpeaker) content = filterSpeaker(content, true);
        message = this.db.updateMessage(message.id, { content, status: signal.aborted ? "interrupted" : "error" });
        this.emit(signal.aborted ? { type: "message.interrupted", sessionId, message, reason: "aborted" }
          : { type: "message.error", sessionId, message, error });
      }
      return signal.aborted ? { kind: "aborted", message } : { kind: "failed", message, error };
    }
  }

  private queueTurn(
    session: SessionRecord,
    userMessage: MessageRecord,
    allowRestrictedModelEgress?: boolean,
    traceInit?: TurnInit,
  ): Promise<TurnResult> {
    return this.concurrency
      .runInSession(session.id, session.kind === "bot" ? "foreground" : "background", () => this.executeTurn(session, userMessage, allowRestrictedModelEgress, traceInit))
      .catch((error) => { this.opts.toolGateway?.clearTurn(session.id); throw error; });
  }

  private async executeTurn(
    session: SessionRecord,
    userMessage: MessageRecord,
    initialRestrictedOptIn?: boolean,
    traceInit?: TurnInit,
  ): Promise<TurnResult> {
    const priorTraceId = userMessage.metadata.traceId;
    const turn: TurnInit = traceInit ?? {
      traceId: typeof priorTraceId === "string" && isValidTraceId(priorTraceId) ? priorTraceId : newTraceId(),
      turnSpanId: newSpanId(),
    };
    const ctx = { traceId: turn.traceId, spanId: turn.turnSpanId, rootKind: "user_turn" as const, clientRequestId: turn.clientRequestId };
    return runWithTraceContext(ctx, () => this.executeTurnWithTrace(session, userMessage, initialRestrictedOptIn, turn));
  }

  private async executeTurnWithTrace(
    session: SessionRecord,
    userMessage: MessageRecord,
    initialRestrictedOptIn: boolean | undefined,
    { traceId, turnSpanId, transientWorkContext, persistUserContext }: TurnInit,
  ): Promise<TurnResult> {
    // Project only at the model boundary, after snapshots, compaction and trace manifests.
    const withWorkContext = (request: ModelStreamRequest): ModelStreamRequest => {
      const source = session.kind === "work" && transientWorkContext?.();
      if (!source) return request;
      const items = request.items?.map((item) => item.type === "message" && item.messageId === userMessage.id
        ? { ...item, content: item.content + source } : item);
      return { ...request, items, messages: modelMessagesFromItems(items ?? []) };
    };
    const fresh = this.db.getSession(session.id);
    if (!this.acceptingTurns || this.deletingSessions.has(session.id) || !fresh || (fresh.kind === "work" && (fresh.status !== "active" || this.db.getState("restore_paused") === "true" || this.db.getState("pause_all_background") === "true"))) {
      this.opts.traceStore?.finishRun(traceId, "aborted");
      return { assistantMessage: { ...userMessage, role: "assistant", content: "", status: "interrupted" }, toolExecutions: [], aborted: true, traceId };
    }
    session = fresh;
    const policy = resolveSideChatCapabilities(session);
    if (policy.corrupt) throw new Error("Invalid side chat configuration.");
    if (policy.isIsolated) {
      const spec = policy.spec!;
      const controller = new AbortController();
      this.activeControllers.set(session.id, controller);
      try {
        const messages = this.db.listMessages(session.id);
        const historyEndMessageId = userMessage.id;
        const end = messages.findIndex(m => m.id === historyEndMessageId);
        const history = messages.slice(0, end + 1);
        const result = await this.executeSingleBaton({
          session, spec, members: referencedPersonas(this.db, spec), history, triggerId: userMessage.id, allowRestricted: initialRestrictedOptIn,
        }, controller.signal, traceId);
        this.opts.traceStore?.finishRun(traceId, result.kind === "committed" ? "ok" : result.kind === "failed" ? "error" : "aborted");
        if (!result.message) throw new Error("Side chat execution failed.");
        return { assistantMessage: result.message, toolExecutions: [], aborted: result.kind === "aborted", traceId,
          error: result.kind === "failed" ? result.error : undefined };
      } finally { this.activeControllers.delete(session.id); }
    }
    const startedAt = Date.now(), { opts } = this;
    const taskKind: TelemetryTaskKind = session.kind === "work" ? "work_session" : session.channel === "web_sidechat" ? "side_chat" : "main_chat";
    const turnCarrier = buildTraceCarrier({ traceId, originSpanId: turnSpanId, rootKind: "user_turn" });
    opts.traceStore?.startSpan({
      spanId: turnSpanId,
      traceId,
      kind: "turn",
      name: `turn.${taskKind}`,
      status: "running",
      sessionId: session.id,
      messageId: userMessage.id,
      taskId: session.kind === "work" ? session.id : null,
      taskRevision: session.kind === "work" ? (session.taskRevision ?? 1) : null,
      summary: { taskKind, userMessageId: userMessage.id, channel: session.channel },
    });
    const chat = chatOptions(userMessage.metadata.chat, session, this.gateway);
    const binding = policy.spec?.modelBinding;
    if ((binding?.kind === "cloud_preset" || binding?.kind === "cloud_slot") && chat?.expectedBindingRevision !== undefined
      && chat.expectedBindingRevision !== (binding.bindingRevision ?? 0)) throw new ModelBindingConflictError();
    const resolvedModel = binding?.kind === "cloud_preset" ? checkBinding(this.db, this.gateway, session.id, policy.spec!)
      : chat?.presetId ? LiveSlotDescriptorRegistry.resolve(this.gateway, chat.presetId) : undefined;
    if (resolvedModel && !sameProjection(userMessage.metadata.modelProjection, resolvedModel.snapshot)) throw new ModelBindingConflictError();
    const allowCrossProviderRestricted = chat?.allowCrossProviderRestricted === true;
    if (resolvedModel?.isCrossProvider && !allowCrossProviderRestricted) initialRestrictedOptIn = false;
    const lockedSlot = binding?.kind === "cloud_slot" ? binding.slot : undefined;
    const roleSlot = session.kind === "work" ? "worker" : lockedSlot ?? chat?.slot ?? "companion";
    const scope = resolvedModel ? "full_trust" : this.gateway.getChannelDataScope(roleSlot);
    const maxOutputTokens = opts.maxOutputTokens ?? 4096;
    const maxContextMessages = opts.maxContextMessages ?? 200;
    const compactionReserveTokens = Math.max(0, opts.compactionReserveTokens ?? 16_384);
    const compactionKeepRecentTokens = Math.max(0, opts.compactionKeepRecentTokens ?? 20_000);
    const effectiveMaxSteps = Math.max(
      1,
      session.kind === "work"
        ? (opts.maxWorkerToolSteps ?? opts.maxToolSteps ?? DEFAULT_MAX_WORKER_TOOL_STEPS)
        : (opts.maxToolSteps ?? DEFAULT_MAX_TOOL_STEPS),
    );

    const { instructions, identityHashes } = buildStaticInstructions({
      identityStore: opts.identityStore,
      dataDir: this.db.dataDir,
      sessionKind: session.kind,
      scope,
    });
    const enabledTools = (opts.toolGateway?.listDescriptors(false) ?? [])
      .filter((t) => toolAllowedInSession(t.name, session.kind) && (scope !== "public_only" || !PRIVATE_SCOPE_TOOLS.has(t.name)));
    const replayableTools = new Set(enabledTools.filter((t) => t.effectiveMode !== "deny").map((t) => t.name));
    const instructionsContentHash = createHash("sha256").update(instructions, "utf8").digest("hex").slice(0, 16);
    const instructionsTokens = estimateTokens(instructions);
    const precomputedToolEntries = enabledTools.map((t) => ({
      name: t.name,
      schemaHash: getCachedToolSchemaMeta(t).schemaHash,
      effectiveMode: t.effectiveMode ?? t.defaultPermission,
    }));
    const toolsDigest = createHash("sha256").update(JSON.stringify(precomputedToolEntries), "utf8").digest("hex").slice(0, 16);
    const toolsTokens = enabledTools.reduce((sum, t) => sum + getCachedToolSchemaMeta(t).tokenEstimate, 0);
    const precomputedStatic = {
      instructionsContentHash,
      instructionsTokens,
      toolEntries: precomputedToolEntries,
      toolsDigest,
      toolsTokens,
    };

    const providerInfo = resolvedModel ? { name: resolvedModel.name, model: resolvedModel.model, isMock: false, reasoningEffort: chat?.effort }
      : this.gateway.getSessionProviderInfo(session.id, roleSlot);
    const projectionIdentity = resolvedModel ? projectionOf(resolvedModel.snapshot)
      : LiveSlotDescriptorRegistry.settings.get(this.gateway)?.projectionForSlot(roleSlot)
        ?? { endpointFingerprint: providerInfo.name, model: providerInfo.model, protocol: providerInfo.name, trustRevision: 0 };
    const contextWindow = opts.contextWindowTokens ?? resolvedModel?.snapshot.contextWindow ?? resolveContextWindow(providerInfo.model);

    // 3A Anchored Hysteresis Window (20 -> 60 pure append, coarse batch advance + pre-compaction flush, O(window) DB read):
    // Advance anchor BEFORE collecting dynamic turn context so retired-session history recall sees the new boundary immediately on the rollover turn (UX1).
    const canCompact = this.gateway.retainsModelHistory(session.id, roleSlot);
    const rawStoredCp = canCompact ? this.db.getSessionCompaction(session.id) : null;
    // Phase 1 P1-B: Never replay pre-security-version SessionCompaction summaries that may have been built before strict dataClass propagation.
    const storedCp = rawStoredCp && sameProjection(rawStoredCp.projectionIdentity, projectionIdentity) && rawStoredCp.securityVersion === SESSION_COMPACTION_SECURITY_VERSION ? rawStoredCp : null;
    const hysteresisMin = Math.max(4, opts.hysteresisWindow?.minMessages ?? 20);
    const hysteresisMax = Math.max(hysteresisMin + 4, opts.hysteresisWindow?.maxMessages ?? 60);
    const initialAnchorId = session.windowAnchorMessageId ?? storedCp?.cutoffMessageId ?? null;
    const windowFetchLimit = Math.max(maxContextMessages, hysteresisMax + 40);
    const anchored = this.db.listMessagesFromAnchor(session.id, initialAnchorId, windowFetchLimit);
    let allMessages = anchored.messages;
    if (!allMessages.some((m) => m.id === userMessage.id)) {
      allMessages = this.db.listMessages(session.id);
    }

    const curIdx = allMessages.findIndex(({ id }) => id === userMessage.id);
    const cpIdx = storedCp ? allMessages.findIndex(({ id }) => id === storedCp.cutoffMessageId) : -1;
    let checkpoint = storedCp && (cpIdx >= 0 ? cpIdx < curIdx : anchored.anchorFound && initialAnchorId === storedCp.cutoffMessageId)
      && (scope !== "public_only" || storedCp.dataClass === "public")
      && (initialRestrictedOptIn === true || storedCp.dataClass !== "restricted")
      ? storedCp : null;
    let includedStart = cpIdx >= 0 ? cpIdx : -1;
    let anchorRolledOver = false;

    // Advance hysteresis anchor in ONE coarse batch ONLY once messages after anchor exceed hysteresisMax (20 -> 60 pure append, U02).
    if (session.kind === "bot" && canCompact && curIdx > 0) {
      const priorWindow = allMessages.slice(includedStart + 1, curIdx)
        .filter((m) => (m.role === "user" || m.role === "assistant") && (m.status === "committed" || m.status === "interrupted"));
      if (priorWindow.length > hysteresisMax) {
        anchorRolledOver = true;
        const retireCount = Math.max(1, priorWindow.length - hysteresisMin);
        const retired = priorWindow.slice(0, retireCount);
        const newAnchor = retired.at(-1)!;
        // #01, #04, #06, UX6: Exclude restricted, superseded, synthetic notifications, untrusted assistant replies, and off-period (`learningEligible === false`) messages.
        // Assistant messages remain in `sourceRefs` for compaction provenance (`U02`) while `LearningWorker` strictly evaluates eligible user messages only.
        const autoLearningOn = this.db.getState("auto_learning_enabled") !== "false";
        const flushRefs = autoLearningOn
          ? retired
              .filter((m) => {
                if (m.dataClass === "restricted" || m.metadata.superseded === true) return false;
                if (m.role === "assistant") return m.metadata.untrustedTurn !== true;
                if (!isMessageStructurallyEligibleForLearning(m)) return false;
                // F09: Require explicit `learningEligible === true`; missing or false (disabled-period/legacy) NEVER enters compaction targets!
                if (m.metadata.learningEligible !== true) return false;
                if (!m.metadata.images?.length && isLowSignalAckForLearning(m.content)) return false;
                return true;
              })
              .map((m) => `message:${m.id}`)
          : [];
        if (flushRefs.length > 0) {
          const isSideChat = session.channel === "web_sidechat";
          this.db.enqueueLearningEvent({
            eventType: "pre_compaction_flush",
            idempotencyKey: `pre_compact:${session.id}:${newAnchor.id}`,
            sessionId: session.id,
            visibility: isSideChat
              ? { kind: "side_chat", id: session.id }
              : session.projectId ? { kind: "project", id: session.projectId } : { kind: "global" },
            sourceRefs: flushRefs,
            payload: { compactedCount: retired.length, newAnchorMessageId: newAnchor.id, requiresModel: true, _trace: turnCarrier },
            pinnedProvider: providerInfo.name,
            pinnedModel: providerInfo.model,
            pinnedSlot: roleSlot,
          });
        }
        this.db.updateSessionWindowAnchor(session.id, newAnchor.id);
        session = { ...session, windowAnchorMessageId: newAnchor.id };
        const newAnchorIdx = allMessages.findIndex((m) => m.id === newAnchor.id);
        if (newAnchorIdx >= 0) includedStart = newAnchorIdx;
      }
    }

    const dynamic = collectDynamicTurnContext({
      db: this.db, session, userMessage, scope, allowRestricted: initialRestrictedOptIn === true, onBeforeBotTurn: opts.onBeforeBotTurn,
      buildLiveWorkMap: opts.buildLiveWorkMap, contextContributors: opts.contextContributors ?? [], contextAugmenter: opts.contextAugmenter,
    });
    const contextDataClasses = dynamic.dataClasses;
    const receiptIds = new Set<string>();

    const { history, excludedMessageCount, excludedReasons } = selectContextHistoryWithDiagnostics(
      allMessages, userMessage.id, scope, includedStart, maxContextMessages, initialRestrictedOptIn === true,
    );
    let effectiveHistory: ContextMessage[] = history;
    let segmentedProjectionMeta: {
      activeBlockCount: number;
      hiddenMessageCount: number;
      estimatedRawTokens: number;
      estimatedProjectedTokens: number;
    } | undefined;
    const syntheticBlockEndIds = new Map<string, string>();
    if (session.kind === "bot" && scope !== "public_only" && this.segmentedContext && this.segmentedContext.hasActiveBlocks(session.id)) {
      const projection = this.segmentedContext.projectMessages(session.id, history, {
        allowRestricted: initialRestrictedOptIn === true,
        protectedMessageIds: [userMessage.id],
        windowMessages: allMessages,
      });
      if (projection.activeBlocks.length > 0) {
        effectiveHistory = projection.projectedMessages.filter(
          (m): m is ContextMessage => m.role === "user" || m.role === "assistant",
        );
        for (const block of projection.activeBlocks) {
          syntheticBlockEndIds.set(`seg_${block.blockId}`, block.endMessageId);
        }
        segmentedProjectionMeta = {
          activeBlockCount: projection.activeBlocks.length,
          hiddenMessageCount: projection.hiddenMessageIds.size,
          estimatedRawTokens: projection.estimatedRawTokens,
          estimatedProjectedTokens: projection.estimatedProjectedTokens,
        };
      }
    }
    const itemMessageIds = new Map<ModelConversationItem, string>();
    const replayedWindowBlockHashes: Record<string, string> = {};
    const rawItems = buildConversationItems({
      db: this.db, toolGateway: opts.toolGateway, session, history: effectiveHistory, scope,
      availableTools: replayableTools, itemMessageIds, projectionIdentity,
      allowLegacySameSlot: !resolvedModel && roleSlot === "companion",
      allowRestricted: initialRestrictedOptIn === true,
      currentUserMessageId: userMessage.id,
      replayedWindowBlockHashes,
    });
    const items = repairConversationItemEdges(rawItems);
    if (syntheticBlockEndIds.size > 0) {
      for (const [item, msgId] of itemMessageIds) {
        const mappedEndId = syntheticBlockEndIds.get(msgId);
        if (mappedEndId && mappedEndId !== userMessage.id) {
          itemMessageIds.set(item, mappedEndId);
        }
      }
    }
    const imageAttachments = new Map(
      effectiveHistory
        .filter((m) => m.role === "user" && !m.metadata.compressedSegment && m.metadata.images?.length)
        .map((m) => [m.id, m.metadata.images!]),
    );
    const currentItem = items.find((i) => itemMessageIds.get(i) === userMessage.id);
    const compressToolRegistered = Boolean(opts.toolGateway?.getDescriptor("compress_context"));
    const compressToolEnabled = !compressToolRegistered || enabledTools.some((t) => t.name === "compress_context" && t.effectiveMode !== "deny");
    if (
      session.kind === "bot"
      && scope !== "public_only"
      && this.segmentedContext
      && compressToolEnabled
      && currentItem?.type === "message"
    ) {
      const dynamicTokens = dynamic.blocks.length ? estimateTokens(dynamic.blocks.join("\n\n")) : 0;
      const checkpointTokens = checkpoint ? estimateTokens(checkpointItem(checkpoint.summaryText, checkpoint.dataClass)) : 0;
      const projectedTotalTokens = instructionsTokens + toolsTokens + estimateTokens(items) + dynamicTokens + checkpointTokens;
      const occupancyRatio = contextWindow > 0 ? projectedTotalTokens / contextWindow : 0;
      const uncompressedCount = effectiveHistory.filter(
        (m) => m.id !== userMessage.id && !m.metadata.compressedSegment,
      ).length;
      const budgetHint = formatContextBudgetHint(occupancyRatio, uncompressedCount);
      if (budgetHint) {
        const budgetHash = createHash("sha256").update(budgetHint, "utf8").digest("hex").slice(0, 16);
        dynamic.blocks.push(budgetHint);
        dynamic.blockEntries?.push({ name: "context_budget_hint", text: budgetHint, contentHash: budgetHash, dataClass: "public", deduplicatable: false });
        dynamic.dynamicBlocks.push({
          name: "context_budget_hint",
          contentHash: budgetHash,
          tokenEstimate: estimateTokens(budgetHint),
          dataClass: "public",
          included: true,
        });
      }
    }
    if (currentItem?.type === "message") {
      const allDynamicEntries = dynamic.blockEntries ?? dynamic.blocks.map((text, idx) => ({
        name: `block_${idx}`,
        text,
        contentHash: createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16),
        dataClass: dynamic.dataClasses[idx] ?? "personal",
        deduplicatable: false,
      }));
      const emittedEntries = allDynamicEntries.filter((entry) => {
        if (!entry.deduplicatable) return true;
        const prevHash = replayedWindowBlockHashes[entry.name];
        if (prevHash && prevHash === entry.contentHash) {
          const diag = dynamic.dynamicBlocks.find((b) => b.name === entry.name && b.included && b.contentHash === entry.contentHash);
          if (diag) diag.reason = "inherited_in_prefix";
          return false;
        }
        return true;
      });
      const nextWindowBlockHashes: Record<string, string> = {};
      for (const entry of allDynamicEntries) {
        if (entry.deduplicatable) nextWindowBlockHashes[entry.name] = entry.contentHash;
      }
      for (const entry of emittedEntries) {
        if ("receiptIds" in entry) for (const id of entry.receiptIds ?? []) receiptIds.add(id);
      }
      const emittedContextText = emittedEntries.map((e) => e.text).join("\n\n");
      if (emittedContextText) {
        currentItem.content = withTurnContext(currentItem.content, emittedContextText, {
          snapshotAt: new Date(startedAt),
          messageId: userMessage.id,
        });
        const emittedDataClass = resolveEffectiveDataClass(emittedEntries.map((e) => e.dataClass));
        const renderedEnvelope = extractTurnContextEnvelope(currentItem.content);
        const canPersistSnapshot = Boolean(
          persistUserContext && renderedEnvelope
          && session.kind === "bot"
          && renderedEnvelope.length <= MAX_PERSISTED_TURN_CONTEXT_CHARS
          && emittedDataClass !== "restricted"
          && emittedDataClass !== "secret"
          && session.dataClass !== "restricted"
          && userMessage.dataClass !== "restricted"
          && (scope !== "public_only" || emittedDataClass === "public")
          && !detectInlineSecretPattern([renderedEnvelope]),
        );
        if (canPersistSnapshot && renderedEnvelope) {
          const cognitiveIdSet = new Set<string>(dynamic.recalledMemoryIds);
          const sourceRefSet = new Set<string>();
          for (const c of dynamic.memoryCandidates) {
            if (c.decision !== "included") continue;
            if (c.source === "retired_history") sourceRefSet.add(`message:${c.id}`);
            else cognitiveIdSet.add(c.id);
          }
          for (const r of dynamic.rules) {
            if (r.decision === "applied" || r.decision === "candidate" || r.decision === "conflict") cognitiveIdSet.add(r.id);
          }
          for (const ref of dynamic.sourceRefs) {
            if (ref.sourceKind === "message") sourceRefSet.add(`message:${ref.sourceId}`);
            else if (ref.sourceKind === "cognitive_doc") cognitiveIdSet.add(ref.sourceId);
          }
          const turnContextSnapshot: PersistedTurnContextSnapshot = {
            securityVersion: TURN_CONTEXT_SNAPSHOT_SECURITY_VERSION,
            envelope: renderedEnvelope,
            dataClass: emittedDataClass === "public" ? "public" : "personal",
            blockHashes: nextWindowBlockHashes,
            ...(sourceRefSet.size > 0 ? { sourceRefs: Array.from(sourceRefSet) } : {}),
            ...(cognitiveIdSet.size > 0 ? { cognitiveIds: Array.from(cognitiveIdSet) } : {}),
          };
          userMessage = this.db.updateMessage(userMessage.id, { metadata: { modelProjection: projectionIdentity, turnContextSnapshot } });
        }
      }
      currentItem.dataClass = resolveEffectiveDataClass([currentItem.dataClass, ...contextDataClasses]);
    }
    if (checkpoint) items.unshift(checkpointItem(checkpoint.summaryText, checkpoint.dataClass));
    const usedCallIds = new Set(items.filter((i) => i.type === "function_call").map((i) => i.callId));

    // Classify this turn's own output & spawned tools from this turn's active inputs (session, user message, dynamic context),
    // while historical items retain their own dataClass in `items` for gateway model-egress checks without permanently tainting later casual turns.
    let responseDataClass: StoredDataClass = resolveEffectiveDataClass([
      ...(scope === "public_only" ? [] : [session.dataClass]), userMessage.dataClass, ...contextDataClasses,
    ]) as StoredDataClass;
    if (!contextDataClasses.includes(responseDataClass)) contextDataClasses.push(responseDataClass);

    const localNode = this.db.getLocalDeviceIdentity();
    let assistantMessage = this.db.insertMessage({
      sessionId: session.id, role: "assistant", content: "", status: "streaming", dataClass: responseDataClass,
      metadata: {
        userMessageId: userMessage.id, modelProjection: projectionIdentity,
        chat, allowRestrictedModelEgress: initialRestrictedOptIn === true,
        provider: providerInfo.name, model: providerInfo.model, isMock: providerInfo.isMock, taskKind,
        traceId, _trace: turnCarrier,
        originDevice: { deviceId: localNode.deviceId, platform: localNode.platform, label: localNode.label },
        syncClock: this.db.tickSyncClock(),
      },
    });
    opts.traceStore?.addRef(traceId, turnSpanId, "message", assistantMessage.id);
    if (userMessage.metadata.untrustedToolResult || (session.kind === "work" && userMessage.content.includes('"_untrusted_data":true'))) {
      opts.toolGateway?.markUntrustedTurn(session.id, assistantMessage.id);
    }
    const controller = new AbortController();
    const snapshot: ActiveTurnSnapshot = { messageId: assistantMessage.id, tools: [], reasoningSummary: "", pendingSteerCount: 0 };
    this.activeControllers.set(session.id, controller);
    if (resolvedModel) this.activePresets.set(session.id, resolvedModel);
    this.activeTraceIds.set(session.id, traceId);
    this.activeSnapshots.set(session.id, snapshot);
    this.emit({ type: "message.created", sessionId: session.id, message: assistantMessage });

    const executedTools: ToolExecutionRecord[] = [], turnApprovals: ApprovalRequestRecord[] = [], turnToolTrace: PersistedToolTraceEntry[] = [];
    const drainedSteerMessages: MessageRecord[] = [];
    const aggregateUsage: ModelUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
    const rwLock = new ToolRwLock();
    const toolCallRepeatCounts = new Map<string, ToolRepeatTrackerEntry>();
    let accumulated = "", reasoningAccumulated = "", lastResponseId: string | null = null, lastFlushAt = Date.now();
    let needsStepTextSeparator = false;
    const stepTextSeparator = (existing: string, incoming: string): string => {
      if (!existing || !incoming) return "";
      const trailing = existing.endsWith("\n\n") ? 2 : existing.endsWith("\n") ? 1 : 0;
      const leading = incoming.startsWith("\n\n") ? 2 : incoming.startsWith("\n") ? 1 : 0;
      return "\n".repeat(Math.max(0, 2 - (trailing + leading)));
    };
    let imagesDisabled = false, reasoningDisabled = false, hasRestrictedSteers = false;
    let reasoningEffortOverride: ReasoningEffort | undefined;
    let reasoningStepDownCount = 0;
    let allowRestrictedModelEgress = initialRestrictedOptIn;
    let compaction: CompactionEvent | undefined;
    let manifestHistory: ContextMessage[] = history;
    let manifestExcludedCount = excludedMessageCount;
    let reasoningSecretDetected = false;
    let reasoningScanTail = "";
    const lastModelCallMs = session.lastModelCallAt ? Date.parse(session.lastModelCallAt) : NaN;
    const isCacheWarm = Number.isFinite(lastModelCallMs)
      && (startedAt - lastModelCallMs) <= PROMPT_CACHE_WARM_WINDOW_MS
      && !anchorRolledOver;
    const restrictsOriginal = responseDataClass === "restricted" || items.some((i) => i.dataClass === "restricted");
    const reasoningSummary = (): string | undefined => {
      if (reasoningSecretDetected) return "[redacted secret]";
      const t = reasoningAccumulated.trim();
      return t.slice(0, 6_000) || undefined;
    };

    const drainSteers = (stepText?: string): boolean => {
      const queue = this.pendingSteers.get(session.id);
      if (!queue?.length) return false;
      this.pendingSteers.delete(session.id);
      snapshot.pendingSteerCount = 0;
      toolCallRepeatCounts.clear();
      if (accumulated.length > 0) needsStepTextSeparator = true;
      if (stepText) items.push({ type: "message", role: "assistant", content: stepText, dataClass: responseDataClass, messageId: assistantMessage.id });
      const steerMessageIds = queue.map(({ message, images, allowRestrictedModelEgress: allowed }) => {
        drainedSteerMessages.push(message);
        const steerContent = session.kind === "bot" && scope !== "public_only" && !message.metadata.systemContinuation
          ? formatUserMessageEnvelope({ id: message.id, createdAt: message.createdAt, content: message.content })
          : message.content;
        const item: ModelConversationItem = { type: "message", role: "user", content: steerContent, dataClass: message.dataClass, messageId: message.id };
        items.push(item); itemMessageIds.set(item, message.id);
        if (images.length) imageAttachments.set(message.id, images);
        contextDataClasses.push(message.dataClass);
        responseDataClass = resolveEffectiveDataClass([responseDataClass, message.dataClass]) as StoredDataClass;
        if (message.dataClass === "restricted") {
          const already = restrictsOriginal || hasRestrictedSteers || items.some((e) => e !== item && e.dataClass === "restricted");
          allowRestrictedModelEgress = allowed === true && (!already || allowRestrictedModelEgress === true);
          hasRestrictedSteers = true;
        }
        return message.id;
      });
      assistantMessage = this.db.updateMessage(assistantMessage.id, { dataClass: responseDataClass });
      this.emit({ type: "turn.steer_applied", sessionId: session.id, messageId: assistantMessage.id, steerMessageIds });
      opts.traceStore?.startSpan({
        traceId,
        parentSpanId: turnSpanId,
        kind: "turn_steer",
        name: "turn.steer_applied",
        status: "ok",
        endedAt: new Date().toISOString(),
        sessionId: session.id,
        messageId: assistantMessage.id,
        summary: { steerMessageIds, count: steerMessageIds.length },
      });
      return true;
    };

    const compact = async (request: ModelStreamRequest, trigger: CompactionEvent["trigger"], keepRecentTokens: number) => {
      if (!canCompact && session.kind !== "work") return false;
      const compactStartedAt = new Date().toISOString();
      const result = await compactConversation({
        db: this.db, gateway: this.gateway, items, itemMessageIds, currentUserId: userMessage.id, request, checkpoint, keepRecentTokens, trigger,
        canPersist: (cutoffId) => {
          if (storedCp && includedStart < 0) return false;
          const cutoff = allMessages.findIndex(({ id }) => id === cutoffId);
          if (cutoff < 0) return false;
          if (scope !== "public_only") return true;
          return allMessages.slice(includedStart + 1, cutoff + 1).every((m) => m.dataClass === "public" && (m.metadata.toolTrace ?? []).every((e) => (e.dataClass ?? m.dataClass) === "public"));
        },
      });
      if (!result) return false;
      checkpoint = result.checkpoint; compaction = result.event;
      const cutoffPos = manifestHistory.findIndex((m) => m.id === result.checkpoint.cutoffMessageId);
      if (cutoffPos >= 0) {
        manifestExcludedCount += cutoffPos + 1;
        manifestHistory = manifestHistory.slice(cutoffPos + 1);
      }
      opts.traceStore?.startSpan({
        traceId,
        parentSpanId: turnSpanId,
        kind: "context_compaction",
        name: `turn.context_compaction.${trigger}`,
        status: "ok",
        startedAt: compactStartedAt,
        endedAt: new Date().toISOString(),
        sessionId: session.id,
        messageId: assistantMessage.id,
        summary: { ...result.event },
      });
      return true;
    };

    try {
      if (scope === "public_only" && userMessage.dataClass !== "public") {
        throw new EgressBlockedError("Public-only slot cannot receive private user messages.", userMessage.dataClass);
      }
      const resume = session.kind === "bot" && replayableTools.has("browser_act") && !userMessage.metadata.untrustedToolResult
        ? opts.browserResume?.(session.id, userMessage.content) : undefined;
      let exhaustedSteps = false, handedOff = false;
      let lastFinishReason: string | undefined;
      let lastPendingCallsCount = 0;
      for (let step = 0; step < effectiveMaxSteps; step += 1) {
        if (controller.signal.aborted) throw new DOMException("Turn aborted", "AbortError");
        let stepText = "", pendingCalls: ModelToolCall[] = [];
        lastFinishReason = undefined;
        const request: ModelStreamRequest = {
          resolvedModel, projectionIdentity, allowCrossProviderRestricted,
          sessionId: session.id, messageId: assistantMessage.id, traceId, spanId: turnSpanId, identityHashes, roleSlot, taskKind, stepIndex: step + 1,
          recalledMemoryIds: dynamic.recalledMemoryIds, contextDataClasses, instructions, messages: [], queryPreview: userMessage.content,
          items, tools: enabledTools.length > 0 ? enabledTools : undefined, maxOutputTokens, allowRestrictedModelEgress,
          metadata: { trustedConversation: opts.trustedConversationEgress === true && scope === "full_trust" && session.kind === "bot" },
          signal: controller.signal,
        };
        const est = instructionsTokens + toolsTokens + estimateTokens(items);
        if (est > contextWindow - compactionReserveTokens) {
          await compact(request, "threshold", Math.min(compactionKeepRecentTokens, Math.max(0, contextWindow - compactionReserveTokens - instructionsTokens - toolsTokens)));
        }

        let emittedOutput = false, compactedOverflow = false;
        let stepUsage: ModelUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
        let prefixCheck: PrefixCacheCheckResult | null = null;
        const forcedResume = step === 0 && resume;
        if (forcedResume) {
          pendingCalls = [{ name: "browser_act", callId: `resume_${assistantMessage.id}`, argumentsJson: JSON.stringify(forcedResume) }];
        }
        while (!forcedResume) {
          const wireItems = prepareWireItems({
            workspaceDir: this.workspaceDir, items, itemMessageIds, imageAttachments, imagesDisabled,
            maxMaterializedImages: (isCacheWarm && !compaction) ? 8 : 3,
          });
          request.items = wireItems;
          const turnStart = currentItem ? items.indexOf(currentItem) : -1;
          request.currentTurnItemStart = turnStart >= 0 ? turnStart : undefined;
          request.messages = modelMessagesFromItems(wireItems);
          const effectiveEffort = reasoningEffortOverride ?? chat?.effort;
          if (effectiveEffort !== undefined) {
            request.reasoningEffort = effectiveEffort;
            request.reasoningSummary = effectiveEffort !== "off";
          }
          if (chat?.slot) chatOptions(chat, session, this.gateway);
          if (reasoningDisabled) {
            request.reasoningEffort = "off";
            request.reasoningSummary = false;
            request.omitReasoningParameters = true;
          }
          const captureWireOnSuccess = opts.traceStore?.getDebugWireCaptureMode() === "24h";
          request.metadata = {
            ...request.metadata,
            compaction,
            ...(captureWireOnSuccess ? { captureWireOnSuccess: true } : {}),
          };
          prefixCheck = this.prefixCacheTracker.checkAndRecord({
            sessionId: session.id,
            roleSlot,
            provider: providerInfo.name,
            model: providerInfo.model,
            instructionsHash: instructionsContentHash,
            toolsHash: toolsDigest,
            windowAnchorMessageId: session.windowAnchorMessageId ?? null,
            compactionCutoffMessageId: checkpoint?.cutoffMessageId ?? null,
            items: wireItems,
          });
          if (opts.traceStore) {
            const manifest = buildContextManifest({
              stepIndex: step + 1,
              session,
              instructions,
              identityHashes,
              compactionCutoffMessageId: checkpoint?.cutoffMessageId ?? null,
              history: manifestHistory,
              excludedMessageCount: manifestExcludedCount,
              excludedReasons,
              items: wireItems,
              currentTurnItemStart: request.currentTurnItemStart ?? null,
              dynamic,
              tools: enabledTools,
              scope,
              dataClass: responseDataClass,
              allowRestricted: allowRestrictedModelEgress === true,
              trustedConversation: opts.trustedConversationEgress === true && scope === "full_trust" && session.kind === "bot",
              segmentedContext: segmentedProjectionMeta,
              precomputedStatic,
            });
            opts.traceStore.recordContextManifest({
              traceId,
              parentSpanId: turnSpanId,
              sessionId: session.id,
              messageId: assistantMessage.id,
              manifest,
              extraSourceRefs: dynamic.sourceRefs,
            });
          }
          try {
            for await (const chunk of streamBoundModel(this.db, this.gateway, withWorkContext(request))) {
              emittedOutput ||= chunk.type === "tool_call" || chunk.type === "completed" || Boolean(chunk.text);
              if (chunk.type === "reasoning_delta") {
                if (!chunk.text) continue;
                const prev = snapshot.reasoningSummary;
                if (!reasoningSecretDetected) {
                  const scanWindow = reasoningScanTail + chunk.text;
                  if (classifyLocalSensitivity(scanWindow).level === "secret") {
                    reasoningSecretDetected = true;
                  } else {
                    reasoningScanTail = scanWindow.length > REASONING_SCAN_OVERLAP_CHARS
                      ? scanWindow.slice(-REASONING_SCAN_OVERLAP_CHARS)
                      : scanWindow;
                  }
                }
                reasoningAccumulated += chunk.text;
                snapshot.reasoningSummary = reasoningSummary() ?? "";
                if (snapshot.reasoningSummary !== "[redacted secret]" || prev !== snapshot.reasoningSummary) {
                  this.emit({ type: "message.reasoning_delta", sessionId: session.id, messageId: assistantMessage.id, delta: snapshot.reasoningSummary === "[redacted secret]" ? snapshot.reasoningSummary : chunk.text });
                }
              } else if (chunk.type === "delta") {
                if (chunk.text) {
                  const sep = needsStepTextSeparator ? stepTextSeparator(accumulated, chunk.text) : "";
                  needsStepTextSeparator = false;
                  stepText += chunk.text; accumulated += sep + chunk.text;
                  this.emit({ type: "message.delta", sessionId: session.id, messageId: assistantMessage.id, delta: sep + chunk.text });
                  const now = Date.now();
                  if (now - lastFlushAt >= STREAM_FLUSH_INTERVAL_MS) { assistantMessage = this.db.updateMessage(assistantMessage.id, { content: accumulated }); lastFlushAt = now; }
                }
              } else if (chunk.type === "completed") {
                if (!stepText && chunk.text) {
                  const sep = needsStepTextSeparator ? stepTextSeparator(accumulated, chunk.text) : "";
                  needsStepTextSeparator = false;
                  stepText = chunk.text; accumulated += sep + chunk.text;
                }
                if (chunk.toolCalls?.length) pendingCalls = chunk.toolCalls;
                if (chunk.finishReason) lastFinishReason = chunk.finishReason;
                stepUsage = chunk.usage;
                aggregateUsage.inputTokens += chunk.usage.inputTokens;
                aggregateUsage.cachedTokens += chunk.usage.cachedTokens;
                aggregateUsage.outputTokens += chunk.usage.outputTokens;
                aggregateUsage.estimatedCostUsd = Number((aggregateUsage.estimatedCostUsd + chunk.usage.estimatedCostUsd).toFixed(6));
                if (chunk.responseId) lastResponseId = chunk.responseId;
              }
            }
            controller.signal.throwIfAborted();
            if (prefixCheck) {
              const relayShardMissSuspected = !providerInfo.isMock
                && prefixCheck.previousItemCount > 0
                && prefixCheck.driftReason === "none"
                && stepUsage.inputTokens >= 1024
                && stepUsage.cachedTokens === 0;
              const cacheHitPct = stepUsage.inputTokens > 0
                ? Number(((stepUsage.cachedTokens / stepUsage.inputTokens) * 100).toFixed(1))
                : null;
              const prefixDiag = {
                ...prefixCheck,
                inputTokens: stepUsage.inputTokens,
                cachedTokens: stepUsage.cachedTokens,
                cacheHitPct,
                relayShardMissSuspected,
              };
              this.db.mergeTurnTraceStepMetadata(assistantMessage.id, step + 1, { prefixCache: prefixDiag });
              opts.traceStore?.startSpan({
                traceId,
                parentSpanId: turnSpanId,
                kind: "cache_prefix",
                name: `cache.prefix_check.step_${step + 1}`,
                status: "ok",
                endedAt: new Date().toISOString(),
                sessionId: session.id,
                messageId: assistantMessage.id,
                summary: { stepIndex: step + 1, ...prefixDiag },
              });
            }
            break;
          } catch (error) {
            if (emittedOutput || controller.signal.aborted) throw error;
            if (!imagesDisabled && request.messages.some((m) => m.images?.length) && isImageInputRejectionError(error)) {
              imagesDisabled = true;
              this.db.appendAuditEvent({ eventType: "runtime.images_stripped_fallback", sessionId: session.id, actor: "agent", dataClass: responseDataClass, payload: { messageId: assistantMessage.id, stepIndex: step + 1 } });
              opts.traceStore?.startSpan({
                traceId,
                parentSpanId: turnSpanId,
                kind: "model_fallback",
                name: "turn.model_fallback.images_stripped",
                status: "ok",
                endedAt: new Date().toISOString(),
                sessionId: session.id,
                messageId: assistantMessage.id,
                summary: { stepIndex: step + 1, reason: "images_stripped_fallback" },
              });
              continue;
            }
            const currentEffort = reasoningEffortOverride ?? chat?.effort ?? providerInfo.reasoningEffort;
            if (!reasoningDisabled && currentEffort !== undefined && isReasoningRejection(error)) {
              const stepped = reasoningStepDownCount < 2 ? stepDownReasoningEffort(currentEffort) : "omit";
              if (stepped === "omit") {
                reasoningDisabled = true;
                reasoningEffortOverride = undefined;
              } else {
                reasoningStepDownCount += 1;
                reasoningEffortOverride = stepped;
              }
              this.db.appendAuditEvent({
                eventType: "runtime.reasoning_effort_fallback",
                sessionId: session.id,
                actor: "agent",
                dataClass: responseDataClass,
                payload: { messageId: assistantMessage.id, stepIndex: step + 1, from: currentEffort, to: stepped },
              });
              opts.traceStore?.startSpan({
                traceId,
                parentSpanId: turnSpanId,
                kind: "model_fallback",
                name: "turn.model_fallback.reasoning_effort",
                status: "ok",
                endedAt: new Date().toISOString(),
                sessionId: session.id,
                messageId: assistantMessage.id,
                summary: { stepIndex: step + 1, reason: "reasoning_effort_fallback", from: currentEffort, to: stepped },
              });
              continue;
            }
            if (compactedOverflow || !isContextOverflowError(error) || !await compact(request, "overflow", Math.max(512, Math.floor(compactionKeepRecentTokens / 2)))) throw error;
            compactedOverflow = true;
          }
        }

        lastPendingCallsCount = pendingCalls.length;
        exhaustedSteps = step + 1 === effectiveMaxSteps && pendingCalls.length > 0;
        if (pendingCalls.length === 0 || !opts.toolGateway) {
          if (step + 1 < effectiveMaxSteps && drainSteers(stepText)) continue;
          break;
        }
        const beforeTools = executedTools.length;
        const isTrigger = session.kind === "bot" && !isSystemSyntheticMessage(userMessage)
          && userMessage.metadata.userAuthored !== false && !userMessage.metadata.untrustedToolResult;
        await executeToolBatch({
          turnSource: Object.freeze({
            triggerUserMessageId: isTrigger ? userMessage.id : null,
            steeredUserMessageIds: Object.freeze(drainedSteerMessages.filter((m) => !isSystemSyntheticMessage(m)).map((m) => m.id)),
            callerScope: scope,
          }),
          db: this.db, toolGateway: opts.toolGateway, rwLock, session, assistantMessageId: assistantMessage.id,
          userDataClass: userMessage.dataClass, contextDataClasses, responseDataClass, scope, pendingCalls, usedCallIds,
          stepIndex: step + 1, effectiveMaxSteps, startedAt, aggregateUsage, getBudgetSummary: opts.getBudgetSummary,
          interactive: session.kind === "bot", signal: controller.signal, emit: (e) => this.emit(e), items, executedTools, turnApprovals, turnToolTrace,
          traceStore: opts.traceStore, traceId, parentSpanId: turnSpanId,
          assistantStepText: stepText, stepTextEnd: accumulated.length, toolCallRepeatCounts,
        });
        if (accumulated.length > 0) needsStepTextSeparator = true;
        const nextDc = resolveEffectiveDataClass([responseDataClass, ...executedTools.slice(beforeTools).map((e) => e.dataClass)]) as StoredDataClass;
        if (nextDc !== responseDataClass) {
          responseDataClass = nextDc;
          contextDataClasses.push(nextDc);
          assistantMessage = this.db.updateMessage(assistantMessage.id, { dataClass: responseDataClass });
        }
        handedOff = executedTools.slice(beforeTools).some(e => e.toolName === "browser_read" && e.status === "completed" && (e.result as { handedOff?: boolean })?.handedOff === true);
        const stepHaltedForApprovalOrUnknown = executedTools.slice(beforeTools).some(
          (e) => e.status === "awaiting_approval" || e.status === "unknown",
        );
        if (forcedResume && forcedResume.intent !== "observe") {
          const execution = executedTools[beforeTools];
          const result = execution?.result as { evidence?: { clicked: string } } | undefined;
          if (execution?.status === "completed" && result?.evidence) accumulated = `已点击 ${result.evidence.clicked}，重新读取快照确认页面已变化。`;
          else if (execution?.status === "failed" || execution?.status === "rejected") accumulated = execution.errorText || "未能完成浏览器恢复。";
          exhaustedSteps = false;
          break;
        }
        if (handedOff || stepHaltedForApprovalOrUnknown) {
          exhaustedSteps = false;
          break;
        }
        if (step + 1 < effectiveMaxSteps) drainSteers();
      }

      // P0-4: Graceful step-limit final synthesis — never discard multi-step tool evidence with a blank cutoff!
      let synthesizedOnStepLimit = false;
      if (exhaustedSteps && !controller.signal.aborted && (accumulated.trim().length === 0 || needsStepTextSeparator)) {
        const synthSpanId = opts.traceStore ? newSpanId() : null;
        const synthStartedMs = Date.now();
        if (synthSpanId) {
          opts.traceStore?.startSpan({
            spanId: synthSpanId,
            traceId,
            parentSpanId: turnSpanId,
            kind: "step_limit_synthesis",
            name: "turn.step_limit_synthesis",
            status: "running",
            sessionId: session.id,
            messageId: assistantMessage.id,
            summary: { effectiveMaxSteps, executedToolCount: executedTools.length },
          });
        }
        try {
          const synthNote: ModelConversationItem = {
            type: "message",
            role: "user",
            content: `[SYSTEM NOTICE — STEP LIMIT REACHED]\n已达到本轮工具调用步数上限（${effectiveMaxSteps} 步），禁止继续调用工具。请立即基于上方已获取的工具执行结果，直接、简洁地向用户给出：1) 已查明的核心结论与关键证据；2) 尚未完成或未核实的部分；3) 建议的下一步。`,
            dataClass: responseDataClass,
          };
          const synthBaseItems = [...items, synthNote];
          const synthWireItems = prepareWireItems({
            workspaceDir: this.workspaceDir,
            items: synthBaseItems,
            itemMessageIds,
            imageAttachments,
            imagesDisabled,
            maxMaterializedImages: (isCacheWarm && !compaction) ? 8 : 3,
          });
          const effectiveEffort = reasoningEffortOverride ?? chat?.effort;
          const synthRequest: ModelStreamRequest = {
            sessionId: session.id,
            messageId: assistantMessage.id,
            traceId,
            spanId: turnSpanId,
            identityHashes,
            roleSlot,
            taskKind,
            stepIndex: effectiveMaxSteps + 1, resolvedModel, projectionIdentity, allowCrossProviderRestricted,
            recalledMemoryIds: dynamic.recalledMemoryIds,
            contextDataClasses,
            instructions,
            messages: modelMessagesFromItems(synthWireItems),
            queryPreview: userMessage.content,
            items: synthWireItems,
            currentTurnItemStart: currentItem ? Math.max(0, synthBaseItems.indexOf(currentItem)) : undefined,
            tools: undefined,
            maxOutputTokens,
            allowRestrictedModelEgress,
            ...(reasoningDisabled
              ? { reasoningEffort: "off" as const, reasoningSummary: false, omitReasoningParameters: true }
              : effectiveEffort !== undefined
                ? { reasoningEffort: effectiveEffort, reasoningSummary: effectiveEffort !== "off" }
                : {}),
            metadata: {
              trustedConversation: opts.trustedConversationEgress === true && scope === "full_trust" && session.kind === "bot",
              stepLimitSynthesis: true,
            },
            signal: controller.signal,
          };
          let synthText = "";
          for await (const chunk of streamBoundModel(this.db, this.gateway, withWorkContext(synthRequest))) {
            if (chunk.type === "delta" && chunk.text) {
              const sep = needsStepTextSeparator ? stepTextSeparator(accumulated, chunk.text) : "";
              needsStepTextSeparator = false;
              synthText += chunk.text;
              accumulated += sep + chunk.text;
              this.emit({ type: "message.delta", sessionId: session.id, messageId: assistantMessage.id, delta: sep + chunk.text });
              const now = Date.now();
              if (now - lastFlushAt >= STREAM_FLUSH_INTERVAL_MS) {
                assistantMessage = this.db.updateMessage(assistantMessage.id, { content: accumulated });
                lastFlushAt = now;
              }
            } else if (chunk.type === "completed") {
              if (!synthText && chunk.text) {
                const sep = needsStepTextSeparator ? stepTextSeparator(accumulated, chunk.text) : "";
                needsStepTextSeparator = false;
                synthText = chunk.text;
                accumulated += sep + chunk.text;
                this.emit({ type: "message.delta", sessionId: session.id, messageId: assistantMessage.id, delta: sep + chunk.text });
              }
              if (chunk.finishReason) lastFinishReason = chunk.finishReason;
              aggregateUsage.inputTokens += chunk.usage.inputTokens;
              aggregateUsage.cachedTokens += chunk.usage.cachedTokens;
              aggregateUsage.outputTokens += chunk.usage.outputTokens;
              aggregateUsage.estimatedCostUsd = Number((aggregateUsage.estimatedCostUsd + chunk.usage.estimatedCostUsd).toFixed(6));
              if (chunk.responseId) lastResponseId = chunk.responseId;
            }
          }
          synthesizedOnStepLimit = synthText.trim().length > 0;
          if (synthSpanId) {
            opts.traceStore?.finishSpan({
              spanId: synthSpanId,
              traceId,
              status: "ok",
              summaryPatch: { synthesized: synthesizedOnStepLimit, synthChars: synthText.length, durationMs: Date.now() - synthStartedMs },
            });
          }
        } catch (synthErr) {
          if (controller.signal.aborted || (synthErr instanceof Error && synthErr.name === "AbortError")) throw synthErr;
          if (synthSpanId) {
            opts.traceStore?.finishSpan({
              spanId: synthSpanId,
              traceId,
              status: "error",
              errorCode: "step_limit_synthesis_failed",
              errorClass: synthErr instanceof Error ? synthErr.name : "Error",
              summaryPatch: { error: (synthErr instanceof Error ? synthErr.message : String(synthErr)).slice(0, 240), durationMs: Date.now() - synthStartedMs },
            });
          }
        }
      }

      const truncated = lastPendingCallsCount === 0 && isTruncatedFinishReason(lastFinishReason);
      this.db.updateSessionToolClearState(session.id, { lastModelCallAt: new Date().toISOString() });
      const factCard = buildToolFactCard(executedTools);
      if (exhaustedSteps) {
        const limitNotice = synthesizedOnStepLimit
          ? `（注：已达到本轮操作步数上限 ${effectiveMaxSteps} 步；以上为基于已收集证据的阶段性结论，如需继续排查可直接让我接着查。）`
          : `已达到本轮操作步数上限（${effectiveMaxSteps} 步），任务尚未完成。进度已保存，可以继续。`;
        accumulated += `${accumulated ? "\n\n" : ""}${limitNotice}`;
        if (factCard?.status === "completed") factCard.status = "paused";
      }
      const handOffNotice = handedOff ? formatBrowserHandOffNotice(executedTools, accumulated) : "";
      if (handedOff && handOffNotice) {
        if (accumulated.trim().length > 0) {
          const appended = `\n\n${handOffNotice}`;
          accumulated += appended;
          this.emit({ type: "message.delta", sessionId: session.id, messageId: assistantMessage.id, delta: appended });
        } else {
          accumulated = "";
        }
      }
      const toolSummary = !factCard ? ""
        : factCard.unknownCount > 0 ? "外部操作结果未知，请先核实，不要重复执行。"
        : handedOff ? handOffNotice
        : factCard.pendingCount > 0 ? "请核对审批卡。选择「批准并继续」后，我会根据执行结果接着处理。"
        : factCard.failedCount > 0 ? `刚才有 ${factCard.failedCount} 步工具执行失败了，你可以看下报错详情，或者告诉我怎么调整。`
        : "这几步操作已经跑完了。";
      const untrustedTurn = Boolean(opts.toolGateway?.isUntrustedTurn(session.id, assistantMessage.id));
      const finalAssistantContent = accumulated || toolSummary;
      const memoryRefs: MemoryReference[] = [];
      const memoryUpdates = new Map<string, MemoryUpdate>();
      if (session.kind === "bot" && session.isPrimary && session.channel !== "web_sidechat" && opts.resolveMemoryReference) {
        for (const id of receiptIds) {
          const ref = opts.resolveMemoryReference(id);
          if (ref) memoryRefs.push({ itemId: id, kind: ref.kind, version: ref.version });
        }
        for (const tool of executedTools) {
          if (tool.status !== "completed" || tool.dataClass === "restricted" || userMessage.dataClass === "restricted") continue;
          const result = tool.result as { memory?: { id?: string }; ruleId?: string; unchanged?: boolean; syncPending?: boolean; version?: number } | null;
          const id = tool.toolName === "memory_write" ? result?.memory?.id : tool.toolName === "rule_write" ? result?.ruleId : null;
          if (!id || result?.unchanged || result?.syncPending) continue;
          const ref = opts.resolveMemoryReference(id);
          if (!ref || !ref.sourceRefs.includes("message:" + assistantMessage.id)) continue;
          if (result?.version !== undefined && String(result.version) !== ref.version) continue;
          const version = Number(ref.version);
          memoryUpdates.set(id, {
            itemId: id, kind: ref.kind, version: ref.version, sourceMessageId: userMessage.id,
            operation: version > 1 ? "updated" : "created",
            ...(version > 1 ? { previousVersion: String(version - 1) } : {}),
          });
        }
      }
      const cardRecords = session.kind === "bot"
        ? initInlineCardRecords(assistantMessage.id, finalAssistantContent, lastFinishReason)
        : undefined;
      assistantMessage = this.db.updateMessage(assistantMessage.id, {
        content: finalAssistantContent,
        status: "committed",
        metadata: {
          traceId, _trace: turnCarrier,
          ...(memoryRefs.length ? { memoryRefs } : {}),
          ...(memoryUpdates.size ? { memoryUpdates: [...memoryUpdates.values()] } : {}),
          ...(exhaustedSteps ? { stepLimitReached: true } : {}),
          ...(truncated ? { truncated: true, finishReason: lastFinishReason } : {}),
          ...(untrustedTurn ? { untrustedTurn: true } : {}),
          ...(userMessage.metadata.systemDiagnostic === true ? { systemDiagnostic: true, learningEligible: false } : {}),
          ...(cardRecords ? { cardRecords } : {}),
          usage: aggregateUsage, responseId: lastResponseId, factCard: factCard ?? null,
          toolExecutionIds: executedTools.map((e) => e.id), inlineApprovals: turnApprovals,
          toolTrace: turnToolTrace.length ? turnToolTrace : undefined, reasoningSummary: reasoningSummary(), taskKind,
        },
      });

      // LLM-driven Turn Learning Producer (Zero regex/keyword semantic gating!):
      // UX6: The primary `userMessage` was authored BEFORE any untrusted tool ran, so it remains eligible
      // as user-authored evidence while the assistant reply (`untrustedTurn: true`) and web outputs are
      // strictly excluded from the learning packet! Mid-turn steers remain blocked on untrusted turns.
      const autoLearningEnabled = this.db.getState("auto_learning_enabled") !== "false";
      const isSideChat = session.channel === "web_sidechat";
      const turnVisibility = isSideChat
        ? { kind: "side_chat" as const, id: session.id }
        : session.projectId ? { kind: "project" as const, id: session.projectId } : { kind: "global" as const };
      const learningCandidates = [userMessage, ...drainedSteerMessages];
      for (let i = 0; i < learningCandidates.length; i += 1) {
        let candidateMsg = learningCandidates[i]!;
        const blockedByUntrusted = untrustedTurn && i > 0;
        const lowSignalAck = !candidateMsg.metadata.images?.length && isLowSignalAckForLearning(candidateMsg.content);
        const eligible = session.kind === "bot"
          && !blockedByUntrusted
          && autoLearningEnabled
          && candidateMsg.metadata.learningEligible !== false
          && isMessageStructurallyEligibleForLearning(candidateMsg)
          && !lowSignalAck;
        if (session.kind === "bot" && blockedByUntrusted && candidateMsg.metadata.learningEligible !== false) {
          candidateMsg = this.db.updateMessage(candidateMsg.id, { metadata: { learningEligible: false } });
        }
        if (eligible) {
          this.db.enqueueLearningEvent({
            eventType: "turn_learning_extract",
            idempotencyKey: `turn_learn:${candidateMsg.id}`,
            sessionId: session.id,
            visibility: turnVisibility,
            sourceRefs: [`message:${candidateMsg.id}`],
            payload: {
              userMessageId: candidateMsg.id,
              projectId: session.projectId ?? null,
              taskKind: session.taskKind ?? null,
              origin: "user",
              requiresModel: true,
              _trace: turnCarrier,
              ...(untrustedTurn ? { excludeUntrustedAssistantReply: true } : {}),
            },
            pinnedProvider: providerInfo.name,
            pinnedModel: providerInfo.model,
            pinnedSlot: roleSlot,
          });
        }
      }

      this.emit({ type: "message.completed", sessionId: session.id, message: assistantMessage, usage: aggregateUsage });

      const completedEvent = { session, userMessage, assistantMessage, toolExecutions: executedTools };
      for (const hook of [opts.lifecycleHooks?.onTurnCompleted, opts.onTurnCompleted]) {
        if (hook) { try { hook(completedEvent); } catch { /* Post-turn hook never fails committed turn. */ } }
      }
      if (!this.pendingSteers.get(session.id)?.length && opts.lifecycleHooks?.onIdle) {
        try { opts.lifecycleHooks.onIdle(session); } catch { /* Idle hook never fails committed turn. */ }
      }
      opts.traceStore?.finishSpan({
        spanId: turnSpanId,
        traceId,
        status: "ok",
        summaryPatch: {
          assistantMessageId: assistantMessage.id,
          toolCount: executedTools.length,
          approvalCount: turnApprovals.length,
          exhaustedSteps,
          truncated,
          finishReason: lastFinishReason ?? null,
          usage: aggregateUsage,
        },
      });
      for (const appr of turnApprovals) {
        opts.traceStore?.addRef(traceId, turnSpanId, "approval", appr.id);
        const latestAppr = opts.toolGateway?.ledger.getApproval(appr.id) ?? appr;
        if (!latestAppr.details._trace) {
          opts.toolGateway?.ledger.updateApprovalDetails(appr.id, { ...latestAppr.details, _trace: turnCarrier });
        }
      }
      opts.traceStore?.finishRun(traceId, "ok");
      opts.traceStore?.flush();
      return { assistantMessage, toolExecutions: executedTools, factCard, usage: aggregateUsage, aborted: false, exhaustedSteps, truncated, finishReason: lastFinishReason, traceId };
    } catch (err) {
      const isAbort = controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
      const factCard = buildToolFactCard(executedTools);
      if (isAbort) {
        assistantMessage = this.db.updateMessage(assistantMessage.id, {
          content: accumulated, status: "interrupted",
          metadata: { traceId, _trace: turnCarrier, interruptedReason: controller.signal.reason?.message === "Model authorization revoked." ? "model_authorization_revoked" : "user_aborted", partialChars: accumulated.length, inlineApprovals: turnApprovals, toolTrace: turnToolTrace.length ? turnToolTrace : undefined, reasoningSummary: reasoningSummary(), factCard: factCard ?? null, taskKind },
        });
        this.emit({ type: "message.interrupted", sessionId: session.id, message: assistantMessage, reason: "user_aborted" });
        opts.traceStore?.finishSpan({ spanId: turnSpanId, traceId, status: "aborted", errorCode: "user_aborted", summaryPatch: { assistantMessageId: assistantMessage.id, partialChars: accumulated.length } });
        opts.traceStore?.finishRun(traceId, "aborted");
        opts.traceStore?.flush();
        return { assistantMessage, toolExecutions: executedTools, factCard, aborted: true, traceId };
      }
      const errorText = formatHonestError(err);
      const errCode = err instanceof EgressBlockedError || err instanceof BudgetExceededError ? err.code : "MODEL_ERROR";
      assistantMessage = this.db.updateMessage(assistantMessage.id, {
        content: accumulated ? `${accumulated}\n\n[错误] ${errorText}` : `[错误] ${errorText}`, status: "error",
        metadata: { traceId, _trace: turnCarrier, systemError: true, partialContent: accumulated || null, errorCode: errCode, errorMessage: errorText, inlineApprovals: turnApprovals, toolTrace: turnToolTrace.length ? turnToolTrace : undefined, reasoningSummary: reasoningSummary(), factCard: factCard ?? null, taskKind },
      });
      this.emit({ type: "message.error", sessionId: session.id, message: assistantMessage, error: errorText });
      opts.traceStore?.finishSpan({
        spanId: turnSpanId,
        traceId,
        status: "error",
        errorCode: errCode,
        errorClass: err instanceof Error ? err.name : "UnknownError",
        summaryPatch: { assistantMessageId: assistantMessage.id, errorMessage: errorText.slice(0, 400) },
      });
      opts.traceStore?.finishRun(traceId, "error");
      opts.traceStore?.flush();
      return { assistantMessage, toolExecutions: executedTools, factCard, aborted: false, error: errorText, traceId };
    } finally {
      // A failed message update must not leave detached local outputs.
      if (assistantMessage.status === "streaming") {
        for (const trace of turnToolTrace) {
          if (trace.replayId) removeToolReplay(this.db.dataDir, trace.replayId);
        }
      }
      opts.toolGateway?.clearTurn(session.id, assistantMessage.id);
      if (assistantMessage.status !== "committed") opts.toolGateway?.clearTurn(session.id);
      if (this.activeControllers.get(session.id) === controller) {
        this.activePresets.delete(session.id);
        this.activeControllers.delete(session.id); this.activeTraceIds.delete(session.id); this.activeSnapshots.delete(session.id);
        const lateSteers = this.pendingSteers.get(session.id);
        this.pendingSteers.delete(session.id);
        if (assistantMessage.status === "committed" && !controller.signal.aborted && lateSteers) {
          for (const { message, allowRestrictedModelEgress: allowed } of lateSteers) this.queueTurn(session, message, allowed).catch(() => undefined);
        }
      }
    }
  }
}
