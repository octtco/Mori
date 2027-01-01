import { resolveSideChatCapabilities } from "../../cognition/side_chat_policy.ts";
import type { ConnectedDeviceSnapshot, DeviceContext, DevicePlatform } from "../../../types.ts";
import type { ApiRouterDeps } from "./contracts.ts";

export interface RequestContext {
  req: Request;
  url: URL;
  method: string;
}

export interface TracedRequest extends RequestContext {
  requestTraceId: string;
  requestDevice?: DeviceContext;
  clientRequestId?: string;
}

export interface PrivacyContext {
  isStatePath: boolean;
  isLorebookOrStagePath: boolean;
  isPrivatePersonaMemoryPath: boolean;
}

export const SIDE_CHAT_STATE_ROUTE = /^\/api\/side-chats\/([^/]+)\/state$/;
export const CLOUD_MODEL_BATCH_PATH = "/api/settings/cloud-models/batch";

const VALID_PLATFORMS = new Set<DevicePlatform>(["macos", "ios", "ipados", "watchos", "linux", "web", "cli", "unknown"]);

function alcorHeader(req: Request, name: string): string | null {
  return req.headers.get(`X-Alcor-${name}`) ?? req.headers.get(`X-Mori-${name}`);
}

export function extractClientRequestId(req: Request): string | undefined {
  const raw = (
    alcorHeader(req, "Client-Request-Id")
    ?? req.headers.get("X-Client-Request-Id")
    ?? req.headers.get("Idempotency-Key")
    ?? ""
  ).trim().slice(0, 120);
  return raw || undefined;
}

/** Parses optional multi-device identity headers (`X-Alcor-*`) or WebSocket query params without breaking legacy clients. */
export function extractDeviceContext(req: Request, url: URL): DeviceContext | undefined {
  const deviceId = (alcorHeader(req, "Device-Id") ?? url.searchParams.get("deviceId") ?? "").trim().slice(0, 80);
  const rawPlatform = (alcorHeader(req, "Platform") ?? url.searchParams.get("platform") ?? "").trim().toLowerCase();
  const label = (alcorHeader(req, "Device-Name") ?? url.searchParams.get("deviceName") ?? "").trim().slice(0, 80);
  const clientVersion = (alcorHeader(req, "Client-Version") ?? url.searchParams.get("clientVersion") ?? "").trim().slice(0, 40);
  if (!deviceId && !rawPlatform && !label && !clientVersion) return undefined;
  const platform: DevicePlatform = VALID_PLATFORMS.has(rawPlatform as DevicePlatform) ? (rawPlatform as DevicePlatform) : "unknown";
  return {
    deviceId: deviceId || "legacy_client",
    platform,
    ...(label ? { label } : {}),
    ...(clientVersion ? { clientVersion } : {}),
  };
}

export function parseCapabilities(req: Request): Set<string> {
  const raw = alcorHeader(req, "Capabilities") ?? "";
  return new Set(raw.split(/[\s,]+/).filter(Boolean));
}

export function hasV2(req: Request) {
  return parseCapabilities(req).has("side_chat_v2");
}

export function hasPersonaMemoryCapability(req: Request) {
  const caps = parseCapabilities(req);
  return caps.has("side_chat_v2") && caps.has("persona_memory");
}

export function sanitizeConnectedDevices(req: Request, deps: Pick<ApiRouterDeps, "db" | "getConnectedDevices">): ConnectedDeviceSnapshot[] {
  const devices = deps.getConnectedDevices?.() ?? [];
  if (hasV2(req)) return devices;
  return devices.map((d) => {
    if (!d.activeSessionId) return d;
    const activeSess = deps.db.getSession(d.activeSessionId);
    // Hide activeSessionId when local_only OR when session no longer exists (deleted/unknown fail-closed).
    if (!activeSess || resolveSideChatCapabilities(activeSess).isLocalOnly) {
      const { activeSessionId: _hidden, ...rest } = d;
      return rest;
    }
    return d;
  });
}
