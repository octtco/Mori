import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { ToolHandler } from "../../kernel/tool_gateway.ts";
import type { DeliveryFeedbackRecord } from "../../types.ts";
import type { CognitiveIndex } from "../cognition/cognitive_index.ts";
import type { FeedbackLedger } from "../cognition/feedback_ledger.ts";
import { parseVaultMarkdown, serializeVaultMarkdown } from "../cognition/markdown_vault.ts";
import { formatLocalTimestamp } from "../core/rolling_context.ts";
import { getCurrentTraceContext } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import type { AcpEffortLevel, AcpExecutionMode } from "./executors/acp_executor.ts";
import {
  ALL_ACP_AGENT_IDS, DEFAULT_ACP_NODE_ID, getAcpAgentPreset, redactAcpCommandPreview, VALID_ACP_AGENT_IDS,
  type AcpAgentPresetId, type AcpAgentStatus, type AcpAuthStatus,
} from "./executors/acp_registry.ts";
import type {
  AcpAgentHealthState, AcpAgentRoutingHealth, CodingExecutorId, WorkExecutorRouter,
} from "./executors/executor_router.ts";
import type { DeviceNodeHub, DeviceNodeView } from "./device_node_hub.ts";

export interface AcpTaskKindStats {
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  pausedRuns: number;
  reworkCount: number;
  avgDurationMs: number;
}

export interface AcpEmpiricalStats {
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  pausedRuns: number;
  reworkCount: number;
  avgDurationMs: number;
  byTaskKind: Record<string, AcpTaskKindStats>;
  lastRunAt: string | null;
}

export interface AcpCapabilityCard {
  nodeId: string;
  agentId: AcpAgentPresetId;
  displayName: string;
  enabled: boolean;
  roleTag: string;
  model: string;
  mode: AcpExecutionMode;
  effort: AcpEffortLevel;
  sandbox: boolean;
  worktreeIsolation: boolean;
  available: boolean;
  authenticated: boolean;
  authStatus: AcpAuthStatus;
  ready: boolean;
  health: AcpAgentHealthState;
  consecutiveFailures: number;
  lastError: string | null;
  version: string | null;
  previousVersion: string | null;
  binaryPath: string | null;
  commandPreview: string;
  detail: string;
  needsResearch: boolean;
  versionChangedAt: string | null;
  lastProbedAt: string | null;
  stats: AcpEmpiricalStats;
}

export type AcpRosterEntry = AcpCapabilityCard;

export interface AcpCapabilityRosterSnapshot {
  generatedAt: string;
  defaultNodeId: string;
  defaultAgentId: AcpAgentPresetId;
  codingExecutor: CodingExecutorId;
  entries: AcpRosterEntry[];
  readyCount: number;
  needsResearchAgents: string[];
}

export interface AcpWorkOutcomeInput {
  workSessionId: string;
  status: string;
  executor: string;
  agentId?: string | null;
  nodeId?: string | null;
  taskKind?: string | null;
  durationMs?: number;
  errorText?: string | null;
  rework?: boolean;
  finishedAt?: string;
}

interface PersistedCapabilityCard {
  nodeId: string;
  agentId: AcpAgentPresetId;
  available: boolean;
  authenticated: boolean;
  authStatus?: AcpAuthStatus;
  version: string | null;
  lastKnownVersion: string | null;
  previousVersion: string | null;
  binaryPath: string | null;
  commandPreview: string;
  detail: string;
  needsResearch: boolean;
  versionChangedAt: string | null;
  lastProbedAt: string | null;
}

interface PersistedWorkOutcome {
  workSessionId: string;
  status: "completed" | "failed" | "paused" | "cancelled";
  executor: string;
  agentId: AcpAgentPresetId;
  nodeId: string;
  taskKind: string;
  durationMs: number;
  errorText: string | null;
  rework: boolean;
  finishedAt: string;
}

interface PersistedCapabilityState {
  schemaVersion: 1;
  cards: Record<string, PersistedCapabilityCard>;
  outcomes: PersistedWorkOutcome[];
  updatedAt: string;
}

interface MutableTaskKindCounter {
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  pausedRuns: number;
  reworkCount: number;
  durationSumMs: number;
  durationCount: number;
}

interface RecentOutcomeSample {
  status: "completed" | "failed" | "paused" | "cancelled";
  errorText: string | null;
  finishedAt: string | null;
}

interface MutableAgentStatsAccumulator {
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  pausedRuns: number;
  reworkCount: number;
  durationSumMs: number;
  durationCount: number;
  lastRunAt: string | null;
  byTaskKind: Map<string, MutableTaskKindCounter>;
  recentSamples: RecentOutcomeSample[];
}

interface WorkAttemptRow {
  attempt_id: string;
  task_id: string;
  task_revision: number;
  executor_name: string;
  attempt_status: string;
  error_text: string | null;
  brief_json: string | null;
  started_at: string;
  finished_at: string | null;
  updated_at: string;
  task_spec_json: string | null;
  session_task_kind: string | null;
}

const STATE_KEY = "acp_capability_cards_v1";
const MAX_PERSISTED_OUTCOMES = 500;
const MAX_PERSISTED_OUTCOMES_PER_AGENT = 50;
const CIRCUIT_BREAKER_WINDOW_MS = 15 * 60_000;
const AUTH_CIRCUIT_WINDOW_MS = 30 * 60_000;
const DEGRADED_WINDOW_MS = 30 * 60_000;
const AUTH_FAILURE_ERROR_RE = /(unauth|not logged in|login required|invalid api key|auth(entication|orization)? fail|401|403|quota exceeded|insufficient_quota|credit balance|billing)/i;
const VALID_AUTH_STATUSES = new Set<AcpAuthStatus>(["verified", "unverified_binary_only", "unauthenticated"]);

function isValidAuthStatus(raw: unknown): raw is AcpAuthStatus {
  return typeof raw === "string" && VALID_AUTH_STATUSES.has(raw as AcpAuthStatus);
}

function inferPersistedAuthStatus(
  agentId: AcpAgentPresetId,
  available: boolean,
  authenticated: boolean,
  rawAuthStatus?: unknown,
): AcpAuthStatus {
  if (isValidAuthStatus(rawAuthStatus)) return rawAuthStatus;
  if (!available) return "unauthenticated";
  if (authenticated) return "verified";
  return "unauthenticated";
}

function capOutcomesPerAgent(outcomes: PersistedWorkOutcome[]): PersistedWorkOutcome[] {
  if (outcomes.length <= MAX_PERSISTED_OUTCOMES_PER_AGENT) return outcomes;
  const counts = new Map<string, number>();
  const keptReversed: PersistedWorkOutcome[] = [];
  for (let i = outcomes.length - 1; i >= 0; i -= 1) {
    const item = outcomes[i]!;
    const key = makeCardKey(item.nodeId, item.agentId);
    const prev = counts.get(key) ?? 0;
    if (prev >= MAX_PERSISTED_OUTCOMES_PER_AGENT) continue;
    counts.set(key, prev + 1);
    keptReversed.push(item);
    if (keptReversed.length >= MAX_PERSISTED_OUTCOMES) break;
  }
  return keptReversed.reverse();
}

function computeAgentHealth(
  acc: MutableAgentStatsAccumulator | undefined,
  authStatus: AcpAuthStatus,
  nowMs = Date.now(),
): { health: AcpAgentHealthState; consecutiveFailures: number; lastError: string | null } {
  if (!acc || acc.recentSamples.length === 0) {
    return { health: "healthy", consecutiveFailures: 0, lastError: null };
  }
  const ordered = [...acc.recentSamples].sort((a, b) => (a.finishedAt ?? "").localeCompare(b.finishedAt ?? ""));
  let consecutiveFailures = 0;
  let lastError: string | null = null;
  let latestFailureMs = NaN;
  let hasAuthFailure = false;

  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const sample = ordered[i]!;
    if (sample.status === "cancelled") continue;
    if (sample.status === "failed") {
      consecutiveFailures += 1;
      if (!lastError && sample.errorText) lastError = sample.errorText;
      if (!Number.isFinite(latestFailureMs) && sample.finishedAt) {
        latestFailureMs = Date.parse(sample.finishedAt);
      }
      if (sample.errorText && AUTH_FAILURE_ERROR_RE.test(sample.errorText)) {
        hasAuthFailure = true;
      }
      continue;
    }
    break;
  }

  if (consecutiveFailures === 0) {
    return { health: "healthy", consecutiveFailures: 0, lastError: null };
  }

  const ageMs = Number.isFinite(latestFailureMs) ? Math.max(0, nowMs - latestFailureMs) : 0;
  if (
    hasAuthFailure
    && ageMs <= AUTH_CIRCUIT_WINDOW_MS
    && (consecutiveFailures >= 2 || (authStatus === "unverified_binary_only" && consecutiveFailures >= 1))
  ) {
    return { health: "circuit_open", consecutiveFailures, lastError };
  }
  if (consecutiveFailures >= 3 && ageMs <= CIRCUIT_BREAKER_WINDOW_MS) {
    return { health: "circuit_open", consecutiveFailures, lastError };
  }
  if (ageMs <= DEGRADED_WINDOW_MS) {
    return { health: "degraded", consecutiveFailures, lastError };
  }
  return { health: "healthy", consecutiveFailures, lastError };
}

