import { LiveSlotDescriptorRegistry } from "../agent/providers/slot_registry.ts";
import { MockModelProvider } from "../agent/providers/mock.ts";
import { OpenAIResponsesProvider } from "../agent/providers/openai.ts";
import type { ConnectionSettingsSnapshot, ConnectionSettingsUpdate } from "../agent/server/routes.ts";
import type { ProviderSecretName } from "../kernel/cred_broker.ts";
import type { BootstrappedAssistant, BootstrapOverrides } from "./types.ts";

type ConnectionInputs = Pick<BootstrappedAssistant,
  "config" | "db" | "credBroker" | "gateway" | "modelSettings" | "runtime"
> & { overrides: Pick<BootstrapOverrides, "provider"> };

export function createConnections({
  config, overrides, db, credBroker, gateway, modelSettings, runtime,
}: ConnectionInputs) {
  const getConnectionSettings = (): ConnectionSettingsSnapshot => {
    const openai = credBroker.getOpenAIStatus();
    return {
      storeKind: credBroker.getStoreKind(), provider: gateway.getProviderInfo(),
      openai: { present: openai.present, source: openai.source, maskedPreview: openai.maskedPreview,
        model: db.getState("openai_model")?.trim() || config.openaiModel,
        baseUrl: (db.getState("openai_base_url")?.trim() || config.openaiBaseUrl).replace(/\/+$/, "") },
    };
  };

  const reloadLiveConnections = () => {
    const apiKey = credBroker.getOpenAIApiKey();
    const model = db.getState("openai_model")?.trim() || config.openaiModel;
    const baseUrl = (db.getState("openai_base_url")?.trim() || config.openaiBaseUrl).replace(/\/+$/, "");
    gateway.setProvider(apiKey ? new OpenAIResponsesProvider({ apiKey, model, baseUrl }) : (overrides.provider ?? new MockModelProvider()));
    LiveSlotDescriptorRegistry.register(gateway, "companion", { protocol: "openai_responses", baseUrl });
    modelSettings.reload();
    runtime.emit({ type: "system.status", status: { online: true, provider: gateway.getProviderInfo() } });
  };

  const parseValidHttpBaseUrl = (raw: string): string => {
    const normalized = raw.trim().replace(/\/+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      throw new Error("Invalid OpenAI Base URL (must be a valid http:// or https:// URL).");
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname || parsed.username || parsed.password) {
      throw new Error("Invalid OpenAI Base URL (must be a valid http:// or https:// URL with a hostname and no embedded credentials).");
    }
    return normalized;
  };

  const tryRestoreManagedSecret = (key: ProviderSecretName, previousValue: string | null): boolean => {
    try {
      if (previousValue !== null) credBroker.setManagedSecret(key, previousValue);
      else credBroker.deleteManagedSecret(key);
      // Verify directly against the underlying secret store with ZERO env-var fallback.
      return credBroker.getStoredSecretDirect(key) === previousValue;
    } catch {
      credBroker.invalidateSecretCache(key);
      return false;
    }
  };

  const updateConnectionSettings = (update: ConnectionSettingsUpdate): ConnectionSettingsSnapshot => {
    const nextApiKey = update.openaiApiKey?.trim() ?? "";
    const nextModel = update.openaiModel?.trim() ?? "";
    const nextBaseUrl = update.openaiBaseUrl?.trim() ? parseValidHttpBaseUrl(update.openaiBaseUrl) : "";

    const prevBase = (db.getState("openai_base_url")?.trim() || config.openaiBaseUrl).replace(/\/+$/, "");
    const baseChanged = Boolean(nextBaseUrl && nextBaseUrl !== prevBase);
    const openaiAuthOrBaseChanged = Boolean(nextApiKey) || baseChanged;
    const dbChanges: Record<string, string | null> = {};
    if (nextModel) dbChanges.openai_model = nextModel.slice(0, 120);
    if (nextBaseUrl) dbChanges.openai_base_url = nextBaseUrl;
    const revokedPatch = openaiAuthOrBaseChanged
      ? modelSettings.prepareExternalSecretRevocation("OPENAI_API_KEY")
      : null;
    if (revokedPatch) Object.assign(dbChanges, revokedPatch);

    let previousApiKey: string | null = null;
    if (nextApiKey) {
      // Fail-fast if existing secret cannot be read from underlying store (distinguish unreadable vs verified absent).
      previousApiKey = credBroker.getStoredSecretDirect("OPENAI_API_KEY");
      try {
        credBroker.setManagedSecret("OPENAI_API_KEY", nextApiKey);
      } catch (err) {
        // Keychain write may have partially persisted before readback verification threw;
        // verify directly against underlying store (ZERO env fallback), attempt rollback, and fail-closed on trust if uncertain.
        let stillIntact = false;
        try { stillIntact = credBroker.getStoredSecretDirect("OPENAI_API_KEY") === previousApiKey; } catch { stillIntact = false; }
        if (!stillIntact && !tryRestoreManagedSecret("OPENAI_API_KEY", previousApiKey)) {
          modelSettings.forceRevokeSecretInMemory("OPENAI_API_KEY");
          if (revokedPatch) {
            try { db.setStateBatch(revokedPatch); } catch { /* in-memory fail-closed revocation already active */ }
          }
        }
        throw err;
      }
    }

    if (Object.keys(dbChanges).length > 0) {
      try {
        // Atomic commit: model, baseUrl, and trust revocation succeed or fail together with zero partial residue.
        db.setStateBatch(dbChanges);
      } catch (err) {
        if (nextApiKey) {
          const restored = tryRestoreManagedSecret("OPENAI_API_KEY", previousApiKey);
          if (!restored) {
            modelSettings.forceRevokeSecretInMemory("OPENAI_API_KEY");
            throw new Error(
              `Failed to persist connection settings and failed to restore previous OPENAI_API_KEY; trust revoked fail-closed (${err instanceof Error ? err.message : String(err)}).`,
            );
          }
        }
        throw err;
      }
    }
    runtime.invalidateRevokedModels();
    reloadLiveConnections();
    return getConnectionSettings();
  };

  const clearConnectionSecret = (key: ProviderSecretName): ConnectionSettingsSnapshot => {
    // Fail-fast if existing secret cannot be read from underlying store (never treat unreadable as absent).
    const previousApiKey = credBroker.getStoredSecretDirect(key);
    const revokedPatch = modelSettings.prepareExternalSecretRevocation(key);
    try {
      credBroker.deleteManagedSecret(key);
    } catch (err) {
      // Re-read real underlying store directly (ZERO env fallback); if deleted or unreadable, attempt restore or fail-closed untrusted!
      let stillIntact = false;
      try {
        stillIntact = credBroker.getStoredSecretDirect(key) === previousApiKey;
      } catch {
        stillIntact = false;
      }
      if (!stillIntact) {
        const restored = tryRestoreManagedSecret(key, previousApiKey);
        if (!restored) {
          modelSettings.forceRevokeSecretInMemory(key);
          if (revokedPatch) {
            try { db.setStateBatch(revokedPatch); } catch { /* fail-closed active in memory */ }
          }
        }
      }
      throw err;
    }
    if (revokedPatch) {
      try {
        db.setStateBatch(revokedPatch);
      } catch (err) {
        const restored = tryRestoreManagedSecret(key, previousApiKey);
        if (!restored) {
          modelSettings.forceRevokeSecretInMemory(key);
          throw new Error(
            `Failed to persist trust revocation after clearing ${key} and failed to restore secret; trust revoked fail-closed (${err instanceof Error ? err.message : String(err)}).`,
          );
        }
        throw err;
      }
    }
    runtime.invalidateRevokedModels();
    reloadLiveConnections();
    return getConnectionSettings();
  };

  return { getConnectionSettings, updateConnectionSettings, clearConnectionSecret };
}
