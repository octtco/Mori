import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import type { DevicePlatform, StoredDataClass, WorkHandoffContext } from "../../types.ts";
import type { ExternalExecutorUsage } from "../extensions/types.ts";
import { redactSecretString } from "../observability/redaction.ts";
import { ALL_ACP_AGENT_IDS, VALID_ACP_AGENT_IDS } from "../policy/acp_registry.ts";
import type { AcpAgentPresetId } from "../contracts/acp.ts";

export const ALCOR_NODE_PROTOCOL_VERSION = 1;
export const MAX_NODE_FRAME_BYTES = 4 * 1024 * 1024;
export const DEFAULT_NODE_HEARTBEAT_INTERVAL_MS = 20_000;
export const DEFAULT_NODE_STALE_TIMEOUT_MS = 65_000;

export const VALID_DEVICE_PLATFORMS: ReadonlySet<DevicePlatform> = new Set<DevicePlatform>([
  "macos",
  "ios",
  "ipados",
  "watchos",
  "linux",
  "web",
  "cli",
  "unknown",
]);

export type DeviceNodePimMethod =
  | "listUpcomingEvents"
  | "createCalendarEvent"
  | "listAgentInboxReminders"
  | "upsertAgentInboxReminder"
  | "completeAgentInboxReminder"
  | "findAgentInboxByTag";

export const VALID_DEVICE_NODE_PIM_METHODS: ReadonlySet<DeviceNodePimMethod> = new Set<DeviceNodePimMethod>([
  "listUpcomingEvents",
  "createCalendarEvent",
  "listAgentInboxReminders",
  "upsertAgentInboxReminder",
  "completeAgentInboxReminder",
  "findAgentInboxByTag",
]);

export interface DeviceNodeAcpCapability {
  agentId: AcpAgentPresetId;
  available: boolean;
  authenticated: boolean;
  version: string | null;
  binaryPath?: string | null;
  detail?: string;
}

export interface DeviceNodeCapabilities {
  acpAgents: DeviceNodeAcpCapability[];
  pim: boolean;
  worktree: boolean;
  workspaceRoot?: string | null;
}

export interface NodeHelloPayload {
  protocolVersion: number;
  nodeId: string;
  label?: string;
  platform: DevicePlatform;
  hostname?: string | null;
  nodeVersion?: string | null;
  capabilities: DeviceNodeCapabilities;
  activeTaskIds?: string[];
}

export interface NodeHelloFrame extends NodeHelloPayload {
  type: "node.hello";
}

export interface NodeHeartbeatFrame {
  type: "node.heartbeat";
  ts: string;
  activeTaskIds?: string[];
  capabilities?: DeviceNodeCapabilities;
}

export interface NodeTaskEventPayload {
  taskId: string;
  attemptId?: string;
  textDelta?: string;
  thoughtDelta?: string;
  toolName?: string;
  toolSummary?: string;
  stepState?: string;
  conversationId?: string;
}

export interface NodeTaskEventFrame extends NodeTaskEventPayload {
  type: "node.task_event";
}

export interface NodeTaskResultPayload {
  taskId: string;
  attemptId?: string;
  nodeId?: string;
  ok: boolean;
  outputText: string;
  aborted: boolean;
  error?: string;
  stopReason?: string;
  agentId?: AcpAgentPresetId | null;
  externalConversationId?: string | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  headSha?: string | null;
  changedFiles?: string[];
  diffSummary?: string;
  externalUsage?: ExternalExecutorUsage;
}

export interface NodeTaskResultFrame extends NodeTaskResultPayload {
  type: "node.task_result";
}

export interface NodePimResultPayload {
  requestId: string;
  ok: boolean;
  data?: unknown;
  error?: string;
  indeterminate?: boolean;
}

export interface NodePimResultFrame extends NodePimResultPayload {
  type: "node.pim_result";
}

export interface NodeCancelAckFrame {
  type: "node.cancel_ack";
  taskId: string;
  cancelled: boolean;
  reason?: string;
}

export interface NodeSteerAckFrame {
  type: "node.steer_ack";
  requestId: string;
  taskId: string;
  accepted: boolean;
  truncated?: boolean;
  stopReason?: string;
  error?: string;
}

