import { randomUUID } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import type { ConnectedDeviceSnapshot, DeviceContext } from "../../types.ts";
import { newSpanId, newTraceId } from "../observability/trace_context.ts";
import type { DeviceNodeConnectionAuth } from "../orchestration/device_node_hub.ts";
import { type ApiRouterDeps, extractDeviceContext, handleApiRequest } from "./routes.ts";

export interface AssistantServerOptions { host: string; port: number; deps: ApiRouterDeps; apiToken?: string; }

export interface WsUiClientData {
  kind: "client";
  sideChatV2: boolean;
  connectionId: string;
  device: DeviceContext;
  connectedAt: string;
  lastSeenAt: string;
  focused: boolean;
  activeSessionId?: string;
  afterEventSeq?: number;
  afterEventEpoch?: string;
}

export interface WsDeviceNodeData {
  kind: "node";
  connectionId: string;
  auth: DeviceNodeConnectionAuth;
  connectedAt: string;
}

export type WsClientData = WsUiClientData | WsDeviceNodeData;

export interface RunningAssistantServer {
  server: Server<WsClientData>;
  url: string;
  getConnectedDevices: () => ConnectedDeviceSnapshot[];
  hasFocusedDevice: () => boolean;
  stop: () => void;
}

export function isAllowedLocalOrigin(req: Request): boolean {
  const origin = req.headers.get("Origin");
  if (!origin) return true;
  try { return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(new URL(origin).hostname); }
  catch { return false; }
}

export function isAuthorized(req: Request, url: URL, expectedToken?: string, address?: string): boolean {
  const direct = !!address && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address)
    && !Array.from(req.headers.keys()).some(h => /^(forwarded$|x-forwarded-|x-real-ip$|cf-connecting-ip$)/i.test(h));
  const token = expectedToken?.trim();
  if (req.method === "GET" && url.pathname === "/api/health") return true;
  if (req.method === "POST" && url.pathname === "/api/pairing/mobile/redeem") return true;
  if (!token) return direct;
  const auth = req.headers.get("Authorization")?.trim() ?? "";
  return (auth.startsWith("Bearer ") && auth.slice(7).trim() === token) || url.searchParams.get("token")?.trim() === token;
}

const GZIP_MIN_BYTES = 4096;

