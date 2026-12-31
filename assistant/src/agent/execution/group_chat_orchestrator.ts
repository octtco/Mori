import type { KernelDatabase } from "../../kernel/db.ts";
import type { KernelGateway } from "../../kernel/gateway.ts";
import type {
  ActiveRelay, GroupRelayMetadata, MessageRecord, ModelInputMessage, ModelStreamRequest, PersonaCard, RelayReason,
  SessionRecord, SideChatSpec,
} from "../../types.ts";
import { resolveEffectiveDataClass } from "../../kernel/gateway.ts";
import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import { materializeWireImages } from "../core/context_builder.ts";
import { estimateTokens, resolveContextWindow } from "../model_wire/token_estimation.ts";
import type { AssistantRuntime, SendMessageInput, SessionConcurrencyController } from "../core/turn_loop.ts";
import { newTraceId } from "../observability/trace_context.ts";
import { checkBinding, referencedPersonas, streamBoundModel } from "./side_chat_model.ts";

export type BatonResult =
  | { kind: "committed"; message: MessageRecord }
  | { kind: "aborted"; message?: MessageRecord }
  | { kind: "failed"; message?: MessageRecord; error: string };
export type Projection = ModelInputMessage & { sourceMessageIds: string[] };
export class RelayConflict extends Error {}

export function mentionedSpeakers(content: string, members: PersonaCard[]) {
  const longestFirst = [...members].sort((a, b) => b.name.length - a.name.length);
  const ids = new Set<string>();
  for (let i = content.indexOf("@"); i >= 0; i = content.indexOf("@", i + 1)) {
    const speaker = longestFirst.find(p => content.startsWith(p.name, i + 1));
    if (speaker) { ids.add(speaker.id); i += speaker.name.length; }
  }
  return [...ids];
}

function projectSources(history: MessageRecord[], members: PersonaCard[], speaker: string | undefined) {
  const sources: Projection[] = [];
  const group = members.length > 1;
  for (const msg of history) {
    const visible = msg.status === "committed" || (msg.status === "interrupted" && msg.content.trim().length > 0);
    if (!visible || msg.metadata.superseded || !["user", "assistant"].includes(msg.role)) continue;
    const author = msg.metadata.groupRelay?.speakerPersonaId;
    const self = msg.role === "assistant" && (!group || author === speaker);
    let content = msg.role === "assistant"
      ? msg.content.replace(/\n*[\[【]\s*已配插图\s*[:：][^\n\]】]{0,400}[\]】]\s*/g, "").trimEnd()
      : msg.content;
    if (author && !self) {
      const name = msg.metadata.speakerName ?? members.find(p => p.id === author)?.name ?? author;
      content = "[" + name + "]: " + content;
    } else if (group && msg.role === "user") {
      content = "[用户]: " + content;
    }
    sources.push({ role: self ? "assistant" : "user", content, dataClass: msg.dataClass, sourceMessageIds: [msg.id] });
  }
  return sources;
}

function mergeSources(rows: Projection[]) {
  const result: Projection[] = [];
  for (const row of rows) {
    const prev = result.at(-1);
    if (prev?.role !== row.role) {
      result.push({ ...row, sourceMessageIds: [...row.sourceMessageIds], ...(row.images && { images: [...row.images] }) });
      continue;
    }
    prev.content += "\n\n" + row.content;
    prev.sourceMessageIds.push(...row.sourceMessageIds);
    if (row.images) (prev.images ??= []).push(...row.images);
    prev.dataClass = resolveEffectiveDataClass([prev.dataClass, row.dataClass]);
  }
  return result;
}

function attachImages(rows: Projection[], history: MessageRecord[], workspaceDir: string, local: boolean) {
  if (local) return rows;
  const byId = new Map(history.map(m => [m.id, m.metadata.images]));
  for (const row of rows) {
    const files = row.sourceMessageIds.flatMap(id => byId.get(id) ?? []);
    if (files.length) row.images = materializeWireImages(workspaceDir, files);
  }
  return rows;
}

export function projectHistory(history: MessageRecord[], members: PersonaCard[], speaker: string | undefined, workspaceDir: string, local: boolean) {
  return attachImages(mergeSources(projectSources(history, members, speaker)), history, workspaceDir, local);
}

