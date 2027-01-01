import crypto from "node:crypto";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { DevicePlatform, NodeExecutionPolicy } from "../../types.ts";
import type { ExternalExecutorUsage } from "../extensions/types.ts";
import type { AcpAgentPresetId } from "../contracts/acp.ts";
import {
  ALCOR_NODE_PROTOCOL_VERSION,
  DEFAULT_NODE_HEARTBEAT_INTERVAL_MS,
  DEFAULT_NODE_STALE_TIMEOUT_MS,
  parseNodeToHubFrame,
  sanitizeNodeCapabilities,
  sanitizeNodeMetadataText,
  validateRemoteNodeId,
  type DeviceNodeCapabilities,
  type DeviceNodePimMethod,
  type HubTaskDispatchPayload,
  type HubToNodeFrame,
  type NodeTaskEventPayload,
} from "./device_node_protocol.ts";

const REGISTRY_STATE_KEY = "device_nodes_registry_v1";
const DEFAULT_TASK_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_PIM_TIMEOUT_MS = 25_000;
const DEFAULT_STEER_TIMEOUT_MS = 15_000;

/** Structural L3 socket interface so orchestration never imports server/HTTP types. */
export interface NodeSocketLike {
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

export type DeviceNodeAuthKind = "hub_token" | "node_token" | "open_local";

export interface DeviceNodeConnectionAuth {
  authKind: DeviceNodeAuthKind;
  boundNodeId: string | null;
  remoteAddress?: string | null;
}

export type DeviceNodeAuthResult =
  | { ok: true; authKind: DeviceNodeAuthKind; boundNodeId: string | null }
  | { ok: false; status: 401 | 403; error: string };

export interface IssuedNodeToken {
  nodeId: string;
  label: string;
  token: string;
  tokenMasked: string;
  issuedAt: string;
}

export interface DeviceNodeView {
  nodeId: string;
  label: string;
  platform: DevicePlatform;
  isLocal: boolean;
  online: boolean;
  enabled: boolean;
  revoked: boolean;
  capabilities: DeviceNodeCapabilities;
  activeTaskCount: number;
  lastSeenAt: string | null;
  connectedAt: string | null;
  tokenMasked?: string | null;
  hostname?: string | null;
  nodeVersion?: string | null;
}

export type NodeRouteResolution =
  | { status: "ready"; targetNodeId: string; isLocal: boolean }
  | { status: "offline"; targetNodeId: string; reason: string }
  | { status: "unavailable"; targetNodeId: string; reason: string };

export interface RemoteTaskDispatchOutcome {
  ok: boolean;
  outputText: string;
  aborted: boolean;
  disconnected: boolean;
  error?: string;
  stopReason?: string;
  agentId?: AcpAgentPresetId | null;
  nodeId: string;
  externalConversationId?: string | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  headSha?: string | null;
  changedFiles?: string[];
  diffSummary?: string;
  externalUsage?: ExternalExecutorUsage;
}

export type RemotePimErrorCode =
  | "NODE_PIM_OFFLINE"
  | "NODE_PIM_DISCONNECTED"
  | "NODE_PIM_TIMEOUT"
  | "NODE_PIM_ERROR";

export class RemotePimError extends Error {
  public readonly code: RemotePimErrorCode;
  public readonly details: { nodeId?: string | null; method?: DeviceNodePimMethod; indeterminate?: boolean };

  constructor(
    code: RemotePimErrorCode,
    message: string,
    details: { nodeId?: string | null; method?: DeviceNodePimMethod; indeterminate?: boolean } = {},
  ) {
    super(message);
    this.name = "RemotePimError";
    this.code = code;
    this.details = details;
  }
}

export interface DeviceNodeHubListener {
  onNodeOnline?: (node: DeviceNodeView) => void;
  onNodeOffline?: (nodeId: string, reason: string) => void;
  onNodeUpdated?: (node: DeviceNodeView) => void;
}

export interface DeviceNodeHubOptions {
  heartbeatIntervalMs?: number;
  staleTimeoutMs?: number;
  defaultTaskTimeoutMs?: number;
  defaultPimTimeoutMs?: number;
  defaultSteerTimeoutMs?: number;
  now?: () => Date;
}

interface PersistedDeviceNodeRecord {
  nodeId: string;
  label: string;
  platform: DevicePlatform;
  enabled: boolean;
  revokedAt: string | null;
  revokedReason: string | null;
  tokenSalt: string | null;
  tokenHash: string | null;
  tokenMasked: string | null;
  tokenIssuedAt: string | null;
  hostname: string | null;
  nodeVersion: string | null;
  capabilities: DeviceNodeCapabilities;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PersistedDeviceNodeRegistry {
  schemaVersion: 1;
  nodes: Record<string, PersistedDeviceNodeRecord>;
}

interface LiveConnection {
  connectionId: string;
  socket: NodeSocketLike;
  auth: DeviceNodeConnectionAuth;
  nodeId: string | null;
  connectedAt: string;
  lastSeenAt: string;
  lastSeenAtMs: number;
  activeTaskIds: Set<string>;
  closed: boolean;
}

interface PendingRemoteTask {
  taskId: string;
  nodeId: string;
  connectionId: string;
  onEvent?: (ev: NodeTaskEventPayload) => void;
  settle: (outcome: RemoteTaskDispatchOutcome) => void;
}

interface PendingRemoteSteer {
  requestId: string;
  taskId: string;
  nodeId: string;
  connectionId: string;
  settle: (result: { accepted: boolean; truncated?: boolean; stopReason?: string }) => void;
}

interface PendingRemotePim {
  requestId: string;
  method: DeviceNodePimMethod;
  nodeId: string;
  connectionId: string;
  resolve: (data: unknown) => void;
  reject: (err: RemotePimError) => void;
}

export function isLoopbackAddress(addr?: string | null): boolean {
  const normalized = addr?.trim().toLowerCase() ?? "";
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "::ffff:127.0.0.1" || normalized === "localhost";
}

function timingSafeSha256Equal(a: string, b: string): boolean {
  const bufA = crypto.createHash("sha256").update(a, "utf8").digest();
  const bufB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashNodeToken(salt: string, token: string): string {
  return crypto.createHash("sha256").update(`${salt}:${token}`, "utf8").digest("hex");
}

function verifySaltedNodeToken(candidateToken: string, salt: string, expectedHashHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(expectedHashHex)) return false;
  const expectedBuf = Buffer.from(expectedHashHex, "hex");
  const candidateBuf = crypto.createHash("sha256").update(`${salt}:${candidateToken}`, "utf8").digest();
  if (expectedBuf.length !== candidateBuf.length) return false;
  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

function maskNodeToken(token: string): string {
  if (token.length <= 16) return "alcor_node_****";
  return `${token.slice(0, 17)}...${token.slice(-4)}`;
}

function emptyCapabilities(): DeviceNodeCapabilities {
  return { acpAgents: [], pim: false, worktree: false, workspaceRoot: null };
}

function normalizePersistedRecord(raw: unknown): PersistedDeviceNodeRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const idCheck = validateRemoteNodeId(o.nodeId);
  if (!idCheck.ok) return null;
  const nowFallback = new Date(0).toISOString();
  const label = sanitizeNodeMetadataText(o.label, 80) ?? idCheck.nodeId;
  const platform = typeof o.platform === "string" ? (o.platform as DevicePlatform) : "unknown";
  return {
    nodeId: idCheck.nodeId,
    label,
    platform,
    enabled: o.enabled !== false,
    revokedAt: typeof o.revokedAt === "string" && o.revokedAt.trim() ? o.revokedAt : null,
    revokedReason: typeof o.revokedReason === "string" && o.revokedReason.trim() ? o.revokedReason : null,
    tokenSalt: typeof o.tokenSalt === "string" && o.tokenSalt.trim() ? o.tokenSalt : null,
    tokenHash: typeof o.tokenHash === "string" && o.tokenHash.trim() ? o.tokenHash : null,
    tokenMasked: typeof o.tokenMasked === "string" && o.tokenMasked.trim() ? o.tokenMasked : null,
    tokenIssuedAt: typeof o.tokenIssuedAt === "string" && o.tokenIssuedAt.trim() ? o.tokenIssuedAt : null,
    hostname: sanitizeNodeMetadataText(o.hostname, 120),
    nodeVersion: sanitizeNodeMetadataText(o.nodeVersion, 64),
    capabilities: sanitizeNodeCapabilities(o.capabilities),
    lastSeenAt: typeof o.lastSeenAt === "string" && o.lastSeenAt.trim() ? o.lastSeenAt : null,
    createdAt: typeof o.createdAt === "string" && o.createdAt.trim() ? o.createdAt : nowFallback,
    updatedAt: typeof o.updatedAt === "string" && o.updatedAt.trim() ? o.updatedAt : nowFallback,
  };
}

/**
 * L3 Outbound Thin Device Node Hub: manages paired node credentials, live WebSocket sessions,
 * target routing (`local` / `pinned_node` / `any_online`), remote task dispatch/steer/cancel,
 * and macOS PIM RPC proxying. Zero new SQLite tables (persists in `state.json` under `device_nodes_registry_v1`).
 */
export class DeviceNodeHub {
  private readonly heartbeatIntervalMs: number;
  private readonly staleTimeoutMs: number;
  private readonly defaultTaskTimeoutMs: number;
  private readonly defaultPimTimeoutMs: number;
  private readonly defaultSteerTimeoutMs: number;
  private readonly nowFn: () => Date;

