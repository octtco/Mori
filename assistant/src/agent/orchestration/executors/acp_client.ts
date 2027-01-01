import type { ChildProcess } from "node:child_process";
import { buildSanitizedChildEnv, spawnManagedProcess, terminateProcessGroup } from "../../../kernel/process_control.ts";
import type { AcpRawFrameEvent } from "../../observability/acp_frame_archive.ts";
import type { AcpElicitationRequest, AcpElicitationResponse, AcpPermissionOption, AcpPermissionRequest, AcpSessionModeOption, AcpToolCallInfo } from "../../contracts/acp.ts";
export type { AcpPermissionRequest, AcpToolCallInfo } from "../../contracts/acp.ts";

export const DEFAULT_ACP_HARD_STALL_SEC = 420;
export const DEFAULT_ACP_SOFT_STALL_SEC = 180;
export const DEFAULT_ACP_HARD_STALL_MS = DEFAULT_ACP_HARD_STALL_SEC * 1000;
export const DEFAULT_ACP_SOFT_STALL_MS = DEFAULT_ACP_SOFT_STALL_SEC * 1000;

export interface AcpMcpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface AcpClientCapabilities {
  fs?: { readTextFile?: boolean; writeTextFile?: boolean };
  terminal?: boolean;
  elicitation?: { form?: Record<string, unknown> };
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    sessionCapabilities?: { resume?: Record<string, unknown>; fork?: Record<string, unknown>; list?: Record<string, unknown> };
  };
  authMethods?: Array<{ id: string; name?: string; description?: string }>;
  _meta?: Record<string, unknown>;
}

export interface AcpSessionNewResult {
  sessionId: string;
  modes?: { currentModeId?: string; availableModes?: AcpSessionModeOption[] };
  models?: { currentModelId?: string; availableModels?: Array<{ modelId: string; name?: string }> };
  configOptions?: Array<{ id: string; name?: string; currentValue?: string | null; options?: Array<{ value: string; name?: string }> }>;
}

export type AcpPermissionResponse = {
  outcome:
    | { outcome: "selected"; optionId: string }
    | { outcome: "cancelled" };
};

export interface AcpSessionUpdatePayload {
  sessionUpdate: string;
  content?: { type?: string; text?: string } | Array<{ type?: string; path?: string; oldText?: string; newText?: string; text?: string; content?: { type?: string; text?: string } }>;
  toolCallId?: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
  locations?: Array<{ path?: string; line?: number }>;
  entries?: Array<{ content?: string; status?: string; priority?: string }>;
  used?: number;
  size?: number;
  currentModeId?: string;
  [key: string]: unknown;
}

export interface AcpSessionUpdateEvent {
  sessionId: string;
  update: AcpSessionUpdatePayload;
}

export interface AcpUsageMetrics {
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
}

export interface AcpPromptResult {
  stopReason: string;
  usage?: AcpUsageMetrics;
}

export interface AcpPromptOptions {
  timeoutMs?: number;
  /** Soft idle warning in ms (defaults to DEFAULT_ACP_SOFT_STALL_MS capped at half the hard limit; <= 0 disables). */
  softStallMs?: number;
  /** Hard idle abort in ms (defaults to DEFAULT_ACP_HARD_STALL_MS; <= 0 disables). */
  hardStallMs?: number;
  hasActiveToolCalls?: () => boolean;
  /** Invoked once per idle streak when softStallMs elapses without activity while not paused. */
  onSoftStall?: (info: { sessionId: string; idleMs: number; waitingOnTools: boolean }) => void;
  /** Returns true while human approval is pending; pauses BOTH idle-stall and overall timeout countdowns. */
  isPaused?: () => boolean;
}

export class AcpPromptStallError extends Error {
  public readonly code = "acp_idle_stall";
  constructor(
    public readonly sessionId: string,
    public readonly idleMs: number,
  ) {
    super(`ACP session '${sessionId}' stalled with no activity for ${Math.round(idleMs)}ms (acp_idle_stall).`);
    this.name = "AcpPromptStallError";
  }
}

export class AcpPromptTimeoutError extends Error {
  public readonly code = "acp_execution_timeout";
  constructor(
    public readonly timeoutMs: number,
    public readonly activeElapsedMs: number,
  ) {
    super(`ACP request 'session/prompt' timed out after ${Math.round(activeElapsedMs)}ms active execution (limit ${timeoutMs}ms).`);
    this.name = "AcpPromptTimeoutError";
  }
}