export type NodeToHubFrame =
  | NodeHelloFrame
  | NodeHeartbeatFrame
  | NodeTaskEventFrame
  | NodeTaskResultFrame
  | NodePimResultFrame
  | NodeCancelAckFrame
  | NodeSteerAckFrame;

export interface HubWelcomeFrame {
  type: "hub.welcome";
  protocolVersion: number;
  hubDeviceId: string;
  nodeId: string;
  heartbeatIntervalMs: number;
  staleTimeoutMs: number;
  serverTime: string;
}

export interface HubErrorFrame {
  type: "hub.error";
  code: string;
  error: string;
  fatal: boolean;
}

export interface HubHeartbeatAckFrame {
  type: "hub.heartbeat_ack";
  ts: string;
  serverTime: string;
}

export interface HubTaskDispatchPayload {
  taskId: string;
  workSessionId: string;
  attemptId?: string;
  title?: string;
  prompt: string;
  dataClass: StoredDataClass;
  allowRestrictedModelEgress?: boolean;
  agentId?: AcpAgentPresetId;
  cwd?: string;
  externalConversationId?: string | null;
  worktreePath?: string | null;
  handoffContext?: WorkHandoffContext | null;
  timeoutSec?: number;
}

export interface HubTaskDispatchFrame extends HubTaskDispatchPayload {
  type: "hub.task_dispatch";
}

export interface HubTaskSteerFrame {
  type: "hub.task_steer";
  requestId: string;
  taskId: string;
  note: string;
}

export interface HubTaskCancelFrame {
  type: "hub.task_cancel";
  taskId: string;
  reason?: string;
}

export interface HubPimRequestFrame {
  type: "hub.pim_request";
  requestId: string;
  method: DeviceNodePimMethod;
  params: Record<string, unknown>;
}

export type HubToNodeFrame =
  | HubWelcomeFrame
  | HubErrorFrame
  | HubHeartbeatAckFrame
  | HubTaskDispatchFrame
  | HubTaskSteerFrame
  | HubTaskCancelFrame
  | HubPimRequestFrame;

const REMOTE_NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const NODE_TOKEN_RE = /\balcor_node_[0-9a-fA-F]{16,}\b/g;
const VALID_STORED_DATA_CLASSES = new Set<StoredDataClass>(["public", "personal", "restricted"]);
const MAX_ACTIVE_TASK_IDS = 64;
const MAX_CHANGED_FILES = 200;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Redacts inline secrets, Alcor node tokens, and control characters from single-line metadata strings. */
export function sanitizeNodeMetadataText(raw: unknown, maxChars: number): string | null {
  if (typeof raw !== "string") return null;
  const flattened = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (!flattened) return null;
  let cleaned = flattened.replace(NODE_TOKEN_RE, "[REDACTED:NODE_TOKEN]");
  cleaned = redactSecretString(cleaned).value;
  if (detectInlineSecretPattern([cleaned])) {
    cleaned = "[REDACTED:SECRET]";
  }
  const clipped = cleaned.slice(0, maxChars).trim();
  return clipped || null;
}

function sanitizeNodeErrorText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  let cleaned = raw.slice(0, maxChars).replace(NODE_TOKEN_RE, "[REDACTED:NODE_TOKEN]");
  cleaned = redactSecretString(cleaned).value;
  if (detectInlineSecretPattern([cleaned])) {
    cleaned = "[REDACTED:SECRET]";
  }
  return cleaned;
}

/** Validates a remote node identifier and strictly forbids hijacking `"local"` (case-insensitive). */
export function validateRemoteNodeId(raw: unknown): { ok: true; nodeId: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "nodeId must be a non-empty string." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "nodeId must not be empty." };
  }
  if (trimmed.toLowerCase() === "local") {
    return { ok: false, error: "nodeId 'local' is reserved for the local host and cannot be used by remote nodes." };
  }
  if (!REMOTE_NODE_ID_RE.test(trimmed)) {
    return {
      ok: false,
      error: "nodeId must start with an alphanumeric character and contain only letters, digits, '.', '_', or '-' (1-80 chars).",
    };
  }
  return { ok: true, nodeId: trimmed };
}