  private readonly connections = new Map<string, LiveConnection>();
  private readonly activeConnIdByNodeId = new Map<string, string>();
  private readonly pendingTasks = new Map<string, PendingRemoteTask>();
  private readonly pendingSteers = new Map<string, PendingRemoteSteer>();
  private readonly pendingPimCalls = new Map<string, PendingRemotePim>();
  private readonly listeners = new Set<DeviceNodeHubListener>();

  constructor(private readonly db: KernelDatabase, options: DeviceNodeHubOptions = {}) {
    this.heartbeatIntervalMs = Math.max(1000, Math.trunc(options.heartbeatIntervalMs ?? DEFAULT_NODE_HEARTBEAT_INTERVAL_MS));
    this.staleTimeoutMs = Math.max(2000, Math.trunc(options.staleTimeoutMs ?? DEFAULT_NODE_STALE_TIMEOUT_MS));
    this.defaultTaskTimeoutMs = Math.max(1000, Math.trunc(options.defaultTaskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS));
    this.defaultPimTimeoutMs = Math.max(1000, Math.trunc(options.defaultPimTimeoutMs ?? DEFAULT_PIM_TIMEOUT_MS));
    this.defaultSteerTimeoutMs = Math.max(500, Math.trunc(options.defaultSteerTimeoutMs ?? DEFAULT_STEER_TIMEOUT_MS));
    this.nowFn = options.now ?? (() => new Date());
  }

  private now(): Date {
    return this.nowFn();
  }

  private loadRegistry(): PersistedDeviceNodeRegistry {
    const raw = this.db.getState(REGISTRY_STATE_KEY);
    if (!raw) return { schemaVersion: 1, nodes: {} };
    try {
      const parsed = JSON.parse(raw) as { nodes?: Record<string, unknown> };
      const nodes: Record<string, PersistedDeviceNodeRecord> = {};
      if (parsed && typeof parsed === "object" && parsed.nodes && typeof parsed.nodes === "object") {
        for (const val of Object.values(parsed.nodes)) {
          const rec = normalizePersistedRecord(val);
          if (rec) nodes[rec.nodeId] = rec;
        }
      }
      return { schemaVersion: 1, nodes };
    } catch {
      // Corrupt state falls back cleanly to an empty registry without crashing the hub.
      return { schemaVersion: 1, nodes: {} };
    }
  }

  private saveRegistry(registry: PersistedDeviceNodeRegistry): void {
    this.db.setState(REGISTRY_STATE_KEY, JSON.stringify(registry));
  }

  private sendFrame(socket: NodeSocketLike, frame: HubToNodeFrame): boolean {
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      // Socket write failure is handled by caller via disconnect cleanup.
      return false;
    }
  }

  private countActiveTasksForNode(nodeId: string): number {
    let pendingCount = 0;
    for (const task of this.pendingTasks.values()) {
      if (task.nodeId === nodeId) pendingCount += 1;
    }
    const connId = this.activeConnIdByNodeId.get(nodeId);
    const conn = connId ? this.connections.get(connId) : undefined;
    return Math.max(pendingCount, conn ? conn.activeTaskIds.size : 0);
  }

  private buildLocalView(localCapabilities?: DeviceNodeCapabilities): DeviceNodeView {
    const localIdentity = this.db.getLocalDeviceIdentity();
    return {
      nodeId: "local",
      label: localIdentity.label || "Local Host",
      platform: localIdentity.platform,
      isLocal: true,
      online: true,
      enabled: true,
      revoked: false,
      capabilities: localCapabilities
        ? sanitizeNodeCapabilities(localCapabilities)
        : { acpAgents: [], pim: process.platform === "darwin", worktree: true, workspaceRoot: null },
      activeTaskCount: 0,
      lastSeenAt: this.now().toISOString(),
      connectedAt: null,
      tokenMasked: null,
      hostname: null,
      nodeVersion: null,
    };
  }

