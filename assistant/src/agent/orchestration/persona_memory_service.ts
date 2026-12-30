import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern, type KernelGateway } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { MessageRecord, PersonaCard, RuntimeEvent, SessionRecord, SideChatSpec } from "../../types.ts";
import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import type { AssistantRuntime } from "../core/turn_loop.ts";
import {
  computeBindingScope,
  containsSecrecyRequest,
  extractDirectPersonaMemory,
  extractGroupPersonaMemory,
  type DistillationTurn,
} from "../execution/persona_memory_model.ts";
import {
  computePersonaMemoryBudgetTokens,
  projectPersonaMemoryForPrompt,
} from "../execution/persona_memory_prompt.ts";
import {
  PersonaMemoryCorruptError,
  PersonaMemoryStore,
  type PersonaMemoryDomain,
  type PersonaMemoryEntry,
  type PersonaMemorySource,
  type PersonaMemoryView,
  type PersonaMemoryPatch,
} from "../execution/persona_memory_store.ts";
import { checkBinding, referencedPersonas } from "../execution/side_chat_model.ts";

export interface PersonaMemoryServiceOptions {
  disableBackgroundTimers?: boolean;
  idleDebounceMs?: number;
  singleTurnCompensateMs?: number;
  turnThreshold?: number;
  minIntervalMs?: number;
  allowMockCloudDistill?: boolean;
}

interface DirtyEntry {
  token: number;
  nextDueAt: number;
  userTurns: number;
  lastRunAt: number;
  cooldownUntil: number;
}

interface ActiveJob {
  sessionId: string;
  domain: PersonaMemoryDomain;
  personaIds: ReadonlySet<string>;
  controller: AbortController;
  promise: Promise<void>;
}

const DEFAULT_IDLE_DEBOUNCE_MS = 90_000;
const DEFAULT_SINGLE_TURN_COMPENSATE_MS = 10 * 60_000;
const DEFAULT_TURN_THRESHOLD = 6;
const DEFAULT_MIN_INTERVAL_MS = 5 * 60_000;
const SWEEP_INTERVAL_MS = 5_000;
const SLEEP_GAP_THRESHOLD_MS = 60_000;
const CLOUD_TIMEOUT_MS = 20_000;
const LOCAL_TIMEOUT_MS = 45_000;