export function windowHistory(rows: Projection[], instructions: string, window: number, output: number, triggerId?: string,
  imageCounts = new Map<string, number>()) {
  const fixed = estimateTokens(instructions) + output + 32;
  const cost = (m: Projection) => {
    const images = m.images?.length ?? m.sourceMessageIds.reduce((n, id) => n + (imageCounts.get(id) ?? 0), 0);
    return estimateTokens(m.content) + 8 + images * 1200;
  };
  if (fixed >= window) throw new Error("Side chat prefix exceeds model window.");
  const hint: Projection = { role: "user", content: "请按场景自然续演。", sourceMessageIds: [], dataClass: "public" };
  const suffix = rows.at(-1)?.role !== "user";
  let start = rows.length, total = fixed + (suffix ? cost(hint) : 0);
  // Walk source messages backwards before merging, so even the director's single user block can slide.
  while (start > 0) {
    const row = rows[start - 1]!;
    const next = total + cost(row);
    if (next + (row.role === "assistant" ? cost(hint) : 0) > window) break;
    total = next;
    start--;
  }
  const retained = rows.slice(start);
  if ((rows.length && !retained.length) || (triggerId && !retained.some(r => r.sourceMessageIds.includes(triggerId)))) {
    throw new Error("Side chat trigger or latest message exceeds model window.");
  }
  const result = mergeSources(retained);
  if (result[0]?.role === "assistant") result.unshift(hint);
  if (suffix) result.push(hint);
  if (result.reduce((n, row) => n + cost(row), fixed) > window || result.at(-1)?.role !== "user"
    || result.some((m, i) => m.role !== (i % 2 ? "assistant" : "user"))) throw new Error("Invalid side chat window.");
  return result;
}

export interface Scene {
  session: SessionRecord; spec: SideChatSpec; members: PersonaCard[]; history: MessageRecord[];
  triggerId?: string; allowRestricted?: boolean;
  directorReservations?: number;
}

export interface PersonaMemoryBudgetRequest {
  windowTokens: number;
  baseInstructionTokens: number;
  maxOutputTokens: number;
  reservedHistoryTokens: number;
}

export type BatonContext =
  | { kind: "director" }
  | { kind: "alcor"; identity: string; profile: string; globalMemory: string }
  | {
      kind: "persona";
      speakerId: string;
      profile: string;
      baton?: GroupRelayMetadata;
      readState?: (budget: PersonaMemoryBudgetRequest) => string;
      readMemory?: (budget: PersonaMemoryBudgetRequest) => string;
    };

export const DRAW_INTENT_RE = /(?:画|插图|配图|生图|特写|换衣服|换装|换角度|重绘|给我看|看看你|继续画|恢复配图|再来一张)/;
export const DRAW_PAUSE_RE = /(?:别|不要|不用|暂停|停止|先别|勿)(?:再)?(?:画图|配图|生图|插图|画了|画啦|画吧|画(?=[，。！？、\s]|$))/;

export function hasExplicitDrawIntent(text: string): boolean {
  return DRAW_INTENT_RE.test(text) && !DRAW_PAUSE_RE.test(text);
}

export function illustrationBudget(scene: Scene, baton: GroupRelayMetadata | undefined, maxPerTurn: number) {
  if (scene.spec.illustrationMode !== "model" || !maxPerTurn) return 0;
  let latest: string | undefined;
  for (let i = scene.history.length - 1; i >= 0; i--) {
    const message = scene.history[i]!;
    if (message.role !== "user") continue;
    latest ??= message.content;
    if (DRAW_PAUSE_RE.test(message.content)) return 0;
    if (hasExplicitDrawIntent(message.content)) break;
  }
  if (scene.spec.mode === "chat_only") return maxPerTurn;
  if (!baton || (!baton.isBudgetLastBaton && !hasExplicitDrawIntent(latest ?? ""))) return 0;
  // Relay history holds commit-time snapshots, before director jobs publish their images.
  const used = scene.history.reduce((n, m) => m.metadata.groupRelay?.relayId === baton.relayId
    ? n + (m.metadata.generatedImages?.length ?? 0) : n, scene.directorReservations ?? 0);
  return Math.max(0, maxPerTurn - used);
}