function makeCardKey(nodeId: string, agentId: AcpAgentPresetId): string {
  return `${nodeId}::${agentId}`;
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64) || "item";
}

function normalizeNodeId(raw?: string | null): string {
  const cleaned = (raw ?? "").trim().slice(0, 80);
  return cleaned || DEFAULT_ACP_NODE_ID;
}

function normalizeTaskKind(raw?: string | null): string {
  const cleaned = (raw ?? "").trim().toLowerCase().slice(0, 64);
  return cleaned || "general";
}

function normalizeOutcomeStatus(raw: string, errorText?: string | null): "completed" | "failed" | "paused" | "cancelled" {
  const s = raw.trim().toLowerCase();
  if (s === "completed" || s === "ok" || s === "succeeded") return "completed";
  if (s === "cancelled" || s === "canceled" || s === "aborted") return "cancelled";
  if (s === "paused") {
    return errorText?.trim() ? "failed" : "paused";
  }
  return "failed";
}

function safeParseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    // Ignore corrupt JSON payloads in historical records
    return {};
  }
}

function createEmptyAccumulator(): MutableAgentStatsAccumulator {
  return {
    totalRuns: 0,
    completedRuns: 0,
    failedRuns: 0,
    pausedRuns: 0,
    reworkCount: 0,
    durationSumMs: 0,
    durationCount: 0,
    lastRunAt: null,
    byTaskKind: new Map<string, MutableTaskKindCounter>(),
    recentSamples: [],
  };
}

function createEmptyStats(): AcpEmpiricalStats {
  return {
    totalRuns: 0,
    completedRuns: 0,
    failedRuns: 0,
    pausedRuns: 0,
    reworkCount: 0,
    avgDurationMs: 0,
    byTaskKind: {},
    lastRunAt: null,
  };
}

function finalizeAccumulator(acc: MutableAgentStatsAccumulator | undefined): AcpEmpiricalStats {
  if (!acc) return createEmptyStats();
  const byTaskKind: Record<string, AcpTaskKindStats> = {};
  for (const [kind, counter] of Array.from(acc.byTaskKind.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    byTaskKind[kind] = {
      totalRuns: counter.totalRuns,
      completedRuns: counter.completedRuns,
      failedRuns: counter.failedRuns,
      pausedRuns: counter.pausedRuns,
      reworkCount: counter.reworkCount,
      avgDurationMs: counter.durationCount > 0 ? Math.round(counter.durationSumMs / counter.durationCount) : 0,
    };
  }
  return {
    totalRuns: acc.totalRuns,
    completedRuns: acc.completedRuns,
    failedRuns: acc.failedRuns,
    pausedRuns: acc.pausedRuns,
    reworkCount: acc.reworkCount,
    avgDurationMs: acc.durationCount > 0 ? Math.round(acc.durationSumMs / acc.durationCount) : 0,
    byTaskKind,
    lastRunAt: acc.lastRunAt,
  };
}

function isReworkFeedback(row: DeliveryFeedbackRecord): boolean {
  return (
    row.userFeedback === "edited"
    || row.userFeedback === "corrected"
    || row.userFeedback === "rejected"
    || row.verifiedFollowed === false
  );
}

function atomicWriteText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID().slice(0, 10)}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  return `${(sec / 60).toFixed(1)}m`;
}

/**
 * L3 Multi-ACP Capability Store & Empirical Scoreboard.
 * - Persists per-(nodeId, agentId) capability cards in `state.json` (zero new SQLite tables).
 * - Detects CLI version changes (`needsResearch = true`, `versionChangedAt`).
 * - Aggregates empirical execution stats from `work_attempts`, `delivery_feedback`, and `recordWorkOutcome`.
 * - Renders compact `[AVAILABLE ACP ROSTER]` context blocks for dynamic Companion turn injection.
 * - Optionally syncs readable Vault-valid Wiki cards under `memory/wiki/global/agents/` when explicitly requested.
 */
export class AcpCapabilityStore {
  private readonly deviceNodeHub?: DeviceNodeHub;
  private mutationVersion = 0;
  private rosterPromptCache: { key: string; value: string } | null = null;

  constructor(
    private readonly db: KernelDatabase,
    private readonly executorRouter: WorkExecutorRouter,
    private readonly feedbackLedger: FeedbackLedger,
    private readonly traceStore?: TraceStore,
    private readonly cognitiveIndex?: CognitiveIndex,
    deviceNodeHubOrOptions?: DeviceNodeHub | { deviceNodeHub?: DeviceNodeHub },
  ) {
    if (deviceNodeHubOrOptions && typeof (deviceNodeHubOrOptions as DeviceNodeHub).getNode === "function") {
      this.deviceNodeHub = deviceNodeHubOrOptions as DeviceNodeHub;
    } else if (deviceNodeHubOrOptions && typeof deviceNodeHubOrOptions === "object" && "deviceNodeHub" in deviceNodeHubOrOptions) {
      this.deviceNodeHub = deviceNodeHubOrOptions.deviceNodeHub;
    }
    this.executorRouter.setCapabilityResolver(() => this.getRoutingHealthSnapshot());
    this.executorRouter.setOnSettingsChanged(() => {
      this.invalidateRosterCache();
    });
  }

  private invalidateRosterCache(): void {
    this.mutationVersion += 1;
    this.rosterPromptCache = null;
  }

  private loadState(): PersistedCapabilityState {
    const raw = this.db.getState(STATE_KEY);
    if (!raw) {
      return { schemaVersion: 1, cards: {}, outcomes: [], updatedAt: new Date(0).toISOString() };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedCapabilityState>;
      const cards: Record<string, PersistedCapabilityCard> = {};
      if (parsed.cards && typeof parsed.cards === "object" && !Array.isArray(parsed.cards)) {
        for (const [, v] of Object.entries(parsed.cards)) {
          if (!v || typeof v !== "object") continue;
          const agentId = v.agentId as AcpAgentPresetId;
          if (!VALID_ACP_AGENT_IDS.has(agentId)) continue;
          const nodeId = normalizeNodeId(v.nodeId);
          const canonicalKey = makeCardKey(nodeId, agentId);
          cards[canonicalKey] = {
            nodeId,
            agentId,
            available: Boolean(v.available),
            authenticated: Boolean(v.authenticated),
            authStatus: inferPersistedAuthStatus(agentId, Boolean(v.available), Boolean(v.authenticated), v.authStatus),
            version: typeof v.version === "string" && v.version.trim() ? v.version.trim() : null,
            lastKnownVersion: typeof v.lastKnownVersion === "string" && v.lastKnownVersion.trim()
              ? v.lastKnownVersion.trim()
              : (typeof v.version === "string" && v.version.trim() ? v.version.trim() : null),
            previousVersion: typeof v.previousVersion === "string" && v.previousVersion.trim() ? v.previousVersion.trim() : null,
            binaryPath: typeof v.binaryPath === "string" && v.binaryPath.trim() ? v.binaryPath.trim() : null,
            commandPreview: redactAcpCommandPreview(typeof v.commandPreview === "string" ? v.commandPreview : ""),
            detail: typeof v.detail === "string" ? v.detail : "",
            needsResearch: Boolean(v.needsResearch),
            versionChangedAt: typeof v.versionChangedAt === "string" && v.versionChangedAt.trim() ? v.versionChangedAt.trim() : null,
            lastProbedAt: typeof v.lastProbedAt === "string" && v.lastProbedAt.trim() ? v.lastProbedAt.trim() : null,
          };
        }
      }
      const outcomes: PersistedWorkOutcome[] = [];
      if (Array.isArray(parsed.outcomes)) {
        for (const item of parsed.outcomes) {
          if (!item || typeof item !== "object") continue;
          const agentId = item.agentId as AcpAgentPresetId;
          if (!VALID_ACP_AGENT_IDS.has(agentId) || typeof item.workSessionId !== "string" || !item.workSessionId.trim()) {
            continue;
          }
          outcomes.push({
            workSessionId: item.workSessionId.trim(),
            status: normalizeOutcomeStatus(String(item.status ?? "failed")),
            executor: typeof item.executor === "string" ? item.executor : "acp",
            agentId,
            nodeId: normalizeNodeId(item.nodeId),
            taskKind: normalizeTaskKind(item.taskKind),
            durationMs: typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0
              ? Math.round(item.durationMs)
              : 0,
            errorText: typeof item.errorText === "string" && item.errorText.trim() ? item.errorText.trim().slice(0, 300) : null,
            rework: Boolean(item.rework),
            finishedAt: typeof item.finishedAt === "string" && item.finishedAt.trim() ? item.finishedAt.trim() : new Date().toISOString(),
          });
        }
      }
      return {
        schemaVersion: 1,
        cards,
        outcomes: capOutcomesPerAgent(outcomes),
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      };
    } catch {
      // Corrupt state falls back cleanly without breaking boot
      return { schemaVersion: 1, cards: {}, outcomes: [], updatedAt: new Date(0).toISOString() };
    }
  }

