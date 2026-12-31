import type { KernelDatabase } from "../../kernel/db.ts";
import type { KernelGateway } from "../../kernel/gateway.ts";
import type { RuntimeEvent } from "../../types.ts";
import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import type { AssistantRuntime } from "../core/turn_loop.ts";
import type { LocalImageService } from "../execution/local_image_service.ts";
import { checkBinding, referencedPersonas } from "../execution/side_chat_model.ts";
import { extractSideChatState } from "../execution/side_chat_state_model.ts";
import { formatStateForIllustration, hasLiveEvidence, projectStateForPrompt, readLiveState, stateSource, verifyEvidence,
  type StatePromptRequest } from "../execution/side_chat_state_prompt.ts";
import { sameStateSource, SideChatStateStore, SideChatStateUnavailableError, type ForgetStateInput,
  type StateSource } from "../execution/side_chat_state_store.ts";

export interface SideChatStateServiceOptions {
  disableBackgroundTimers?: boolean;
  idleDebounceMs?: number;
  sweepIntervalMs?: number;
  allowMockCloudState?: boolean;
}

interface Job {
  source: StateSource;
  controller: AbortController;
  usingLocalPreset: boolean;
  promise: Promise<boolean>;
}

export class SideChatStateService {
  readonly store: SideChatStateStore;
  private readonly due = new Map<string, number>();
  private readonly relays = new Map<string, string>();
  private readonly deleting = new Set<string>();
  private readonly forgotten = new Set<string>();
  private readonly unsubscribe: () => void;
  private readonly timer?: ReturnType<typeof setInterval>;
  private active?: Job;
  private disposed = false;
  private epoch = 0;

  constructor(private readonly db: KernelDatabase, private readonly gateway: KernelGateway,
    private readonly runtime: AssistantRuntime, private readonly images: LocalImageService,
    private readonly options: SideChatStateServiceOptions = {}) {
    this.store = new SideChatStateStore(db);
    this.unsubscribe = runtime.subscribe(event => this.handle(event));
    if (!options.disableBackgroundTimers) {
      this.timer = setInterval(() => { void this.tick(); }, options.sweepIntervalMs ?? 1000);
      this.timer.unref?.();
    }
  }

  private paused() {
    return this.disposed || this.db.getState("restore_paused") === "true" || this.store.isRestoring();
  }

  readStateForPrompt(params: StatePromptRequest) {
    return this.paused() ? "" : projectStateForPrompt(this.db, this.store, params);
  }

  readSceneContextForImage(sessionId: string) {
    if (this.paused()) return;
    const src = stateSource(this.db.getSession(sessionId));
    const doc = src && readLiveState(this.db, this.store, src);
    return doc ? formatStateForIllustration(doc) || undefined : undefined;
  }

  getViewForSession(sessionId: string) {
    const src = stateSource(this.db.getSession(sessionId));
    if (!src) return null;
    if (this.paused()) throw new SideChatStateUnavailableError();
    return { state: this.store.getView(src.privacyMode, sessionId, src), isLocalOnly: src.privacyMode === "local_only" };
  }

  clearStateForSession(sessionId: string, expectedVersionToken?: string) {
    const src = stateSource(this.db.getSession(sessionId));
    if (!src) return null;
    if (this.paused()) throw new SideChatStateUnavailableError();
    const result = this.store.clearSession(src.privacyMode, sessionId, expectedVersionToken, src);
    this.cancel(sessionId);
    return result;
  }

  private cancel(id: string) {
    this.due.delete(id);
    if (this.active?.source.sessionId === id) this.active.controller.abort();
  }
  private schedule(id: string) {
    if (!this.deleting.has(id) && !this.forgotten.has(id)) this.due.set(id, Date.now() + (this.options.idleDebounceMs ?? 2500));
  }
  private handle(event: RuntimeEvent) {
    if (event.type !== "message.created" && event.type !== "message.completed" && event.type !== "side_chat.deleted"
      && event.type !== "messages.superseded" && event.type !== "side_chat.relay_started" && event.type !== "side_chat.relay_finished") return;
    if (this.paused()) return;
    if (event.type === "side_chat.deleted") return this.onSessionDeleted(event.sessionId);
    if (event.type === "messages.superseded") return this.onMessagesSupersededSync(event.sessionId, event.messageIds);
    if (event.type === "side_chat.relay_started" || (event.type === "message.created" && event.message.role === "user")) {
      const id = event.sessionId;
      const session = this.db.getSession(id);
      if (this.active?.usingLocalPreset && resolveSideChatCapabilities(session).isLocalOnly) {
        this.schedule(this.active.source.sessionId);
        this.active.controller.abort();
      }
      this.cancel(id);
      if (event.type === "side_chat.relay_started") this.relays.set(id, event.relayId);
      const src = stateSource(session);
      if (src && !this.deleting.has(id) && event.type === "message.created") {
        const previous = this.db.listMessagesFromAnchor(id, null, 2).messages.at(-2);
        this.store.registerSession(src, previous?.id);
        this.forgotten.delete(id);
      }
    } else if (event.type === "message.completed" && event.message.role === "assistant" && event.message.status === "committed"
      && !event.message.metadata.truncated && stateSource(this.db.getSession(event.sessionId))?.mode === "chat_only") {
      this.schedule(event.sessionId);
    } else if (event.type === "side_chat.relay_finished") {
      const relay = this.relays.get(event.sessionId);
      if (relay && relay !== event.relayId) return;
      this.relays.delete(event.sessionId);
      if (event.messageIds.length && event.reason !== "preempted" && event.reason !== "error") this.schedule(event.sessionId);
    }
  }

