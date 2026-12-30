import { createHash } from "node:crypto";
import { resolveContextWindow } from "../core/rolling_context.ts";
import type { ModelProjection, ResolvedModelSnapshot, SideChatModelBinding } from "../../types.ts";
import { LiveSlotDescriptorRegistry } from "../execution/side_chat_model.ts";
import { BUILTIN_PROVIDER_SECRETS, CUSTOM_PROVIDER_SECRET_RE, CredentialBroker, isProviderSecretName, type ProviderSecretName } from "../../kernel/cred_broker.ts";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { BudgetLedger, KernelGateway, SlotConfig } from "../../kernel/gateway.ts";
import type { ChannelDataScope, ModelProvider, ModelRoleSlot, ReasoningCapability, ReasoningEffort } from "../../types.ts";
import { AnthropicMessagesProvider } from "./anthropic.ts";
import { OpenAIChatCompletionsProvider } from "./chat_completions.ts";
import { MockModelProvider } from "./mock.ts";
import {
  discoverModelsFromEndpoint, ModelDiscoveryError, resolveOfficialBaseUrl,
  validateDiscoveryBaseUrl,
  type DiscoverModelsInput,
  type DiscoverModelsResult,
} from "./model_discovery.ts";
import { OpenAIResponsesProvider } from "./openai.ts";
import {
  clampReasoningEffort,
  isValidReasoningEffort,
  normalizeSupportedEfforts,
  resolveReasoningCapability,
} from "./reasoning_capability.ts";
import {
  CLOUD_PROTOCOLS, CLOUD_PROVIDERS_KEY, VENDORS, buildCloudProvider, checkFields, checkPresetId, checkPublicFields,
  cleanText, cloudProviderConnectionFingerprint, linkDirectModel, normalizeOptionalCloudBaseUrl, providerConnection, readCloudProviders,
  type CloudProviderConfig, type CloudProviderInput, type CloudProviderView,
} from "./cloud_providers.ts";

export { checkPresetId, type CloudProviderConfig, type CloudProviderInput, type CloudProviderView };

export class CloudModelConflict extends Error {}
export class ModelStorageError extends Error {}
export class CloudModelNotFound extends Error {
  constructor(message = "Cloud model preset not found.") { super(message); }
}

type PendingCredential = { name: ProviderSecretName; value: string | null };

export interface CloudModelPreset {
  providerId?: string;
  presetId: string;
  label: string;
  protocol: "openai_responses" | "chat_completions" | "anthropic";
  model: string;
  baseUrl?: string;
  secretName: ProviderSecretName;
  vendor?: "openai" | "gemini" | "deepseek" | "openrouter" | "custom_relay";
  reasoningSupportedEfforts?: ReasoningEffort[] | null;
}

interface DirectModelInput {
  providerId?: never;
  label?: string;
  protocol: "openai_responses" | "chat_completions" | "anthropic";
  model: string;
  baseUrl?: string | null;
  secretName?: ProviderSecretName;
  vendor?: "openai" | "gemini" | "deepseek" | "openrouter" | "custom_relay" | null;
  reasoningSupportedEfforts?: ReasoningEffort[] | null;
  apiKey?: string;
}

export interface CloudModelBatchItemInput {
  model: string;
  label?: string;
  reasoningSupportedEfforts?: ReasoningEffort[] | null;
}

export interface CloudModelBatchInput {
  providerId: string;
  models: CloudModelBatchItemInput[];
}

export type CloudModelPresetInput = DirectModelInput | (CloudModelBatchItemInput & {
  providerId: string;
  protocol?: never;
  baseUrl?: never;
  vendor?: never;
  secretName?: never;
  apiKey?: never;
});

export interface CloudModelPresetView extends CloudModelPreset {
  secretPresent: boolean;
  reasoningCapability: ReasoningCapability;
  assignedSlots: ModelRoleSlot[];
}

export interface ModelSlotSetting {
  presetId?: string;
  protocol: "mock" | "openai_responses" | "chat_completions" | "anthropic";
  model: string; baseUrl?: string; secretName?: ProviderSecretName;
  vendor?: "openai" | "gemini" | "deepseek" | "openrouter" | "custom_relay";
  allowCrossProviderRestricted?: boolean; channelDataScope?: ChannelDataScope;
  reasoningEffort?: ReasoningEffort; reasoningSummary?: boolean;
  reasoningSupportedEfforts?: ReasoningEffort[] | null;
}
type SlotOptions = Pick<ModelSlotSetting, "allowCrossProviderRestricted" | "channelDataScope" | "reasoningEffort" | "reasoningSummary">;
export type ModelSlotPatch = (Omit<ModelSlotSetting, "presetId"> & { presetId?: never }) | (SlotOptions & { presetId: string });
export interface ModelSettings {
  companion?: ModelSlotSetting | null; worker?: ModelSlotSetting | null; utility?: ModelSlotSetting | null;
  researchDailyBudgetUsd?: number | null; proactiveOutreachEnabled?: boolean; proactiveDailyCap?: number;
  webUtilityDistillationEnabled?: boolean;
  slotScopes?: Partial<Record<ModelRoleSlot, ChannelDataScope>>;
  slotReasoning?: Partial<Record<ModelRoleSlot, { reasoningEffort?: ReasoningEffort; reasoningSummary?: boolean }>>;
}
export interface ModelSettingsPatch extends Omit<ModelSettings, "companion" | "worker" | "utility"> {
  companion?: ModelSlotPatch | null;
  worker?: ModelSlotPatch | null;
  utility?: ModelSlotPatch | null;
}

const SLOTS: ModelRoleSlot[] = ["companion", "worker", "utility"];
const CLOUD_PRESETS_KEY = "cloud_model_presets_v1";
const VALID_SCOPES = ["full_trust", "work_only", "public_only"];
export const defaultChannelScope = (slot: ModelRoleSlot): ChannelDataScope =>
  slot === "companion" ? "full_trust" : slot === "worker" ? "work_only" : "public_only";

function resolveSecretName(input: {
  secretName?: ProviderSecretName;
  protocol?: string;
  vendor?: string;
}): ProviderSecretName {
  if (input.secretName !== undefined) {
    if (!isProviderSecretName(input.secretName)) throw new Error("Unknown secret name.");
    return input.secretName;
  }
  if (input.protocol === "anthropic") return "ANTHROPIC_API_KEY";
  if (input.vendor === "gemini") return "GEMINI_API_KEY";
  if (["deepseek", "openrouter", "custom_relay"].includes(input.vendor ?? "")) return "CUSTOM_RELAY_API_KEY";
  return "OPENAI_API_KEY";
}

const MODEL_FIELDS = ["protocol", "model", "baseUrl", "vendor", "secretName", "reasoningSupportedEfforts"];
const REASONING_FIELDS = ["reasoningEffort", "reasoningSummary"];
const SLOT_OPTIONS = ["allowCrossProviderRestricted", "channelDataScope", ...REASONING_FIELDS];
const SETTING_FIELDS = [...SLOTS, "slotScopes", "slotReasoning", "researchDailyBudgetUsd", "proactiveDailyCap",
  "proactiveOutreachEnabled", "webUtilityDistillationEnabled"];

