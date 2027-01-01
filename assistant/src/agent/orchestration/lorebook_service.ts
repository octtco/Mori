import type { KernelDatabase } from "../../kernel/db.ts";
import type { KernelGateway } from "../../kernel/gateway.ts";
import type { MessageRecord, RuntimeEvent, SideChatPrivacyMode as Domain } from "../../types.ts";
import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import type { AssistantRuntime } from "../core/turn_loop.ts";
import { projectLorebookForPrompt, selectMatchedLorebookEntries } from "../execution/lorebook_prompt.ts";
import { LorebookStore, LorebookUnavailableError } from "../execution/lorebook_store.ts";
import { eligibleStageMessage, evaluatePersonaStageAdvance } from "../execution/persona_stage_model.ts";
import { PersonaStageStore, PersonaStageUnavailableError } from "../execution/persona_stage_store.ts";
import { checkBinding, referencedPersonas } from "../execution/side_chat_model.ts";
import { stateSource, type StatePromptRequest } from "../execution/side_chat_state_prompt.ts";
import { sameStateSource, type ForgetStateInput, type StateSource } from "../execution/side_chat_state_store.ts";

type StageEvaluator = typeof evaluatePersonaStageAdvance;
export interface LorebookServiceOptions {
  disableBackgroundTimers?: boolean;
  idleDebounceMs?: number;
  sweepIntervalMs?: number;
  allowMockCloudStage?: boolean;
  evaluator?: StageEvaluator;
}

interface Job {
  source: StateSource;
  speakers: Set<string>;
  controller: AbortController;
  usingLocalPreset: boolean;
  promise: Promise<boolean>;
}

export class LorebookService {
  readonly lorebookStore: LorebookStore;
  readonly stageStore: PersonaStageStore;
  private readonly due = new Map<string, { at: number; speakers: Set<string> }>();
  private readonly relays = new Map<string, string>();
  private readonly deleting = new Set<string>();
  private readonly forgotten = new Set<string>();
  private readonly unsubscribe: () => void;
  private readonly timer?: ReturnType<typeof setInterval>;
  private active?: Job;
  private disposed = false;
  private epoch = 0;

  constructor(private readonly db: KernelDatabase, private readonly gateway: KernelGateway,
    private readonly runtime: AssistantRuntime, private readonly options: LorebookServiceOptions = {}) {
    this.lorebookStore = new LorebookStore(db);
    this.stageStore = new PersonaStageStore(db);
    this.unsubscribe = runtime.subscribe(e => this.handle(e));
    if (!options.disableBackgroundTimers) {
      this.timer = setInterval(() => { void this.tick(); }, options.sweepIntervalMs ?? 1000);
      this.timer.unref?.();
    }
  }

  isRestoring() { return this.lorebookStore.isRestoring() || this.stageStore.isRestoring(); }
  private paused() { return this.disposed || this.db.getState("restore_paused") === "true" || this.isRestoring(); }
  private get books() {
    if (this.paused()) throw new LorebookUnavailableError();
    return this.lorebookStore;
  }
  private get stages() {
    if (this.paused()) throw new PersonaStageUnavailableError();
    return this.stageStore;
  }
  listLorebooks(domain: Domain) { return this.books.list(domain); }
  getLorebook(domain: Domain, id: string) { return this.books.get(domain, id); }
  createLorebook(input: object) { return this.books.create(input); }
  updateLorebook(domain: Domain, id: string, input: object, token?: string) {
    return this.books.update(domain, id, input, token);
  }
  deleteLorebook(domain: Domain, id: string, token?: string) { this.books.delete(domain, id, token); }
  getStage(domain: Domain, id: string) { return this.stages.getView(domain, id); }
  patchStage(domain: Domain, id: string, patch: Parameters<PersonaStageStore["patch"]>[2], token?: string) {
    const view = this.stages.patch(domain, id, patch, token);
    this.abortForPersona(id, domain);
    return view;
  }
  resetStage(domain: Domain, id: string, token?: string) {
    const view = this.stages.reset(domain, id, token);
    this.abortForPersona(id, domain);
    return view;
  }

  readLorebookForPrompt(p: StatePromptRequest & { recentMessages: readonly MessageRecord[] }) {
    try {
      if (this.paused()) return "";
      const session = this.db.getSession(p.session.id);
      const src = stateSource(session);
      if (!src || src.privacyMode !== p.spec.privacyMode || src.mode !== p.spec.mode || !src.participantPersonaIds.includes(p.personaId)
        || (src.privacyMode === "standard" && session?.dataClass === "restricted")) return "";
      const lorebooks = this.lorebookStore.list(src.privacyMode);
      if (!lorebooks.length) return "";
      const currentStage = this.stageStore.read(src.privacyMode, p.personaId).stage;
      return projectLorebookForPrompt({ ...p, lorebooks, speakerId: p.personaId, currentStage, privacyMode: src.privacyMode,
        recentMessages: p.recentMessages.filter(m => m.sessionId === src.sessionId) });
    } catch {
      // Unavailable private files must neither interrupt a foreground turn nor expose their contents.
      return "";
    }
  }