export function buildBatonRequest(
  scene: Scene,
  context: { workspaceDir: string; output: number; window?: number; batonContext: BatonContext },
  signal: AbortSignal,
  traceId: string,
): ModelStreamRequest {
  const { spec, session, members, history, triggerId } = scene;
  const binding = spec.modelBinding;
  if (binding.kind === "default_slot") throw new Error("Missing model.");
  const { batonContext } = context;
  const director = batonContext.kind === "director";
  const group = spec.mode === "group_chat";
  const baton = batonContext.kind === "persona" ? batonContext.baton : undefined;
  const speaker = director ? "director" : batonContext.kind === "persona" ? batonContext.speakerId : undefined;
  if (batonContext.kind === "persona" && baton && baton.speakerPersonaId !== batonContext.speakerId) {
    throw new Error("Speaker identity mismatch.");
  }
  const card = members.find(m => m.id === speaker);
  const roster = members.map(({ id, name }) => ({ id, name }));
  const local = binding.kind === "local_preset";
  const window = local ? binding.contextWindowTokens : context.window ?? resolveContextWindow(binding.model);
  const maxOutputTokens = Math.min(director ? 128 : context.output, Math.floor(window / 3));
  const rows = projectSources(history, members, speaker);
  const counts = new Map(history.map(m => [m.id, local ? 0 : m.metadata.images?.length ?? 0]));

  const roleHeader = director
    ? `你是群聊导演。成员 ${JSON.stringify(roster)}。仅返回 {"action":"speak","personaId":"成员ID"} 或 {"action":"stop"}。不要连续选择同一成员。`
    : batonContext.kind === "persona" && card
      ? `你是${card.name}。仅以自己的身份回答。\n${card.content}`
      : batonContext.kind === "alcor"
        ? batonContext.identity || "你是 Alcor，只进行对话。"
        : card ? `你是${card.name}。仅以自己的身份回答。\n${card.content}` : "你是 Alcor，只进行对话。";

  const profileText = batonContext.kind === "director" ? "" : batonContext.profile;
  const baseParts = [
    spec.scenePrompt,
    roleHeader,
    group && !director && "群聊成员：" + members.map(m => m.name).join("、"),
    profileText,
  ].filter(Boolean);
  const tailParts = [
    !director && baton?.isBudgetLastBaton && "这是本轮最后一棒，请自然收尾，不再邀请他人接话。",
    "仅输出文本，不调用工具。",
  ].filter(Boolean);

  let memoryText = "";
  if (batonContext.kind === "alcor") {
    memoryText = batonContext.globalMemory;
  } else if (batonContext.kind === "persona" && (batonContext.readMemory || batonContext.readState)) {
    const baseText = [...baseParts, ...tailParts].join("\n\n");
    const rowCost = (r: Projection) => {
      const images = r.sourceMessageIds.reduce((n, id) => n + (counts.get(id) ?? 0), 0);
      return estimateTokens(r.content) + 8 + images * 1200;
    };
    // Reserve full cost of trigger row PLUS every in-turn baton generated after trigger so memory NEVER causes windowHistory overflow!
    const triggerIdx = triggerId ? rows.findIndex((r) => r.sourceMessageIds.includes(triggerId)) : rows.length - 1;
    const requiredTailRows = triggerIdx >= 0 ? rows.slice(triggerIdx) : rows.slice(-1);
    const tailCost = requiredTailRows.reduce((sum, r) => sum + rowCost(r), 0);
    const hintCost = (rows.at(-1)?.role !== "user" ? 20 : 0) + (requiredTailRows[0]?.role === "assistant" ? 20 : 0);
    const reservedHistoryTokens = Math.max(tailCost + hintCost + 48, Math.min(512, Math.floor(window * 0.25)));
    for (const read of [batonContext.readState, batonContext.readMemory]) {
      const candidate = read?.({
        windowTokens: window,
        baseInstructionTokens: estimateTokens(baseText + memoryText) + 32,
        maxOutputTokens,
        reservedHistoryTokens,
      });
      if (!candidate) continue;
      const combined = [memoryText, candidate].filter(Boolean).join("\n\n");
      const testInstructions = [...baseParts, combined, ...tailParts].filter(Boolean).join("\n\n");
      const totalWithCandidate = estimateTokens(testInstructions) + maxOutputTokens + 32 + tailCost + hintCost;
      if (totalWithCandidate <= window) memoryText = combined;
    }
  }

  const instructions = [...baseParts, memoryText, ...tailParts].filter(Boolean).join("\n\n");
  const retained = windowHistory(rows, instructions, window, maxOutputTokens, triggerId, counts);
  const messages = attachImages(retained, history, context.workspaceDir, local);
  return {
    sessionId: session.id, taskKind: "side_chat", traceId, signal, instructions, maxOutputTokens, messages,
    roleSlot: binding.kind === "cloud_slot" ? binding.slot : "companion", allowRestrictedModelEgress: !local && scene.allowRestricted,
    contextDataClasses: [session.dataClass, "personal"], tools: [], queryPreview: "",
    metadata: { cacheLane: `${group ? "group" : "chat"}:${speaker ?? "alcor"}` },
  };
}

