import net from "node:net";
import { isProviderSecretName, type ProviderSecretName } from "../../kernel/cred_broker.ts";
import type { ModelRoleSlot, ReasoningCapability } from "../../types.ts";
import { redactSecretString } from "../observability/redaction.ts";
import { inferReasoningCapability } from "./reasoning_capability.ts";

export type DiscoverModelsProtocol = "openai_responses" | "chat_completions" | "anthropic";
export type DiscoverModelsVendor = "openai" | "gemini" | "deepseek" | "openrouter" | "custom_relay" | "anthropic";

export interface DiscoverModelsInput {
  providerId?: string;
  protocol?: string;
  vendor?: string;
  baseUrl?: string;
  secretName?: ProviderSecretName;
  apiKey?: string;
  slot?: ModelRoleSlot;
}

export interface DiscoveredModel {
  id: string;
  displayName?: string;
  ownedBy?: string;
  createdAt?: number;
  reasoningCapability?: ReasoningCapability;
}

export interface DiscoverModelsResult {
  endpoint: string;
  protocol: DiscoverModelsProtocol;
  models: DiscoveredModel[];
}

export interface DiscoverModelsRuntimeContext {
  resolveSavedSecret: (name: ProviderSecretName) => string | null;
  isOriginTrustedForSecret: (secretName: ProviderSecretName, origin: string) => boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class ModelDiscoveryError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "ModelDiscoveryError";
  }
}

const VALID_PROTOCOLS = new Set<DiscoverModelsProtocol>(["openai_responses", "chat_completions", "anthropic"]);
const VALID_VENDORS = new Set<DiscoverModelsVendor>(["openai", "gemini", "deepseek", "openrouter", "custom_relay", "anthropic"]);
const BLOCKED_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata"]);

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MB (covers large catalogs like OpenRouter)
const MAX_DISCOVERED_MODELS = 1_000;
const MAX_REDIRECT_HOPS = 2;

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function isLinkLocalOrMetadataHost(host: string): boolean {
  if (!host || BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (host === "0.0.0.0" || host === "::") return true;
  if (net.isIP(host) === 4 && host.startsWith("169.254.")) return true;
  if (net.isIP(host) === 6) {
    if (host.startsWith("fe80:")) return true;
    const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (v4 && (v4[1]!.startsWith("169.254.") || v4[1] === "0.0.0.0")) return true;
    const v4Hex = /^(?:::|0:0:0:0:0:)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (v4Hex) {
      const hi = parseInt(v4Hex[1]!, 16);
      const a = (hi >> 8) & 255;
      const b = hi & 255;
      if ((a === 169 && b === 254) || (a === 0 && b === 0)) return true;
    }
  }
  return false;
}

export function validateDiscoveryBaseUrl(raw: string): { normalizedBase: string; parsed: URL; isLoopback: boolean } {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ModelDiscoveryError("Invalid Base URL.", 400);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ModelDiscoveryError("Base URL must not include credentials, query parameters, or fragments.", 400);
  }
  const host = normalizeHost(parsed.hostname);
  const loopback = isLoopbackHost(host);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new ModelDiscoveryError("Base URL must use https:// (or http:// on localhost / 127.0.0.1).", 400);
  }
  if (isLinkLocalOrMetadataHost(host)) {
    throw new ModelDiscoveryError("Blocked unsafe metadata or link-local model base URL.", 400);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return {
    normalizedBase: `${parsed.origin}${cleanPath}`,
    parsed,
    isLoopback: loopback,
  };
}

export function resolveOfficialBaseUrl(protocol: DiscoverModelsProtocol, vendor: DiscoverModelsVendor | undefined): string {
  if (protocol === "anthropic") return "https://api.anthropic.com";
  if (vendor === "gemini") return "https://generativelanguage.googleapis.com/v1beta/openai";
  if (vendor === "deepseek") return "https://api.deepseek.com";
  if (vendor === "openrouter") return "https://openrouter.ai/api/v1";
  if (vendor === "custom_relay") {
    throw new ModelDiscoveryError("Base URL is required for custom relay endpoints.", 400);
  }
  return "https://api.openai.com/v1";
}

