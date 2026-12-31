import type { EventVisibility, SessionRecord, SideChatSpec, LocalModelPreset } from "../../types.ts";

type Session = Pick<SessionRecord, "channel" | "taskSpecJson" | "lockedProvider"> &
  Partial<Pick<SessionRecord, "lockedSlot" | "lockedModel">>;
export const validSideId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
const specFields = new Set([
  "includeAnchorNeighbors", "anchorExcerpt", "version", "mode", "privacyMode", "modelBinding", "personaId", "participantPersonaIds",
  "includeUserProfile", "scenePrompt", "maxAutoReplies", "directorMode", "illustrationMode",
  "allowCrossSessionPersonaMemory",
]);
const cloudFields = new Set([
  "bindingRevision", "kind", "slot", "provider", "model", "protocol", "normalizedBaseUrl", "channelDataScope", "companionProvider",
]);
const localFields = new Set([
  "kind", "presetId", "label", "runtime", "baseUrl", "resolvedHost", "port", "model", "contextWindowTokens",
]);

const text = (v: unknown) => typeof v === "string" && !!v.trim() && !/[\r\n\0]/.test(v);
const integer = (v: number, lo: number, hi: number) => Number.isInteger(v) && v >= lo && v <= hi;

export function validLocalPreset(p: LocalModelPreset): boolean {
  if (!p || Object.keys(p).some(key => !localFields.has(key))) return false;
  if (!validSideId(p.presetId) || !text(p.model) || !text(p.label)) return false;
  if (!["ollama", "mlx", "lmstudio", "openai_compatible"].includes(p.runtime)) return false;
  if (!integer(p.contextWindowTokens, 256, 10_000_000) || !integer(p.port, 1, 65535)) return false;
  if (!["::1", "127.0.0.1"].includes(p.resolvedHost)) return false;
  const host = p.resolvedHost === "::1" ? "[::1]" : p.resolvedHost;
  return p.baseUrl === `http://${host}:${p.port}/v1`;
}

const presetFields = new Set(["kind", "presetId", "providerId", "provider", "model", "protocol",
  "normalizedBaseUrl", "endpointFingerprint", "trustRevision", "bindingRevision", "channelDataScope"]);

