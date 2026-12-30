import { createHash } from "node:crypto";
import {
  CUSTOM_PROVIDER_SECRET_RE, isProviderSecretName, type CredentialLookupResult, type ProviderSecretName,
} from "../../kernel/cred_broker.ts";
import { redactSecretString } from "../observability/redaction.ts";
import { resolveOfficialBaseUrl, validateDiscoveryBaseUrl, type DiscoverModelsProtocol } from "./model_discovery.ts";

export const CLOUD_PROVIDERS_KEY = "cloud_providers_v1";
export const CLOUD_PROTOCOLS = ["openai_responses", "chat_completions", "anthropic"] as const;
export const VENDORS = ["openai", "gemini", "deepseek", "openrouter", "custom_relay"] as const;

export interface CloudProviderConfig {
  providerId: string;
  name: string;
  builtIn?: boolean;
  protocol: DiscoverModelsProtocol;
  vendor?: typeof VENDORS[number];
  baseUrl?: string;
  secretName: ProviderSecretName;
  trustedForConversation?: boolean;
  trustRevision?: number;
}

export interface CloudProviderInput {
  name?: string;
  protocol: DiscoverModelsProtocol;
  vendor?: CloudProviderConfig["vendor"] | null;
  baseUrl?: string | null;
  apiKey?: string;
  clearApiKey?: boolean;
  trustedForConversation?: boolean;
}

export interface CloudProviderView extends CloudProviderConfig {
  secretPresent: boolean;
  secretSource: CredentialLookupResult["source"];
  maskedPreview: string | null;
  modelCount: number;
  trustedForConversation: boolean;
  trustRevision: number;
  connectionFingerprint: string;
}

type Connection = Pick<CloudProviderConfig, "protocol" | "vendor" | "baseUrl" | "secretName">;
const BUILT_INS: CloudProviderConfig[] = [
  { providerId: "openai", name: "OpenAI", builtIn: true, protocol: "openai_responses", vendor: "openai", secretName: "OPENAI_API_KEY" },
  { providerId: "anthropic", name: "Anthropic", builtIn: true, protocol: "anthropic", secretName: "ANTHROPIC_API_KEY" },
  { providerId: "gemini", name: "Gemini", builtIn: true, protocol: "chat_completions", vendor: "gemini", secretName: "GEMINI_API_KEY" },
];

export function checkPresetId(id: string) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid preset ID.");
}

export function checkFields(value: unknown, allowed: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some((key) => !allowed.includes(key))) throw new Error("Invalid model settings fields.");
}

export function cleanText(value: string, max: number): string {
  if (typeof value !== "string" || /[\x00-\x1f\x7f-\x9f]/.test(value) || value.trim().length > max) {
    throw new Error("Invalid model settings text.");
  }
  return value.trim();
}

export function normalizeOptionalCloudBaseUrl(raw?: string | null): string | undefined {
  if (raw == null) return undefined;
  const trimmed = cleanText(raw, 2048);
  if (!trimmed) return undefined;
  return validateDiscoveryBaseUrl(trimmed).normalizedBase;
}

export function providerConnection({ protocol, vendor, baseUrl, secretName }: Connection): Connection {
  return { protocol, vendor, baseUrl, secretName };
}

function customSecretName(id: string): ProviderSecretName {
  return `PROVIDER_${id.replace(/-/g, "")}_API_KEY`;
}

function validateConfig(config: CloudProviderConfig) {
  if (!config.name || !CLOUD_PROTOCOLS.includes(config.protocol)
    || (config.vendor !== undefined && !VENDORS.includes(config.vendor))
    || !isProviderSecretName(config.secretName)
    || (config.trustedForConversation !== undefined && typeof config.trustedForConversation !== "boolean")
    || (config.trustRevision !== undefined && (!Number.isInteger(config.trustRevision) || config.trustRevision < 0))) {
    throw new Error("Invalid cloud provider.");
  }
}

