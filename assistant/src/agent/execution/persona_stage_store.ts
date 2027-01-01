import type { KernelDatabase } from "../../kernel/db.ts";
import type { SideChatPrivacyMode as Domain } from "../../types.ts";
import { eligiblePersonaIdsForSpec, resolveSideChatCapabilities, validSideId } from "../cognition/side_chat_policy.ts";
import { collectPendingStageTurns, mayAdvance, safeStageReason, type StageEvaluation, type StageProgress } from "./persona_stage_model.ts";
import { domains, hasSecret, PrivateJsonStore, versionToken } from "./private_json_store.ts";
import type { ForgetStateInput } from "./side_chat_state_store.ts";

export type PersonaStageLevel = 1 | 2 | 3;
export interface PersonaStageHistoryItem {
  from: PersonaStageLevel;
  to: PersonaStageLevel;
  reason: string;
  source: "auto" | "manual";
  sessionId?: string;
  refs?: string[];
  at: string;
}
export interface PersonaStageDocument extends StageProgress {
  version: 1;
  history: PersonaStageHistoryItem[];
  updatedAt: string;
}

// Reset removes evaluated cursors. Keep a separate private floor so old turns cannot unlock the stage again.
interface StoredStage extends PersonaStageDocument { historyFloors?: Record<string, string> }
interface StagePatch {
  stage?: PersonaStageLevel;
  locked?: boolean;
  autoAdvance?: boolean;
  minTurnsToAdvance?: Partial<StageProgress["minTurnsToAdvance"]>;
  reason?: string;
}
export class PersonaStageValidationError extends Error {}
export class PersonaStagePreconditionError extends Error {}
export class PersonaStageCorruptError extends Error {}
export class PersonaStageUnavailableError extends Error {}

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new PersonaStageValidationError();
}
function fields(value: unknown, keys: string[]) {
  ensure(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k)));
}
const level = (n: number) => n === 1 || n === 2 || n === 3;
const threshold = (n: number) => Number.isInteger(n) && n >= 1 && n <= 50;
const date = (s: string) => typeof s === "string" && Number.isFinite(Date.parse(s));
function validateCursors(value: Record<string, string>) {
  ensure(value && typeof value === "object" && !Array.isArray(value));
  ensure(Object.entries(value).every(([sid, id]) => validSideId(sid) && validSideId(id)));
}
function fresh(privacyMode: Domain, personaId: string): StoredStage {
  return { version: 1, privacyMode, personaId, stage: 1, autoAdvance: true, locked: false, turnsInCurrentStage: 0,
    minTurnsToAdvance: { to2: 4, to3: 3 }, lastEvaluatedCursorBySession: {}, history: [], revision: 0, updatedAt: new Date(0).toISOString() };
}
function view({ historyFloors: _floors, ...doc }: StoredStage) {
  return { ...doc, versionToken: versionToken(doc) };
}

export class PersonaStageStore extends PrivateJsonStore<StoredStage> {
  constructor(private readonly db: KernelDatabase) {
    super(db.dataDir, "persona_stages", ".ps-tmp-", PersonaStageCorruptError, PersonaStageUnavailableError);
  }
  protected validate(d: StoredStage, domain: Domain, id: string) {
    fields(d, ["version", "personaId", "privacyMode", "stage", "autoAdvance", "locked", "turnsInCurrentStage",
      "minTurnsToAdvance", "lastEvaluatedCursorBySession", "history", "revision", "updatedAt", "historyFloors"]);
    ensure(d.version === 1 && validSideId(id) && d.personaId === id && d.privacyMode === domain && level(d.stage));
    ensure(typeof d.autoAdvance === "boolean" && typeof d.locked === "boolean" && date(d.updatedAt));
    ensure(Number.isSafeInteger(d.turnsInCurrentStage) && d.turnsInCurrentStage >= 0 && Number.isSafeInteger(d.revision) && d.revision > 0);
    fields(d.minTurnsToAdvance, ["to2", "to3"]);
    ensure(threshold(d.minTurnsToAdvance.to2) && threshold(d.minTurnsToAdvance.to3));
    validateCursors(d.lastEvaluatedCursorBySession);
    if (d.historyFloors !== undefined) validateCursors(d.historyFloors);
    ensure(Array.isArray(d.history) && d.history.length <= 32);
    for (const h of d.history) {
      fields(h, ["from", "to", "reason", "source", "at", "refs", "sessionId"]);
      ensure(level(h.from) && level(h.to) && date(h.at) && safeStageReason(h.reason));
      if (h.source === "manual") ensure(h.refs === undefined && h.sessionId === undefined);
      else ensure(h.source === "auto" && h.to === h.from + 1 && validSideId(h.sessionId)
        && Array.isArray(h.refs) && h.refs.length > 0 && h.refs.length <= 8 && h.refs.every(validSideId));
    }
  }
  read(domain: Domain, personaId: string) {
    ensure(validSideId(personaId));
    return this.load(domain, personaId) ?? fresh(domain, personaId);
  }
  getView(domain: Domain, personaId: string) { return view(this.read(domain, personaId)); }
  private check(domain: Domain, id: string, token?: string) {
    const doc = this.read(domain, id);
    if (token !== undefined && token !== view(doc).versionToken) throw new PersonaStagePreconditionError();
    return doc;
  }
  private write(doc: StoredStage) {
    doc.revision++;
    doc.updatedAt = new Date().toISOString();
    doc.history = doc.history.slice(-32);
    return this.save(doc.privacyMode, doc.personaId, doc, PersonaStageValidationError);
  }