/** Sanitizes reported node capabilities, filtering valid ACP agent presets and stripping any inline secrets. */
export function sanitizeNodeCapabilities(raw: unknown): DeviceNodeCapabilities {
  if (!isPlainRecord(raw)) {
    return { acpAgents: [], pim: false, worktree: false, workspaceRoot: null };
  }

  const acpAgents: DeviceNodeAcpCapability[] = [];
  const seen = new Set<AcpAgentPresetId>();
  const rawAgents = Array.isArray(raw.acpAgents) ? raw.acpAgents : [];
  const maxAgents = ALL_ACP_AGENT_IDS.length;

  for (const item of rawAgents) {
    if (acpAgents.length >= maxAgents) break;
    if (!isPlainRecord(item)) continue;
    const rawAgentId = typeof item.agentId === "string" ? item.agentId.trim() : "";
    if (!VALID_ACP_AGENT_IDS.has(rawAgentId as AcpAgentPresetId)) continue;
    const agentId = rawAgentId as AcpAgentPresetId;
    if (seen.has(agentId)) continue;
    seen.add(agentId);

    const version = sanitizeNodeMetadataText(item.version, 120);
    const binaryPath = sanitizeNodeMetadataText(item.binaryPath, 260);
    const detail = sanitizeNodeMetadataText(item.detail, 300);

    acpAgents.push({
      agentId,
      available: item.available === true,
      authenticated: item.authenticated === true,
      version,
      ...(item.binaryPath !== undefined ? { binaryPath } : {}),
      ...(detail ? { detail } : {}),
    });
  }

  const workspaceRoot = sanitizeNodeMetadataText(raw.workspaceRoot, 300);

  return {
    acpAgents,
    pim: raw.pim === true,
    worktree: raw.worktree === true,
    ...(raw.workspaceRoot !== undefined ? { workspaceRoot } : {}),
  };
}

function parseBoundedIdArray(raw: unknown, maxLen: number, maxItemChars: number): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= maxLen) break;
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxItemChars);
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function parseExternalUsage(raw: unknown): ExternalExecutorUsage | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);
  return {
    inputTokens: num(raw.inputTokens),
    outputTokens: num(raw.outputTokens),
    thinkingTokens: num(raw.thinkingTokens),
    cacheReadTokens: num(raw.cacheReadTokens),
    totalTokens: num(raw.totalTokens),
  };
}

function parseOptionalString(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  return raw.slice(0, maxChars);
}

function parseNonEmptyId(raw: unknown, maxChars = 128): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxChars) return null;
  return trimmed;
}

function parseRawFrameObject(raw: string): { ok: true; obj: Record<string, unknown> } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "Frame payload must be a UTF-8 string." };
  }
  const byteLen = Buffer.byteLength(raw, "utf8");
  if (byteLen > MAX_NODE_FRAME_BYTES) {
    return { ok: false, error: `Frame exceeds maximum allowed size of ${MAX_NODE_FRAME_BYTES} bytes.` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Frame is not valid JSON." };
  }
  if (!isPlainRecord(parsed) || typeof parsed.type !== "string") {
    return { ok: false, error: "Frame must be a JSON object with a string 'type' field." };
  }
  return { ok: true, obj: parsed };
}