/** Compresses large (`>= 4 KB`) JSON HTTP responses with gzip when the client advertises `Accept-Encoding: gzip`, preserving ETag/trace headers cleanly. */
export async function maybeCompressResponse(req: Request, res: Response): Promise<Response> {
  if (req.method === "HEAD" || res.status === 204 || res.status === 304) return res;
  if (res.headers.has("Content-Encoding")) return res;
  const acceptEncoding = req.headers.get("Accept-Encoding") ?? "";
  if (!/\bgzip\b/i.test(acceptEncoding)) return res;
  const contentType = (res.headers.get("Content-Type") ?? "").toLowerCase();
  if (!contentType.includes("application/json")) return res;

  const rawBytes = new Uint8Array(await res.arrayBuffer());
  if (rawBytes.byteLength < GZIP_MIN_BYTES) {
    return new Response(rawBytes, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  const compressed = Bun.gzipSync(rawBytes);
  const headers = new Headers(res.headers);
  headers.set("Content-Encoding", "gzip");
  headers.set("Content-Length", String(compressed.byteLength));
  const existingVary = headers.get("Vary");
  if (!existingVary) {
    headers.set("Vary", "Accept-Encoding");
  } else if (!/\baccept-encoding\b/i.test(existingVary)) {
    headers.set("Vary", `${existingVary}, Accept-Encoding`);
  }
  return new Response(compressed, { status: res.status, statusText: res.statusText, headers });
}

export function shouldRecordWsCloseError(code: number, reason?: string | null): boolean {
  if (code === 1000 || code === 1001) return false;
  if (code === 1006 && /inactivity/i.test(reason ?? "")) return false;
  return true;
}

export function createAssistantServer(options: AssistantServerOptions): RunningAssistantServer {
  const sockets = new Set<ServerWebSocket<WsUiClientData>>();
  const nodeSockets = new Set<ServerWebSocket<WsDeviceNodeData>>();
  const unsubscribe = options.deps.runtime.subscribeEnveloped((event, visibility) => {
    if (sockets.size === 0) return;
    const payload = JSON.stringify(event);
    for (const ws of sockets) {
      if (visibility === "local_only" && !ws.data.sideChatV2) continue;
      try { ws.send(payload); } catch { sockets.delete(ws); }
    }
  });

  const server = Bun.serve<WsClientData>({
    hostname: options.host,
    port: options.port,
    idleTimeout: 120,
    async fetch(req, bunServer) {
      const url = new URL(req.url);
      if (url.pathname === "/ws/node") {
        if (!options.deps.deviceNodeHub) {
          return Response.json({ error: "Device node hub unavailable." }, { status: 503 });
        }
        if (url.searchParams.has("token")) {
          return Response.json(
            { error: "Node bearer token must be sent in the Authorization: Bearer header, not URL query string." },
            { status: 400 },
          );
        }
        const authHeader = req.headers.get("Authorization")?.trim() ?? "";
        const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() || null : null;
        const nodeIdHint = url.searchParams.get("nodeId")?.trim() || null;
        const remoteAddress = bunServer.requestIP(req)?.address ?? null;
        const isProxied =
          req.headers.has("x-forwarded-for")
          || req.headers.has("forwarded")
          || req.headers.has("x-real-ip");
        const authResult = options.deps.deviceNodeHub.authenticateConnection({
          bearerToken,
          nodeIdHint,
          hubApiToken: options.apiToken ?? null,
          remoteAddress,
          isProxied,
        });
        if (!authResult.ok) {
          return Response.json({ error: authResult.error }, { status: authResult.status });
        }
        const data: WsDeviceNodeData = {
          kind: "node",
          connectionId: `nodews_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          auth: {
            authKind: authResult.authKind,
            boundNodeId: authResult.boundNodeId,
            remoteAddress,
          },
          connectedAt: new Date().toISOString(),
        };
        return bunServer.upgrade(req, { data }) ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
      }
      if (url.pathname === "/ws") {
        if (!isAllowedLocalOrigin(req)) return Response.json({ error: "Forbidden cross-origin request" }, { status: 403 });
        if (!isAuthorized(req, url, options.apiToken, bunServer.requestIP(req)?.address)) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const now = new Date().toISOString();
        const device = extractDeviceContext(req, url) ?? { deviceId: "legacy_client", platform: "unknown" };
        const rawAfter = url.searchParams.get("afterEventSeq");
        const parsedAfter = rawAfter !== null && rawAfter.trim() !== "" ? Number(rawAfter) : undefined;
        const rawEpoch = url.searchParams.get("eventEpoch")?.trim() || undefined;
        const data: WsUiClientData = {
          kind: "client",
          sideChatV2: url.searchParams.get("capabilities")?.split(/[\s,]+/).includes("side_chat_v2") === true,
          connectionId: `ws_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          device,
          connectedAt: now,
          lastSeenAt: now,
          focused: false,
          ...(parsedAfter !== undefined && Number.isFinite(parsedAfter) ? { afterEventSeq: Math.max(0, Math.trunc(parsedAfter)) } : {}),
          ...(rawEpoch ? { afterEventEpoch: rawEpoch } : {}),
        };
        return bunServer.upgrade(req, { data }) ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
      }
      if (url.pathname.startsWith("/api/")) {
        if (req.method !== "GET" && req.method !== "HEAD" && !isAllowedLocalOrigin(req)) {
          return Response.json({ error: "Forbidden cross-origin request" }, { status: 403 });
        }
        if (!isAuthorized(req, url, options.apiToken, bunServer.requestIP(req)?.address)) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (req.method === "GET" && url.pathname === "/api/health") {
          return Response.json({ ok: true, instanceId: options.deps.db.getLocalDeviceIdentity().deviceId });
        }
        // Approval waits for the browser command (up to 60s), not just for an inbox update.
        if (req.method === "POST" && /^\/api\/inbox\/[^/]+\/approve$/.test(url.pathname)) bunServer.timeout(req, 80);
        const res = await handleApiRequest(req, url, options.deps, bunServer.requestIP(req)?.address);
        return maybeCompressResponse(req, res);
      }
      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      sendPings: true,
      open(ws) {
        if (ws.data.kind === "node") {
          const nodeWs = ws as ServerWebSocket<WsDeviceNodeData>;
          nodeSockets.add(nodeWs);
          options.deps.deviceNodeHub?.attachSocket(
            ws.data.connectionId,
            {
              send: (payload) => { nodeWs.send(payload); },
              close: (code, reason) => { nodeWs.close(code, reason); },
            },
            ws.data.auth,
          );
          return;
        }
        const clientWs = ws as ServerWebSocket<WsUiClientData>;
        sockets.add(clientWs);
        const localDevice = options.deps.db.getLocalDeviceIdentity();
        let latestEventSeq = options.deps.runtime.getLatestEventSeq();
        const eventEpoch = options.deps.runtime.getEventEpoch();
        let gapDetected = false;
        let gapReason = "cursor_evicted";
        if (clientWs.data.afterEventSeq !== undefined || clientWs.data.afterEventEpoch !== undefined) {
          const replay = options.deps.runtime.getEventsSince(
            clientWs.data.afterEventSeq ?? 0,
            clientWs.data.afterEventEpoch,
            { includeLocalOnly: clientWs.data.sideChatV2 },
          );
          gapDetected = replay.gapDetected;
          gapReason = replay.gapReason ?? "cursor_evicted";
          latestEventSeq = replay.latestEventSeq;
          if (replay.gapDetected) {
            clientWs.send(JSON.stringify({
              type: "sync.resync_required",
              reason: gapReason,
              oldestEventSeq: replay.oldestEventSeq,
              latestEventSeq: replay.latestEventSeq,
              eventEpoch: replay.eventEpoch,
              emittedAt: new Date().toISOString(),
              originDeviceId: localDevice.deviceId,
            }));
          } else {
            for (const ev of replay.events) {
              try { clientWs.send(JSON.stringify(ev)); } catch { break; }
            }
          }
        }
        clientWs.send(JSON.stringify({
          type: "system.status",
          eventSeq: latestEventSeq,
          emittedAt: new Date().toISOString(),
          originDeviceId: localDevice.deviceId,
          status: {
            online: true,
            deviceId: localDevice.deviceId,
            latestEventSeq,
            eventEpoch,
            provider: options.deps.gateway.getProviderInfo(),
          },
        }));
        // Gate ws_connect traces to error/gap events only so normal healthy UI connects incur 0 WAL writes.
        if (gapDetected && options.deps.traceStore) {
          const wsTraceId = newTraceId();
          const wsSpanId = newSpanId();
          const at = new Date().toISOString();
          options.deps.traceStore.startRun({ traceId: wsTraceId, rootKind: "ws_connect", startedAt: at });
          options.deps.traceStore.startSpan({
            spanId: wsSpanId,
            traceId: wsTraceId,
            kind: "ws_connect",
            name: "ws.open",
            status: "error",
            startedAt: at,
            endedAt: at,
            errorCode: `ws.${gapReason}`,
            summary: {
              connectionId: clientWs.data.connectionId,
              deviceId: clientWs.data.device.deviceId,
              platform: clientWs.data.device.platform,
              clientVersion: clientWs.data.device.clientVersion ?? null,
              afterEventSeq: clientWs.data.afterEventSeq ?? null,
              latestEventSeq,
              gapDetected: true,
            },
          });
          options.deps.traceStore.finishRun(wsTraceId, "error");
        }
      },
      message(ws, msg) {
        const raw = typeof msg === "string" ? msg : Buffer.from(msg).toString("utf8");
        if (ws.data.kind === "node") {
          options.deps.deviceNodeHub?.handleMessage(ws.data.connectionId, raw);
          return;
        }
        // Commands use HTTP POST; WS accepts optional lightweight presence heartbeat frames.
        try {
          const parsed = JSON.parse(raw) as { type?: string; focused?: boolean; activeSessionId?: string };
          if (parsed?.type === "client.presence") {
            ws.data.lastSeenAt = new Date().toISOString();
            if (typeof parsed.focused === "boolean") ws.data.focused = parsed.focused;
            if (typeof parsed.activeSessionId === "string") ws.data.activeSessionId = parsed.activeSessionId;
          }
        } catch { /* ignore non-JSON or unrecognized frames */ }
      },
      close(ws, code, reason) {
        if (ws.data.kind === "node") {
          nodeSockets.delete(ws as ServerWebSocket<WsDeviceNodeData>);
          options.deps.deviceNodeHub?.detachSocket(
            ws.data.connectionId,
            reason || `WebSocket closed (${code})`,
          );
          return;
        }
        const clientWs = ws as ServerWebSocket<WsUiClientData>;
        sockets.delete(clientWs);
        // Record ws_connect trace on genuine abnormal disconnects only (normal 1000/1001 closes and 1006 inactivity timeouts incur 0 SQLite writes).
        if (shouldRecordWsCloseError(code, reason) && options.deps.traceStore) {
          const wsTraceId = newTraceId();
          const wsSpanId = newSpanId();
          const at = new Date().toISOString();
          options.deps.traceStore.startRun({ traceId: wsTraceId, rootKind: "ws_connect", startedAt: at });
          options.deps.traceStore.startSpan({
            spanId: wsSpanId,
            traceId: wsTraceId,
            kind: "ws_connect",
            name: "ws.close_abnormal",
            status: "error",
            startedAt: at,
            endedAt: at,
            errorCode: "ws.abnormal_close",
            summary: {
              connectionId: clientWs.data.connectionId,
              deviceId: clientWs.data.device.deviceId,
              platform: clientWs.data.device.platform,
              code,
              reason: reason ? reason.slice(0, 200) : null,
            },
          });
          options.deps.traceStore.finishRun(wsTraceId, "error");
        }
      },
    },
  });

  const getConnectedDevices = (): ConnectedDeviceSnapshot[] =>
    Array.from(sockets).map((ws) => ({
      connectionId: ws.data.connectionId,
      device: ws.data.device,
      connectedAt: ws.data.connectedAt,
      lastSeenAt: ws.data.lastSeenAt,
      focused: ws.data.focused,
      ...(ws.data.activeSessionId ? { activeSessionId: ws.data.activeSessionId } : {}),
    }));

  return {
    server,
    url: `http://${server.hostname}:${server.port}`,
    getConnectedDevices,
    hasFocusedDevice: () => Array.from(sockets).some((ws) => ws.data.focused),
    stop: () => {
      unsubscribe();
      for (const ws of sockets) { try { ws.close(); } catch { /* closing */ } }
      sockets.clear();
      for (const ws of nodeSockets) {
        try { ws.close(1001, "Server shutting down"); } catch { /* closing */ }
        options.deps.deviceNodeHub?.detachSocket(ws.data.connectionId, "Server shutting down");
      }
      nodeSockets.clear();
      server.stop(true);
    },
  };
}