export interface AcpClientOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  baseEnv?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string | undefined>;
  allowGeminiApiKey?: boolean;
  onSessionUpdate?: (event: AcpSessionUpdateEvent) => void;
  onElicitationRequest?: (request: AcpElicitationRequest) => Promise<AcpElicitationResponse>;
  onPermissionRequest?: (request: AcpPermissionRequest) => Promise<AcpPermissionResponse>;
  onPermissionError?: (error: unknown) => void;
  onFrame?: (event: AcpRawFrameEvent) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export class AcpRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(`ACP RPC error (${code}): ${message}`);
    this.name = "AcpRpcError";
  }
}

/**
 * Pure 0-dependency Agent Client Protocol (ACP v1) JSON-RPC 2.0 over stdio client.
 * Runs child agents inside isolated POSIX process groups via L0 `kernel/process_control.ts`.
 */
export class AcpStdioClient {
  private readonly child: ChildProcess;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly stderrChunks: string[] = [];
  private nextId = 1;
  private stdoutBuf = "";
  private closed = false;
  private initialized = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private updateHandler?: (event: AcpSessionUpdateEvent) => void;
  private onPermissionError?: (error: unknown) => void;
  private elicitationHandler?: AcpClientOptions["onElicitationRequest"];
  private permissionHandler?: (request: AcpPermissionRequest) => Promise<AcpPermissionResponse>;
  private frameHandler?: (event: AcpRawFrameEvent) => void;
  private lastActivityAtMs = Date.now();
  public agentCapabilities: AcpInitializeResult["agentCapabilities"] = undefined;
  public agentInfo: AcpInitializeResult["agentInfo"] = undefined;
  public initializeMeta: Record<string, unknown> | undefined = undefined;

  constructor(private readonly options: AcpClientOptions) {
    this.updateHandler = options.onSessionUpdate;
    this.elicitationHandler = options.onElicitationRequest;
    this.permissionHandler = options.onPermissionRequest;
    this.onPermissionError = options.onPermissionError;
    this.frameHandler = options.onFrame;
    const env = buildSanitizedChildEnv({
      baseEnv: options.baseEnv,
      extraEnv: options.extraEnv,
      allowGeminiApiKey: options.allowGeminiApiKey,
    });
    this.child = spawnManagedProcess(options.command, options.args, { cwd: options.cwd, env });
    this.bindStreams();
  }

  public get pid(): number | undefined { return this.child.pid; }

  public isAlive(): boolean {
    return (
      !this.closed
      && this.exitInfo === null
      && this.child.exitCode === null
      && !this.child.killed
      && Boolean(this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable)
    );
  }

  public isInitialized(): boolean { return this.initialized && this.isAlive(); }

  public getStderrTail(): string { return this.stderrChunks.join("").trim().slice(-2000); }
  public getExitInfo(): { code: number | null; signal: NodeJS.Signals | null } | null { return this.exitInfo; }
  public getLastActivityAtMs(): number { return this.lastActivityAtMs; }
  public recordActivity(): void { this.lastActivityAtMs = Date.now(); }

  public setHandlers(handlers: {
    onPermissionError?: (error: unknown) => void;
    onSessionUpdate?: (event: AcpSessionUpdateEvent) => void;
    onElicitationRequest?: AcpClientOptions["onElicitationRequest"];
    onPermissionRequest?: (request: AcpPermissionRequest) => Promise<AcpPermissionResponse>;
    onFrame?: (event: AcpRawFrameEvent) => void;
  }): void {
    // Partial updates merge handlers. An empty set explicitly ends the turn.
    if (!Object.keys(handlers).length) {
      this.updateHandler = undefined;
      this.onPermissionError = undefined;
      this.elicitationHandler = undefined;
      this.permissionHandler = undefined;
      this.frameHandler = undefined;
      return;
    }
    if ("onSessionUpdate" in handlers) this.updateHandler = handlers.onSessionUpdate;
    if ("onPermissionError" in handlers) this.onPermissionError = handlers.onPermissionError;
    if ("onElicitationRequest" in handlers) this.elicitationHandler = handlers.onElicitationRequest;
    if ("onPermissionRequest" in handlers) this.permissionHandler = handlers.onPermissionRequest;
    if ("onFrame" in handlers) this.frameHandler = handlers.onFrame;
  }

  private emitFrame(event: AcpRawFrameEvent): void {
    if (!this.frameHandler) return;
    try { this.frameHandler(event); } catch { /* frame recording is strictly fail-open */ }
  }