function validateBinding({ mode, privacyMode, modelBinding: binding }: SideChatSpec) {
  if (privacyMode === "local_only") {
    if (binding?.kind !== "local_preset" || !validLocalPreset(binding)) {
      throw new Error("Invalid local model binding.");
    }
    return;
  }
  if (binding?.kind === "cloud_preset") {
    if (mode !== "standard" || Object.keys(binding).some(k => !presetFields.has(k))
      || ![binding.presetId, binding.providerId, binding.provider, binding.model, binding.endpointFingerprint].every(text)
      || !integer(binding.trustRevision, 0, Number.MAX_SAFE_INTEGER) || !integer(binding.bindingRevision, 0, Number.MAX_SAFE_INTEGER)
      || !["openai_responses", "anthropic", "chat_completions"].includes(binding.protocol)
      || !/^https?:\/\/[^@\s?#]+$/.test(binding.normalizedBaseUrl) || binding.channelDataScope !== "full_trust") {
      throw new Error("Invalid trusted preset binding.");
    }
    return;
  }
  if (binding?.kind !== "cloud_slot" || (binding.bindingRevision !== undefined && !integer(binding.bindingRevision, 0, Number.MAX_SAFE_INTEGER)) || Object.keys(binding).some(key => !cloudFields.has(key))) {
    throw new Error("Invalid cloud model binding.");
  }
  const { slot, model, provider, companionProvider, protocol, normalizedBaseUrl, channelDataScope } = binding;
  if (!["worker", "companion", "utility"].includes(slot) || !text(model) || !text(provider)) {
    throw new Error("Invalid cloud model slot.");
  }
  if (companionProvider !== provider || channelDataScope !== "full_trust") {
    throw new Error("Invalid cloud trust scope.");
  }
  if (!["mock", "openai_responses", "anthropic", "chat_completions"].includes(protocol)
    || typeof normalizedBaseUrl !== "string" || (normalizedBaseUrl && !/^https?:\/\/[^@\s?#]+$/.test(normalizedBaseUrl))) {
    throw new Error("Invalid cloud endpoint.");
  }
}

function validateParticipants({ mode, participantPersonaIds: ids, directorMode, maxAutoReplies, allowCrossSessionPersonaMemory, personaId, includeUserProfile }: SideChatSpec) {
  if (mode === "group_chat") {
    if (!Array.isArray(ids) || !integer(ids.length, 2, 4) || new Set(ids).size !== ids.length || !ids.every(validSideId)) {
      throw new Error("Invalid group participants.");
    }
    if (directorMode !== undefined && !["auto", "deterministic"].includes(directorMode)) {
      throw new Error("Invalid director mode.");
    }
    if (maxAutoReplies !== undefined && !integer(maxAutoReplies, 2, 6)) {
      throw new Error("Invalid reply budget.");
    }
  } else if (ids !== undefined || directorMode !== undefined || maxAutoReplies !== undefined) {
    throw new Error("Group settings require group_chat.");
  }
  if (personaId !== undefined && (mode !== "chat_only" || (personaId !== null && !validSideId(personaId)))) {
    throw new Error("Invalid persona.");
  }
  if (includeUserProfile !== undefined && (typeof includeUserProfile !== "boolean" || (!personaId && !ids))) {
    throw new Error("Invalid profile option.");
  }
  if (allowCrossSessionPersonaMemory !== undefined && (typeof allowCrossSessionPersonaMemory !== "boolean" || (!personaId && !ids))) {
    throw new Error("Invalid cross-session persona memory option.");
  }
}

export function eligiblePersonaIdsForSpec(spec: SideChatSpec): string[] {
  if (spec.mode === "chat_only" && spec.personaId) return [spec.personaId];
  if (spec.mode === "group_chat" && spec.participantPersonaIds?.length) return [...spec.participantPersonaIds];
  return [];
}

export function validateSideChatSpec(spec: SideChatSpec): SideChatSpec {
  if (!spec || spec.version !== 2 || Object.keys(spec).some(key => !specFields.has(key))) {
    throw new Error("Invalid side chat configuration.");
  }
  if (!["standard", "chat_only", "group_chat"].includes(spec.mode) || !["standard", "local_only"].includes(spec.privacyMode)) {
    throw new Error("Invalid side chat mode.");
  }
  if ((spec.includeAnchorNeighbors !== undefined && typeof spec.includeAnchorNeighbors !== "boolean")
    || (spec.anchorExcerpt !== undefined && (typeof spec.anchorExcerpt !== "string" || !spec.anchorExcerpt.trim() || Array.from(spec.anchorExcerpt).length > 2000))
    || ((spec.includeAnchorNeighbors !== undefined || spec.anchorExcerpt !== undefined) && (spec.mode !== "standard" || spec.privacyMode !== "standard"))) {
    throw new Error("Invalid side chat anchor.");
  }
  if (spec.scenePrompt != null && (typeof spec.scenePrompt !== "string" || spec.scenePrompt.length > 4000)) {
    throw new Error("Invalid scene prompt.");
  }
  const { illustrationMode } = spec;
  if (illustrationMode !== undefined && illustrationMode !== "off" && illustrationMode !== "model") {
    throw new Error("Invalid illustration mode.");
  }
  if (illustrationMode === "model" && spec.mode === "standard") {
    throw new Error("Invalid illustration mode.");
  }
  validateBinding(spec);
  validateParticipants(spec);
  if (spec.participantPersonaIds) Object.freeze(spec.participantPersonaIds);
  Object.freeze(spec.modelBinding);
  return Object.freeze(spec);
}

export function parseSideChatSpec(session: Session) {
  if (session.channel !== "web_sidechat") return { ok: true, legacyStandard: false, spec: null } as const;
  if (session.taskSpecJson == null && !session.lockedProvider) return { ok: true, legacyStandard: true, spec: null } as const;
  try {
    const payload = JSON.parse(session.taskSpecJson ?? "null");
    if (!payload || Object.keys(payload).length !== 1) throw new Error("Unexpected task spec.");
    const spec = validateSideChatSpec(payload.sideChat);
    const binding = spec.modelBinding;
    if (binding.kind === "default_slot") throw new Error("Missing model lock.");
    const provider = binding.kind === "local_preset" ? "local_preset" : binding.provider;
    const slot = binding.kind === "cloud_slot" ? binding.slot : "companion";
    if (session.lockedProvider !== provider
      || (session.lockedModel !== undefined && session.lockedModel !== binding.model)
      || (session.lockedSlot !== undefined && session.lockedSlot !== slot)) {
      throw new Error("Model lock mismatch.");
    }
    return { ok: true, legacyStandard: false, spec } as const;
  } catch (e) {
    const reason = e instanceof SyntaxError ? "Invalid side chat JSON." : "Invalid side chat configuration or lock.";
    return { ok: false, corrupt: true, reason, spec: null, legacyStandard: false } as const;
  }
}

export function resolveSideChatCapabilities(session: Session | null | undefined) {
  const parsed = session && parseSideChatSpec(session);
  const spec = parsed?.spec;
  const corrupt = !parsed?.ok;
  const isLocalOnly = corrupt || spec?.privacyMode === "local_only";
  const isIsolated = isLocalOnly || (!!spec && spec.mode !== "standard");
  const shared = !isIsolated;
  let eventVisibility: EventVisibility = "normal";
  if (isLocalOnly) eventVisibility = "local_only";
  else if (isIsolated) eventVisibility = "isolated";
  return Object.freeze({
    spec,
    corrupt,
    corruptReason: parsed && !parsed.ok ? parsed.reason : undefined,
    legacyStandard: !!parsed?.legacyStandard,
    isLocalOnly,
    isIsolated,
    eventVisibility,
    forcedDataClass: isLocalOnly ? "restricted" as const : undefined,
    includeOwnLocalHistory: isLocalOnly && !corrupt,
    allowCloudEgress: !isLocalOnly,
    allowAttachments: !isLocalOnly,
    allowTools: shared,
    allowInlineCards: shared,
    allowWorkDispatch: shared,
    allowLearning: shared,
    allowBringBack: shared,
    allowGlobalDiagnostics: shared,
    allowGlobalIndexAndSearch: shared,
    allowDreaming: shared,
    allowMainReplay: shared,
    allowCloudCompaction: shared,
    allowOfflineSync: shared && !spec,
  });
}
export type SideChatCapabilities = ReturnType<typeof resolveSideChatCapabilities>;