  private saveState(state: PersistedCapabilityState): void {
    state.updatedAt = new Date().toISOString();
    state.outcomes = capOutcomesPerAgent(state.outcomes);
    this.db.setState(STATE_KEY, JSON.stringify(state));
    this.invalidateRosterCache();
  }

  private resolveOutcomeAgentId(outcome: AcpWorkOutcomeInput, defaultAgentId: AcpAgentPresetId): AcpAgentPresetId | null {
    if (outcome.agentId && VALID_ACP_AGENT_IDS.has(outcome.agentId as AcpAgentPresetId)) {
      return outcome.agentId as AcpAgentPresetId;
    }
    const exec = (outcome.executor ?? "").trim();
    if (exec && VALID_ACP_AGENT_IDS.has(exec as AcpAgentPresetId)) {
      return exec as AcpAgentPresetId;
    }
    if (exec === "acp" || exec === "acp_orchestrator" || exec === "remote_node_acp" || exec === "agy_cli") {
      return defaultAgentId;
    }
    return null;
  }

  private applyProbedStatuses(
    statuses: Record<AcpAgentPresetId, AcpAgentStatus>,
    options: { writeWiki?: boolean } = {},
  ): AcpCapabilityRosterSnapshot {
    const now = new Date().toISOString();
    const settings = this.executorRouter.getSettings();
    const state = this.loadState();
    const changedAgents: Array<{ nodeId: string; agentId: AcpAgentPresetId; previousVersion: string; version: string }> = [];

    for (const agentId of ALL_ACP_AGENT_IDS) {
      const profile = settings.acpProfiles[agentId];
      const status = statuses[agentId];
      const nodeId = normalizeNodeId(profile?.nodeId);
      const key = makeCardKey(nodeId, agentId);

      // Remove stale capability cards for this agent from previous nodeIds so migrated profiles
      // never leave ghost ready entries on superseded nodes (while preserving registered remote nodes).
      for (const [existingKey, existingCard] of Object.entries(state.cards)) {
        const existingRemote = existingCard.nodeId !== DEFAULT_ACP_NODE_ID
          ? this.deviceNodeHub?.getNode(existingCard.nodeId)
          : null;
        if (existingCard.agentId === agentId && existingKey !== key && !(existingRemote && !existingRemote.isLocal)) {
          delete state.cards[existingKey];
        }
      }

      const prev = state.cards[key];
      const prevKnownVersion = prev?.lastKnownVersion ?? prev?.version ?? null;
      const nextVersion = status.version?.trim() || null;
      const versionChanged = Boolean(prevKnownVersion && nextVersion && prevKnownVersion !== nextVersion);
      const authStatus = inferPersistedAuthStatus(agentId, status.available, status.authenticated, status.authStatus);

      const nextCard: PersistedCapabilityCard = {
        nodeId,
        agentId,
        available: status.available,
        authenticated: status.authenticated,
        authStatus,
        version: nextVersion,
        lastKnownVersion: nextVersion ?? prevKnownVersion,
        previousVersion: versionChanged ? prevKnownVersion : (prev?.previousVersion ?? null),
        binaryPath: status.binaryPath,
        commandPreview: redactAcpCommandPreview(status.commandPreview),
        detail: status.detail,
        needsResearch: versionChanged ? true : (prev?.needsResearch ?? false),
        versionChangedAt: versionChanged ? now : (prev?.versionChangedAt ?? null),
        lastProbedAt: now,
      };
      state.cards[key] = nextCard;

      if (versionChanged && prevKnownVersion && nextVersion) {
        changedAgents.push({ nodeId, agentId, previousVersion: prevKnownVersion, version: nextVersion });
        this.db.appendAuditEvent({
          eventType: "acp.agent_version_changed",
          actor: "system",
          dataClass: "public",
          payload: {
            nodeId,
            agentId,
            previousVersion: prevKnownVersion,
            version: nextVersion,
            binaryPath: status.binaryPath,
          },
        });
      }
    }

    this.saveState(state);

    const activeTrace = getCurrentTraceContext();
    if (this.traceStore && activeTrace?.traceId) {
      this.traceStore.startSpan({
        traceId: activeTrace.traceId,
        parentSpanId: activeTrace.spanId ?? null,
        kind: "acp_execute",
        name: "acp.capability_refresh",
        status: "ok",
        startedAt: now,
        endedAt: new Date().toISOString(),
        summary: {
          probedCount: ALL_ACP_AGENT_IDS.length,
          versionChangedCount: changedAgents.length,
          changedAgents: changedAgents.map((c) => `${c.nodeId}/${c.agentId}:${c.previousVersion}->${c.version}`),
        },
        priority: "low",
      });
    }

    const snapshot = this.getRosterSnapshot();
    if (options.writeWiki === true) {
      this.syncWikiSummaries(snapshot);
    }
    return snapshot;
  }

  /** Probes all registered ACP agents synchronously, detects CLI version changes, persists cards in `state.json`, and optionally syncs Wiki cards. */
  public refreshStatuses(options: { writeWiki?: boolean } = {}): AcpCapabilityRosterSnapshot {
    const statuses: Record<AcpAgentPresetId, AcpAgentStatus> = this.executorRouter.probeAllStatuses();
    return this.applyProbedStatuses(statuses, options);
  }

  /** Non-blocking async probe of all registered ACP agents (safe for HTTP routes and background refreshes). */
  public async refreshStatusesAsync(
    options: { writeWiki?: boolean; forceRefresh?: boolean } = {},
  ): Promise<AcpCapabilityRosterSnapshot> {
    const statuses = await this.executorRouter.probeAllStatusesAsync({
      forceRefresh: options.forceRefresh ?? true,
    });
    return this.applyProbedStatuses(statuses, options);
  }