function supportedEfforts(value?: ReasoningEffort[] | null) {
  if (value == null) return undefined;
  if (!Array.isArray(value) || !value.every(isValidReasoningEffort)) throw new Error("Invalid reasoning supported efforts.");
  return normalizeSupportedEfforts(value);
}

function checkReasoning(options: SlotOptions) {
  if (options.reasoningEffort !== undefined && !isValidReasoningEffort(options.reasoningEffort)) throw new Error("Invalid reasoning effort.");
  if (options.reasoningSummary !== undefined && typeof options.reasoningSummary !== "boolean") throw new Error("Invalid reasoning summary flag.");
}

function checkScope(scope?: ChannelDataScope) {
  if (scope !== undefined && !VALID_SCOPES.includes(scope)) throw new Error("Invalid channel data scope.");
}

function normalizeModel(input: Omit<DirectModelInput, "providerId">, previous?: ModelSlotSetting | CloudModelPreset) {
  if (!CLOUD_PROTOCOLS.includes(input.protocol)) throw new Error("Unknown model protocol.");
  const model = cleanText(input.model, 120);
  if (!model) throw new Error("Model name required.");
  const vendor = input.vendor ?? undefined;
  if (vendor !== undefined && !VENDORS.includes(vendor)) throw new Error("Unknown model vendor.");
  const baseUrl = normalizeOptionalCloudBaseUrl(input.baseUrl);
  const secretName = resolveSecretName({ secretName: input.secretName, protocol: input.protocol, vendor });
  const sameModel = previous && previous.protocol === input.protocol && previous.model === model && previous.vendor === vendor;
  const efforts = input.reasoningSupportedEfforts === undefined && sameModel
    ? previous.reasoningSupportedEfforts : input.reasoningSupportedEfforts;
  return { protocol: input.protocol, model, vendor, baseUrl, secretName, reasoningSupportedEfforts: supportedEfforts(efforts) };
}

function cloudPresetFingerprint(input: ModelSlotSetting): string {
  return JSON.stringify([
    input.protocol, input.vendor ?? "", normalizeOptionalCloudBaseUrl(input.baseUrl),
    resolveSecretName(input), input.model.trim(), supportedEfforts(input.reasoningSupportedEfforts),
  ]);
}

function presetModel(preset: CloudModelPreset): ModelSlotSetting {
  const { presetId, protocol, model, vendor, baseUrl, secretName, reasoningSupportedEfforts } = preset;
  return { presetId, protocol, model, vendor, baseUrl, secretName, reasoningSupportedEfforts };
}

const OFFICIAL_ORIGINS_BY_SECRET: Partial<Record<ProviderSecretName, readonly string[]>> = {
  OPENAI_API_KEY: ["https://api.openai.com"],
  ANTHROPIC_API_KEY: ["https://api.anthropic.com"],
  GEMINI_API_KEY: ["https://generativelanguage.googleapis.com"],
};

export interface ModelSettingsManagerOptions {
  fetchImpl?: typeof fetch;
  discoveryTimeoutMs?: number;
  defaultOpenAIBaseUrl?: string;
}

export class ModelSettingsManager {
  private readonly forcedRevokedSecrets = new Set<ProviderSecretName>();

  constructor(
    private readonly db: KernelDatabase, private readonly gateway: KernelGateway,
    private readonly broker: CredentialBroker, private readonly budget: BudgetLedger,
    private readonly options: ModelSettingsManagerOptions = {},
  ) { LiveSlotDescriptorRegistry.settings.set(gateway, this); }

  onTrustChanged?: () => void;

  public conversationCatalog() {
    const { saved, presets, cloudProviders } = this.readLibrary();
    const providers = new Map(this.providerViews(cloudProviders, presets).map(p => [p.providerId, p]));
    const assigned = this.resolveAssignedPresetId(saved.companion ?? this.startupCompanion(saved), presets);
    const companion = providers.get(presets.find(p => p.presetId === assigned)?.providerId ?? "");
    const trustedModels = presets.flatMap(p => {
      const owner = providers.get(p.providerId ?? "");
      if (!owner?.trustedForConversation || !owner.secretPresent) return [];
      const base = owner.baseUrl ?? resolveOfficialBaseUrl(owner.protocol, owner.vendor);
      return [{
        presetId: p.presetId, providerId: owner.providerId, providerName: owner.name, label: p.label,
        model: p.model, protocol: owner.protocol, endpointHost: new URL(base).host,
        trustRevision: owner.trustRevision, connectionFingerprint: owner.connectionFingerprint,
        supportedEfforts: resolveReasoningCapability(p).supported,
        isCrossProvider: companion?.connectionFingerprint !== owner.connectionFingerprint,
      }];
    });
    return { trustedModels, companionFingerprint: companion?.connectionFingerprint };
  }

  public projectionForSlot(slot: ModelRoleSlot): ModelProjection {
    const { saved, presets, cloudProviders } = this.readLibrary();
    const info = this.gateway.getSlotInfo(slot);
    const setting = saved[info.inherited ? "companion" : slot] ?? this.startupCompanion(saved);
    const id = this.resolveAssignedPresetId(setting, presets);
    const preset = presets.find(p => p.presetId === id);
    const config = cloudProviders.find(p => p.providerId === preset?.providerId);
    const owner = config && this.providerViews([config], presets)[0];
    return {
      endpointFingerprint: owner?.connectionFingerprint ?? createHash("sha256").update(JSON.stringify([info.name, setting?.baseUrl, setting?.secretName])).digest("hex").slice(0, 32),
      protocol: setting?.protocol ?? (info.isMock ? "mock" : info.name),
      model: info.model, trustRevision: owner?.trustRevision ?? 0,
    };
  }

  public resolveTrustedConversationPreset(presetId: string, bindingRevision = 0) {
    checkPresetId(presetId);
    const { presets, cloudProviders } = this.readLibrary();
    const preset = presets.find(p => p.presetId === presetId);
    if (!preset?.providerId) throw new Error("Invalid conversation preset.");
    const config = this.requireProvider(cloudProviders, preset.providerId);
    const [owner] = this.providerViews([config], presets);
    if (!owner?.trustedForConversation || !owner.secretPresent || this.forcedRevokedSecrets.has(config.secretName)) {
      throw new Error("当前模型授权已变更，请切换其他可用模型。");
    }
    const setting = { ...preset, ...providerConnection(config) };
    const provider = this.createProvider(setting);
    const normalizedBaseUrl = new URL(config.baseUrl ?? resolveOfficialBaseUrl(config.protocol, config.vendor)).href.replace(/\/+$/, "");
    const snapshot: ResolvedModelSnapshot = Object.freeze({
      presetId, providerId: config.providerId, providerName: config.name, model: preset.model, protocol: config.protocol,
      vendor: provider.name, normalizedBaseUrl, endpointFingerprint: owner.connectionFingerprint, trustRevision: owner.trustRevision,
      bindingRevision, effectiveScope: "full_trust", supportedEfforts: Object.freeze(resolveReasoningCapability(setting).supported),
      contextWindow: resolveContextWindow(preset.model), isCrossProvider: owner.connectionFingerprint !== this.projectionForSlot("companion").endpointFingerprint
        || provider.name !== this.gateway.getSlotInfo("companion").name,
    });
    const binding: Extract<SideChatModelBinding, { kind: "cloud_preset" }> = {
      kind: "cloud_preset", presetId, providerId: config.providerId, model: preset.model, provider: provider.name,
      protocol: config.protocol, normalizedBaseUrl, endpointFingerprint: snapshot.endpointFingerprint,
      trustRevision: snapshot.trustRevision, bindingRevision, channelDataScope: "full_trust",
    };
    return { snapshot, binding, provider, name: provider.name, model: preset.model, protocol: config.protocol,
      isCrossProvider: snapshot.isCrossProvider, endpointFingerprint: snapshot.endpointFingerprint };
  }