  previewForSession(sessionId: string) {
    const session = this.db.getSession(sessionId);
    const src = stateSource(session);
    const { spec } = resolveSideChatCapabilities(session);
    if (!src || !spec) return null;
    const { privacyMode } = src;
    const lorebooks = this.books.list(privacyMode);
    const recentMessages = this.db.listMessages(sessionId);
    const participants = referencedPersonas(this.db, spec).map(({ id: personaId, name: personaName }) => {
      const { stage, autoAdvance, locked, turnsInCurrentStage } = this.stageStore.read(privacyMode, personaId);
      const matches = selectMatchedLorebookEntries({ lorebooks, speakerId: personaId, privacyMode, currentStage: stage, recentMessages });
      const matchedEntries = matches.map(({ lorebookId, lorebookName, entry, matchedKeywords }) => ({
        lorebookId, lorebookName, entryId: entry.id, title: entry.title, kind: entry.kind, priority: entry.priority, matchedKeywords,
      }));
      return { personaId, personaName, stage, autoAdvance, locked, turnsInCurrentStage, matchedEntries };
    });
    return { sessionId, privacyMode, participants };
  }

  private schedule(id: string, speakers: Iterable<string>) {
    if (this.deleting.has(id) || this.forgotten.has(id)) return;
    const pending = this.due.get(id)?.speakers ?? new Set<string>();
    for (const speaker of speakers) pending.add(speaker);
    if (pending.size) this.due.set(id, { at: Date.now() + (this.options.idleDebounceMs ?? 2500), speakers: pending });
  }
  private cancel(id: string) {
    this.due.delete(id);
    if (this.active?.source.sessionId === id) this.active.controller.abort();
  }
  private abortForPersona(id: string, domain?: Domain) {
    const job = this.active;
    if (job?.speakers.has(id) && (!domain || job.source.privacyMode === domain)) job.controller.abort();
  }
  private handle(event: RuntimeEvent) {
    if (event.type !== "message.created" && event.type !== "message.completed"
      && event.type !== "side_chat.relay_started" && event.type !== "side_chat.relay_finished") return;
    if (this.disposed || this.db.getState("restore_paused") === "true") return;
    const id = event.sessionId;
    const session = this.db.getSession(id);
    if (event.type === "side_chat.relay_started" || (event.type === "message.created" && event.message.role === "user")) {
      const job = this.active;
      if (job && (job.source.sessionId === id || (job.usingLocalPreset && resolveSideChatCapabilities(session).isLocalOnly))) {
        this.schedule(job.source.sessionId, job.speakers);
        job.controller.abort();
      }
      if (event.type === "side_chat.relay_started") this.relays.set(id, event.relayId);
      else this.forgotten.delete(id);
      return;
    }
    const src = stateSource(session);
    if (event.type === "message.completed" && src?.mode === "chat_only" && event.message.role === "assistant"
      && eligibleStageMessage(event.message, src.privacyMode)) this.schedule(id, src.participantPersonaIds);
    if (event.type !== "side_chat.relay_finished") return;
    const active = this.relays.get(id);
    if (active && active !== event.relayId) return;
    this.relays.delete(id);
    if (src?.mode !== "group_chat") return;
    const speakers = new Set<string>();
    for (const messageId of event.messageIds) {
      const m = this.db.getMessage(messageId);
      if (!m || m.sessionId !== id || m.role !== "assistant" || !eligibleStageMessage(m, src.privacyMode)) continue;
      const relay = m.metadata.groupRelay;
      const speaker = m.metadata.speakerPersonaId ?? relay?.speakerPersonaId;
      if (speaker && (!relay || relay.relayId === event.relayId) && src.participantPersonaIds.includes(speaker)) speakers.add(speaker);
    }
    this.schedule(id, speakers);
  }