  private buildRemoteView(rec: PersistedDeviceNodeRecord): DeviceNodeView {
    const activeConnId = this.activeConnIdByNodeId.get(rec.nodeId);
    const conn = activeConnId ? this.connections.get(activeConnId) : undefined;
    const online = Boolean(conn && !conn.closed && rec.enabled && rec.revokedAt === null);
    return {
      nodeId: rec.nodeId,
      label: rec.label,
      platform: rec.platform,
      isLocal: false,
      online,
      enabled: rec.enabled,
      revoked: rec.revokedAt !== null,
      capabilities: rec.capabilities,
      activeTaskCount: online ? this.countActiveTasksForNode(rec.nodeId) : 0,
      lastSeenAt: conn?.lastSeenAt ?? rec.lastSeenAt,
      connectedAt: conn?.connectedAt ?? null,
      tokenMasked: rec.tokenMasked,
      hostname: rec.hostname,
      nodeVersion: rec.nodeVersion,
    };
  }

  /** Issues a new per-node bearer token, persisting ONLY its salted SHA-256 hash and masked preview. */
  public issueNodeToken(input: { nodeId: string; label?: string }): IssuedNodeToken {
    const idCheck = validateRemoteNodeId(input.nodeId);
    if (!idCheck.ok) {
      throw new Error(idCheck.error);
    }
    const nodeId = idCheck.nodeId;
    const nowIso = this.now().toISOString();
    const rawHex = crypto.randomBytes(24).toString("hex");
    const token = `alcor_node_${rawHex}`;
    const tokenSalt = crypto.randomBytes(16).toString("hex");
    const tokenHash = hashNodeToken(tokenSalt, token);
    const tokenMasked = maskNodeToken(token);

    const registry = this.loadRegistry();
    const existing = registry.nodes[nodeId];
    const label = sanitizeNodeMetadataText(input.label, 80) ?? existing?.label ?? nodeId;

    registry.nodes[nodeId] = {
      nodeId,
      label,
      platform: existing?.platform ?? "unknown",
      enabled: true,
      revokedAt: null,
      revokedReason: null,
      tokenSalt,
      tokenHash,
      tokenMasked,
      tokenIssuedAt: nowIso,
      hostname: existing?.hostname ?? null,
      nodeVersion: existing?.nodeVersion ?? null,
      capabilities: existing?.capabilities ?? emptyCapabilities(),
      lastSeenAt: existing?.lastSeenAt ?? null,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.saveRegistry(registry);

    // Disconnect any existing non-hub_token socket (both prior node_token rotation and unauthenticated open_local).
    const existingConnId = this.activeConnIdByNodeId.get(nodeId);
    if (existingConnId) {
      const existingConn = this.connections.get(existingConnId);
      if (existingConn && existingConn.auth.authKind !== "hub_token") {
        const isOpenLocal = existingConn.auth.authKind === "open_local";
        this.sendFrame(existingConn.socket, {
          type: "hub.error",
          code: isOpenLocal ? "AUTH_REQUIRED" : "TOKEN_ROTATED",
          error: isOpenLocal
            ? "Node now requires paired token authentication; reconnect with the newly issued token."
            : "Node token was rotated; reconnect with the newly issued token.",
          fatal: true,
        });
        try {
          existingConn.socket.close?.(4001, isOpenLocal ? "Node paired; auth required" : "Token rotated");
        } catch {
          // Socket already closed.
        }
        this.detachSocket(existingConnId, isOpenLocal ? "Node paired; auth required" : "Token rotated");
      }
    }

    this.db.appendAuditEvent({
      eventType: "node.token_issued",
      actor: "user",
      dataClass: "public",
      payload: { nodeId, label, tokenMasked, issuedAt: nowIso },
    });

    return { nodeId, label, token, tokenMasked, issuedAt: nowIso };
  }

  /** Constant-time authentication for incoming `/ws/node` connections. */
  public authenticateConnection(params: {
    bearerToken?: string | null;
    nodeIdHint?: string | null;
    hubApiToken?: string | null;
    remoteAddress?: string | null;
    isProxied?: boolean;
  }): DeviceNodeAuthResult {
    const token = params.bearerToken?.trim() ?? "";
    const hubToken = params.hubApiToken?.trim() ?? "";
    const rawHint = params.nodeIdHint?.trim() ?? "";
    const registry = this.loadRegistry();

    let hintNodeId: string | null = null;
    if (rawHint) {
      const idCheck = validateRemoteNodeId(rawHint);
      if (!idCheck.ok) {
        return { ok: false, status: 403, error: idCheck.error };
      }
      hintNodeId = idCheck.nodeId;
      const hintedRecord = registry.nodes[hintNodeId];
      if (hintedRecord && (hintedRecord.revokedAt !== null || !hintedRecord.enabled)) {
        return { ok: false, status: 403, error: `Node '${hintNodeId}' is revoked or disabled.` };
      }
    }

    const allNodes = Object.values(registry.nodes);
    const hasPairedOrRevokedNodes = allNodes.some(
      (n) => n.tokenHash !== null || n.tokenIssuedAt !== null || n.revokedAt !== null,
    );

    if (token) {
      // Scan all paired records without short-circuiting early to keep timing uniform across nodes.
      let matchedRecord: PersistedDeviceNodeRecord | null = null;
      for (const rec of allNodes) {
        if (!rec.tokenSalt || !rec.tokenHash) continue;
        if (verifySaltedNodeToken(token, rec.tokenSalt, rec.tokenHash)) {
          matchedRecord = rec;
        }
      }
      if (matchedRecord) {
        if (matchedRecord.revokedAt !== null || !matchedRecord.enabled) {
          return { ok: false, status: 403, error: `Node '${matchedRecord.nodeId}' is revoked or disabled.` };
        }
        if (hintNodeId && hintNodeId !== matchedRecord.nodeId) {
          return { ok: false, status: 403, error: "Node token does not match requested nodeId." };
        }
        return { ok: true, authKind: "node_token", boundNodeId: matchedRecord.nodeId };
      }

      if (hubToken && timingSafeSha256Equal(token, hubToken)) {
        return { ok: true, authKind: "hub_token", boundNodeId: null };
      }

      return { ok: false, status: 401, error: "Invalid node or hub bearer token." };
    }

    if (!hubToken && !hasPairedOrRevokedNodes) {
      if (!params.isProxied && isLoopbackAddress(params.remoteAddress)) {
        return { ok: true, authKind: "open_local", boundNodeId: null };
      }
      return { ok: false, status: 401, error: "Authentication required for non-local /ws/node connection." };
    }

    return { ok: false, status: 401, error: "Authentication required for /ws/node." };
  }

  /** Permanently revokes a remote node, drops its active socket (4003), and fails in-flight work/PIM calls. */
  public revokeNode(nodeId: string, reason?: string): { revoked: boolean; disconnected: boolean } {
    const idCheck = validateRemoteNodeId(nodeId);
    if (!idCheck.ok) {
      throw new Error(idCheck.error);
    }
    const validId = idCheck.nodeId;
    const registry = this.loadRegistry();
    const rec = registry.nodes[validId];
    const activeConnId = this.activeConnIdByNodeId.get(validId);

    if (!rec && !activeConnId) {
      return { revoked: false, disconnected: false };
    }

    const nowIso = this.now().toISOString();
    const cleanReason = sanitizeNodeMetadataText(reason, 240) ?? "Revoked by administrator";
    const base: PersistedDeviceNodeRecord = rec ?? {
      nodeId: validId,
      label: validId,
      platform: "unknown",
      enabled: false,
      revokedAt: nowIso,
      revokedReason: cleanReason,
      tokenSalt: null,
      tokenHash: null,
      tokenMasked: null,
      tokenIssuedAt: null,
      hostname: null,
      nodeVersion: null,
      capabilities: emptyCapabilities(),
      lastSeenAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    registry.nodes[validId] = {
      ...base,
      enabled: false,
      revokedAt: nowIso,
      revokedReason: cleanReason,
      tokenSalt: null,
      tokenHash: null,
      tokenMasked: null,
      updatedAt: nowIso,
    };
    this.saveRegistry(registry);

    let disconnected = false;
    if (activeConnId) {
      const conn = this.connections.get(activeConnId);
      if (conn) {
        disconnected = true;
        this.sendFrame(conn.socket, {
          type: "hub.error",
          code: "NODE_REVOKED",
          error: cleanReason,
          fatal: true,
        });
        try {
          conn.socket.close?.(4003, "Node revoked");
        } catch {
          // Socket already closed.
        }
        this.detachSocket(activeConnId, cleanReason);
      } else {
        this.activeConnIdByNodeId.delete(validId);
      }
    }

    this.db.appendAuditEvent({
      eventType: "node.revoked",
      actor: "user",
      dataClass: "public",
      payload: { nodeId: validId, reason: cleanReason, disconnected },
    });

    return { revoked: true, disconnected };
  }

  public attachSocket(connectionId: string, socket: NodeSocketLike, auth: DeviceNodeConnectionAuth): void {
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    this.connections.set(connectionId, {
      connectionId,
      socket,
      auth,
      nodeId: null,
      connectedAt: nowIso,
      lastSeenAt: nowIso,
      lastSeenAtMs: nowDate.getTime(),
      activeTaskIds: new Set<string>(),
      closed: false,
    });
  }

  public handleMessage(connectionId: string, raw: string): void {
    const conn = this.connections.get(connectionId);
    if (!conn || conn.closed) return;

    const parsed = parseNodeToHubFrame(raw);
    if (!parsed.ok) {
      const fatal = conn.nodeId === null;
      this.sendFrame(conn.socket, {
        type: "hub.error",
        code: "INVALID_FRAME",
        error: parsed.error,
        fatal,
      });
      if (fatal) {
        this.closeAndDetach(conn, 4000, "Invalid initial frame");
      }
      return;
    }

    const frame = parsed.frame;
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    conn.lastSeenAt = nowIso;
    conn.lastSeenAtMs = nowDate.getTime();

    if (frame.type === "node.hello") {
      if (frame.protocolVersion !== ALCOR_NODE_PROTOCOL_VERSION) {
        this.sendFrame(conn.socket, {
          type: "hub.error",
          code: "UNSUPPORTED_PROTOCOL",
          error: `Unsupported protocol version ${frame.protocolVersion}; expected ${ALCOR_NODE_PROTOCOL_VERSION}.`,
          fatal: true,
        });
        this.closeAndDetach(conn, 4002, "Unsupported protocol version");
        return;
      }

      if (conn.auth.authKind === "node_token" && conn.auth.boundNodeId !== frame.nodeId) {
        this.sendFrame(conn.socket, {
          type: "hub.error",
          code: "NODE_ID_MISMATCH",
          error: `Node token is bound to '${conn.auth.boundNodeId}', not '${frame.nodeId}'.`,
          fatal: true,
        });
        this.closeAndDetach(conn, 4003, "Node ID mismatch");
        return;
      }

      if (conn.nodeId !== null && conn.nodeId !== frame.nodeId) {
        this.sendFrame(conn.socket, {
          type: "hub.error",
          code: "NODE_ID_MISMATCH",
          error: `Connection already authenticated as '${conn.nodeId}'.`,
          fatal: true,
        });
        this.closeAndDetach(conn, 4003, "Node ID mismatch");
        return;
      }

      const registry = this.loadRegistry();
      const existing = registry.nodes[frame.nodeId];
      if (existing && (existing.revokedAt !== null || !existing.enabled)) {
        this.sendFrame(conn.socket, {
          type: "hub.error",
          code: "NODE_REVOKED",
          error: `Node '${frame.nodeId}' is revoked or disabled.`,
          fatal: true,
        });
        this.closeAndDetach(conn, 4003, "Node revoked");
        return;
      }

      const reportedActiveIds = new Set(frame.activeTaskIds ?? []);
      const prevConnId = this.activeConnIdByNodeId.get(frame.nodeId);

      // Register the new connection as active BEFORE closing the old socket so async close events
      // from the superseded socket never falsely mark the node offline.
      conn.nodeId = frame.nodeId;
      conn.activeTaskIds = reportedActiveIds;
      this.activeConnIdByNodeId.set(frame.nodeId, connectionId);

      if (prevConnId && prevConnId !== connectionId) {
        const prevConn = this.connections.get(prevConnId);
        if (prevConn) {
          prevConn.closed = true;
          this.connections.delete(prevConnId);
          this.reconcileSupersededConnection(prevConnId, connectionId, frame.nodeId, reportedActiveIds);
          try {
            prevConn.socket.close?.(4001, "Superseded by newer connection");
          } catch {
            // Superseded socket already closed.
          }
        }
      }

      const nextRecord: PersistedDeviceNodeRecord = {
        nodeId: frame.nodeId,
        label: frame.label ?? existing?.label ?? frame.nodeId,
        platform: frame.platform,
        enabled: true,
        revokedAt: null,
        revokedReason: null,
        tokenSalt: existing?.tokenSalt ?? null,
        tokenHash: existing?.tokenHash ?? null,
        tokenMasked: existing?.tokenMasked ?? null,
        tokenIssuedAt: existing?.tokenIssuedAt ?? null,
        hostname: frame.hostname !== undefined ? frame.hostname : (existing?.hostname ?? null),
        nodeVersion: frame.nodeVersion !== undefined ? frame.nodeVersion : (existing?.nodeVersion ?? null),
        capabilities: frame.capabilities,
        lastSeenAt: nowIso,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      registry.nodes[frame.nodeId] = nextRecord;
      this.saveRegistry(registry);

      this.sendFrame(conn.socket, {
        type: "hub.welcome",
        protocolVersion: ALCOR_NODE_PROTOCOL_VERSION,
        hubDeviceId: this.db.getLocalDeviceIdentity().deviceId,
        nodeId: frame.nodeId,
        heartbeatIntervalMs: this.heartbeatIntervalMs,
        staleTimeoutMs: this.staleTimeoutMs,
        serverTime: nowIso,
      });

      this.cancelOrphanedReportedTasks(conn, frame.nodeId, Array.from(reportedActiveIds));

      this.db.appendAuditEvent({
        eventType: "node.online",
        actor: "system",
        dataClass: "public",
        payload: {
          nodeId: frame.nodeId,
          platform: frame.platform,
          authKind: conn.auth.authKind,
          acpAgents: frame.capabilities.acpAgents.filter((a) => a.available && a.authenticated).map((a) => a.agentId),
          pim: frame.capabilities.pim,
        },
      });

      const view = this.buildRemoteView(nextRecord);
      this.notifyListeners(prevConnId === connectionId ? "onNodeUpdated" : "onNodeOnline", view);
      return;
    }

    if (conn.nodeId === null) {
      this.sendFrame(conn.socket, {
        type: "hub.error",
        code: "HELLO_REQUIRED",
        error: "node.hello must be sent before any other frames.",
        fatal: true,
      });
      this.closeAndDetach(conn, 4000, "Hello required");
      return;
    }

    switch (frame.type) {
      case "node.heartbeat": {
        if (frame.activeTaskIds !== undefined) {
          conn.activeTaskIds = new Set(frame.activeTaskIds);
          this.cancelOrphanedReportedTasks(conn, conn.nodeId, frame.activeTaskIds);
        }
        if (frame.capabilities !== undefined) {
          const registry = this.loadRegistry();
          const existing = registry.nodes[conn.nodeId];
          if (existing && JSON.stringify(existing.capabilities) !== JSON.stringify(frame.capabilities)) {
            existing.capabilities = frame.capabilities;
            existing.lastSeenAt = nowIso;
            existing.updatedAt = nowIso;
            this.saveRegistry(registry);
            this.notifyListeners("onNodeUpdated", this.buildRemoteView(existing));
          }
        }
        this.sendFrame(conn.socket, {
          type: "hub.heartbeat_ack",
          ts: frame.ts,
          serverTime: nowIso,
        });
        return;
      }

      case "node.task_event": {
        const pending = this.pendingTasks.get(frame.taskId);
        if (!pending || pending.nodeId !== conn.nodeId) return;
        try {
          pending.onEvent?.(frame);
        } catch {
          // Progress listener errors never disrupt frame dispatch.
        }
        return;
      }

      case "node.task_result": {
        conn.activeTaskIds.delete(frame.taskId);
        const pending = this.pendingTasks.get(frame.taskId);
        if (!pending || pending.nodeId !== conn.nodeId) return;
        pending.settle({
          ok: frame.ok,
          outputText: frame.outputText,
          aborted: frame.aborted,
          disconnected: false,
          ...(frame.error !== undefined ? { error: frame.error } : {}),
          ...(frame.stopReason !== undefined ? { stopReason: frame.stopReason } : {}),
          ...(frame.agentId !== undefined ? { agentId: frame.agentId } : {}),
          nodeId: conn.nodeId,
          ...(frame.externalConversationId !== undefined ? { externalConversationId: frame.externalConversationId } : {}),
          ...(frame.worktreePath !== undefined ? { worktreePath: frame.worktreePath } : {}),
          ...(frame.worktreeBranch !== undefined ? { worktreeBranch: frame.worktreeBranch } : {}),
          ...(frame.headSha !== undefined ? { headSha: frame.headSha } : {}),
          ...(frame.changedFiles !== undefined ? { changedFiles: frame.changedFiles } : {}),
          ...(frame.diffSummary !== undefined ? { diffSummary: frame.diffSummary } : {}),
          ...(frame.externalUsage !== undefined ? { externalUsage: frame.externalUsage } : {}),
        });
        return;
      }

      case "node.pim_result": {
        const pending = this.pendingPimCalls.get(frame.requestId);
        if (!pending || pending.nodeId !== conn.nodeId) return;
        if (frame.ok) {
          pending.resolve(frame.data);
        } else {
          pending.reject(
            new RemotePimError(
              frame.indeterminate ? "NODE_PIM_TIMEOUT" : "NODE_PIM_ERROR",
              frame.error || `Remote PIM call '${pending.method}' failed on node '${conn.nodeId}'.`,
              { nodeId: conn.nodeId, method: pending.method, indeterminate: frame.indeterminate },
            ),
          );
        }
        return;
      }

      case "node.steer_ack": {
        const pending = this.pendingSteers.get(frame.requestId);
        if (!pending || pending.nodeId !== conn.nodeId || pending.taskId !== frame.taskId) return;
        pending.settle({
          accepted: frame.accepted,
          ...(frame.truncated !== undefined ? { truncated: frame.truncated } : {}),
          ...(frame.stopReason !== undefined ? { stopReason: frame.stopReason } : {}),
        });
        return;
      }

      case "node.cancel_ack": {
        if (frame.cancelled) {
          conn.activeTaskIds.delete(frame.taskId);
        }
        return;
      }
    }
  }

  public detachSocket(connectionId: string, reason = "Remote node disconnected."): void {
    const conn = this.connections.get(connectionId);
    if (!conn) return;
    conn.closed = true;
    this.connections.delete(connectionId);

    const nodeId = conn.nodeId;
    if (!nodeId) return;

    const isActive = this.activeConnIdByNodeId.get(nodeId) === connectionId;
    const safeReason = sanitizeNodeMetadataText(reason, 240) ?? "Remote node disconnected.";
    if (isActive) {
      this.activeConnIdByNodeId.delete(nodeId);
      this.failPendingForConnection(connectionId, nodeId, safeReason, true);
      this.db.appendAuditEvent({
        eventType: "node.offline",
        actor: "system",
        dataClass: "public",
        payload: { nodeId, reason: safeReason },
      });
      for (const listener of this.listeners) {
        try {
          listener.onNodeOffline?.(nodeId, safeReason);
        } catch {
          // Subscriber failures never prevent cleanup.
        }
      }
    } else {
      this.failPendingForConnection(connectionId, nodeId, safeReason, false);
    }
  }

  private closeAndDetach(conn: LiveConnection, code: number, reason: string): void {
    try {
      conn.socket.close?.(code, reason);
    } catch {
      // Socket already closed.
    }
    this.detachSocket(conn.connectionId, reason);
  }

  private cancelOrphanedReportedTasks(
    conn: LiveConnection,
    nodeId: string,
    reportedTaskIds: Iterable<string>,
  ): void {
    for (const reportedTaskId of reportedTaskIds) {
      const pending = this.pendingTasks.get(reportedTaskId);
      if (!pending || pending.nodeId !== nodeId) {
        conn.activeTaskIds.delete(reportedTaskId);
        this.sendFrame(conn.socket, {
          type: "hub.task_cancel",
          taskId: reportedTaskId,
          reason: "Orphaned task after Hub restart or disconnect",
        });
      }
    }
  }

  private reconcileSupersededConnection(
    oldConnId: string,
    newConnId: string,
    nodeId: string,
    reportedActiveTaskIds: ReadonlySet<string>,
  ): void {
    for (const pending of Array.from(this.pendingTasks.values())) {
      if (pending.connectionId !== oldConnId) continue;
      if (reportedActiveTaskIds.has(pending.taskId)) {
        pending.connectionId = newConnId;
      } else {
        pending.settle({
          ok: false,
          outputText: "",
          aborted: false,
          disconnected: true,
          error: "Remote node reconnected without previous in-flight task.",
          nodeId,
        });
      }
    }
    for (const steer of Array.from(this.pendingSteers.values())) {
      if (steer.connectionId === oldConnId) {
        steer.settle({ accepted: false });
      }
    }
    for (const pim of Array.from(this.pendingPimCalls.values())) {
      if (pim.connectionId === oldConnId) {
        pim.reject(
          new RemotePimError("NODE_PIM_DISCONNECTED", `Remote Mac node '${nodeId}' reconnected during PIM call '${pim.method}'.`, {
            nodeId,
            method: pim.method,
            indeterminate: true,
          }),
        );
      }
    }
  }

  private failPendingForConnection(connectionId: string, nodeId: string, reason: string, matchAllNodePending: boolean): void {
    for (const pending of Array.from(this.pendingTasks.values())) {
      if (pending.connectionId === connectionId || (matchAllNodePending && pending.nodeId === nodeId)) {
        pending.settle({
          ok: false,
          outputText: "",
          aborted: false,
          disconnected: true,
          error: "Remote node disconnected.",
          nodeId,
        });
      }
    }
    for (const steer of Array.from(this.pendingSteers.values())) {
      if (steer.connectionId === connectionId || (matchAllNodePending && steer.nodeId === nodeId)) {
        steer.settle({ accepted: false });
      }
    }
    for (const pim of Array.from(this.pendingPimCalls.values())) {
      if (pim.connectionId === connectionId || (matchAllNodePending && pim.nodeId === nodeId)) {
        pim.reject(
          new RemotePimError("NODE_PIM_DISCONNECTED", `Remote Mac node '${nodeId}' disconnected (${reason}).`, {
            nodeId,
            method: pim.method,
            indeterminate: true,
          }),
        );
      }
    }
  }

  /** Disconnects nodes whose last heartbeat exceeded `staleTimeoutMs`. Performs ZERO disk writes on no-op. */
  public reapStaleNodes(now: Date = this.now()): string[] {
    const nowMs = now.getTime();
    const reaped: string[] = [];

    for (const [nodeId, connId] of Array.from(this.activeConnIdByNodeId.entries())) {
      const conn = this.connections.get(connId);
      if (!conn) {
        this.activeConnIdByNodeId.delete(nodeId);
        reaped.push(nodeId);
        continue;
      }
      if (nowMs - conn.lastSeenAtMs > this.staleTimeoutMs) {
        reaped.push(nodeId);
        this.closeAndDetach(conn, 4002, "Heartbeat timeout");
      }
    }

    // Also reap unauthenticated / un-greeted sockets that stayed silent past staleTimeoutMs.
    for (const conn of Array.from(this.connections.values())) {
      if (conn.nodeId === null && nowMs - conn.lastSeenAtMs > this.staleTimeoutMs) {
        this.closeAndDetach(conn, 4002, "Handshake timeout");
      }
    }

    return reaped;
  }

  public listNodes(options?: { localCapabilities?: DeviceNodeCapabilities }): DeviceNodeView[] {
    const localView = this.buildLocalView(options?.localCapabilities);
    const registry = this.loadRegistry();
    const remotes = Object.values(registry.nodes)
      .filter((rec) => rec.nodeId !== "local")
      .map((rec) => this.buildRemoteView(rec))
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.nodeId.localeCompare(b.nodeId);
      });
    return [localView, ...remotes];
  }

  public getNode(nodeId: string): DeviceNodeView | null {
    const trimmed = nodeId.trim();
    if (!trimmed) return null;
    if (trimmed === "local") return this.buildLocalView();
    const registry = this.loadRegistry();
    const rec = registry.nodes[trimmed];
    return rec ? this.buildRemoteView(rec) : null;
  }

  public isNodeOnline(nodeId: string): boolean {
    const trimmed = nodeId.trim();
    if (trimmed === "local") return true;
    const connId = this.activeConnIdByNodeId.get(trimmed);
    if (!connId) return false;
    const conn = this.connections.get(connId);
    return Boolean(conn && !conn.closed);
  }

  public hasOnlineMacPimNode(): boolean {
    return this.selectMacPimNode() !== null;
  }

  private remoteHasReadyAgent(node: DeviceNodeView, agentId?: AcpAgentPresetId | null): boolean {
    if (!agentId) return true;
    return node.capabilities.acpAgents.some(
      (cap) => cap.agentId === agentId && cap.available && cap.authenticated,
    );
  }

  /** Resolves the execution target node under `local` / `pinned_node` / `any_online` policies. */
  public resolveTargetNode(params: {
    nodeId?: string | null;
    nodePolicy?: NodeExecutionPolicy;
    agentId?: AcpAgentPresetId | null;
    localHasAgent?: (agentId: AcpAgentPresetId) => boolean;
    allowLocal?: boolean;
  }): NodeRouteResolution {
    const requestedNodeId = params.nodeId?.trim() || null;
    const policy: NodeExecutionPolicy = params.nodePolicy ?? (requestedNodeId && requestedNodeId !== "local" ? "pinned_node" : "local");
    const agentId = params.agentId ?? null;

    if (policy === "local" && (!requestedNodeId || requestedNodeId === "local")) {
      return { status: "ready", targetNodeId: "local", isLocal: true };
    }

    if (policy === "pinned_node" || (policy !== "any_online" && requestedNodeId && requestedNodeId !== "local")) {
      if (!requestedNodeId) {
        return { status: "unavailable", targetNodeId: "unknown", reason: "nodePolicy 'pinned_node' requires a target nodeId." };
      }
      if (requestedNodeId.toLowerCase() === "local") {
        return { status: "ready", targetNodeId: "local", isLocal: true };
      }
      const idCheck = validateRemoteNodeId(requestedNodeId);
      if (!idCheck.ok) {
        return { status: "unavailable", targetNodeId: requestedNodeId, reason: idCheck.error };
      }
      const node = this.getNode(idCheck.nodeId);
      if (node && (node.revoked || !node.enabled)) {
        return { status: "unavailable", targetNodeId: node.nodeId, reason: `Remote node '${node.nodeId}' is revoked or disabled.` };
      }
      if (!node || !node.online) {
        return { status: "offline", targetNodeId: idCheck.nodeId, reason: `Remote node '${idCheck.nodeId}' is currently offline.` };
      }
      if (agentId && !this.remoteHasReadyAgent(node, agentId)) {
        return {
          status: "unavailable",
          targetNodeId: node.nodeId,
          reason: `Online node '${node.nodeId}' does not have ready ACP agent '${agentId}'.`,
        };
      }
      return { status: "ready", targetNodeId: node.nodeId, isLocal: false };
    }

    // policy === "any_online"
    const allowLocal = params.allowLocal !== false;
    const localCapable = allowLocal && (!agentId || (params.localHasAgent ? params.localHasAgent(agentId) === true : false));
    if (requestedNodeId) {
      if (requestedNodeId.toLowerCase() === "local") {
        if (localCapable) {
          return { status: "ready", targetNodeId: "local", isLocal: true };
        }
      } else {
        const preferred = this.getNode(requestedNodeId);
        if (preferred && preferred.online && preferred.enabled && !preferred.revoked && this.remoteHasReadyAgent(preferred, agentId)) {
          return { status: "ready", targetNodeId: preferred.nodeId, isLocal: false };
        }
      }
    }

    const candidates: Array<{ nodeId: string; isLocal: boolean; activeTaskCount: number }> = [];
    if (localCapable) {
      candidates.push({ nodeId: "local", isLocal: true, activeTaskCount: 0 });
    }
    for (const node of this.listNodes()) {
      if (node.isLocal || !node.online || !node.enabled || node.revoked) continue;
      if (!this.remoteHasReadyAgent(node, agentId)) continue;
      candidates.push({ nodeId: node.nodeId, isLocal: false, activeTaskCount: node.activeTaskCount });
    }

    if (candidates.length === 0) {
      return {
        status: "offline",
        targetNodeId: requestedNodeId || "any_online",
        reason: agentId
          ? `No online device node currently has ready ACP agent '${agentId}'.`
          : "No online device node is currently available.",
      };
    }

    candidates.sort((a, b) => {
      if (a.activeTaskCount !== b.activeTaskCount) return a.activeTaskCount - b.activeTaskCount;
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      return a.nodeId.localeCompare(b.nodeId);
    });

    const chosen = candidates[0]!;
    return { status: "ready", targetNodeId: chosen.nodeId, isLocal: chosen.isLocal };
  }

  /** Dispatches an execution task to a connected remote node with V05 restricted data guard and clean settlement. */
  public async dispatchTask(
    nodeId: string,
    dispatch: Omit<HubTaskDispatchPayload, "taskId"> & { taskId: string },
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      allowRestrictedRemote?: boolean;
      onEvent?: (ev: NodeTaskEventPayload) => void;
    },
  ): Promise<RemoteTaskDispatchOutcome> {
    if (dispatch.dataClass === "restricted" && options?.allowRestrictedRemote !== true) {
      return {
        ok: false,
        outputText: "",
        aborted: false,
        disconnected: false,
        error: "Restricted data cannot be dispatched to a remote device node without explicit authorization (V05).",
        nodeId,
      };
    }

    if (options?.signal?.aborted) {
      return {
        ok: false,
        outputText: "",
        aborted: true,
        disconnected: false,
        error: "Task aborted before remote dispatch.",
        nodeId,
      };
    }

    const connId = this.activeConnIdByNodeId.get(nodeId);
    const conn = connId ? this.connections.get(connId) : undefined;
    if (!conn || conn.closed) {
      return {
        ok: false,
        outputText: "",
        aborted: false,
        disconnected: true,
        error: `Remote node '${nodeId}' is offline.`,
        nodeId,
      };
    }

    if (this.pendingTasks.has(dispatch.taskId)) {
      return {
        ok: false,
        outputText: "",
        aborted: false,
        disconnected: false,
        error: `Task '${dispatch.taskId}' is already active.`,
        nodeId,
      };
    }

    const timeoutMs = Math.max(
      100,
      Math.trunc(options?.timeoutMs ?? (dispatch.timeoutSec ? dispatch.timeoutSec * 1000 : this.defaultTaskTimeoutMs)),
    );

    return new Promise<RemoteTaskDispatchOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const onAbort = () => {
        const liveId = this.activeConnIdByNodeId.get(nodeId);
        const liveConn = liveId ? this.connections.get(liveId) : undefined;
        if (liveConn && !liveConn.closed) {
          this.sendFrame(liveConn.socket, { type: "hub.task_cancel", taskId: dispatch.taskId, reason: "Aborted by signal" });
        }
        settle({
          ok: false,
          outputText: "",
          aborted: true,
          disconnected: false,
          error: "Task aborted.",
          nodeId,
        });
      };

      const settle = (outcome: RemoteTaskDispatchOutcome) => {
        if (settled) return;
        settled = true;
        this.pendingTasks.delete(dispatch.taskId);
        conn.activeTaskIds.delete(dispatch.taskId);
        const liveId = this.activeConnIdByNodeId.get(nodeId);
        const liveConn = liveId ? this.connections.get(liveId) : undefined;
        liveConn?.activeTaskIds.delete(dispatch.taskId);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        options?.signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };

      timer = setTimeout(() => {
        const liveId = this.activeConnIdByNodeId.get(nodeId);
        const liveConn = liveId ? this.connections.get(liveId) : undefined;
        if (liveConn && !liveConn.closed) {
          this.sendFrame(liveConn.socket, { type: "hub.task_cancel", taskId: dispatch.taskId, reason: "Execution timeout" });
        }
        settle({
          ok: false,
          outputText: "",
          aborted: false,
          disconnected: false,
          error: `Remote task '${dispatch.taskId}' timed out after ${timeoutMs}ms on node '${nodeId}'.`,
          nodeId,
        });
      }, timeoutMs);
      timer.unref?.();

      options?.signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingTasks.set(dispatch.taskId, {
        taskId: dispatch.taskId,
        nodeId,
        connectionId: conn.connectionId,
        onEvent: options?.onEvent,
        settle,
      });
      conn.activeTaskIds.add(dispatch.taskId);

      const sent = this.sendFrame(conn.socket, {
        type: "hub.task_dispatch",
        ...dispatch,
      });
      if (!sent) {
        this.detachSocket(conn.connectionId, "Failed to send hub.task_dispatch");
        settle({
          ok: false,
          outputText: "",
          aborted: false,
          disconnected: true,
          error: "Remote node disconnected.",
          nodeId,
        });
      }
    });
  }

  /** Sends a live steer note to an active remote task and awaits the node's real `node.steer_ack`. */
  public async steerTask(
    taskId: string,
    note: string,
    timeoutMs = this.defaultSteerTimeoutMs,
  ): Promise<{ accepted: boolean; truncated?: boolean; stopReason?: string }> {
    const trimmed = note.trim();
    if (!trimmed) return { accepted: false };
    const pendingTask = this.pendingTasks.get(taskId);
    if (!pendingTask) return { accepted: false };

    const connId = this.activeConnIdByNodeId.get(pendingTask.nodeId);
    const conn = connId ? this.connections.get(connId) : undefined;
    if (!conn || conn.closed) return { accepted: false };

    const requestId = `steer_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const boundedTimeout = Math.max(100, Math.trunc(timeoutMs));

    return new Promise<{ accepted: boolean; truncated?: boolean; stopReason?: string }>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const settle = (result: { accepted: boolean; truncated?: boolean; stopReason?: string }) => {
        if (settled) return;
        settled = true;
        this.pendingSteers.delete(requestId);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(result);
      };

      timer = setTimeout(() => {
        settle({ accepted: false });
      }, boundedTimeout);
      timer.unref?.();

      this.pendingSteers.set(requestId, {
        requestId,
        taskId,
        nodeId: pendingTask.nodeId,
        connectionId: conn.connectionId,
        settle,
      });

      const sent = this.sendFrame(conn.socket, {
        type: "hub.task_steer",
        requestId,
        taskId,
        note: trimmed,
      });
      if (!sent) {
        settle({ accepted: false });
      }
    });
  }

  /** Cancels an active remote task, notifies the node, and cleanly resolves the pending dispatch promise. */
  public cancelTask(taskId: string, reason = "Cancelled by hub"): boolean {
    const pending = this.pendingTasks.get(taskId);
    if (!pending) return false;
    const connId = this.activeConnIdByNodeId.get(pending.nodeId);
    const conn = connId ? this.connections.get(connId) : undefined;
    if (conn && !conn.closed) {
      this.sendFrame(conn.socket, { type: "hub.task_cancel", taskId, reason });
    }
    pending.settle({
      ok: false,
      outputText: "",
      aborted: true,
      disconnected: false,
      error: reason,
      nodeId: pending.nodeId,
    });
    return true;
  }

  private selectMacPimNode(preferredNodeId?: string): { node: DeviceNodeView; conn: LiveConnection } | null {
    if (preferredNodeId?.trim()) {
      const target = this.getNode(preferredNodeId.trim());
      if (target && !target.isLocal && target.online && target.enabled && !target.revoked && target.platform === "macos" && target.capabilities.pim) {
        const connId = this.activeConnIdByNodeId.get(target.nodeId);
        const conn = connId ? this.connections.get(connId) : undefined;
        if (conn && !conn.closed) return { node: target, conn };
      }
    }

    const candidates = this.listNodes()
      .filter((n) => !n.isLocal && n.online && n.enabled && !n.revoked && n.platform === "macos" && n.capabilities.pim)
      .sort((a, b) => {
        if (a.activeTaskCount !== b.activeTaskCount) return a.activeTaskCount - b.activeTaskCount;
        return a.nodeId.localeCompare(b.nodeId);
      });

    for (const node of candidates) {
      const connId = this.activeConnIdByNodeId.get(node.nodeId);
      const conn = connId ? this.connections.get(connId) : undefined;
      if (conn && !conn.closed) return { node, conn };
    }
    return null;
  }

  /** Invokes a PIM method on an online macOS `alcor-node` with typed offline/disconnect/timeout errors. */
  public async callPimOnMacNode<T>(
    method: DeviceNodePimMethod,
    params: Record<string, unknown>,
    options?: { preferredNodeId?: string; timeoutMs?: number },
  ): Promise<T> {
    const selected = this.selectMacPimNode(options?.preferredNodeId);
    if (!selected) {
      throw new RemotePimError("NODE_PIM_OFFLINE", "No online macOS node with PIM capability available.", { method });
    }

    const { node, conn } = selected;
    const requestId = `pim_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const timeoutMs = Math.max(100, Math.trunc(options?.timeoutMs ?? this.defaultPimTimeoutMs));

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        this.pendingPimCalls.delete(requestId);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };

      const finishResolve = (data: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(data as T);
      };

      const finishReject = (err: RemotePimError) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      timer = setTimeout(() => {
        finishReject(
          new RemotePimError("NODE_PIM_TIMEOUT", `Remote PIM call '${method}' on node '${node.nodeId}' timed out after ${timeoutMs}ms.`, {
            nodeId: node.nodeId,
            method,
            indeterminate: true,
          }),
        );
      }, timeoutMs);
      timer.unref?.();

      this.pendingPimCalls.set(requestId, {
        requestId,
        method,
        nodeId: node.nodeId,
        connectionId: conn.connectionId,
        resolve: finishResolve,
        reject: finishReject,
      });

      const sent = this.sendFrame(conn.socket, {
        type: "hub.pim_request",
        requestId,
        method,
        params,
      });
      if (!sent) {
        this.detachSocket(conn.connectionId, "Failed to send hub.pim_request");
        finishReject(
          new RemotePimError("NODE_PIM_DISCONNECTED", `Failed to send PIM call '${method}' to node '${node.nodeId}'.`, {
            nodeId: node.nodeId,
            method,
            indeterminate: true,
          }),
        );
      }
    });
  }

  public subscribe(listener: DeviceNodeHubListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(event: "onNodeOnline" | "onNodeUpdated", view: DeviceNodeView): void {
    for (const listener of this.listeners) {
      try {
        listener[event]?.(view);
      } catch {
        // Subscriber errors never affect hub state.
      }
    }
  }

  /**
   * Renders a compact, cache-safe dynamic block describing registered remote nodes.
   * Returns `""` when 0 remote nodes are registered so single-host prompts stay 100% unchanged.
   */
  public renderNodesForPrompt(options?: { maxChars?: number }): string {
    const remotes = this.listNodes().filter((n) => !n.isLocal && !n.revoked);
    if (remotes.length === 0) return "";

    const maxChars = Math.max(120, Math.trunc(options?.maxChars ?? 900));
    const header = "[DEVICE NODES]";
    const footer = "[/DEVICE NODES]";
    const lines: string[] = [header];

    for (const node of remotes) {
      const status = node.online ? "online" : "offline";
      const agents = node.capabilities.acpAgents
        .map((a) => `${a.agentId}${a.available && a.authenticated ? "(ready)" : "(unready)"}`)
        .join(", ");
      const safeLabel = sanitizeNodeMetadataText(node.label, 48) ?? node.nodeId;
      const line = `- ${node.nodeId} (${safeLabel}, ${node.platform}, ${status}) | acp: ${agents || "none"} | pim: ${node.capabilities.pim ? "yes" : "no"} | active_tasks: ${node.activeTaskCount}`;
      const candidate = [...lines, line, footer].join("\n");
      if (candidate.length > maxChars) {
        if (lines.length === 1) {
          const budget = Math.max(20, maxChars - header.length - footer.length - 4);
          lines.push(`${line.slice(0, budget)}…`);
        } else {
          lines.push("…");
        }
        break;
      }
      lines.push(line);
    }

    lines.push(footer);
    return lines.join("\n");
  }

  /** Closes all live node sockets and settles all pending RPCs cleanly on shutdown. */
  public dispose(): void {
    for (const conn of Array.from(this.connections.values())) {
      this.closeAndDetach(conn, 1001, "Hub shutting down");
    }
    this.connections.clear();
    this.activeConnIdByNodeId.clear();
    this.listeners.clear();
  }
}