  /** Syncs ACP agent capabilities reported by an online remote device node (zero disk write if unchanged). */
  public syncRemoteNodeCapabilities(node: DeviceNodeView): void {
    if (node.isLocal) return;
    const nodeId = normalizeNodeId(node.nodeId);
    if (nodeId === DEFAULT_ACP_NODE_ID) return;

    const now = new Date().toISOString();
    const state = this.loadState();
    let changed = false;
    const seenAgents = new Set<AcpAgentPresetId>();

    for (const cap of node.capabilities.acpAgents) {
      const agentId = cap.agentId;
      if (!VALID_ACP_AGENT_IDS.has(agentId)) continue;
      seenAgents.add(agentId);

      const key = makeCardKey(nodeId, agentId);
      const prev = state.cards[key];
      const nextAvailable = Boolean(cap.available);
      const nextAuthenticated = Boolean(cap.authenticated);
      const rawRemoteAuth = (cap as { authStatus?: unknown }).authStatus;
      const nextAuthStatus = inferPersistedAuthStatus(agentId, nextAvailable, nextAuthenticated, rawRemoteAuth);
      const nextVersion = typeof cap.version === "string" && cap.version.trim() ? cap.version.trim() : null;
      const nextBinaryPath = typeof cap.binaryPath === "string" && cap.binaryPath.trim() ? cap.binaryPath.trim() : null;
      const nextDetail = typeof cap.detail === "string" ? cap.detail.trim() : "";

      const prevKnownVersion = prev?.lastKnownVersion ?? prev?.version ?? null;
      const versionChanged = Boolean(prevKnownVersion && nextVersion && prevKnownVersion !== nextVersion);
      const prevAuthStatus = prev
        ? inferPersistedAuthStatus(agentId, prev.available, prev.authenticated, prev.authStatus)
        : null;

      const differs = !prev
        || prev.available !== nextAvailable
        || prev.authenticated !== nextAuthenticated
        || prevAuthStatus !== nextAuthStatus
        || prev.version !== nextVersion
        || prev.binaryPath !== nextBinaryPath
        || prev.detail !== nextDetail
        || versionChanged;

      if (!differs) continue;

      state.cards[key] = {
        nodeId,
        agentId,
        available: nextAvailable,
        authenticated: nextAuthenticated,
        authStatus: nextAuthStatus,
        version: nextVersion,
        lastKnownVersion: nextVersion ?? prevKnownVersion,
        previousVersion: versionChanged ? prevKnownVersion : (prev?.previousVersion ?? null),
        binaryPath: nextBinaryPath,
        commandPreview: prev?.commandPreview ?? "",
        detail: nextDetail,
        needsResearch: versionChanged ? true : (prev?.needsResearch ?? false),
        versionChangedAt: versionChanged ? now : (prev?.versionChangedAt ?? null),
        lastProbedAt: now,
      };
      changed = true;

      if (versionChanged && prevKnownVersion && nextVersion) {
        this.db.appendAuditEvent({
          eventType: "acp.agent_version_changed",
          actor: "system",
          dataClass: "public",
          payload: {
            nodeId,
            agentId,
            previousVersion: prevKnownVersion,
            version: nextVersion,
            binaryPath: nextBinaryPath,
          },
        });
      }
    }

    for (const card of Object.values(state.cards)) {
      if (card.nodeId !== nodeId || seenAgents.has(card.agentId)) continue;
      if (card.available || card.authenticated || card.authStatus !== "unauthenticated") {
        card.available = false;
        card.authenticated = false;
        card.authStatus = "unauthenticated";
        card.detail = "远程节点未上报该代理。";
        card.lastProbedAt = now;
        changed = true;
      }
    }

    if (changed) {
      this.saveState(state);
    }
  }

  /** Marks cached capability cards for a disconnected remote node as offline (zero disk write on no-op). */
  public markRemoteNodeOffline(nodeId: string): void {
    const normalized = normalizeNodeId(nodeId);
    if (normalized === DEFAULT_ACP_NODE_ID) return;

    const state = this.loadState();
    const offlineDetail = `节点 ${normalized} 当前离线`;
    let changed = false;
    for (const card of Object.values(state.cards)) {
      if (card.nodeId !== normalized) continue;
      if (card.detail !== offlineDetail) {
        card.detail = offlineDetail;
        changed = true;
      }
    }
    if (changed) {
      this.saveState(state);
    }
  }

  /** Marks a version-changed agent's capability research as completed, clearing `needsResearch`. */
  public markResearchCompleted(agentId: AcpAgentPresetId, nodeId = DEFAULT_ACP_NODE_ID): AcpCapabilityCard | null {
    if (!VALID_ACP_AGENT_IDS.has(agentId)) return null;
    const normalizedNode = normalizeNodeId(nodeId);
    const key = makeCardKey(normalizedNode, agentId);
    const state = this.loadState();
    const card = state.cards[key];
    if (!card) return null;
    card.needsResearch = false;
    this.saveState(state);
    this.db.appendAuditEvent({
      eventType: "acp.agent_research_completed",
      actor: "system",
      dataClass: "public",
      payload: { nodeId: normalizedNode, agentId, version: card.version },
    });
    return this.getRosterSnapshot().entries.find((e) => e.nodeId === normalizedNode && e.agentId === agentId) ?? null;
  }

  /** Records a completed/paused/failed work session outcome into persisted empirical scoring state. */
  public recordWorkOutcome(outcome: AcpWorkOutcomeInput): AcpCapabilityCard | null {
    const settings = this.executorRouter.getSettings();
    const agentId = this.resolveOutcomeAgentId(outcome, settings.acpAgentId);
    if (!agentId) return null;

    const profile = settings.acpProfiles[agentId];
    const nodeId = normalizeNodeId(outcome.nodeId ?? profile?.nodeId);
    const errorText = outcome.errorText?.trim() ? outcome.errorText.trim().slice(0, 300) : null;
    const status = normalizeOutcomeStatus(outcome.status);
    const taskKind = normalizeTaskKind(outcome.taskKind);
    const durationMs = typeof outcome.durationMs === "number" && Number.isFinite(outcome.durationMs) && outcome.durationMs >= 0
      ? Math.round(outcome.durationMs)
      : 0;
    const finishedAt = outcome.finishedAt?.trim() || new Date().toISOString();

    const state = this.loadState();
    state.outcomes.push({
      workSessionId: outcome.workSessionId.trim() || `work_${crypto.randomUUID().slice(0, 8)}`,
      status,
      executor: outcome.executor || "acp",
      agentId,
      nodeId,
      taskKind,
      durationMs,
      errorText,
      rework: outcome.rework === true,
      finishedAt,
    });
    this.saveState(state);

    return this.getRosterSnapshot().entries.find((e) => e.nodeId === nodeId && e.agentId === agentId) ?? null;
  }