  private fence(doc: StoredStage, sessionId: string) {
    const last = this.db.listMessagesFromAnchor(sessionId, null, 1).messages[0];
    if (last) (doc.historyFloors ??= {})[sessionId] = last.id;
    delete doc.lastEvaluatedCursorBySession[sessionId];
  }
  private fenceAll(doc: StoredStage) {
    for (const s of this.db.listSessions("bot", { includeSideChats: true })) {
      const { spec } = resolveSideChatCapabilities(s);
      if (spec?.privacyMode === doc.privacyMode && eligiblePersonaIdsForSpec(spec).includes(doc.personaId)) this.fence(doc, s.id);
    }
  }
  override finishRestore(clearDerived: boolean) {
    super.finishRestore(clearDerived);
    if (!clearDerived || this.isRestoring()) return;
    const restored = new Map<string, StoredStage>();
    for (const s of this.db.listSessions("bot", { includeSideChats: true })) {
      const { spec } = resolveSideChatCapabilities(s);
      if (!spec) continue;
      const last = this.db.listMessagesFromAnchor(s.id, null, 1).messages[0];
      if (!last) continue;
      for (const personaId of eligiblePersonaIdsForSpec(spec)) {
        const key = spec.privacyMode + ":" + personaId;
        const doc = restored.get(key) ?? fresh(spec.privacyMode, personaId);
        (doc.historyFloors ??= {})[s.id] = last.id;
        restored.set(key, doc);
      }
    }
    for (const doc of restored.values()) this.write(doc);
  }
  patch(domain: Domain, personaId: string, patch: StagePatch, expectedVersionToken?: string) {
    const doc = this.check(domain, personaId, expectedVersionToken);
    fields(patch, ["stage", "autoAdvance", "locked", "minTurnsToAdvance", "reason"]);
    ensure(Object.keys(patch).some(k => k !== "reason") && !hasSecret(JSON.stringify(patch)));
    if (patch.reason !== undefined) ensure(typeof patch.reason === "string" && (!patch.reason || safeStageReason(patch.reason)));
    if (patch.autoAdvance !== undefined) doc.autoAdvance = patch.autoAdvance;
    if (patch.locked !== undefined) doc.locked = patch.locked;
    if (patch.minTurnsToAdvance !== undefined) {
      fields(patch.minTurnsToAdvance, ["to2", "to3"]);
      doc.minTurnsToAdvance = { ...doc.minTurnsToAdvance, ...patch.minTurnsToAdvance };
    }
    if (patch.stage !== undefined && patch.stage !== doc.stage) {
      ensure(level(patch.stage));
      doc.history.push({ from: doc.stage, to: patch.stage, source: "manual", at: new Date().toISOString(),
        reason: patch.reason?.trim() || "manual_override" });
      doc.stage = patch.stage;
      doc.turnsInCurrentStage = 0;
      this.fenceAll(doc);
    }
    return view(this.write(doc));
  }
  reset(domain: Domain, personaId: string, expectedVersionToken?: string) {
    const current = this.check(domain, personaId, expectedVersionToken);
    const doc = fresh(domain, personaId);
    doc.revision = current.revision;
    this.fenceAll(doc);
    return view(this.write(doc));
  }
  cursor(doc: StoredStage, sessionId: string) {
    return doc.lastEvaluatedCursorBySession[sessionId] ?? doc.historyFloors?.[sessionId];
  }
  commitEvaluation(input: Omit<StageEvaluation, "consumedIds"> & {
    domain: Domain; personaId: string; sessionId: string; expectedRevision: number;
    consumedIds?: readonly string[]; validateBeforeCommit: () => boolean;
  }) {
    const { domain, personaId, sessionId, nextCursorId, refs, reason } = input;
    const doc = this.read(domain, personaId);
    if (doc.revision !== input.expectedRevision || !input.validateBeforeCommit()) return { committed: false };
    const session = this.db.getSession(sessionId);
    const { spec } = resolveSideChatCapabilities(session);
    if (!spec || session?.status !== "active" || spec.privacyMode !== domain || !eligiblePersonaIdsForSpec(spec).includes(personaId)
      || (domain === "standard" && session.dataClass === "restricted")) return { committed: false };
    // Rebuild the batch from live rows. Neither model aliases nor a caller's turn count confer authority.
    const batch = collectPendingStageTurns(this.db, sessionId, domain, spec.mode, personaId, this.cursor(doc, sessionId));
    if (!batch.turns.length || batch.nextCursorId !== nextCursorId || batch.turns.length !== input.newTurns) return { committed: false };
    const users = new Set(batch.turns.map(t => t.userMessage.id));
    const ids = new Set([...users, ...batch.turns.flatMap(t => t.assistantMessages.map(m => m.id))]);
    if (input.consumedIds && (ids.size !== new Set(input.consumedIds).size || input.consumedIds.some(id => !ids.has(id)))) {
      return { committed: false };
    }
    doc.lastEvaluatedCursorBySession[sessionId] = nextCursorId;
    if (doc.historyFloors) delete doc.historyFloors[sessionId];
    doc.turnsInCurrentStage += batch.turns.length;
    if (input.advance === true && mayAdvance(doc, doc.turnsInCurrentStage) && safeStageReason(reason)
      && Array.isArray(refs) && refs.length > 0 && refs.length <= 8 && refs.every(id => ids.has(id)) && refs.some(id => users.has(id))) {
      const to = doc.stage === 1 ? 2 : 3;
      doc.history.push({ from: doc.stage, to, reason: reason.trim(), source: "auto", sessionId, refs: [...new Set(refs)], at: new Date().toISOString() });
      doc.stage = to;
      doc.turnsInCurrentStage = 0;
      this.fenceAll(doc);
    }
    this.write(doc);
    return { committed: true };
  }