  async tick(now = Date.now()) {
    if (this.active || this.disposed) return false;
    for (const [id, due] of this.due) if (due <= now) return this.process(id);
    return false;
  }
  async flushSession(sessionId: string) {
    const epoch = this.epoch;
    if (this.active) await this.active.promise;
    return epoch === this.epoch && this.process(sessionId);
  }

  private async process(id: string) {
    if (this.active || this.paused() || this.db.getState("pause_all_background") === "true" || this.deleting.has(id) || this.forgotten.has(id)) return false;
    if (this.runtime.isSessionActive(id) || this.relays.has(id)) {
      this.schedule(id);
      return false;
    }
    this.due.delete(id);
    const session = this.db.getSession(id);
    const src = stateSource(session);
    const spec = resolveSideChatCapabilities(session).spec;
    if (!session || !spec || !src || (src.privacyMode === "standard" && session.dataClass === "restricted")) return false;
    const binding = spec.modelBinding;
    if (binding.kind === "cloud_slot" && !this.options.allowMockCloudState && this.gateway.getSlotInfo(binding.slot).isMock) return false;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(src.privacyMode === "local_only" ? 70_000 : 20_000)]);
    const job: Job = { source: src, controller, usingLocalPreset: false, promise: Promise.resolve(false) };
    this.active = job;
    const validate = () => {
      if (signal.aborted || this.paused() || this.deleting.has(id) || this.db.getState("pause_all_background") === "true") return false;
      const live = this.db.getSession(id);
      const source = stateSource(live);
      if (!source || !sameStateSource(source, src) || (source.privacyMode === "standard" && live?.dataClass === "restricted")) return false;
      checkBinding(this.db, this.gateway, id, spec);
      referencedPersonas(this.db, spec);
      return true;
    };
    job.promise = (async () => {
      checkBinding(this.db, this.gateway, id, spec);
      const members = referencedPersonas(this.db, spec);
      const doc = this.store.registerSession(src);
      if (!hasLiveEvidence(this.db, doc)) return false;
      const result = await extractSideChatState({
        db: this.db, gateway: this.gateway, images: this.images, spec, doc, members, signal,
        startLocal: () => {
          if (!validate()) return false;
          const busy = this.db.listSessions("bot", { includeSideChats: true }).some(s => s.channel === "web_sidechat"
            && this.runtime.isSessionActive(s.id) && resolveSideChatCapabilities(s).isLocalOnly);
          if (busy) { this.schedule(id); return false; }
          job.usingLocalPreset = true;
          return true;
        },
      });
      if (!result || signal.aborted) return false;
      const { committed } = this.store.commitUpdate({
        ...result, domain: src.privacyMode, sessionId: id, expectedGeneration: doc.generation,
        expectedCursorId: doc.cursorMessageId, expectedBindingScope: doc.bindingScope,
        validateBeforeCommit: () => validate() && hasLiveEvidence(this.db, doc) && verifyEvidence(this.db, src, new Set(result.consumed)),
      });
      if (committed && result.more) this.schedule(id);
      return committed;
    })().catch(() => {
      // Keep the cursor unchanged. Transport and filesystem errors can contain private request data.
      return false;
    }).finally(() => { this.active = undefined; });
    return job.promise;
  }

  onMessagesSupersededSync(id: string, ids: readonly string[]) {
    if (!ids.length || !stateSource(this.db.getSession(id))) return;
    this.cancel(id);
    this.store.onMessagesSuperseded(id, ids);
  }
  onSessionDeleting(id: string) {
    this.cancel(id);
    this.store.deleteSession(id);
    this.deleting.add(id);
  }
  onSessionDeleted(id: string) {
    this.cancel(id);
    this.relays.delete(id);
    this.forgotten.delete(id);
    if (!this.deleting.delete(id)) this.store.deleteSession(id);
  }
  onPersonaDeletingSync(id: string) {
    if (this.active?.source.participantPersonaIds.includes(id)) this.active.controller.abort();
    this.store.onPersonaDeleted(id);
  }
  scrubForForgetSync(input: ForgetStateInput) {
    this.active?.controller.abort();
    for (const sid of input.sessionIds) this.forgotten.add(sid);
    for (const sid of this.store.scrubForForgetSync(input)) this.cancel(sid);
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
  beginRestore() { this.stop(); this.store.beginRestore(); }
  markRestoreSwapped() { this.stop(); this.store.markRestoreSwapped(); }
  finishRestore(clearDerived: boolean) {
    this.stop();
    this.deleting.clear();
    this.forgotten.clear();
    this.store.finishRestore(clearDerived);
  }
  dispose() {
    this.disposed = true;
    this.stop();
    clearInterval(this.timer);
    this.unsubscribe();
  }
}
