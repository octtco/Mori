import type {
  AcpAgentPresetId, AcpAgentProfile, AcpEffortLevel, AcpExecutionMode, AcpPermissionOption,
  AcpElicitationRequest, AcpElicitationResponse, AcpStructuredQuestion,
  AcpPermissionRequest, AcpToolCallInfo, ResolvedAcpAgentConfig,
} from "../../contracts/acp.ts";
import type { ApprovalCoordinatorPort, ResolutionOptions } from "../../contracts/approval.ts";
import type { AcpPermissionDecisionSource, ExecutionBoundary } from "../../contracts/execution.ts";
import { resolveExecutionPolicy } from "../../execution/execution_policy.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  cleanupWorktreeIsolation, inspectWorktreeChanges, prepareWorktreeIsolation, type WorktreeHandle,
} from "../../../kernel/process_control.ts";
import { classifyLocalSensitivity, type SideEffectLedger } from "../../../kernel/tool_gateway.ts";
import type {
  PermissionMode, BudgetCapMode, ExecutorCapabilities, ToolExecutionRecord, ToolExecutionStatus,
  TraceRootKind,
} from "../../../types.ts";
import type { ExternalExecutorUsage, TaskExecutionRequest, TaskExecutionResult, TaskExecutor } from "../../extensions/types.ts";
import { prependAcpAgentsContract } from "../../identity/identity_store.ts";
import {
  AcpPromptStallError, AcpPromptTimeoutError, AcpRpcError, AcpStdioClient, DEFAULT_ACP_HARD_STALL_MS,
  DEFAULT_ACP_SOFT_STALL_MS, type AcpMcpServerConfig, type AcpPermissionResponse, type AcpSessionNewResult,
  type AcpSessionUpdateEvent, type AcpSessionUpdatePayload,
} from "./acp_client.ts";
import {
  classifyAcpShellRisk, hasAcpEnvInjection, isHighConfidenceSecretFilePath, extractUnparsedCommandFamilyKeys,
  isVerifiedIsolatedWriteModeId, isVerifiedReadonlyModeId, selectNegotiatedAcpMode,
} from "../../execution/execution_boundary.ts";
import {
  computeAcpExactActionFingerprint, DELETE_TOOL_KINDS, DELETE_TOOL_NAME_RE, extractAcpPermissionCommand,
  extractRequestPaths, isEditAcpRequest, isShellPermissionRequest, parseShellAction,
} from "../../execution/acp_action.ts";
import { isSensitiveLocalPath } from "../../tools/local_paths.ts";
import { buildWorkNotice, classifyWorkAction } from "../../execution/work_notice.ts";
import { deriveAcpExecutionOutcome, type AcpActionInfo } from "../../execution/outcome.ts";
import type { AcpRawFrameEvent } from "../../observability/acp_frame_archive.ts";
import { AcpFrameRecorder } from "../../observability/acp_frame_recorder.ts";
import { buildTraceCarrier, getCurrentTraceContext, newSpanId } from "../../observability/trace_context.ts";
import type { TraceStore } from "../../observability/trace_store.ts";
import {
  decideIntent, type ActionIntent, DEFAULT_TRUST_PROFILE, isHardRedLineAllowPattern, isPathInsideBaseDir, type PermissionPolicyManager, type TrustProfile,
} from "../../core/permission_policy.ts";
import {
  ALL_ACP_AGENT_IDS, augmentAcpLaunchEnv, buildAcpLaunchSpec, createDefaultAcpAgentProfile, DEFAULT_ACP_NODE_ID,
  DEFAULT_ACP_AGENT_ID, DEFAULT_ACP_TIMEOUT_SEC, getAcpAgentPreset, disablesAcpHostPolicy,
  parseArgsString, probeAcpAgentStatus, probeAgentAsync, probeAgentsAsync, VALID_ACP_AGENT_IDS,
  type AcpAgentStatus,
} from "../../policy/acp_registry.ts";
import {
  encodeElicitationAnswer, extractAcpToolAnnotations, isEmptySessionModelConfig, isPoisonedModelTableError, parseElicitationForm,
} from "./acp_resilience.ts";
import {
  MAX_ACP_RESULT_PREVIEW_CHARS, redactAcpPreviewText, normalizeAcpToolStatus, statusToExecutionState,
  extractAcpResultPreview, buildStructuredAcpToolArgs, normalizeUsage, choosePermissionResponse,
} from "./acp_tool_mapper.ts";
import {
  type AcpWorktreeHandoffMetadata, runGitCaptureAsync, readWorktreeHeadCommitAsync,
  canonicalizePathForCompare, normalizeAcpDiffPath, buildWorktreeHandoffMetadataAsync,
} from "./acp_worktree.ts";

export { extractAcpPermissionCommand } from "../../execution/acp_action.ts";
export { classifyAcpShellRisk, isHighConfidenceSecretFilePath } from "../../execution/execution_boundary.ts";
export { redactAcpPreviewText } from "./acp_tool_mapper.ts";
export { normalizeAcpDiffPath } from "./acp_worktree.ts";

const EXTERNAL_WRITE_TOOL_NAME_RE = /(?:send|publish|upload|submit|post)(?:_|$)/;

function unattended(request: TaskExecutionRequest) {
  return request.sourceKind === "evolution" || request.sourceKind === "evolution_review";
}

function buildLiveAcpToolSummary(
  update: AcpSessionUpdatePayload, hint: AcpToolCallInfo | undefined, rawLabel: string,
  command: string | null, args: Record<string, unknown>,
): string | undefined {
  const file = update.locations?.find(loc => loc.path)?.path ?? hint?.locations?.find(loc => loc.path)?.path
    ?? args.path ?? args.filePath;
  const title = (update.title || hint?.title)?.trim();
  const path = typeof file === "string" ? file.trim() : "";
  const candidate = path || command || (title !== rawLabel.trim() ? title : undefined);
  if (!candidate) return undefined;
  if (classifyLocalSensitivity(candidate).level === "secret") return "[redacted]";
  const preview = path ? path.split(/[\\/]/).filter(Boolean).slice(-2).join("/") : candidate;
  return redactAcpPreviewText(preview, preview.length);
}

export interface AcpPermissionBridge {
  ledger: SideEffectLedger;
  onInboxUpdated?: (approvalId: string) => void;
  approvalTtlMs?: number;
}

export interface AcpExecutorConfig {
  agentId?: AcpAgentPresetId;
  binaryPath?: string;
  customArgs?: string[];
  mode?: AcpExecutionMode;
  model?: string;
  effort?: AcpEffortLevel;
  sandbox?: boolean;
  worktreeIsolation?: boolean;
  timeoutSec?: number;
  /** Two-tier ACP idle stall thresholds (seconds or ms overrides; default 180s soft / 420s hard). */
  softStallSec?: number;
  hardStallSec?: number;
  softStallMs?: number;
  hardStallMs?: number;
  idleTtlMs?: number;
  poisonRetryDelayMs?: number;
  dangerouslySkipPermissions?: boolean;
  defaultCwd?: string;
  worktreesBaseDir?: string;
  mcpServers?: AcpMcpServerConfig[];
  env?: NodeJS.ProcessEnv;
  /** Per-agent profile overrides so concurrent runs for distinct ACP agents never clobber shared config. */
  profiles?: Partial<Record<AcpAgentPresetId, AcpAgentProfile>>;
}

export interface AcpTaskExecutionResult extends TaskExecutionResult {
  agentId?: AcpAgentPresetId;
  nodeId?: string;
  branch?: string | null;
  worktreeBranch?: string | null;
  headSha?: string | null;
  handoffMetadata?: AcpWorktreeHandoffMetadata;
  configWarnings?: string[];
  contextUsage?: { used: number; size: number };
}

interface StartingAcpAttempt {
  poisonRetried?: boolean;
  workSessionId: string;
  attemptId: string;
  cancelled: boolean;
  client: AcpStdioClient | null;
  worktree: WorktreeHandle | null;
  externallyManagedWorktree: boolean;
}

function releaseStartingWorktree(starting: StartingAcpAttempt) {
  const worktree = starting.worktree;
  starting.worktree = null;
  if (worktree?.isolated && !starting.externallyManagedWorktree) cleanupWorktreeIsolation(worktree, { force: false });
}

interface PooledAcpSession {
  workSessionId: string;
  agentId: AcpAgentPresetId;
  agentConfig: ResolvedAcpAgentConfig;
  client: AcpStdioClient;
  acpSessionId: string;
  cwd: string;
  worktree: WorktreeHandle | null;
  externallyManagedWorktree: boolean;
  policyFingerprint: string;
  effectiveMode: AcpExecutionMode;
  shutdown?: boolean;
  forced: boolean;
  negotiatedMode: string | null;
  boundary: ExecutionBoundary;
  busy: boolean;
  cancelled: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  configWarnings?: string[];
}

interface AcpTurnPermissionTracker {
  lastAction?: AcpActionInfo;
  expiredCount: number;
  deniedCount: number;
  blockedFingerprints: Set<string>;
  deniedToolCallIds: Set<string>;
  lastFailure: (AcpActionInfo & { kind: "expired" | "denied"; approvalId?: string | null }) | null;
  backgroundBlocked: (AcpActionInfo & { approvalId: string }) | null;
  backgroundReleaseTimer: ReturnType<typeof setTimeout> | null;
  decisionSourceByToolCallId: Map<string, AcpPermissionDecisionSource>;
}

function recordPermissionFailure(
  tracker: AcpTurnPermissionTracker, fingerprint: string, toolCallId: string | null | undefined,
  failure: NonNullable<AcpTurnPermissionTracker["lastFailure"]>,
) {
  if (toolCallId) tracker.deniedToolCallIds.add(toolCallId);
  if (tracker.blockedFingerprints.has(fingerprint)) return;
  tracker.blockedFingerprints.add(fingerprint);
  if (failure.kind === "expired") tracker.expiredCount++;
  else tracker.deniedCount++;
  tracker.lastFailure = failure;
}

interface PendingElicitation {
  workSessionId: string;
  expiresAtMs: number;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  questions: AcpStructuredQuestion[];
  resolve: (response: AcpElicitationResponse) => void;
}

interface PendingPermissionEntry {
  exactActionFingerprint: string;
  approvalId: string;
  workSessionId: string;
  agentId: AcpAgentPresetId;
  action: AcpActionInfo;
  toolCallId?: string | null;
  options: AcpPermissionOption[];
  permissionFamilyKey: string | null;
  intent: ActionIntent;
  resolve: (response: AcpPermissionResponse) => void;
  traceId?: string | null;
  spanId?: string | null;
  requestedAtMs?: number;
  expiresAtMs: number;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  acpRequestId?: string | number;
}

export function computeAcpPermissionFamilyKey(req: AcpPermissionRequest, level?: ReturnType<typeof classifyAcpShellRisk>["level"]): string | null {
  const { isShell, toolKind, toolName } = isShellPermissionRequest(req);
  const command = isShell ? extractAcpPermissionCommand(req) : null;
  return permissionFamily(toolKind, toolName, isShell, command, extractUnparsedCommandFamilyKeys(command ?? ""), level);
}

