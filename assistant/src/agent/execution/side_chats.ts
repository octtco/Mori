import { createHash } from "node:crypto";
import type { SideChatSpec, ModelRoleSlot, SideChatRecord, StoredDataClass, SideChatPrivacyMode } from "../../types.ts";
import { resolveSideChatCapabilities, validateSideChatSpec, validSideId } from "../cognition/side_chat_policy.ts";
import { BindingError, checkBinding, LiveSlotDescriptorRegistry, referencedPersonas, streamBoundModel } from "./side_chat_model.ts";
import { LocalModelConflict, LocalModelStore } from "./local_models.ts";
import type { LocalImageService } from "./local_image_service.ts";
import { PersonaStore } from "./persona_store.ts";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern, type KernelGateway } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { MemoryModule } from "../extensions/types.ts";
import type { IdentityStore } from "../identity/identity_store.ts";
import { purgeToolReplays } from "../core/tool_replay_store.ts";
import { deriveSafeTitle } from "../core/context_builder.ts";
import { COMPANION_PROTOCOL_PREFIX, type AssistantRuntime } from "../core/turn_loop.ts";
import { buildTraceCarrier, getCurrentTraceContext, newSpanId, newTraceId, runWithTraceContext } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";

export const DEFAULT_SIDE_CHAT_TOPIC = "新旁聊";

const PLACEHOLDER_SIDE_TOPIC_RE = /^(?:新旁聊|new side chat|(?:旁聊|side chat)\s*[·•\-]\s*\d{1,2}:\d{2})$/i;

export function isPlaceholderSideChatTopic(topic: string | null | undefined): boolean {
  const trimmed = (topic ?? "").trim();
  return !trimmed || PLACEHOLDER_SIDE_TOPIC_RE.test(trimmed);
}

function cleanGeneratedSideTitle(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? "";
  let cleaned = firstLine
    .replace(/^(?:标题|主题|title|topic)\s*[:：\-]\s*/i, "")
    .replace(/^[\s"'`“”‘’「」『』《》【】\[\]()（）*#\-—·•]+/, "")
    .replace(/[\s"'`“”‘’「」『』《》【】\[\]()（）*#\-—·•。！？!?.,，；;：:]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(cleaned);
  if (chars.length > 24) cleaned = chars.slice(0, 24).join("").trim();
  if (Array.from(cleaned).length < 2 || isPlaceholderSideChatTopic(cleaned)) return "";
  return cleaned;
}

interface RawSide {
  session_id: string;
  parent_session_id: string;
  anchor_message_id: string | null;
  topic: string;
  status: SideChatRecord["status"];
  distilled_summary: string | null;
  distilled_refs_json: string;
  created_at: string;
  updated_at: string;
}

interface PendingAutoTitle {
  fallbackTopic: string;
  userContent: string;
  dataClass: StoredDataClass;
}

type CreateSideChat = Partial<Omit<SideChatSpec, "version" | "modelBinding">> & {
  parentSessionId?: string;
  anchorMessageId?: string | null;
  topic?: string;
  modelSlot?: ModelRoleSlot;
  presetId?: string;
};
const editable = ["includeAnchorNeighbors", "topic", "scenePrompt", "maxAutoReplies", "includeUserProfile", "directorMode", "illustrationMode", "allowCrossSessionPersonaMemory"];
const legacy = ["topic", "parentSessionId", "anchorMessageId"];
const allowed = new Set([...legacy, ...editable, "anchorExcerpt", "modelSlot", "presetId", "mode", "privacyMode", "personaId", "participantPersonaIds"]);
const pullGroupAllowed = new Set(["additionalPersonaIds", ...editable]);

export class PullGroupConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PullGroupConflict";
  }
}

export interface SideChatPersonaMemoryHooks {
  onSessionDeleting?: (sessionId: string) => Promise<void> | undefined;
  onSessionDeleted?: (sessionId: string) => void;
  onPersonaDeletingSync?: (personaId: string) => void;
}

function validateForStorage(spec: SideChatSpec) {
  const validated = validateSideChatSpec(spec);
  const excerpt = validated.anchorExcerpt;
  if (excerpt && (classifyLocalSensitivity(excerpt).level === "secret" || detectInlineSecretPattern([excerpt]))) {
    throw new Error("Anchor excerpt must not contain credentials.");
  }
  const prompt = validated.scenePrompt;
  if (prompt && (classifyLocalSensitivity(prompt).level === "secret" || detectInlineSecretPattern([prompt]))) {
    throw new Error("Scene prompt must not contain credentials.");
  }
  return validated;
}

export class SideChatConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SideChatConflictError";
  }
}

export class SideChatManager {
  readonly personas: PersonaStore;
  readonly presets: LocalModelStore;
  private readonly inFlightDistills = new Map<string, Promise<SideChatRecord>>();
  private readonly pendingLlmTitles = new Map<string, PendingAutoTitle>();
  private readonly inFlightTitleTasks = new Map<string, Promise<SideChatRecord | null>>();
  private readonly recentPulls = new Map<string, { expires: number; digest: string; sessionId: string }>();
  private personaMemoryHooks?: SideChatPersonaMemoryHooks;

