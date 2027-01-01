import type { ModelProviderRequest, ModelStreamChunk, ProviderRetryDetail } from "../../types.ts";

export interface ProviderRetryOptions { maxRetries?: number; retryBaseDelayMs?: number; streamIdleTimeoutMs?: number; }

const SAFE_DIAGNOSTIC_HEADERS = [
  "x-request-id",
  "request-id",
  "anthropic-request-id",
  "retry-after",
  "openai-processing-ms",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
] as const;

export function extractProviderDiagnosticHeaders(headers: Headers): { providerRequestId: string | null; responseHeaders: Record<string, string> } {
  const responseHeaders: Record<string, string> = {};
  for (const name of SAFE_DIAGNOSTIC_HEADERS) {
    const val = headers.get(name)?.trim();
    if (val) responseHeaders[name] = val.slice(0, 200);
  }
  const providerRequestId = responseHeaders["x-request-id"] ?? responseHeaders["request-id"] ?? responseHeaders["anthropic-request-id"] ?? null;
  return { providerRequestId, responseHeaders };
}

export class ProviderHttpError extends Error {
  constructor(
    public readonly provider: string, public readonly status: number, public readonly code: string | null,
    public readonly body: string, public readonly retryAfterMs: number | null = null,
    public readonly providerRequestId: string | null = null,
    public readonly responseHeaders: Record<string, string> = {},
  ) {
    super(`${provider} HTTP ${status}${code && /^[a-z0-9_]{1,80}$/i.test(code) ? ` (${code})` : ""}`);
    this.name = "ProviderHttpError";
  }
}

export class StreamInterruptedError extends Error {
  constructor(message = "Provider stream ended prematurely before completion.", options?: ErrorOptions) {
    super(message, options); this.name = "StreamInterruptedError";
  }
}

export class StreamIdleTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`Provider stream idle timeout after ${timeoutMs}ms.`); this.name = "StreamIdleTimeoutError";
  }
}

export const NON_RETRYABLE_CODES = new Set([
  "invalid_api_key", "authentication_error", "permission_error", "permission_denied", "insufficient_quota",
  "quota_exceeded", "usage_limit_reached", "billing_hard_limit_reached", "invalid_request_error",
  "context_length_exceeded", "model_not_found", "content_policy_violation",
  "subscription_sharing_usage_limit_exceeded", "billing_not_active", "invalid_prompt",
]);

export function parseProviderErrorCode(body: string): string | null {
  try {
    const p = JSON.parse(body);
    const code = [p?.error?.code, p?.code, p?.error?.type, p?.type].find((v) => typeof v === "string" && v && v !== "error");
    return typeof code === "string" ? code : null;
  } catch { return null; }
}

export function parseRetryAfterMs(headers: Headers): number | null {
  const value = headers.get("Retry-After")?.trim();
  if (!value) return null;
  const ms = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(60_000, Math.max(0, ms)) : null;
}

export async function readProviderHttpError(provider: string, response: Response): Promise<ProviderHttpError> {
  const body = await response.text().catch(() => "");
  const { providerRequestId, responseHeaders } = extractProviderDiagnosticHeaders(response.headers);
  return new ProviderHttpError(
    provider, response.status, parseProviderErrorCode(body), body.slice(0, 4096),
    parseRetryAfterMs(response.headers), providerRequestId, responseHeaders,
  );
}

export function providerStreamError(
  provider: string,
  error: unknown,
  meta?: { providerRequestId?: string | null; responseHeaders?: Record<string, string>; retryAfterMs?: number | null },
): Error {
  const body = JSON.stringify({ error }), code = parseProviderErrorCode(body);
  const status = code === "overloaded_error" || code === "server_error" || code === "api_error" ? 503
    : code === "rate_limit_error" || code === "rate_limit_exceeded" ? 429 : 400;
  return new ProviderHttpError(
    provider,
    status,
    code,
    body.slice(0, 4096),
    meta?.retryAfterMs ?? null,
    meta?.providerRequestId ?? null,
    meta?.responseHeaders ?? {},
  );
}