  deletePersona(id: string) {
    ensure(validSideId(id));
    for (const domain of domains) this.remove(domain, id);
  }
  onSessionDeleted(sessionId: string) {
    for (const domain of domains) for (const doc of this.documents(domain)) {
      if (!doc.lastEvaluatedCursorBySession[sessionId] && !doc.historyFloors?.[sessionId]) continue;
      delete doc.lastEvaluatedCursorBySession[sessionId];
      if (doc.historyFloors) delete doc.historyFloors[sessionId];
      this.write(doc);
    }
  }
  onMessagesSuperseded(sessionId: string, supersededIds: readonly string[]) {
    this.scrubForForgetSync({ sessionIds: new Set(), messageIds: new Set(supersededIds), matchTokens: [] }, sessionId);
  }
  scrubForForgetSync(input: ForgetStateInput, onlySession?: string) {
    const tokens = input.matchTokens.filter(Boolean).map(t => t.toLowerCase());
    const matches = (s: string) => tokens.some(t => s.toLowerCase().includes(t));
    const revoked = (id: string) => input.messageIds.has(id) || (tokens.length > 0 && matches(this.db.getMessage(id)?.content ?? ""));
    // Forget can arrive before the first debounce fires. Fence pending batches as well as saved history.
    if (!onlySession) {
      const affected = new Set(input.sessionIds);
      for (const id of input.messageIds) {
        const message = this.db.getMessage(id);
        if (message) affected.add(message.sessionId);
      }
      for (const session of this.db.listSessions("bot", { includeSideChats: true })) {
        const { spec } = resolveSideChatCapabilities(session);
        if (!spec) continue;
        if (!affected.has(session.id) && (!tokens.length || !this.db.listMessages(session.id).some(m => matches(m.content)))) continue;
        for (const id of eligiblePersonaIdsForSpec(spec)) {
          const doc = this.read(spec.privacyMode, id);
          this.fence(doc, session.id);
          doc.turnsInCurrentStage = 0;
          this.write(doc);
        }
      }
    }
    for (const domain of domains) for (const doc of this.documents(domain)) {
      let dirty = false;
      for (const [sid, cursor] of Object.entries(doc.lastEvaluatedCursorBySession)) {
        if (onlySession && sid !== onlySession) continue;
        if (input.sessionIds.has(sid) || revoked(cursor)) {
          this.fence(doc, sid);
          doc.turnsInCurrentStage = 0;
          dirty = true;
        }
      }
      const kept: PersonaStageHistoryItem[] = [];
      let invalidated = false;
      for (const item of doc.history) {
        if (item.source === "manual") invalidated = false;
        const hit = (!onlySession || item.sessionId === onlySession) && (matches(item.reason)
          || (item.sessionId && input.sessionIds.has(item.sessionId)) || item.refs?.some(revoked));
        if (hit && item.source === "auto") invalidated = true;
        if (!hit && !invalidated) kept.push(item);
      }
      if (invalidated) {
        doc.stage = 1;
        doc.turnsInCurrentStage = 0;
        this.fenceAll(doc);
      }
      if (dirty || kept.length !== doc.history.length) {
        doc.history = kept;
        this.write(doc);
      }
    }
  }
}