  // Until the first explicit assignment, the startup OpenAI connection can own the live companion.
  private startupCompanion(saved: ModelSettings): ModelSlotSetting | undefined {
    if (saved.companion !== undefined) return undefined;
    const info = this.gateway.getSlotInfo("companion");
    if (info.isMock || info.name !== "openai") return undefined;
    const baseUrl = this.db.getState("openai_base_url")?.trim() || this.options.defaultOpenAIBaseUrl;
    return { protocol: "openai_responses", model: info.model, secretName: "OPENAI_API_KEY", baseUrl };
  }

  private createProvider(s: ModelSlotSetting, pending?: PendingCredential): ModelProvider {
    const secret = resolveSecretName(s);
    if (s.protocol === "mock") return new MockModelProvider();
    if (!cleanText(s.model, 120)) throw new Error("Model name required.");
    if (s.vendor !== undefined && !VENDORS.includes(s.vendor)) throw new Error("Unknown model vendor.");
    const apiKey = pending?.name === secret ? pending.value : this.broker.getProviderApiKey(secret);
    if (pending?.name === secret && pending.value === null) throw new CloudModelConflict("此密钥正被角色使用，请先切换模型。");
    if (!apiKey) throw new Error("Missing credential: " + secret);
    const baseUrl = normalizeOptionalCloudBaseUrl(s.baseUrl);
    // Reject cross-origin redirects for ALL cloud credentials so API keys / Bearer tokens never leak across origins.
    const send = this.options.fetchImpl ?? fetch;
    const noRedirectFetch = ((url, init) => send(url, { ...init, redirect: "error" })) as typeof fetch;
    const options = { apiKey, model: s.model, baseUrl, fetchImpl: noRedirectFetch };
    if (s.protocol === "anthropic") return new AnthropicMessagesProvider(options);
    if (s.protocol === "openai_responses") return new OpenAIResponsesProvider(options);
    if (s.protocol === "chat_completions") return new OpenAIChatCompletionsProvider({ ...options, vendor: s.vendor });
    throw new Error("Unknown model protocol.");
  }

  /**
   * Instantiates an isolated ModelProvider using the saved slot's protocol/endpoint/credential
   * with an optional model override, without mutating live gateway or database settings.
   */
  public createTransientProvider(slot: ModelRoleSlot = "companion", modelOverride?: string): ModelProvider | null {
    const saved = this.readSavedSettings();
    const base = saved[slot] ?? (slot !== "companion" ? saved.companion : null) ?? null;
    if (!base) return null;
    const override = modelOverride?.trim();
    const setting: ModelSlotSetting = override ? { ...base, model: override } : base;
    return this.createProvider(setting);
  }

  private resolveSlotCapability(
    saved: ModelSettings,
    slot: ModelRoleSlot,
  ): { capability: ReasoningCapability; customEfforts?: ReasoningEffort[] } {
    const own = saved[slot] ?? null;
    const effective = own ?? (slot !== "companion" ? (saved.companion ?? null) : null);
    if (effective) {
      const customEfforts = Array.isArray(effective.reasoningSupportedEfforts)
        ? normalizeSupportedEfforts(effective.reasoningSupportedEfforts)
        : undefined;
      return {
        capability: resolveReasoningCapability({
          protocol: effective.protocol,
          vendor: effective.vendor,
          model: effective.model,
          isMock: effective.protocol === "mock",
          reasoningSupportedEfforts: customEfforts,
        }),
        customEfforts,
      };
    }
    const info = this.gateway.getSlotInfo(slot);
    return {
      capability: resolveReasoningCapability({
        protocol: info.isMock ? "mock" : undefined,
        vendor: info.name,
        model: info.model,
        isMock: info.isMock,
      }),
    };
  }

  private readSavedSettings(): ModelSettings {
    const raw = this.db.getState("model_slots_v02");
    const saved: ModelSettings = raw ? JSON.parse(raw) : {};
    checkFields(saved, SETTING_FIELDS);
    if (saved.slotScopes !== undefined) checkFields(saved.slotScopes, SLOTS);
    if (saved.slotReasoning !== undefined) checkFields(saved.slotReasoning, SLOTS);
    for (const slot of SLOTS) {
      if (saved.slotReasoning?.[slot]) checkFields(saved.slotReasoning[slot], REASONING_FIELDS);
      if (saved[slot]) checkFields(saved[slot], [...MODEL_FIELDS, ...SLOT_OPTIONS, "presetId"]);
    }
    return saved;
  }

  // Synthesize legacy IDs on read. The first library/slot mutation persists the whole snapshot,
  // so replacing a slot cannot silently repurpose a previously advertised legacy ID.
  private readCloudPresets(saved: ModelSettings, migrating: boolean): CloudModelPreset[] {
    const raw = this.db.getState(CLOUD_PRESETS_KEY);
    let presets: CloudModelPreset[] = [];
    if (raw != null) {
      const parsed: CloudModelPreset[] = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error("Corrupt cloud model presets.");
      const ids = new Set<string>();
      presets = parsed.map((preset) => {
        checkFields(preset, [...MODEL_FIELDS, "presetId", "label", "providerId"]);
        checkPresetId(preset.presetId);
        if (ids.has(preset.presetId)) throw new Error("Corrupt cloud model preset ID.");
        if (!isProviderSecretName(preset.secretName) || typeof preset.label !== "string") throw new Error("Corrupt cloud model preset.");
        ids.add(preset.presetId);
        return { providerId: preset.providerId, presetId: preset.presetId, label: cleanText(preset.label, 120), ...normalizeModel(preset) };
      });
    }
    if (raw != null && !migrating) return presets;
    for (const slot of SLOTS) {
      const cfg = saved[slot];
      if (!cfg || cfg.protocol === "mock" || !cfg.model?.trim()) continue;
      if (cfg.presetId && presets.some(p => p.presetId === cfg.presetId)) continue;
      const fields = normalizeModel({ ...cfg, protocol: cfg.protocol });
      const fp = cloudPresetFingerprint(fields);
      if (presets.some((p) => cloudPresetFingerprint(p) === fp)) continue;
      const presetId = cfg.presetId || "legacy-" + slot;
      checkPresetId(presetId);
      if (presets.some((p) => p.presetId === presetId)) throw new Error("Duplicate legacy preset ID.");
      presets.push({ presetId, label: fields.model, ...fields });
    }
    return presets;
  }