  private bindStreams(): void {
    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => {
      this.lastActivityAtMs = Date.now();
      this.stdoutBuf += chunk;
      let idx = this.stdoutBuf.indexOf("\n");
      while (idx !== -1) {
        const line = this.stdoutBuf.slice(0, idx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (line) this.handleLine(line);
        idx = this.stdoutBuf.indexOf("\n");
      }
    });

    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      this.lastActivityAtMs = Date.now();
      this.stderrChunks.push(chunk);
      while (this.stderrChunks.length > 60) this.stderrChunks.shift();
    });

    this.child.on("error", (err) => {
      this.failAllPending(new Error(`ACP process spawn/IO error: ${err.message}`));
    });

    this.child.on("close", (code, signal) => {
      this.exitInfo = { code, signal };
      const tail = this.getStderrTail();
      this.emitFrame({
        direction: "meta",
        eventKind: "process_exit",
        method: "process/exit",
        payload: { pid: this.child.pid ?? null, code, signal, stderrTail: tail.slice(-1000) },
      });
      const suffix = tail ? ` (${tail.slice(-300)})` : "";
      this.failAllPending(new Error(`ACP process exited (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`));
      this.options.onExit?.({ code, signal, stderr: tail });
    });
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private writeFrame(payload: Record<string, unknown>, eventKind?: string, diagnosticPayload?: Record<string, unknown>): void {
    if (!this.isAlive() || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error("ACP stdin is closed.");
    }
    this.emitFrame({
      direction: "outbound",
      rpcId: (typeof payload.id === "string" || typeof payload.id === "number") ? payload.id : null,
      method: typeof payload.method === "string" ? payload.method : (eventKind ?? null),
      eventKind,
      payload: diagnosticPayload ?? payload,
    });
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleLine(line: string): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      this.emitFrame({
        direction: "inbound",
        eventKind: "stdout_non_json",
        method: "stdout/non_json",
        payload: { line: line.slice(0, 500) },
      });
      return; // Ignore non-JSON banner/noise on stdout
    }
    if (!msg || typeof msg !== "object") return;

    // 1. Response to an outgoing client request
    if (msg.id !== undefined && msg.method === undefined) {
      const key = String(msg.id);
      const entry = this.pending.get(key);
      this.emitFrame({
        direction: "inbound",
        rpcId: msg.id,
        method: entry?.method ?? null,
        eventKind: msg.error ? "rpc_error" : "rpc_response",
        payload: msg,
      });
      if (!entry) return;
      this.pending.delete(key);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new AcpRpcError(
          typeof msg.error.code === "number" ? msg.error.code : -32000,
          String(msg.error.message ?? "Unknown ACP RPC error"),
          msg.error.data,
        ));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Notification from Agent -> Client
    if (msg.method && msg.id === undefined) {
      this.emitFrame({
        direction: "inbound",
        rpcId: null,
        method: msg.method,
        eventKind: "notification",
        payload: msg.params ?? {},
      });
      if (msg.method === "session/update" && msg.params) {
        const sessionId = typeof msg.params.sessionId === "string" ? msg.params.sessionId : "";
        const update = (msg.params.update && typeof msg.params.update === "object")
          ? (msg.params.update as AcpSessionUpdatePayload)
          : null;
        if (update && typeof update.sessionUpdate === "string") {
          try { this.updateHandler?.({ sessionId, update }); } catch { /* isolate callback errors */ }
        }
      }
      return;
    }

    // 3. Incoming Request from Agent -> Client (requires JSON-RPC response!)
    if (msg.method && msg.id !== undefined) {
      this.emitFrame({
        direction: "inbound",
        rpcId: msg.id,
        method: msg.method,
        eventKind: msg.method === "session/request_permission" ? "permission_request"
          : msg.method === "elicitation/create" ? "elicitation_request" : "agent_request",
        payload: msg.params ?? {},
      });
      void this.handleAgentRequest(msg.id, msg.method, msg.params ?? {});
    }
  }

  private async handleAgentRequest(id: string | number, method: string, params: Record<string, unknown>): Promise<void> {
    if (method === "elicitation/create") {
      let result: AcpElicitationResponse = { action: "decline" };
      if (this.elicitationHandler) {
        try {
          result = await this.elicitationHandler({
            requestId: id,
            sessionId: typeof params.sessionId === "string" ? params.sessionId : "",
            mode: params.mode === undefined ? "form" : String(params.mode),
            message: typeof params.message === "string" ? params.message : "",
            requestedSchema: params.requestedSchema,
            toolCallId: typeof params.toolCallId === "string" ? params.toolCallId : undefined,
          });
        } catch {
          // An optional form must never abort the agent's turn.
          result = { action: "decline" };
        }
      }
      if (this.isAlive()) this.writeFrame({ jsonrpc: "2.0", id, result }, "elicitation_response", {
        jsonrpc: "2.0", id, result: { action: result.action, fieldCount: result.action === "accept" ? Object.keys(result.content).length : 0 },
      });
      return;
    }
    if (method === "session/request_permission") {
      const rawOptions = Array.isArray(params.options) ? params.options : [];
      const options: AcpPermissionOption[] = rawOptions
        .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
        .map((o) => ({
          optionId: String(o.optionId ?? o.id ?? ""),
          name: String(o.name ?? o.label ?? o.optionId ?? "Option"),
          kind: typeof o.kind === "string" && o.kind.trim() ? o.kind.trim() : "unknown",
        }))
        .filter((o) => Boolean(o.optionId));

      const request: AcpPermissionRequest = {
        requestId: id,
        sessionId: typeof params.sessionId === "string" ? params.sessionId : "",
        title: typeof params.title === "string" ? params.title : undefined,
        description: typeof params.description === "string" ? params.description : undefined,
        toolCall: (params.toolCall && typeof params.toolCall === "object") ? (params.toolCall as AcpToolCallInfo) : undefined,
        options,
      };

      try {
        const response: AcpPermissionResponse = this.permissionHandler
          ? await this.permissionHandler(request)
          : { outcome: { outcome: "cancelled" } };
        if (this.isAlive()) {
          this.writeFrame({ jsonrpc: "2.0", id, result: response }, "permission_response");
        }
      } catch (err) {
        this.onPermissionError?.(err);
        if (this.isAlive()) {
          this.writeFrame({
            jsonrpc: "2.0",
            id,
            result: { outcome: { outcome: "cancelled" } },
          }, "permission_response");
        }
      }
      return;
    }

    // Unimplemented client methods (e.g. fs/* or terminal/* when capabilities are false) return standard JSON-RPC -32601
    if (this.isAlive()) {
      this.writeFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Client method not supported: ${method}` },
      });
    }
  }

  public request<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (!this.isAlive()) return Promise.reject(new Error(`ACP client is not alive for ${method}.`));
    const id = this.nextId++;
    const key = String(id);
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(key);
            this.emitFrame({
              direction: "meta",
              rpcId: id,
              method,
              eventKind: "rpc_timeout",
              payload: { method, timeoutMs },
            });
            reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms.`));
          }, timeoutMs)
        : null;
      this.pending.set(key, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      try {
        this.writeFrame({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(key);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public notify(method: string, params: Record<string, unknown> = {}): void {
    if (!this.isAlive()) return;
    try {
      this.writeFrame({ jsonrpc: "2.0", method, params });
    } catch { /* best-effort notification */ }
  }

  public async initialize(options: {
    clientCapabilities?: AcpClientCapabilities;
    clientInfo?: { name: string; title?: string; version: string };
    timeoutMs?: number;
  } = {}): Promise<AcpInitializeResult> {
    const res = await this.request<AcpInitializeResult>(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: options.clientCapabilities ?? {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: options.clientInfo ?? { name: "alcor", title: "Alcor Personal Agent", version: "1.0.0" },
      },
      options.timeoutMs ?? 20_000,
    );
    this.initialized = true;
    this.agentCapabilities = res.agentCapabilities;
    this.agentInfo = res.agentInfo;
    this.initializeMeta = res._meta && typeof res._meta === "object" && !Array.isArray(res._meta)
      ? res._meta
      : undefined;
    return res;
  }

  public async newSession(params: {
    cwd: string;
    mcpServers?: readonly AcpMcpServerConfig[];
    timeoutMs?: number;
  }): Promise<AcpSessionNewResult> {
    return this.request<AcpSessionNewResult>(
      "session/new",
      { cwd: params.cwd, mcpServers: params.mcpServers ?? [] },
      params.timeoutMs ?? 25_000,
    );
  }

  public async loadSession(params: {
    sessionId: string;
    cwd: string;
    mcpServers?: readonly AcpMcpServerConfig[];
    timeoutMs?: number;
  }): Promise<AcpSessionNewResult> {
    const res = await this.request<Partial<AcpSessionNewResult> | null>(
      "session/load",
      { sessionId: params.sessionId, cwd: params.cwd, mcpServers: params.mcpServers ?? [] },
      params.timeoutMs ?? 25_000,
    );
    return {
      sessionId: res?.sessionId ?? params.sessionId,
      modes: res?.modes,
      models: res?.models,
      configOptions: res?.configOptions,
    };
  }

  public async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.request("session/set_mode", { sessionId, modeId }, 10_000);
  }

  public async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    await this.request("session/set_config_option", { sessionId, configId, value }, 10_000);
  }

  public async prompt(
    sessionId: string,
    promptBlocks: ReadonlyArray<{ type: "text"; text: string }>,
    options: AcpPromptOptions = {},
  ): Promise<AcpPromptResult> {
    if (!this.isAlive()) return Promise.reject(new Error("ACP client is not alive for session/prompt."));
    const timeoutMs = options.timeoutMs ?? 900_000;
    const hardStallMs = options.hardStallMs ?? DEFAULT_ACP_HARD_STALL_MS;
    const softStallMs = options.softStallMs
      ?? (hardStallMs > 0 ? Math.min(DEFAULT_ACP_SOFT_STALL_MS, Math.floor(hardStallMs / 2)) : 0);

    const id = this.nextId++;
    const key = String(id);
    this.lastActivityAtMs = Date.now();

    return new Promise<AcpPromptResult>((resolve, reject) => {
      let settled = false;
      let watchdogTimer: ReturnType<typeof setInterval> | null = null;
      const cleanup = () => {
        if (watchdogTimer) {
          clearInterval(watchdogTimer);
          watchdogTimer = null;
        }
      };
      const finishResolve = (value: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value as AcpPromptResult);
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      this.pending.set(key, {
        method: "session/prompt",
        resolve: finishResolve,
        reject: finishReject,
        timer: null,
      });

      const activeThresholds = [timeoutMs, softStallMs, hardStallMs].filter((v) => v > 0);
      if (activeThresholds.length > 0) {
        const minThreshold = Math.min(...activeThresholds);
        const tickMs = Math.min(1000, Math.max(15, Math.floor(minThreshold / 4)));
        let activeElapsedMs = 0;
        let idleMs = 0;
        let softStallNotified = false;
        let lastTickMs = Date.now();
        let lastObservedActivityMs = this.lastActivityAtMs;

        watchdogTimer = setInterval(() => {
          if (settled) {
            cleanup();
            return;
          }
          const now = Date.now();
          const delta = Math.max(0, now - lastTickMs);
          lastTickMs = now;

          let paused = false;
          try {
            paused = options.isPaused?.() === true;
          } catch {
            paused = false;
          }

          if (paused) {
            // Waiting for human approval pauses BOTH idle-stall and overall execution countdowns!
            idleMs = 0;
            softStallNotified = false;
            lastObservedActivityMs = this.lastActivityAtMs;
            return;
          }

          activeElapsedMs += delta;
          if (this.lastActivityAtMs > lastObservedActivityMs) {
            lastObservedActivityMs = this.lastActivityAtMs;
            idleMs = 0;
            softStallNotified = false;
          } else {
            idleMs += delta;
          }

          if (softStallMs > 0 && !softStallNotified && idleMs >= softStallMs) {
            softStallNotified = true;
            const waitingOnTools = options.hasActiveToolCalls?.() === true;
            this.emitFrame({
              direction: "meta",
              rpcId: id,
              method: "session/prompt",
              eventKind: waitingOnTools ? "tool_wait_warning" : "idle_stall_warning",
              payload: { sessionId, idleMs, softStallMs, hardStallMs, waitingOnTools },
            });
            try {
              options.onSoftStall?.({ sessionId, idleMs, waitingOnTools });
            } catch {
              // Soft stall callback is strictly fail-open
            }
          }

          if (hardStallMs > 0 && idleMs >= hardStallMs) {
            this.pending.delete(key);
            this.emitFrame({
              direction: "meta",
              rpcId: id,
              method: "session/prompt",
              eventKind: "idle_stall_abort",
              payload: { sessionId, idleMs, hardStallMs },
            });
            try { this.cancel(sessionId); } catch { /* best-effort cancel on hard stall */ }
            finishReject(new AcpPromptStallError(sessionId, idleMs));
            return;
          }

          if (timeoutMs > 0 && activeElapsedMs >= timeoutMs) {
            this.pending.delete(key);
            this.emitFrame({
              direction: "meta",
              rpcId: id,
              method: "session/prompt",
              eventKind: "rpc_timeout",
              payload: { method: "session/prompt", timeoutMs, activeElapsedMs },
            });
            try { this.cancel(sessionId); } catch { /* best-effort cancel on timeout */ }
            finishReject(new AcpPromptTimeoutError(timeoutMs, activeElapsedMs));
          }
        }, tickMs);
        watchdogTimer.unref?.();
      }

      try {
        this.writeFrame({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId, prompt: promptBlocks } });
      } catch (err) {
        this.pending.delete(key);
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  public async close(waitMs = 1500): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    this.failAllPending(new Error("ACP client closed."));
    await terminateProcessGroup(this.child, waitMs);
  }
}
