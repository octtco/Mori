import crypto from "node:crypto";
import type { BudgetCapMode, ExecutorCapabilities, NodeExecutionPolicy, WorkHandoffContext } from "../../../types.ts";
import type { TaskExecutionRequest, TaskExecutionResult, TaskExecutor } from "../../extensions/types.ts";
import { prependAcpAgentsContract } from "../../identity/identity_store.ts";
import { getCurrentTraceContext, newSpanId } from "../../observability/trace_context.ts";
import type { TraceStore } from "../../observability/trace_store.ts";
import type { DeviceNodeHub } from "../device_node_hub.ts";
import { VALID_ACP_AGENT_IDS } from "../../policy/acp_registry.ts";
import type { AcpAgentPresetId } from "../../contracts/acp.ts";

export interface RemoteTaskExecutionRequest extends TaskExecutionRequest {
  nodeId?: string;
  nodePolicy?: NodeExecutionPolicy;
  signal?: AbortSignal;
  handoffContext?: WorkHandoffContext | null;
}

export interface RemoteTaskExecutionResult extends TaskExecutionResult {
  deviceOffline?: boolean;
  waitingForNodeId?: string;
  nodeId?: string | null;
  agentId?: AcpAgentPresetId | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  headSha?: string | null;
  changedFiles?: string[];
  diffSummary?: string;
}

export interface RemoteNodeExecutorOptions {
  defaultTimeoutMs?: number;
  steerTimeoutMs?: number;
  traceStore?: TraceStore;
}

interface ParsedRemoteTaskSpec {
  nodeId?: string;
  nodePolicy?: NodeExecutionPolicy;
  acpAgentId?: string;
  cwd?: string;
  allowRestrictedModelEgress?: boolean;
  externalConversationId?: string | null;
  worktreePath?: string | null;
  handoffContext?: WorkHandoffContext | null;
}

const VALID_POLICIES = new Set<NodeExecutionPolicy>(["local", "any_online", "pinned_node"]);

function parseRemoteTaskSpec(raw: string | null | undefined): ParsedRemoteTaskSpec {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ParsedRemoteTaskSpec = {};
    if (typeof parsed.nodeId === "string" && parsed.nodeId.trim()) out.nodeId = parsed.nodeId.trim();
    if (typeof parsed.nodePolicy === "string" && VALID_POLICIES.has(parsed.nodePolicy as NodeExecutionPolicy)) {
      out.nodePolicy = parsed.nodePolicy as NodeExecutionPolicy;
    }
    if (typeof parsed.acpAgentId === "string" && parsed.acpAgentId.trim()) out.acpAgentId = parsed.acpAgentId.trim();
    if (typeof parsed.cwd === "string" && parsed.cwd.trim()) out.cwd = parsed.cwd.trim();
    if (typeof parsed.allowRestrictedModelEgress === "boolean") {
      out.allowRestrictedModelEgress = parsed.allowRestrictedModelEgress;
    }
    if (typeof parsed.externalConversationId === "string" || parsed.externalConversationId === null) {
      out.externalConversationId = parsed.externalConversationId;
    }
    if (typeof parsed.worktreePath === "string" || parsed.worktreePath === null) {
      out.worktreePath = parsed.worktreePath;
    }
    if (parsed.handoffContext && typeof parsed.handoffContext === "object" && !Array.isArray(parsed.handoffContext)) {
      out.handoffContext = parsed.handoffContext as WorkHandoffContext;
    }
    return out;
  } catch {
    // Malformed taskSpecJson falls back cleanly to empty spec fields.
    return {};
  }
}

function resolveAgentPresetId(candidate?: string | null): AcpAgentPresetId | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed) return undefined;
  return VALID_ACP_AGENT_IDS.has(trimmed as AcpAgentPresetId) ? (trimmed as AcpAgentPresetId) : undefined;
}

/**
 * L3 Remote Device Node `TaskExecutor`: dispatches coding/ACP work sessions over `DeviceNodeHub`
 * to online `alcor-node` daemons, surfacing offline/mid-task disconnects cleanly for graceful
 * `waiting_for_device` queueing and delegating real live `steer` / `cancel` calls.
 */
export class RemoteNodeExecutor implements TaskExecutor {
  public readonly name = "remote_node_acp";
  public readonly budgetCapMode: BudgetCapMode = "observable";
  public readonly capabilities: ExecutorCapabilities = {
    supportsSteer: true,
    supportsFollowUp: false,
    supportsWorktreeIsolation: true,
    supportsReadOnlyMcp: false,
  };

  private readonly activeTaskBySession = new Map<string, { taskId: string; nodeId: string }>();

  constructor(
    private readonly hub: DeviceNodeHub,
    private readonly options: RemoteNodeExecutorOptions = {},
  ) {}

  public async execute(request: RemoteTaskExecutionRequest): Promise<RemoteTaskExecutionResult> {
    if (request.requireHardBudgetCap) {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        error: "Hard budget cap requested (C08), but remote node ACP executor only supports observable usage (budgetCapMode='observable').",
      };
    }