function resolveDefaultSecretName(
  protocol: DiscoverModelsProtocol,
  vendor: DiscoverModelsVendor | undefined,
  hasCustomBaseUrl: boolean,
): ProviderSecretName {
  if (hasCustomBaseUrl) return "CUSTOM_RELAY_API_KEY";
  if (protocol === "anthropic") return "ANTHROPIC_API_KEY";
  if (vendor === "gemini") return "GEMINI_API_KEY";
  if (vendor === "deepseek" || vendor === "openrouter" || vendor === "custom_relay") return "CUSTOM_RELAY_API_KEY";
  return "OPENAI_API_KEY";
}

export function buildCandidateModelUrls(
  normalizedBase: string,
  parsed: URL,
  protocol: DiscoverModelsProtocol,
): string[] {
  let base = normalizedBase.replace(/\/+$/, "");
  let pathname = parsed.pathname.replace(/\/+$/, "");

  // If the user pasted a full completion endpoint path, strip the leaf action to find the sibling /models route.
  for (const leaf of ["/chat/completions", "/responses", "/messages"]) {
    if (pathname.toLowerCase().endsWith(leaf)) {
      base = base.slice(0, base.length - leaf.length);
      pathname = pathname.slice(0, pathname.length - leaf.length);
      break;
    }
  }

  if (/\/models$/i.test(pathname)) {
    return [base];
  }

  if (protocol === "anthropic") {
    if (parsed.origin === "https://api.anthropic.com" && !pathname) {
      return ["https://api.anthropic.com/v1/models?limit=100", "https://api.anthropic.com/v1/models"];
    }
    if (/\/v\d+(?:beta|alpha)?$/i.test(pathname)) {
      return [`${base}/models`];
    }
    return [`${base}/v1/models`, `${base}/models`];
  }

  if (/\/v\d+(?:beta|alpha)?(?:\/openai)?$/i.test(pathname) || /\/openai$/i.test(pathname)) {
    return [`${base}/models`];
  }
  return [`${base}/models`, `${base}/v1/models`];
}

function parseTimestampSeconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value.trim());
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return undefined;
}

function cleanOptionalText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

export function parseDiscoveredModelsPayload(
  payload: unknown,
  context: { protocol: DiscoverModelsProtocol; vendor?: DiscoverModelsVendor },
): DiscoveredModel[] | null {
  let rawItems: unknown[] | null = null;
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) rawItems = obj.data;
    else if (Array.isArray(obj.models)) rawItems = obj.models;
    else if (obj.data && typeof obj.data === "object" && Array.isArray((obj.data as Record<string, unknown>).models)) {
      rawItems = (obj.data as Record<string, unknown>).models as unknown[];
    }
  }
  if (!rawItems) return null;

  const byId = new Map<string, DiscoveredModel>();
  for (const item of rawItems) {
    let rawId = "";
    let displayName: string | undefined;
    let ownedBy: string | undefined;
    let createdAt: number | undefined;

    if (typeof item === "string") {
      rawId = item.trim();
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const idCand = typeof rec.id === "string" ? rec.id.trim()
        : typeof rec.name === "string" ? rec.name.trim()
        : typeof rec.model === "string" ? rec.model.trim()
        : "";
      rawId = idCand.startsWith("models/") ? idCand.slice("models/".length).trim() : idCand;
      const dn = cleanOptionalText(rec.display_name ?? rec.displayName, 120);
      if (dn && dn !== rawId) displayName = dn;
      ownedBy = cleanOptionalText(rec.owned_by ?? rec.ownedBy ?? rec.provider, 80);
      createdAt = parseTimestampSeconds(rec.created ?? rec.created_at ?? rec.createdAt);
    }

    if (!rawId || rawId.length > 120 || /[\x00-\x1f\x7f]/.test(rawId)) continue;
    const existing = byId.get(rawId);
    if (existing) {
      if (!existing.displayName && displayName) existing.displayName = displayName;
      if (!existing.ownedBy && ownedBy) existing.ownedBy = ownedBy;
      if (!existing.createdAt && createdAt) existing.createdAt = createdAt;
      continue;
    }

    const capability = inferReasoningCapability({
      protocol: context.protocol,
      vendor: context.vendor === "anthropic" ? undefined : context.vendor,
      model: rawId,
    });

    byId.set(rawId, {
      id: rawId,
      ...(displayName ? { displayName } : {}),
      ...(ownedBy ? { ownedBy } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      reasoningCapability: capability,
    });
  }

  return Array.from(byId.values())
    .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true, sensitivity: "base" }))
    .slice(0, MAX_DISCOVERED_MODELS);
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new ModelDiscoveryError("Model list response exceeded size limit.", 502);
    }
    return new TextDecoder().decode(buf);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ModelDiscoveryError("Model list response exceeded size limit.", 502);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function buildAuthHeaders(mode: "bearer" | "anthropic", apiKey: string | null): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (mode === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function extractUpstreamErrorSummary(body: string, extraSecrets: readonly string[]): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  let snippet = "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const errObj = parsed?.error && typeof parsed.error === "object" ? (parsed.error as Record<string, unknown>) : null;
    const msg = typeof errObj?.message === "string" ? errObj.message
      : typeof parsed?.message === "string" ? parsed.message
      : typeof parsed?.error === "string" ? parsed.error
      : "";
    snippet = msg.trim();
  } catch {
    if (!trimmed.startsWith("<")) snippet = trimmed;
  }
  for (const secret of extraSecrets) snippet = snippet.replaceAll(secret, "[REDACTED:LIVE_SECRET]");
  return redactSecretString(snippet.replace(/\s+/g, " ")).value.slice(0, 180);
}