  private readLibrary(saved = this.readSavedSettings()) {
    const raw = this.db.getState(CLOUD_PROVIDERS_KEY);
    const presets = this.readCloudPresets(saved, raw === null);
    const cloudProviders = readCloudProviders(raw, presets);
    return { saved, presets, cloudProviders, needsProviderSnapshot: raw === null };
  }

  private publicFieldSecrets(providers: CloudProviderConfig[] = []) {
    // A cold broker's redaction list does not yet include saved custom accounts.
    const secrets = new Set(this.broker.getSecretsForRedaction());
    for (const { secretName } of providers) {
      const key = this.broker.getProviderApiKey(secretName);
      if (key) secrets.add(key);
    }
    return [...secrets].filter(key => key.length >= 6);
  }

  private checkPublicFields(fields: (string | undefined)[], pending?: PendingCredential, providers: CloudProviderConfig[] = []) {
    const secrets = this.publicFieldSecrets(providers);
    if (pending?.value) secrets.push(pending.value);
    checkPublicFields(fields, secrets);
  }

  private revokeTrustForSecret(
    cloudProviders: CloudProviderConfig[],
    secretName: ProviderSecretName,
    alreadyBumpedProviderId?: string,
  ): { nextProviders: CloudProviderConfig[]; revokedIds: string[]; changed: boolean } {
    const revokedIds: string[] = [];
    let changed = false;
    const nextProviders = cloudProviders.map((provider) => {
      if (provider.secretName !== secretName) return provider;
      if (alreadyBumpedProviderId && provider.providerId === alreadyBumpedProviderId) return provider;
      if (provider.trustedForConversation === true) revokedIds.push(provider.providerId);
      changed = true;
      const { trustedForConversation: _drop, ...rest } = provider;
      return { ...rest, trustRevision: (provider.trustRevision ?? 0) + 1 };
    });
    return { nextProviders, revokedIds, changed };
  }

  private providerViews(providers: CloudProviderConfig[], presets: CloudModelPreset[]): CloudProviderView[] {
    const counts = new Map<string, number>();
    for (const { providerId } of presets) {
      if (providerId) counts.set(providerId, (counts.get(providerId) ?? 0) + 1);
    }
    return providers.map(provider => {
      const { present, source, maskedPreview } = this.broker.getProviderSecretStatus(provider.secretName);
      const forcedRevoked = this.forcedRevokedSecrets.has(provider.secretName);
      const effectiveProvider = forcedRevoked
        ? { ...provider, trustedForConversation: false, trustRevision: (provider.trustRevision ?? 0) + 1 }
        : provider;
      return {
        ...effectiveProvider,
        secretPresent: present,
        secretSource: source,
        maskedPreview,
        modelCount: counts.get(provider.providerId) ?? 0,
        trustedForConversation: !forcedRevoked && provider.trustedForConversation === true,
        trustRevision: effectiveProvider.trustRevision ?? 0,
        connectionFingerprint: cloudProviderConnectionFingerprint(effectiveProvider, { present, maskedPreview }),
      };
    });
  }

  public listCloudProviders(): CloudProviderView[] {
    const { cloudProviders, presets } = this.readLibrary();
    return this.providerViews(cloudProviders, presets);
  }

  private requireProvider(providers: CloudProviderConfig[], id: string) {
    checkPresetId(id);
    const provider = providers.find(item => item.providerId === id);
    if (!provider) throw new CloudModelNotFound("Cloud provider not found.");
    return provider;
  }

  private providerBindings(saved: ModelSettings, presets: CloudModelPreset[], id: string) {
    const children = new Set(presets.filter(p => p.providerId === id).map(p => p.presetId));
    const bindings: ModelSettingsPatch = {};
    for (const slot of SLOTS) {
      const presetId = this.resolveAssignedPresetId(saved[slot], presets);
      if (presetId && children.has(presetId)) bindings[slot] = { presetId };
    }
    return bindings;
  }

  public saveCloudProvider(input: Partial<CloudProviderInput>, id?: string) {
    const { saved, presets, cloudProviders } = this.readLibrary();
    const existing = id === undefined ? undefined : this.requireProvider(cloudProviders, id);
    const { config: builtConfig, pending } = buildCloudProvider(input, existing);
    let config = builtConfig;
    const isForcedRevoked = this.forcedRevokedSecrets.has(config.secretName);
    const explicitTrustGranted = input.trustedForConversation === true;
    // Never let a non-explicit mutation (e.g. display rename) inherit old persisted trust while fail-closed revocation is active!
    if (isForcedRevoked && !explicitTrustGranted && config.trustedForConversation === true) {
      const { trustedForConversation: _drop, ...rest } = config;
      config = { ...rest, trustRevision: (config.trustRevision ?? 0) + 1 };
    }
    if (config.trustedForConversation === true) {
      const secretPresent = this.broker.getProviderSecretStatus(config.secretName).present;
      if (!secretPresent) {
        throw new Error("请先配置并保存有效 API 密钥后再设为可信服务商。");
      }
    }
    this.checkPublicFields([config.name, config.baseUrl, input.baseUrl ?? undefined], pending, cloudProviders);
    const patch = this.providerBindings(saved, presets, config.providerId);
    const nextProviders = existing ? cloudProviders.map(p => p === existing ? config : p) : [...cloudProviders, config];
    const nextPresets = presets.map(p => p.providerId === config.providerId ? { ...p, ...providerConnection(config) } : p);
    this.applySettings(patch, saved, nextPresets, nextProviders, pending);
    // Only clear fail-closed revocation when the caller EXPLICITLY granted trust and DB persistence succeeded.
    if (explicitTrustGranted && config.trustedForConversation === true) {
      this.forcedRevokedSecrets.delete(config.secretName);
    }
    const settings = this.getSettings();
    return { provider: settings.cloudProviders.find(p => p.providerId === config.providerId)!, settings };
  }

  public deleteCloudProvider(id: string, force = false) {
    const { saved, presets, cloudProviders } = this.readLibrary();
    const target = this.requireProvider(cloudProviders, id);
    if (target.builtIn) throw new CloudModelConflict("内置官方服务商不可删除，如需停用请清除其密钥。");
    const patch = this.providerBindings(saved, presets, id);
    if (patch.companion) throw new CloudModelConflict("主对话正在使用此服务商下的模型，请先为「主对话」切换其他模型后再删除。");
    const remaining = presets.filter(p => p.providerId !== id);
    if (!force && remaining.length !== presets.length) {
      throw new CloudModelConflict("此服务商下还有已添加模型，确认删除将同时移除这些模型并解绑相关角色。");
    }
    for (const slot of SLOTS) if (patch[slot]) patch[slot] = null;
    const nextProviders = cloudProviders.filter(p => p !== target);
    const name = target.secretName;
    const removeKey = CUSTOM_PROVIDER_SECRET_RE.test(name) && !nextProviders.some(p => p.secretName === name)
      && !remaining.some(p => p.secretName === name)
      && !SLOTS.some(slot => patch[slot] === undefined && saved[slot]?.secretName === name);
    this.applySettings(patch, saved, remaining, nextProviders, removeKey ? { name, value: null } : undefined);
    return { deleted: true, settings: this.getSettings() };
  }