function isControlOrSystemMessage(msg: MessageRecord): boolean {
  return msg.metadata.systemContinuation === true
    || msg.metadata.untrustedToolResult === true
    || (msg.role === "user" && msg.metadata.userAuthored !== true && /^\[系统通知：/.test(msg.content.trim()));
}

function isMessageSecret(msg: MessageRecord): boolean {
  return classifyLocalSensitivity(msg.content).level === "secret" || detectInlineSecretPattern([msg.content]);
}

function eligiblePersonaIdsForSpec(spec: SideChatSpec): string[] {
  if (spec.mode === "chat_only" && spec.personaId) return [spec.personaId];
  if (spec.mode === "group_chat" && spec.participantPersonaIds?.length) return [...spec.participantPersonaIds];
  return [];
}

function domainForSpec(spec: SideChatSpec): PersonaMemoryDomain {
  return spec.privacyMode === "local_only" ? "local_only" : "standard";
}

export class PersonaMemoryService {
  readonly store: PersonaMemoryStore;
  private readonly dirty = new Map<string, DirtyEntry>();
  private readonly lastRunAtBySession = new Map<string, number>();
  private readonly activeRelayIdBySession = new Map<string, string>();
  private readonly hasUnprocessedUserTurn = new Set<string>();
  private readonly deletingSessions = new Set<string>();
  private readonly deletingPersonas = new Set<string>();
  private activeJob: ActiveJob | null = null;
  private serviceEpoch = 1;
  private dirtySeq = 0;
  private disposed = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private lastTickAt = Date.now();
  private readonly unsubscribe: () => void;

  private readonly idleDebounceMs: number;
  private readonly singleTurnCompensateMs: number;
  private readonly turnThreshold: number;
  private readonly minIntervalMs: number;
  private readonly allowMockCloudDistill: boolean;

  constructor(
    private readonly db: KernelDatabase,
    private readonly gateway: KernelGateway,
    private readonly runtime: AssistantRuntime,
    options: PersonaMemoryServiceOptions = {},
  ) {
    this.store = new PersonaMemoryStore(db);
    this.idleDebounceMs = options.idleDebounceMs ?? DEFAULT_IDLE_DEBOUNCE_MS;
    this.singleTurnCompensateMs = options.singleTurnCompensateMs ?? DEFAULT_SINGLE_TURN_COMPENSATE_MS;
    this.turnThreshold = options.turnThreshold ?? DEFAULT_TURN_THRESHOLD;
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    this.allowMockCloudDistill = options.allowMockCloudDistill ?? false;

    this.unsubscribe = this.runtime.subscribe((event) => this.handleEvent(event));

    if (!options.disableBackgroundTimers) {
      this.sweepTimer = setInterval(() => {
        void this.tick();
      }, SWEEP_INTERVAL_MS);
      this.sweepTimer.unref?.();
    }
  }

  public readMemoryForPrompt(params: {
    personaId: string;
    session: SessionRecord;
    spec: SideChatSpec;
    windowTokens: number;
    baseInstructionTokens: number;
    maxOutputTokens: number;
    reservedHistoryTokens: number;
  }): string {
    if (this.disposed || this.db.getState("restore_paused") === "true") return "";
    if (params.spec.mode !== "chat_only" && params.spec.mode !== "group_chat") return "";
    let restoring = false;
    try { restoring = this.store.isRestoring(); }
    catch { return ""; }
    if (restoring) return "";
    const domain = domainForSpec(params.spec);
    const currentBindingScope = computeBindingScope(params.spec);
    let doc;
    try { doc = this.store.read(domain, params.personaId); }
    catch (err) {
      if (err instanceof PersonaMemoryCorruptError) return "";
      throw err;
    }
    if (!doc) return "";

    const maxTokens = computePersonaMemoryBudgetTokens({
      windowTokens: params.windowTokens,
      baseInstructionTokens: params.baseInstructionTokens,
      maxOutputTokens: params.maxOutputTokens,
      reservedHistoryTokens: params.reservedHistoryTokens,
    });
    if (maxTokens <= 0) return "";

    // Batch-verify only referenced message IDs per source session (avoids O(N) full-session scans on long histories).
    const refsBySource = new Map<string, Set<string>>();
    for (const entry of doc.entries) {
      let set = refsBySource.get(entry.source);
      if (!set) { set = new Set<string>(); refsBySource.set(entry.source, set); }
      for (const id of entry.refs) set.add(id);
      set.add(entry.batchRange[0]);
      set.add(entry.batchRange[1]);
    }
    const sessionLiveCache = new Map<string, { ok: boolean; validMsgIds: Set<string> }>();
    const checkSourceLive = (src: PersonaMemorySource): { ok: boolean; validMsgIds: Set<string> } => {
      const cached = sessionLiveCache.get(src.sessionId);
      if (cached) return cached;
      const srcSession = this.db.getSession(src.sessionId);
      const srcPolicy = resolveSideChatCapabilities(srcSession);
      const srcSpec = srcPolicy.spec;
      if (
        !srcSession
        || srcSession.status !== "active"
        || srcPolicy.corrupt
        || !srcSpec
        || domainForSpec(srcSpec) !== domain
        || !eligiblePersonaIdsForSpec(srcSpec).includes(params.personaId)
        || computeBindingScope(srcSpec) !== currentBindingScope
      ) {
        const res = { ok: false, validMsgIds: new Set<string>() };
        sessionLiveCache.set(src.sessionId, res);
        return res;
      }
      const wanted = Array.from(refsBySource.get(src.sessionId) ?? []);
      const validMsgIds = new Set<string>();
      if (wanted.length > 0) {
        const ph = wanted.map(() => "?").join(", ");
        const rows = this.db.raw.query<{ id: string; content: string; status: string; metadata_json: string }, string[]>(
          `SELECT id, content, status, metadata_json FROM messages WHERE session_id = ? AND id IN (${ph})`,
        ).all(src.sessionId, ...wanted);
        for (const row of rows) {
          if (row.status !== "committed") continue;
          let meta: Record<string, unknown>;
          try { meta = JSON.parse(row.metadata_json) as Record<string, unknown>; }
          catch { continue; }
          if (meta.superseded === true) continue;
          if (classifyLocalSensitivity(row.content).level === "secret" || detectInlineSecretPattern([row.content])) continue;
          validMsgIds.add(row.id);
        }
      }
      const res = { ok: true, validMsgIds };
      sessionLiveCache.set(src.sessionId, res);
      return res;
    };

    return projectPersonaMemoryForPrompt({
      doc,
      currentSessionId: params.session.id,
      mode: params.spec.mode,
      currentBindingScope,
      maxTokens,
      allowCrossSessionMemory: params.spec.allowCrossSessionPersonaMemory !== false,
      isEntryLive: (src: PersonaMemorySource, entry: PersonaMemoryEntry) => {
        const state = checkSourceLive(src);
        if (!state.ok) return false;
        if (!state.validMsgIds.has(entry.batchRange[0]) || !state.validMsgIds.has(entry.batchRange[1])) return false;
        return entry.refs.every((id) => state.validMsgIds.has(id));
      },
    });
  }

  public getView(domain: PersonaMemoryDomain, personaId: string): PersonaMemoryView {
    return this.store.getView(domain, personaId);
  }

  public changeEntry(domain: PersonaMemoryDomain, personaId: string, id: string, patch: PersonaMemoryPatch | null, token: string) {
    const view = patch
      ? this.store.patchEntry(personaId, domain, id, patch, token)
      : this.store.deleteEntry(personaId, domain, id, token);
    // The synchronous mutation rotates generation before an aborted model can resume.
    if (view && this.activeJob?.domain === domain && this.activeJob.personaIds.has(personaId)) {
      this.activeJob.controller.abort("memory_changed");
    }
    return view;
  }

  public async clearPersonaMemory(
    domain: PersonaMemoryDomain,
    personaId: string,
    expectedVersionToken?: string,
  ): Promise<{ cleared: true; privacyMode: PersonaMemoryDomain; versionToken: string }> {
    // Validate version token & rotate generation SYNCHRONOUSLY first (never abort active jobs on stale If-Match,
    // and never open an async window where force-delete could interleave with clearDomain!).
    const result = this.store.clearDomain(domain, personaId, expectedVersionToken);
    if (this.activeJob && this.activeJob.domain === domain && this.activeJob.personaIds.has(personaId)) {
      this.activeJob.controller.abort("memory_cleared");
    }
    for (const sid of [...this.dirty.keys()]) {
      const spec = resolveSideChatCapabilities(this.db.getSession(sid)).spec;
      if (!spec || domainForSpec(spec) !== domain) continue;
      if (spec.mode === "chat_only" && spec.personaId === personaId) this.dirty.delete(sid);
    }
    return result;
  }

  public onMessagesSupersededSync(sessionId: string, supersededIds: readonly string[]): void {
    if (supersededIds.length === 0) return;
    this.dirty.delete(sessionId);
    if (this.activeJob?.sessionId === sessionId) {
      this.activeJob.controller.abort("messages_superseded");
    }
    const session = this.db.getSession(sessionId);
    const policy = resolveSideChatCapabilities(session);
    if (!session || policy.corrupt || !policy.spec) return;
    const personaIds = eligiblePersonaIdsForSpec(policy.spec);
    if (personaIds.length === 0) return;
    const domain = domainForSpec(policy.spec);
    const supSet = new Set(supersededIds);
    const allMsgs = this.db.listMessages(sessionId, { includeSuperseded: true });
    const allOrderedIndex = new Map<string, number>();
    allMsgs.forEach((m, i) => allOrderedIndex.set(m.id, i));
    const earliestSupersededIndex = allMsgs.findIndex((m) => supSet.has(m.id));
    const surviving = allMsgs.filter((m) => m.metadata.superseded !== true && !supSet.has(m.id));
    const survivingIds = new Set(surviving.map((m) => m.id));

    // Rewind cursor strictly BEFORE the complete user turn containing the earliest superseded message!
    let turnStartIdx = earliestSupersededIndex;
    while (turnStartIdx > 0 && allMsgs[turnStartIdx]!.role !== "user") {
      turnStartIdx -= 1;
    }
    let fallbackCursorId: string | null = null;
    if (turnStartIdx > 0) {
      for (let i = turnStartIdx - 1; i >= 0; i -= 1) {
        const m = allMsgs[i]!;
        if (m.status === "committed" && survivingIds.has(m.id)) {
          fallbackCursorId = m.id;
          break;
        }
      }
    }
    for (const personaId of personaIds) {
      // Also guard against fallbackCursorId falling BEFORE firstEligibleId (if so, cursorId resets to null so firstEligibleId is included).
      let effectiveFallback = fallbackCursorId;
      try {
        const existingDoc = this.store.read(domain, personaId);
        const existingSrc = existingDoc?.sources.find((s) => s.sessionId === sessionId);
        if (existingSrc && effectiveFallback) {
          const firstIdx = allOrderedIndex.get(existingSrc.firstEligibleId);
          const fbIdx = allOrderedIndex.get(effectiveFallback);
          if (firstIdx !== undefined && fbIdx !== undefined && fbIdx < firstIdx) {
            effectiveFallback = null;
          }
        }
      } catch {
        continue;
      }
      this.store.revokeSupersededMessages({
        domain,
        personaId,
        sessionId,
        supersededIds: supSet,
        fallbackCursorId: effectiveFallback,
        survivingOrderedIds: survivingIds,
        allOrderedIndex,
        earliestSupersededIndex,
      });
    }
  }

  public async onMessagesSuperseded(sessionId: string, supersededIds: readonly string[]): Promise<void> {
    if (supersededIds.length === 0) return;
    if (this.activeJob?.sessionId === sessionId) {
      this.activeJob.controller.abort("messages_superseded");
      await this.activeJob.promise.catch(() => undefined);
    }
    this.onMessagesSupersededSync(sessionId, supersededIds);
  }

  public onSessionDeleting(sessionId: string): Promise<void> | undefined {
    this.deletingSessions.add(sessionId);
    this.dirty.delete(sessionId);
    this.lastRunAtBySession.delete(sessionId);
    const revoke = () => {
      try {
        const session = this.db.getSession(sessionId);
        const policy = resolveSideChatCapabilities(session);
        if (session && !policy.corrupt && policy.spec) {
          const domain = domainForSpec(policy.spec);
          for (const personaId of eligiblePersonaIdsForSpec(policy.spec)) {
            this.store.revokeSession(domain, personaId, sessionId);
          }
        } else {
          for (const domain of ["standard", "local_only"] as const) {
            for (const personaId of this.store.listPersonaIds(domain)) {
              this.store.revokeSession(domain, personaId, sessionId);
            }
          }
        }
      } catch (err) {
        this.deletingSessions.delete(sessionId);
        throw err;
      }
    };
    if (this.activeJob?.sessionId === sessionId) {
      this.activeJob.controller.abort("session_deleting");
      return this.activeJob.promise.catch(() => undefined).then(() => revoke());
    }
    revoke();
    return undefined;
  }

  public onSessionDeleted(sessionId: string): void {
    this.deletingSessions.delete(sessionId);
    this.dirty.delete(sessionId);
    this.lastRunAtBySession.delete(sessionId);
  }

  public onPersonaDeletingSync(personaId: string): void {
    this.deletingPersonas.add(personaId);
    try {
      if (this.activeJob?.personaIds.has(personaId)) {
        this.activeJob.controller.abort("persona_deleting");
      }
      this.store.deletePersona(personaId);
    } finally {
      this.deletingPersonas.delete(personaId);
    }
  }

  public async onPersonaDeleting(personaId: string): Promise<void> {
    this.deletingPersonas.add(personaId);
    try {
      if (this.activeJob?.personaIds.has(personaId)) {
        this.activeJob.controller.abort("persona_deleting");
        await this.activeJob.promise.catch(() => undefined);
      }
      this.store.deletePersona(personaId);
    } finally {
      this.deletingPersonas.delete(personaId);
    }
  }

  public scrubForForgetSync(params: {
    sessionIds: ReadonlySet<string>;
    messageIds: ReadonlySet<string>;
    matchTokens: readonly string[];
  }): void {
    const affectedSessions = this.store.scrubForForgetSync(params);
    if (this.activeJob) {
      const job = this.activeJob;
      if (affectedSessions.has(job.sessionId) || params.messageIds.size > 0 || params.matchTokens.length > 0) {
        job.controller.abort("forgotten");
      }
    }
    for (const sid of affectedSessions) {
      this.dirty.delete(sid);
      this.hasUnprocessedUserTurn.delete(sid);
    }
  }

  public async quiesce(timeoutMs = 5000): Promise<boolean> {
    this.serviceEpoch += 1;
    this.dirty.clear();
    const job = this.activeJob;
    if (!job) return true;
    job.controller.abort("quiesce");
    const deadline = Math.max(100, timeoutMs);
    const done = await Promise.race([
      job.promise.then(() => true, () => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), deadline)),
    ]);
    return done;
  }

  public beginRestore(): void {
    this.serviceEpoch += 1;
    this.dirty.clear();
    this.activeJob?.controller.abort("restore");
    this.store.beginRestore();
  }

  public markRestoreSwapped(): void {
    this.serviceEpoch += 1;
    this.dirty.clear();
    this.activeJob?.controller.abort("restore");
    this.store.markRestoreSwapped();
  }

  public finishRestore(clearDerived: boolean): void {
    this.serviceEpoch += 1;
    this.dirty.clear();
    this.lastRunAtBySession.clear();
    this.activeRelayIdBySession.clear();
    this.hasUnprocessedUserTurn.clear();
    this.store.finishRestore(clearDerived);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.serviceEpoch += 1;
    this.unsubscribe();
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null; }
    this.dirty.clear();
    this.activeJob?.controller.abort("shutdown");
  }

  private isBackgroundPaused(): boolean {
    return this.disposed
      || this.store.isRestoring()
      || this.db.getState("restore_paused") === "true"
      || this.db.getState("pause_all_background") === "true";
  }

  private hasActiveLocalForeground(): boolean {
    for (const s of this.db.listSessions("bot", { includeSideChats: true })) {
      if (s.channel !== "web_sidechat") continue;
      if (!this.runtime.isSessionActive(s.id)) continue;
      if (resolveSideChatCapabilities(s).isLocalOnly) return true;
    }
    return false;
  }

  private handleEvent(event: RuntimeEvent): void {
    if (this.disposed) return;

    if (event.type === "message.created" && event.message.role === "user") {
      const sessionId = event.sessionId;
      if (this.deletingSessions.has(sessionId)) return;
      const session = this.db.getSession(sessionId);
      const policy = resolveSideChatCapabilities(session);

      // Any local_only foreground turn (even standard/Alcor) preempts background local distillation!
      if (policy.isLocalOnly && this.activeJob?.domain === "local_only") {
        this.activeJob.controller.abort("local_foreground_preempt");
      } else if (this.activeJob?.sessionId === sessionId) {
        this.activeJob.controller.abort("foreground_preempt");
      }

      if (!session || policy.corrupt || !policy.spec) return;
      const personaIds = eligiblePersonaIdsForSpec(policy.spec);
      if (personaIds.length === 0) return;

      // Push back idle timer while respecting cooldown floor.
      const existing = this.dirty.get(sessionId);
      if (existing) existing.nextDueAt = Math.max(Date.now() + this.idleDebounceMs, existing.cooldownUntil);

      // Register firstEligibleId only on real user messages (never auto-backfill pre-Batch-2 history).
      if (!isControlOrSystemMessage(event.message) && !isMessageSecret(event.message)) {
        const domain = domainForSpec(policy.spec);
        // Cross-batch secrecy guard: if user explicitly requests secrecy, immediately elevate previously persisted
        // discreet_ok memories from this session to secret_only so later group chats never leak earlier turns!
        if (containsSecrecyRequest(event.message.content)) {
          for (const personaId of personaIds) {
            this.store.elevateSessionSensitivityToSecretOnly(domain, personaId, sessionId);
          }
        }
        if (domain === "standard" && (session.dataClass === "restricted" || event.message.dataClass === "restricted")) {
          return;
        }
        this.hasUnprocessedUserTurn.add(sessionId);
        const kind = policy.spec.mode === "group_chat" ? "group" : "direct";
        const bindingScope = computeBindingScope(policy.spec);
        for (const personaId of personaIds) {
          if (this.deletingPersonas.has(personaId)) continue;
          try {
            this.store.registerSource(domain, personaId, {
              sessionId,
              kind,
              firstEligibleId: event.message.id,
              bindingScope,
            });
          } catch {
            // Corrupt or unavailable file fails closed without breaking real-time chat.
          }
        }
      }
      return;
    }

    if (event.type === "side_chat.relay_started") {
      this.activeRelayIdBySession.set(event.sessionId, event.relayId);
      if (this.activeJob?.sessionId === event.sessionId) {
        this.activeJob.controller.abort("foreground_preempt");
      } else {
        const policy = resolveSideChatCapabilities(this.db.getSession(event.sessionId));
        if (policy.isLocalOnly && this.activeJob?.domain === "local_only") {
          this.activeJob.controller.abort("local_foreground_preempt");
        }
      }
      const existing = this.dirty.get(event.sessionId);
      if (existing) existing.nextDueAt = Math.max(Date.now() + this.idleDebounceMs, existing.cooldownUntil);
      return;
    }

    if (event.type === "message.completed" && event.message.role === "assistant") {
      if (event.message.status !== "committed" || event.message.metadata.truncated) return;
      const session = this.db.getSession(event.sessionId);
      const policy = resolveSideChatCapabilities(session);
      if (!session || policy.corrupt || policy.spec?.mode !== "chat_only" || !policy.spec.personaId) return;
      const incrementUserTurn = this.hasUnprocessedUserTurn.delete(event.sessionId);
      this.markSessionDirty(event.sessionId, incrementUserTurn);
      return;
    }

    if (event.type === "side_chat.relay_finished") {
      const expectedRelayId = this.activeRelayIdBySession.get(event.sessionId);
      if (expectedRelayId && expectedRelayId !== event.relayId) return;
      if (expectedRelayId === event.relayId) this.activeRelayIdBySession.delete(event.sessionId);
      if (event.reason === "preempted" || event.reason === "error" || event.messageIds.length === 0) return;
      if (this.runtime.isSessionActive(event.sessionId) || this.runtime.groups.active(event.sessionId)) return;
      const session = this.db.getSession(event.sessionId);
      const policy = resolveSideChatCapabilities(session);
      if (!session || policy.corrupt || policy.spec?.mode !== "group_chat") return;
      // Only increment userTurns if this relay followed a real user message (not a pure assistant continue()).
      const incrementUserTurn = this.hasUnprocessedUserTurn.delete(event.sessionId);
      this.markSessionDirty(event.sessionId, incrementUserTurn);
      return;
    }

    if (event.type === "messages.superseded") {
      this.dirty.delete(event.sessionId);
      this.hasUnprocessedUserTurn.delete(event.sessionId);
      if (this.activeJob?.sessionId === event.sessionId) {
        this.activeJob.controller.abort("messages_superseded");
      }
      return;
    }

    if (event.type === "side_chat.deleted") {
      this.dirty.delete(event.sessionId);
      this.activeRelayIdBySession.delete(event.sessionId);
      this.hasUnprocessedUserTurn.delete(event.sessionId);
      if (this.activeJob?.sessionId === event.sessionId) {
        this.activeJob.controller.abort("session_deleted");
      }
    }
  }

  private markSessionDirty(sessionId: string, incrementUserTurn: boolean): void {
    if (this.deletingSessions.has(sessionId) || this.disposed) return;
    const now = Date.now();
    const prev = this.dirty.get(sessionId);
    const userTurns = (prev?.userTurns ?? 0) + (incrementUserTurn ? 1 : 0);
    const lastRunAt = prev?.lastRunAt ?? this.lastRunAtBySession.get(sessionId) ?? 0;
    const cooldownUntil = lastRunAt > 0 ? lastRunAt + this.minIntervalMs : 0;
    const delay = userTurns >= this.turnThreshold
      ? 3_000
      : userTurns >= 2
        ? this.idleDebounceMs
        : this.singleTurnCompensateMs;
    this.dirtySeq += 1;
    this.dirty.set(sessionId, {
      token: this.dirtySeq,
      userTurns,
      lastRunAt,
      cooldownUntil,
      nextDueAt: Math.max(now + delay, cooldownUntil),
    });
  }

  public async tick(now = Date.now()): Promise<boolean> {
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;
    if (gap > SLEEP_GAP_THRESHOLD_MS) {
      // System woke from sleep: stagger due jobs to avoid burst inference.
      let offset = 5_000;
      for (const entry of this.dirty.values()) {
        if (entry.nextDueAt <= now) {
          entry.nextDueAt = now + offset;
          offset += 5_000;
        }
      }
      return false;
    }

    if (this.isBackgroundPaused() || this.activeJob) return false;

    // Pick earliest due session.
    let targetId: string | null = null;
    let earliestDue = Number.POSITIVE_INFINITY;
    for (const [sid, entry] of this.dirty.entries()) {
      if (entry.nextDueAt <= now && entry.nextDueAt < earliestDue) {
        earliestDue = entry.nextDueAt;
        targetId = sid;
      }
    }
    if (!targetId) return false;

    await this.processSession(targetId, false);
    return true;
  }

  /** Deterministic flush for tests or explicit maintenance. */
  public async flushSession(sessionId: string): Promise<boolean> {
    if (this.activeJob) await this.activeJob.promise.catch(() => undefined);
    return this.processSession(sessionId, true);
  }

  private async processSession(sessionId: string, force: boolean): Promise<boolean> {
    if (this.isBackgroundPaused() || this.deletingSessions.has(sessionId)) return false;
    if (this.activeJob) return false;
    if (this.runtime.isSessionActive(sessionId) || this.runtime.groups.active(sessionId)) {
      const entry = this.dirty.get(sessionId);
      if (entry) entry.nextDueAt = Date.now() + this.idleDebounceMs;
      return false;
    }

    const session = this.db.getSession(sessionId);
    const policy = resolveSideChatCapabilities(session);
    if (!session || session.status !== "active" || policy.corrupt || !policy.spec) {
      this.dirty.delete(sessionId);
      return false;
    }
    const spec = policy.spec;
    const personaIds = eligiblePersonaIdsForSpec(spec);
    if (personaIds.length === 0 || personaIds.some((id) => this.deletingPersonas.has(id))) {
      this.dirty.delete(sessionId);
      return false;
    }
    const domain = domainForSpec(spec);
    if (domain === "standard" && session.dataClass === "restricted") {
      this.dirty.delete(sessionId);
      return false;
    }
    if (domain === "local_only" && this.hasActiveLocalForeground()) {
      const entry = this.dirty.get(sessionId);
      if (entry) entry.nextDueAt = Date.now() + 15_000;
      return false;
    }

    let members: PersonaCard[];
    try {
      checkBinding(this.db, this.gateway, sessionId, spec);
      members = referencedPersonas(this.db, spec);
    } catch {
      this.dirty.delete(sessionId);
      return false;
    }

    if (spec.modelBinding.kind === "cloud_slot" && !this.allowMockCloudDistill && this.gateway.getSlotInfo(spec.modelBinding.slot).isMock) {
      this.dirty.delete(sessionId);
      return false;
    }

    const startedDirtyToken = this.dirty.get(sessionId)?.token;
    const bindingScope = computeBindingScope(spec);
    const epoch = this.serviceEpoch;
    const controller = new AbortController();
    const timeoutMs = domain === "local_only" ? LOCAL_TIMEOUT_MS : CLOUD_TIMEOUT_MS;
    const timeout = setTimeout(() => controller.abort("timeout"), timeoutMs);
    timeout.unref?.();

    let ran = false;
    const promise = (async () => {
      try {
        if (spec.mode === "chat_only") {
          ran = await this.distillDirectSession(session, spec, members[0]!, domain, bindingScope, epoch, controller.signal);
        } else if (spec.mode === "group_chat") {
          ran = await this.distillGroupSession(session, spec, members, domain, bindingScope, epoch, controller.signal);
        }
      } catch {
        // Fail closed without mutating stored memory or advancing cursors.
      } finally {
        clearTimeout(timeout);
        if (this.activeJob?.controller === controller) this.activeJob = null;
        // Only clear dirty if no newer foreground turn re-dirtied the session while this job was running!
        if (startedDirtyToken !== undefined && this.dirty.get(sessionId)?.token === startedDirtyToken) {
          this.dirty.delete(sessionId);
        } else if (startedDirtyToken === undefined && force) {
          this.dirty.delete(sessionId);
        }
        if (ran) this.lastRunAtBySession.set(sessionId, Date.now());
      }
    })();

    this.activeJob = {
      sessionId,
      domain,
      personaIds: new Set(personaIds),
      controller,
      promise,
    };
    await promise;
    return ran;
  }

  private collectEligibleTurns(
    sessionId: string,
    domain: PersonaMemoryDomain,
    source: PersonaMemorySource,
  ): { turns: DistillationTurn[]; lastRawMessageId: string | null; anchorValid: boolean } {
    const PAGE_LIMIT = 200;
    let rawMessages: MessageRecord[];
    let pageTruncated = false;
    if (source.cursorId) {
      const anchorMsg = this.db.getMessage(source.cursorId);
      if (!anchorMsg || anchorMsg.sessionId !== sessionId || anchorMsg.metadata.superseded === true) {
        return { turns: [], lastRawMessageId: null, anchorValid: false };
      }
      const { messages, anchorFound } = this.db.listMessagesFromAnchor(sessionId, source.cursorId, PAGE_LIMIT);
      if (!anchorFound) return { turns: [], lastRawMessageId: null, anchorValid: false };
      rawMessages = messages;
      pageTruncated = messages.length >= PAGE_LIMIT;
    } else {
      const firstMsg = this.db.getMessage(source.firstEligibleId);
      if (!firstMsg || firstMsg.sessionId !== sessionId || firstMsg.metadata.superseded === true) {
        return { turns: [], lastRawMessageId: null, anchorValid: false };
      }
      const { messages, anchorFound } = this.db.listMessagesFromAnchor(sessionId, source.firstEligibleId, PAGE_LIMIT - 1);
      if (!anchorFound) return { turns: [], lastRawMessageId: null, anchorValid: false };
      rawMessages = [firstMsg, ...messages];
      pageTruncated = messages.length >= PAGE_LIMIT - 1;
    }

    if (rawMessages.length === 0) return { turns: [], lastRawMessageId: null, anchorValid: true };

    // Group into complete logical turns. If the page hit PAGE_LIMIT, the trailing turn may still have
    // later replies (e.g. a restricted reply on row 201!), so NEVER flush an unclosed trailing turn on a full page!
    const turns: DistillationTurn[] = [];
    let currentUser: MessageRecord | null = null;
    let currentReplies: MessageRecord[] = [];
    let turnPoisoned = false;
    let lastCommittedId: string | null = null;
    let sawSecondUserAfterFirst = false;

    const flushTurn = () => {
      if (!currentUser) return;
      const committedReplies = currentReplies.filter(
        (m) => m.status === "committed" && m.metadata.superseded !== true && !m.metadata.truncated && m.content.trim().length > 0,
      );
      if (!turnPoisoned && committedReplies.length > 0) {
        turns.push({ userMessage: currentUser, assistantMessages: committedReplies });
        lastCommittedId = committedReplies.at(-1)!.id;
      } else if (committedReplies.length > 0) {
        lastCommittedId = committedReplies.at(-1)!.id;
      }
      currentUser = null;
      currentReplies = [];
      turnPoisoned = false;
    };

    for (const msg of rawMessages) {
      if (msg.metadata.superseded === true) continue;
      if (msg.role === "user") {
        if (currentUser) sawSecondUserAfterFirst = true;
        flushTurn();
        if (msg.status !== "committed" || !msg.content.trim()) continue;
        currentUser = msg;
        turnPoisoned = isControlOrSystemMessage(msg)
          || isMessageSecret(msg)
          || (domain === "standard" && msg.dataClass === "restricted");
      } else if (msg.role === "assistant" && currentUser) {
        if (msg.status === "streaming") {
          currentUser = null;
          currentReplies = [];
          turnPoisoned = false;
          break;
        }
        if (isMessageSecret(msg) || (domain === "standard" && msg.dataClass === "restricted")) {
          turnPoisoned = true;
        }
        currentReplies.push(msg);
      }
    }

    if (!pageTruncated) {
      flushTurn();
    } else if (!sawSecondUserAfterFirst && currentUser) {
      // Pathological single turn spanning >=200 rows: skip safely and advance watermark to avoid permanent stall or restricted split.
      const lastCommittedOnPage = [...rawMessages].reverse().find((m) => m.status === "committed" && m.metadata.superseded !== true);
      if (lastCommittedOnPage) lastCommittedId = lastCommittedOnPage.id;
    }

    return { turns, lastRawMessageId: lastCommittedId, anchorValid: true };
  }

  private async distillDirectSession(
    session: SessionRecord,
    spec: SideChatSpec,
    persona: PersonaCard,
    domain: PersonaMemoryDomain,
    bindingScope: string,
    epoch: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    let doc;
    try { doc = this.store.read(domain, persona.id); }
    catch { return false; }
    if (!doc) return false;
    const source = doc.sources.find((s) => s.sessionId === session.id && !s.closed && s.bindingScope === bindingScope);
    if (!source) return false;

    const { turns, lastRawMessageId, anchorValid } = this.collectEligibleTurns(session.id, domain, source);
    if (!anchorValid) {
      this.store.revokeSession(domain, persona.id, session.id);
      return false;
    }
    if (turns.length === 0) {
      if (lastRawMessageId && lastRawMessageId !== source.cursorId) {
        this.store.commitDistillation({
          domain,
          personaId: persona.id,
          sessionId: session.id,
          expectedGeneration: doc.generation,
          expectedCursorId: source.cursorId,
          expectedBindingScope: bindingScope,
          nextCursorId: lastRawMessageId,
          newEntries: [],
          validateBeforeCommit: () => this.isCommitStillValid(epoch, session.id, spec, [persona.id], signal, []),
        });
      }
      return false;
    }

    const extracted = await extractDirectPersonaMemory({
      db: this.db,
      gateway: this.gateway,
      sessionId: session.id,
      spec,
      persona,
      turns,
      signal,
    });
    if (!extracted || extracted.consumedMessages.length === 0) return false;

    const commit = this.store.commitDistillation({
      domain,
      personaId: persona.id,
      sessionId: session.id,
      expectedGeneration: doc.generation,
      expectedCursorId: source.cursorId,
      expectedBindingScope: bindingScope,
      nextCursorId: extracted.consumedMessages.at(-1)!.id,
      newEntries: extracted.entries,
      validateBeforeCommit: () => this.isCommitStillValid(epoch, session.id, spec, [persona.id], signal, extracted.consumedMessages.map((m) => m.id)),
    });
    return commit.committed;
  }

  private async distillGroupSession(
    session: SessionRecord,
    spec: SideChatSpec,
    members: readonly PersonaCard[],
    domain: PersonaMemoryDomain,
    bindingScope: string,
    epoch: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    interface MemberSnapshot {
      persona: PersonaCard;
      generation: string;
      source: PersonaMemorySource;
    }
    const snapshots: MemberSnapshot[] = [];
    for (const member of members) {
      let doc;
      try { doc = this.store.read(domain, member.id); }
      catch { continue; }
      if (!doc) continue;
      const source = doc.sources.find((s) => s.sessionId === session.id && !s.closed && s.bindingScope === bindingScope);
      if (!source) continue;
      snapshots.push({ persona: member, generation: doc.generation, source });
    }
    if (snapshots.length === 0) return false;

    // Group members sharing the SAME effective starting boundary into ONE single LLM call:
    // - Once cursorId !== null, members with the same cursorId share the exact same next window regardless of historical firstEligibleId!
    // - Only process at most ONE cohort per distillation run so a group batch NEVER triggers >1 LLM call per sweep.
    const groupsByWindow = new Map<string, MemberSnapshot[]>();
    for (const snap of snapshots) {
      const key = snap.source.cursorId !== null
        ? `CUR:${snap.source.cursorId}`
        : `FIRST:${snap.source.firstEligibleId}`;
      const bucket = groupsByWindow.get(key) ?? [];
      bucket.push(snap);
      groupsByWindow.set(key, bucket);
    }

    // Evaluate cohorts and pick the largest cohort THAT ACTUALLY HAS PENDING WORK (prevents lagging cleared members from starving!).
    const cohorts = Array.from(groupsByWindow.values()).sort((a, b) => b.length - a.length);
    let cohort: MemberSnapshot[] | null = null;
    let collected: { turns: DistillationTurn[]; lastRawMessageId: string | null; anchorValid: boolean } | null = null;
    for (const candidate of cohorts) {
      const lead = candidate[0]!.source;
      const res = this.collectEligibleTurns(session.id, domain, lead);
      if (!res.anchorValid) {
        for (const snap of candidate) this.store.revokeSession(domain, snap.persona.id, session.id);
        continue;
      }
      if (res.turns.length > 0 || (res.lastRawMessageId && res.lastRawMessageId !== lead.cursorId)) {
        cohort = candidate;
        collected = res;
        break;
      }
    }
    if (!cohort || !collected) return false;
    signal.throwIfAborted();
    const leadSource = cohort[0]!.source;
    const { turns, lastRawMessageId } = collected;
    if (turns.length === 0) {
      if (lastRawMessageId && lastRawMessageId !== leadSource.cursorId) {
        for (const snap of cohort) {
          this.store.commitDistillation({
            domain,
            personaId: snap.persona.id,
            sessionId: session.id,
            expectedGeneration: snap.generation,
            expectedCursorId: snap.source.cursorId,
            expectedBindingScope: bindingScope,
            nextCursorId: lastRawMessageId,
            newEntries: [],
            validateBeforeCommit: () => this.isCommitStillValid(epoch, session.id, spec, [snap.persona.id], signal, []),
          });
        }
      }
      return false;
    }

    const extracted = await extractGroupPersonaMemory({
      db: this.db,
      gateway: this.gateway,
      sessionId: session.id,
      spec,
      members,
      turns,
      signal,
    });
    if (!extracted || extracted.consumedMessages.length === 0) return false;
    const nextCursorId = extracted.consumedMessages.at(-1)!.id;
    const consumedIds = extracted.consumedMessages.map((m) => m.id);

    let anyCommitted = false;
    for (const snap of cohort) {
      const personal = extracted.personalByPersona.get(snap.persona.id) ?? [];
      const res = this.store.commitDistillation({
        domain,
        personaId: snap.persona.id,
        sessionId: session.id,
        expectedGeneration: snap.generation,
        expectedCursorId: snap.source.cursorId,
        expectedBindingScope: bindingScope,
        nextCursorId,
        newEntries: [...extracted.shared, ...personal],
        validateBeforeCommit: () => this.isCommitStillValid(epoch, session.id, spec, [snap.persona.id], signal, consumedIds),
      });
      if (res.committed) anyCommitted = true;
    }
    return anyCommitted;
  }

  private isCommitStillValid(
    epoch: number,
    sessionId: string,
    expectedSpec: SideChatSpec,
    personaIds: readonly string[],
    signal: AbortSignal,
    consumedMessageIds: readonly string[],
  ): boolean {
    if (this.disposed || signal.aborted || this.serviceEpoch !== epoch || this.isBackgroundPaused()) return false;
    if (this.deletingSessions.has(sessionId) || personaIds.some((id) => this.deletingPersonas.has(id))) return false;
    const liveSession = this.db.getSession(sessionId);
    const livePolicy = resolveSideChatCapabilities(liveSession);
    if (!liveSession || liveSession.status !== "active" || livePolicy.corrupt || !livePolicy.spec) return false;
    const domain = domainForSpec(expectedSpec);
    if (domain === "standard" && liveSession.dataClass === "restricted") return false;
    if (domainForSpec(livePolicy.spec) !== domain) return false;
    if (computeBindingScope(livePolicy.spec) !== computeBindingScope(expectedSpec)) return false;
    for (const mid of consumedMessageIds) {
      const liveMsg = this.db.getMessage(mid);
      if (!liveMsg || liveMsg.sessionId !== sessionId || liveMsg.status !== "committed" || liveMsg.metadata.superseded === true) {
        return false;
      }
      if (domain === "standard" && liveMsg.dataClass === "restricted") return false;
    }
    try {
      checkBinding(this.db, this.gateway, sessionId, livePolicy.spec);
      referencedPersonas(this.db, livePolicy.spec);
    } catch {
      return false;
    }
    const currentMembers = eligiblePersonaIdsForSpec(livePolicy.spec);
    return personaIds.every((id) => currentMembers.includes(id));
  }
}