interface Entry extends ActiveRelay { controller: AbortController }
interface RelayResult { relayStatus: RelayReason; assistantMessages: MessageRecord[]; assistantMessage?: MessageRecord; error?: string }
export interface RelayHandle {
  session: SessionRecord;
  userMessage?: MessageRecord;
  relayId: string;
  traceId: string;
  supersededIds?: string[];
  completion: Promise<RelayResult>;
}

function deterministicSpeaker({ members, history }: Scene) {
  const lastSpeaker = history.at(-1)?.metadata.groupRelay?.speakerPersonaId;
  const latestUser = history.findLast(m => m.role === "user")?.content ?? "";
  // Match the longest name at each position, so 安娜 never counts as a mention of 安.
  const byLength = [...members].sort((a, b) => b.name.length - a.name.length);
  for (let i = 0; i < latestUser.length; i++) {
    const mentioned = byLength.find(member => latestUser.startsWith(member.name, i));
    if (!mentioned) continue;
    if (mentioned.id !== lastSpeaker) return mentioned.id;
    i += mentioned.name.length - 1;
  }
  const recency = members.map(({ id }) => ({
    id,
    last: history.findLastIndex(m => m.status === "committed" && m.metadata.groupRelay?.speakerPersonaId === id),
  }));
  return recency.sort((a, b) => a.last - b.last)[0]!.id;
}

export class GroupChatOrchestrator {
  private readonly activeRelays = new Map<string, Entry>();
  private readonly recent = new Map<string, { expires: number; handle: RelayHandle }>();
  constructor(private db: KernelDatabase, private gateway: KernelGateway, private runtime: AssistantRuntime,
    private concurrency: SessionConcurrencyController) {}

  active(id: string): ActiveRelay | undefined {
    const entry = this.activeRelays.get(id);
    if (entry) return { relayId: entry.relayId, phase: entry.phase, maxBatons: entry.maxBatons };
  }
  abort(id: string, expectedRelayId?: string, reason = "aborted") {
    const entry = this.activeRelays.get(id);
    if (!entry || (expectedRelayId !== undefined && entry.relayId !== expectedRelayId)) return false;
    entry.controller.abort(reason);
    return true;
  }
  abortAll() { for (const id of this.activeRelays.keys()) this.abort(id); }
  reset() { this.activeRelays.clear(); this.recent.clear(); }
  forget(id: string) { for (const [key, cached] of this.recent) if (cached.handle.session.id === id) this.recent.delete(key); }

  private scene(id: string, allowRestricted = false): Scene {
    this.runtime.assertSessionAdmission(id);
    const session = this.db.getSession(id);
    const { spec } = resolveSideChatCapabilities(session);
    if (!session || session.status !== "active" || spec?.mode !== "group_chat") throw new Error("Invalid group chat.");
    checkBinding(this.db, this.gateway, id, spec);
    const members = referencedPersonas(this.db, spec);
    return { session, spec, members, history: [], allowRestricted };
  }