  private resolveAssignedPresetId(cfg: ModelSlotSetting | null | undefined, presets: CloudModelPreset[]) {
    if (!cfg || cfg.protocol === "mock") return undefined;
    if (cfg.presetId) return presets.find((p) => p.presetId === cfg.presetId)?.presetId;
    const fp = cloudPresetFingerprint(cfg);
    return presets.find((p) => cloudPresetFingerprint(p) === fp)?.presetId;
  }

  private presetViews(saved: ModelSettings, presets: CloudModelPreset[]): CloudModelPresetView[] {
    const assignments = SLOTS.map((slot) => ({ slot, id: this.resolveAssignedPresetId(saved[slot], presets) }));
    return presets.map((preset) => ({
      ...preset,
      secretPresent: this.broker.getProviderSecretStatus(preset.secretName).present,
      reasoningCapability: resolveReasoningCapability(preset),
      assignedSlots: assignments.filter(({ id }) => id === preset.presetId).map(({ slot }) => slot),
    }));
  }

  public listCloudModels(): CloudModelPresetView[] {
    const { saved, presets } = this.readLibrary();
    return this.presetViews(saved, presets);
  }

  public saveCloudModelsBatch(input: CloudModelBatchInput) {
    checkFields(input, ["providerId", "models"]);
    const { providerId, models } = input;
    if (!Array.isArray(models) || models.length < 1 || models.length > 100) {
      throw new Error("Provide between 1 and 100 models.");
    }
    const { saved, presets, cloudProviders, needsProviderSnapshot } = this.readLibrary();
    const connection = providerConnection(this.requireProvider(cloudProviders, providerId));
    const secrets = this.publicFieldSecrets(cloudProviders);
    const seen = new Set(presets.map(cloudPresetFingerprint));
    const skipped: string[] = [];
    const start = presets.length;
    for (const item of models) {
      checkFields(item, ["model", "label", "reasoningSupportedEfforts"]);
      const model = cleanText(item.model, 120);
      if (!model) throw new Error("Model name required.");
      const label = item.label === undefined ? model : cleanText(item.label, 80) || model;
      const reasoningSupportedEfforts = supportedEfforts(item.reasoningSupportedEfforts);
      checkPublicFields([label, model], secrets);
      const fields = { ...connection, model, reasoningSupportedEfforts };
      const fingerprint = cloudPresetFingerprint(fields);
      if (seen.has(fingerprint)) {
        skipped.push(model);
        continue;
      }
      seen.add(fingerprint);
      presets.push({ presetId: crypto.randomUUID(), providerId, label, ...fields });
    }

    const settings = this.settingsView(saved, presets, cloudProviders);
    const created = settings.cloudModels.slice(start);
    if (created.length) {
      const changes: Record<string, string> = { [CLOUD_PRESETS_KEY]: JSON.stringify(presets) };
      if (needsProviderSnapshot) changes[CLOUD_PROVIDERS_KEY] = JSON.stringify(cloudProviders);
      this.persistSettings(changes);
      this.db.appendAuditEvent({
        eventType: "settings.cloud_models_batch_saved", actor: "user", dataClass: "public",
        payload: { providerId, createdCount: created.length, skippedCount: skipped.length },
      });
    }
    return { created, skipped, settings };
  }

  public saveCloudModel(input: Partial<CloudModelPresetInput>, id?: string, partial = false) {
    checkFields(input, [...MODEL_FIELDS, "label", "apiKey", "providerId"]);
    const { saved, presets, cloudProviders } = this.readLibrary();
    const existing = presets.find((p) => p.presetId === id);
    if (id !== undefined && !existing) throw new CloudModelNotFound();
    if (!Object.keys(input).length) throw new Error("Empty cloud model preset.");

    // PATCH preserves omitted fields, but never carries a previous provider's endpoint/key to a new provider.
    const prev = partial ? existing : undefined;
    const model = input.model === undefined ? prev?.model : input.model;
    if (!model) throw new Error("Model name required.");
    let fields: ReturnType<typeof normalizeModel>;
    if (input.providerId !== undefined) {
      checkFields(input, ["providerId", "model", "label", "reasoningSupportedEfforts"]);
      const provider = this.requireProvider(cloudProviders, input.providerId);
      fields = normalizeModel({ ...providerConnection(provider), model, reasoningSupportedEfforts: input.reasoningSupportedEfforts }, existing);
    } else {
      const protocol = input.protocol === undefined ? prev?.protocol : input.protocol;
      if (!protocol) throw new Error("Model protocol required.");
      const vendor = input.vendor === undefined && prev?.protocol === protocol ? prev.vendor : input.vendor;
      const connection = prev?.protocol === protocol && prev.vendor === (vendor ?? undefined) ? prev : undefined;
      fields = normalizeModel({
        protocol, model, vendor,
        baseUrl: input.baseUrl === undefined ? connection?.baseUrl : input.baseUrl,
        secretName: input.secretName === undefined ? connection?.secretName : input.secretName,
        reasoningSupportedEfforts: input.reasoningSupportedEfforts,
      }, existing);
    }
    const label = input.label === undefined ? prev?.label : cleanText(input.label, 80);
    const presetId = existing?.presetId ?? crypto.randomUUID();
    const nextPreset: CloudModelPreset = { presetId, label: label || fields.model, ...fields };
    if (input.providerId !== undefined) nextPreset.providerId = input.providerId;
    else linkDirectModel(nextPreset, cloudProviders);
    let pending: PendingCredential | undefined;
    if (input.apiKey !== undefined) {
      if (CUSTOM_PROVIDER_SECRET_RE.test(fields.secretName)) throw new Error("Edit credentials on the provider.");
      const value = cleanText(input.apiKey, 8192);
      if (!value) throw new Error("Invalid inline credential.");
      pending = { name: fields.secretName, value };
    }

    this.checkPublicFields([nextPreset.label, fields.model, fields.baseUrl], pending, cloudProviders);
    const fp = cloudPresetFingerprint(nextPreset);
    if (presets.some((p) => p.presetId !== presetId && cloudPresetFingerprint(p) === fp)) {
      throw new CloudModelConflict("Cloud model preset already exists.");
    }

    const nextPresets = existing ? presets.map((p) => p === existing ? nextPreset : p) : [...presets, nextPreset];
    const patch: ModelSettingsPatch = {};
    for (const slot of SLOTS) {
      if (this.resolveAssignedPresetId(saved[slot], presets) === presetId) patch[slot] = { presetId };
    }
    this.applySettings(patch, saved, nextPresets, cloudProviders, pending);

    this.db.appendAuditEvent({
      eventType: "settings.cloud_model_saved",
      actor: "user",
      dataClass: "public",
      payload: { presetId, protocol: nextPreset.protocol, model: nextPreset.model, updated: Boolean(existing) },
    });

    const settings = this.getSettings();
    const view = settings.cloudModels.find((p) => p.presetId === presetId)!;
    return { preset: view, settings };
  }