export function isContextOverflowError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { status, code, body, message } = err as { status?: number; code?: string; body?: string; message?: string };
  const detail = [body, message].filter((v) => typeof v === "string").join("\n");
  if (status === 429 || /rate[_ -]?limit|too many requests|\b(?:HTTP|status)\s*[:=]?\s*429\b|^429\b/i.test(detail)) return false;
  return status === 413 || code === "context_length_exceeded"
    || /context[_ -]length[_ -]exceeded|maximum context length|context window.{0,40}(?:exceed|limit|too (?:long|large))|(?:input|prompt|request(?: entity)?|context).{0,35}too (?:long|large)|too many (?:input )?tokens|(?:exceed(?:ed|s)?|over).{0,45}(?:context (?:limit|window)|token limit)/i.test(detail);
}

export function isRetryableProviderError(err: unknown): boolean {
  if (!err || typeof err !== "object" || isContextOverflowError(err)) return false;
  const { name, code, status, message, cause } = err as { name?: string; code?: string; status?: number; message?: string; cause?: { code?: string } };
  if (name === "AbortError" || (code && NON_RETRYABLE_CODES.has(code.toLowerCase()))) return false;
  if (err instanceof StreamInterruptedError || err instanceof StreamIdleTimeoutError) return true;
  if (typeof status === "number") return [408, 409, 429].includes(status) || (status >= 500 && status <= 599);
  return err instanceof TypeError || /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|socket (?:was )?closed/i.test([code, cause?.code, message].join(" "));
}

export function computeRetryDelayMs(attempt: number, retryAfterMs: number | null | undefined, baseDelayMs = 300, maxDelayMs = 15_000): number {
  if (retryAfterMs != null) return Math.min(60_000, Math.max(0, retryAfterMs));
  return Math.min(maxDelayMs, Math.max(0, baseDelayMs * 2 ** Math.max(0, attempt)));
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function* streamWithRetry<T>(
  runAttempt: (attempt: number) => AsyncIterable<T>,
  options: { maxRetries?: number; baseDelayMs?: number; signal?: AbortSignal; isOutputChunk?: (chunk: T) => boolean; onRetry?: (detail?: ProviderRetryDetail) => void } = {},
): AsyncGenerator<T, void, unknown> {
  const { maxRetries = 3, baseDelayMs = 300, signal, isOutputChunk = () => true, onRetry } = options;
  const retryLimit = Number.isFinite(maxRetries) ? Math.max(0, Math.floor(maxRetries)) : 3;
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    let emitted = false;
    try {
      for await (const chunk of runAttempt(attempt)) {
        signal?.throwIfAborted();
        emitted ||= isOutputChunk(chunk);
        yield chunk;
      }
      return;
    } catch (error) {
      signal?.throwIfAborted();
      if (emitted || attempt >= retryLimit || !isRetryableProviderError(error)) throw error;
      const delayMs = computeRetryDelayMs(attempt, error instanceof ProviderHttpError ? error.retryAfterMs : null, baseDelayMs);
      await waitForRetry(delayMs, signal);
      signal?.throwIfAborted();
      onRetry?.({
        attempt: attempt + 1,
        delayMs,
        status: error instanceof ProviderHttpError ? error.status : undefined,
        code: error instanceof ProviderHttpError ? error.code : null,
        errorName: error instanceof Error ? error.name : "UnknownError",
        providerRequestId: error instanceof ProviderHttpError ? error.providerRequestId : null,
        retryAfterMs: error instanceof ProviderHttpError ? error.retryAfterMs : null,
      });
    }
  }
}

export function isDirector(request: ModelProviderRequest): boolean {
  return request.promptCacheKey?.endsWith(":group:director") === true;
}

export function isPersonaMemoryDistill(request: ModelProviderRequest): boolean {
  return request.promptCacheKey?.endsWith(":persona_memory") === true;
}

export function retryOptions(options: ProviderRetryOptions, request: ModelProviderRequest) {
  const extraction = request.promptCacheKey?.endsWith(":side_chat_state") || request.promptCacheKey?.endsWith(":persona_stage");
  return {
    maxRetries: isDirector(request) || isPersonaMemoryDistill(request) || extraction ? 0 : options.maxRetries,
    baseDelayMs: options.retryBaseDelayMs, signal: request.signal, onRetry: request.onRetry,
    isOutputChunk: (c: ModelStreamChunk) => c.type === "tool_call" || c.type === "completed" || c.text.length > 0,
  };
}
