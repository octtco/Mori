import type { SessionRecord } from "../../../types.ts";
import type { ApiRouterDeps } from "./contracts.ts";
import { type TracedRequest, type PrivacyContext, CLOUD_MODEL_BATCH_PATH } from "./context.ts";
import { readTraceId, withTraceHeaders, CAPABILITY_HEADERS } from "./response.ts";
import type { SideChatCapabilities } from "../../cognition/side_chat_policy.ts";

const HTTP_SLOW_TRACE_THRESHOLD_MS = 500;

interface TraceContext extends PrivacyContext {
  requestSpanId: string;
  startedAtMs: number;
  startedAt: string;
  boundSession: SessionRecord | null;
  policy: SideChatCapabilities;
}

export function finalizeApiResponse(
  res: Response,
  { method, url, requestTraceId, clientRequestId }: TracedRequest,
  { requestSpanId, startedAtMs, startedAt, boundSession, policy, isStatePath, isLorebookOrStagePath, isPrivatePersonaMemoryPath }: TraceContext,
  deps: Pick<ApiRouterDeps, "traceStore">,
): Response {
  if (isStatePath || isLorebookOrStagePath || isPrivatePersonaMemoryPath) {
    res.headers.set("Cache-Control", "no-store");
    if (isStatePath || isLorebookOrStagePath) res.headers.set("Vary", CAPABILITY_HEADERS.Vary);
    return res;
  }
  if (url.pathname === "/api/side-chats" || (boundSession && policy.isLocalOnly)) return res;
  // Polling remains read-only even when a cold Keychain lookup crosses the slow trace threshold.
  if (method === "GET" && /^\/api\/settings\/(?:models|cloud-(?:models|providers))(?:\/|$)/.test(url.pathname)) return res;
  // A fully deduplicated batch is read-only, including the trace database.
  if (method === "POST" && url.pathname === CLOUD_MODEL_BATCH_PATH && res.status === 200) return res;
  if (url.pathname === "/api/settings/local-models/discover" || /^\/api\/local-models\/[^/]+\/(?:smoke-test|dependents|rebind)$/.test(url.pathname)) {
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  if (policy.isLocalOnly && /^\/api\/side-chats\/[^/]+\/(?:images\/[^/]+|messages\/[^/]+\/illustrate)$/.test(url.pathname)) return res;
  const existingTraceId = readTraceId(res.headers);
  if (existingTraceId) {
    return withTraceHeaders(res, existingTraceId);
  }
  const durationMs = Math.max(0, Date.now() - startedAtMs);
  const isMutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  const isError = res.status >= 400;
  const isSlow = durationMs >= HTTP_SLOW_TRACE_THRESHOLD_MS;
  // Gate http_request traces to mutating routes, errors (>=400), or slow requests (>=500ms).
  // Fast healthy reads emit 0 SQLite writes and never advertise phantom trace IDs missing from trace_runs.
  if (deps.traceStore && (isMutating || isError || isSlow)) {
    const endedAt = new Date().toISOString();
    const status = isError ? "error" : "ok";
    deps.traceStore.startRun({
      traceId: requestTraceId,
      rootKind: "http_request",
      sessionId: boundSession?.id,
      clientRequestId: policy.allowGlobalDiagnostics ? clientRequestId ?? null : null,
      startedAt,
    });
    deps.traceStore.startSpan({
      spanId: requestSpanId,
      traceId: requestTraceId,
      kind: "http_request",
      sessionId: boundSession?.id,
      name: policy.isIsolated && boundSession ? "http.side_chat" : `${method} ${url.pathname}`,
      status,
      startedAt,
      endedAt,
      errorCode: isError ? `http_${res.status}` : null,
      summary: {
        method,
        path: policy.isIsolated && boundSession ? undefined : url.pathname,
        status: res.status,
        durationMs,
        ...(isSlow ? { slow: true } : {}),
      },
      priority: isError ? "critical" : "low",
    });
    deps.traceStore.finishRun(requestTraceId, status);
    return withTraceHeaders(res, requestTraceId);
  }
  return res;
}