  public deleteCloudModel(id: string, force = false) {
    const { saved, presets, cloudProviders } = this.readLibrary();
    const target = presets.find((p) => p.presetId === id);
    if (!target) throw new CloudModelNotFound();

    const boundSlots = SLOTS.filter((slot) => this.resolveAssignedPresetId(saved[slot], presets) === id);
    if (boundSlots.includes("companion")) {
      throw new CloudModelConflict("主对话正在使用此模型，请先为「主对话」切换其他模型后再删除。");
    }
    const secondarySlots = boundSlots.filter((slot) => slot !== "companion");
    if (secondarySlots.length > 0 && !force) {
      throw new CloudModelConflict("此模型正被后台任务或辅助模型使用，确认删除后将恢复与主对话共用。");
    }

    const nextPresets = presets.filter((p) => p.presetId !== id);
    const patch: ModelSettingsPatch = {};
    for (const slot of secondarySlots) patch[slot] = null;
    this.applySettings(patch, saved, nextPresets, cloudProviders);

    this.db.appendAuditEvent({
      eventType: "settings.cloud_model_deleted",
      actor: "user",
      dataClass: "public",
      payload: { presetId: id, unboundSlots: secondarySlots },
    });
    return { deleted: true, settings: this.getSettings() };
  }

  public getSettings() {
    const { saved, presets, cloudProviders } = this.readLibrary();
    return this.settingsView(saved, presets, cloudProviders);
  }

  private settingsView(saved: ModelSettings, presets: CloudModelPreset[], cloudProviders: CloudProviderConfig[]) {
    return {
      slots: Object.fromEntries(SLOTS.map((slot) => {
        const { capability, customEfforts } = this.resolveSlotCapability(saved, slot);
        const presetId = this.resolveAssignedPresetId(saved[slot], presets);
        return [slot, {
          ...saved[slot], ...this.gateway.getSlotInfo(slot), channelDataScope: this.gateway.getChannelDataScope(slot),
          secretPresent: saved[slot] && saved[slot].protocol !== "mock" ? this.broker.getProviderSecretStatus(resolveSecretName(saved[slot])).present : undefined,
          ...(presetId ? { presetId } : {}),
          reasoningCapability: capability,
          ...(customEfforts !== undefined ? { reasoningSupportedEfforts: customEfforts } : {}),
        }];
      })),
      secrets: Object.fromEntries(BUILTIN_PROVIDER_SECRETS.map((key) => [key, this.broker.getProviderSecretStatus(key)])),
      cloudProviders: this.providerViews(cloudProviders, presets),
      cloudModels: this.presetViews(saved, presets),
      researchDailyBudgetUsd: saved.researchDailyBudgetUsd ?? this.budget.getSummary().researchPool.dailyLimitUsd,
      proactiveOutreachEnabled: this.db.getState("proactive_outreach_enabled") === "true",
      webUtilityDistillationEnabled: this.db.getState("web_utility_distillation") === "true",
      proactiveDailyCap: Number(this.db.getState("proactive_daily_cap") ?? "2"),
    };
  }

  public updateSettings(patch: ModelSettingsPatch) {
    checkFields(patch, SETTING_FIELDS);
    if (!Object.keys(patch).length) throw new Error("Empty model settings patch.");
    const { saved, presets, cloudProviders } = this.readLibrary();
    this.applySettings(patch, saved, presets, cloudProviders);
    return this.getSettings();
  }

  private resolveSlot(
    input: ModelSlotPatch, previous: ModelSlotSetting | null | undefined,
    presets: CloudModelPreset[], cloudProviders: CloudProviderConfig[],
  ): ModelSlotSetting {
    checkFields(input, input.presetId !== undefined ? ["presetId", ...SLOT_OPTIONS] : [...MODEL_FIELDS, ...SLOT_OPTIONS]);
    if (input.allowCrossProviderRestricted !== undefined && typeof input.allowCrossProviderRestricted !== "boolean") {
      throw new Error("Invalid cross-provider flag.");
    }
    if (input.presetId !== undefined) {
      checkPresetId(input.presetId);
      const preset = presets.find((p) => p.presetId === input.presetId);
      if (!preset) throw new CloudModelNotFound();
      return { ...presetModel(preset), allowCrossProviderRestricted: input.allowCrossProviderRestricted ?? previous?.allowCrossProviderRestricted };
    }

    if (input.protocol === "mock") {
      if (!cleanText(input.model, 120)) throw new Error("Model name required.");
      resolveSecretName(input);
      return { protocol: "mock", model: input.model, reasoningSupportedEfforts: supportedEfforts(input.reasoningSupportedEfforts) };
    }
    const fields = normalizeModel({ ...input, protocol: input.protocol }, previous ?? undefined);
    this.checkPublicFields([fields.model, fields.baseUrl], undefined, cloudProviders);
    const fp = cloudPresetFingerprint(fields);
    let preset = presets.find((p) => cloudPresetFingerprint(p) === fp);
    if (!preset) {
      preset = { ...fields, presetId: crypto.randomUUID(), label: fields.model };
      linkDirectModel(preset, cloudProviders);
      presets.push(preset);
    }
    return { ...presetModel(preset), allowCrossProviderRestricted: input.allowCrossProviderRestricted };
  }

