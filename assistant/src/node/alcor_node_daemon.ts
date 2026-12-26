import os from "node:os";
import { IndeterminateSideEffectError } from "../kernel/tool_gateway.ts";
import { DEFAULT_BOT_ID, type DevicePlatform, type SessionRecord } from "../types.ts";
import {
  ALCOR_NODE_PROTOCOL_VERSION,
  DEFAULT_NODE_HEARTBEAT_INTERVAL_MS,
  parseHubToNodeFrame,
  sanitizeNodeCapabilities,
  sanitizeNodeMetadataText,
  validateRemoteNodeId,
  type DeviceNodeAcpCapability,
  type DeviceNodeCapabilities,
  type HubPimRequestFrame,
  type HubTaskDispatchPayload,
  type HubTaskSteerFrame,
  type NodeTaskEventPayload,
  type NodeTaskResultPayload,
  type NodeToHubFrame,
} from "../agent/orchestration/device_node_protocol.ts";
import { AcpExecutor } from "../agent/orchestration/executors/acp_executor.ts";
import { ALL_ACP_AGENT_IDS, probeAcpAgentStatus } from "../agent/orchestration/executors/acp_registry.ts";
import { MacOSPimBackend, type PimBackend } from "../agent/tools/macos_pim.ts";

export interface NodeWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (ev: { code?: number; reason?: string }) => void): void;
  addEventListener(type: "error", listener: (ev: unknown) => void): void;
}

export type NodeWebSocketFactory = (
  url: string,
  options?: { headers?: Record<string, string> },
) => NodeWebSocketLike;

export type NodeSteerResult = boolean | { accepted: boolean; truncated?: boolean; stopReason?: string };

export interface AlcorNodeTaskRunContext {
  signal: AbortSignal;
  emitEvent: (ev: Omit<NodeTaskEventPayload, "taskId" | "attemptId">) => void;
  onSteer: (handler: (note: string) => Promise<NodeSteerResult> | NodeSteerResult) => void;
}

export type AlcorNodeTaskRunner = (
  dispatch: HubTaskDispatchPayload,
  ctx: AlcorNodeTaskRunContext,
) => Promise<Omit<NodeTaskResultPayload, "taskId" | "attemptId" | "nodeId">>;

export interface AlcorNodeDaemonOptions {
  hubUrl: string;
  nodeId: string;
  label?: string;
  token?: string;
  platform?: DevicePlatform;
  workspaceRoot?: string;
  enablePim?: boolean;
  pimBackend?: PimBackend;
  acpExecutor?: AcpExecutor;
  probeAcpCapabilities?: () => DeviceNodeAcpCapability[];
  taskRunner?: AlcorNodeTaskRunner;
  steerHandler?: (taskId: string, note: string) => Promise<NodeSteerResult> | NodeSteerResult;
  heartbeatIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  webSocketFactory?: NodeWebSocketFactory;
  nodeVersion?: string;
  hostname?: string;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface AlcorNodeDaemonState {
  nodeId: string;
  connected: boolean;
  welcomed: boolean;
  activeTaskIds: string[];
  lastWelcomeAt: string | null;
  lastError: string | null;
  stopped: boolean;
  reconnectAttempts: number;
}

interface RunningNodeTask {
  taskId: string;
  workSessionId: string;
  controller: AbortController;
  steerHandler?: (note: string) => Promise<NodeSteerResult> | NodeSteerResult;
  usesAcpExecutor: boolean;
}

type BunWebSocketCtor = new (
  url: string,
  options?: string | string[] | { headers?: Record<string, string> },
) => NodeWebSocketLike;

const WS_OPEN = 1;

function defaultWebSocketFactory(url: string, options?: { headers?: Record<string, string> }): NodeWebSocketLike {
  const Ctor = globalThis.WebSocket as unknown as BunWebSocketCtor;
  if (options?.headers && Object.keys(options.headers).length > 0) {
    return new Ctor(url, { headers: options.headers });
  }
  return new Ctor(url);
}

function detectDefaultPlatform(): DevicePlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "linux") return "linux";
  return "unknown";
}

