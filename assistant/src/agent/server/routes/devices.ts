import { type SyncDeltaBundle, SYNC_DOMAIN_POLICY } from "../../../types.ts";
import { validateRemoteNodeId, type DeviceNodeCapabilities } from "../../orchestration/device_node_protocol.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { sanitizeConnectedDevices } from "../http/context.ts";
import { readJson, readJsonObject, readOptionalJsonObject, parseAllowRestrictedFlag } from "../http/body.ts";
import { json, err, rejectIfSecretText, CAPABILITY_HEADERS } from "../http/response.ts";

const keys = [
  "acpCapabilityStore", "db", "deviceNodeHub", "gateway", "getConnectedDevices", "multiDeviceSync",
  "runtime", "workSessions", "workspace",
] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

export const devicesRoutes = [
  route("GET", "/api/nodes", ({ url }, deps) => {
    if (!deps.deviceNodeHub) return err("Device node hub unavailable.", 503);
    const parsedRestricted = parseAllowRestrictedFlag(url.searchParams.get("allowRestricted"), deps, true);
    if (!parsedRestricted.ok) return parsedRestricted.response;
    const sessionId = url.searchParams.get("sessionId")?.trim() || null;
    const localDevice = deps.db.getLocalDeviceIdentity();
    let localCapabilities: DeviceNodeCapabilities | undefined;
    if (deps.acpCapabilityStore) {
      const roster = deps.acpCapabilityStore.getRosterSnapshot();
      localCapabilities = {
        acpAgents: roster.entries
          .filter((e) => e.nodeId === "local")
          .map((e) => ({
            agentId: e.agentId,
            available: e.available,
            authenticated: e.authenticated,
            version: e.version,
            binaryPath: e.binaryPath,
            detail: e.detail,
          })),
        pim: process.platform === "darwin",
        worktree: true,
        workspaceRoot: deps.workspace?.workspaceDir ?? null,
      };
    }
    return json({
      hub: {
        deviceId: localDevice.deviceId,
        label: localDevice.label,
        platform: localDevice.platform,
        mode: process.platform === "darwin" ? "macos_hub" : "linux_hub",
      },
      nodes: deps.deviceNodeHub.listNodes({ localCapabilities }),
      waitingWorkSessions: deps.workSessions.listWaitingForDeviceWorkSessions({
        parentSessionId: sessionId,
        allowRestricted: parsedRestricted.allowRestricted,
      }),
    });
  }),

  route("POST", "/api/nodes/pair", async ({ req, url }, deps) => {
    if (!deps.deviceNodeHub) return err("Device node hub unavailable.", 503);
    const b = await readJsonObject(req);
    const idCheck = validateRemoteNodeId(b.nodeId);
    if (!idCheck.ok) return err(idCheck.error, 400);
    if (b.label !== undefined && typeof b.label !== "string") {
      return err("`label` must be a string.", 400);
    }
    const secretBlock = rejectIfSecretText([b.label as string | undefined], "label");
    if (secretBlock) return secretBlock;
    const issued = deps.deviceNodeHub.issueNodeToken({
      nodeId: idCheck.nodeId,
      label: typeof b.label === "string" ? b.label : undefined,
    });
    const hubOrigin = `${url.protocol}//${url.host}`;
    return json(
      {
        nodeId: issued.nodeId,
        label: issued.label,
        token: issued.token,
        tokenMasked: issued.tokenMasked,
        issuedAt: issued.issuedAt,
        connectHint: `bun run node --hub ${hubOrigin} --node-id ${issued.nodeId} --token <NODE_TOKEN>`,
      },
      201,
    );
  }),

  route("POST", "/api/nodes/:id/revoke", async ({ req }, deps, params) => {
    if (!deps.deviceNodeHub) return err("Device node hub unavailable.", 503);
    const rawId = decodeURIComponent(params.id);
    const idCheck = validateRemoteNodeId(rawId);
    if (!idCheck.ok) return err(idCheck.error, 400);
    const b = await readOptionalJsonObject(req);
    if (b.reason !== undefined && typeof b.reason !== "string") {
      return err("`reason` must be a string.", 400);
    }
    const secretBlock = rejectIfSecretText([b.reason as string | undefined], "reason");
    if (secretBlock) return secretBlock;
    const res = deps.deviceNodeHub.revokeNode(idCheck.nodeId, typeof b.reason === "string" ? b.reason : undefined);
    return json({ ok: true, nodeId: idCheck.nodeId, revoked: res.revoked, disconnected: res.disconnected });
  }),

  route("POST", "/api/nodes/:id/drain", (_ctx, deps, params) => {
    if (!deps.deviceNodeHub) return err("Device node hub unavailable.", 503);
    const rawId = decodeURIComponent(params.id);
    const idCheck = validateRemoteNodeId(rawId);
    if (!idCheck.ok) return err(idCheck.error, 400);
    const resumedWorkSessionIds = deps.workSessions.drainWaitingForDevice(idCheck.nodeId);
    return json({ nodeId: idCheck.nodeId, resumedWorkSessionIds });
  }),

  route("DELETE", "/api/nodes/:id", (_ctx, deps, params) => {
    if (!deps.deviceNodeHub) return err("Device node hub unavailable.", 503);
    const rawId = decodeURIComponent(params.id);
    const idCheck = validateRemoteNodeId(rawId);
    if (!idCheck.ok) return err(idCheck.error, 400);
    const res = deps.deviceNodeHub.revokeNode(idCheck.nodeId, "Deleted via API");
    return json({ ok: true, nodeId: idCheck.nodeId, revoked: res.revoked, disconnected: res.disconnected });
  }),

  route("GET", "/api/sync/status", ({ req }, deps) => {
    return json({
      device: deps.db.getLocalDeviceIdentity(),
      latestSyncClock: deps.db.getLatestSyncClock(),
      latestEventSeq: deps.runtime.getLatestEventSeq(),
      eventEpoch: deps.runtime.getEventEpoch(),
      connectedDevices: sanitizeConnectedDevices(req, deps),
      peerCursors: deps.multiDeviceSync?.listPeerCursors() ?? deps.db.listSyncCursors(),
      transport: deps.multiDeviceSync?.getTransportName() ?? null,
      syncDomainPolicy: SYNC_DOMAIN_POLICY,
    }, 200, CAPABILITY_HEADERS);
  }),

  route("GET", "/api/sync/events", ({ url }, deps) => {
    const afterEventSeq = Number(url.searchParams.get("afterEventSeq") ?? "0");
    const eventEpoch = url.searchParams.get("eventEpoch")?.trim() || null;
    return json(deps.runtime.getEventsSince(afterEventSeq, eventEpoch, { normalOnly: true }));
  }),

  route("GET", "/api/sync/delta", ({ url }, deps) => {
    if (!deps.multiDeviceSync) return null;
    const sinceClock = url.searchParams.get("sinceClock")?.trim() || null;
    return json(deps.multiDeviceSync.exportDelta(sinceClock));
  }),

  route("POST", "/api/sync/delta", async ({ req }, deps) => {
    if (!deps.multiDeviceSync) return null;
    const bundle = await readJson<SyncDeltaBundle>(req);
    if (!bundle || bundle.schemaVersion !== 1 || !bundle.originDevice?.deviceId) {
      return err("Valid SyncDeltaBundle (schemaVersion=1, originDevice.deviceId) is required.");
    }
    return json({ report: deps.multiDeviceSync.applyRemoteDelta(bundle) });
  }),
];