  async tick(now = Date.now()) {
    if (this.active || this.disposed) return false;
    for (const [id, pending] of this.due) if (pending.at <= now) return this.process(id, pending.speakers);
    return false;
  }
  async flushSession(id: string) {
    const epoch = this.epoch;
    if (this.active) await this.active.promise;
    return epoch === this.epoch && this.process(id);
  }
  private async process(id: string, pending?: Set<string>) {
    if (this.active || this.disposed || this.deleting.has(id) || this.forgotten.has(id)
      || this.db.getState("pause_all_background") === "true" || this.db.getState("restore_paused") === "true") return false;
    this.due.delete(id);
    const session = this.db.getSession(id);
    const src = stateSource(session);
    const { spec } = resolveSideChatCapabilities(session);
    if (!src || !session || !spec || (src.privacyMode === "standard" && session.dataClass === "restricted")) return false;
    const speakers = new Set(src.participantPersonaIds.filter(pid => !pending || pending.has(pid)));
    const local = src.privacyMode === "local_only";
    if (this.runtime.isSessionActive(id) || this.relays.has(id) || (local && this.db.listSessions("bot", { includeSideChats: true })
      .some(s => s.channel === "web_sidechat" && resolveSideChatCapabilities(s).isLocalOnly && (this.relays.has(s.id) || this.runtime.isSessionActive(s.id))))) {
      this.schedule(id, speakers);
      return false;
    }
    const binding = spec.modelBinding;
    if (binding.kind === "cloud_slot" && !this.options.allowMockCloudStage && this.gateway.getSlotInfo(binding.slot).isMock) return false;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(local ? 70_000 : 20_000)]);
    const job: Job = { source: src, speakers, controller, usingLocalPreset: local, promise: Promise.resolve(false) };
    this.active = job;
    const validate = () => {
      if (signal.aborted || this.paused() || this.deleting.has(id) || this.db.getState("pause_all_background") === "true") return false;
      const live = this.db.getSession(id);
      const source = stateSource(live);
      if (!source || !sameStateSource(source, src) || (!local && live?.dataClass === "restricted")) return false;
      checkBinding(this.db, this.gateway, id, spec);
      referencedPersonas(this.db, spec);
      return true;
    };
    job.promise = (async () => {
      let changed = false;
      const evaluate = this.options.evaluator ?? evaluatePersonaStageAdvance;
      for (const member of referencedPersonas(this.db, spec)) {
        if (!speakers.has(member.id)) continue;
        if (!validate()) break;
        const doc = this.stageStore.read(src.privacyMode, member.id);
        const result = await evaluate({ db: this.db, gateway: this.gateway, sessionId: id, spec, doc, signal,
          personaName: member.name, cursorMessageId: this.stageStore.cursor(doc, id) });
        if (!result || signal.aborted) continue;
        const { committed } = this.stageStore.commitEvaluation({ ...result, domain: src.privacyMode, personaId: member.id,
          sessionId: id, expectedRevision: doc.revision, validateBeforeCommit: validate });
        changed ||= committed;
      }
      return changed;
    })().catch(() => {
      // Do not log private provider/filesystem errors. Retry unconsumed turns on the next activity.
      return false;
    }).finally(() => { this.active = undefined; });
    return job.promise;
  }

  onMessagesSupersededSync(id: string, ids: readonly string[]) {
    if (!ids.length || !stateSource(this.db.getSession(id))) return;
    this.cancel(id);
    this.stageStore.onMessagesSuperseded(id, ids);
  }
  onSessionDeleting(id: string) {
    this.cancel(id);
    this.stageStore.onSessionDeleted(id);
    this.deleting.add(id);
  }
  onSessionDeleted(id: string) {
    this.cancel(id);
    this.relays.delete(id);
    this.forgotten.delete(id);
    if (!this.deleting.delete(id)) this.stageStore.onSessionDeleted(id);
  }
  onPersonaDeletingSync(id: string) {
    this.abortForPersona(id);
    this.lorebookStore.onPersonaDeleted(id);
    this.stageStore.deletePersona(id);
  }
  onPersonaMemoryClearedSync(domain: Domain, id: string) { this.resetStage(domain, id); }
  scrubForForgetSync(input: ForgetStateInput) {
    this.active?.controller.abort();
    for (const sid of input.sessionIds) {
      this.forgotten.add(sid);
      this.cancel(sid);
    }
    this.stageStore.scrubForForgetSync(input);
    this.lorebookStore.scrubForForgetSync(input.matchTokens);
  }
  private stop() {
    this.epoch++;
    this.active?.controller.abort();
    this.due.clear();
    this.relays.clear();
  }
  async quiesce(timeoutMs = 5000) {
    this.stop();
    if (!this.active) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([this.active.promise.then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
    } finally { clearTimeout(timer); }
  }
  beginRestore() {
    this.stop();
    this.lorebookStore.beginRestore();
    try { this.stageStore.beginRestore(); }
    catch (error) { this.lorebookStore.finishRestore(false); throw error; }
  }
  markRestoreSwapped() {
    this.stop();
    this.lorebookStore.markRestoreSwapped();
    this.stageStore.markRestoreSwapped();
  }
  finishRestore(clearDerived: boolean) {
    this.stop();
    this.deleting.clear();
    this.forgotten.clear();
    this.stageStore.finishRestore(clearDerived);
    this.lorebookStore.finishRestore(clearDerived);
  }
  dispose() {
    this.disposed = true;
    this.stop();
    clearInterval(this.timer);
    this.unsubscribe();
  }
}
