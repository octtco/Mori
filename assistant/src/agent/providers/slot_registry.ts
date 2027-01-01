import type { KernelGateway } from "../../kernel/gateway.ts";
import type {
  ModelProjection, ModelRoleSlot, ModelStreamRequest, ReasoningEffort, ResolvedModelSnapshot, SideChatModelBinding,
} from "../../types.ts";

type Cloud = Extract<SideChatModelBinding, { kind: "cloud_slot" }>;
type Descriptor = Pick<Cloud, "slot" | "provider" | "model" | "protocol" | "normalizedBaseUrl">;

type Protocol = Exclude<Cloud["protocol"], "mock">;

export interface TrustedPresetResolver {
  resolveTrustedConversationPreset(presetId: string, bindingRevision?: number): NonNullable<ModelStreamRequest["resolvedModel"]> & {
    binding: Extract<SideChatModelBinding, { kind: "cloud_preset" }>;
    snapshot: ResolvedModelSnapshot;
    protocol: Protocol;
  };
  projectionForSlot(slot: ModelRoleSlot): ModelProjection;
  conversationCatalog(): {
    companionFingerprint: string | undefined;
    trustedModels: Array<{
      presetId: string; providerId: string; providerName: string; label: string;
      model: string; protocol: Protocol; endpointHost: string; trustRevision: number;
      connectionFingerprint: string; supportedEfforts: ReasoningEffort[]; isCrossProvider: boolean;
    }>;
  };
}

export class BindingError extends Error {}

export class LiveSlotDescriptorRegistry {
  static readonly settings = new WeakMap<KernelGateway, TrustedPresetResolver>();

  static resolve(gateway: KernelGateway, id: string, revision = 0) {
    const manager = this.settings.get(gateway);
    if (!manager) throw new BindingError("Model library unavailable.");
    return manager.resolveTrustedConversationPreset(id, revision);
  }

  private static readonly slots = new WeakMap<KernelGateway, Map<ModelRoleSlot, Descriptor>>();
  static register(gateway: KernelGateway, slot: ModelRoleSlot, settings?: { protocol: Cloud["protocol"]; baseUrl?: string } | null) {
    const slots = this.slots.get(gateway) ?? new Map<ModelRoleSlot, Descriptor>();
    this.slots.set(gateway, slots);
    const { name, model, isMock, inherited } = gateway.getSlotInfo(slot);
    if (inherited) return slots.delete(slot);
    const protocol = isMock ? "mock" : settings?.protocol ?? "openai_responses";
    const raw = protocol === "mock" ? "" : settings?.baseUrl?.trim();
    const endpoint = raw ? new URL(raw).href.replace(/\/+$/, "") : "";
    const official = name === "openai" && endpoint === "https://api.openai.com/v1";
    const normalizedBaseUrl = official ? "" : endpoint;
    slots.set(slot, Object.freeze({ slot, provider: name, model, protocol, normalizedBaseUrl }));
  }

  static availableModels(gateway: KernelGateway, sessionId: string) {
    const models: Pick<Cloud, "slot" | "model" | "provider">[] = [];
    const seen = new Set<string>();
    for (const slot of ["companion", "worker", "utility"] as const) {
      let binding: Cloud;
      try {
        binding = this.snapshot(gateway, sessionId, slot);
      } catch (error) {
        if (error instanceof BindingError) continue;
        throw error;
      }
      const { model, provider, protocol, normalizedBaseUrl } = binding;
      const key = JSON.stringify([provider, model, protocol, normalizedBaseUrl]);
      if (seen.has(key)) continue;
      seen.add(key);
      models.push({ slot, model, provider });
    }
    return models;
  }

  static snapshot(gateway: KernelGateway, sessionId: string, slot: ModelRoleSlot): Cloud {
    const info = gateway.getSlotInfo(slot), companion = gateway.getSlotInfo("companion");
    const descriptor = this.slots.get(gateway)?.get(slot);
    if (!descriptor || info.name !== descriptor.provider || info.model !== descriptor.model
      || (slot !== "companion" && info.inherited) || info.name !== companion.name
      || gateway.getChannelDataScope(slot) !== "full_trust" || gateway.getChannelDataScope("companion") !== "full_trust"
      || !gateway.retainsModelHistory(sessionId, slot)) throw new BindingError("Model slot unavailable or no longer fully trusted.");
    return { kind: "cloud_slot", ...descriptor, channelDataScope: "full_trust", companionProvider: companion.name };
  }
}