  private aggregateEmpiricalStats(
    state: PersistedCapabilityState,
    defaultAgentId: AcpAgentPresetId,
  ): Map<string, MutableAgentStatsAccumulator> {
    const statsByKey = new Map<string, MutableAgentStatsAccumulator>();
    const getAcc = (key: string): MutableAgentStatsAccumulator => {
      let acc = statsByKey.get(key);
      if (!acc) {
        acc = createEmptyAccumulator();
        statsByKey.set(key, acc);
      }
      return acc;
    };

    const recordSample = (sample: {
      nodeId: string;
      agentId: AcpAgentPresetId;
      taskKind: string;
      status: "completed" | "failed" | "paused" | "cancelled";
      durationMs: number | null;
      rework: boolean;
      finishedAt: string | null;
      errorText?: string | null;
    }) => {
      const key = makeCardKey(sample.nodeId, sample.agentId);
      const acc = getAcc(key);
      acc.totalRuns += 1;
      if (sample.status === "completed") acc.completedRuns += 1;
      else if (sample.status === "failed") acc.failedRuns += 1;
      else if (sample.status === "paused") acc.pausedRuns += 1;
      if (sample.rework) acc.reworkCount += 1;
      if (sample.durationMs !== null && Number.isFinite(sample.durationMs) && sample.durationMs >= 0) {
        acc.durationSumMs += sample.durationMs;
        acc.durationCount += 1;
      }
      if (sample.finishedAt && (!acc.lastRunAt || sample.finishedAt > acc.lastRunAt)) {
        acc.lastRunAt = sample.finishedAt;
      }
      acc.recentSamples.push({
        status: sample.status,
        errorText: sample.errorText ?? null,
        finishedAt: sample.finishedAt,
      });

      let kindAcc = acc.byTaskKind.get(sample.taskKind);
      if (!kindAcc) {
        kindAcc = {
          totalRuns: 0,
          completedRuns: 0,
          failedRuns: 0,
          pausedRuns: 0,
          reworkCount: 0,
          durationSumMs: 0,
          durationCount: 0,
        };
        acc.byTaskKind.set(sample.taskKind, kindAcc);
      }
      kindAcc.totalRuns += 1;
      if (sample.status === "completed") kindAcc.completedRuns += 1;
      else if (sample.status === "failed") kindAcc.failedRuns += 1;
      else if (sample.status === "paused") kindAcc.pausedRuns += 1;
      if (sample.rework) kindAcc.reworkCount += 1;
      if (sample.durationMs !== null && Number.isFinite(sample.durationMs) && sample.durationMs >= 0) {
        kindAcc.durationSumMs += sample.durationMs;
        kindAcc.durationCount += 1;
      }
    };

    // Index latest recorded outcome per workSessionId to enrich DB attempts without double-counting.
    const outcomeHintsBySession = new Map<string, PersistedWorkOutcome>();
    for (const outcome of state.outcomes) {
      outcomeHintsBySession.set(outcome.workSessionId, outcome);
    }

    const dbCoveredSessions = new Set<string>();
    const countedUnboundTaskFeedback = new Set<string>();
    const countedHintRework = new Set<string>();

    let attemptRows: WorkAttemptRow[] = [];
    try {
      attemptRows = this.db.raw.query<WorkAttemptRow, []>(
        `SELECT
           wa.id AS attempt_id,
           wa.task_id,
           wa.task_revision,
           wa.executor_name,
           wa.status AS attempt_status,
           wa.error_text,
           wa.brief_json,
           wa.started_at,
           wa.finished_at,
           wa.updated_at,
           s.task_spec_json,
           s.task_kind AS session_task_kind
         FROM work_attempts wa
         JOIN sessions s ON s.id = wa.task_id
         WHERE s.kind = 'work'
           AND wa.status NOT IN ('running', 'superseded')
         ORDER BY wa.started_at ASC`,
      ).all();
    } catch {
      // Read-only fallback if DB is closing during shutdown
      attemptRows = [];
    }

    // Batch-load delivery_feedback for all relevant taskIds in a single SQL IN(...) pass (avoids N+1 queries).
    const feedbackCache = new Map<string, DeliveryFeedbackRecord[]>();
    const allTaskIds = new Set<string>();
    for (const row of attemptRows) allTaskIds.add(row.task_id);
    for (const outcome of state.outcomes) allTaskIds.add(outcome.workSessionId);
    if (allTaskIds.size > 0) {
      const taskIdList = Array.from(allTaskIds);
      for (const id of taskIdList) feedbackCache.set(id, []);
      try {
        const CHUNK = 400;
        for (let i = 0; i < taskIdList.length; i += CHUNK) {
          const chunk = taskIdList.slice(i, i + CHUNK);
          const placeholders = chunk.map(() => "?").join(",");
          const rows = this.db.raw.query<{
            id: string;
            task_id: string;
            task_revision: number;
            attempt_id: string | null;
            rule_id: string;
            rule_version: number;
            audience: string;
            decision: string;
            delivered: number;
            artifact_id: string | null;
            artifact_version: number | null;
            verified_followed: number | null;
            user_feedback: string;
            feedback_note: string | null;
            feedback_at: string | null;
            created_at: string;
            updated_at: string;
          }, string[]>(
            `SELECT id, task_id, task_revision, attempt_id, rule_id, rule_version, audience, decision, delivered,
                    artifact_id, artifact_version, verified_followed, user_feedback, feedback_note, feedback_at,
                    created_at, updated_at
             FROM delivery_feedback
             WHERE task_id IN (${placeholders})
             ORDER BY created_at ASC, rowid ASC`,
          ).all(...chunk);
          for (const r of rows) {
            const list = feedbackCache.get(r.task_id);
            if (!list) continue;
            list.push({
              id: r.id,
              taskId: r.task_id,
              taskRevision: r.task_revision,
              attemptId: r.attempt_id,
              ruleId: r.rule_id,
              ruleVersion: r.rule_version,
              audience: r.audience as DeliveryFeedbackRecord["audience"],
              decision: r.decision as DeliveryFeedbackRecord["decision"],
              delivered: Boolean(r.delivered),
              artifactId: r.artifact_id,
              artifactVersion: r.artifact_version,
              verifiedFollowed: r.verified_followed === null ? null : Boolean(r.verified_followed),
              userFeedback: r.user_feedback as DeliveryFeedbackRecord["userFeedback"],
              feedbackNote: r.feedback_note,
              feedbackAt: r.feedback_at,
              createdAt: r.created_at,
              updatedAt: r.updated_at,
            });
          }
        }
      } catch {
        // Fallback to FeedbackLedger if direct batch query fails
        feedbackCache.clear();
      }
    }
    const getFeedback = (taskId: string): DeliveryFeedbackRecord[] => {
      let cached = feedbackCache.get(taskId);
      if (!cached) {
        cached = this.feedbackLedger.listForTask(taskId);
        feedbackCache.set(taskId, cached);
      }
      return cached;
    };

    for (const row of attemptRows) {
      const brief = safeParseJsonObject(row.brief_json);
      const spec = safeParseJsonObject(row.task_spec_json);
      // Explicitly exclude built-in internal worker runs even if taskSpec carries a stale acpAgentId.
      if (row.executor_name === "runtime_worker" || spec.executor === "internal") continue;
      const hint = outcomeHintsBySession.get(row.task_id);

      const candidateAgent = [
        typeof brief.agentId === "string" ? brief.agentId : "",
        typeof brief.acpAgentId === "string" ? brief.acpAgentId : "",
        typeof spec.acpAgentId === "string" ? spec.acpAgentId : "",
        typeof spec.executor === "string" ? spec.executor : "",
        hint?.agentId ?? "",
      ].find((id) => VALID_ACP_AGENT_IDS.has(id as AcpAgentPresetId)) as AcpAgentPresetId | undefined;

      const isAcpExecutor = row.executor_name === "acp_orchestrator"
        || row.executor_name === "remote_node_acp"
        || spec.executor === "acp"
        || spec.executor === "agy_cli"
        || Boolean(candidateAgent);
      if (!isAcpExecutor) continue;

      const agentId = candidateAgent ?? defaultAgentId;
      const nodeId = normalizeNodeId(
        (typeof brief.nodeId === "string" && brief.nodeId)
          || (typeof spec.nodeId === "string" && spec.nodeId)
          || hint?.nodeId
          || DEFAULT_ACP_NODE_ID,
      );
      const taskKind = normalizeTaskKind(
        (typeof brief.taskKind === "string" && brief.taskKind)
          || (typeof spec.taskKind === "string" && spec.taskKind)
          || row.session_task_kind
          || hint?.taskKind,
      );

      let durationMs: number | null = null;
      const startMs = Date.parse(row.started_at);
      const endMs = row.finished_at ? Date.parse(row.finished_at) : NaN;
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        durationMs = endMs - startMs;
      } else if (hint && hint.durationMs > 0) {
        durationMs = hint.durationMs;
      } else if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs === startMs) {
        durationMs = 0;
      }

      const fbRows = getFeedback(row.task_id);
      const attemptFeedback = fbRows.filter((f) => f.attemptId === row.attempt_id);
      let hasRework = attemptFeedback.some(isReworkFeedback);
      if (!hasRework && hint?.rework && !countedHintRework.has(row.task_id)) {
        hasRework = true;
        countedHintRework.add(row.task_id);
      }
      if (!hasRework && !countedUnboundTaskFeedback.has(row.task_id)) {
        const unbound = fbRows.filter((f) => !f.attemptId);
        if (unbound.some(isReworkFeedback)) {
          hasRework = true;
          countedUnboundTaskFeedback.add(row.task_id);
        }
      }