function sanitizeDisplayEndpoint(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl;
  }
}

async function fetchModelsOnce(
  targetUrl: string,
  authMode: "bearer" | "anthropic",
  apiKey: string | null,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ status: number; bodyText: string; finalUrl: string }> {
  let currentUrl = targetUrl;
  const origin = new URL(targetUrl).origin;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    let res: Response;
    try {
      res = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: buildAuthHeaders(authMode, apiKey),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new ModelDiscoveryError("Request to model endpoint timed out.", 504);
      }
      throw new ModelDiscoveryError("Failed to reach model endpoint.", 502);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location")?.trim();
      if (!location) {
        throw new ModelDiscoveryError(`Endpoint returned HTTP ${res.status} without a redirect target.`, 502);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new ModelDiscoveryError("Endpoint returned an invalid redirect URL.", 502);
      }
      if (nextUrl.origin !== origin) {
        throw new ModelDiscoveryError(
          "Endpoint redirected to another host. Please enter the final Base URL directly.",
          502,
        );
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    try {
      const bodyText = await readBoundedText(res, MAX_RESPONSE_BYTES);
      return { status: res.status, bodyText, finalUrl: currentUrl };
    } catch (error) {
      if (error instanceof ModelDiscoveryError) throw error;
      throw new ModelDiscoveryError("Failed to read model endpoint response.", 502);
    }
  }

  throw new ModelDiscoveryError("Too many redirects from model endpoint.", 502);
}