/** Converts an `http(s)` or `ws(s)` Hub URL into the outbound `/ws/node` endpoint URL (never putting tokens in query params). */
export function buildNodeWebSocketUrl(hubUrl: string, nodeId: string): string {
  const trimmed = hubUrl.trim();
  if (!trimmed) throw new Error("hubUrl is required.");
  const url = new URL(trimmed);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`Unsupported hubUrl protocol '${url.protocol}'; expected http, https, ws, or wss.`);
  }
  const cleanPath = url.pathname.replace(/\/+$/, "");
  if (!cleanPath.endsWith("/ws/node")) {
    url.pathname = `${cleanPath}/ws/node`;
  }
  url.searchParams.set("nodeId", nodeId);
  return url.toString();
}

function defaultProbeAcpCapabilities(): DeviceNodeAcpCapability[] {
  const out: DeviceNodeAcpCapability[] = [];
  for (const agentId of ALL_ACP_AGENT_IDS) {
    if (agentId === "custom") continue;
    const status = probeAcpAgentStatus({ agentId });
    out.push({
      agentId,
      available: status.available,
      authenticated: status.authenticated,
      version: status.version,
      binaryPath: status.binaryPath,
      detail: status.detail,
    });
  }
  return out;
}

function normalizeSteerResult(raw: NodeSteerResult): { accepted: boolean; truncated?: boolean; stopReason?: string } {
  if (typeof raw === "boolean") return { accepted: raw };
  return {
    accepted: raw.accepted === true,
    ...(raw.truncated !== undefined ? { truncated: raw.truncated } : {}),
    ...(raw.stopReason !== undefined ? { stopReason: raw.stopReason } : {}),
  };
}