  submitUserTurn(input: SendMessageInput) {
    const { content, dataClass, images, session, policy, members } = this.runtime.prepareMessage(input);
    if (policy.spec?.mode !== "group_chat" || session.status !== "active") throw new Error("Invalid group chat.");
    const scene: Scene = { session, spec: policy.spec, members, history: [],
      allowRestricted: policy.allowCloudEgress && input.allowRestrictedModelEgress };
    const id = scene.session.id;
    const existing = input.clientMutationId && this.db.findMessageByClientMutationId(id, input.clientMutationId);
    if (existing) return { deduplicated: true as const, userMessage: existing, session: scene.session };
    this.abort(id, undefined, "preempted");
    const traceId = input.traceId ?? newTraceId();
    const user = this.db.insertMessage({
      sessionId: id, role: "user", status: "committed", content, dataClass,
      metadata: { traceId, userAuthored: true, learningEligible: false, originDevice: input.originDevice,
        clientMutationId: input.clientMutationId, clientPayloadDigest: input.clientPayloadDigest, revisedFromMessageId: input.revisedFromMessageId, ...(images.length && { images }) },
    });
    scene.triggerId = user.id;
    return this.start(scene, traceId, user, mentionedSpeakers(content, scene.members));
  }

  continue(id: string, count?: number, key?: string, named: string[] = []) {
    const scene = this.scene(id);
    if (count !== undefined && !Number.isInteger(count)) throw new Error("Invalid count.");
    if (named.some(target => !scene.members.some(member => member.id === target))) {
      throw new Error("targetPersonaId must identify an active participant.");
    }
    const cacheKey = id + ":" + key;
    for (const [k, v] of this.recent) if (v.expires <= Date.now()) this.recent.delete(k);
    if (key && this.recent.has(cacheKey)) return this.recent.get(cacheKey)!.handle;
    if (this.active(id)) throw new RelayConflict("Relay already running.");
    const handle = this.start(scene, newTraceId(), undefined, named, count);
    if (key) {
      if (this.recent.size >= 128) this.recent.delete(this.recent.keys().next().value!);
      this.recent.set(cacheKey, { expires: Date.now() + 60_000, handle });
    }
    return handle;
  }

  regenerate(id: string, target: MessageRecord, allowRestricted: boolean) {
    const scene = this.scene(id, allowRestricted);
    if (this.active(id)) throw new RelayConflict("Relay already running.");
    const speaker = target.metadata.groupRelay?.speakerPersonaId;
    const history = this.db.listMessages(id);
    const index = history.findIndex(m => m.id === target.id);
    if (target.role !== "assistant" || index < 0 || !speaker || !scene.members.some(p => p.id === speaker)) throw new Error("Invalid regeneration target.");
    scene.history = history.slice(0, index);
    scene.triggerId = scene.history.findLast(m => m.role === "user")?.id;
    const traceId = newTraceId();
    this.runtime.batonRequest(scene, new AbortController().signal, traceId, {
      relayId: "", speakerPersonaId: speaker, batonIndex: 0, maxBatons: 1, isBudgetLastBaton: true,
    });
    const supersededIds = this.db.supersedeMessagesFrom(id, target.id, "regenerate");
    this.runtime.notifyMessagesSupersededSync(id, supersededIds);
    this.runtime.emit({ type: "messages.superseded", sessionId: id, messageIds: supersededIds });
    return { ...this.start(scene, traceId, undefined, [speaker], 1), supersededIds };
  }

  private start(scene: Scene, traceId: string, user?: MessageRecord, named: string[] = [], count?: number): RelayHandle {
    const sessionId = scene.session.id, relayId = crypto.randomUUID();
    const maxBatons = Math.min(6, Math.max(1, count ?? scene.spec.maxAutoReplies ?? 4));
    const entry: Entry = { relayId, maxBatons, phase: "queued", controller: new AbortController() };
    this.activeRelays.set(sessionId, entry);
    const completion = this.concurrency.runInSession(sessionId, "foreground", () => this.run(scene, traceId, entry, named));
    this.runtime.emit({ type: "side_chat.relay_started", sessionId, relayId, maxBatons });
    if (user) this.runtime.emit({ type: "message.created", sessionId, message: user });
    return { session: scene.session, userMessage: user, traceId, relayId, completion };
  }