    const spec = parseRemoteTaskSpec(request.workSession.taskSpecJson);
    const allowRestrictedRemote = request.allowRestrictedModelEgress === true || spec.allowRestrictedModelEgress === true;

    // V05 Restricted data isolation guard
    if (request.dataClass === "restricted" && !allowRestrictedRemote) {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        error: "Restricted data cannot be dispatched to a remote device node without explicit user authorization (V05).",
      };
    }

    const resolvedAgentId = resolveAgentPresetId(request.agentId) ?? resolveAgentPresetId(spec.acpAgentId);
    const requestedNodeId = request.nodeId?.trim() || request.targetDeviceId?.trim() || spec.nodeId || undefined;
    const nodePolicy: NodeExecutionPolicy =
      request.nodePolicy
      ?? spec.nodePolicy
      ?? (requestedNodeId && requestedNodeId !== "local" ? "pinned_node" : "any_online");

    const route = this.hub.resolveTargetNode({
      nodeId: requestedNodeId,
      nodePolicy,
      agentId: resolvedAgentId ?? null,
      allowLocal: false,
    });

    if (route.status === "offline") {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        deviceOffline: true,
        waitingForNodeId: route.targetNodeId,
        nodeId: route.targetNodeId,
        agentId: resolvedAgentId ?? null,
        error: route.reason,
      };
    }

    if (route.status === "unavailable") {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        nodeId: route.targetNodeId,
        agentId: resolvedAgentId ?? null,
        error: route.reason,
      };
    }

    if (route.isLocal) {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        nodeId: "local",
        agentId: resolvedAgentId ?? null,
        error: "RemoteNodeExecutor only executes on remote nodes; route 'local' tasks to AcpExecutor.",
      };
    }

    if (request.isAuthorized && !request.isAuthorized()) {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: true,
        nodeId: route.targetNodeId,
        agentId: resolvedAgentId ?? null,
        error: "Work session authorization revoked before remote dispatch.",
      };
    }

    const workSessionId = request.workSession.id;
    const taskRevision = request.workSession.taskRevision ?? 1;
    const taskId = `rtask_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    this.activeTaskBySession.set(workSessionId, { taskId, nodeId: route.targetNodeId });

    const traceStore = this.options.traceStore;
    const activeTrace = getCurrentTraceContext();
    let traceId = activeTrace?.traceId ?? null;
    const parentSpanId = activeTrace?.spanId ?? null;
    let ownsRun = false;
    if (traceStore && !traceId) {
      traceId = traceStore.startRun({
        rootKind: "user_turn",
        sessionId: workSessionId,
        taskId: workSessionId,
        taskRevision,
      }).traceId;
      ownsRun = true;
    }
    const remoteSpanId = traceStore && traceId ? newSpanId() : null;
    if (traceStore && traceId && remoteSpanId) {
      traceStore.startSpan({
        spanId: remoteSpanId,
        traceId,
        parentSpanId,
        kind: "remote_acp_dispatch",
        name: `remote.acp.dispatch.${route.targetNodeId}`,
        status: "running",
        sessionId: workSessionId,
        taskId: workSessionId,
        taskRevision,
        attemptId: request.attemptId ?? null,
        summary: {
          remoteTaskId: taskId,
          nodeId: route.targetNodeId,
          agentId: resolvedAgentId ?? null,
          nodePolicy,
          hasHandoffContext: Boolean(request.handoffContext ?? spec.handoffContext),
        },
      });
    }
    const finishRemoteSpan = (
      status: "ok" | "error" | "aborted",
      errorCode: string | null,
      summaryPatch: Record<string, unknown>,
    ) => {
      if (!traceStore || !traceId || !remoteSpanId) return;
      traceStore.finishSpan({
        spanId: remoteSpanId,
        traceId,
        status,
        errorCode,
        summaryPatch,
      });
      if (ownsRun) traceStore.finishRun(traceId, status);
    };

    try {
      const existingExtConvId = request.externalConversationId ?? spec.externalConversationId ?? null;
      if (request.isAuthorized && !request.isAuthorized()) throw new Error("Superseded remote attempt");
      const projectedPrompt = request.prompt + (request.sourceContext?.(true) ?? "");
      const remotePrompt = !existingExtConvId
        ? prependAcpAgentsContract(projectedPrompt, request.agentsContract)
        : { prompt: projectedPrompt, injected: false, contractHash: null };
      const outcome = await this.hub.dispatchTask(
        route.targetNodeId,
        {
          taskId,
          workSessionId,
          ...(request.attemptId ? { attemptId: request.attemptId } : {}),
          title: request.workSession.title,
          prompt: remotePrompt.prompt,
          dataClass: request.dataClass,
          allowRestrictedModelEgress: allowRestrictedRemote,
          ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
          ...(request.cwd ?? spec.cwd ? { cwd: request.cwd ?? spec.cwd } : {}),
          externalConversationId: existingExtConvId,
          worktreePath: request.worktreePath ?? spec.worktreePath ?? null,
          handoffContext: request.handoffContext ?? spec.handoffContext ?? null,
        },
        {
          signal: request.signal,
          timeoutMs: this.options.defaultTimeoutMs,
          allowRestrictedRemote,
          onEvent: (ev) => {
            request.onProgress?.({
              ...(ev.textDelta !== undefined ? { textDelta: ev.textDelta } : {}),
              ...(ev.thoughtDelta !== undefined ? { thoughtDelta: ev.thoughtDelta } : {}),
              ...(ev.toolName !== undefined ? { toolName: ev.toolName } : {}),
              ...(ev.toolSummary !== undefined ? { toolSummary: ev.toolSummary } : {}),
              ...(ev.stepState !== undefined ? { stepState: ev.stepState } : {}),
              ...(ev.conversationId !== undefined ? { conversationId: ev.conversationId } : {}),
            });
          },
        },
      );

      if (outcome.disconnected) {
        const errMsg = outcome.error || `Remote node '${route.targetNodeId}' disconnected mid-task.`;
        finishRemoteSpan("aborted", "remote_node_disconnected", {
          remoteTaskId: taskId,
          nodeId: route.targetNodeId,
          agentId: outcome.agentId ?? resolvedAgentId ?? null,
          disconnected: true,
          error: errMsg.slice(0, 300),
        });
        return {
          outputText: outcome.outputText || "",
          toolExecutions: [],
          aborted: false,
          deviceOffline: true,
          waitingForNodeId: route.targetNodeId,
          nodeId: route.targetNodeId,
          agentId: outcome.agentId ?? resolvedAgentId ?? null,
          error: errMsg,
        };
      }

      const spanStatus: "ok" | "error" | "aborted" = outcome.error
        ? "error"
        : outcome.aborted
          ? "aborted"
          : "ok";
      finishRemoteSpan(spanStatus, outcome.error ? "remote_acp_error" : null, {
        remoteTaskId: taskId,
        nodeId: outcome.nodeId,
        agentId: outcome.agentId ?? resolvedAgentId ?? null,
        stopReason: outcome.stopReason ?? null,
        changedFilesCount: outcome.changedFiles?.length ?? 0,
        error: outcome.error ? outcome.error.slice(0, 300) : null,
      });

      return {
        outputText: outcome.outputText,
        toolExecutions: [],
        aborted: outcome.aborted,
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        ...(outcome.stopReason !== undefined ? { stopReason: outcome.stopReason } : {}),
        ...(["length", "max_tokens", "max_output_tokens", "content_filter", "model_context_window_exceeded"].includes(outcome.stopReason ?? "")
          ? { truncatedReason: outcome.stopReason } : {}),
        nodeId: outcome.nodeId,
        agentId: outcome.agentId ?? resolvedAgentId ?? null,
        ...(outcome.externalConversationId !== undefined ? { externalConversationId: outcome.externalConversationId } : {}),
        ...(outcome.worktreePath !== undefined ? { worktreePath: outcome.worktreePath } : {}),
        ...(outcome.worktreeBranch !== undefined ? { worktreeBranch: outcome.worktreeBranch } : {}),
        ...(outcome.headSha !== undefined ? { headSha: outcome.headSha } : {}),
        ...(outcome.changedFiles !== undefined ? { changedFiles: outcome.changedFiles } : {}),
        ...(outcome.diffSummary !== undefined ? { diffSummary: outcome.diffSummary } : {}),
        ...(outcome.externalUsage !== undefined ? { externalUsage: outcome.externalUsage } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      finishRemoteSpan("error", "remote_acp_exception", {
        remoteTaskId: taskId,
        nodeId: route.targetNodeId,
        agentId: resolvedAgentId ?? null,
        error: msg.slice(0, 300),
      });
      throw err;
    } finally {
      const current = this.activeTaskBySession.get(workSessionId);
      if (current?.taskId === taskId) {
        this.activeTaskBySession.delete(workSessionId);
      }
    }
  }

  public async steer(
    workSessionId: string,
    note: string,
  ): Promise<{ accepted: boolean; truncated?: boolean; stopReason?: string }> {
    const active = this.activeTaskBySession.get(workSessionId);
    if (!active || !note.trim()) return { accepted: false };
    return this.hub.steerTask(active.taskId, note.trim(), this.options.steerTimeoutMs);
  }

  public cancel(workSessionId: string): boolean {
    const active = this.activeTaskBySession.get(workSessionId);
    if (!active) return false;
    return this.hub.cancelTask(active.taskId, "Work session cancelled.");
  }

  public dispose(): void {
    for (const active of Array.from(this.activeTaskBySession.values())) {
      this.hub.cancelTask(active.taskId, "RemoteNodeExecutor disposed.");
    }
    this.activeTaskBySession.clear();
  }
}