/** Parses and strictly validates an inbound frame sent from a remote `alcor-node` to the Hub. */
export function parseNodeToHubFrame(raw: string): { ok: true; frame: NodeToHubFrame } | { ok: false; error: string } {
  const base = parseRawFrameObject(raw);
  if (!base.ok) return base;
  const obj = base.obj;

  switch (obj.type) {
    case "node.hello": {
      if (typeof obj.protocolVersion !== "number" || !Number.isInteger(obj.protocolVersion) || obj.protocolVersion < 1) {
        return { ok: false, error: "node.hello requires a positive integer protocolVersion." };
      }
      const idCheck = validateRemoteNodeId(obj.nodeId);
      if (!idCheck.ok) return { ok: false, error: idCheck.error };
      const platform = typeof obj.platform === "string" && VALID_DEVICE_PLATFORMS.has(obj.platform as DevicePlatform)
        ? (obj.platform as DevicePlatform)
        : null;
      if (!platform) {
        return { ok: false, error: "node.hello requires a valid platform." };
      }
      const label = sanitizeNodeMetadataText(obj.label, 80) ?? undefined;
      const hostname = sanitizeNodeMetadataText(obj.hostname, 120);
      const nodeVersion = sanitizeNodeMetadataText(obj.nodeVersion, 64);
      const activeTaskIds = parseBoundedIdArray(obj.activeTaskIds, MAX_ACTIVE_TASK_IDS, 128);
      return {
        ok: true,
        frame: {
          type: "node.hello",
          protocolVersion: obj.protocolVersion,
          nodeId: idCheck.nodeId,
          ...(label ? { label } : {}),
          platform,
          ...(obj.hostname !== undefined ? { hostname } : {}),
          ...(obj.nodeVersion !== undefined ? { nodeVersion } : {}),
          capabilities: sanitizeNodeCapabilities(obj.capabilities),
          ...(activeTaskIds !== undefined ? { activeTaskIds } : {}),
        },
      };
    }

    case "node.heartbeat": {
      const ts = parseNonEmptyId(obj.ts, 64);
      if (!ts) {
        return { ok: false, error: "node.heartbeat requires a non-empty 'ts' string." };
      }
      const activeTaskIds = parseBoundedIdArray(obj.activeTaskIds, MAX_ACTIVE_TASK_IDS, 128);
      const capabilities = obj.capabilities !== undefined ? sanitizeNodeCapabilities(obj.capabilities) : undefined;
      return {
        ok: true,
        frame: {
          type: "node.heartbeat",
          ts,
          ...(activeTaskIds !== undefined ? { activeTaskIds } : {}),
          ...(capabilities !== undefined ? { capabilities } : {}),
        },
      };
    }

    case "node.task_event": {
      const taskId = parseNonEmptyId(obj.taskId, 128);
      if (!taskId) return { ok: false, error: "node.task_event requires a non-empty 'taskId'." };
      const attemptId = parseNonEmptyId(obj.attemptId, 128) ?? undefined;
      const textDelta = parseOptionalString(obj.textDelta, 64_000);
      const thoughtDelta = parseOptionalString(obj.thoughtDelta, 64_000);
      const toolName = sanitizeNodeMetadataText(obj.toolName, 120) ?? undefined;
      const toolSummary = sanitizeNodeMetadataText(obj.toolSummary, 120) ?? undefined;
      const stepState = sanitizeNodeMetadataText(obj.stepState, 120) ?? undefined;
      const conversationId = parseNonEmptyId(obj.conversationId, 160) ?? undefined;
      return {
        ok: true,
        frame: {
          type: "node.task_event",
          taskId,
          ...(attemptId ? { attemptId } : {}),
          ...(textDelta !== undefined ? { textDelta } : {}),
          ...(thoughtDelta !== undefined ? { thoughtDelta } : {}),
          ...(toolName ? { toolName } : {}),
          ...(toolSummary ? { toolSummary } : {}),
          ...(stepState ? { stepState } : {}),
          ...(conversationId ? { conversationId } : {}),
        },
      };
    }

    case "node.task_result": {
      const taskId = parseNonEmptyId(obj.taskId, 128);
      if (!taskId) return { ok: false, error: "node.task_result requires a non-empty 'taskId'." };
      if (typeof obj.ok !== "boolean") return { ok: false, error: "node.task_result requires boolean 'ok'." };
      if (typeof obj.outputText !== "string") return { ok: false, error: "node.task_result requires string 'outputText'." };
      if (typeof obj.aborted !== "boolean") return { ok: false, error: "node.task_result requires boolean 'aborted'." };

      const attemptId = parseNonEmptyId(obj.attemptId, 128) ?? undefined;
      let nodeId: string | undefined;
      if (obj.nodeId !== undefined) {
        const idCheck = validateRemoteNodeId(obj.nodeId);
        if (!idCheck.ok) return { ok: false, error: `node.task_result invalid nodeId: ${idCheck.error}` };
        nodeId = idCheck.nodeId;
      }
      let agentId: AcpAgentPresetId | null | undefined;
      if (obj.agentId === null) {
        agentId = null;
      } else if (typeof obj.agentId === "string" && VALID_ACP_AGENT_IDS.has(obj.agentId as AcpAgentPresetId)) {
        agentId = obj.agentId as AcpAgentPresetId;
      }
      const error = sanitizeNodeErrorText(obj.error, 4000);
      const stopReason = sanitizeNodeMetadataText(obj.stopReason, 120) ?? undefined;
      const externalConversationId = obj.externalConversationId === null
        ? null
        : (parseNonEmptyId(obj.externalConversationId, 200) ?? undefined);
      const worktreePath = obj.worktreePath === null ? null : (sanitizeNodeMetadataText(obj.worktreePath, 400) ?? undefined);
      const worktreeBranch = obj.worktreeBranch === null ? null : (sanitizeNodeMetadataText(obj.worktreeBranch, 160) ?? undefined);
      const headSha = obj.headSha === null ? null : (sanitizeNodeMetadataText(obj.headSha, 80) ?? undefined);
      const changedFiles = parseBoundedIdArray(obj.changedFiles, MAX_CHANGED_FILES, 300);
      const diffSummary = typeof obj.diffSummary === "string" ? obj.diffSummary.slice(0, 32_000) : undefined;
      const externalUsage = parseExternalUsage(obj.externalUsage);

      return {
        ok: true,
        frame: {
          type: "node.task_result",
          taskId,
          ...(attemptId ? { attemptId } : {}),
          ...(nodeId ? { nodeId } : {}),
          ok: obj.ok,
          outputText: obj.outputText,
          aborted: obj.aborted,
          ...(error !== undefined ? { error } : {}),
          ...(stopReason !== undefined ? { stopReason } : {}),
          ...(agentId !== undefined ? { agentId } : {}),
          ...(externalConversationId !== undefined ? { externalConversationId } : {}),
          ...(worktreePath !== undefined ? { worktreePath } : {}),
          ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
          ...(headSha !== undefined ? { headSha } : {}),
          ...(changedFiles !== undefined ? { changedFiles } : {}),
          ...(diffSummary !== undefined ? { diffSummary } : {}),
          ...(externalUsage !== undefined ? { externalUsage } : {}),
        },
      };
    }

    case "node.pim_result": {
      const requestId = parseNonEmptyId(obj.requestId, 128);
      if (!requestId) return { ok: false, error: "node.pim_result requires a non-empty 'requestId'." };
      if (typeof obj.ok !== "boolean") return { ok: false, error: "node.pim_result requires boolean 'ok'." };
      const error = sanitizeNodeErrorText(obj.error, 2000);
      return {
        ok: true,
        frame: {
          type: "node.pim_result",
          requestId,
          ok: obj.ok,
          ...(obj.data !== undefined ? { data: obj.data } : {}),
          ...(error !== undefined ? { error } : {}),
          ...(typeof obj.indeterminate === "boolean" ? { indeterminate: obj.indeterminate } : {}),
        },
      };
    }

    case "node.cancel_ack": {
      const taskId = parseNonEmptyId(obj.taskId, 128);
      if (!taskId) return { ok: false, error: "node.cancel_ack requires a non-empty 'taskId'." };
      if (typeof obj.cancelled !== "boolean") return { ok: false, error: "node.cancel_ack requires boolean 'cancelled'." };
      const reason = sanitizeNodeMetadataText(obj.reason, 400) ?? undefined;
      return {
        ok: true,
        frame: {
          type: "node.cancel_ack",
          taskId,
          cancelled: obj.cancelled,
          ...(reason ? { reason } : {}),
        },
      };
    }

    case "node.steer_ack": {
      const requestId = parseNonEmptyId(obj.requestId, 128);
      const taskId = parseNonEmptyId(obj.taskId, 128);
      if (!requestId || !taskId) {
        return { ok: false, error: "node.steer_ack requires non-empty 'requestId' and 'taskId'." };
      }
      if (typeof obj.accepted !== "boolean") {
        return { ok: false, error: "node.steer_ack requires boolean 'accepted'." };
      }
      const stopReason = sanitizeNodeMetadataText(obj.stopReason, 120) ?? undefined;
      const error = sanitizeNodeErrorText(obj.error, 1000);
      return {
        ok: true,
        frame: {
          type: "node.steer_ack",
          requestId,
          taskId,
          accepted: obj.accepted,
          ...(typeof obj.truncated === "boolean" ? { truncated: obj.truncated } : {}),
          ...(stopReason ? { stopReason } : {}),
          ...(error ? { error } : {}),
        },
      };
    }

    default:
      return { ok: false, error: `Unsupported node-to-hub frame type '${obj.type}'.` };
  }
}

