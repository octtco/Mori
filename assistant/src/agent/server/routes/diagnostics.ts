import { resolveSideChatCapabilities } from "../../cognition/side_chat_policy.ts";
import { isValidTraceId } from "../../observability/trace_context.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { extractDeviceContext, extractClientRequestId, hasV2 } from "../http/context.ts";
import { readJson } from "../http/body.ts";
import { json, err, readTraceId } from "../http/response.ts";

const keys = ["db", "gateway", "traceQueries", "traceStore"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

export const diagnosticsRoutes = [
  route("GET", "/api/traces", ({ url }, deps) => {
    const turnTraces = deps.db.listTurnTraces(Number(url.searchParams.get("limit") ?? "50"))
      .filter(t => !t.sessionId || resolveSideChatCapabilities(deps.db.getSession(t.sessionId)).allowGlobalDiagnostics);
    return json({ turnTraces, budget: deps.gateway.getBudgetSummary() });
  }),

  route("GET", "/api/traces/settings", (_ctx, deps) => {
    if (!deps.traceStore) return null;
    return json({
      debugWireCapture: deps.traceStore.getDebugWireCaptureMode(),
      debugWireCaptureExpiresAt: deps.traceStore.getDebugWireCaptureExpiresAt(),
      health: deps.traceStore.getHealth(),
    });
  }),

  route("PUT", "/api/traces/settings", async ({ req }, deps) => {
    if (!deps.traceStore) return null;
    const b = await readJson<{ debugWireCapture?: unknown }>(req);
    if (b?.debugWireCapture !== "off" && b?.debugWireCapture !== "errors_only" && b?.debugWireCapture !== "24h") {
      return err("`debugWireCapture` must be 'off' | 'errors_only' | '24h'.");
    }
    deps.traceStore.setDebugWireCaptureMode(b.debugWireCapture);
    return json({
      debugWireCapture: deps.traceStore.getDebugWireCaptureMode(),
      debugWireCaptureExpiresAt: deps.traceStore.getDebugWireCaptureExpiresAt(),
      health: deps.traceStore.getHealth(),
    });
  }),

  route("POST", "/api/traces/gc", async ({ req }, deps) => {
    if (!deps.traceStore) return null;
    const b = req.headers.get("content-length") === "0"
      ? {}
      : await readJson<{ dryRun?: boolean; traceRetentionDays?: number }>(req).catch(() => ({} as { dryRun?: boolean; traceRetentionDays?: number }));
    const report = deps.traceStore.runGc({
      dryRun: b?.dryRun === true,
      traceRetentionDays: typeof b?.traceRetentionDays === "number" ? b.traceRetentionDays : undefined,
    });
    return json({ report });
  }),

  route("GET", "/api/traces/errors", ({ url }, deps) => {
    if (!deps.traceQueries) return null;
    return json({
      errors: deps.traceQueries.listRecentErrors({
        code: url.searchParams.get("code") ?? undefined,
        since: url.searchParams.get("since") ?? undefined,
        limit: Number(url.searchParams.get("limit") ?? "30"),
      }),
    });
  }),

  route("GET", "/api/traces/fingerprints", ({ url }, deps) => {
    if (!deps.traceQueries) return null;
    return json({ fingerprints: deps.traceQueries.listFingerprints(Number(url.searchParams.get("limit") ?? "20")) });
  }),

  route("GET", "/api/traces/compare", ({ url }, deps) => {
    if (!deps.traceQueries) return null;
    const from = url.searchParams.get("from")?.trim() ?? "";
    const to = url.searchParams.get("to")?.trim() ?? "";
    if (!from || !to) return err("`from` and `to` fingerprint selectors are required.");
    const report = deps.traceQueries.compareFingerprints(from, to);
    return report ? json({ report }) : err("One or both fingerprints were not found.", 404);
  }),

  route("GET", "/api/traces/by-message/:id", ({ url }, deps, params) => {
    if (!deps.traceQueries) return null;
    const messageId = decodeURIComponent(params.id);
    return json({ messageId, traces: deps.traceQueries.findTraces({ messageId, limit: Number(url.searchParams.get("limit") ?? "20") }) });
  }),

  route("GET", "/api/traces/by-task/:id", ({ url }, deps, params) => {
    if (!deps.traceQueries) return null;
    const taskId = decodeURIComponent(params.id);
    return json({ taskId, traces: deps.traceQueries.findTraces({ taskId, limit: Number(url.searchParams.get("limit") ?? "20") }) });
  }),

  route("GET", "/api/traces/by-approval/:id", ({ url }, deps, params) => {
    if (!deps.traceQueries) return null;
    const approvalId = decodeURIComponent(params.id);
    return json({ approvalId, traces: deps.traceQueries.findTraces({ approvalId, limit: Number(url.searchParams.get("limit") ?? "20") }) });
  }),

  route("GET", "/api/traces/:id/timeline", ({ req, url }, deps, params) => {
    if (!deps.traceQueries) return null;
    const traceId = decodeURIComponent(params.id);
    const summary = deps.traceQueries.getTimeline(traceId, { depth: 0, maxSpans: 1 });
    if (summary?.run.sessionId) {
      const policy = resolveSideChatCapabilities(deps.db.getSession(summary.run.sessionId));
      if (policy.isLocalOnly && !hasV2(req)) return err("Upgrade required.", 426);
      if (!policy.allowGlobalDiagnostics && url.searchParams.get("includePayloads") === "true") return err("Private trace payloads unavailable.", 403);
    }
    const result = deps.traceQueries.getTimeline(traceId, {
      depth: Number(url.searchParams.get("depth") ?? "1"),
      maxSpans: Number(url.searchParams.get("maxSpans") ?? "200"),
      includePayloads: url.searchParams.get("includePayloads") === "true",
    });
    return result ? json(result) : err("Trace not found.", 404);
  }),

  route("POST", "/api/client-diagnostics", async ({ req, url }, deps) => {
    if (!deps.traceStore) return err("Trace store unavailable.", 503);
    const b = await readJson<{
      clientRequestId?: unknown; traceId?: unknown; clientVersion?: unknown;
      errorKind?: unknown; websocketState?: unknown; networkState?: unknown; decodeTarget?: unknown; summary?: unknown;
    }>(req);
    if (!b || typeof b.errorKind !== "string" || typeof b.summary !== "string") {
      return err("`errorKind` and `summary` strings are required.");
    }
    const device = extractDeviceContext(req, url);
    const recorded = deps.traceStore.recordClientDiagnostic({
      clientRequestId: typeof b.clientRequestId === "string" ? b.clientRequestId : extractClientRequestId(req) ?? null,
      traceId: isValidTraceId(b.traceId) ? b.traceId : readTraceId(req.headers),
      device,
      clientVersion: typeof b.clientVersion === "string" ? b.clientVersion : device?.clientVersion ?? null,
      errorKind: b.errorKind,
      websocketState: typeof b.websocketState === "string" ? b.websocketState : null,
      networkState: typeof b.networkState === "string" ? b.networkState : null,
      decodeTarget: typeof b.decodeTarget === "string" ? b.decodeTarget : null,
      summary: b.summary,
    });
    if (!recorded.ok) return err(recorded.error, recorded.status);
    return json({ ok: true, traceId: recorded.traceId }, 202, { "X-Trace-Id": recorded.traceId });
  }),
];