export function cloudProviderConnectionFingerprint(
  config: Pick<CloudProviderConfig, "providerId" | "protocol" | "vendor" | "baseUrl" | "secretName" | "trustRevision">,
  credentialMeta?: { present?: boolean; maskedPreview?: string | null },
): string {
  const effectiveVendor = config.vendor ?? (config.protocol === "openai_responses" ? "openai" : undefined);
  const endpoint = config.baseUrl ?? (config.vendor === "custom_relay" ? undefined : resolveOfficialBaseUrl(config.protocol, config.vendor));
  return createHash("sha256")
    .update(JSON.stringify([
      config.providerId,
      config.protocol,
      effectiveVendor ?? "",
      endpoint ?? "",
      config.secretName,
      config.trustRevision ?? 0,
      credentialMeta?.present === true,
      credentialMeta?.maskedPreview ?? "",
    ]))
    .digest("hex")
    .slice(0, 32);
}

export function buildCloudProvider(input: Partial<CloudProviderInput>, existing?: CloudProviderConfig) {
  checkFields(input, ["name", "protocol", "vendor", "baseUrl", "apiKey", "clearApiKey", "trustedForConversation"]);
  if (!Object.keys(input).length || (input.clearApiKey !== undefined && typeof input.clearApiKey !== "boolean")
    || (input.trustedForConversation !== undefined && typeof input.trustedForConversation !== "boolean")
    || (input.apiKey !== undefined && input.clearApiKey)) throw new Error("Invalid provider update.");
  const providerId = existing?.providerId ?? crypto.randomUUID();
  const protocol = input.protocol === undefined ? existing?.protocol : input.protocol;
  if (!protocol) throw new Error("Provider protocol required.");
  const nextVendor = input.vendor === undefined ? existing?.vendor : input.vendor ?? undefined;
  const nextBaseUrl = input.baseUrl === undefined ? existing?.baseUrl : normalizeOptionalCloudBaseUrl(input.baseUrl);
  const secretName = existing?.secretName ?? customSecretName(providerId);
  const key = input.apiKey === undefined ? undefined : cleanText(input.apiKey, 8192);
  if (key === "") throw new Error("Empty provider credential.");
  const value = input.clearApiKey ? null : key;
  const pending = value === undefined ? undefined : { name: secretName, value };

  const prevTrusted = existing?.trustedForConversation === true;
  const prevRevision = existing?.trustRevision ?? 0;
  const connectionChanged = existing !== undefined && (
    existing.protocol !== protocol
    || (existing.vendor ?? undefined) !== (nextVendor ?? undefined)
    || (existing.baseUrl ?? undefined) !== (nextBaseUrl ?? undefined)
  );
  const credentialChanged = pending !== undefined;

  if ((connectionChanged || credentialChanged) && input.trustedForConversation === true) {
    throw new Error("修改连接信息或更换密钥后，请先保存并验证，再重新确认可信授权。");
  }

  let trustedForConversation: boolean;
  let trustRevision = prevRevision;
  if (connectionChanged || credentialChanged) {
    trustedForConversation = false;
    trustRevision += 1;
  } else if (input.trustedForConversation !== undefined) {
    trustedForConversation = input.trustedForConversation;
    if (trustedForConversation !== prevTrusted) trustRevision += 1;
  } else {
    trustedForConversation = prevTrusted;
  }

  const config: CloudProviderConfig = {
    providerId, protocol,
    name: cleanText(input.name === undefined ? existing?.name ?? "" : input.name, 80),
    ...(existing?.builtIn ? { builtIn: true } : {}),
    vendor: nextVendor,
    baseUrl: nextBaseUrl,
    secretName,
    ...(trustedForConversation ? { trustedForConversation: true } : {}),
    ...(trustRevision > 0 ? { trustRevision } : {}),
  };
  validateConfig(config);
  if (config.vendor === "custom_relay" && !config.baseUrl) throw new Error("Base URL required for custom relay.");
  if (!config.baseUrl && config.protocol === "openai_responses" && config.vendor && config.vendor !== "openai") {
    throw new Error("Explicit Base URL required for non-OpenAI Responses providers.");
  }
  return { config, pending };
}