export async function discoverModelsFromEndpoint(
  input: DiscoverModelsInput,
  ctx: DiscoverModelsRuntimeContext,
): Promise<DiscoverModelsResult> {
  const rawVendor = input.vendor?.trim();
  const vendor = rawVendor ? (rawVendor as DiscoverModelsVendor) : undefined;
  if (vendor !== undefined && !VALID_VENDORS.has(vendor)) {
    throw new ModelDiscoveryError("Unknown model vendor.", 400);
  }

  const rawProtocol = input.protocol?.trim() || (vendor === "anthropic" ? "anthropic" : "chat_completions");
  if (!VALID_PROTOCOLS.has(rawProtocol as DiscoverModelsProtocol)) {
    throw new ModelDiscoveryError("Unsupported model protocol for discovery.", 400);
  }
  const protocol = rawProtocol as DiscoverModelsProtocol;

  if (input.secretName !== undefined && !isProviderSecretName(input.secretName)) {
    throw new ModelDiscoveryError("Unknown secret name.", 400);
  }

  const rawBaseUrl = input.baseUrl?.trim() ?? "";
  const hasCustomBaseUrl = rawBaseUrl.length > 0;
  const resolvedRawBase = hasCustomBaseUrl ? rawBaseUrl : resolveOfficialBaseUrl(protocol, vendor);
  const { normalizedBase, parsed, isLoopback } = validateDiscoveryBaseUrl(resolvedRawBase);

  const secretName = input.secretName ?? resolveDefaultSecretName(protocol, vendor, hasCustomBaseUrl);
  const inlineApiKey = input.apiKey?.trim() || null;

  let resolvedApiKey: string | null = inlineApiKey;
  if (!resolvedApiKey) {
    // Explicit secret overrides must match the destination even when the URL was inferred.
    resolvedApiKey = ctx.resolveSavedSecret(secretName)?.trim() || null;
    const defaultPair = !hasCustomBaseUrl && secretName === resolveDefaultSecretName(protocol, vendor, false);
    if (resolvedApiKey && !defaultPair && !ctx.isOriginTrustedForSecret(secretName, parsed.origin)) {
      throw new ModelDiscoveryError(
        `Cannot send saved ${secretName} to an unconfigured custom Base URL. Enter an API key directly or configure the endpoint first.`,
        400,
      );
    }
  }

  if (!resolvedApiKey && !isLoopback) {
    throw new ModelDiscoveryError(
      `Missing API key (${secretName}). Enter an API key or save it first before fetching models.`,
      400,
    );
  }

  const extraSecrets = resolvedApiKey ? [resolvedApiKey] : [];
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const candidates = buildCandidateModelUrls(normalizedBase, parsed, protocol);
  const primaryAuth: "bearer" | "anthropic" = protocol === "anthropic" ? "anthropic" : "bearer";

  let lastFailure: ModelDiscoveryError | null = null;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidateUrl = candidates[i]!;
    if (new URL(candidateUrl).origin !== parsed.origin) throw new ModelDiscoveryError("Invalid model endpoint origin.");
    const hasMoreCandidates = i < candidates.length - 1;
    const authAttempts: Array<"bearer" | "anthropic"> =
      protocol === "anthropic" && hasCustomBaseUrl && resolvedApiKey
        ? ["anthropic", "bearer"]
        : [primaryAuth];

    for (let a = 0; a < authAttempts.length; a += 1) {
      const authMode = authAttempts[a]!;
      const res = await fetchModelsOnce(candidateUrl, authMode, resolvedApiKey, fetchImpl, timeoutMs);

      if (res.status >= 200 && res.status < 300) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(res.bodyText);
        } catch {
          lastFailure = new ModelDiscoveryError("Model endpoint did not return valid JSON.", 502);
          break;
        }
        const models = parseDiscoveredModelsPayload(parsedJson, { protocol, vendor });
        if (models === null) {
          lastFailure = new ModelDiscoveryError("Model endpoint returned an unrecognized JSON format.", 502);
          break;
        }
        const endpoint = sanitizeDisplayEndpoint(res.finalUrl);
        if (resolvedApiKey && (endpoint.includes(resolvedApiKey) || models.some((m) =>
          [m.id, m.displayName, m.ownedBy].some((text) => text?.includes(resolvedApiKey))))) {
          throw new ModelDiscoveryError("Model endpoint returned credential material.", 502);
        }
        return { endpoint, protocol, models };
      }

      const detail = extractUpstreamErrorSummary(res.bodyText, extraSecrets);
      if (res.status === 401 || res.status === 403) {
        lastFailure = new ModelDiscoveryError(
          `Upstream authentication failed (HTTP ${res.status})${detail ? `: ${detail}` : ". Please check your API key."}`,
          502,
        );
        if (a < authAttempts.length - 1) continue; // Try Bearer fallback for custom Anthropic relays.
        throw lastFailure;
      }

      if ((res.status === 404 || res.status === 405) && hasMoreCandidates) {
        lastFailure = new ModelDiscoveryError(
          `Upstream endpoint returned HTTP ${res.status}${detail ? `: ${detail}` : " (model listing may not be supported at this URL)."}`,
          502,
        );
        break; // Move on to fallback candidate (e.g. /v1/models).
      }

      lastFailure = new ModelDiscoveryError(
        `Upstream endpoint returned HTTP ${res.status}${detail ? `: ${detail}` : "."}`,
        502,
      );
      if (!hasMoreCandidates) throw lastFailure;
      break;
    }
  }

  throw lastFailure ?? new ModelDiscoveryError("Unable to discover models from the specified URL.", 502);
}