function buildSyntheticWorkSession(dispatch: HubTaskDispatchPayload, workspaceRoot: string): SessionRecord {
  const nowIso = new Date().toISOString();
  return {
    id: dispatch.workSessionId,
    botId: DEFAULT_BOT_ID,
    kind: "work",
    title: dispatch.title || dispatch.workSessionId,
    status: "active",
    channel: "remote_node",
    dataClass: dispatch.dataClass,
    revision: 1,
    taskRevision: 1,
    taskSpecJson: JSON.stringify({
      goal: dispatch.prompt,
      cwd: dispatch.cwd ?? workspaceRoot,
      acpAgentId: dispatch.agentId ?? null,
      allowRestrictedModelEgress: dispatch.allowRestrictedModelEgress === true,
      externalConversationId: dispatch.externalConversationId ?? null,
      worktreePath: dispatch.worktreePath ?? null,
      handoffContext: dispatch.handoffContext ?? null,
    }),
    lockedSlot: null,
    lockedProvider: null,
    lockedModel: null,
    spaceId: null,
    isPrimary: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Outbound Thin Device Node Daemon (`alcor-node`): maintains a persistent outbound WebSocket
 * connection to a 7×24 Alcor Hub (`/ws/node`), executes dispatched ACP coding tasks locally,
 * supports live steer/cancel, and proxies macOS EventKit Calendar & Reminders calls.
 */
export class AlcorNodeDaemon {
  public readonly nodeId: string;
  private readonly hubUrl: string;
  private readonly label: string;
  private readonly token: string | null;
  private readonly platform: DevicePlatform;
  private readonly workspaceRoot: string;
  private readonly hostname: string;
  private readonly nodeVersion: string;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly wsFactory: NodeWebSocketFactory;
  private readonly probeAcpCapabilitiesFn: () => DeviceNodeAcpCapability[];
  private readonly taskRunner?: AlcorNodeTaskRunner;
  private readonly steerHandler?: (taskId: string, note: string) => Promise<NodeSteerResult> | NodeSteerResult;
  private readonly onLog?: (level: "info" | "warn" | "error", message: string) => void;

  private readonly pimBackend: PimBackend | null;
  private readonly externalAcpExecutor?: AcpExecutor;
  private ownedAcpExecutor: AcpExecutor | null = null;
  private cachedCapabilities: DeviceNodeCapabilities | null = null;

  private ws: NodeWebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connected = false;
  private welcomed = false;
  private stopped = true;
  private fatalStopped = false;
  private lastWelcomeAt: string | null = null;
  private lastError: string | null = null;
  private reconnectAttempts = 0;

  private readonly runningTasks = new Map<string, RunningNodeTask>();
  private readonly welcomeWaiters = new Set<{ resolve: () => void; reject: (err: Error) => void }>();

  constructor(options: AlcorNodeDaemonOptions) {
    const idCheck = validateRemoteNodeId(options.nodeId);
    if (!idCheck.ok) {
      throw new Error(idCheck.error);
    }
    this.nodeId = idCheck.nodeId;
    this.hubUrl = options.hubUrl.trim();
    // Validate hubUrl immediately on construction.
    buildNodeWebSocketUrl(this.hubUrl, this.nodeId);

    this.label = sanitizeNodeMetadataText(options.label, 80) ?? this.nodeId;
    this.token = options.token?.trim() || null;
    this.platform = options.platform ?? detectDefaultPlatform();
    this.workspaceRoot = options.workspaceRoot?.trim() || process.cwd();
    this.hostname = sanitizeNodeMetadataText(options.hostname ?? os.hostname(), 120) ?? "unknown";
    this.nodeVersion = sanitizeNodeMetadataText(options.nodeVersion ?? "0.1.0", 64) ?? "0.1.0";
    this.heartbeatIntervalMs = Math.max(500, Math.trunc(options.heartbeatIntervalMs ?? DEFAULT_NODE_HEARTBEAT_INTERVAL_MS));
    this.reconnectBaseMs = Math.max(50, Math.trunc(options.reconnectBaseMs ?? 1_000));
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, Math.trunc(options.reconnectMaxMs ?? 30_000));
    this.wsFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.probeAcpCapabilitiesFn = options.probeAcpCapabilities ?? defaultProbeAcpCapabilities;
    this.taskRunner = options.taskRunner;
    this.steerHandler = options.steerHandler;
    this.externalAcpExecutor = options.acpExecutor;
    this.onLog = options.onLog;

    const enablePim = options.enablePim !== false
      && (Boolean(options.pimBackend) || (this.platform === "macos" && process.platform === "darwin"));
    this.pimBackend = enablePim ? (options.pimBackend ?? new MacOSPimBackend()) : null;
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.onLog?.(level, message);
  }

  private getCapabilities(refresh = false): DeviceNodeCapabilities {
    if (!this.cachedCapabilities || refresh) {
      let acpAgents: DeviceNodeAcpCapability[] = [];
      try {
        acpAgents = this.probeAcpCapabilitiesFn();
      } catch (err) {
        this.log("warn", `Failed to probe ACP capabilities: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.cachedCapabilities = sanitizeNodeCapabilities({
        acpAgents,
        pim: this.pimBackend !== null,
        worktree: true,
        workspaceRoot: this.workspaceRoot,
      });
    }
    return this.cachedCapabilities;
  }

  private getAcpExecutor(): AcpExecutor {
    if (this.externalAcpExecutor) return this.externalAcpExecutor;
    if (!this.ownedAcpExecutor) {
      this.ownedAcpExecutor = new AcpExecutor({
        defaultCwd: this.workspaceRoot,
        worktreeIsolation: true,
      });
    }
    return this.ownedAcpExecutor;
  }

  public getState(): AlcorNodeDaemonState {
    return {
      nodeId: this.nodeId,
      connected: this.connected,
      welcomed: this.welcomed,
      activeTaskIds: Array.from(this.runningTasks.keys()),
      lastWelcomeAt: this.lastWelcomeAt,
      lastError: this.lastError,
      stopped: this.stopped,
      reconnectAttempts: this.reconnectAttempts,
    };
  }

  public start(): void {
    if (!this.stopped && (this.ws !== null || this.reconnectTimer !== null)) return;
    this.stopped = false;
    this.fatalStopped = false;
    this.reconnectAttempts = 0;
    this.lastError = null;
    this.connectOnce();
  }

  /** Resolves once the daemon has completed `node.hello` -> `hub.welcome` handshake. */
  public waitUntilConnected(timeoutMs = 5_000): Promise<void> {
    if (this.connected && this.welcomed) return Promise.resolve();
    if (this.fatalStopped) {
      return Promise.reject(new Error(this.lastError || `Node '${this.nodeId}' failed to connect.`));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          this.welcomeWaiters.delete(waiter);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          this.welcomeWaiters.delete(waiter);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        this.welcomeWaiters.delete(waiter);
        reject(new Error(`Timed out waiting for node '${this.nodeId}' to connect (${timeoutMs}ms).`));
      }, Math.max(100, timeoutMs));
      timer.unref?.();
      this.welcomeWaiters.add(waiter);
    });
  }

  private abortAllRunningTasks(): void {
    for (const running of Array.from(this.runningTasks.values())) {
      running.controller.abort();
      if (running.usesAcpExecutor) {
        try {
          this.getAcpExecutor().cancel(running.workSessionId);
        } catch {
          // Ignore executor cancellation failure during disconnect or shutdown.
        }
      }
    }
    this.runningTasks.clear();
  }

  public stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.abortAllRunningTasks();

    const socket = this.ws;
    this.ws = null;
    this.connected = false;
    this.welcomed = false;
    if (socket) {
      try {
        socket.close(1000, "Daemon stopped");
      } catch {
        // Socket already closed.
      }
    }

    if (this.ownedAcpExecutor) {
      const owned = this.ownedAcpExecutor;
      this.ownedAcpExecutor = null;
      void owned.dispose();
    }

    const stopErr = new Error(`Node '${this.nodeId}' stopped.`);
    for (const waiter of Array.from(this.welcomeWaiters)) {
      waiter.reject(stopErr);
    }
    this.welcomeWaiters.clear();
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendFrame(frame: NodeToHubFrame): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      // Transient write error will be followed by socket close.
      return false;
    }
  }

  private connectOnce(): void {
    if (this.stopped || this.fatalStopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const wsUrl = buildNodeWebSocketUrl(this.hubUrl, this.nodeId);
    const headers: Record<string, string> = {};
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    let ws: NodeWebSocketLike;
    try {
      ws = this.wsFactory(wsUrl, Object.keys(headers).length > 0 ? { headers } : undefined);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.ws !== ws || this.stopped) return;
      this.connected = true;
      const capabilities = this.getCapabilities(true);
      this.sendFrame({
        type: "node.hello",
        protocolVersion: ALCOR_NODE_PROTOCOL_VERSION,
        nodeId: this.nodeId,
        label: this.label,
        platform: this.platform,
        hostname: this.hostname,
        nodeVersion: this.nodeVersion,
        capabilities,
        activeTaskIds: Array.from(this.runningTasks.keys()),
      });
    });

    ws.addEventListener("message", (ev) => {
      if (this.ws !== ws || this.stopped) return;
      const raw = typeof ev.data === "string"
        ? ev.data
        : ev.data instanceof Uint8Array
          ? Buffer.from(ev.data).toString("utf8")
          : ev.data instanceof ArrayBuffer
            ? Buffer.from(ev.data).toString("utf8")
            : String(ev.data ?? "");
      this.handleInboundMessage(raw);
    });

    ws.addEventListener("error", (ev) => {
      if (this.ws !== ws) return;
      const errMsg = ev && typeof ev === "object" && "message" in ev && typeof (ev as { message?: unknown }).message === "string"
        ? (ev as { message: string }).message
        : "WebSocket error";
      this.lastError = errMsg;
      // HTTP 403 on upgrade means revoked or forbidden nodeId; stop immediately rather than hammering the Hub.
      if (/status code:\s*403\b/i.test(errMsg)) {
        this.fatalStopped = true;
        this.stopped = true;
        const fatalErr = new Error(errMsg);
        for (const waiter of Array.from(this.welcomeWaiters)) {
          waiter.reject(fatalErr);
        }
        this.welcomeWaiters.clear();
      }
      this.log("warn", `WebSocket error for node '${this.nodeId}': ${errMsg}`);
    });

    ws.addEventListener("close", (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connected = false;
      this.welcomed = false;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      // Hub detaches and marks in-flight tasks disconnected on socket drop, so abort local runs
      // immediately to prevent duplicate concurrent executions on the same workSessionId after reconnect.
      this.abortAllRunningTasks();

      const code = typeof ev?.code === "number" ? ev.code : 1006;
      const reason = typeof ev?.reason === "string" ? ev.reason : "";
      if (code === 4003 || code === 4001) {
        this.fatalStopped = true;
        this.stopped = true;
        this.lastError = reason || `Connection closed by Hub with code ${code}.`;
        const fatalErr = new Error(this.lastError);
        for (const waiter of Array.from(this.welcomeWaiters)) {
          waiter.reject(fatalErr);
        }
        this.welcomeWaiters.clear();
        this.log("error", `Node '${this.nodeId}' closed permanently (${code}): ${this.lastError}`);
        return;
      }

      if (!this.stopped && !this.fatalStopped) {
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.fatalStopped || this.reconnectTimer) return;
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectOnce();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const effectiveMs = Math.max(500, Math.min(this.heartbeatIntervalMs, intervalMs));
    this.heartbeatTimer = setInterval(() => {
      if (!this.connected || this.stopped) return;
      this.sendFrame({
        type: "node.heartbeat",
        ts: new Date().toISOString(),
        activeTaskIds: Array.from(this.runningTasks.keys()),
      });
    }, effectiveMs);
    this.heartbeatTimer.unref?.();
  }

  private handleInboundMessage(raw: string): void {
    const parsed = parseHubToNodeFrame(raw);
    if (!parsed.ok) {
      this.log("warn", `Ignoring invalid hub frame: ${parsed.error}`);
      return;
    }

    const frame = parsed.frame;
    switch (frame.type) {
      case "hub.welcome": {
        this.welcomed = true;
        this.reconnectAttempts = 0;
        this.lastWelcomeAt = new Date().toISOString();
        this.lastError = null;
        this.startHeartbeat(frame.heartbeatIntervalMs);
        for (const waiter of Array.from(this.welcomeWaiters)) {
          waiter.resolve();
        }
        this.welcomeWaiters.clear();
        this.log("info", `Node '${this.nodeId}' online on Hub '${frame.hubDeviceId}'.`);
        return;
      }

      case "hub.error": {
        this.lastError = `${frame.code}: ${frame.error}`;
        this.log(frame.fatal ? "error" : "warn", `Hub error (${frame.code}): ${frame.error}`);
        if (frame.fatal) {
          this.fatalStopped = true;
          this.stopped = true;
          const fatalErr = new Error(this.lastError);
          for (const waiter of Array.from(this.welcomeWaiters)) {
            waiter.reject(fatalErr);
          }
          this.welcomeWaiters.clear();
          try {
            this.ws?.close(4003, frame.error);
          } catch {
            // Socket already closed.
          }
        }
        return;
      }

      case "hub.heartbeat_ack":
        return;

      case "hub.task_dispatch": {
        void this.handleTaskDispatch(frame);
        return;
      }

      case "hub.task_steer": {
        void this.handleTaskSteer(frame);
        return;
      }

      case "hub.task_cancel": {
        const running = this.runningTasks.get(frame.taskId);
        if (!running) {
          this.sendFrame({
            type: "node.cancel_ack",
            taskId: frame.taskId,
            cancelled: false,
            reason: "Task not running on node.",
          });
          return;
        }
        running.controller.abort();
        if (running.usesAcpExecutor) {
          try {
            this.getAcpExecutor().cancel(running.workSessionId);
          } catch {
            // Ignore executor cancel error.
          }
        }
        this.sendFrame({
          type: "node.cancel_ack",
          taskId: frame.taskId,
          cancelled: true,
          ...(frame.reason ? { reason: frame.reason } : {}),
        });
        return;
      }

      case "hub.pim_request": {
        void this.handlePimRequest(frame);
        return;
      }
    }
  }

  private async handleTaskDispatch(dispatch: HubTaskDispatchPayload): Promise<void> {
    // Defense-in-depth V05 restricted guard on the node side as well.
    if (dispatch.dataClass === "restricted" && dispatch.allowRestrictedModelEgress !== true) {
      this.sendFrame({
        type: "node.task_result",
        taskId: dispatch.taskId,
        ...(dispatch.attemptId ? { attemptId: dispatch.attemptId } : {}),
        nodeId: this.nodeId,
        ok: false,
        outputText: "",
        aborted: false,
        error: "Restricted task rejected by remote node V05 guard without explicit authorization.",
      });
      return;
    }

    if (this.runningTasks.has(dispatch.taskId)) {
      this.sendFrame({
        type: "node.task_result",
        taskId: dispatch.taskId,
        ...(dispatch.attemptId ? { attemptId: dispatch.attemptId } : {}),
        nodeId: this.nodeId,
        ok: false,
        outputText: "",
        aborted: false,
        error: `Task '${dispatch.taskId}' is already running on node '${this.nodeId}'.`,
      });
      return;
    }

    // Defensively supersede any stale running task sharing the same workSessionId.
    for (const [existingTaskId, existing] of Array.from(this.runningTasks.entries())) {
      if (existing.workSessionId === dispatch.workSessionId && existingTaskId !== dispatch.taskId) {
        existing.controller.abort();
        if (existing.usesAcpExecutor) {
          try {
            this.getAcpExecutor().cancel(existing.workSessionId);
          } catch {
            // Ignore executor cancel failure when superseding same-session task.
          }
        }
        this.runningTasks.delete(existingTaskId);
      }
    }

    const controller = new AbortController();
    const usesAcpExecutor = !this.taskRunner;
    const entry: RunningNodeTask = {
      taskId: dispatch.taskId,
      workSessionId: dispatch.workSessionId,
      controller,
      usesAcpExecutor,
    };
    this.runningTasks.set(dispatch.taskId, entry);

    const emitEvent = (ev: Omit<NodeTaskEventPayload, "taskId" | "attemptId">) => {
      if (this.runningTasks.get(dispatch.taskId) !== entry) return;
      this.sendFrame({
        type: "node.task_event",
        taskId: dispatch.taskId,
        ...(dispatch.attemptId ? { attemptId: dispatch.attemptId } : {}),
        ...ev,
      });
    };

    try {
      let result: Omit<NodeTaskResultPayload, "taskId" | "attemptId" | "nodeId">;
      if (this.taskRunner) {
        result = await this.taskRunner(dispatch, {
          signal: controller.signal,
          emitEvent,
          onSteer: (handler) => {
            entry.steerHandler = handler;
          },
        });
      } else {
        const executor = this.getAcpExecutor();
        const session = buildSyntheticWorkSession(dispatch, this.workspaceRoot);
        const onAbort = () => {
          try {
            executor.cancel(dispatch.workSessionId);
          } catch {
            // Ignore cancel error on abort.
          }
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const res = await executor.execute({
            workSession: session,
            prompt: dispatch.prompt,
            dataClass: dispatch.dataClass,
            allowRestrictedModelEgress: dispatch.allowRestrictedModelEgress === true,
            cwd: dispatch.cwd ?? this.workspaceRoot,
            agentId: dispatch.agentId,
            externalConversationId: dispatch.externalConversationId ?? null,
            worktreePath: dispatch.worktreePath ?? null,
            attemptId: dispatch.attemptId,
            onProgress: (ev) => emitEvent(ev),
          });
          result = {
            ok: !res.error && !res.aborted,
            outputText: res.outputText,
            aborted: res.aborted,
            ...(res.error ? { error: res.error } : {}),
            ...(res.stopReason ? { stopReason: res.stopReason } : {}),
            agentId: res.agentId ?? dispatch.agentId ?? null,
            ...(res.externalConversationId !== undefined ? { externalConversationId: res.externalConversationId } : {}),
            ...(res.worktreePath !== undefined ? { worktreePath: res.worktreePath } : {}),
            ...(res.worktreeBranch !== undefined || res.branch !== undefined
              ? { worktreeBranch: res.worktreeBranch ?? res.branch ?? null }
              : {}),
            ...(res.headSha !== undefined ? { headSha: res.headSha } : {}),
            ...(res.changedFiles ? { changedFiles: res.changedFiles } : {}),
            ...(res.diffSummary !== undefined ? { diffSummary: res.diffSummary } : {}),
            ...(res.externalUsage ? { externalUsage: res.externalUsage } : {}),
          };
        } finally {
          controller.signal.removeEventListener("abort", onAbort);
        }
      }

      if (this.runningTasks.get(dispatch.taskId) === entry) {
        this.sendFrame({
          type: "node.task_result",
          taskId: dispatch.taskId,
          ...(dispatch.attemptId ? { attemptId: dispatch.attemptId } : {}),
          nodeId: this.nodeId,
          ...result,
        });
      }
    } catch (err) {
      if (this.runningTasks.get(dispatch.taskId) === entry) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendFrame({
          type: "node.task_result",
          taskId: dispatch.taskId,
          ...(dispatch.attemptId ? { attemptId: dispatch.attemptId } : {}),
          nodeId: this.nodeId,
          ok: false,
          outputText: "",
          aborted: controller.signal.aborted,
          error: msg || "Remote task execution failed.",
        });
      }
    } finally {
      if (this.runningTasks.get(dispatch.taskId) === entry) {
        this.runningTasks.delete(dispatch.taskId);
      }
    }
  }

  private async handleTaskSteer(frame: HubTaskSteerFrame): Promise<void> {
    const running = this.runningTasks.get(frame.taskId);
    if (!running) {
      this.sendFrame({
        type: "node.steer_ack",
        requestId: frame.requestId,
        taskId: frame.taskId,
        accepted: false,
        error: "Task is not running on this node.",
      });
      return;
    }

    try {
      let rawOutcome: NodeSteerResult = false;
      if (running.steerHandler) {
        rawOutcome = await running.steerHandler(frame.note);
      } else if (this.steerHandler) {
        rawOutcome = await this.steerHandler(frame.taskId, frame.note);
      } else if (running.usesAcpExecutor) {
        rawOutcome = await this.getAcpExecutor().steer(running.workSessionId, frame.note);
      }
      const normalized = normalizeSteerResult(rawOutcome);
      this.sendFrame({
        type: "node.steer_ack",
        requestId: frame.requestId,
        taskId: frame.taskId,
        accepted: normalized.accepted,
        ...(normalized.truncated !== undefined ? { truncated: normalized.truncated } : {}),
        ...(normalized.stopReason !== undefined ? { stopReason: normalized.stopReason } : {}),
      });
    } catch (err) {
      this.sendFrame({
        type: "node.steer_ack",
        requestId: frame.requestId,
        taskId: frame.taskId,
        accepted: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handlePimRequest(frame: HubPimRequestFrame): Promise<void> {
    if (!this.pimBackend) {
      this.sendFrame({
        type: "node.pim_result",
        requestId: frame.requestId,
        ok: false,
        error: "PIM backend is not enabled on this node.",
      });
      return;
    }

    try {
      let data: unknown;
      const p = frame.params;
      switch (frame.method) {
        case "listUpcomingEvents": {
          const daysAhead = typeof p.daysAhead === "number" && Number.isFinite(p.daysAhead) ? p.daysAhead : 7;
          data = await this.pimBackend.listUpcomingEvents(daysAhead);
          break;
        }
        case "createCalendarEvent": {
          data = await this.pimBackend.createCalendarEvent({
            ...(typeof p.calendarName === "string" ? { calendarName: p.calendarName } : {}),
            title: String(p.title ?? ""),
            startIso: String(p.startIso ?? ""),
            endIso: String(p.endIso ?? ""),
            ...(typeof p.notes === "string" ? { notes: p.notes } : {}),
          });
          break;
        }
        case "listAgentInboxReminders": {
          data = await this.pimBackend.listAgentInboxReminders(typeof p.targetList === "string" ? p.targetList : undefined);
          break;
        }
        case "upsertAgentInboxReminder": {
          data = await this.pimBackend.upsertAgentInboxReminder({
            targetList: typeof p.targetList === "string" ? p.targetList : undefined,
            title: String(p.title ?? ""),
            dueIso: typeof p.dueIso === "string" ? p.dueIso : null,
            ...(typeof p.notes === "string" ? { notes: p.notes } : {}),
            idempotencyKey: String(p.idempotencyKey ?? ""),
          });
          break;
        }
        case "completeAgentInboxReminder": {
          data = await this.pimBackend.completeAgentInboxReminder(String(p.agentTag ?? ""), typeof p.targetList === "string" ? p.targetList : undefined);
          break;
        }
        case "findAgentInboxByTag": {
          data = await this.pimBackend.findAgentInboxByTag(String(p.agentTag ?? ""), typeof p.targetList === "string" ? p.targetList : undefined);
          break;
        }
      }
      this.sendFrame({
        type: "node.pim_result",
        requestId: frame.requestId,
        ok: true,
        data,
      });
    } catch (err) {
      const indeterminate = err instanceof IndeterminateSideEffectError;
      this.sendFrame({
        type: "node.pim_result",
        requestId: frame.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        ...(indeterminate ? { indeterminate: true } : {}),
      });
    }
  }
}