  private applySettings(patch: ModelSettingsPatch, saved: ModelSettings, presets: CloudModelPreset[],
    cloudProviders: CloudProviderConfig[], pending?: PendingCredential) {
    if (patch.companion === null) throw new Error("Companion slot cannot be removed.");
    if (patch.slotScopes !== undefined) checkFields(patch.slotScopes, SLOTS);
    if (patch.slotReasoning !== undefined) checkFields(patch.slotReasoning, SLOTS);
    const scopes = { ...saved.slotScopes };
    const reasoningMap = { ...saved.slotReasoning };
    const next: ModelSettings = { ...saved, slotScopes: scopes, slotReasoning: reasoningMap };
    const providers = new Map<ModelRoleSlot, SlotConfig | null>();
    const startup = pending?.name === "OPENAI_API_KEY" ? this.startupCompanion(saved) : undefined;

    for (const slot of SLOTS) {
      const input = patch[slot];
      const prev = saved[slot];
      const options = patch.slotReasoning?.[slot];
      if (options !== undefined) {
        checkFields(options, REASONING_FIELDS);
        checkReasoning(options);
      }
      checkScope(patch.slotScopes?.[slot]);
      if (input != null) {
        checkScope(input.channelDataScope);
        checkReasoning(input);
      }
      if ((input?.channelDataScope !== undefined && patch.slotScopes?.[slot] !== undefined)
        || (input?.reasoningEffort !== undefined && options?.reasoningEffort !== undefined)
        || (input?.reasoningSummary !== undefined && options?.reasoningSummary !== undefined)) {
        throw new Error("Duplicate slot option.");
      }

      if (input !== undefined) next[slot] = input === null ? null : this.resolveSlot(input, prev, presets, cloudProviders);
      const cfg = next[slot];
      const scope = input?.channelDataScope ?? patch.slotScopes?.[slot] ?? scopes[slot] ?? prev?.channelDataScope;
      checkScope(scope);
      if (scope !== undefined) scopes[slot] = scope;
      let effort = input?.reasoningEffort ?? options?.reasoningEffort ?? prev?.reasoningEffort ?? reasoningMap[slot]?.reasoningEffort;
      let summary = input?.reasoningSummary ?? options?.reasoningSummary ?? prev?.reasoningSummary ?? reasoningMap[slot]?.reasoningSummary;
      checkReasoning({ reasoningEffort: effort, reasoningSummary: summary });

      // Companion is resolved first, so inherited slots clamp against its new capability too.
      const { capability } = this.resolveSlotCapability(next, slot);
      if (effort === undefined && slot !== "companion" && capability.supported.length && !capability.supported.includes("off")) {
        effort = "off";
      }
      if (effort !== undefined) {
        const clamped = clampReasoningEffort(effort, capability);
        if (effort === "off" && clamped !== effort && summary === false) summary = true;
        effort = clamped;
      }
      const reasoning = { reasoningEffort: effort, reasoningSummary: summary };
      if (effort !== undefined || summary !== undefined) reasoningMap[slot] = reasoning;
      if (cfg) {
        next[slot] = { ...cfg, ...reasoning, channelDataScope: scope ?? defaultChannelScope(slot) };
      }

      // Rotation must refresh every live provider sharing this credential, even on another preset.
      const live = cfg ?? (slot === "companion" ? startup : undefined);
      const rotate = pending && live && live.protocol !== "mock" && resolveSecretName(live) === pending.name;
      if (input !== undefined || rotate) {
        providers.set(slot, live ? {
          provider: this.createProvider(live, pending), ...reasoning,
          allowCrossProviderRestricted: live.allowCrossProviderRestricted === true, channelDataScope: scope ?? defaultChannelScope(slot),
        } : null);
      }
    }

    const changes: Record<string, string | null> = {};
    const cap = patch.proactiveDailyCap;
    if (cap !== undefined) {
      if (!Number.isInteger(cap) || cap < 0 || cap > 20) throw new Error("Invalid outreach daily cap.");
      next.proactiveDailyCap = cap;
      changes.proactive_daily_cap = String(cap);
    }
    for (const [key, stateKey] of [["proactiveOutreachEnabled", "proactive_outreach_enabled"],
      ["webUtilityDistillationEnabled", "web_utility_distillation"]] as const) {
      const enabled = patch[key];
      if (enabled === undefined) continue;
      if (typeof enabled !== "boolean") throw new Error("Invalid model settings flag.");
      next[key] = enabled;
      changes[stateKey] = String(enabled);
    }
    const budget = patch.researchDailyBudgetUsd;
    if (budget === null) {
      delete next.researchDailyBudgetUsd;
      changes.research_daily_budget_usd = null;
    } else if (budget !== undefined) {
      if (!Number.isFinite(budget) || budget < 0 || budget > 1000) throw new Error("Invalid research budget.");
      next.researchDailyBudgetUsd = budget;
    }

    let effectiveCloudProviders = cloudProviders;
    if (pending) {
      const revoked = this.revokeTrustForSecret(cloudProviders, pending.name);
      effectiveCloudProviders = revoked.nextProviders;
    }

    changes.model_slots_v02 = JSON.stringify(next);
    changes[CLOUD_PRESETS_KEY] = JSON.stringify(presets);
    changes[CLOUD_PROVIDERS_KEY] = JSON.stringify(effectiveCloudProviders);
    this.persistSettings(changes, pending);
    this.onTrustChanged?.();
    if (budget !== undefined) this.budget.setResearchDailyLimit(budget ?? Number.POSITIVE_INFINITY);
    for (const [slot, cfg] of providers) {
      this.gateway.setSlotConfig(slot, cfg);
      LiveSlotDescriptorRegistry.register(this.gateway, slot, next[slot] ?? (slot === "companion" ? startup : undefined));
    }
    for (const slot of SLOTS) {
      if (scopes[slot]) this.gateway.setSlotScope(slot, scopes[slot]);
      const reasoning = reasoningMap[slot];
      if (reasoning) this.gateway.setSlotReasoning(slot, reasoning.reasoningEffort, reasoning.reasoningSummary);
    }
    if (Object.keys(patch).length) {
      this.db.appendAuditEvent({ eventType: "settings.models_updated", actor: "user", dataClass: "public",
        payload: { slots: [...providers.keys()], researchBudgetChanged: budget !== undefined } });
    }
  }

  private tryRestoreStoredSecret(name: ProviderSecretName, previous: string | null): boolean {
    try {
      if (previous !== null) this.broker.setManagedSecret(name, previous);
      else this.broker.deleteManagedSecret(name);
      return this.broker.getStoredSecretDirect(name) === previous;
    } catch {
      this.broker.invalidateSecretCache(name);
      return false;
    }
  }

  private failClosedRevokeSecret(name: ProviderSecretName): void {
    this.forcedRevokedSecrets.add(name);
    this.onTrustChanged?.();
    const revokedPatch = this.prepareExternalSecretRevocation(name);
    if (revokedPatch) {
      try { this.db.setStates(revokedPatch); } catch { /* fail-closed active in memory */ }
    }
  }

  private persistSettings(changes: Record<string, string | null>, pending?: PendingCredential) {
    let previous: string | null = null;
    if (pending) {
      const { name, value } = pending;
      // Fail-fast on pre-read errors: NEVER treat an unreadable store as `null` (confirmed absent),
      // otherwise a subsequent rollback could misjudge restoration or delete a real credential.
      try {
        previous = this.broker.getStoredSecretDirect(name);
      } catch {
        throw new ModelStorageError("Failed to read existing provider credential.");
      }
      try {
        if (value === null) this.broker.deleteManagedSecret(name);
        else this.broker.setManagedSecret(name, value);
      } catch {
        // Underlying store may have mutated or deleted the secret (falling back to env) before throwing!
        // Re-read real store directly (ZERO env fallback); if altered or unreadable, restore or fail-closed revoke trust.
        let stillIntact = false;
        try {
          stillIntact = this.broker.getStoredSecretDirect(name) === previous;
        } catch {
          stillIntact = false;
        }
        if (!stillIntact && !this.tryRestoreStoredSecret(name, previous)) {
          this.failClosedRevokeSecret(name);
        }
        // Keychain stderr can contain the command, including escaped secret material.
        throw new ModelStorageError("Failed to store provider credential.");
      }
    }
    try {
      this.db.setStates(changes);
    } catch {
      if (pending) {
        if (!this.tryRestoreStoredSecret(pending.name, previous)) {
          this.failClosedRevokeSecret(pending.name);
          throw new ModelStorageError("Failed to save model settings and restore provider credential.");
        }
      }
      throw new ModelStorageError("Failed to save model settings.");
    }
  }

