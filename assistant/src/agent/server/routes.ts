import type { SessionRecord } from "../../types.ts";
import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import { newSpanId, newTraceId, runWithTraceContext } from "../observability/trace_context.ts";
import {
  extractClientRequestId, extractDeviceContext, hasV2, SIDE_CHAT_STATE_ROUTE,
  type RequestContext, type TracedRequest,
} from "./http/context.ts";
import type { ApiRouterDeps } from "./http/contracts.ts";
import { mapApiError } from "./http/errors.ts";
import { err } from "./http/response.ts";
import { createRouter, type SubRouter } from "./http/router.ts";
import { finalizeApiResponse } from "./http/tracing.ts";
import { approvalsRoutes } from "./routes/approvals.ts";
import { backupsRoutes } from "./routes/backups.ts";
import { cognitionRoutes } from "./routes/cognition.ts";
import { contextRoutes } from "./routes/context.ts";
import { conversationsRoutes, mainChatRoutes } from "./routes/conversations.ts";
import { devicesRoutes } from "./routes/devices.ts";
import { diagnosticsRoutes } from "./routes/diagnostics.ts";
import { evolutionRoutes } from "./routes/evolution.ts";
import { executorsRoutes } from "./routes/executors.ts";
import { identityRoutes } from "./routes/identity.ts";
import { lorebooksRoutes } from "./routes/lorebooks.ts";
import { modelsRoutes } from "./routes/models.ts";
import { handlePairing } from "./routes/pairing.ts";
import { personasRoutes } from "./routes/personas.ts";
import { sideChatsRoutes } from "./routes/side_chats.ts";
import { systemRoutes } from "./routes/system.ts";
import { vaultRoutes } from "./routes/vault.ts";
import { workRoutes } from "./routes/work.ts";
import { workspaceRoutes } from "./routes/workspace.ts";

export { extractDeviceContext };
export type { ApiRouterDeps, ConnectionSettingsSnapshot, ConnectionSettingsUpdate } from "./http/contracts.ts";

// Direct Muse callers have no outer session guard, trace, or error mapper.
const museTables: readonly SubRouter<ApiRouterDeps, RequestContext>[] = [
  identityRoutes,
  modelsRoutes,
  mainChatRoutes,
  lorebooksRoutes,
  personasRoutes,
  sideChatsRoutes,
  diagnosticsRoutes,
];

export const apiTables: readonly SubRouter<ApiRouterDeps, TracedRequest>[] = [
  systemRoutes,
  workspaceRoutes,
  conversationsRoutes,
  contextRoutes,
  backupsRoutes,
  approvalsRoutes,
  workRoutes,
  cognitionRoutes,
  vaultRoutes,
  executorsRoutes,
  evolutionRoutes,
  devicesRoutes,
  ...museTables,
];

const muse = createRouter(museTables);
const api = createRouter(apiTables);

export async function handleMuseRoutes(req: Request, url: URL, deps: ApiRouterDeps): Promise<Response | null> {
  return muse.dispatch({ req, url, method: req.method.toUpperCase() }, deps);
}

export async function handleApiRequest(req: Request, url: URL, deps: ApiRouterDeps, clientIp?: string): Promise<Response> {
  if (req.method === "POST" && url.pathname.startsWith("/api/pairing/mobile/")) {
    return handlePairing(req, url, { mobilePairing: deps.mobilePairing }, clientIp);
  }

  // Always generate server-side traceId; never trust client-supplied X-Trace-Id as primary key.
  const requestTraceId = newTraceId();
  const requestSpanId = newSpanId();
  const clientRequestId = extractClientRequestId(req);
  const method = req.method.toUpperCase();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  const resource = /^\/api\/(side-chats|sessions)\/([^/]+)(\/.*)?$/.exec(url.pathname);
  const isLorebookOrStagePath = /^\/api\/(?:lorebooks(?:\/[^/]+)?|personas\/[^/]+\/stage|side-chats\/[^/]+\/lorebook-preview)$/.test(url.pathname);
  let malformedSessionId = false;
  let boundSession: SessionRecord | null = null;
  if (resource) {
    try { boundSession = deps.db.getSession(decodeURIComponent(resource[2]!)); }
    catch (error) { if (!(error instanceof URIError)) throw error; malformedSessionId = true; }
  }
  const policy = resolveSideChatCapabilities(boundSession);
  const trace = {
    requestSpanId, startedAtMs, startedAt, boundSession, policy,
    isLorebookOrStagePath,
    isStatePath: SIDE_CHAT_STATE_ROUTE.test(url.pathname),
    isPrivatePersonaMemoryPath: /^\/api\/personas\/[^/]+\/memory(?:\/[^/]+)?$/.test(url.pathname)
      || url.pathname === "/api/side-chats/persona-recents"
      || /^\/api\/side-chats\/[^/]+\/pull-group$/.test(url.pathname),
  };
  const ctx: TracedRequest = { req, url, method, requestTraceId, clientRequestId };
  const finalizeResponse = (res: Response) => finalizeApiResponse(res, ctx, trace, deps);

  if (malformedSessionId) {
    const response = err("Malformed session id.");
    return isLorebookOrStagePath ? finalizeResponse(response) : response;
  }
  return runWithTraceContext({ traceId: requestTraceId, spanId: requestSpanId, rootKind: "http_request", clientRequestId }, async () => {
    try {
      // The upgrade response needs privacy headers. The two forbidden responses bypass finalization.
      if (boundSession?.channel === "web_sidechat") {
        if (policy.isLocalOnly && !hasV2(req)) return finalizeResponse(err("Upgrade required.", 426));
        const path = resource![3] ?? "";
        if (policy.corrupt && method !== "GET" && !(method === "DELETE" && resource?.[1] === "side-chats")) {
          const response = err("Invalid side chat configuration.", 403);
          return isLorebookOrStagePath ? finalizeResponse(response) : response;
        }
        if ((!policy.allowBringBack && /^\/(preview|bring-back|distill)$/.test(path))
          || (!policy.allowInlineCards && path.includes("/cards/"))
          || (!policy.allowCloudCompaction && ["/context/working-state", "/context/compress"].includes(path) && method !== "GET")) {
          return err("Operation disabled.", 403);
        }
      }
      ctx.requestDevice = extractDeviceContext(req, url);
      const res = (await api.dispatch(ctx, deps)) ?? err(`Unknown API route: ${req.method} ${url.pathname}`, 404);
      return finalizeResponse(res);
    } catch (error) {
      return finalizeResponse(mapApiError(error, trace));
    }
  });
}