      dbCoveredSessions.add(row.task_id);
      recordSample({
        nodeId,
        agentId,
        taskKind,
        status: normalizeOutcomeStatus(row.attempt_status, row.error_text),
        durationMs,
        rework: hasRework,
        finishedAt: row.finished_at ?? row.updated_at ?? row.started_at,
        errorText: row.error_text ?? hint?.errorText ?? null,
      });
    }

    // Include outcomes recorded directly via `recordWorkOutcome` that do not already have a finished DB attempt row.
    for (const outcome of state.outcomes) {
      if (dbCoveredSessions.has(outcome.workSessionId)) continue;
      const fbRows = getFeedback(outcome.workSessionId);
      let hasRework = outcome.rework;
      if (!hasRework && !countedUnboundTaskFeedback.has(outcome.workSessionId)) {
        if (fbRows.some(isReworkFeedback)) {
          hasRework = true;
          countedUnboundTaskFeedback.add(outcome.workSessionId);
        }
      }
      recordSample({
        nodeId: outcome.nodeId,
        agentId: outcome.agentId,
        taskKind: outcome.taskKind,
        status: outcome.status,
        durationMs: outcome.durationMs,
        rework: hasRework,
        finishedAt: outcome.finishedAt,
        errorText: outcome.errorText,
      });
    }

    return statsByKey;
  }

  /** Returns the full capability & empirical scoreboard snapshot (pure read, zero subprocess spawns). */
  public getRosterSnapshot(): AcpCapabilityRosterSnapshot {
    const settings = this.executorRouter.getSettings();
    const state = this.loadState();
    const statsByKey = this.aggregateEmpiricalStats(state, settings.acpAgentId);

    const entries: AcpRosterEntry[] = [];
    const seenKeys = new Set<string>();

    for (const agentId of ALL_ACP_AGENT_IDS) {
      const profile = settings.acpProfiles[agentId];
      const preset = getAcpAgentPreset(agentId);
      const nodeId = normalizeNodeId(profile.nodeId);
      const key = makeCardKey(nodeId, agentId);
      seenKeys.add(key);

      const persisted = state.cards[key];
      const available = persisted?.available ?? false;
      const acc = statsByKey.get(key);
      const stats = finalizeAccumulator(acc);
      const baseAuthStatus: AcpAuthStatus = persisted
        ? inferPersistedAuthStatus(agentId, available, persisted.authenticated, persisted.authStatus)
        : "unauthenticated";
      // Promote unverified binary-only agents empirically once they have at least one verified completed run.
      const authStatus: AcpAuthStatus = available && baseAuthStatus === "unverified_binary_only" && stats.completedRuns > 0
        ? "verified"
        : baseAuthStatus;
      const authenticated = authStatus === "verified";
      const healthInfo = computeAgentHealth(acc, authStatus);
      const remoteNode = nodeId !== DEFAULT_ACP_NODE_ID ? this.deviceNodeHub?.getNode(nodeId) : null;
      const isRegisteredRemote = Boolean(remoteNode && !remoteNode.isLocal);
      const enabled = isRegisteredRemote
        ? Boolean(profile.enabled && remoteNode!.enabled && !remoteNode!.revoked)
        : profile.enabled;
      const ready = isRegisteredRemote
        ? Boolean(remoteNode!.online && enabled && available && authStatus !== "unauthenticated")
        : Boolean(profile.enabled && available && authStatus !== "unauthenticated");
      const detail = isRegisteredRemote && !remoteNode!.online
        ? `节点 ${nodeId} 当前离线`
        : (persisted?.detail ?? (persisted ? "" : "尚未探测该代理状态。"));

      entries.push({
        nodeId,
        agentId,
        displayName: preset.displayName,
        enabled,
        roleTag: profile.roleTag,
        model: profile.model,
        mode: profile.mode,
        effort: profile.effort,
        sandbox: profile.sandbox,
        worktreeIsolation: profile.worktreeIsolation,
        available,
        authenticated,
        authStatus,
        ready,
        health: healthInfo.health,
        consecutiveFailures: healthInfo.consecutiveFailures,
        lastError: healthInfo.lastError,
        version: persisted?.version ?? null,
        previousVersion: persisted?.previousVersion ?? null,
        binaryPath: persisted?.binaryPath ?? (profile.binaryPath || null),
        commandPreview: redactAcpCommandPreview(persisted?.commandPreview ?? ""),
        detail,
        needsResearch: persisted?.needsResearch ?? false,
        versionChangedAt: persisted?.versionChangedAt ?? null,
        lastProbedAt: persisted?.lastProbedAt ?? null,
        stats,
      });
    }

    // Preserve additional non-local node cards (registered remote device nodes reflect live online/enabled state;
    // unregistered/stale/revoked nodes remain disabled & not ready for backward compatibility).
    for (const [key, persisted] of Object.entries(state.cards)) {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const profile = settings.acpProfiles[persisted.agentId];
      const preset = getAcpAgentPreset(persisted.agentId);
      const acc = statsByKey.get(key);
      const stats = finalizeAccumulator(acc);
      const baseAuthStatus = inferPersistedAuthStatus(persisted.agentId, persisted.available, persisted.authenticated, persisted.authStatus);
      const authStatus: AcpAuthStatus = persisted.available && baseAuthStatus === "unverified_binary_only" && stats.completedRuns > 0
        ? "verified"
        : baseAuthStatus;
      const authenticated = authStatus === "verified";
      const healthInfo = computeAgentHealth(acc, authStatus);
      const remoteNode = persisted.nodeId !== DEFAULT_ACP_NODE_ID ? this.deviceNodeHub?.getNode(persisted.nodeId) : null;
      const isActiveRemote = Boolean(remoteNode && !remoteNode.isLocal && !remoteNode.revoked);
      const enabled = isActiveRemote ? remoteNode!.enabled : false;
      const ready = isActiveRemote
        ? Boolean(remoteNode!.online && remoteNode!.enabled && persisted.available && authStatus !== "unauthenticated")
        : false;
      const detail = isActiveRemote && !remoteNode!.online
        ? `节点 ${remoteNode!.nodeId} 当前离线`
        : persisted.detail;
      entries.push({
        nodeId: persisted.nodeId,
        agentId: persisted.agentId,
        displayName: preset.displayName,
        enabled,
        roleTag: profile.roleTag,
        model: profile.model,
        mode: profile.mode,
        effort: profile.effort,
        sandbox: profile.sandbox,
        worktreeIsolation: profile.worktreeIsolation,
        available: persisted.available,
        authenticated,
        authStatus,
        ready,
        health: healthInfo.health,
        consecutiveFailures: healthInfo.consecutiveFailures,
        lastError: healthInfo.lastError,
        version: persisted.version,
        previousVersion: persisted.previousVersion,
        binaryPath: persisted.binaryPath,
        commandPreview: redactAcpCommandPreview(persisted.commandPreview),
        detail,
        needsResearch: isActiveRemote ? persisted.needsResearch : false,
        versionChangedAt: persisted.versionChangedAt,
        lastProbedAt: persisted.lastProbedAt,
        stats,
      });
    }

    const defaultProfile = settings.acpProfiles[settings.acpAgentId];
    const readyCount = entries.filter((e) => e.ready).length;
    const needsResearchAgents = entries
      .filter((e) => e.needsResearch)
      .map((e) => (e.nodeId === DEFAULT_ACP_NODE_ID ? e.agentId : `${e.nodeId}/${e.agentId}`));

    return {
      generatedAt: new Date().toISOString(),
      defaultNodeId: normalizeNodeId(defaultProfile?.nodeId),
      defaultAgentId: settings.acpAgentId,
      codingExecutor: settings.codingExecutor,
      entries,
      readyCount,
      needsResearchAgents,
    };
  }

  /** Returns a lightweight health map keyed by `${nodeId}::${agentId}` for WorkExecutorRouter auto-selection. */
  public getRoutingHealthSnapshot(): Map<string, AcpAgentRoutingHealth> {
    const snapshot = this.getRosterSnapshot();
    const wikiWarnings = this.cognitiveIndex
      ? collectWikiUnavailableAcpWarnings(this.cognitiveIndex)
      : null;
    const out = new Map<string, AcpAgentRoutingHealth>();
    for (const entry of snapshot.entries) {
      out.set(makeCardKey(entry.nodeId, entry.agentId), {
        nodeId: entry.nodeId,
        agentId: entry.agentId,
        enabled: entry.enabled,
        available: entry.available,
        authenticated: entry.authenticated,
        authStatus: entry.authStatus,
        ready: entry.ready,
        health: entry.health,
        consecutiveFailures: entry.consecutiveFailures,
        lastError: entry.lastError,
        wikiUnavailable: Boolean(wikiWarnings?.has(entry.agentId)),
        totalRuns: entry.stats.totalRuns,
        completedRuns: entry.stats.completedRuns,
      });
    }
    return out;
  }

  private buildRosterCacheKey(
    maxChars: number,
    unavailableWarnings?: ReadonlyMap<string, { updatedAt: string; note?: string }>,
  ): string {
    const stateRaw = this.db.getState(STATE_KEY) ?? "";
    const settingsRaw = this.db.getState("external_executor_settings_v2")
      ?? this.db.getState("external_executor_settings_v1")
      ?? "";
    let dbWatermark = "";
    try {
      const row = this.db.raw.query<{ w: string }, []>(
        `SELECT (
           (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), '') FROM work_attempts)
           || '|' ||
           (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), '') FROM delivery_feedback)
         ) AS w`,
      ).get();
      dbWatermark = row?.w ?? "";
    } catch {
      // Fallback safely if DB is closing.
    }
    const remoteSig = this.deviceNodeHub
      ? this.deviceNodeHub
          .listNodes()
          .map((n) => `${n.nodeId}:${n.online ? 1 : 0}:${n.enabled ? 1 : 0}:${n.revoked ? 1 : 0}`)
          .sort()
          .join(",")
      : "";
    const warnSig = unavailableWarnings && unavailableWarnings.size > 0
      ? Array.from(unavailableWarnings.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([id, w]) => `${id}@${w.updatedAt}`)
          .join(",")
      : "";
    return `${this.mutationVersion}|${maxChars}|${dbWatermark}|${remoteSig}|${warnSig}|${settingsRaw}|${stateRaw}`;
  }

  /**
   * Renders a compact, cache-stable `[AVAILABLE ACP ROSTER]` block listing ready ACP agents for dynamic
   * `[TURN CONTEXT]` injection. Returns `""` when no ACP agents are ready so existing prompts stay untouched.
   * Deliberately omits volatile per-turn timestamps and memoizes output so Prompt Cache prefixes stay warm.
   */
  public renderRosterForPrompt(options: {
    maxChars?: number;
    unavailableWarnings?: ReadonlyMap<string, { updatedAt: string; note?: string }>;
  } = {}): string {
    const maxChars = Math.max(120, Math.min(8000, Math.floor(options.maxChars ?? 1600)));
    const cacheKey = this.buildRosterCacheKey(maxChars, options.unavailableWarnings);
    if (this.rosterPromptCache && this.rosterPromptCache.key === cacheKey) {
      return this.rosterPromptCache.value;
    }

    const snapshot = this.getRosterSnapshot();
    const readyEntries = snapshot.entries.filter((e) => e.ready);
    if (readyEntries.length === 0) {
      this.rosterPromptCache = { key: cacheKey, value: "" };
      return "";
    }

    const healthRank = (h: AcpAgentHealthState): number => (h === "healthy" ? 0 : h === "degraded" ? 1 : 2);
    const sorted = [...readyEntries].sort((a, b) => {
      const aWarn = options.unavailableWarnings?.has(a.agentId) ? 1 : 0;
      const bWarn = options.unavailableWarnings?.has(b.agentId) ? 1 : 0;
      if (aWarn !== bWarn) return aWarn - bWarn;
      const hDiff = healthRank(a.health) - healthRank(b.health);
      if (hDiff !== 0) return hDiff;
      const aDefault = a.agentId === snapshot.defaultAgentId && a.nodeId === snapshot.defaultNodeId ? 1 : 0;
      const bDefault = b.agentId === snapshot.defaultAgentId && b.nodeId === snapshot.defaultNodeId ? 1 : 0;
      if (aDefault !== bDefault) return bDefault - aDefault;
      const aRate = a.stats.totalRuns > 0 ? a.stats.completedRuns / a.stats.totalRuns : -1;
      const bRate = b.stats.totalRuns > 0 ? b.stats.completedRuns / b.stats.totalRuns : -1;
      if (aRate !== bRate) return bRate - aRate;
      if (a.stats.totalRuns !== b.stats.totalRuns) return b.stats.totalRuns - a.stats.totalRuns;
      return `${a.nodeId}/${a.agentId}`.localeCompare(`${b.nodeId}/${b.agentId}`);
    });

    const latestProbedIso = sorted
      .map((e) => e.lastProbedAt)
      .filter((t): t is string => Boolean(t))
      .sort()
      .at(-1) ?? null;
    const probedLabel = latestProbedIso ? formatLocalTimestamp(latestProbedIso) : "unknown";
    const header = `[AVAILABLE ACP ROSTER]\n以下为已启用且通过基础探测的 ACP 代理快照（lastProbed=${probedLabel}；ready 仅表示已启用且本机二进制/基础鉴权探测通过，若用户已明确声明某代理不可用，须以用户确认为准，并可调用 acp_agent_manage 禁用；委派格式 work_session(action="spawn", profile="coding", executor="<agentId>", nodeId="<nodeId>")）：`;
    const footer = "[/AVAILABLE ACP ROSTER]";

    const lines: string[] = [header];
    let currentLen = header.length + footer.length + 1;
    let omitted = 0;

    for (let i = 0; i < sorted.length; i += 1) {
      const e = sorted[i]!;
      const successRate = e.stats.totalRuns > 0
        ? Math.round((e.stats.completedRuns / e.stats.totalRuns) * 100)
        : null;
      const statsSummary = e.stats.totalRuns > 0
        ? `${e.stats.completedRuns}/${e.stats.totalRuns} ok (${successRate}%), rework=${e.stats.reworkCount}, avg=${formatDurationShort(e.stats.avgDurationMs)}`
        : "no runs yet";
      const warn = options.unavailableWarnings?.get(e.agentId);
      const authUnverified = e.authStatus === "unverified_binary_only";
      const parts = [
        `node=${e.nodeId}`,
        `role=${e.roleTag || "general_coding"}`,
        `model=${e.model || "default"}`,
        `ver=${e.version ?? "unknown"}`,
        `probed=${e.lastProbedAt ? formatLocalTimestamp(e.lastProbedAt) : "unknown"}`,
        `stats=${statsSummary}`,
        ...(authUnverified ? ["auth=unverified_binary_only"] : []),
        ...(e.health === "circuit_open"
          ? [`health=circuit_open(failures=${e.consecutiveFailures}; DO NOT auto-dispatch)`]
          : e.health === "degraded"
            ? [`health=degraded(failures=${e.consecutiveFailures})`]
            : []),
        ...(e.needsResearch ? ["needsResearch=true"] : []),
        ...(warn ? [`WARNING=user_reported_unavailable@${formatLocalTimestamp(warn.updatedAt)} (DO NOT auto-dispatch; disable via acp_agent_manage or verify with user)`] : []),
      ];
      const line = `- ${e.agentId} [${parts.join(" | ")}]`;
      const reserveMore = i < sorted.length - 1 ? 24 : 0;
      if (currentLen + line.length + 1 + reserveMore > maxChars) {
        omitted = sorted.length - i;
        break;
      }
      lines.push(line);
      currentLen += line.length + 1;
    }

    if (omitted > 0) {
      const moreLine = `- ... (+${omitted} more ready agent(s))`;
      if (currentLen + moreLine.length + 1 <= maxChars) {
        lines.push(moreLine);
      }
    }

    lines.push(footer);
    const rendered = lines.join("\n");
    const finalRendered = rendered.length <= maxChars
      ? rendered
      : `${rendered.slice(0, Math.max(20, maxChars - footer.length - 2)).trimEnd()}\n${footer}`;
    this.rosterPromptCache = { key: cacheKey, value: finalRendered };
    return finalRendered;
  }

  /**
   * Explicitly writes human-readable, Vault-valid Wiki cards under `memory/wiki/global/agents/`.
   * Never invoked on passive reads; only runs when explicitly requested or via `refreshStatuses({ writeWiki: true })`.
   */
  public syncWikiSummaries(snapshot = this.getRosterSnapshot()): string[] {
    const agentsDir = path.join(this.db.dataDir, "memory", "wiki", "global", "agents");
    fs.mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
    const now = new Date().toISOString();
    const writtenPaths: string[] = [];

    for (const card of snapshot.entries) {
      if (!card.enabled && !card.available && card.stats.totalRuns === 0) continue;
      const safeNode = sanitizeSegment(card.nodeId);
      const safeAgent = sanitizeSegment(card.agentId);
      const filePath = path.join(agentsDir, `${safeNode}_${safeAgent}.md`);
      const docId = `wiki_acp_agent_${safeNode}_${safeAgent}`;
      let nextVersion = 1;
      let createdAt = now;
      let supersedes: string | null = null;
      if (fs.existsSync(filePath)) {
        try {
          const existing = parseVaultMarkdown(fs.readFileSync(filePath, "utf8"), filePath);
          if (existing.state !== "malformed") {
            nextVersion = existing.version + 1;
            createdAt = existing.createdAt;
            supersedes = `${existing.id}@${existing.version}`;
          }
        } catch {
          // Rewrite cleanly if prior summary was unreadable
        }
      }

      const taskKindLines = Object.entries(card.stats.byTaskKind).map(
        ([kind, s]) => `- ${kind}: ${s.completedRuns}/${s.totalRuns} ok, failed=${s.failedRuns}, paused=${s.pausedRuns}, rework=${s.reworkCount}, avg=${formatDurationShort(s.avgDurationMs)}`,
      );
      const bodyLines = [
        `# ACP Agent · ${card.displayName} (${card.nodeId})`,
        "",
        "## 当前",
        `- Agent ID: \`${card.agentId}\``,
        `- Node ID: \`${card.nodeId}\``,
        `- Role Tag: \`${card.roleTag}\``,
        `- Ready: ${card.ready ? "yes" : "no"} (enabled=${card.enabled}, available=${card.available}, authenticated=${card.authenticated})`,
        `- Version: ${card.version ?? "unknown"}${card.previousVersion ? ` (previous: ${card.previousVersion})` : ""}`,
        `- Needs Research: ${card.needsResearch ? `yes (changed at ${card.versionChangedAt ?? "unknown"})` : "no"}`,
        `- Model / Mode / Effort: ${card.model || "default"} / ${card.mode} / ${card.effort || "default"}`,
        `- Sandbox / Worktree Isolation: ${card.sandbox ? "on" : "off"} / ${card.worktreeIsolation ? "on" : "off"}`,
        `- Binary Path: ${card.binaryPath ?? "not detected"}`,
        `- Empirical Scoreboard: ${card.stats.completedRuns}/${card.stats.totalRuns} completed, failed=${card.stats.failedRuns}, paused=${card.stats.pausedRuns}, rework=${card.stats.reworkCount}, avg=${formatDurationShort(card.stats.avgDurationMs)}`,
        ...(card.stats.lastRunAt ? [`- Last Run At: ${card.stats.lastRunAt}`] : []),
        ...(taskKindLines.length > 0 ? ["", "## 按任务类型统计", ...taskKindLines] : []),
      ];

      const serialized = serializeVaultMarkdown({
        id: docId,
        version: nextVersion,
        kind: "episode",
        key: null,
        entityKey: `acp_agent:${card.nodeId}:${card.agentId}`,
        scope: { domain: "acp_agent" },
        visibility: { kind: "global" },
        authority: "inferred",
        state: "active",
        currentStatus: card.ready ? "ready" : (card.available ? "unauthenticated" : "unavailable"),
        classification: null,
        validFrom: now.slice(0, 10),
        validTo: null,
        title: `ACP Agent · ${card.displayName} (${card.nodeId})`,
        body: bodyLines.join("\n"),
        sourceRefs: [`acp_capability:${card.nodeId}:${card.agentId}`],
        supersedes,
        promotedTo: null,
        lastEventKey: null,
        createdAt,
        updatedAt: now,
      });

      atomicWriteText(filePath, serialized);
      writtenPaths.push(filePath);
    }

    if (writtenPaths.length > 0 && this.cognitiveIndex) {
      this.cognitiveIndex.syncFromVault();
    }
    return writtenPaths;
  }
}