function permissionFamily(toolKind: string, toolName: string, isShell: boolean, command: string | null, keys: string[], level?: string) {
  if (!isShell) return toolKind === "other" && /^[a-z0-9._-]+$/.test(toolName) ? "other:" + toolName : null;
  if (!command || /[;&|<>$`()\r\n\\]/.test(command) || (level ?? classifyAcpShellRisk(command).level) !== "unknown_syntax") return null;
  return keys.find(k => /^execute:(?:git|bun|npm|pnpm|yarn|cargo|go|swift):[a-z0-9._-]+$/.test(k))
    ?? (keys[0] === "execute:mkdir" ? keys[0] : null);
}

const EFFORT_TO_THOUGHT_LEVEL: Record<Exclude<AcpEffortLevel, "">, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

function formatArgsForProfile(args: readonly string[]): string {
  return args
    .map((a) => a.trim())
    .filter(Boolean)
    .map((a) => (/[\s'"]/.test(a) ? JSON.stringify(a) : a))
    .join(" ");
}

function cloneProfilesMap(
  profiles?: Partial<Record<AcpAgentPresetId, AcpAgentProfile>>,
): Partial<Record<AcpAgentPresetId, AcpAgentProfile>> | undefined {
  if (!profiles) return undefined;
  const copy: Partial<Record<AcpAgentPresetId, AcpAgentProfile>> = {};
  for (const [k, v] of Object.entries(profiles)) {
    if (v && VALID_ACP_AGENT_IDS.has(k as AcpAgentPresetId)) {
      copy[k as AcpAgentPresetId] = { ...v };
    }
  }
  return copy;
}

function isRecoverableSessionLoadError(err: unknown): boolean {
  if (!(err instanceof AcpRpcError)) return false;
  if (err.code === -32002 || err.code === -32601 || err.code === -32602 || err.code === -32000) {
    return true;
  }
  return /(?:session\s*(?:not\s*found|missing|expired|invalid|unknown|does\s*not\s*exist)|unknown\s*session|invalid\s*session|no\s*such\s*session|loadSession\s*not\s*supported|conversation\s*not\s*found)/i.test(err.message);
}

/**
 * Standard Agent Client Protocol (ACP v1) external coding executor.
 * Drives `agy acp --process-per-session` by default and supports any registered ACP CLI
 * (`claude-agent-acp`, `codex-acp`, `opencode acp`, `pi-acp`, or custom ACP command) with:
 * - L0 `process_control.ts` detached process-group kill (C06) + V06 credential scrubbing + Git Worktree isolation
 * - Per-agent profile isolation so concurrent runs for distinct ACP agents never clobber shared config
 * - Pre-await cancellable startup tracking (zero prompt dispatch if cancelled during initialize/session setup!)
 * - Per-task warm session pool with idle TTL eviction + cross-restart `session/load` resume
 * - Real-time in-flight `steer()` returning true ONLY after the ACP agent genuinely accepts the steer RPC
 * - Explicit `stopReason` mapping (`end_turn` vs `max_tokens` / `max_turn_requests` / `refusal` / unknown)
 * - `session/request_permission` bridged directly to Alcor Inbox approval cards (zero DB locks held)
 */
export class AcpExecutor implements TaskExecutor {
  public readonly name = "acp_orchestrator";
  public readonly budgetCapMode: BudgetCapMode = "observable";
  public readonly capabilities: ExecutorCapabilities = {
    supportsSteer: true,
    supportsFollowUp: true,
    supportsWorktreeIsolation: true,
    supportsReadOnlyMcp: true,
  };

  private config: AcpExecutorConfig;
  private permissionBridge?: AcpPermissionBridge;
  private permissionPolicy?: PermissionPolicyManager;
  private readonly starting = new Map<string, StartingAcpAttempt>();
  private readonly pool = new Map<string, PooledAcpSession>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry | PendingElicitation>();
  private readonly sessionAllowedKeys = new Map<string, Set<string>>();
  public approvals?: Pick<ApprovalCoordinatorPort, "create" | "resolve" | "consume">;
  private readonly activeTurnTrackers = new Map<string, AcpTurnPermissionTracker>();

  constructor(
    config: AcpExecutorConfig = {},
    permissionBridge?: AcpPermissionBridge,
    private readonly traceStore?: TraceStore,
    permissionPolicy?: PermissionPolicyManager,
  ) {
    this.config = {
      agentId: DEFAULT_ACP_AGENT_ID,
      mode: "accept-edits",
      sandbox: true,
      worktreeIsolation: false,
      timeoutSec: DEFAULT_ACP_TIMEOUT_SEC,
      idleTtlMs: 10 * 60_000,
      ...config,
      profiles: cloneProfilesMap(config.profiles),
    };
    this.permissionBridge = permissionBridge;
    this.permissionPolicy = permissionPolicy;
  }

  public setPermissionBridge(bridge: AcpPermissionBridge): void {
    this.permissionBridge = bridge;
  }

  public setPermissionPolicy(policy: PermissionPolicyManager | undefined): void {
    this.permissionPolicy = policy;
  }

  private getTrustProfile(): TrustProfile {
    return this.permissionPolicy?.getProfile() ?? DEFAULT_TRUST_PROFILE;
  }

  public updateConfig(patch: Partial<AcpExecutorConfig>): void {
    const nextAgentId = patch.agentId ?? this.config.agentId ?? DEFAULT_ACP_AGENT_ID;
    const nextProfiles = "profiles" in patch
      ? cloneProfilesMap(patch.profiles)
      : cloneProfilesMap(this.config.profiles);

    // Keep direct single-slot `acpExecutor.updateConfig({ binaryPath, model, ... })` callers effective
    // even when `this.config.profiles` is already populated (e.g. by WorkExecutorRouter).
    if (!("profiles" in patch) && nextProfiles) {
      const hasLegacyOverride =
        patch.binaryPath !== undefined
        || patch.customArgs !== undefined
        || patch.mode !== undefined
        || patch.model !== undefined
        || patch.effort !== undefined
        || patch.sandbox !== undefined
        || patch.worktreeIsolation !== undefined
        || patch.timeoutSec !== undefined;
      if (hasLegacyOverride) {
        const current = nextProfiles[nextAgentId] ?? createDefaultAcpAgentProfile(nextAgentId);
        const updated: AcpAgentProfile = { ...current, agentId: nextAgentId };
        if (patch.binaryPath !== undefined) updated.binaryPath = patch.binaryPath.trim();
        if (patch.customArgs !== undefined) updated.customArgs = formatArgsForProfile(patch.customArgs);
        if (patch.mode !== undefined) updated.mode = patch.mode;
        if (patch.model !== undefined) updated.model = patch.model.trim();
        if (patch.effort !== undefined) updated.effort = patch.effort;
        if (patch.sandbox !== undefined) updated.sandbox = patch.sandbox;
        if (patch.worktreeIsolation !== undefined) updated.worktreeIsolation = patch.worktreeIsolation;
        if (patch.timeoutSec !== undefined) updated.timeoutSec = patch.timeoutSec;
        nextProfiles[nextAgentId] = updated;
      }
    }

    this.config = {
      ...this.config,
      ...patch,
      profiles: nextProfiles,
    };
  }

  public getConfig(): AcpExecutorConfig {
    return {
      ...this.config,
      profiles: cloneProfilesMap(this.config.profiles),
    };
  }

  /** Resolves an immutable per-agent execution snapshot without mutating shared executor config. */
  public resolveAgentRuntimeConfig(overrideAgentId?: AcpAgentPresetId): ResolvedAcpAgentConfig {
    const agentId = overrideAgentId ?? this.config.agentId ?? DEFAULT_ACP_AGENT_ID;
    const profile = this.config.profiles?.[agentId];
    if (profile) {
      return {
        agentId,
        enabled: profile.enabled !== false,
        nodeId: profile.nodeId?.trim() || DEFAULT_ACP_NODE_ID,
        roleTag: profile.roleTag?.trim() || createDefaultAcpAgentProfile(agentId).roleTag,
        binaryPath: profile.binaryPath?.trim() || undefined,
        customArgs: parseArgsString(profile.customArgs),
        mode: profile.mode ?? "accept-edits",
        model: profile.model?.trim() || undefined,
        effort: profile.effort ?? "",
        sandbox: profile.sandbox !== false,
        worktreeIsolation: profile.worktreeIsolation === true,
        timeoutSec: Number.isFinite(profile.timeoutSec) && profile.timeoutSec >= 30 ? Math.floor(profile.timeoutSec) : DEFAULT_ACP_TIMEOUT_SEC,
        dangerouslySkipPermissions: this.config.dangerouslySkipPermissions === true,
      };
    }

    const isCurrentAgent = agentId === (this.config.agentId ?? DEFAULT_ACP_AGENT_ID);
    return {
      agentId,
      enabled: true,
      nodeId: DEFAULT_ACP_NODE_ID,
      roleTag: createDefaultAcpAgentProfile(agentId).roleTag,
      binaryPath: isCurrentAgent ? (this.config.binaryPath?.trim() || undefined) : undefined,
      customArgs: isCurrentAgent ? [...(this.config.customArgs ?? [])] : [],
      mode: this.config.mode ?? "accept-edits",
      model: isCurrentAgent ? (this.config.model?.trim() || undefined) : undefined,
      effort: isCurrentAgent ? (this.config.effort ?? "") : "",
      sandbox: this.config.sandbox !== false,
      worktreeIsolation: this.config.worktreeIsolation === true,
      timeoutSec: Number.isFinite(this.config.timeoutSec) && (this.config.timeoutSec ?? 0) >= 30
        ? Math.floor(this.config.timeoutSec!)
        : DEFAULT_ACP_TIMEOUT_SEC,
      dangerouslySkipPermissions: this.config.dangerouslySkipPermissions === true,
    };
  }

  public getTraceStore(): TraceStore | undefined {
    return this.traceStore;
  }

  public checkStatus(overrideAgentId?: AcpAgentPresetId): AcpAgentStatus {
    const resolved = this.resolveAgentRuntimeConfig(overrideAgentId);
    return probeAcpAgentStatus(
      {
        agentId: resolved.agentId,
        binaryPath: resolved.binaryPath,
        customArgs: resolved.customArgs,
        sandbox: resolved.sandbox,
        dangerouslySkipPermissions: resolved.dangerouslySkipPermissions,
      },
      this.config.env ?? process.env,
    );
  }

  public async checkStatusAsync(
    overrideAgentId?: AcpAgentPresetId,
    options: { forceRefresh?: boolean; cacheTtlMs?: number } = {},
  ): Promise<AcpAgentStatus> {
    const resolved = this.resolveAgentRuntimeConfig(overrideAgentId);
    return probeAgentAsync(
      {
        agentId: resolved.agentId,
        binaryPath: resolved.binaryPath,
        customArgs: resolved.customArgs,
        sandbox: resolved.sandbox,
        dangerouslySkipPermissions: resolved.dangerouslySkipPermissions,
      },
      this.config.env ?? process.env,
      options,
    );
  }

  public async checkAllStatusesAsync(
    options: { forceRefresh?: boolean; cacheTtlMs?: number } = {},
  ): Promise<Record<AcpAgentPresetId, AcpAgentStatus>> {
    const configs = ALL_ACP_AGENT_IDS.map((id) => {
      const resolved = this.resolveAgentRuntimeConfig(id);
      return {
        agentId: resolved.agentId,
        binaryPath: resolved.binaryPath,
        customArgs: resolved.customArgs,
        sandbox: resolved.sandbox,
        dangerouslySkipPermissions: resolved.dangerouslySkipPermissions,
      };
    });
    return probeAgentsAsync(configs, this.config.env ?? process.env, options);
  }

  public getActiveSessionIds(): string[] {
    return Array.from(new Set([...this.starting.keys(), ...this.pool.keys()]));
  }

  public hasPendingPermission(approvalId: string): boolean {
    return this.pendingPermissions.has(approvalId);
  }

  public hasPendingPermissionForSession(workSessionId: string): boolean {
    for (const entry of this.pendingPermissions.values()) {
      if (entry.workSessionId === workSessionId) return true;
    }
    return false;
  }

  public getPendingPermissionCount(): number {
    return this.pendingPermissions.size;
  }

  public getSessionAllowedKeys(workSessionId: string): string[] {
    return Array.from(this.sessionAllowedKeys.get(workSessionId) ?? []);
  }

  public grantSessionApprovalKey(workSessionId: string, permissionFamilyKey: string): void {
    const key = permissionFamilyKey.trim();
    if (!key || isHardRedLineAllowPattern(`acp:${key}`)) return;
    let allowed = this.sessionAllowedKeys.get(workSessionId);
    if (!allowed) {
      allowed = new Set<string>();
      this.sessionAllowedKeys.set(workSessionId, allowed);
    }
    allowed.add(key);
  }

  public resolvePermission(
    approvalId: string,
    decision: "approved" | "rejected" | "cancelled" | "expired",
    optionId?: string,
    options?: Pick<ResolutionOptions, "allowSimilar" | "remember" | "note" | "answers">,
  ): boolean {
    const entry = this.pendingPermissions.get(approvalId);
    if (!entry) return false;
    const content = "questions" in entry && decision === "approved" && Date.now() < entry.expiresAtMs
      ? encodeElicitationAnswer(entry.questions, { ...options, optionId }) : undefined;
    this.pendingPermissions.delete(approvalId);
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
    this.pool.get(entry.workSessionId)?.client.recordActivity();

    if ("questions" in entry) {
      if (content) {
        entry.resolve({ action: "accept", content });
      } else {
        entry.resolve({ action: decision === "rejected" ? "decline" : "cancel" });
      }
      return true;
    }
    const blocked = decision === "approved" && (Date.now() >= entry.expiresAtMs
      || this.permissionPolicy?.evaluateIntent(entry.intent).decision === "deny");
    const expired = decision === "expired" || (blocked && Date.now() >= entry.expiresAtMs);
    const chosen = choosePermissionResponse(entry.options, blocked || decision === "expired" ? "cancelled" : decision, optionId);
    const actuallyApproved = decision === "approved" && chosen.outcome.outcome === "selected";
    const selectedOption = optionId ? entry.options.find((o) => o.optionId === optionId) : undefined;
    const requestedAllowAlways = options?.allowSimilar === true || selectedOption?.kind === "allow_always";
    if (
      actuallyApproved
      && requestedAllowAlways
      && entry.permissionFamilyKey
      && !isHardRedLineAllowPattern(`acp:${entry.permissionFamilyKey}`)
    ) {
      let allowed = this.sessionAllowedKeys.get(entry.workSessionId);
      if (!allowed) {
        allowed = new Set<string>();
        this.sessionAllowedKeys.set(entry.workSessionId, allowed);
      }
      allowed.add(entry.permissionFamilyKey);
    }

    const tracker = this.activeTurnTrackers.get(entry.workSessionId);
    if (tracker && entry.toolCallId) {
      tracker.decisionSourceByToolCallId.set(entry.toolCallId, blocked ? "host_policy" : "explicit_approval");
    }
    if (!actuallyApproved && tracker) {
      recordPermissionFailure(tracker, entry.exactActionFingerprint, entry.toolCallId, {
        ...entry.action, kind: expired ? "expired" : "denied", approvalId,
      });
    }
    if (this.traceStore && entry.traceId && entry.spanId) {
      this.traceStore.finishSpan({
        spanId: entry.spanId,
        traceId: entry.traceId,
        status: actuallyApproved ? "ok" : "aborted",
        ...(expired ? { errorCode: "acp_permission_expired" } : {}),
        summaryPatch: {
          decision: blocked ? "policy_blocked_or_expired" : actuallyApproved ? "approved" : (decision === "approved" ? "cancelled_no_allow_once" : decision),
          selectedOptionId: chosen.outcome.outcome === "selected" ? chosen.outcome.optionId : null,
          allowSimilar: options?.allowSimilar === true,
          remember: options?.remember === true,
          waitMs: entry.requestedAtMs != null ? Math.max(0, Date.now() - entry.requestedAtMs) : null,
        },
      });
    }
    entry.resolve(chosen);
    return true;
  }

  public expireOrphanedPermissions(): number {
    if (!this.permissionBridge) return 0;
    let cleaned = 0;
    const nowMs = Date.now();
    for (const approval of this.permissionBridge.ledger.listApprovals("pending")) {
      const acpMeta = approval.details?.acpPermission as { workSessionId?: string; resumableBackground?: boolean } | undefined;
      if (!acpMeta) continue;
      if (this.pendingPermissions.has(approval.id)) continue;
      // Background pause-and-release approvals intentionally release the child process immediately;
      // keep them pending until the user resolves them or `expiresAt` actually elapses.
      if (acpMeta.resumableBackground === true) {
        const expMs = approval.expiresAt ? Date.parse(approval.expiresAt) : NaN;
        if (Number.isFinite(expMs) && expMs > nowMs) continue;
      }
      if (this.approvals) {
        this.approvals.resolve(approval.id, "expire");
        cleaned++;
        continue;
      }
      this.permissionBridge.ledger.resolveApproval(
        approval.id,
        "expired",
        "ACP permission expired because backing agent process is no longer active.",
        "expired",
      );
      this.permissionBridge.onInboxUpdated?.(approval.id);
      cleaned += 1;
    }
    return cleaned;
  }

  private expirePendingPermission(approvalId: string): void {
    if (!this.pendingPermissions.has(approvalId)) return;
    if (this.permissionBridge?.ledger.getApproval(approvalId)?.status === "pending") {
      if (this.approvals) {
        this.approvals.resolve(approvalId, "expire");
        return;
      }
      this.permissionBridge.ledger.resolveApproval(approvalId, "expired", "ACP permission expired.", "expired");
      this.permissionBridge.onInboxUpdated?.(approvalId);
    }
    this.resolvePermission(approvalId, "expired");
  }

  private cancelPendingPermissionsForSession(workSessionId: string, reason: string): void {
    for (const [approvalId, entry] of Array.from(this.pendingPermissions.entries())) {
      if (entry.workSessionId !== workSessionId) continue;
      this.pendingPermissions.delete(approvalId);
      if (entry.expiryTimer) {
        clearTimeout(entry.expiryTimer);
        entry.expiryTimer = null;
      }
      if ("traceId" in entry && this.traceStore && entry.traceId && entry.spanId) {
        this.traceStore.finishSpan({
          spanId: entry.spanId,
          traceId: entry.traceId,
          status: "aborted",
          errorCode: "acp_permission_cancelled",
          summaryPatch: {
            decision: "cancelled",
            reason,
            waitMs: entry.requestedAtMs != null ? Math.max(0, Date.now() - entry.requestedAtMs) : null,
          },
        });
      }
      if ("questions" in entry) entry.resolve({ action: "cancel" });
      else entry.resolve({ outcome: { outcome: "cancelled" } });
      if (this.permissionBridge?.ledger.getApproval(approvalId)?.status === "pending") {
        if (this.approvals) this.approvals.resolve(approvalId, "revoke", { note: reason });
        else {
          this.permissionBridge.ledger.resolveApproval(approvalId, "expired", reason, "revoked");
          this.permissionBridge.onInboxUpdated?.(approvalId);
        }
      }
    }
  }

  private scheduleIdleEviction(pooled: PooledAcpSession): void {
    if (pooled.idleTimer) { clearTimeout(pooled.idleTimer); pooled.idleTimer = null; }
    const ttl = this.config.idleTtlMs ?? 10 * 60_000;
    if (ttl <= 0) {
      void this.evictSession(pooled.workSessionId, true);
      return;
    }
    pooled.idleTimer = setTimeout(() => {
      if (!pooled.busy) void this.evictSession(pooled.workSessionId, true);
    }, ttl);
    pooled.idleTimer.unref?.();
  }

  private async evictSession(
    workSessionId: string,
    preserveDirtyWorktree = true,
    preserveWorktreeForResume = false,
  ): Promise<void> {
    if (!preserveWorktreeForResume) {
      this.sessionAllowedKeys.delete(workSessionId);
    }
    const pooled = this.pool.get(workSessionId);
    if (!pooled) return;
    this.pool.delete(workSessionId);
    if (pooled.idleTimer) { clearTimeout(pooled.idleTimer); pooled.idleTimer = null; }
    this.cancelPendingPermissionsForSession(workSessionId, "ACP session closed.");
    await pooled.client.close(1500);
    if (!preserveWorktreeForResume && pooled.worktree?.isolated && !pooled.externallyManagedWorktree) {
      cleanupWorktreeIsolation(pooled.worktree, { force: !preserveDirtyWorktree });
    }
  }

  /**
   * Real-time in-flight Steering (ACP native): awaits the actual ACP RPC verdict and returns
   * `true` ONLY when `stopReason === "end_turn"`; returns `false` if busy/rejected/cancelled/refusal,
   * or `{ accepted: false, truncated: true, stopReason }` when the steer itself was truncated
   * (e.g. `max_tokens` / `max_turn_requests`) so the caller preserves intent and pauses for verification
   * instead of dropping the update or blindly repeating partial side effects.
   */
  public async steer(workSessionId: string, note: string): Promise<boolean | { accepted: boolean; truncated?: boolean; stopReason?: string }> {
    const pooled = this.pool.get(workSessionId);
    if (!pooled || !pooled.busy || pooled.cancelled || !pooled.client.isAlive()) return false;
    const text = note.trim();
    if (!text) return false;
    try {
      const res = await pooled.client.prompt(pooled.acpSessionId, [{ type: "text", text }], {
        timeoutMs: Math.min(30_000, Math.max(5_000, pooled.agentConfig.timeoutSec * 1000)),
        softStallMs: 0,
        hardStallMs: 0,
        isPaused: () => this.hasPendingPermissionForSession(workSessionId),
      });
      if (!res || res.stopReason === "cancelled" || res.stopReason === "refusal") return false;
      if (res.stopReason === "end_turn") return true;
      return { accepted: false, truncated: true, stopReason: res.stopReason || "unknown" };
    } catch {
      return false;
    }
  }

  public cancel(workSessionId: string): boolean {
    let matched = false;
    this.sessionAllowedKeys.delete(workSessionId);
    const starting = this.starting.get(workSessionId);
    if (starting) {
      matched = true;
      starting.cancelled = true;
      this.starting.delete(workSessionId);
      this.cancelPendingPermissionsForSession(workSessionId, "Work session cancelled during ACP startup.");
      if (starting.client) {
        void starting.client.close(1000);
      }
      releaseStartingWorktree(starting);
    }

    const pooled = this.pool.get(workSessionId);
    if (pooled) {
      matched = true;
      pooled.cancelled = true;
      this.cancelPendingPermissionsForSession(workSessionId, "Work session cancelled by user.");
      try { pooled.client.cancel(pooled.acpSessionId); } catch { /* ignore */ }
      void this.evictSession(workSessionId, true);
    }
    return matched;
  }

  public async dispose(): Promise<void> {
    this.sessionAllowedKeys.clear();
    for (const [id, starting] of Array.from(this.starting.entries())) {
      starting.cancelled = true;
      this.starting.delete(id);
      if (starting.client) await starting.client.close(1000);
      releaseStartingWorktree(starting);
    }
    for (const session of this.pool.values()) session.shutdown = true;
    const ids = Array.from(this.pool.keys());
    await Promise.allSettled(ids.map((id) => this.evictSession(id, true)));
  }

  private resolveAgentId(requested?: string): AcpAgentPresetId {
    if (requested && VALID_ACP_AGENT_IDS.has(requested as AcpAgentPresetId)) {
      return requested as AcpAgentPresetId;
    }
    return this.config.agentId ?? DEFAULT_ACP_AGENT_ID;
  }

  private async handleElicitation(
    request: TaskExecutionRequest, pooled: PooledAcpSession, attemptId: string, req: AcpElicitationRequest,
  ): Promise<AcpElicitationResponse> {
    const bridge = this.permissionBridge;
    if (unattended(request) || !bridge || req.mode !== "form" || !pooled.busy || pooled.cancelled
      || (req.sessionId && req.sessionId !== pooled.acpSessionId)
      || (request.isAuthorized && !request.isAuthorized())) return { action: "decline" };
    const message = redactAcpPreviewText(req.message, 500);
    const questions = parseElicitationForm(req.requestedSchema);
    if (!questions) return { action: "decline" };

    const { workSessionId, agentId } = pooled;
    const taskRevision = request.workSession.taskRevision ?? 1;
    const ttl = Math.max(10, bridge.approvalTtlMs ?? 30 * 60_000);
    const expiresAtMs = Date.now() + ttl;
    const details = {
      acpPermission: true, acpElicitation: true, riskLevel: "safe", canRemember: false,
      workSessionId, agentId, taskRevision, attemptId, dataClass: request.dataClass,
      acpSessionId: pooled.acpSessionId, requestId: req.requestId, toolCallId: req.toolCallId,
      toolKind: "elicitation", message, questions,
    };
    const input: Parameters<SideEffectLedger["createApproval"]>[0] = {
      kind: "confirmation", sessionId: workSessionId, taskId: workSessionId, taskRevision, attemptId,
      title: "ACP 表单提问", summary: message || questions[0]!.question, details,
      bindingHash: crypto.createHash("sha256").update(JSON.stringify(details)).digest("hex"),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    const approval = this.approvals ? this.approvals.create(input) : bridge.ledger.createApproval(input);
    return new Promise(resolve => {
      const expiryTimer = setTimeout(() => this.expirePendingPermission(approval.id), ttl);
      expiryTimer.unref?.();
      this.pendingPermissions.set(approval.id, { workSessionId, questions, expiresAtMs, expiryTimer, resolve });
      if (!this.approvals) bridge.onInboxUpdated?.(approval.id);
    });
  }

  private async handlePermissionRequest(
    workSessionId: string,
    agentId: AcpAgentPresetId,
    taskRevision: number,
    attemptId: string | undefined,
    dataClass: TaskExecutionRequest["dataClass"],
    req: AcpPermissionRequest,
    traceInfo?: { traceId: string | null; parentSpanId: string | null; rootKind?: TraceRootKind },
    runtimeContext?: {
      effectiveMode: AcpExecutionMode;
      cwd: string;
      worktreePath?: string | null;
      boundary?: ExecutionBoundary;
      backgroundApprovalPolicy?: "wait" | "pause_and_release";
      forced?: boolean;
      foreground?: boolean;
      approvalGrantId?: string;
      tracker?: AcpTurnPermissionTracker;
    },
  ): Promise<AcpPermissionResponse> {
    const traceId = traceInfo?.traceId ?? null;
    const parentSpanId = traceInfo?.parentSpanId ?? null;
    const toolTitle = redactAcpPreviewText(req.toolCall?.title || req.toolCall?.name || req.title || "外部代理操作", 160);
    const { isShell, toolKind, toolName } = isShellPermissionRequest(req);
    const hints = extractAcpToolAnnotations(req.toolCall);
    const command = isShell ? extractAcpPermissionCommand(req) : null;
    const action: AcpActionInfo = { toolTitle, command, toolKind: isEditAcpRequest(toolKind, toolName) ? "edit" : toolKind };
    const effectiveMode = runtimeContext?.effectiveMode ?? "accept-edits";
    const execCwd = runtimeContext?.cwd ?? this.config.defaultCwd ?? process.cwd();
    const boundary = runtimeContext?.boundary;
    const backgroundApprovalPolicy = runtimeContext?.backgroundApprovalPolicy ?? "wait";
    const tracker = runtimeContext?.tracker ?? this.activeTurnTrackers.get(workSessionId);
    if (tracker) tracker.lastAction = action;
    const trustProfile = this.getTrustProfile();
    const recordDecisionSource = (source: AcpPermissionDecisionSource) => {
      if (tracker && req.toolCall?.toolCallId) {
        tracker.decisionSourceByToolCallId.set(req.toolCall.toolCallId, source);
      }
    };

    const recordImmediatePerm = (decisionSource: string, decision: "approved" | "cancelled") => {
      if (!this.traceStore || !traceId) return;
      const now = new Date().toISOString();
      const sp = this.traceStore.startSpan({
        traceId,
        parentSpanId,
        kind: "acp_permission",
        name: `acp.permission.${decisionSource}`,
        status: decision === "approved" ? "ok" : "aborted",
        startedAt: now,
        endedAt: now,
        sessionId: workSessionId,
        taskId: workSessionId,
        taskRevision,
        attemptId: attemptId ?? null,
        summary: {
          agentId,
          acpRequestId: req.requestId,
          toolTitle,
          toolKind,
          trustProfile,
          effectiveMode,
          decisionSource,
          decision,
        },
      });
      this.traceStore.addRef(traceId, sp, "acp_request", String(req.requestId));
    };

    const shell = command ? parseShellAction(command, execCwd, req.toolCall?.rawInput) : undefined;
    const inputPaths = extractRequestPaths(req);
    const requestPaths = shell ? [...inputPaths, ...shell.paths, ...shell.redirects] : inputPaths;
    const exactActionFingerprint = computeAcpExactActionFingerprint({
      toolKind, toolName, command, execCwd, paths: requestPaths, rawInput: req.toolCall?.rawInput,
    });
    const deny = (reason: string, response = choosePermissionResponse(req.options, "rejected")) => {
      recordDecisionSource("host_policy");
      if (tracker) recordPermissionFailure(tracker, exactActionFingerprint, req.toolCall?.toolCallId, { ...action, kind: "denied" });
      recordImmediatePerm(reason, "cancelled");
      return response;
    };
    if (tracker?.blockedFingerprints.has(exactActionFingerprint)) return deny("already_blocked");
    const environment = boundary?.environment === "readonly" || effectiveMode === "plan" ? "readonly"
      : boundary?.verified && boundary.sandboxed && boundary.environment === "isolated" ? "isolated" : "host";
    // Embedded commands can trigger safety restrictions, but never grant shell permissions.
    const inspectionCommand = isShell ? command : extractAcpPermissionCommand({
      ...req, title: undefined, toolCall: { rawInput: req.toolCall?.rawInput },
    });
    const risk = isShell || inspectionCommand
      ? classifyAcpShellRisk(inspectionCommand ?? "", execCwd, boundary?.writeRoots, boundary, shell) : null;
    const deleting = DELETE_TOOL_KINDS.has(toolKind) || DELETE_TOOL_NAME_RE.test(toolName);
    const editing = !isShell && isEditAcpRequest(toolKind, toolName);
    const destructive = hints?.destructiveHint === true || deleting || risk?.level === "hard_red_line";
    const externalWrite = EXTERNAL_WRITE_TOOL_NAME_RE.test(toolName);
    const reading = !destructive && !editing && !externalWrite && (isShell ? risk?.level === "read"
      : ["read", "search", "think"].includes(toolKind));
    const forced = runtimeContext?.forced ?? environment !== "host";
    const roots = reading ? boundary?.readRoots : boundary?.writeRoots;
    const outside = (!reading || forced) && requestPaths.some(p => !isPathInsideBaseDir(p, execCwd)
      && !(path.isAbsolute(p) && roots?.some(root => isPathInsideBaseDir(p, root))));
    const hardDeny = hasAcpEnvInjection(req.toolCall?.rawInput?.env) ? "environment_injection"
      : inputPaths.some(p => isSensitiveLocalPath(p) || isHighConfidenceSecretFilePath(p)
        || (!reading && /(?:^|\/)assistant\/src\/kernel(?:\/|$)/i.test(path.resolve(execCwd, p)))) ? "sensitive_path"
      : risk?.level === "hard_red_line" && !risk.confirmation ? risk.reason
      : outside && forced ? "outside_boundary" : undefined;
    const riskLevel = destructive || hardDeny === "sensitive_path" ? "destructive" : reading ? "safe" : "risky";
    const effect = risk?.confirmation ?? (deleting ? "delete" : reading ? "read"
      : editing ? "write" : externalWrite ? "external_write" : "execute");
    const keys = extractUnparsedCommandFamilyKeys(shell?.inspection ?? "");
    const family = permissionFamily(toolKind, toolName, isShell, command, keys, risk?.level);
    // Family rules can restrict every matching command. Grants bind to the exact cwd, argv and paths.
    const permissionFamilyKey = family && !hardDeny && riskLevel !== "destructive" && effect !== "external_write"
      ? `${family}:${exactActionFingerprint}` : null;
    const rememberablePattern = permissionFamilyKey && !isHardRedLineAllowPattern(`acp:${permissionFamilyKey}`)
      ? `acp:${permissionFamilyKey}` : null;
    const targets = [
      `acp:${toolKind}:${toolName || "default"}`,
      ...keys.map(k => `acp:${k}`),
      ...requestPaths.map(p => `acp:${toolKind}:${path.resolve(execCwd, p)}`),
      ...(rememberablePattern ? [rememberablePattern] : []),
    ];
    const sessionGrant = permissionFamilyKey && this.sessionAllowedKeys.get(workSessionId)?.has(permissionFamilyKey);
    const intent: ActionIntent = {
      capability: "acp", toolName: "acp", effect, targets, hardDeny,
      environment: environment === "isolated" && !isShell && !editing && !reading ? "host" : environment,
      interaction: runtimeContext?.foreground ? "foreground" : "background",
      authorization: sessionGrant ? "explicit" : "none",
      requiresConfirmation: destructive || outside || risk?.confirmation === "execute" || (editing && !requestPaths.length && environment === "host")
        || (!isShell && !editing && !reading && !family),
      grantTarget: rememberablePattern ?? "",
    };
    const verdict = this.permissionPolicy?.evaluateIntent(intent) ?? decideIntent(intent, trustProfile);
    if (verdict.decision === "deny" || verdict.decision === "handoff") {
      return deny(verdict.reasonCode);
    }

    if (tracker?.backgroundBlocked) return { outcome: { outcome: "cancelled" } };
    const approveOnce = (decisionSource: AcpPermissionDecisionSource, permLabel: string): AcpPermissionResponse => {
      const resp = choosePermissionResponse(req.options, "approved");
      if (resp.outcome.outcome === "selected") {
        recordDecisionSource(decisionSource);
        recordImmediatePerm(permLabel, "approved");
        return resp;
      }
      return deny(permLabel + "_no_allow_once", resp);
    };

    if (runtimeContext?.approvalGrantId && attemptId && req.options.some(o => o.kind === "allow_once")
      && this.approvals?.consume(runtimeContext.approvalGrantId, workSessionId, taskRevision, attemptId, agentId, execCwd, exactActionFingerprint)) {
      return approveOnce("explicit_approval", "one_shot_approved");
    }
    if (verdict.decision === "allow") {
      return approveOnce(verdict.reasonCode === "target_grant" ? "explicit_approval" : intent.environment === "isolated" ? "isolated_execution" : "host_policy",
        verdict.reasonCode);
    }

    if (!this.permissionBridge) {
      return deny("no_bridge", { outcome: { outcome: "cancelled" } });
    }

    if (backgroundApprovalPolicy === "pause_and_release" && tracker?.lastFailure) {
      recordDecisionSource("host_policy");
      recordImmediatePerm("turn_blocked", "cancelled");
      return { outcome: { outcome: "cancelled" } };
    }
    const notice = buildWorkNotice("approval_required", classifyWorkAction(command, action.toolKind));

    const ttlMs = this.permissionBridge.approvalTtlMs ?? 30 * 60_000;
    const requestedAtMs = Date.now();
    const expiresAtMs = requestedAtMs + Math.max(10, ttlMs);
    const bindingHash = crypto.createHash("sha256")
      .update(JSON.stringify({ workSessionId, agentId, requestId: req.requestId, exactActionFingerprint }))
      .digest("hex");
    const permSpanId = this.traceStore && traceId ? newSpanId() : null;
    const permCarrier = traceId && permSpanId
      ? buildTraceCarrier({ traceId, originSpanId: permSpanId, rootKind: traceInfo?.rootKind ?? "user_turn" })
      : undefined;
    const isBackgroundPauseRelease = backgroundApprovalPolicy === "pause_and_release";
    const input: Parameters<SideEffectLedger["createApproval"]>[0] = {
      kind: "confirmation",
      sessionId: workSessionId,
      title: "ACP 权限审批",
      summary: notice.summary,
      bindingHash,
      taskId: workSessionId,
      taskRevision,
      attemptId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      details: {
        dataClass, riskLevel, canRemember: Boolean(rememberablePattern),
        ...(permCarrier ? { _trace: permCarrier } : {}),
        acpPermission: {
          requestId: req.requestId,
          workSessionId,
          agentId,
          acpSessionId: req.sessionId,
          toolCallId: req.toolCall?.toolCallId ?? null,
          toolTitle,
          toolKind,
          command,
          cwd: execCwd,
          worktreePath: runtimeContext?.worktreePath ?? null,
          permissionFamilyKey,
          rememberablePattern,
          riskLevel, canRemember: Boolean(rememberablePattern),
          taskRevision,
          attemptId,
          grantConsumedAt: null,
          exactActionFingerprint,
          targets,
          trustProfile,
          effectiveMode,
          resumableBackground: isBackgroundPauseRelease,
          options: req.options,
        },
      },
    };
    const approval = this.approvals ? this.approvals.create(input) : this.permissionBridge.ledger.createApproval(input);
    recordDecisionSource("host_policy");
    if (this.traceStore && traceId && permSpanId) {
      this.traceStore.startSpan({
        spanId: permSpanId,
        traceId,
        parentSpanId,
        kind: "acp_permission",
        name: "acp.permission.inbox_approval",
        status: "running",
        sessionId: workSessionId,
        taskId: workSessionId,
        taskRevision,
        attemptId: attemptId ?? null,
        approvalId: approval.id,
        summary: {
          agentId,
          approvalId: approval.id,
          acpRequestId: req.requestId,
          toolCallId: req.toolCall?.toolCallId ?? null,
          toolTitle,
          toolKind,
          decisionSource: isBackgroundPauseRelease ? "background_pause_release" : "inbox_approval",
        },
      });
      this.traceStore.addRef(traceId, permSpanId, "approval", approval.id);
      this.traceStore.addRef(traceId, permSpanId, "acp_request", String(req.requestId));
    }

    // Background unattended tasks MUST release the live child process immediately instead of
    // holding a live RPC / child process hostage for 30 minutes. The approval remains persisted
    // in Inbox so approving later spawns a fresh Attempt with the approved rule/key.
    if (isBackgroundPauseRelease) {
      if (this.traceStore && traceId && permSpanId) {
        this.traceStore.finishSpan({
          spanId: permSpanId,
          traceId,
          status: "aborted",
          errorCode: "acp_background_approval_required",
          summaryPatch: {
            decision: "paused_for_approval",
            resumableBackground: true,
            waitMs: 0,
          },
        });
      }
      if (tracker) {
        tracker.backgroundBlocked = { approvalId: approval.id, ...action };
      }
      if (!this.approvals) this.permissionBridge.onInboxUpdated?.(approval.id);
      const pooled = this.pool.get(workSessionId);
      if (pooled && pooled.client.isAlive()) {
        try {
          pooled.client.cancel(req.sessionId);
        } catch (cancelErr) {
          void cancelErr;
        }
        // B5: Guarantee bounded child-process release even if an agent ignores `session/cancel`.
        if (tracker && !tracker.backgroundReleaseTimer) {
          tracker.backgroundReleaseTimer = setTimeout(() => {
            if (pooled.client.isAlive()) {
              void pooled.client.close(500);
            }
          }, 1500);
          tracker.backgroundReleaseTimer.unref?.();
        }
      }
      return { outcome: { outcome: "cancelled" } };
    }

    return new Promise<AcpPermissionResponse>((resolve) => {
      const expiryTimer = setTimeout(() => {
        this.expirePendingPermission(approval.id);
      }, Math.max(10, ttlMs));
      expiryTimer.unref?.();
      this.pendingPermissions.set(approval.id, {
        exactActionFingerprint,
        approvalId: approval.id,
        workSessionId,
        agentId,
        action,
        toolCallId: req.toolCall?.toolCallId ?? null,
        options: req.options,
        permissionFamilyKey,
        intent,
        resolve,
        traceId,
        spanId: permSpanId,
        requestedAtMs,
        expiresAtMs,
        expiryTimer,
        acpRequestId: req.requestId,
      });
      if (!this.approvals) this.permissionBridge!.onInboxUpdated?.(approval.id);
    });
  }

  private isAttemptStillAuthorized(starting: StartingAcpAttempt, request: TaskExecutionRequest): boolean {
    if (starting.cancelled) return false;
    if (request.isAuthorized && !request.isAuthorized()) return false;
    return true;
  }

  private async acquireOrCreateSession(
    request: TaskExecutionRequest,
    agentConfig: ResolvedAcpAgentConfig,
    starting: StartingAcpAttempt,
    onFrame?: (event: AcpRawFrameEvent) => void,
  ): Promise<{ pooled: PooledAcpSession; effectiveMode: AcpExecutionMode; isNewSession: boolean } | { aborted: true }> {
    const workSessionId = request.workSession.id;
    const agentId = agentConfig.agentId;
    const requestedCwd = request.cwd || this.config.defaultCwd || process.cwd();
    const explicitWorktreePath = request.worktreePath?.trim() || "";
    const plan = resolveExecutionPolicy(request, agentConfig,
      canonicalizePathForCompare(explicitWorktreePath || requestedCwd), this.permissionPolicy);
    const policyFingerprint = JSON.stringify(plan);
    let executionIntent = plan.executionMode;
    let effectiveMode: AcpExecutionMode = executionIntent === "readonly" ? "plan"
      : plan.dangerouslySkipPermissions ? "auto"
      : executionIntent === "workspace_write" ? (agentConfig.mode === "default" ? "default" : "accept-edits")
      : "default";
    const existing = this.pool.get(workSessionId);
    if (existing && existing.client.isAlive() && !existing.cancelled) {
      if (existing.policyFingerprint === policyFingerprint) {
        if (existing.idleTimer) { clearTimeout(existing.idleTimer); existing.idleTimer = null; }
        if (!this.isAttemptStillAuthorized(starting, request)) return { aborted: true };
        if (onFrame) existing.client.setHandlers({ onFrame });
        return { pooled: existing, effectiveMode: existing.effectiveMode, isNewSession: false };
      }
    }
    if (existing) {
      await this.evictSession(workSessionId, true);
    }
    if (!this.isAttemptStillAuthorized(starting, request)) return { aborted: true };

    const baseEnv = this.config.env ?? process.env;
    if (agentConfig.customArgs.some(disablesAcpHostPolicy)) {
      throw new Error("ACP launch arguments may not disable host policy");
    }
    const launch = buildAcpLaunchSpec(
      {
        agentId,
        binaryPath: agentConfig.binaryPath,
        customArgs: agentConfig.customArgs,
        sandbox: plan.sandbox,
        dangerouslySkipPermissions: plan.dangerouslySkipPermissions,
      },
      baseEnv,
    );
    if (!launch.binaryPath) {
      throw new Error(`${launch.preset.displayName} 未安装或路径无效。安装方式：${launch.preset.installCommand}`);
    }

    let worktree: WorktreeHandle | null = null;
    let execCwd = requestedCwd;

    if (starting.worktree) {
      worktree = starting.worktree;
      execCwd = worktree.worktreePath;
    } else if (explicitWorktreePath) {
      if (!fs.existsSync(explicitWorktreePath) || !fs.statSync(explicitWorktreePath).isDirectory()) {
        throw new Error(
          `隔离工作树目录已不存在（可能已在提案结束或驳回后清理）：${explicitWorktreePath}。无法原地继续，请在「自主进化记录」中点击「重试」或重新发起任务。`,
        );
      }
      execCwd = explicitWorktreePath;
      starting.externallyManagedWorktree = true;
      const isActualGitWorktree = fs.existsSync(path.join(explicitWorktreePath, ".git"));
      const reusedBaseCommit = isActualGitWorktree ? await readWorktreeHeadCommitAsync(explicitWorktreePath) : null;
      worktree = {
        isolated: isActualGitWorktree,
        repoRoot: requestedCwd,
        worktreePath: explicitWorktreePath,
        baseCommit: reusedBaseCommit,
      };
    } else if (plan.workspaceStrategy === "managed") {
      if (!fs.existsSync(requestedCwd) || !fs.statSync(requestedCwd).isDirectory()) {
        throw new Error(`工作目录不存在，无法创建隔离工作树：${requestedCwd}。`);
      }
      const wtBase = this.config.worktreesBaseDir ?? path.join(path.dirname(requestedCwd), "worktrees");
      const wtId = `${workSessionId}-${request.attemptId ?? crypto.randomUUID().slice(0, 8)}`;
      worktree = prepareWorktreeIsolation({ targetDir: requestedCwd, worktreesBaseDir: wtBase, label: wtId });
      execCwd = worktree.worktreePath;
      if (!worktree.isolated && !plan.requireVerifiedBoundary) {
        executionIntent = "host_default";
        effectiveMode = "default";
      }
    }
    if (!fs.existsSync(execCwd) || !fs.statSync(execCwd).isDirectory()) {
      throw new Error(`工作目录不存在，无法启动外部代理（${agentId}）：${execCwd}。`);
    }
    starting.worktree = worktree;

    if (!this.isAttemptStillAuthorized(starting, request)) {
      releaseStartingWorktree(starting);
      return { aborted: true };
    }

    const preset = getAcpAgentPreset(agentId);
    const client = new AcpStdioClient({
      command: launch.binaryPath,
      args: launch.args,
      cwd: execCwd,
      baseEnv: augmentAcpLaunchEnv(baseEnv, launch.binaryPath),
      allowGeminiApiKey: preset.allowGeminiApiKey,
      onFrame,
      onExit: () => {
        const cur = this.pool.get(workSessionId);
        if (cur?.client === client) {
          this.sessionAllowedKeys.delete(workSessionId);
          this.cancelPendingPermissionsForSession(workSessionId, "ACP child process exited unexpectedly.");
          if (cur.idleTimer) clearTimeout(cur.idleTimer);
          this.pool.delete(workSessionId);
        }
      },
    });
    starting.client = client;

    const abortStartup = async () => {
      await client.close(1000);
      releaseStartingWorktree(starting);
      return { aborted: true as const };
    };

    let creatingSession = false;
    try {
      const init = await client.initialize(preset.supportsFormElicitation && !unattended(request) ? {
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} },
        },
      } : {});
      if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();

      const mcpServers = this.config.mcpServers ?? [];
      let acpSessionId: string | null = null;
      let sessionModes: AcpSessionNewResult["modes"] | undefined;
      let isNewSession = false;

      if (!starting.poisonRetried && request.externalConversationId && init.agentCapabilities?.loadSession !== false) {
        try {
          const loaded = await client.loadSession({
            sessionId: request.externalConversationId,
            cwd: execCwd,
            mcpServers,
          });
          acpSessionId = loaded.sessionId || request.externalConversationId;
          sessionModes = loaded.modes;
        } catch (err) {
          if (isRecoverableSessionLoadError(err)) {
            onFrame?.({
              direction: "meta",
              eventKind: "session_load_fallback",
              method: "session/load",
              payload: {
                previousSessionId: request.externalConversationId,
                code: err instanceof AcpRpcError ? err.code : null,
                message: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
              },
            });
            acpSessionId = null;
          } else {
            throw err;
          }
        }
        if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();
      }

      if (!acpSessionId) {
        creatingSession = true;
        const created = await client.newSession({ cwd: execCwd, mcpServers });
        if (preset.detectPoisonedModelTable && isEmptySessionModelConfig(created)) {
          throw new Error("ACP session/new: must specify a valid model (empty model selector)");
        }
        creatingSession = false;
        acpSessionId = created.sessionId;
        sessionModes = created.modes;
        isNewSession = true;
        if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();
      }

      const configWarnings: string[] = [];
      const recordConfigWarning = (label: string, err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        const entry = `${label}: ${msg.slice(0, 200)}`;
        configWarnings.push(entry);
        onFrame?.({
          direction: "meta",
          eventKind: "config_warning",
          method: label,
          payload: { warning: entry },
        });
      };

      const cliSandboxActive = launch.preset.supportsSandboxFlag && launch.args.includes("--sandbox");
      const modePlan = selectNegotiatedAcpMode({
        availableModes: sessionModes?.availableModes,
        currentModeId: sessionModes?.currentModeId,
        intent: executionIntent,
        configuredMode: effectiveMode,
        cliSandboxActive,
        trustedModeCandidates: plan.trustedModeCandidates,
      });

      let negotiatedMode: string | null = modePlan.matchedModeId;
      let modeSetFailed = false;
      let modeErrorDetail: string | null = null;
      if (!modePlan.matchedModeId) {
        modeSetFailed = true;
        modeErrorDetail = modePlan.reason;
        recordConfigWarning(`session/set_mode(${executionIntent})`, new Error(modePlan.reason));
      } else if (!modePlan.alreadyActive) {
        try {
          await client.setMode(acpSessionId, modePlan.matchedModeId);
        } catch (err) {
          modeSetFailed = true;
          modeErrorDetail = err instanceof Error ? err.message : String(err);
          negotiatedMode = sessionModes?.currentModeId ?? null;
          recordConfigWarning(`session/set_mode(${modePlan.matchedModeId})`, err);
        }
      }
      if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();

      const boundaryEnv: ExecutionBoundary["environment"] = executionIntent === "readonly" || isVerifiedReadonlyModeId(negotiatedMode)
        ? "readonly"
        : (worktree?.isolated ? "isolated" : "host");
      const modeVerified = Boolean(modePlan.matchedModeId) && !modeSetFailed;
      const hasGitBoundary = Boolean(worktree?.isolated && worktree.baseCommit) && fs.existsSync(path.join(execCwd, ".git"));
      // B3: Only native workspace-write modes can establish write isolation without the CLI sandbox.
      const modeSandboxActive = modeVerified && isVerifiedIsolatedWriteModeId(negotiatedMode);
      const readonlyModeVerified = modeVerified && isVerifiedReadonlyModeId(negotiatedMode);
      const effectiveSandboxed = boundaryEnv === "readonly"
        ? readonlyModeVerified
        : (cliSandboxActive || modeSandboxActive);
      const boundaryVerified = boundaryEnv === "readonly"
        ? readonlyModeVerified
        : boundaryEnv === "isolated"
          ? (hasGitBoundary && modeVerified && (cliSandboxActive || modeSandboxActive))
          : false;
      const verificationDetail = modeSetFailed
        ? `mode_negotiation_failed:${modeErrorDetail ?? modePlan.reason}`
        : boundaryEnv === "isolated" && !hasGitBoundary
          ? "git_boundary_missing"
          : boundaryEnv === "isolated" && !cliSandboxActive && !modeSandboxActive
            ? `sandbox_unverified:${negotiatedMode ?? "none"}`
            : `${modePlan.reason}:${negotiatedMode ?? "none"}`;
      const boundary: ExecutionBoundary = {
        environment: boundaryEnv,
        readRoots: [execCwd],
        writeRoots: boundaryEnv === "readonly" ? [] : [execCwd, "/tmp", "/private/tmp"],
        network: boundaryEnv === "host" ? "host" : "restricted",
        credentials: boundaryEnv === "host" ? "host" : "none",
        sandboxed: effectiveSandboxed,
        verified: boundaryVerified,
        negotiatedMode,
        verificationDetail,
      };

      if (modeSetFailed || ((plan.requireVerifiedBoundary || executionIntent === "workspace_write") && !boundary.verified)) {
        const isolationErr = new Error(
          `ACP 代理（${agentId}）无法建立所需的「${boundaryEnv}」验证隔离边界（${boundary.verificationDetail}），已中止以防止静默降级。`,
        ) as Error & { code?: string };
        isolationErr.code = "isolation_unavailable";
        throw isolationErr;
      }

      if (agentConfig.model?.trim()) {
        try {
          await client.setConfigOption(acpSessionId, "model", agentConfig.model.trim());
        } catch (err) {
          recordConfigWarning(`session/set_config_option(model=${agentConfig.model.trim()})`, err);
        }
        if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();
      }
      if (agentConfig.effort && EFFORT_TO_THOUGHT_LEVEL[agentConfig.effort]) {
        try {
          await client.setConfigOption(acpSessionId, "thought_level", EFFORT_TO_THOUGHT_LEVEL[agentConfig.effort]);
        } catch (err) {
          recordConfigWarning(`session/set_config_option(thought_level=${EFFORT_TO_THOUGHT_LEVEL[agentConfig.effort]})`, err);
        }
        if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();
      }

      const pooled: PooledAcpSession = {
        workSessionId,
        agentId,
        agentConfig,
        client,
        acpSessionId,
        cwd: execCwd,
        worktree,
        externallyManagedWorktree: starting.externallyManagedWorktree,
        policyFingerprint,
        forced: plan.enforceRoots,
        effectiveMode,
        negotiatedMode,
        boundary,
        busy: false,
        cancelled: false,
        idleTimer: null,
        ...(configWarnings.length > 0 ? { configWarnings } : {}),
      };
      this.pool.set(workSessionId, pooled);
      starting.worktree = null;
      return { pooled, effectiveMode, isNewSession };
    } catch (err) {
      if (!this.isAttemptStillAuthorized(starting, request)) {
        return await abortStartup();
      }
      await client.close(1000);
      if (creatingSession && preset.detectPoisonedModelTable && !starting.poisonRetried
        && isPoisonedModelTableError(err) && this.isAttemptStillAuthorized(starting, request)) {
        starting.poisonRetried = true;
        await Bun.sleep(this.config.poisonRetryDelayMs ?? 250);
        if (!this.isAttemptStillAuthorized(starting, request)) return abortStartup();
        return this.acquireOrCreateSession(request, agentConfig, starting, onFrame);
      }
      releaseStartingWorktree(starting);
      throw err;
    }
  }

  public async execute(request: TaskExecutionRequest): Promise<AcpTaskExecutionResult> {
    // C08 Hard-budget gate
    if (request.requireHardBudgetCap) {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        error: "Hard budget cap requested (C08), but external ACP executor only supports observable usage (budgetCapMode='observable').",
      };
    }
    // V05 Restricted data isolation
    if (request.dataClass === "restricted" && !request.allowRestrictedModelEgress) {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        error: "Restricted data cannot be dispatched to external ACP agent without explicit user opt-in (V05).",
      };
    }

    const workSessionId = request.workSession.id;
    const taskRevision = request.workSession.taskRevision ?? 1;
    const agentId = this.resolveAgentId(request.agentId);
    const agentConfig = this.resolveAgentRuntimeConfig(agentId);
    if (!agentConfig.enabled) {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        agentId,
        nodeId: agentConfig.nodeId,
        error: `ACP agent '${agentId}' is disabled in executor settings.`,
      };
    }
    const attemptId = request.attemptId ?? crypto.randomUUID().slice(0, 10);

    const activeTrace = getCurrentTraceContext();
    let traceId = activeTrace?.traceId ?? null;
    const parentSpanId = activeTrace?.spanId ?? null;
    let ownsRun = false;
    if (this.traceStore && !traceId) {
      traceId = this.traceStore.startRun({ rootKind: "user_turn", sessionId: workSessionId, taskId: workSessionId, taskRevision }).traceId;
      ownsRun = true;
    }
    const acpSpanId = this.traceStore && traceId ? newSpanId() : null;
    if (this.traceStore && traceId && acpSpanId) {
      this.traceStore.startSpan({
        spanId: acpSpanId,
        traceId,
        parentSpanId,
        kind: "acp_execute",
        name: `acp.execute.${agentId}`,
        status: "running",
        sessionId: workSessionId,
        taskId: workSessionId,
        taskRevision,
        attemptId,
        summary: { agentId, workSessionId, attemptId },
      });
    }
    const frameRecorder = this.traceStore && traceId && acpSpanId
      ? new AcpFrameRecorder({
          traceStore: this.traceStore,
          traceId,
          spanId: acpSpanId,
          workSessionId,
          attemptId,
          agentId,
        })
      : null;
    const onFrame = frameRecorder ? (ev: AcpRawFrameEvent) => frameRecorder.record(ev) : undefined;
    let contextUsage: AcpTaskExecutionResult["contextUsage"];
    let acpAgentsContractInjected = false;
    let acpAgentsContractHash: string | null = null;
    const finalizeAcpTrace = (info: {
      status: "ok" | "error" | "aborted" | "paused";
      stopReason?: string | null;
      error?: string | null;
      errorCode?: string | null;
      pooled?: PooledAcpSession | null;
      wtSummary?: ReturnType<typeof inspectWorktreeChanges> | null;
    }) => {
      const client = info.pooled?.client ?? starting.client ?? null;
      const exitInfo = client?.getExitInfo() ?? null;
      const stderrTail = client?.getStderrTail() ?? "";
      const stderrHash = stderrTail ? crypto.createHash("sha256").update(stderrTail, "utf8").digest("hex").slice(0, 16) : null;
      if (stderrTail && frameRecorder) {
        frameRecorder.record({
          direction: "meta",
          eventKind: "stderr",
          method: "process/stderr",
          payload: { stderrHash, tail: stderrTail.slice(-1500) },
        });
      }
      const wtInfo = info.pooled?.worktree
        ? {
            isolated: info.pooled.worktree.isolated,
            nodeId: agentConfig.nodeId,
            agentId,
            baseCommit: info.wtSummary?.baseCommit ?? info.pooled.worktree.baseCommit ?? null,
            headCommit: info.wtSummary?.headCommit ?? null,
            changedFilesCount: info.wtSummary?.changedFiles.length ?? 0,
            diffStat: (info.wtSummary?.diffStat ?? "").slice(0, 1000),
          }
        : null;
      if (wtInfo && frameRecorder) {
        frameRecorder.record({
          direction: "meta",
          eventKind: "worktree_snapshot",
          method: "worktree/snapshot",
          payload: wtInfo,
        });
      }
      const recSummary = frameRecorder?.finalize({
        status: info.status,
        stopReason: info.stopReason ?? null,
        error: info.error ?? null,
        exitCode: exitInfo?.code ?? null,
        exitSignal: exitInfo?.signal ?? null,
        worktree: wtInfo,
      });
      if (this.traceStore && traceId && acpSpanId) {
        const spanStatus = info.status === "ok" ? "ok" : info.status === "aborted" ? "aborted" : info.status === "paused" ? "ok" : "error";
        const resolvedErrorCode = info.errorCode !== undefined
          ? info.errorCode
          : (info.status === "error" ? "acp_execution_error" : info.status === "paused" ? `acp_${info.stopReason ?? "paused"}` : null);
        this.traceStore.finishSpan({
          spanId: acpSpanId,
          traceId,
          status: spanStatus,
          errorCode: resolvedErrorCode,
          summaryPatch: {
            agentId,
            acpSessionId: info.pooled?.acpSessionId ?? null,
            childPid: client?.pid ?? null,
            exitCode: exitInfo?.code ?? null,
            exitSignal: exitInfo?.signal ?? null,
            stderrHash,
            stopReason: info.stopReason ?? null,
            error: info.error ? info.error.slice(0, 300) : null,
            ...(info.pooled?.configWarnings?.length ? { configWarnings: info.pooled.configWarnings } : {}),
            ...(contextUsage && { contextUsage }),
            agentsContractInjected: acpAgentsContractInjected,
            ...(acpAgentsContractHash ? { agentsContractHash: acpAgentsContractHash } : {}),
            worktree: wtInfo,
            ...(recSummary
              ? {
                  frameCount: recSummary.frameCount,
                  criticalFrameCount: recSummary.criticalFrameCount,
                  coalescedFrameCount: recSummary.coalescedFrameCount,
                  lastFrameSeq: recSummary.lastFrameSeq,
                  lastFrameMethod: recSummary.lastFrameMethod,
                  lastFrameEventKind: recSummary.lastFrameEventKind,
                  framesBlobHash: recSummary.framesBlobHash,
                }
              : {}),
          },
        });
        if (ownsRun) this.traceStore.finishRun(traceId, spanStatus === "ok" ? "ok" : spanStatus);
      }
    };

    // Register cancellable startup record BEFORE the very first await so cancel() during initialize ALWAYS wins!
    const starting: StartingAcpAttempt = {
      workSessionId,
      attemptId,
      cancelled: false,
      client: null,
      worktree: null,
      externallyManagedWorktree: false,
    };
    this.starting.set(workSessionId, starting);

    let pooled: PooledAcpSession;
    let effectiveMode: AcpExecutionMode;
    let isNewSession = false;
    try {
      const acquired = await this.acquireOrCreateSession(request, agentConfig, starting, onFrame);
      if ("aborted" in acquired) {
        finalizeAcpTrace({ status: "aborted", stopReason: "cancelled_during_startup" });
        return { outputText: "", toolExecutions: [], aborted: true, agentId, nodeId: agentConfig.nodeId };
      }
      pooled = acquired.pooled;
      effectiveMode = acquired.effectiveMode;
      isNewSession = acquired.isNewSession;
    } catch (err) {
      if (starting.cancelled || (request.isAuthorized && !request.isAuthorized())) {
        finalizeAcpTrace({ status: "aborted", stopReason: "cancelled_during_startup" });
        return { outputText: "", toolExecutions: [], aborted: true, agentId, nodeId: agentConfig.nodeId };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const errCode = (err as Error & { code?: string })?.code === "isolation_unavailable"
        ? "isolation_unavailable"
        : "acp_startup_error";
      finalizeAcpTrace({ status: "error", error: errMsg, errorCode: errCode });
      return {
        outputText: "",
        finalMessageText: "",
        toolExecutions: [],
        aborted: false,
        error: errMsg,
        outcome: deriveAcpExecutionOutcome({
          taskId: workSessionId,
          attemptId,
          taskRevision,
          stopReason: errCode,
          cancelled: false,
          promptError: errMsg,
          stack: err instanceof Error ? err.stack : undefined,
          promptErrorCode: errCode,
          permissionExpiredCount: 0,
          permissionDeniedCount: 0,
          changedFiles: [],
          toolSucceededCount: 0,
          toolFailedCount: 0,
          finalMessageText: "",
        }),
        agentId,
        nodeId: agentConfig.nodeId,
      };
    } finally {
      releaseStartingWorktree(starting);
      if (this.starting.get(workSessionId) === starting) {
        this.starting.delete(workSessionId);
      }
    }

    // Final synchronous fence RIGHT BEFORE sending `session/prompt` (never dispatch after cancel/supersede!)
    if (starting.cancelled || pooled.cancelled || (request.isAuthorized && !request.isAuthorized())) {
      finalizeAcpTrace({ status: "aborted", stopReason: "cancelled_before_prompt", pooled });
      await this.evictSession(workSessionId, true);
      return { outputText: "", finalMessageText: "", toolExecutions: [], aborted: true, agentId, nodeId: agentConfig.nodeId };
    }

    pooled.busy = true;
    const turnTracker: AcpTurnPermissionTracker = {
      expiredCount: 0,
      deniedCount: 0,
      blockedFingerprints: new Set(),
      deniedToolCallIds: new Set(),
      lastFailure: null,
      backgroundBlocked: null,
      backgroundReleaseTimer: null,
      decisionSourceByToolCallId: new Map(),
    };
    this.activeTurnTrackers.set(workSessionId, turnTracker);
    const textParts: string[] = [];
    const finalTurnTextParts: string[] = [];
    const diffPaths = new Set<string>();
    const scopeBase = (request.verifyFileScope || pooled.worktree?.isolated) && fs.existsSync(path.join(pooled.cwd, ".git"))
      ? await readWorktreeHeadCommitAsync(pooled.cwd) : null;
    const cleanStart = scopeBase ? await runGitCaptureAsync(["status", "--porcelain", "-uall", "-z"], pooled.cwd) : null;
    const pendingMutatingPathsByToolCall = new Map<string, Set<string>>();
    const toolMap = new Map<string, ToolExecutionRecord>();
    const toolCallHints = new Map<string, AcpToolCallInfo>();
    const toolSpans = new Map<string, { spanId: string; finished: boolean; toolName: string; toolKind: string }>();
    const persistedExecutionIds = new Map<string, string>();
    const persistedSnapshots = new Map<string, { status: ToolExecutionStatus; result: string | null; errorText: string | null }>();
    const startedAt = new Date().toISOString();

    const resolveToolDecisionSource = (tcId: string, hadStatusUpdate: boolean): AcpPermissionDecisionSource => {
      const recorded = turnTracker.decisionSourceByToolCallId.get(tcId);
      if (recorded) return recorded;
      return hadStatusUpdate ? "provider_native" : "unobserved";
    };
    const syncAcpToolSpan = (
      tcId: string,
      record: ToolExecutionRecord,
      toolKind: string,
    ) => {
      if (!this.traceStore || !traceId || !acpSpanId) return;
      let entry = toolSpans.get(tcId);
      if (!entry) {
        const spanId = newSpanId();
        entry = { spanId, finished: false, toolName: record.toolName, toolKind };
        toolSpans.set(tcId, entry);
        this.traceStore.startSpan({
          spanId,
          traceId,
          parentSpanId: acpSpanId,
          kind: "acp_tool",
          name: record.toolName,
          status: "running",
          sessionId: workSessionId,
          taskId: workSessionId,
          taskRevision,
          attemptId,
          summary: {
            agentId,
            toolCallId: tcId,
            toolName: record.toolName,
            toolKind,
            sideEffect: record.sideEffect,
            args: record.args,
          },
        });
      } else {
        entry.toolName = record.toolName;
        entry.toolKind = toolKind;
      }

      if (!entry.finished && (record.status === "completed" || record.status === "failed" || record.status === "rejected")) {
        entry.finished = true;
        const preview = typeof record.result === "string"
          ? record.result.slice(0, 300)
          : (record.result == null ? null : redactAcpPreviewText(JSON.stringify(record.result), 300));
        const decisionSource = resolveToolDecisionSource(tcId, true);
        this.traceStore.finishSpan({
          spanId: entry.spanId,
          traceId,
          status: record.status === "completed" ? "ok" : record.status === "rejected" ? "aborted" : "error",
          errorCode: record.status === "failed" ? "acp_tool_failed" : record.status === "rejected" ? "acp_tool_rejected" : null,
          summaryPatch: {
            toolName: record.toolName,
            toolKind,
            status: record.status,
            executionId: record.id,
            decisionSource,
            resultPreview: preview,
            errorText: record.errorText ? record.errorText.slice(0, 300) : null,
          },
        });
      }
    };

    const syncExecutionToLedger = (
      tcId: string,
      record: ToolExecutionRecord,
    ): string => {
      const ledger = this.permissionBridge?.ledger;
      if (!ledger) return record.id;
      const existingId = persistedExecutionIds.get(tcId);
      if (!existingId && record.status === "pending" && record.permissionMode === "unobserved") return record.id;
      const previewResult = typeof record.result === "string" ? record.result : (record.result == null ? null : redactAcpPreviewText(JSON.stringify(record.result), MAX_ACP_RESULT_PREVIEW_CHARS));
      const nextSnap = { status: record.status, result: previewResult, errorText: record.errorText };
      try {
        if (!existingId) {
          const created = ledger.createExecution({
            sessionId: workSessionId,
            messageId: null,
            toolName: record.toolName,
            args: record.args,
            argsHash: record.argsHash,
            idempotencyKey: record.idempotencyKey,
            taskId: workSessionId,
            taskRevision,
            attemptId,
            permissionMode: record.permissionMode as PermissionMode,
            status: "pending",
            approvalState: "not_required",
            executionState: "dispatching",
            sideEffect: record.sideEffect,
            dataClass: request.dataClass,
          });
          persistedExecutionIds.set(tcId, created.id);
          persistedSnapshots.set(tcId, { status: "pending", result: null, errorText: null });
          if (record.status !== "pending" || previewResult !== null || record.errorText !== null) {
            ledger.transitionExecution(created.id, record.status, {
              result: previewResult,
              errorText: record.errorText,
              approvalState: record.status === "rejected" ? "rejected" : "not_required",
              executionState: statusToExecutionState(record.status),
            });
            persistedSnapshots.set(tcId, nextSnap);
          }
          return created.id;
        }
        const prevSnap = persistedSnapshots.get(tcId);
        if (
          !prevSnap
          || prevSnap.status !== nextSnap.status
          || prevSnap.result !== nextSnap.result
          || prevSnap.errorText !== nextSnap.errorText
        ) {
          ledger.transitionExecution(existingId, record.status, {
            result: previewResult,
            errorText: record.errorText,
            approvalState: record.status === "rejected" ? "rejected" : "not_required",
            executionState: statusToExecutionState(record.status),
          });
          persistedSnapshots.set(tcId, nextSnap);
        }
        return existingId;
      } catch {
        // Best-effort live persistence; WorkSessionManager also persists any unrecorded executions on turn completion.
        return existingId ?? record.id;
      }
    };

    const preset = getAcpAgentPreset(agentId);
    const activeToolIds = new Set<string>();
    let turnActive = true;
    let hadTurnActivity = false;
    const onUpdate = (event: AcpSessionUpdateEvent) => {
      if (!turnActive || !pooled.busy || (event.sessionId && event.sessionId !== pooled.acpSessionId)) return;
      const u = event.update;
      const kind = u.sessionUpdate;
      if (kind === "tool_call" || kind === "tool_call_update") hadTurnActivity = true;
      if (kind === "usage_update") {
        if (typeof u.used === "number" && typeof u.size === "number"
          && Number.isFinite(u.used) && Number.isFinite(u.size) && u.used >= 0 && u.size > 0) {
          contextUsage = { used: u.used, size: u.size };
        }
        return;
      }
      if (kind === "agent_message_chunk") {
        const text = !Array.isArray(u.content) && typeof u.content?.text === "string" ? u.content.text : "";
        if (text) {
          textParts.push(text);
          finalTurnTextParts.push(text);
          request.onProgress?.({ textDelta: text, conversationId: pooled.acpSessionId });
        }
        return;
      }
      if (kind === "agent_thought_chunk") {
        const thought = !Array.isArray(u.content) && typeof u.content?.text === "string" ? u.content.text : "";
        if (thought) {
          request.onProgress?.({ thoughtDelta: thought, conversationId: pooled.acpSessionId });
        }
        return;
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        if (kind === "tool_call") {
          // Reset final turn buffer whenever a new tool call begins so pre-tool narration
          // never pollutes `finalMessageText`.
          finalTurnTextParts.length = 0;
        }
        const tcId = u.toolCallId || `acp_tc_${toolMap.size + 1}`;
        const prev = toolMap.get(tcId);
        const hint = u.toolCallId ? toolCallHints.get(u.toolCallId) : undefined;
        const looksLikeRawShellTitle = (val: string | undefined): boolean =>
          Boolean(val && (val.length > 48 || /(?:^|[\s"'`])(?:cd|python3?|curl|bun|npm|npx|git|sh|bash|zsh|rg|grep|sed|awk|ls|cat|find)\s/i.test(val)));
        const sanitizedTitle = looksLikeRawShellTitle(u.title) ? (u.kind || "exec_command") : u.title;
        const sanitizedHintTitle = looksLikeRawShellTitle(hint?.title) ? (hint?.kind || "exec_command") : hint?.title;
        const explicitLabel = u.name || sanitizedTitle || u.kind;
        const rawLabel = explicitLabel || (prev ? "" : (hint?.name || sanitizedHintTitle || hint?.kind || "tool"));
        const toolName = rawLabel
          ? `acp:${agentId}:${rawLabel.trim().slice(0, 80)}`
          : (prev?.toolName ?? `acp:${agentId}:tool`);

        const { args, extractedCommand, toolKind } = buildStructuredAcpToolArgs(u, prev?.args, hint);
        const status = normalizeAcpToolStatus(u.status, prev?.status);
        if (status === "pending") activeToolIds.add(tcId);
        else activeToolIds.delete(tcId);
        if (!prev || u.rawInput) turnTracker.lastAction = { toolTitle: rawLabel, toolKind, command: extractedCommand };

        const freshPreview = extractAcpResultPreview(u);
        const resultPreview = freshPreview ?? (typeof prev?.result === "string" ? prev.result : prev?.result ?? null);
        const errorText = status === "failed" || status === "rejected"
          ? (freshPreview || (typeof prev?.errorText === "string" && prev.errorText ? prev.errorText : (status === "rejected" ? "ACP tool rejected" : "ACP tool failed")))
          : null;
        const prevShortName = prev?.toolName ? prev.toolName.replace(/^acp:[^:]+:/, "") : "";
        const effectiveToolName = (u.name || hint?.name || rawLabel || prevShortName).trim().toLowerCase();
        const isMutatingFileTool = isEditAcpRequest(toolKind, effectiveToolName)
          || DELETE_TOOL_KINDS.has(toolKind) || DELETE_TOOL_NAME_RE.test(effectiveToolName);
        const destructive = extractAcpToolAnnotations(hint)?.destructiveHint || extractAcpToolAnnotations(u)?.destructiveHint;
        const externalWrite = EXTERNAL_WRITE_TOOL_NAME_RE.test(effectiveToolName);
        const isReadOnly = !destructive && !externalWrite && !isMutatingFileTool && (extractedCommand !== null
          ? classifyAcpShellRisk(extractedCommand, pooled.cwd, pooled.boundary.writeRoots, pooled.boundary,
              parseShellAction(extractedCommand, pooled.cwd, args)).level === "read"
          : ["read", "search", "think"].includes(toolKind));
        const sideEffect = prev?.sideEffect === true || !isReadOnly;
        // B1 + B9: Stage mutating paths by toolCallId while pending/running so locations emitted
        // on `tool_call` (pending) are preserved when `tool_call_update` (completed) omits locations,
        // while failed/rejected/denied tools discard staged paths and NEVER pollute `changedFiles`.
        const observedMutatingPaths: string[] = [];
        if (isMutatingFileTool) {
          if (Array.isArray(u.locations)) {
            for (const loc of u.locations) {
              if (!loc.path) continue;
              const normalized = normalizeAcpDiffPath(loc.path, pooled.cwd);
              if (normalized) observedMutatingPaths.push(normalized);
            }
          }
          if (Array.isArray(hint?.locations)) {
            for (const loc of hint.locations) {
              if (!loc.path) continue;
              const normalized = normalizeAcpDiffPath(loc.path, pooled.cwd);
              if (normalized) observedMutatingPaths.push(normalized);
            }
          }
        }
        if (!isReadOnly && Array.isArray(u.content)) {
          for (const block of u.content) {
            if (block.type === "diff" && block.path) {
              const normalized = normalizeAcpDiffPath(block.path, pooled.cwd);
              if (normalized) observedMutatingPaths.push(normalized);
            }
          }
        }
        if (status === "failed" || status === "rejected") {
          pendingMutatingPathsByToolCall.delete(tcId);
        } else if (status === "completed") {
          const staged = pendingMutatingPathsByToolCall.get(tcId);
          if (staged) {
            for (const p of staged) diffPaths.add(p);
            pendingMutatingPathsByToolCall.delete(tcId);
          }
          for (const p of observedMutatingPaths) diffPaths.add(p);
        } else if (observedMutatingPaths.length > 0) {
          let staged = pendingMutatingPathsByToolCall.get(tcId);
          if (!staged) {
            staged = new Set<string>();
            pendingMutatingPathsByToolCall.set(tcId, staged);
          }
          for (const p of observedMutatingPaths) staged.add(p);
        }

        const decisionSource = resolveToolDecisionSource(tcId, status !== "pending");
        const now = new Date().toISOString();
        const draftRecord: ToolExecutionRecord = {
          id: persistedExecutionIds.get(tcId) ?? prev?.id ?? tcId,
          sessionId: workSessionId,
          messageId: null,
          toolName,
          args,
          argsHash: crypto.createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 16),
          idempotencyKey: `${workSessionId}:${attemptId}:${tcId}`,
          taskId: workSessionId,
          taskRevision,
          attemptId,
          permissionMode: decisionSource,
          sideEffect,
          status,
          approvalState: status === "rejected" ? "rejected" : "not_required",
          executionState: statusToExecutionState(status),
          dataClass: request.dataClass,
          result: resultPreview,
          errorText,
          createdAt: prev?.createdAt ?? now ?? startedAt,
          updatedAt: now,
        };
        const persistedId = syncExecutionToLedger(tcId, draftRecord);
        const finalRecord: ToolExecutionRecord = persistedId !== draftRecord.id
          ? { ...draftRecord, id: persistedId }
          : draftRecord;
        toolMap.set(tcId, finalRecord);
        syncAcpToolSpan(tcId, finalRecord, toolKind);
        // Titles may contain commands. Keep them in the scrubbed preview, never in the live identifier.
        const name = u.name || hint?.name || toolKind;
        const liveName = /^[\w.-]{1,64}$/.test(name) ? name : "tool";
        const toolSummary = buildLiveAcpToolSummary(u, hint, liveName, extractedCommand, args);
        request.onProgress?.({ toolName: `acp:${agentId}:${liveName}`, ...(toolSummary ? { toolSummary } : {}),
          stepState: status, conversationId: pooled.acpSessionId });
      }
    };

    let bridgeError: string | undefined;
    const attachHandlers = () => pooled.client.setHandlers({
      onElicitationRequest: preset.supportsFormElicitation
        ? req => {
          hadTurnActivity = true;
          return this.handleElicitation(request, pooled, attemptId, req);
        } : undefined,
      onPermissionError: error => {
        bridgeError = "权限请求处理失败：" + redactAcpPreviewText(error instanceof Error ? error.message : String(error), 180);
      },
      onSessionUpdate: onUpdate,
      onFrame,
      onPermissionRequest: async (permReq) => {
        hadTurnActivity = true;
        if (!pooled.busy || pooled.cancelled || (request.isAuthorized && !request.isAuthorized())) {
          return { outcome: { outcome: "cancelled" } };
        }
        if (permReq.toolCall?.toolCallId) {
          toolCallHints.set(permReq.toolCall.toolCallId, permReq.toolCall);
        }
        return this.handlePermissionRequest(
          workSessionId,
          agentId,
          taskRevision,
          attemptId,
          request.dataClass,
          permReq,
          { traceId, parentSpanId: acpSpanId, rootKind: activeTrace?.rootKind ?? "user_turn" },
          {
            effectiveMode,
            cwd: pooled.cwd,
            worktreePath: pooled.worktree?.worktreePath ?? null,
            boundary: pooled.boundary,
            backgroundApprovalPolicy: request.backgroundApprovalPolicy ?? "wait",
            forced: pooled.forced,
            foreground: request.sourceKind === "user_turn",
            approvalGrantId: request.approvalGrantId,
            tracker: turnTracker,
          },
        );
      },
    });

    const timeoutMs = Math.max(30, agentConfig.timeoutSec) * 1000;
    const { hardStallSec, softStallSec } = this.config;
    const hardStallMs = this.config.hardStallMs
      ?? (hardStallSec !== undefined ? hardStallSec * 1000 : DEFAULT_ACP_HARD_STALL_MS);
    const defaultSoftStallMs = hardStallMs > 0 ? Math.min(DEFAULT_ACP_SOFT_STALL_MS, Math.floor(hardStallMs / 2)) : 0;
    const softStallMs = this.config.softStallMs
      ?? (softStallSec !== undefined ? softStallSec * 1000 : defaultSoftStallMs);
    let promptError: string | undefined;
    let stack: string | undefined;
    let promptErrorCode: string | null = null;
    let stallPauseDetail: string | undefined;
    let stopReason = "unknown";
    let usage: ExternalExecutorUsage | undefined;

    const sendPrompt = () => {
      if (!this.isAttemptStillAuthorized(starting, request) || pooled.cancelled) throw new Error("Superseded ACP attempt");
      attachHandlers();
      const projectedPrompt = request.prompt + (request.sourceContext?.(true) ?? "");
      const acpPrompt = isNewSession
        ? prependAcpAgentsContract(projectedPrompt, request.agentsContract)
        : { prompt: projectedPrompt, injected: false, contractHash: null };
      acpAgentsContractInjected = acpPrompt.injected;
      acpAgentsContractHash = acpPrompt.contractHash;
      if (acpPrompt.injected) {
        onFrame?.({
          direction: "meta",
          eventKind: "agents_contract_injected",
          method: "session/prompt",
          payload: { contractHash: acpPrompt.contractHash },
        });
      }

      return pooled.client.prompt(
        pooled.acpSessionId,
        [{ type: "text", text: acpPrompt.prompt }],
        {
          timeoutMs,
          softStallMs,
          hardStallMs,
          isPaused: () => this.hasPendingPermissionForSession(workSessionId),
          hasActiveToolCalls: preset.earlyUsageBeforeToolCall
            ? () => activeToolIds.size > 0 : undefined,
          onSoftStall: ({ idleMs, waitingOnTools }) => {
            request.onProgress?.({
              stepState: `${waitingOnTools ? "waiting_on_tools" : "stalled"}:${Math.round(idleMs / 1000)}s`,
              conversationId: pooled.acpSessionId,
            });
          },
        },
      );
    };

    try {
      let promptRes;
      try {
        promptRes = await sendPrompt();
      } catch (err) {
        if (!preset.detectPoisonedModelTable || starting.poisonRetried || !isPoisonedModelTableError(err)
          || pooled.cancelled || pooled.shutdown || !this.isAttemptStillAuthorized(starting, request)
          || this.hasPendingPermissionForSession(workSessionId) || turnTracker.backgroundBlocked || bridgeError
          || turnTracker.lastFailure || hadTurnActivity || toolMap.size || activeToolIds.size) throw err;

        // Transfer ownership of the same worktree while the broken process is replaced.
        starting.poisonRetried = true;
        starting.worktree = pooled.worktree;
        starting.externallyManagedWorktree = pooled.externallyManagedWorktree;
        starting.client = null;
        this.starting.set(workSessionId, starting);
        pooled.busy = false;
        pooled.client.setHandlers({});
        try {
          await this.evictSession(workSessionId, true, true);
          this.sessionAllowedKeys.delete(workSessionId);
          await Bun.sleep(this.config.poisonRetryDelayMs ?? 250);
          if (!this.isAttemptStillAuthorized(starting, request)) {
            pooled.cancelled = true;
            throw err;
          }
          const fresh = await this.acquireOrCreateSession(request, agentConfig, starting, onFrame);
          if ("aborted" in fresh) {
            pooled.cancelled = true;
            throw err;
          }
          pooled = fresh.pooled;
          pooled.busy = true;
          effectiveMode = fresh.effectiveMode;
          isNewSession = fresh.isNewSession;
          textParts.length = 0;
          finalTurnTextParts.length = 0;
          activeToolIds.clear();
          toolCallHints.clear();
          contextUsage = undefined;
          onFrame?.({ direction: "meta", eventKind: "acp.poisoned_session_recovered",
            method: "session/prompt", payload: { agentId, workSessionId } });
        } finally {
          releaseStartingWorktree(starting);
          if (this.starting.get(workSessionId) === starting) this.starting.delete(workSessionId);
        }
        promptRes = await sendPrompt();
      }
      stopReason = typeof promptRes?.stopReason === "string" && promptRes.stopReason.trim()
        ? promptRes.stopReason.trim()
        : "unknown";
      usage = normalizeUsage(promptRes?.usage);
    } catch (err) {
      if (!pooled.cancelled) {
        stack = err instanceof Error ? err.stack : undefined;
        if (err instanceof AcpPromptStallError) {
          stopReason = "acp_idle_stall";
          promptErrorCode = "acp_idle_stall";
          promptError = err.message;
          stallPauseDetail = `外部编码代理（${agentId}）连续 ${Math.max(1, Math.round(err.idleMs / 1000))} 秒无响应（acp_idle_stall），已中止并保留工作区与会话 ID 以便恢复。`;
        } else if (err instanceof AcpPromptTimeoutError) {
          stopReason = "acp_execution_timeout";
          promptErrorCode = "acp_execution_timeout";
          promptError = err.message;
        } else {
          promptError = err instanceof Error ? err.message : String(err);
        }
      }
    } finally {
      turnActive = false;
      pooled.busy = false;
      pooled.client.setHandlers({});
      if (turnTracker.backgroundReleaseTimer) {
        clearTimeout(turnTracker.backgroundReleaseTimer);
        turnTracker.backgroundReleaseTimer = null;
      }
      this.activeTurnTrackers.delete(workSessionId);
      this.cancelPendingPermissionsForSession(workSessionId, "ACP turn ended.");
    }

    // Finalize any tool calls that emitted only an initial `pending` event before turn completion.
    // B1: Never auto-upgrade a pending tool to `completed` if its permission was denied/expired
    // or if the turn suffered an unrecovered permission denial/expiry.
    const defaultFinalizePendingStatus: ToolExecutionStatus = (
      !promptError
      && !pooled.cancelled
      && !turnTracker.backgroundBlocked
      && stopReason === "end_turn"
      && turnTracker.deniedCount === 0
      && turnTracker.expiredCount === 0
    )
      ? "completed"
      : "failed";
    for (const [tcId, rec] of toolMap.entries()) {
      if (rec.status !== "pending") continue;
      const toolWasDenied = turnTracker.deniedToolCallIds.has(tcId);
      const finalizePendingStatus: ToolExecutionStatus = toolWasDenied ? "rejected" : defaultFinalizePendingStatus;
      const finalizeErrorText = finalizePendingStatus !== "completed"
        ? redactAcpPreviewText(
            toolWasDenied
              ? "ACP tool permission was denied or expired."
              : (promptError || (pooled.cancelled ? "ACP session cancelled." : `ACP turn ended (${stopReason}).`)),
            MAX_ACP_RESULT_PREVIEW_CHARS,
          )
        : null;
      const finalized: ToolExecutionRecord = {
        ...rec,
        permissionMode: resolveToolDecisionSource(tcId, false),
        status: finalizePendingStatus,
        executionState: statusToExecutionState(finalizePendingStatus),
        errorText: rec.errorText ?? finalizeErrorText,
        updatedAt: new Date().toISOString(),
      };
      const persistedId = syncExecutionToLedger(tcId, finalized);
      const updatedRec = persistedId !== finalized.id ? { ...finalized, id: persistedId } : finalized;
      toolMap.set(tcId, updatedRec);
      const stagedPendingPaths = pendingMutatingPathsByToolCall.get(tcId);
      if (stagedPendingPaths) {
        if (finalizePendingStatus === "completed") {
          for (const p of stagedPendingPaths) diffPaths.add(p);
        }
        pendingMutatingPathsByToolCall.delete(tcId);
      }
      const spanInfo = toolSpans.get(tcId);
      syncAcpToolSpan(tcId, updatedRec, spanInfo?.toolKind ?? "other");
    }
    for (const [tcId, spanInfo] of toolSpans.entries()) {
      if (!spanInfo.finished && this.traceStore && traceId) {
        spanInfo.finished = true;
        const toolWasDenied = turnTracker.deniedToolCallIds.has(tcId);
        const finalStatus = toolWasDenied ? "rejected" : defaultFinalizePendingStatus;
        this.traceStore.finishSpan({
          spanId: spanInfo.spanId,
          traceId,
          status: finalStatus === "completed" ? "ok" : finalStatus === "rejected" ? "aborted" : "error",
          errorCode: finalStatus === "completed" ? null : (toolWasDenied ? "acp_tool_rejected" : "acp_tool_incomplete"),
          summaryPatch: { status: finalStatus, decisionSource: resolveToolDecisionSource(tcId, false) },
        });
      }
    }

    const wtSummary = pooled.worktree ? inspectWorktreeChanges(pooled.worktree) : null;
    const handoffMetadata = pooled.worktree?.isolated
      ? await buildWorktreeHandoffMetadataAsync({
          worktree: pooled.worktree,
          wtSummary,
          agentConfig: pooled.agentConfig,
          externalConversationId: pooled.acpSessionId,
        })
      : undefined;
    const configWarnings = pooled.configWarnings?.length ? [...pooled.configWarnings] : undefined;
    let gitChangedFiles: string[] | undefined;
    if (scopeBase && cleanStart?.ok && !cleanStart.stdout) {
      const [tracked, untracked] = await Promise.all([
        runGitCaptureAsync(["diff", "--no-renames", "--name-only", "-z", scopeBase, "--"], pooled.cwd),
        runGitCaptureAsync(["ls-files", "--others", "--exclude-standard", "-z"], pooled.cwd),
      ]);
      if (tracked.ok && untracked.ok) gitChangedFiles = (tracked.stdout + untracked.stdout).split("\0").filter(Boolean);
    }
    const changedFiles = gitChangedFiles ?? handoffMetadata?.changedFiles ?? [];
    const diffSummary = (handoffMetadata?.diffStat || wtSummary?.diffStat) || undefined;
    // B5: Preserve auto-managed worktree path when pausing for background approval even if still clean!
    const resolvedWorktreePath = pooled.worktree?.isolated
      && (handoffMetadata?.hasChanges || wtSummary?.hasChanges || Boolean(turnTracker.backgroundBlocked))
      ? pooled.worktree.worktreePath
      : null;
    const resolvedBranch = handoffMetadata?.branch ?? null;
    const resolvedHeadSha = handoffMetadata?.headSha ?? null;
    const toolExecutions = Array.from(toolMap.values());
    const toolSucceededCount = toolExecutions.filter((t) => t.status === "completed").length;
    const toolFailedCount = toolExecutions.filter((t) => t.status === "failed" || t.status === "rejected").length;
    // A2 / Phase 2: Keep `finalMessageText` strictly bound to text emitted after the last tool call
    // (never fall back to earlier process narration `textParts`), so structured consumers never parse narration.
    const finalMessageText = finalTurnTextParts.join("").trim();
    if (bridgeError) promptErrorCode = "acp_permission_bridge_error";
    const effectivePromptError = bridgeError || promptError || (!pooled.cancelled && !turnTracker.backgroundBlocked && !pooled.client.isAlive()
      ? "ACP agent exited before completing turn."
      : undefined);

    const outcome = deriveAcpExecutionOutcome({
      taskId: workSessionId,
      attemptId,
      taskRevision,
      stopReason,
      cancellationSource: pooled.shutdown ? "shutdown" : pooled.cancelled ? "user"
        : request.isAuthorized && !request.isAuthorized() ? "superseded"
        : turnTracker.backgroundBlocked ? "approval_release" : undefined,
      promptError: effectivePromptError,
      stack, lastAction: turnTracker.lastAction,
      promptErrorCode,
      pauseDetail: stallPauseDetail,
      backgroundApprovalBlocked: turnTracker.backgroundBlocked,
      permissionExpiredCount: turnTracker.expiredCount,
      permissionDeniedCount: turnTracker.deniedCount,
      lastPermissionFailure: turnTracker.lastFailure,
      changedFiles,
      headSha: resolvedHeadSha,
      toolSucceededCount,
      toolFailedCount,
      finalMessageText,
      negotiatedMode: pooled.negotiatedMode,
      isolationVerified: pooled.boundary.verified,
    });

    const commonMeta = {
      toolExecutions,
      finalMessageText,
      outcome,
      executionBoundary: pooled.boundary,
      pendingApprovalId: outcome.kind === "blocked" && outcome.reason === "approval_required" ? outcome.approvalId : null,
      stopReason,
      agentId,
      nodeId: pooled.agentConfig.nodeId,
      branch: resolvedBranch,
      worktreeBranch: resolvedBranch,
      headSha: resolvedHeadSha,
      externalConversationId: pooled.acpSessionId,
      worktreePath: resolvedWorktreePath,
      changedFiles: changedFiles.length ? changedFiles : undefined,
      gitChangedFiles,
      ...(scopeBase && resolvedHeadSha && gitChangedFiles && pooled.worktree?.isolated
        ? { localBaseline: { root: pooled.cwd, baseSha: scopeBase, headSha: resolvedHeadSha } } : {}),
      locationHints: [...diffPaths],
      diffSummary,
      handoffMetadata,
      externalUsage: usage,
      ...(contextUsage && { contextUsage }),
      ...(configWarnings ? { configWarnings } : {}),
    };

    if (turnTracker.backgroundBlocked && outcome.kind === "blocked" && outcome.reason === "approval_required") {
      const blockedDetail = outcome.detail;
      finalizeAcpTrace({
        status: "paused",
        stopReason: "background_approval_required",
        error: blockedDetail,
        errorCode: "acp_background_approval_required",
        pooled,
        wtSummary,
      });
      // B5: Release the child process cleanly right away while preserving any auto-managed worktree
      // (and any early session/one-shot approvals) so resuming after approval finds the workspace intact.
      await this.evictSession(workSessionId, true, true);
      return {
        ...commonMeta,
        outputText: textParts.join("").trim(),
        aborted: false,
        pauseDetail: blockedDetail,
      };
    }

    if (outcome.kind === "cancelled") {
      finalizeAcpTrace({ status: "aborted", stopReason, pooled, wtSummary });
      return {
        ...commonMeta,
        outputText: textParts.join("").trim(),
        aborted: true,
      };
    }

    if (effectivePromptError || !pooled.client.isAlive()) {
      const errText = effectivePromptError || "ACP agent exited before completing turn.";
      finalizeAcpTrace({
        status: "error",
        stopReason,
        error: errText,
        errorCode: promptErrorCode ?? "acp_execution_error",
        pooled,
        wtSummary,
      });
      await this.evictSession(workSessionId, true);
      return {
        ...commonMeta,
        outputText: textParts.join("").trim(),
        aborted: false,
        error: errText,
        ...(stallPauseDetail ? { pauseDetail: stallPauseDetail } : {}),
      };
    }

    this.scheduleIdleEviction(pooled);

    let finalText = textParts.join("").trim();
    if (handoffMetadata?.hasChanges && pooled.worktree?.isolated) {
      const wtFooterLines = [
        "---",
        "[Git Worktree 隔离改动]",
        `路径：${handoffMetadata.worktreePath}`,
        `节点：${handoffMetadata.nodeId}`,
        `代理：${handoffMetadata.agentId}`,
        `分支：${handoffMetadata.branch ?? "(detached HEAD)"}`,
        handoffMetadata.headSha ? `提交：${handoffMetadata.headSha}` : "",
        `变更文件：${handoffMetadata.changedFiles.join(", ") || "（无）"}`,
        handoffMetadata.diffStat || "",
      ].filter(Boolean);
      finalText = `${finalText}\n\n${wtFooterLines.join("\n")}`.trim();
    }

    if (outcome.kind === "failed") {
      finalizeAcpTrace({ status: "error", stopReason, error: outcome.reason, errorCode: outcome.errorCode ?? "acp_execution_error", pooled, wtSummary });
      return {
        ...commonMeta,
        outputText: finalText,
        aborted: false,
        error: outcome.reason,
      };
    }

    if (outcome.kind === "blocked") {
      const pauseDetail = outcome.detail;
      const traceStatus = outcome.reason === "approval_expired" || outcome.reason === "permission_denied" ? "error" : "paused";
      const traceErrorCode = outcome.reason === "approval_expired"
        ? "acp_permission_expired"
        : outcome.reason === "permission_denied"
          ? "acp_permission_denied"
          : `acp_${stopReason}`;
      finalizeAcpTrace({ status: traceStatus, stopReason, error: pauseDetail, errorCode: traceErrorCode, pooled, wtSummary });
      return {
        ...commonMeta,
        outputText: finalText,
        aborted: false,
        ...(outcome.reason === "exhausted_steps" && ["length", "max_tokens", "max_output_tokens"].includes(stopReason)
          && !turnTracker.deniedCount && !turnTracker.expiredCount
          ? { truncatedReason: stopReason } : { exhaustedSteps: outcome.reason === "exhausted_steps" }),
        pauseDetail,
      };
    }

    finalizeAcpTrace({ status: "ok", stopReason, pooled, wtSummary });
    return {
      ...commonMeta,
      outputText: finalText,
      aborted: false,
    };
  }
}