  constructor(
    private readonly db: KernelDatabase,
    private readonly runtime: AssistantRuntime,
    private readonly memory: MemoryModule,
    private readonly gateway?: KernelGateway,
    private readonly identity?: IdentityStore,
    private traceStore?: TraceStore,
    private readonly localImageService?: LocalImageService,
  ) {
    this.runtime.onSideBindingChanged = id => {
      const sideChat = this.getSideChat(id);
      if (sideChat) this.runtime.emit({ type: "side_chat.updated", sideChat });
    };
    this.personas = new PersonaStore(db);
    this.presets = new LocalModelStore(db);
    this.runtime.subscribe((event) => {
      if (event.type === "message.created" && event.message.role === "user") {
        const isSys = event.message.metadata.systemContinuation === true
          || (event.message.metadata.userAuthored !== true && /^\[系统通知：用户已(?:批准|在对话提权卡片中批准)/.test(event.message.content.trim()));
        this.autoTitleFromFirstMessage(event.sessionId, event.message.content, event.message.dataClass, isSys);
      } else if (event.type === "message.completed" && event.message.role === "assistant") {
        void this.maybeSummarizeSideChatTitle(event.sessionId, event.message.content);
      }
    });
  }

  public setTraceStore(traceStore: TraceStore): void {
    this.traceStore = traceStore;
  }

  public setPersonaMemoryHooks(hooks: SideChatPersonaMemoryHooks | undefined): void {
    this.personaMemoryHooks = hooks;
    this.personas.setOnBeforeDelete(hooks?.onPersonaDeletingSync);
  }

  public clearRecentPulls(): void {
    this.recentPulls.clear();
  }

  private describe(id: string): Partial<SideChatRecord> {
    const policy = resolveSideChatCapabilities(this.db.getSession(id));
    if (policy.corrupt) return { corrupt: true, corruptReason: policy.corruptReason, learningEligible: false };
    if (!policy.spec) return {};
    const { version, ...fields } = policy.spec;
    try {
      if (fields.modelBinding.kind === "local_preset") this.presets.get(fields.modelBinding.presetId);
      const participants = referencedPersonas(this.db, policy.spec).map(({ id, name, avatar, color, tagline }) => ({
        id, name, avatar, color, tagline,
      }));
      return { ...fields, participants, learningEligible: policy.allowLearning };
    } catch {
      return { ...fields, corrupt: true, corruptReason: "Missing or unsafe side chat reference.", learningEligible: false };
    }
  }

  private map(r: RawSide): SideChatRecord {
    return {
      ...this.describe(r.session_id),
      sessionId: r.session_id, parentSessionId: r.parent_session_id, anchorMessageId: r.anchor_message_id, spaceId: null,
      topic: r.topic, status: r.status, distilledSummary: r.distilled_summary,
      distilledRefs: JSON.parse(r.distilled_refs_json), createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  public listSideChats(parentSessionId?: string): SideChatRecord[] {
    const rows = parentSessionId
      ? this.db.raw.query<RawSide, [string]>("SELECT * FROM side_chats WHERE parent_session_id = ? ORDER BY created_at DESC").all(parentSessionId)
      : this.db.raw.query<RawSide, []>("SELECT * FROM side_chats ORDER BY created_at DESC LIMIT 100").all();
    return rows.map((r) => this.map(r));
  }

  public getSideChat(id: string): SideChatRecord | null {
    const r = this.db.raw.query<RawSide, [string]>("SELECT * FROM side_chats WHERE session_id = ?").get(id);
    return r ? this.map(r) : null;
  }

  private resolveParent(id?: string) {
    const parent = id === undefined ? this.db.getOrCreatePrimaryBotSession() : this.db.getSession(id);
    if (!parent || parent.kind !== "bot" || parent.channel === "web_sidechat") throw new Error("Valid bot parent required.");
    return parent;
  }

  public capabilities(parentSessionId?: string, caps: {
    personaMemory?: boolean; groupMemoryToggle?: boolean; trustedPresetSwitch?: boolean;
  } = {}) {
    const parentId = this.resolveParent(parentSessionId).id;
    const models = this.gateway ? LiveSlotDescriptorRegistry.availableModels(this.gateway, parentId) : [];
    const catalog = caps.trustedPresetSwitch && this.gateway
      ? LiveSlotDescriptorRegistry.settings.get(this.gateway)?.conversationCatalog() : undefined;
    const features = {
      ...(caps.personaMemory && { pullGroup: true, personaMemory: true, personaRecents: true }),
      ...(caps.groupMemoryToggle && { groupMemoryToggle: true }),
      ...(caps.trustedPresetSwitch && { trustedPresetSwitch: true }),
    };
    return {
      version: 2,
      cloud: { defaultSlot: "companion", models, ...catalog },
      local: { presetCount: this.presets.list().length, hostLabel: this.db.getLocalDeviceIdentity().label },
      ...(Object.keys(features).length && { features }),
    };
  }

  public pullGroupFromDirect(
    sourceSessionId: string,
    input: Record<string, unknown>,
    idempotencyKey?: string,
  ): { sideChat: SideChatRecord; replayed: boolean } {
    this.runtime.assertAcceptingTurns();
    const trimmedSourceId = sourceSessionId.trim();
    this.runtime.assertSessionAdmission(trimmedSourceId);
    if (Object.keys(input).some((k) => !pullGroupAllowed.has(k))) {
      throw new Error("Invalid pull-group field.");
    }
    const additionalRaw = input.additionalPersonaIds;
    if (!Array.isArray(additionalRaw) || additionalRaw.length < 1 || additionalRaw.length > 3 || !additionalRaw.every(validSideId)) {
      throw new Error("additionalPersonaIds must contain 1 to 3 valid persona IDs.");
    }
    const additionalPersonaIds = additionalRaw as string[];
    if (new Set(additionalPersonaIds).size !== additionalPersonaIds.length) {
      throw new Error("Duplicate additionalPersonaIds.");
    }

    const sourceSide = this.getSideChat(trimmedSourceId);
    const sourceSession = this.db.getSession(trimmedSourceId);
    if (!sourceSide || !sourceSession || sourceSession.status !== "active") {
      throw new Error("Source side chat not found.");
    }
    const policy = resolveSideChatCapabilities(sourceSession);
    if (policy.corrupt || !policy.spec || policy.spec.mode !== "chat_only" || !policy.spec.personaId) {
      throw new Error("Source side chat must be an active 1v1 persona chat.");
    }
    if (additionalPersonaIds.includes(policy.spec.personaId)) {
      throw new Error("additionalPersonaIds must not duplicate the source persona.");
    }

    const participantPersonaIds = [policy.spec.personaId, ...additionalPersonaIds];
    if (input.topic !== undefined && typeof input.topic !== "string") throw new Error("Invalid topic.");
    if (input.scenePrompt !== undefined && input.scenePrompt !== null && typeof input.scenePrompt !== "string") {
      throw new Error("Invalid scenePrompt.");
    }
    if (input.includeUserProfile !== undefined && typeof input.includeUserProfile !== "boolean") {
      throw new Error("Invalid includeUserProfile.");
    }
    if (input.maxAutoReplies !== undefined && (typeof input.maxAutoReplies !== "number" || !Number.isInteger(input.maxAutoReplies) || input.maxAutoReplies < 2 || input.maxAutoReplies > 6)) {
      throw new Error("Invalid maxAutoReplies.");
    }
    if (input.directorMode !== undefined && input.directorMode !== "auto" && input.directorMode !== "deterministic") {
      throw new Error("Invalid directorMode.");
    }
    if (input.allowCrossSessionPersonaMemory !== undefined && typeof input.allowCrossSessionPersonaMemory !== "boolean") {
      throw new Error("Invalid allowCrossSessionPersonaMemory.");
    }
    if (idempotencyKey !== undefined && idempotencyKey.trim().length > 120) {
      throw new Error("Idempotency-Key exceeds maximum length of 120 characters.");
    }

    const topicInput = typeof input.topic === "string" ? input.topic.trim() : "";
    if (topicInput.length > 200) throw new Error("Invalid topic.");
    const scenePrompt = typeof input.scenePrompt === "string" ? input.scenePrompt : undefined;
    const includeUserProfile = input.includeUserProfile === true;
    const maxAutoReplies = input.maxAutoReplies ?? 4;
    const directorMode = (input.directorMode ?? "auto") as SideChatSpec["directorMode"];
    const allowCrossSessionPersonaMemory = input.allowCrossSessionPersonaMemory !== false;

    if (!this.gateway) throw new BindingError("Model gateway unavailable.");
    try {
      checkBinding(this.db, this.gateway, trimmedSourceId, policy.spec);
    } catch (err) {
      if (err instanceof BindingError) throw new PullGroupConflict(err.message);
      throw err;
    }

    const illustrationMode = input.illustrationMode as SideChatSpec["illustrationMode"];
    const normalizedKey = idempotencyKey?.trim() || undefined;
    const digest = normalizedKey
      ? createHash("sha256").update(JSON.stringify({
          sourceSessionId: trimmedSourceId,
          participantPersonaIds,
          topic: topicInput,
          scenePrompt: scenePrompt ?? "",
          includeUserProfile,
          maxAutoReplies,
          directorMode,
          illustrationMode,
          allowCrossSessionPersonaMemory,
        })).digest("hex")
      : "";

    const nowMs = Date.now();
    for (const [k, v] of this.recentPulls) {
      if (v.expires <= nowMs) this.recentPulls.delete(k);
    }
    const cacheKey = normalizedKey ? `${trimmedSourceId}:${normalizedKey}` : undefined;
    if (cacheKey) {
      const cached = this.recentPulls.get(cacheKey);
      if (cached) {
        if (cached.digest !== digest) throw new PullGroupConflict("Idempotency-Key reused with different pull-group parameters.");
        const liveTarget = this.getSideChat(cached.sessionId);
        if (liveTarget && !liveTarget.corrupt) return { sideChat: liveTarget, replayed: true };
        this.recentPulls.delete(cacheKey);
      }
    }

    const parent = this.resolveParent(sourceSide.parentSessionId);
    const parentId = parent.id;
    const topic = topicInput || DEFAULT_SIDE_CHAT_TOPIC;

    const sideChat = this.db.raw.transaction(() => {
      let modelBinding: SideChatSpec["modelBinding"];
      const srcBinding = policy.spec!.modelBinding;
      if (srcBinding.kind === "local_preset") {
        const live = this.presets.get(srcBinding.presetId);
        if (
          live.runtime !== srcBinding.runtime
          || live.baseUrl !== srcBinding.baseUrl
          || live.resolvedHost !== srcBinding.resolvedHost
          || live.port !== srcBinding.port
          || live.model !== srcBinding.model
          || live.contextWindowTokens !== srcBinding.contextWindowTokens
        ) {
          throw new PullGroupConflict("Local model binding changed.");
        }
        modelBinding = { ...live, kind: "local_preset" };
      } else if (srcBinding.kind === "cloud_slot") {
        const live = LiveSlotDescriptorRegistry.snapshot(this.gateway!, parentId, srcBinding.slot);
        if (
          live.provider !== srcBinding.provider
          || live.model !== srcBinding.model
          || live.protocol !== srcBinding.protocol
          || live.normalizedBaseUrl !== srcBinding.normalizedBaseUrl
          || live.companionProvider !== srcBinding.companionProvider
        ) {
          throw new PullGroupConflict("Cloud model binding changed.");
        }
        modelBinding = live;
      } else {
        throw new PullGroupConflict("Missing source model binding.");
      }

      const spec = validateForStorage({
        version: 2,
        mode: "group_chat",
        privacyMode: policy.spec!.privacyMode,
        modelBinding,
        participantPersonaIds,
        includeUserProfile,
        ...(scenePrompt !== undefined ? { scenePrompt } : {}),
        maxAutoReplies,
        directorMode,
        illustrationMode,
        allowCrossSessionPersonaMemory,
      });
      referencedPersonas(this.db, spec);

      const session = this.db.createSession({
        kind: "bot",
        channel: "web_sidechat",
        title: topic.slice(0, 80),
        dataClass: spec.privacyMode === "local_only" ? "restricted" : parent.dataClass,
        taskSpecJson: JSON.stringify({ sideChat: spec }),
      });
      if (modelBinding.kind === "cloud_slot") {
        LiveSlotDescriptorRegistry.snapshot(this.gateway!, session.id, modelBinding.slot);
        this.db.lockSessionModel(session.id, modelBinding.slot, modelBinding.provider, modelBinding.model);
      } else {
        this.db.lockSessionModel(session.id, "companion", "local_preset", modelBinding.model);
      }
      const now = new Date().toISOString();
      this.db.raw.query("INSERT INTO side_chats (session_id, parent_session_id, anchor_message_id, topic, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(session.id, parentId, null, topic, now, now);
      return this.getSideChat(session.id)!;
    }).immediate();

    this.runtime.emit({ type: "side_chat.updated", sideChat });
    if (cacheKey) {
      if (this.recentPulls.size >= 128) this.recentPulls.delete(this.recentPulls.keys().next().value!);
      this.recentPulls.set(cacheKey, { expires: nowMs + 60_000, digest, sessionId: sideChat.sessionId });
    }
    return { sideChat, replayed: false };
  }

  public listRecentPersonaIds(params: { privacyMode: SideChatPrivacyMode; parentSessionId?: string }): string[] {
    const parentId = params.parentSessionId !== undefined ? this.resolveParent(params.parentSessionId).id : undefined;
    const validIds = new Set(this.personas.list().map((p) => p.id));
    if (validIds.size === 0) return [];

    const sideRows = parentId
      ? this.db.raw.query<{ session_id: string }, [string]>("SELECT session_id FROM side_chats WHERE parent_session_id = ?").all(parentId)
      : this.db.raw.query<{ session_id: string }, []>("SELECT session_id FROM side_chats").all();

    const sessionMembers = new Map<string, { allowed: Set<string>; defaultSpeaker: string | null }>();
    for (const { session_id: sid } of sideRows) {
      const session = this.db.getSession(sid);
      if (!session || session.status !== "active") continue;
      const policy = resolveSideChatCapabilities(session);
      if (policy.corrupt || !policy.spec) continue;
      if (policy.spec.privacyMode !== params.privacyMode) continue;
      const spec = policy.spec;
      if (spec.mode === "chat_only" && spec.personaId && validIds.has(spec.personaId)) {
        sessionMembers.set(sid, { allowed: new Set([spec.personaId]), defaultSpeaker: spec.personaId });
      } else if (spec.mode === "group_chat" && spec.participantPersonaIds?.length) {
        const allowed = new Set(spec.participantPersonaIds.filter((id) => validIds.has(id)));
        if (allowed.size > 0) sessionMembers.set(sid, { allowed, defaultSpeaker: null });
      }
    }
    if (sessionMembers.size === 0) return [];

    // Filter superseded/truncated/empty rows directly in SQL and aggregate MAX(created_at, rowid) per (session_id, speaker)!
    const sids = Array.from(sessionMembers.keys());
    const ph = sids.map(() => "?").join(", ");
    const rows = this.db.raw.query<{ session_id: string; speaker_id: string | null; max_created_at: string; max_rowid: number }, string[]>(
      `SELECT
         session_id,
         COALESCE(json_extract(metadata_json, '$.speakerPersonaId'), json_extract(metadata_json, '$.groupRelay.speakerPersonaId')) AS speaker_id,
         MAX(created_at) AS max_created_at,
         MAX(rowid) AS max_rowid
       FROM messages
       WHERE session_id IN (${ph})
         AND role = 'assistant'
         AND status = 'committed'
         AND trim(content) != ''
         AND json_valid(metadata_json)
         AND COALESCE(json_extract(metadata_json, '$.superseded'), 0) != 1
         AND COALESCE(json_extract(metadata_json, '$.truncated'), 0) != 1
       GROUP BY session_id, speaker_id`,
    ).all(...sids);

    const latestByPersona = new Map<string, { createdAt: string; rowid: number }>();
    for (const row of rows) {
      const info = sessionMembers.get(row.session_id);
      if (!info) continue;
      const speakerId = row.speaker_id ?? info.defaultSpeaker;
      if (!speakerId || !info.allowed.has(speakerId)) continue;
      const prev = latestByPersona.get(speakerId);
      if (!prev || row.max_created_at > prev.createdAt || (row.max_created_at === prev.createdAt && row.max_rowid > prev.rowid)) {
        latestByPersona.set(speakerId, { createdAt: row.max_created_at, rowid: row.max_rowid });
      }
    }

    return Array.from(latestByPersona.entries())
      .sort((a, b) => b[1].createdAt.localeCompare(a[1].createdAt) || (b[1].rowid - a[1].rowid) || a[0].localeCompare(b[0]))
      .map(([id]) => id);
  }

  private createSpec(input: CreateSideChat, parentId: string): SideChatSpec | undefined {
    if (Object.keys(input).every(key => legacy.includes(key))) return undefined;
    const {
      parentSessionId, anchorMessageId, topic, modelSlot, presetId,
      mode = "standard", privacyMode = "standard", ...options
    } = input;
    let modelBinding: SideChatSpec["modelBinding"];
    if (privacyMode === "local_only") {
      if (!presetId || modelSlot !== undefined) throw new Error("Local chat requires a local preset only.");
      modelBinding = { ...this.presets.get(presetId), kind: "local_preset" };
    } else if (presetId !== undefined) {
      if (!this.gateway || modelSlot !== undefined || mode !== "standard") throw new Error("Invalid cloud preset selection.");
      modelBinding = LiveSlotDescriptorRegistry.resolve(this.gateway, presetId).binding;
    } else {
      if (!this.gateway) throw new BindingError("Model gateway unavailable.");
      modelBinding = LiveSlotDescriptorRegistry.snapshot(this.gateway, parentId, modelSlot === undefined ? "companion" : modelSlot);
    }
    const spec = validateForStorage({ version: 2, mode, privacyMode, modelBinding, ...options });
    referencedPersonas(this.db, spec);
    return spec;
  }

  public createSideChat(input: CreateSideChat): SideChatRecord {
    return this.createOnce(input).sideChat;
  }

  public createOnce(input: CreateSideChat, key?: string) {
    this.runtime.assertAcceptingTurns();
    if (Object.keys(input).some(k => !allowed.has(k))) throw new Error("Unknown side chat field.");
    const parent = this.resolveParent(input.parentSessionId);
    const parentId = parent.id;
    if (input.anchorMessageId && this.db.getMessage(input.anchorMessageId)?.sessionId !== parentId) {
      throw new Error("Anchor message does not belong to parent.");
    }
    const topic = input.topic?.trim().slice(0, 200) || DEFAULT_SIDE_CHAT_TOPIC;
    if (key && key.length > 120) throw new Error("Invalid Idempotency-Key.");
    const stateKey = "side_chat_create_idempotency_v1";
    const digest = key ? createHash("sha256").update(JSON.stringify({ ...input, parentSessionId: parentId, topic }, [...allowed].sort())).digest("hex") : "";
    const result = this.db.raw.transaction(() => {
      const records: Array<{ key: string; digest: string; sessionId: string }> = key ? JSON.parse(this.db.getState(stateKey) ?? "[]") : [];
      const prior = records.find(r => r.key === key);
      if (prior) {
        if (prior.digest !== digest) throw new SideChatConflictError("相同幂等键提交了不同的旁聊配置。");
        const sideChat = this.getSideChat(prior.sessionId);
        if (!sideChat) throw new SideChatConflictError("旁聊已删除，请重新创建。");
        return { sideChat, replayed: true };
      }
      const spec = this.createSpec(input, parentId);
      if (spec?.anchorExcerpt && (!input.anchorMessageId || !this.db.getMessage(input.anchorMessageId)?.content.includes(spec.anchorExcerpt))) throw new Error("Invalid anchor excerpt.");
      const session = this.db.createSession({
        kind: "bot",
        channel: "web_sidechat",
        title: topic.slice(0, 80),
        dataClass: spec?.privacyMode === "local_only" ? "restricted" : parent.dataClass,
        taskSpecJson: spec ? JSON.stringify({ sideChat: spec }) : null,
      });
      const binding = spec?.modelBinding;
      if (binding?.kind === "cloud_slot") {
        LiveSlotDescriptorRegistry.snapshot(this.gateway!, session.id, binding.slot);
        this.db.lockSessionModel(session.id, binding.slot, binding.provider, binding.model);
      } else if (binding?.kind === "cloud_preset") {
        this.db.lockSessionModel(session.id, "companion", binding.provider, binding.model);
      } else if (binding?.kind === "local_preset") {
        this.db.lockSessionModel(session.id, "companion", "local_preset", binding.model);
      }
      const now = new Date().toISOString();
      this.db.raw.query("INSERT INTO side_chats (session_id, parent_session_id, anchor_message_id, topic, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(session.id, parentId, input.anchorMessageId ?? null, topic, now, now);
      const sideChat = this.getSideChat(session.id)!;
      if (key) {
        records.push({ key, digest, sessionId: session.id });
        this.db.setStateBatch({ [stateKey]: JSON.stringify(records.slice(-200)) });
      }
      return { sideChat, replayed: false };
    }).immediate();
    if (!result.replayed) this.runtime.emit({ type: "side_chat.updated", sideChat: result.sideChat });
    return result;
  }

  public rebindLocalModel(id: string, input: Record<string, unknown>) {
    if (typeof input.targetId !== "string" || input.targetId === id) throw new Error("Invalid replacement.");
    const target = this.presets.get(input.targetId);
    const sessions = this.presets.dependentSessions(id);
    if (sessions.length !== input.expectedCount || target.baseUrl !== input.baseUrl || target.model !== input.model) {
      throw new LocalModelConflict("Local bindings changed.");
    }
    this.db.raw.transaction(() => {
      for (const session of sessions) {
        this.runtime.assertSessionAdmission(session.id);
        const policy = resolveSideChatCapabilities(session);
        if (this.runtime.isSessionActive(session.id) || !policy.isLocalOnly || !policy.spec || policy.corrupt) {
          throw new LocalModelConflict("Local chat unavailable.");
        }
        const modelBinding = { ...target, kind: "local_preset" as const };
        const sideChat = validateForStorage({ ...policy.spec, modelBinding });
        this.db.updateSessionTaskSpec(session.id, JSON.stringify({ sideChat }));
        this.db.lockSessionModel(session.id, "companion", "local_preset", target.model, { forceRebind: true });
        this.db.raw.query("UPDATE side_chats SET updated_at=? WHERE session_id=?").run(new Date().toISOString(), session.id);
      }
    }).immediate();
    for (const session of sessions) this.runtime.emit({ type: "side_chat.updated", sideChat: this.getSideChat(session.id)! });
    return { changed: sessions.length };
  }

  public patchSideChat(id: string, patch: Record<string, unknown>) {
    this.runtime.assertSessionAdmission(id);
    const side = this.getSideChat(id);
    const { expectedAllowCrossSessionPersonaMemory, expectedUpdatedAt, ...rawPatch } = patch;
    if (!side || side.corrupt || Object.keys(rawPatch).some(k => !editable.includes(k))) throw new Error("Invalid side chat patch.");
    if (expectedUpdatedAt !== undefined) {
      if (typeof expectedUpdatedAt !== "string") throw new Error("Invalid expectedUpdatedAt.");
      if (side.updatedAt && side.updatedAt !== expectedUpdatedAt) {
        throw new SideChatConflictError("旁聊设置已在其他设备更新，请刷新后再保存。");
      }
    }
    const currentPrivacyVal = side.allowCrossSessionPersonaMemory !== false;
    if (rawPatch.allowCrossSessionPersonaMemory !== undefined) {
      if (typeof rawPatch.allowCrossSessionPersonaMemory !== "boolean") {
        throw new Error("Invalid allowCrossSessionPersonaMemory.");
      }
      if (rawPatch.allowCrossSessionPersonaMemory !== currentPrivacyVal) {
        if (typeof expectedAllowCrossSessionPersonaMemory !== "boolean") {
          throw new SideChatConflictError("变更群聊隐私记忆开关必须提供当前预期状态（expectedAllowCrossSessionPersonaMemory），请刷新后重试。");
        }
        if (currentPrivacyVal !== expectedAllowCrossSessionPersonaMemory) {
          throw new SideChatConflictError("群聊隐私记忆开关已在其他设备变更，请刷新后确认。");
        }
      } else if (expectedAllowCrossSessionPersonaMemory !== undefined) {
        if (typeof expectedAllowCrossSessionPersonaMemory !== "boolean") {
          throw new Error("Invalid expectedAllowCrossSessionPersonaMemory.");
        }
        if (currentPrivacyVal !== expectedAllowCrossSessionPersonaMemory) {
          throw new SideChatConflictError("群聊隐私记忆开关已在其他设备变更，请刷新后确认。");
        }
      }
    } else if (expectedAllowCrossSessionPersonaMemory !== undefined) {
      if (typeof expectedAllowCrossSessionPersonaMemory !== "boolean") {
        throw new Error("Invalid expectedAllowCrossSessionPersonaMemory.");
      }
      if (currentPrivacyVal !== expectedAllowCrossSessionPersonaMemory) {
        throw new SideChatConflictError("群聊隐私记忆开关已在其他设备变更，请刷新后确认。");
      }
    }
    const { topic, ...options } = rawPatch;
    if (topic !== undefined && (typeof topic !== "string" || !topic.trim() || topic.length > 200)) throw new Error("Invalid topic.");
    const { spec } = resolveSideChatCapabilities(this.db.getSession(id));
    this.db.raw.transaction(() => {
      if (Object.keys(options).length) {
        let base = spec;
        if (!base) {
          if (!this.gateway || Object.keys(options).some(k => !["scenePrompt", "includeAnchorNeighbors"].includes(k))) throw new Error("Invalid legacy side chat patch.");
          const modelBinding = LiveSlotDescriptorRegistry.snapshot(this.gateway, id, "companion");
          base = { version: 2, mode: "standard", privacyMode: "standard", modelBinding };
          this.db.lockSessionModel(id, modelBinding.slot, modelBinding.provider, modelBinding.model);
        }
        const sideChat = validateForStorage({ ...base, ...options });
        this.db.updateSessionTaskSpec(id, JSON.stringify({ sideChat }));
      }
      const name = typeof topic === "string" ? topic.trim() : side.topic;
      if (topic !== undefined) this.db.updateSessionTitle(id, name);
      this.db.raw.query("UPDATE side_chats SET topic=?, updated_at=? WHERE session_id=?").run(name, new Date().toISOString(), id);
    }).immediate();
    const updated = this.getSideChat(id)!;
    this.runtime.emit({ type: "side_chat.updated", sideChat: updated });
    return updated;
  }

  public deleteSideChat(id: string) {
    const trimmed = id.trim();
    const side = this.getSideChat(trimmed);
    if (!side) throw new Error("Side chat not found.");
    const primary = this.db.getOrCreatePrimaryBotSession();
    if (side.sessionId === primary.id || side.sessionId === side.parentSessionId) {
      throw new Error("Cannot delete primary conversation.");
    }

    const idle = this.runtime.closeSession(trimmed);
    this.localImageService?.cancelSession(trimmed);
    let memoryCleanup: Promise<void> | undefined;
    try {
      memoryCleanup = this.personaMemoryHooks?.onSessionDeleting?.(trimmed);
    } catch (err) {
      this.runtime.forgetSession(trimmed);
      throw err;
    }
    const backgroundTasks = [idle, this.inFlightTitleTasks.get(trimmed), this.inFlightDistills.get(trimmed)].filter(Boolean);
    if (!memoryCleanup && backgroundTasks.length === 0) return this.remove(side);
    return (async () => {
      try {
        if (backgroundTasks.length > 0) await Promise.allSettled(backgroundTasks);
        if (memoryCleanup) await memoryCleanup;
      } catch (err) {
        this.runtime.forgetSession(trimmed);
        throw err;
      }
      return this.remove(side);
    })();
  }

  private remove(side: SideChatRecord) {
    const { eventVisibility } = resolveSideChatCapabilities(this.db.getSession(side.sessionId));
    this.pendingLlmTitles.delete(side.sessionId);
    this.inFlightTitleTasks.delete(side.sessionId);
    this.inFlightDistills.delete(side.sessionId);
    for (const [key, entry] of this.recentPulls) {
      if (entry.sessionId === side.sessionId || key.startsWith(`${side.sessionId}:`)) {
        this.recentPulls.delete(key);
      }
    }

    const objectId = `side:${side.sessionId}`;
    try {
      this.localImageService?.purgeSessionImages(side.sessionId);
      purgeToolReplays(this.db.dataDir, { sessionIds: new Set([side.sessionId]) });
      this.db.raw.transaction(() => {
        this.db.raw.query("DELETE FROM learning_outbox WHERE session_id = ?").run(side.sessionId);
        this.db.raw.query("DELETE FROM object_registry WHERE object_id = ? OR (kind = 'side_chat' AND stable_key IN (?, ?))").run(objectId, side.sessionId, objectId);
        this.db.raw.query("DELETE FROM side_chats WHERE session_id = ?").run(side.sessionId);
        this.db.raw.query("DELETE FROM sessions WHERE id = ?").run(side.sessionId);
      })();
    } finally {
      this.personaMemoryHooks?.onSessionDeleted?.(side.sessionId);
      this.runtime.forgetSession(side.sessionId);
    }
    this.runtime.emit({
      type: "side_chat.deleted",
      sessionId: side.sessionId,
      parentSessionId: side.parentSessionId,
    }, { visibility: eventVisibility });
    return { deleted: true, sessionId: side.sessionId, parentSessionId: side.parentSessionId };
  }

  public autoTitleFromFirstMessage(sessionId: string, userContent: string, dataClass: StoredDataClass, isSystemContinuation = false): SideChatRecord | null {
    const trimmed = userContent.trim();
    if (!trimmed || isSystemContinuation) return null;
    const side = this.getSideChat(sessionId);
    if (!side || side.corrupt || !isPlaceholderSideChatTopic(side.topic)) return null;
    const session = this.db.getSession(sessionId);
    const policy = resolveSideChatCapabilities(session);
    const isRestricted = policy.isLocalOnly || dataClass === "restricted" || session?.dataClass === "restricted";
    const nextTopic = deriveSafeTitle(trimmed, sessionId, isRestricted).slice(0, 80);
    if (!nextTopic || isPlaceholderSideChatTopic(nextTopic)) return null;
    this.db.updateSessionTitle(sessionId, nextTopic);
    this.db.raw.query("UPDATE side_chats SET topic = ?, updated_at = ? WHERE session_id = ?").run(nextTopic, new Date().toISOString(), sessionId);
    const updated = this.getSideChat(sessionId)!;
    this.runtime.emit({ type: "side_chat.updated", sideChat: updated });
    if (policy.allowBringBack && !isRestricted && this.gateway) {
      this.pendingLlmTitles.set(sessionId, { fallbackTopic: nextTopic, userContent: trimmed, dataClass });
    }
    return updated;
  }

  public waitForPendingTitle(sessionId: string): Promise<SideChatRecord | null> {
    return this.inFlightTitleTasks.get(sessionId) ?? Promise.resolve(this.getSideChat(sessionId));
  }

  private maybeSummarizeSideChatTitle(sessionId: string, assistantContent: string): Promise<SideChatRecord | null> {
    const pending = this.pendingLlmTitles.get(sessionId);
    if (!pending) return Promise.resolve(null);
    this.pendingLlmTitles.delete(sessionId);
    const existing = this.inFlightTitleTasks.get(sessionId);
    if (existing) return existing;
    const task = this.runSummarizeSideChatTitle(sessionId, pending, assistantContent).finally(() => {
      if (this.inFlightTitleTasks.get(sessionId) === task) this.inFlightTitleTasks.delete(sessionId);
    });
    this.inFlightTitleTasks.set(sessionId, task);
    return task;
  }

  private async runSummarizeSideChatTitle(
    sessionId: string,
    pending: PendingAutoTitle,
    assistantContent: string,
  ): Promise<SideChatRecord | null> {
    if (!this.gateway) return null;
    const side = this.getSideChat(sessionId);
    if (!side || side.corrupt || side.topic !== pending.fallbackTopic) return null;
    const session = this.db.getSession(sessionId);
    if (!session || session.dataClass === "restricted" || pending.dataClass === "restricted") return null;
    if (!resolveSideChatCapabilities(session).allowBringBack) return null;

    const promptClass: StoredDataClass = session.dataClass === "public" ? "public" : "personal";
    let roleSlot: ModelRoleSlot;
    if (side.modelBinding?.kind === "cloud_slot") {
      roleSlot = side.modelBinding.slot;
    } else {
      const utilityAllowed = !this.gateway.getSlotInfo("utility").isMock
        && (this.gateway.getChannelDataScope("utility") === "full_trust" || promptClass === "public");
      roleSlot = utilityAllowed ? "utility" : "companion";
      if (roleSlot === "companion" && promptClass !== "public" && this.gateway.getChannelDataScope(roleSlot) === "public_only") {
        return null;
      }
    }
    if (this.gateway.getSlotInfo(roleSlot).isMock) return null;

    const userSnippet = pending.userContent.replace(/\s+/g, " ").trim().slice(0, 360);
    const replySnippet = assistantContent.replace(/\s+/g, " ").trim().slice(0, 360);
    if (!userSnippet) return null;

    const prompt = [
      "请根据以下旁聊首轮内容提炼一个简洁准确的主题标题。",
      "要求：",
      "- 与用户语言一致（中文 4-14 字，英文 2-6 词）",
      "- 只输出标题文本本身，不要引号、书名号、序号、标点或解释",
      "",
      `用户：${userSnippet}`,
      ...(replySnippet ? [`助手：${replySnippet}`] : []),
    ].join("\n");

    try {
      let generated = "";
      for await (const chunk of streamBoundModel(this.db, this.gateway, {
        sessionId: side.modelBinding ? sessionId : side.parentSessionId,
        roleSlot,
        taskKind: "side_chat",
        instructions: "你是一个极简对话标题生成器。只返回一行简短标题，不加任何前后缀或标点。",
        messages: [{ role: "user", content: prompt, dataClass: promptClass }],
        maxOutputTokens: 48,
        reasoningEffort: "off",
        reasoningSummary: false,
        omitReasoningParameters: true,
        metadata: { cacheLane: "side_title" },
        queryPreview: `side_title:${userSnippet.slice(0, 60)}`,
        allowRestrictedModelEgress: false,
      })) {
        if (chunk.type === "delta") generated += chunk.text;
        else if (chunk.type === "completed") generated = chunk.text || generated;
      }

      const summarized = cleanGeneratedSideTitle(generated);
      if (!summarized) return null;
      // Never overwrite if the side chat was renamed manually while the LLM title request was in flight.
      const latest = this.getSideChat(sessionId);
      if (!latest || latest.topic !== pending.fallbackTopic) return null;
      if (latest.topic === summarized) return latest;

      this.db.updateSessionTitle(sessionId, summarized);
      this.db.raw.query("UPDATE side_chats SET topic = ?, updated_at = ? WHERE session_id = ?")
        .run(summarized, new Date().toISOString(), sessionId);
      const updated = this.getSideChat(sessionId)!;
      this.runtime.emit({ type: "side_chat.updated", sideChat: updated });
      return updated;
    } catch {
      return null;
    }
  }

  private isAlreadyDistilledUpToDate(side: SideChatRecord, manualSummary?: string): boolean {
    if (side.status !== "distilled") return false;
    const committedIds = this.db.listMessages(side.sessionId).filter((m) => m.status === "committed").map((m) => m.id);
    const prevRefs = new Set(side.distilledRefs);
    if (committedIds.some((mid) => !prevRefs.has(mid))) return false;
    const manual = manualSummary?.trim() ?? "";
    return !manual || manual === (side.distilledSummary ?? "");
  }

  public distillSideChat(id: string, input: { summary: string; toMemory?: boolean; parentMessageText?: string }): SideChatRecord {
    const side = this.getSideChat(id);
    const summary = input.summary?.trim();
    this.checkBringBack(id);
    if (!side || !summary || summary.length > 5000) throw new Error("Side chat or summary invalid.");
    if (this.isAlreadyDistilledUpToDate(side, summary)) return side;
    const parent = this.db.getSession(side.parentSessionId);
    if (!parent) throw new Error("Side chat not found.");

    const activeTrace = getCurrentTraceContext();
    const ownsRun = Boolean(this.traceStore && (!activeTrace || activeTrace.rootKind !== "side_distill"));
    const traceId = activeTrace?.rootKind === "side_distill"
      ? activeTrace.traceId
      : (this.traceStore ? newTraceId() : activeTrace?.traceId);
    const commitSpanId = newSpanId();
    if (this.traceStore && traceId && ownsRun) {
      this.traceStore.startRun({ traceId, rootKind: "side_distill", sessionId: parent.id });
    }
    if (this.traceStore && traceId) {
      this.traceStore.startSpan({
        spanId: commitSpanId,
        traceId,
        parentSpanId: ownsRun ? null : (activeTrace?.spanId ?? null),
        kind: "side_distill",
        name: "side_distill.commit",
        status: "running",
        sessionId: parent.id,
        summary: { sideChatSessionId: id, topic: side.topic, toMemory: input.toMemory === true },
      });
    }

    try {
      const refs = this.db.listMessages(id).filter((m) => m.status === "committed").map((m) => m.id);
      const traceMeta = traceId
        ? {
            traceId,
            _trace: buildTraceCarrier({ traceId, originSpanId: commitSpanId, rootKind: "side_distill" }),
          }
        : {};
      const message = this.db.insertMessage({
        sessionId: side.parentSessionId, role: "assistant", status: "committed", dataClass: parent.dataClass,
        content: input.parentMessageText?.trim() || `支线「${side.topic}」结论：${summary}`,
        metadata: {
          ...traceMeta,
          sideChatDistillation: { sessionId: id, anchorMessageId: side.anchorMessageId, messageRefs: refs },
        },
      });
      if (this.traceStore && traceId) {
        this.traceStore.addRef(traceId, commitSpanId, "message", message.id);
        this.traceStore.addRef(traceId, commitSpanId, "session", id);
      }
      this.runtime.emit({ type: "message.created", sessionId: parent.id, message });
      if (input.toMemory) {
        // R08: Use canonical `message:<id>` provenance refs so T5 forget works cleanly,
        // and inherit parent's project visibility instead of leaking project conclusions to global!
        const canonicalRefs = [`side_chat:${id}`, ...refs.map((mid) => `message:${mid}`)];
        const visibility = parent.projectId ? { kind: "project" as const, id: parent.projectId } : { kind: "global" as const };
        this.memory.add({ kind: "hypothesis", content: summary, sourceRefs: canonicalRefs, visibility, dataClass: parent.dataClass });
      }
      this.db.raw.query("UPDATE side_chats SET status = 'distilled', distilled_summary = ?, distilled_refs_json = ?, updated_at = ? WHERE session_id = ?")
        .run(summary, JSON.stringify([...refs, message.id]), new Date().toISOString(), id);
      const updated = this.getSideChat(id)!;
      this.runtime.emit({ type: "side_chat.updated", sideChat: updated });
      if (this.traceStore && traceId) {
        this.traceStore.finishSpan({
          spanId: commitSpanId,
          traceId,
          status: "ok",
          summaryPatch: { parentMessageId: message.id, distilledMessageCount: refs.length },
        });
        if (ownsRun) this.traceStore.finishRun(traceId, "ok");
      }
      return updated;
    } catch (err) {
      if (this.traceStore && traceId) {
        this.traceStore.finishSpan({
          spanId: commitSpanId,
          traceId,
          status: "error",
          errorCode: "side_distill_commit_failed",
          errorClass: err instanceof Error ? err.name : "Error",
          summaryPatch: { error: (err instanceof Error ? err.message : String(err)).slice(0, 240) },
        });
        if (ownsRun) this.traceStore.finishRun(traceId, "error");
      }
      throw err;
    }
  }

  private checkBringBack(id: string) {
    this.runtime.assertSessionAdmission(id);
    if (!resolveSideChatCapabilities(this.db.getSession(id)).allowBringBack) throw new Error("Bring-back forbidden.");
  }

  public distillSideChatAuto(id: string, input: { summary?: string; toMemory?: boolean }): Promise<SideChatRecord> {
    const existing = this.inFlightDistills.get(id);
    if (existing) return existing;
    const task = this.runDistillSideChatAuto(id, input).finally(() => {
      if (this.inFlightDistills.get(id) === task) this.inFlightDistills.delete(id);
    });
    this.inFlightDistills.set(id, task);
    return task;
  }

  private async runDistillSideChatAuto(id: string, input: { summary?: string; toMemory?: boolean }): Promise<SideChatRecord> {
    const side = this.getSideChat(id);
    this.checkBringBack(id);
    if (!side) throw new Error("Side chat or summary invalid.");
    if (this.isAlreadyDistilledUpToDate(side, input.summary)) return side;
    if (!this.traceStore) {
      const result = await this.previewSummary(id, input.summary);
      return this.distillSideChat(id, { ...input, ...result });
    }
    const traceId = newTraceId();
    const rootSpanId = newSpanId();
    this.traceStore.startRun({ traceId, rootKind: "side_distill", sessionId: side.parentSessionId });
    this.traceStore.startSpan({
      spanId: rootSpanId,
      traceId,
      kind: "side_distill",
      name: "side_distill.auto",
      status: "running",
      sessionId: side.parentSessionId,
      summary: { sideChatSessionId: id, topic: side.topic },
    });
    this.traceStore.addRef(traceId, rootSpanId, "session", id);
    try {
      const distilled = await runWithTraceContext({ traceId, spanId: rootSpanId, rootKind: "side_distill" }, async () => {
        const result = await this.previewSummary(id, input.summary);
        return this.distillSideChat(id, { ...input, ...result });
      });
      this.traceStore.finishSpan({ spanId: rootSpanId, traceId, status: "ok" });
      this.traceStore.finishRun(traceId, "ok");
      return distilled;
    } catch (err) {
      this.traceStore.finishSpan({
        spanId: rootSpanId,
        traceId,
        status: "error",
        errorCode: "side_distill_failed",
        errorClass: err instanceof Error ? err.name : "Error",
        summaryPatch: { error: (err instanceof Error ? err.message : String(err)).slice(0, 240) },
      });
      this.traceStore.finishRun(traceId, "error");
      throw err;
    }
  }

  public async previewSummary(id: string, text?: string) {
    const side = this.getSideChat(id);
    this.checkBringBack(id);
    if (!side) throw new Error("Side chat or summary invalid.");
    const manual = text?.trim() ?? "";
    const parent = this.db.getSession(side.parentSessionId);
    if (!parent) throw new Error("Side chat not found.");
    const committed = this.db.listMessages(id).filter((m) => m.status === "committed" && m.content.trim());

    const activeTrace = getCurrentTraceContext();
    const ownsRun = Boolean(this.traceStore && (!activeTrace || activeTrace.rootKind !== "side_distill"));
    const traceId = activeTrace?.rootKind === "side_distill"
      ? activeTrace.traceId
      : (this.traceStore ? newTraceId() : activeTrace?.traceId);
    const previewSpanId = this.traceStore && traceId ? newSpanId() : undefined;
    if (this.traceStore && traceId && ownsRun) {
      this.traceStore.startRun({ traceId, rootKind: "side_distill", sessionId: parent.id });
    }
    if (this.traceStore && traceId && previewSpanId) {
      this.traceStore.startSpan({
        spanId: previewSpanId,
        traceId,
        parentSpanId: ownsRun ? null : (activeTrace?.spanId ?? null),
        kind: "side_distill",
        name: "side_distill.preview",
        status: "running",
        sessionId: parent.id,
        summary: { sideChatSessionId: id, topic: side.topic, messageCount: committed.length },
      });
    }

    const executePreview = async () => {
      let summary = manual, parentMessageText: string | undefined;
      if (this.gateway && committed.length > 0 && (!summary || !this.gateway.getSlotInfo("companion").isMock)) {
        try {
          const scope = this.gateway.getChannelDataScope("companion");
          if (scope !== "public_only" || parent.dataClass === "public") {
            const transcript = committed
              .filter((m) => (scope !== "public_only" || m.dataClass === "public") && m.dataClass !== "restricted")
              .slice(-24)
              .map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content.slice(0, 600)}`).join("\n");
            if (manual || transcript) {
              let instructions = this.identity ? this.identity.compileSystemInstructions(COMPANION_PROTOCOL_PREFIX, "bot") : COMPANION_PROTOCOL_PREFIX;
              if (scope !== "full_trust") instructions = instructions.replace(/(?:^|\n)\[USER\.md\][\s\S]*?(?=\n\[|$)/, "");
              const prompt = manual
                ? `旁聊主题「${side.topic}」已完成，用户确认的结论是：\n${manual}\n\n请用自然口吻写一段承接回主对话的话（1-3 句，直接说结论与下一步）。`
                : `请将以下关于「${side.topic}」的旁聊记录提炼成清晰简洁的结论要点（2-5 句，保留关键决策与遗留问题）：\n\n${transcript}`;
              const promptClass: StoredDataClass = parent.dataClass === "public" ? "public" : "personal";
              let generated = "";
              let finishReason: string | undefined;
              for await (const chunk of streamBoundModel(this.db, this.gateway, {
                sessionId: side.modelBinding ? id : parent.id, roleSlot: "companion", taskKind: "side_chat", identityHashes: this.identity?.getHashes(),
                traceId, spanId: previewSpanId,
                instructions, messages: [{ role: "user", content: prompt, dataClass: promptClass }], maxOutputTokens: 500,
                metadata: { cacheLane: "side_distill" }, queryPreview: `distill:${side.topic}`,
                allowRestrictedModelEgress: false,
              })) {
                if (chunk.type === "delta") generated += chunk.text;
                if (chunk.type === "completed") {
                  generated = chunk.text || generated;
                  finishReason = chunk.finishReason;
                }
              }
              const fr = finishReason?.toLowerCase() ?? "";
              const truncated = fr === "length" || fr === "max_tokens" || fr === "max_output_tokens" || fr === "model_context_window_exceeded" || fr === "content_filter";
              // R08: Reject truncated automatic distillation outputs instead of committing half-cut summaries!
              if (truncated) {
                throw new Error(`自动总结输出因上限截断（${finishReason}），已保留原旁聊未落盘，请重试或手动填写总结。`);
              }
              const cleaned = generated.trim();
              if (cleaned) {
                if (!summary) summary = cleaned.slice(0, 4000);
                parentMessageText = cleaned.slice(0, 4500);
              }
            }
          }
        } catch (modelErr) {
          if (modelErr instanceof BindingError) throw modelErr;
          // A confirmed manual summary remains usable if the handoff wording fails.
          summary = manual;
        }
      }
      if (!summary) throw new Error("自动总结失败，原旁聊已保留。请重试或手动填写总结。");
      return { summary, parentMessageText };
    };

    try {
      const result = traceId && previewSpanId
        ? await runWithTraceContext({ traceId, spanId: previewSpanId, rootKind: "side_distill" }, executePreview)
        : await executePreview();
      if (this.traceStore && traceId && previewSpanId) {
        this.traceStore.finishSpan({ spanId: previewSpanId, traceId, status: "ok" });
        if (ownsRun) this.traceStore.finishRun(traceId, "ok");
      }
      return result;
    } catch (err) {
      if (this.traceStore && traceId && previewSpanId) {
        this.traceStore.finishSpan({
          spanId: previewSpanId,
          traceId,
          status: "error",
          errorCode: "side_distill_preview_failed",
          errorClass: err instanceof Error ? err.name : "Error",
          summaryPatch: { error: (err instanceof Error ? err.message : String(err)).slice(0, 240) },
        });
        if (ownsRun) this.traceStore.finishRun(traceId, "error");
      }
      throw err;
    }
  }
}