function decodePercentForSecretCheck(text: string): string | null {
  if (!/%[a-f0-9]{2}/i.test(text)) return null;
  try {
    return decodeURIComponent(text);
  } catch {
    // Decode printable ASCII percent escapes individually so malformed `%FF` neither crashes nor bypasses secret scanning.
    return text.replace(/%([2-7][a-f0-9])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

export function checkPublicFields(fields: (string | undefined)[], secrets: string[]) {
  for (const text of fields) {
    if (!text) continue;
    const decoded = decodePercentForSecretCheck(text);
    const variants = decoded && decoded !== text ? [text, decoded] : [text];
    if (variants.some(part => redactSecretString(part).replacedCount
      || secrets.some(secret => part.includes(secret)))) {
      throw new Error("Credential in public fields.");
    }
  }
}

function connectionKey({ protocol, vendor, baseUrl, secretName }: Connection): string {
  const effectiveVendor = vendor ?? (protocol === "openai_responses" ? "openai" : undefined);
  const endpoint = baseUrl ?? (vendor === "custom_relay" ? undefined : resolveOfficialBaseUrl(protocol, vendor));
  return JSON.stringify([protocol, effectiveVendor, endpoint, secretName]);
}

// A direct draft is not an authorization to send a stored credential to a new origin.
// Only synthesize providers for pre-library data. Later drafts may link to known connections.
export function readCloudProviders(raw: string | null, presets: (Connection & { providerId?: string })[]) {
  const providers = BUILT_INS.map(item => ({ ...item }));
  const stored: CloudProviderConfig[] = raw === null ? [] : JSON.parse(raw);
  if (!Array.isArray(stored)) throw new Error("Corrupt cloud providers.");
  const ids = new Set<string>();
  for (const item of stored) {
    checkFields(item, ["providerId", "name", "builtIn", "protocol", "vendor", "baseUrl", "secretName", "trustedForConversation", "trustRevision"]);
    checkPresetId(item.providerId);
    if (ids.has(item.providerId)) throw new Error("Duplicate provider ID.");
    ids.add(item.providerId);
    const config = { ...item, name: cleanText(item.name, 80), baseUrl: normalizeOptionalCloudBaseUrl(item.baseUrl) };
    validateConfig(config);
    const builtin = BUILT_INS.findIndex(p => p.providerId === item.providerId);
    if (builtin >= 0) {
      if (item.secretName !== BUILT_INS[builtin]!.secretName) throw new Error("Invalid official provider credential.");
      providers[builtin] = { ...config, builtIn: true };
    } else {
      const legacy = /^legacy-custom(?:-\d+)?$/.test(item.providerId);
      if (item.builtIn || (legacy ? CUSTOM_PROVIDER_SECRET_RE.test(item.secretName) : item.secretName !== customSecretName(item.providerId))) {
        throw new Error("Invalid custom provider credential.");
      }
      providers.push(config);
    }
  }

  const byConnection = new Map(providers.map(p => [connectionKey(p), p]));
  const byId = new Map(providers.map(p => [p.providerId, p]));
  for (const preset of presets) {
    const key = connectionKey(preset);
    let provider = byConnection.get(key);
    if (preset.providerId !== undefined) {
      provider = byId.get(preset.providerId);
      if (!provider || connectionKey(provider) !== key) throw new Error("Invalid cloud model provider binding.");
    }
    if (!provider && CUSTOM_PROVIDER_SECRET_RE.test(preset.secretName)) throw new Error("Invalid dedicated credential binding.");
    if (!provider && raw === null) {
      const n = providers.length - BUILT_INS.length + 1;
      const name = preset.vendor === "deepseek" ? "DeepSeek" : preset.vendor === "openrouter" ? "OpenRouter"
        : preset.baseUrl ? new URL(preset.baseUrl).host.slice(0, 80) : "自定义中转";
      provider = { providerId: n === 1 ? "legacy-custom" : "legacy-custom-" + n, name, ...providerConnection(preset) };
      providers.push(provider);
      byConnection.set(key, provider);
    }
    if (provider) preset.providerId = provider.providerId;
  }
  return providers;
}

export function linkDirectModel(preset: Connection & { providerId?: string }, providers: CloudProviderConfig[]) {
  const key = connectionKey(preset);
  const match = providers.find(p => connectionKey(p) === key);
  if (match) preset.providerId = match.providerId;
  else if (CUSTOM_PROVIDER_SECRET_RE.test(preset.secretName)) throw new Error("Dedicated credential requires its own provider.");
}