  public reload(): void {
    const saved = this.readSavedSettings();
    if (typeof saved.researchDailyBudgetUsd === "number") {
      this.budget.setResearchDailyLimit(saved.researchDailyBudgetUsd);
    }
    for (const slot of SLOTS) if (saved.slotScopes?.[slot] || saved[slot]?.channelDataScope) this.gateway.setSlotScope(slot, saved.slotScopes?.[slot] ?? saved[slot]!.channelDataScope!);
    for (const slot of SLOTS) if (saved.slotReasoning?.[slot]) this.gateway.setSlotReasoning(slot, saved.slotReasoning[slot]!.reasoningEffort, saved.slotReasoning[slot]!.reasoningSummary);
    for (const slot of SLOTS) {
      if (saved[slot] === undefined) continue;
      try {
        const s = saved[slot];
        this.gateway.setSlotConfig(slot, s ? {
          provider: this.createProvider(s), allowCrossProviderRestricted: s.allowCrossProviderRestricted === true,
          reasoningEffort: s.reasoningEffort ?? saved.slotReasoning?.[slot]?.reasoningEffort,
          reasoningSummary: s.reasoningSummary ?? saved.slotReasoning?.[slot]?.reasoningSummary,
          channelDataScope: saved.slotScopes?.[slot] ?? s.channelDataScope ?? defaultChannelScope(slot),
        } : null);
        LiveSlotDescriptorRegistry.register(this.gateway, slot, s);
      } catch (err) {
        if (slot === "companion") {
          this.gateway.setSlotConfig(slot, { provider: new MockModelProvider(), reasoningEffort: saved.slotReasoning?.companion?.reasoningEffort,
            reasoningSummary: saved.slotReasoning?.companion?.reasoningSummary, channelDataScope: this.gateway.getChannelDataScope(slot) });
        } else this.gateway.setSlotConfig(slot, null);
        LiveSlotDescriptorRegistry.register(this.gateway, slot);
        this.db.appendAuditEvent({ eventType: "settings.slot_unavailable", actor: "kernel", payload: { slot, error: err instanceof Error ? err.message : String(err) } });
      }
    }
  }

  public setSecret(name: ProviderSecretName, value: string) {
    if (!isProviderSecretName(name)) throw new Error("Unknown secret name.");
    const key = cleanText(value, 8192);
    if (!key) throw new Error("Empty provider credential.");
    this.changeSecret(name, key);
    return { name, ...this.broker.getSecretStatus(name) };
  }

  public deleteSecret(name: ProviderSecretName) {
    if (!isProviderSecretName(name)) throw new Error("Unknown secret name.");
    this.changeSecret(name, null);
    return { name, present: this.broker.getSecretStatus(name).present };
  }

  public prepareExternalSecretRevocation(name: ProviderSecretName): Record<string, string> | null {
    const { cloudProviders } = this.readLibrary();
    const { nextProviders, revokedIds, changed } = this.revokeTrustForSecret(cloudProviders, name);
    if (changed && (revokedIds.length > 0 || this.db.getState(CLOUD_PROVIDERS_KEY) !== null)) {
      return { [CLOUD_PROVIDERS_KEY]: JSON.stringify(nextProviders) };
    }
    return null;
  }

  public forceRevokeSecretInMemory(name: ProviderSecretName): void {
    this.forcedRevokedSecrets.add(name);
    this.onTrustChanged?.();
  }

  public onExternalSecretChanged(name: ProviderSecretName): void {
    const patch = this.prepareExternalSecretRevocation(name);
    if (!patch) return;
    try {
      this.db.setStates(patch);
      this.onTrustChanged?.();
    } catch (err) {
      this.forceRevokeSecretInMemory(name);
      throw err;
    }
  }

  private changeSecret(name: ProviderSecretName, value: string | null) {
    const saved = this.readSavedSettings();
    const { presets, cloudProviders } = this.readLibrary(saved);
    if (SLOTS.some(slot => {
      const cfg = saved[slot] ?? (slot === "companion" ? this.startupCompanion(saved) : undefined);
      return cfg && cfg.protocol !== "mock" && resolveSecretName(cfg) === name;
    })) {
      this.applySettings({}, saved, presets, cloudProviders, { name, value });
      return;
    }
    const { nextProviders, revokedIds, changed } = this.revokeTrustForSecret(cloudProviders, name);
    if (changed && (revokedIds.length > 0 || this.db.getState(CLOUD_PROVIDERS_KEY) !== null)) {
      this.persistSettings({ [CLOUD_PROVIDERS_KEY]: JSON.stringify(nextProviders) }, { name, value });
      this.onTrustChanged?.();
      return;
    }
    // Even when no persisted cloud_providers_v1 row existed yet, fail-fast on pre-read errors and guard secret mutation!
    let previous: string | null = null;
    try {
      previous = this.broker.getStoredSecretDirect(name);
    } catch {
      throw new ModelStorageError("Failed to read existing provider credential.");
    }
    try {
      if (value === null) this.broker.deleteManagedSecret(name);
      else this.broker.setManagedSecret(name, value);
    } catch {
      let stillIntact = false;
      try { stillIntact = this.broker.getStoredSecretDirect(name) === previous; } catch { stillIntact = false; }
      if (!stillIntact && !this.tryRestoreStoredSecret(name, previous)) {
        this.failClosedRevokeSecret(name);
      }
      throw new ModelStorageError("Failed to update provider credential.");
    }
  }

  public async discoverModels(input: DiscoverModelsInput): Promise<DiscoverModelsResult> {
    checkFields(input, ["providerId", "protocol", "vendor", "baseUrl", "secretName", "apiKey", "slot"]);
    if (input.slot !== undefined && !SLOTS.includes(input.slot)) throw new Error("Invalid model slot.");
    for (const value of Object.values(input)) if (value !== undefined) cleanText(value, 8192);
    const { saved, cloudProviders } = this.readLibrary();
    if (input.providerId !== undefined) {
      checkPresetId(input.providerId);
      const provider = cloudProviders.find(p => p.providerId === input.providerId);
      if (!provider) throw new ModelDiscoveryError("Cloud provider not found.", 404);
      if (input.secretName !== undefined && input.secretName !== provider.secretName) {
        throw new ModelDiscoveryError("Credential does not belong to this provider.");
      }
      input = { ...providerConnection(provider), ...input };
    }
    const legacyOpenAiBase = this.db.getState("openai_base_url")?.trim();

    const matchesOrigin = (base: string, origin: string) => {
      try { return validateDiscoveryBaseUrl(base).parsed.origin === origin; }
      catch { return false; } // Invalid legacy URLs cannot authorize credential use.
    };
    const isOriginTrustedForSecret = (secretName: ProviderSecretName, origin: string): boolean => {
      if (OFFICIAL_ORIGINS_BY_SECRET[secretName]?.includes(origin)) return true;
      if (secretName === "OPENAI_API_KEY" && legacyOpenAiBase && matchesOrigin(legacyOpenAiBase, origin)) return true;
      if (cloudProviders.some(p => {
        if (p.secretName !== secretName || (!p.baseUrl && p.vendor === "custom_relay")) return false;
        // A synthesized legacy draft cannot broaden the trust of another provider sharing its key.
        if (p.providerId.startsWith("legacy-custom") && p.providerId !== input.providerId) return false;
        return matchesOrigin(p.baseUrl ?? resolveOfficialBaseUrl(p.protocol, p.vendor), origin);
      })) return true;
      if (CUSTOM_PROVIDER_SECRET_RE.test(secretName)) return false;
      return SLOTS.some((slot) => {
        const cfg = saved[slot];
        return cfg?.baseUrl && cfg.protocol !== "mock" && resolveSecretName(cfg) === secretName && matchesOrigin(cfg.baseUrl, origin);
      });
    };

    return discoverModelsFromEndpoint(input, {
      resolveSavedSecret: (name) => this.broker.getProviderApiKey(name),
      isOriginTrustedForSecret,
      fetchImpl: this.options.fetchImpl,
      timeoutMs: this.options.discoveryTimeoutMs,
    });
  }
}