const ACP_AGENT_WARNING_REGEXES: Array<{ agentId: AcpAgentPresetId; regex: RegExp }> = ALL_ACP_AGENT_IDS.map((agentId) => {
  const hyphen = agentId.replace(/_/g, "-");
  return {
    agentId,
    regex: new RegExp(`(?:^|[^a-z0-9_-])(?:${agentId}|${hyphen})(?:$|[^a-z0-9_-])`, "i"),
  };
});

export function collectWikiUnavailableAcpWarnings(
  cognitiveIndex: CognitiveIndex,
): Map<string, { updatedAt: string; note?: string }> {
  const warnings = new Map<string, { updatedAt: string; note?: string }>();
  try {
    const episodes = cognitiveIndex.listVisibleActiveEpisodes({ allowRestricted: false, limit: 40 });
    for (const ep of episodes) {
      if ((ep.currentStatus ?? "").toLowerCase() !== "unavailable") continue;
      const candidates = [ep.entityKey ?? "", ep.title ?? ""].join(" ").toLowerCase();
      for (const { agentId, regex } of ACP_AGENT_WARNING_REGEXES) {
        if (regex.test(candidates)) {
          const prev = warnings.get(agentId);
          if (!prev || ep.updatedAt.localeCompare(prev.updatedAt) > 0) {
            warnings.set(agentId, { updatedAt: ep.updatedAt, note: ep.title });
          }
        }
      }
    }
  } catch {
    // Fail-open on wiki warning scan; roster rendering still proceeds.
  }
  return warnings;
}