  private async choose(scene: Scene, signal: AbortSignal, traceId: string, first: boolean) {
    if (scene.spec.directorMode === "deterministic") return deterministicSpeaker(scene);
    const timeout = AbortSignal.timeout(scene.spec.modelBinding.kind === "local_preset" ? 15_000 : 8_000);
    const combined = AbortSignal.any([signal, timeout]);
    const req = this.runtime.batonRequest(scene, combined, traceId, "director");
    const read = async () => {
      let text = "";
      for await (const chunk of streamBoundModel(this.db, this.gateway, req, this.runtime.modelTraceStore)) {
        combined.throwIfAborted();
        if (chunk.type === "delta") text += chunk.text;
        if (chunk.type === "tool_call" || (chunk.type === "completed" && chunk.toolCalls?.length)) throw new Error("Unexpected director tool call.");
        if (chunk.type === "completed") text = chunk.text || text;
      }
      return text;
    };
    let raw: string;
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(combined.reason);
    combined.addEventListener("abort", cancel, { once: true });
    try { raw = await Promise.race([read(), cancelled.promise]); }
    catch (e) {
      signal.throwIfAborted();
      if (timeout.aborted) return deterministicSpeaker(scene);
      throw e;
    } finally { combined.removeEventListener("abort", cancel); }
    signal.throwIfAborted();
    let choice: { action?: string; personaId?: string } | null;
    const json = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
    try {
      choice = JSON.parse(json);
    } catch {
      return deterministicSpeaker(scene);
    }
    if (choice?.action === "stop" && !first) return null;
    const id = choice?.personaId;
    if (choice?.action !== "speak" || !scene.members.some(m => m.id === id)
      || scene.history.at(-1)?.metadata.groupRelay?.speakerPersonaId === id) return deterministicSpeaker(scene);
    return id!;
  }

  private async run(scene: Scene, traceId: string, entry: Entry, named: string[]): Promise<RelayResult> {
    const { relayId, maxBatons, controller: { signal } } = entry;
    const sessionId = scene.session.id, assistantMessages: MessageRecord[] = [];
    let reason: RelayReason = "completed";
    const trace = this.runtime.modelTraceStore;
    try {
      // A preempted relay may have persisted its interrupted output while this one was queued.
      scene.history = this.db.listMessages(sessionId);
      trace?.startRun({ traceId, rootKind: "user_turn", sessionId });
      for (let batonIndex = 0; batonIndex < maxBatons; batonIndex++) {
        signal.throwIfAborted();
        entry.phase = "directing";
        const speaker = named.shift() ?? await this.choose(scene, signal, traceId, batonIndex === 0);
        signal.throwIfAborted();
        if (speaker === null) { reason = "director_stop"; break; }
        entry.phase = "generating";
        const meta = { relayId, batonIndex, maxBatons, isBudgetLastBaton: batonIndex === maxBatons - 1, speakerPersonaId: speaker };
        const result = await this.runtime.executeSingleBaton(scene, signal, traceId, meta);
        if (result.kind === "committed") {
          assistantMessages.push(result.message);
          scene.history.push(result.message);
        } else {
          reason = result.kind === "failed" ? "error" : "aborted";
          break;
        }
      }
    } catch { reason = "error"; }
    finally {
      if (signal.aborted) reason = signal.reason === "preempted" ? "preempted" : "aborted";
      if (this.activeRelays.get(sessionId)?.relayId === relayId) this.activeRelays.delete(sessionId);
      this.runtime.emit({ type: "side_chat.relay_finished", sessionId, relayId, reason, messageIds: assistantMessages.map(m => m.id) });
      trace?.finishRun(traceId, reason === "error" ? "error" : signal.aborted ? "aborted" : "ok");
    }
    return { relayStatus: reason, assistantMessages, assistantMessage: assistantMessages.at(-1),
      ...(reason === "error" && { error: "side_chat_relay_failed" }) };
  }
}