/** Parses and strictly validates an outbound frame sent from the Hub to a remote `alcor-node`. */
export function parseHubToNodeFrame(raw: string): { ok: true; frame: HubToNodeFrame } | { ok: false; error: string } {
  const base = parseRawFrameObject(raw);
  if (!base.ok) return base;
  const obj = base.obj;

  switch (obj.type) {
    case "hub.welcome": {
      if (typeof obj.protocolVersion !== "number" || !Number.isInteger(obj.protocolVersion) || obj.protocolVersion < 1) {
        return { ok: false, error: "hub.welcome requires a positive integer protocolVersion." };
      }
      const hubDeviceId = parseNonEmptyId(obj.hubDeviceId, 128);
      const idCheck = validateRemoteNodeId(obj.nodeId);
      if (!hubDeviceId) return { ok: false, error: "hub.welcome requires a non-empty hubDeviceId." };
      if (!idCheck.ok) return { ok: false, error: idCheck.error };
      if (typeof obj.heartbeatIntervalMs !== "number" || !Number.isFinite(obj.heartbeatIntervalMs) || obj.heartbeatIntervalMs < 500) {
        return { ok: false, error: "hub.welcome requires valid heartbeatIntervalMs." };
      }
      if (typeof obj.staleTimeoutMs !== "number" || !Number.isFinite(obj.staleTimeoutMs) || obj.staleTimeoutMs < 1000) {
        return { ok: false, error: "hub.welcome requires valid staleTimeoutMs." };
      }
      const serverTime = parseNonEmptyId(obj.serverTime, 64);
      if (!serverTime) return { ok: false, error: "hub.welcome requires a non-empty serverTime." };
      return {
        ok: true,
        frame: {
          type: "hub.welcome",
          protocolVersion: obj.protocolVersion,
          hubDeviceId,
          nodeId: idCheck.nodeId,
          heartbeatIntervalMs: Math.trunc(obj.heartbeatIntervalMs),
          staleTimeoutMs: Math.trunc(obj.staleTimeoutMs),
          serverTime,
        },
      };
    }

    case "hub.error": {
      const code = parseNonEmptyId(obj.code, 80);
      if (!code) return { ok: false, error: "hub.error requires a non-empty 'code'." };
      if (typeof obj.error !== "string" || !obj.error.trim()) {
        return { ok: false, error: "hub.error requires a non-empty 'error' message." };
      }
      if (typeof obj.fatal !== "boolean") return { ok: false, error: "hub.error requires boolean 'fatal'." };
      return {
        ok: true,
        frame: {
          type: "hub.error",
          code,
          error: obj.error.slice(0, 2000),
          fatal: obj.fatal,
        },
      };
    }

    case "hub.heartbeat_ack": {
      const ts = parseNonEmptyId(obj.ts, 64);
      const serverTime = parseNonEmptyId(obj.serverTime, 64);
      if (!ts || !serverTime) return { ok: false, error: "hub.heartbeat_ack requires 'ts' and 'serverTime'." };
      return {
        ok: true,
        frame: {
          type: "hub.heartbeat_ack",
          ts,
          serverTime,
        },
      };
    }

    case "hub.task_dispatch": {
      const taskId = parseNonEmptyId(obj.taskId, 128);
      const workSessionId = parseNonEmptyId(obj.workSessionId, 128);
      if (!taskId || !workSessionId) {
        return { ok: false, error: "hub.task_dispatch requires non-empty 'taskId' and 'workSessionId'." };
      }
      if (typeof obj.prompt !== "string") {
        return { ok: false, error: "hub.task_dispatch requires string 'prompt'." };
      }
      if (typeof obj.dataClass !== "string" || !VALID_STORED_DATA_CLASSES.has(obj.dataClass as StoredDataClass)) {
        return { ok: false, error: "hub.task_dispatch requires valid 'dataClass'." };
      }
      let agentId: AcpAgentPresetId | undefined;
      if (obj.agentId !== undefined) {
        if (typeof obj.agentId !== "string" || !VALID_ACP_AGENT_IDS.has(obj.agentId as AcpAgentPresetId)) {
          return { ok: false, error: "hub.task_dispatch contains unsupported 'agentId'." };
        }
        agentId = obj.agentId as AcpAgentPresetId;
      }
      const attemptId = parseNonEmptyId(obj.attemptId, 128) ?? undefined;
      const title = parseOptionalString(obj.title, 240);
      const cwd = parseOptionalString(obj.cwd, 500);
      const externalConversationId = obj.externalConversationId === null
        ? null
        : (parseNonEmptyId(obj.externalConversationId, 200) ?? undefined);
      const worktreePath = obj.worktreePath === null ? null : (parseOptionalString(obj.worktreePath, 500) ?? undefined);
      const handoffContext = isPlainRecord(obj.handoffContext) ? (obj.handoffContext as unknown as WorkHandoffContext) : (obj.handoffContext === null ? null : undefined);
      const timeoutSec = typeof obj.timeoutSec === "number" && Number.isFinite(obj.timeoutSec) && obj.timeoutSec > 0
        ? Math.trunc(obj.timeoutSec)
        : undefined;

      return {
        ok: true,
        frame: {
          type: "hub.task_dispatch",
          taskId,
          workSessionId,
          ...(attemptId ? { attemptId } : {}),
          ...(title !== undefined ? { title } : {}),
          prompt: obj.prompt,
          dataClass: obj.dataClass as StoredDataClass,
          ...(typeof obj.allowRestrictedModelEgress === "boolean" ? { allowRestrictedModelEgress: obj.allowRestrictedModelEgress } : {}),
          ...(agentId ? { agentId } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(externalConversationId !== undefined ? { externalConversationId } : {}),
          ...(worktreePath !== undefined ? { worktreePath } : {}),
          ...(handoffContext !== undefined ? { handoffContext } : {}),
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        },
      };
    }

    case "hub.task_steer": {
      const requestId = parseNonEmptyId(obj.requestId, 128);
      const taskId = parseNonEmptyId(obj.taskId, 128);
      if (!requestId || !taskId) {
        return { ok: false, error: "hub.task_steer requires non-empty 'requestId' and 'taskId'." };
      }
      if (typeof obj.note !== "string" || !obj.note.trim()) {
        return { ok: false, error: "hub.task_steer requires a non-empty 'note'." };
      }
      return {
        ok: true,
        frame: {
          type: "hub.task_steer",
          requestId,
          taskId,
          note: obj.note.slice(0, 64_000),
        },
      };
    }

    case "hub.task_cancel": {
      const taskId = parseNonEmptyId(obj.taskId, 128);
      if (!taskId) return { ok: false, error: "hub.task_cancel requires a non-empty 'taskId'." };
      const reason = parseOptionalString(obj.reason, 400);
      return {
        ok: true,
        frame: {
          type: "hub.task_cancel",
          taskId,
          ...(reason !== undefined ? { reason } : {}),
        },
      };
    }

    case "hub.pim_request": {
      const requestId = parseNonEmptyId(obj.requestId, 128);
      if (!requestId) return { ok: false, error: "hub.pim_request requires a non-empty 'requestId'." };
      if (typeof obj.method !== "string" || !VALID_DEVICE_NODE_PIM_METHODS.has(obj.method as DeviceNodePimMethod)) {
        return { ok: false, error: `hub.pim_request unsupported method '${String(obj.method)}'.` };
      }
      if (!isPlainRecord(obj.params)) {
        return { ok: false, error: "hub.pim_request requires an object 'params'." };
      }
      return {
        ok: true,
        frame: {
          type: "hub.pim_request",
          requestId,
          method: obj.method as DeviceNodePimMethod,
          params: obj.params,
        },
      };
    }

    default:
      return { ok: false, error: `Unsupported hub-to-node frame type '${obj.type}'.` };
  }
}
