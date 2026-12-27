import { LiveSlotDescriptorRegistry } from "../execution/side_chat_model.ts";
import { CredentialBroker, type ProviderSecretName } from "../../kernel/cred_broker.ts";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { BudgetLedger, KernelGateway, SlotConfig } from "../../kernel/gateway.ts";
import type { ChannelDataScope, ModelProvider, ModelRoleSlot, ReasoningCapability, ReasoningEffort } from "../../types.ts";
import { AnthropicMessagesProvider } from "./anthropic.ts";
import { OpenAIChatCompletionsProvider } from "./chat_completions.ts";
import { MockModelProvider } from "./mock.ts";
import {
  discoverModelsFromEndpoint,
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

export interface ModelSlotSetting {
  protocol: "mock" | "openai_responses" | "chat_completions" | "anthropic";
  model: string; baseUrl?: string; secretName?: ProviderSecretName;
  vendor?: "openai" | "gemini" | "deepseek" | "openrouter" | "custom_relay";
  allowCrossProviderRestricted?: boolean; channelDataScope?: ChannelDataScope;
  reasoningEffort?: ReasoningEffort; reasoningSummary?: boolean;
  reasoningSupportedEfforts?: ReasoningEffort[] | null;
}
export interface ModelSettings {
  companion?: ModelSlotSetting | null; worker?: ModelSlotSetting | null; utility?: ModelSlotSetting | null;
  researchDailyBudgetUsd?: number | null; proactiveOutreachEnabled?: boolean; proactiveDailyCap?: number;
  webUtilityDistillationEnabled?: boolean;
  slotScopes?: Partial<Record<ModelRoleSlot, ChannelDataScope>>;
  slotReasoning?: Partial<Record<ModelRoleSlot, { reasoningEffort?: ReasoningEffort; reasoningSummary?: boolean }>>;
}

const SLOTS: ModelRoleSlot[] = ["companion", "worker", "utility"];
const SECRETS: ProviderSecretName[] = ["OPENAI_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY", "CUSTOM_RELAY_API_KEY"];
const VALID_SCOPES = ["full_trust", "work_only", "public_only"];
export const defaultChannelScope = (slot: ModelRoleSlot): ChannelDataScope =>
  slot === "companion" ? "full_trust" : slot === "worker" ? "work_only" : "public_only";

const OFFICIAL_ORIGINS_BY_SECRET: Partial<Record<ProviderSecretName, readonly string[]>> = {
  OPENAI_API_KEY: ["https://api.openai.com"],
  ANTHROPIC_API_KEY: ["https://api.anthropic.com"],
  GEMINI_API_KEY: ["https://generativelanguage.googleapis.com"],
};

export interface ModelSettingsManagerOptions {
  fetchImpl?: typeof fetch;
  discoveryTimeoutMs?: number;
}

export class ModelSettingsManager {
  constructor(
    private readonly db: KernelDatabase, private readonly gateway: KernelGateway,
    private readonly broker: CredentialBroker, private readonly budget: BudgetLedger,
    private readonly options: ModelSettingsManagerOptions = {},
  ) {}

  private createProvider(s: ModelSlotSetting): ModelProvider {
    if (s.secretName !== undefined && !SECRETS.includes(s.secretName)) throw new Error("Unknown secret name.");
    if (s.protocol === "mock") return new MockModelProvider();
    if (!s.model?.trim() || s.model.length > 120) throw new Error("Model name required.");
    if (s.vendor && !["openai", "gemini", "deepseek", "openrouter", "custom_relay"].includes(s.vendor)) throw new Error("Unknown model vendor.");
    const secret = s.secretName ?? (s.protocol === "anthropic" ? "ANTHROPIC_API_KEY"
      : s.vendor === "gemini" ? "GEMINI_API_KEY"
      : ["deepseek", "openrouter", "custom_relay"].includes(s.vendor ?? "") ? "CUSTOM_RELAY_API_KEY" : "OPENAI_API_KEY");
    const apiKey = this.broker.getProviderApiKey(secret);
    if (!apiKey) throw new Error(`Missing credential: ${secret}`);
    if (s.baseUrl) {
      const parsed = new URL(s.baseUrl);
      if (!["https:", "http:"].includes(parsed.protocol) || (parsed.protocol === "http:" && !["localhost", "127.0.0.1"].includes(parsed.hostname))) {
        throw new Error("Unsafe model base URL.");
      }
    }
    if (s.protocol === "anthropic") return new AnthropicMessagesProvider({ apiKey, model: s.model, baseUrl: s.baseUrl });
    if (s.protocol === "openai_responses") return new OpenAIResponsesProvider({ apiKey, model: s.model, baseUrl: s.baseUrl });
    if (s.protocol === "chat_completions") return new OpenAIChatCompletionsProvider({ apiKey, model: s.model, baseUrl: s.baseUrl, vendor: s.vendor });
    throw new Error("Unknown model protocol.");
  }

  /**
   * Instantiates an isolated ModelProvider using the saved slot's protocol/endpoint/credential
   * with an optional model override, without mutating live gateway or database settings.
   */
  public createTransientProvider(slot: ModelRoleSlot = "companion", modelOverride?: string): ModelProvider | null {
    const raw = this.db.getState("model_slots_v02");
    const saved = raw ? (JSON.parse(raw) as ModelSettings) : {};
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

  public getSettings() {
    const raw = this.db.getState("model_slots_v02");
    const saved = raw ? (JSON.parse(raw) as ModelSettings) : {};
    return {
      slots: Object.fromEntries(SLOTS.map((slot) => {
        const { capability, customEfforts } = this.resolveSlotCapability(saved, slot);
        return [slot, {
          ...saved[slot], ...this.gateway.getSlotInfo(slot), channelDataScope: this.gateway.getChannelDataScope(slot),
          secretPresent: saved[slot]?.secretName ? this.broker.getProviderSecretStatus(saved[slot]!.secretName!).present : undefined,
          reasoningCapability: capability,
          ...(customEfforts !== undefined ? { reasoningSupportedEfforts: customEfforts } : {}),
        }];
      })),
      secrets: Object.fromEntries(SECRETS.map((key) => [key, this.broker.getProviderSecretStatus(key)])),
      researchDailyBudgetUsd: saved.researchDailyBudgetUsd ?? this.budget.getSummary().researchPool.dailyLimitUsd,
      proactiveOutreachEnabled: this.db.getState("proactive_outreach_enabled") === "true",
      webUtilityDistillationEnabled: this.db.getState("web_utility_distillation") === "true",
      proactiveDailyCap: Number(this.db.getState("proactive_daily_cap") ?? "2"),
    };
  }

  public updateSettings(patch: ModelSettings) {
    if (patch.companion === null) throw new Error("Companion slot cannot be removed.");
    const saved = JSON.parse(this.db.getState("model_slots_v02") || "{}") as ModelSettings;
    const next: ModelSettings = { ...saved };
    const providers = new Map<ModelRoleSlot, SlotConfig | null>();
    const scopes = { ...saved.slotScopes, ...patch.slotScopes };
    for (const sc of Object.values(scopes)) if (sc && !VALID_SCOPES.includes(sc)) throw new Error("Invalid channel data scope.");
    const reasoningMap = { ...saved.slotReasoning, ...patch.slotReasoning };
    for (const e of Object.values(reasoningMap)) {
      if (e?.reasoningEffort !== undefined && !isValidReasoningEffort(e.reasoningEffort)) throw new Error("Invalid reasoning effort.");
      if (e?.reasoningSummary !== undefined && typeof e.reasoningSummary !== "boolean") throw new Error("Invalid reasoning summary flag.");
    }

    for (const slot of SLOTS) {
      if (patch[slot] === undefined) continue;
      const s = patch[slot];
      if (s?.channelDataScope && !VALID_SCOPES.includes(s.channelDataScope)) throw new Error("Invalid channel data scope.");
      if (s?.channelDataScope) scopes[slot] = s.channelDataScope;
      if (s?.reasoningEffort !== undefined && !isValidReasoningEffort(s.reasoningEffort)) throw new Error("Invalid reasoning effort.");
      if (s?.reasoningSummary !== undefined && typeof s.reasoningSummary !== "boolean") throw new Error("Invalid reasoning summary flag.");
      let customSupportedEfforts: ReasoningEffort[] | undefined;
      if (s) {
        if (s.reasoningSupportedEfforts === null) {
          customSupportedEfforts = undefined;
        } else if (s.reasoningSupportedEfforts !== undefined) {
          if (!Array.isArray(s.reasoningSupportedEfforts) || !s.reasoningSupportedEfforts.every((x) => isValidReasoningEffort(x))) {
            throw new Error("Invalid reasoning supported efforts.");
          }
          customSupportedEfforts = normalizeSupportedEfforts(s.reasoningSupportedEfforts);
        } else {
          const prev = saved[slot];
          const sameModel = Boolean(prev && prev.protocol === s.protocol && prev.model === s.model && prev.vendor === s.vendor);
          if (sameModel && Array.isArray(prev?.reasoningSupportedEfforts)) {
            customSupportedEfforts = normalizeSupportedEfforts(prev.reasoningSupportedEfforts);
          }
        }
      }
      if (s && (s.reasoningEffort !== undefined || s.reasoningSummary !== undefined)) {
        reasoningMap[slot] = { reasoningEffort: s.reasoningEffort, reasoningSummary: s.reasoningSummary };
      }
      const effort = s?.reasoningEffort ?? reasoningMap[slot]?.reasoningEffort;
      const summary = s?.reasoningSummary ?? reasoningMap[slot]?.reasoningSummary;
      const scope = scopes[slot] ?? defaultChannelScope(slot);
      next[slot] = s ? {
        protocol: s.protocol, model: s.model, baseUrl: s.baseUrl, vendor: s.vendor, secretName: s.secretName,
        reasoningEffort: effort, reasoningSummary: summary,
        ...(customSupportedEfforts !== undefined ? { reasoningSupportedEfforts: customSupportedEfforts } : {}),
        allowCrossProviderRestricted: s.allowCrossProviderRestricted === true, channelDataScope: scope,
      } : null;
      providers.set(slot, s ? { provider: this.createProvider(s), reasoningEffort: effort, reasoningSummary: summary,
        allowCrossProviderRestricted: s.allowCrossProviderRestricted === true, channelDataScope: scope } : null);
    }
    for (const slot of SLOTS) if (patch.slotReasoning?.[slot] && next[slot]) next[slot] = { ...next[slot]!, ...patch.slotReasoning[slot] };

    // Auto-clamp each slot's reasoningEffort into its resolved capability when supported list is non-empty.
    for (const slot of SLOTS) {
      const { capability } = this.resolveSlotCapability(next, slot);
      if (capability.supported.length === 0) continue;
      const currentEffort = next[slot]?.reasoningEffort ?? reasoningMap[slot]?.reasoningEffort;
      if (currentEffort !== undefined) {
        const clamped = clampReasoningEffort(currentEffort, capability);
        if (clamped !== currentEffort) {
          const prevSummary = next[slot]?.reasoningSummary ?? reasoningMap[slot]?.reasoningSummary;
          const nextSummary = currentEffort === "off" && prevSummary === false ? true : prevSummary;
          if (next[slot]) {
            next[slot] = { ...next[slot]!, reasoningEffort: clamped, ...(nextSummary !== undefined ? { reasoningSummary: nextSummary } : {}) };
          }
          reasoningMap[slot] = { ...reasoningMap[slot], reasoningEffort: clamped, ...(nextSummary !== undefined ? { reasoningSummary: nextSummary } : {}) };
          const provCfg = providers.get(slot);
          if (provCfg) {
            provCfg.reasoningEffort = clamped;
            if (nextSummary !== undefined) provCfg.reasoningSummary = nextSummary;
          }
        }
      } else if (slot !== "companion" && !capability.supported.includes("off")) {
        const clamped = clampReasoningEffort("off", capability);
        if (next[slot]) next[slot] = { ...next[slot]!, reasoningEffort: clamped };
        reasoningMap[slot] = { ...reasoningMap[slot], reasoningEffort: clamped };
        const provCfg = providers.get(slot);
        if (provCfg) provCfg.reasoningEffort = clamped;
      }
    }

    next.slotScopes = scopes;
    next.slotReasoning = reasoningMap;
    if (patch.proactiveDailyCap !== undefined && (!Number.isInteger(patch.proactiveDailyCap) || patch.proactiveDailyCap < 0 || patch.proactiveDailyCap > 20)) {
      throw new Error("Invalid outreach daily cap.");
    }
    if (patch.researchDailyBudgetUsd === null) {
      this.budget.setResearchDailyLimit(Number.POSITIVE_INFINITY);
      delete next.researchDailyBudgetUsd;
      this.db.deleteState("research_daily_budget_usd");
    } else if (patch.researchDailyBudgetUsd !== undefined) {
      this.budget.setResearchDailyLimit(patch.researchDailyBudgetUsd);
      next.researchDailyBudgetUsd = patch.researchDailyBudgetUsd;
    }
    if (patch.proactiveOutreachEnabled !== undefined) next.proactiveOutreachEnabled = patch.proactiveOutreachEnabled;
    if (patch.webUtilityDistillationEnabled !== undefined) next.webUtilityDistillationEnabled = patch.webUtilityDistillationEnabled;
    if (patch.proactiveDailyCap !== undefined) next.proactiveDailyCap = patch.proactiveDailyCap;

    this.db.setState("model_slots_v02", JSON.stringify(next));
    if (patch.proactiveOutreachEnabled !== undefined) this.db.setState("proactive_outreach_enabled", String(patch.proactiveOutreachEnabled));
    if (patch.webUtilityDistillationEnabled !== undefined) this.db.setState("web_utility_distillation", String(patch.webUtilityDistillationEnabled));
    if (patch.proactiveDailyCap !== undefined) this.db.setState("proactive_daily_cap", String(patch.proactiveDailyCap));
    this.db.appendAuditEvent({ eventType: "settings.models_updated", actor: "user", dataClass: "public", payload: { slots: [...providers.keys()], researchBudgetChanged: patch.researchDailyBudgetUsd !== undefined } });

    for (const [slot, cfg] of providers) {
      this.gateway.setSlotConfig(slot, cfg);
      LiveSlotDescriptorRegistry.register(this.gateway, slot, next[slot]);
    }
    for (const slot of SLOTS) if (scopes[slot]) this.gateway.setSlotScope(slot, scopes[slot]!);
    for (const slot of SLOTS) if (reasoningMap[slot]) this.gateway.setSlotReasoning(slot, reasoningMap[slot]!.reasoningEffort, reasoningMap[slot]!.reasoningSummary);
    return this.getSettings();
  }

  public reload(): void {
    const saved = JSON.parse(this.db.getState("model_slots_v02") || "{}") as ModelSettings;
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
    if (!SECRETS.includes(name)) throw new Error("Unknown secret name.");
    this.broker.setManagedSecret(name, value);
    this.reload();
    return { name, ...this.broker.getSecretStatus(name) };
  }
  public deleteSecret(name: ProviderSecretName) {
    if (!SECRETS.includes(name)) throw new Error("Unknown secret name.");
    this.broker.deleteManagedSecret(name);
    this.reload();
    return { name, present: false };
  }

  public async discoverModels(input: DiscoverModelsInput): Promise<DiscoverModelsResult> {
    const raw = this.db.getState("model_slots_v02");
    const saved = raw ? (JSON.parse(raw) as ModelSettings) : {};
    const legacyOpenAiBase = this.db.getState("openai_base_url")?.trim();

    const isOriginTrustedForSecret = (secretName: ProviderSecretName, origin: string): boolean => {
      if (OFFICIAL_ORIGINS_BY_SECRET[secretName]?.includes(origin)) return true;
      if (secretName === "OPENAI_API_KEY" && legacyOpenAiBase) {
        try {
          if (new URL(legacyOpenAiBase).origin === origin) return true;
        } catch {
          // ignore invalid legacy URL
        }
      }
      for (const slot of SLOTS) {
        const cfg = saved[slot];
        if (!cfg?.baseUrl) continue;
        const cfgSecret = cfg.secretName ?? (cfg.protocol === "anthropic" ? "ANTHROPIC_API_KEY"
          : cfg.vendor === "gemini" ? "GEMINI_API_KEY"
          : ["deepseek", "openrouter", "custom_relay"].includes(cfg.vendor ?? "") ? "CUSTOM_RELAY_API_KEY" : "OPENAI_API_KEY");
        if (cfgSecret !== secretName) continue;
        try {
          if (new URL(cfg.baseUrl).origin === origin) return true;
        } catch {
          // ignore invalid stored URL
        }
      }
      return false;
    };

    return discoverModelsFromEndpoint(input, {
      resolveSavedSecret: (name) => this.broker.getProviderApiKey(name),
      isOriginTrustedForSecret,
      fetchImpl: this.options.fetchImpl,
      timeoutMs: this.options.discoveryTimeoutMs,
    });
  }
}