export function createAcpAgentManageTool(deps: {
  executorRouter: WorkExecutorRouter;
  acpCapabilityStore: AcpCapabilityStore;
  onProfileChanged?: () => void;
}): ToolHandler {
  return {
    descriptor: {
      name: "acp_agent_manage",
      description:
        "查看或更新本机 ACP 代理的启用状态（单一事实源）。当用户明确告知某个 ACP（如 claude_code、opencode、pi）当前不可用或重新可用时，立即调用 action=set_enabled 同步开关，避免静态 roster 与用户确认冲突。",
      parameters: {
        type: "object",
        required: ["action"],
        additionalProperties: false,
        properties: {
          action: {
            type: "string",
            enum: ["list", "set_enabled"],
            description: "执行动作：list 列出全部 ACP 状态；set_enabled 启用或禁用指定 ACP。",
          },
          agentId: {
            type: "string",
            enum: [...ALL_ACP_AGENT_IDS],
            description: "目标 ACP 代理 ID（action=set_enabled 必填）。",
          },
          enabled: {
            type: "boolean",
            description: "是否启用该 ACP 代理（action=set_enabled 必填）。",
          },
          reason: {
            type: "string",
            minLength: 1,
            maxLength: 300,
            description: "可选：变更原因（如用户明确确认不可用）。",
          },
        },
      },
      defaultPermission: "auto_allow",
      sideEffect: true,
      egressTarget: "local",
      resultDataClass: "public",
    },
    async execute(args) {
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (action === "list") {
        const snap = deps.acpCapabilityStore.getRosterSnapshot();
        return {
          output: {
            generatedAt: formatLocalTimestamp(snap.generatedAt),
            readyCount: snap.readyCount,
            agents: snap.entries.map((e) => ({
              agentId: e.agentId,
              nodeId: e.nodeId,
              displayName: e.displayName,
              enabled: e.enabled,
              ready: e.ready,
              available: e.available,
              authenticated: e.authenticated,
              authStatus: e.authStatus,
              health: e.health,
              roleTag: e.roleTag,
              lastProbedAt: e.lastProbedAt ? formatLocalTimestamp(e.lastProbedAt) : null,
              detail: e.detail,
            })),
          },
          dataClass: "public",
        };
      }
      if (action === "set_enabled") {
        const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
        if (!VALID_ACP_AGENT_IDS.has(agentId as AcpAgentPresetId)) {
          throw new Error(`Unsupported agentId: '${agentId}'.`);
        }
        if (typeof args.enabled !== "boolean") {
          throw new Error("'enabled' must be a boolean.");
        }
        deps.executorRouter.updateProfile(agentId as AcpAgentPresetId, { enabled: args.enabled });
        try {
          deps.onProfileChanged?.();
        } catch {
          // Fingerprint refresh is fail-open.
        }
        const snap = deps.acpCapabilityStore.getRosterSnapshot();
        const updated = snap.entries.find((e) => e.agentId === agentId && e.nodeId === DEFAULT_ACP_NODE_ID) ?? null;
        return {
          output: {
            updated: true,
            agentId,
            enabled: args.enabled,
            reason: typeof args.reason === "string" ? args.reason.trim() : null,
            ready: updated?.ready ?? false,
            readyAgents: snap.entries.filter((e) => e.ready).map((e) => `${e.nodeId}/${e.agentId}`),
          },
          dataClass: "public",
        };
      }
      throw new Error(`Unsupported acp_agent_manage action: '${action}'.`);
    },
  };
}
