import type { KernelDatabase } from "../../../kernel/db.ts";
import type { BudgetCapMode, ExecutorCapabilities, NodeExecutionPolicy } from "../../../types.ts";
import type { TaskExecutionRequest, TaskExecutionResult, TaskExecutor } from "../../extensions/types.ts";
import type { DeviceNodeHub } from "../device_node_hub.ts";
import { AcpExecutor } from "./acp_executor.ts";
import type { AcpAgentPresetId, AcpAgentPresetMeta, AcpAgentProfile, AcpEffortLevel, AcpExecutionMode } from "../../contracts/acp.ts";
import {
  ALL_ACP_AGENT_IDS, clearAcpProbeCache, createDefaultAcpAgentProfile, createDefaultAcpProfiles,
  DEFAULT_ACP_NODE_ID, DEFAULT_ACP_PROBE_CACHE_TTL_MS, detectSensitiveAcpArgs, getAcpAgentPreset, listAcpAgentPresets,
  parseArgsString, redactAcpCommandPreview, VALID_ACP_AGENT_IDS,
  type AcpAgentStatus, type AcpAuthStatus,
} from "../../policy/acp_registry.ts";
import { RemoteNodeExecutor } from "./remote_node_executor.ts";

export type CodingExecutorId = "internal" | "acp";
export type AcpAgentHealthState = "healthy" | "degraded" | "circuit_open";

export interface AcpAgentRoutingHealth {
  nodeId: string;
  agentId: AcpAgentPresetId;
  enabled: boolean;
  available: boolean;
  authenticated: boolean;
  authStatus: AcpAuthStatus;
  ready: boolean;
  health: AcpAgentHealthState;
  consecutiveFailures: number;
  lastError: string | null;
  wikiUnavailable?: boolean;
  totalRuns: number;
  completedRuns: number;
}

export interface ExternalExecutorSettings {
  codingExecutor: CodingExecutorId;
  acpAgentId: AcpAgentPresetId;
  acpBinaryPath: string;
  acpCustomArgs: string;
  acpMode: AcpExecutionMode;
  acpModel: string;
  acpEffort: AcpEffortLevel;
  acpSandbox: boolean;
  acpWorktreeIsolation: boolean;
  acpTimeoutSec: number;
  acpIdleTtlSec: number;
  acpProfiles: Record<AcpAgentPresetId, AcpAgentProfile>;
}

export interface ExecutorSettingsSnapshot {
  settings: ExternalExecutorSettings;
  acpStatus: AcpAgentStatus;
  acpStatuses?: Record<AcpAgentPresetId, AcpAgentStatus>;
  acpPresets: AcpAgentPresetMeta[];
  availableExecutors: Array<{
    id: CodingExecutorId;
    name: string;
    budgetCapMode: BudgetCapMode;
    capabilities: ExecutorCapabilities;
  }>;
}

const STATE_KEY = "external_executor_settings_v2";
const LEGACY_STATE_KEY = "external_executor_settings_v1";
const VALID_MODES = new Set<AcpExecutionMode>(["default", "accept-edits", "auto", "plan"]);
const VALID_EFFORTS = new Set<AcpEffortLevel>(["", "low", "medium", "high", "xhigh", "max"]);

function createDefaultSettings(defaultCodingExecutor: CodingExecutorId = "internal"): ExternalExecutorSettings {
  const acpProfiles = createDefaultAcpProfiles();
  const active = acpProfiles.agy;
  return {
    codingExecutor: defaultCodingExecutor,
    acpAgentId: "agy",
    acpBinaryPath: active.binaryPath,
    acpCustomArgs: active.customArgs,
    acpMode: active.mode,
    acpModel: active.model,
    acpEffort: active.effort,
    acpSandbox: active.sandbox,
    acpWorktreeIsolation: active.worktreeIsolation,
    acpTimeoutSec: active.timeoutSec,
    acpIdleTtlSec: 600,
    acpProfiles,
  };
}

function cloneProfiles(
  profiles?: Partial<Record<AcpAgentPresetId, AcpAgentProfile>>,
): Record<AcpAgentPresetId, AcpAgentProfile> {
  const defaults = createDefaultAcpProfiles();
  if (!profiles) return defaults;
  for (const id of ALL_ACP_AGENT_IDS) {
    if (profiles[id]) {
      defaults[id] = { ...defaults[id], ...profiles[id], agentId: id };
    }
  }
  return defaults;
}

function parseBooleanField(fieldName: string, value: unknown, fallback: boolean, strict: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (!strict) return fallback;
  throw new Error(`${fieldName} must be a boolean.`);
}

function sanitizeCustomArgsField(fieldName: string, value: unknown, strict: boolean): string {
  const raw = String(value).trim();
  const clipped = raw.slice(0, 500);
  const secretReason = detectSensitiveAcpArgs(raw) ?? detectSensitiveAcpArgs(clipped);
  if (secretReason) {
    if (strict) {
      throw new Error(`${fieldName}: ${secretReason}`);
    }
    return redactAcpCommandPreview(clipped).slice(0, 500);
  }
  return clipped;
}

function sanitizeProfilePatch(
  agentId: AcpAgentPresetId,
  patch: Record<string, unknown>,
  base: AcpAgentProfile,
  strict = true,
): AcpAgentProfile {
  const next: AcpAgentProfile = { ...base, agentId };
  if (patch.enabled !== undefined) next.enabled = parseBooleanField(`enabled for ${agentId}`, patch.enabled, base.enabled, strict);
  if (patch.nodeId !== undefined) {
    const cleaned = String(patch.nodeId).trim().slice(0, 80);
    next.nodeId = cleaned || DEFAULT_ACP_NODE_ID;
  }
  if (patch.roleTag !== undefined) {
    next.roleTag = String(patch.roleTag).trim().slice(0, 80) || createDefaultAcpAgentProfile(agentId).roleTag;
  }
  if (patch.binaryPath !== undefined) next.binaryPath = String(patch.binaryPath).trim().slice(0, 300);
  if (patch.customArgs !== undefined) next.customArgs = sanitizeCustomArgsField(`customArgs for ${agentId}`, patch.customArgs, strict);
  if (patch.mode !== undefined) {
    if (!VALID_MODES.has(patch.mode as AcpExecutionMode)) {
      throw new Error(`Invalid acpMode for ${agentId}: ${String(patch.mode)}`);
    }
    next.mode = patch.mode as AcpExecutionMode;
  }
  if (patch.model !== undefined) next.model = String(patch.model).trim().slice(0, 120);
  if (patch.effort !== undefined) {
    if (!VALID_EFFORTS.has(patch.effort as AcpEffortLevel)) {
      throw new Error(`Invalid acpEffort for ${agentId}: ${String(patch.effort)}`);
    }
    next.effort = patch.effort as AcpEffortLevel;
  }
  if (patch.sandbox !== undefined) next.sandbox = parseBooleanField(`sandbox for ${agentId}`, patch.sandbox, base.sandbox, strict);
  if (patch.worktreeIsolation !== undefined) {
    next.worktreeIsolation = parseBooleanField(`worktreeIsolation for ${agentId}`, patch.worktreeIsolation, base.worktreeIsolation, strict);
  }
  if (patch.timeoutSec !== undefined) {
    const n = Number(patch.timeoutSec);
    if (!Number.isFinite(n) || n < 30 || n > 3600) {
      throw new Error(`timeoutSec for ${agentId} must be between 30 and 3600.`);
    }
    next.timeoutSec = Math.floor(n);
  }
  return next;
}

function mirrorActiveProfileToTopLevel(settings: ExternalExecutorSettings): ExternalExecutorSettings {
  const active = settings.acpProfiles[settings.acpAgentId] ?? createDefaultAcpAgentProfile(settings.acpAgentId);
  return {
    ...settings,
    acpBinaryPath: active.binaryPath,
    acpCustomArgs: active.customArgs,
    acpMode: active.mode,
    acpModel: active.model,
    acpEffort: active.effort,
    acpSandbox: active.sandbox,
    acpWorktreeIsolation: active.worktreeIsolation,
    acpTimeoutSec: active.timeoutSec,
  };
}

function sanitizeSettings(patch: Record<string, unknown>, base: ExternalExecutorSettings, strict = true): ExternalExecutorSettings {
  const nextProfiles = cloneProfiles(base.acpProfiles);
  const next: ExternalExecutorSettings = {
    ...base,
    acpProfiles: nextProfiles,
  };

  if (patch.codingExecutor !== undefined) {
    const raw = String(patch.codingExecutor);
    if (raw === "internal") next.codingExecutor = "internal";
    else if (raw === "acp" || raw === "agy_cli") next.codingExecutor = "acp";
    else throw new Error(`Unsupported codingExecutor: ${raw}`);
  }

  const hasProfilesPatch = Boolean(patch.acpProfiles && typeof patch.acpProfiles === "object" && !Array.isArray(patch.acpProfiles));
  if (hasProfilesPatch) {
    const rawMap = patch.acpProfiles as Record<string, unknown>;
    for (const [key, rawProfile] of Object.entries(rawMap)) {
      if (!VALID_ACP_AGENT_IDS.has(key as AcpAgentPresetId)) continue;
      if (!rawProfile || typeof rawProfile !== "object" || Array.isArray(rawProfile)) continue;
      const agentId = key as AcpAgentPresetId;
      nextProfiles[agentId] = sanitizeProfilePatch(agentId, rawProfile as Record<string, unknown>, nextProfiles[agentId], strict);
    }
  }

  if (patch.acpAgentId !== undefined) {
    const raw = String(patch.acpAgentId) as AcpAgentPresetId;
    if (!VALID_ACP_AGENT_IDS.has(raw)) throw new Error(`Unsupported acpAgentId: ${raw}`);
    next.acpAgentId = raw;
  }

  if (patch.acpIdleTtlSec !== undefined) {
    const n = Number(patch.acpIdleTtlSec);
    if (!Number.isFinite(n) || n < 0 || n > 3600) throw new Error("acpIdleTtlSec must be between 0 and 3600.");
    next.acpIdleTtlSec = Math.floor(n);
  }

  // Apply explicit legacy top-level overrides onto the active agent's profile so legacy callers
  // and pre-multi-profile state.json migrate losslessly into `acpProfiles[acpAgentId]`.
  // When `patch.acpProfiles[activeId]` was ALSO provided (e.g. round-tripping `getSettings()`),
  // never let unchanged stale top-level legacy fields clobber edits made inside `acpProfiles[activeId]`.
  const activeId = next.acpAgentId;
  const rawActiveProfilePatch = hasProfilesPatch
    ? (patch.acpProfiles as Record<string, unknown>)[activeId]
    : undefined;
  const activeProfilePatched = Boolean(
    rawActiveProfilePatch && typeof rawActiveProfilePatch === "object" && !Array.isArray(rawActiveProfilePatch),
  );
  const baseActiveProfile = base.acpProfiles[activeId] ?? createDefaultAcpAgentProfile(activeId);
  const activeProfile = { ...nextProfiles[activeId] };
  let touchedActiveLegacyField = false;

  const shouldApplyLegacyField = <K extends keyof AcpAgentProfile>(
    profileKey: K,
    parsedLegacyVal: AcpAgentProfile[K],
    baseTopLevelVal: AcpAgentProfile[K],
  ): boolean => {
    if (!activeProfilePatched) return true;
    const profileFieldEdited = activeProfile[profileKey] !== baseActiveProfile[profileKey];
    if (profileFieldEdited) return false;
    return parsedLegacyVal !== baseTopLevelVal;
  };

  const binPath = patch.acpBinaryPath ?? patch.agyBinaryPath;
  if (binPath !== undefined) {
    const parsed = String(binPath).trim().slice(0, 300);
    if (shouldApplyLegacyField("binaryPath", parsed, base.acpBinaryPath)) {
      activeProfile.binaryPath = parsed;
      touchedActiveLegacyField = true;
    }
  }
  if (patch.acpCustomArgs !== undefined) {
    const parsed = sanitizeCustomArgsField("acpCustomArgs", patch.acpCustomArgs, strict);
    if (shouldApplyLegacyField("customArgs", parsed, base.acpCustomArgs)) {
      activeProfile.customArgs = parsed;
      touchedActiveLegacyField = true;
    }
  }
  const mode = patch.acpMode ?? patch.agyMode;
  if (mode !== undefined) {
    if (!VALID_MODES.has(mode as AcpExecutionMode)) throw new Error(`Invalid acpMode: ${String(mode)}`);
    const parsed = mode as AcpExecutionMode;
    if (shouldApplyLegacyField("mode", parsed, base.acpMode)) {
      activeProfile.mode = parsed;
      touchedActiveLegacyField = true;
    }
  }
  const model = patch.acpModel ?? patch.agyModel;
  if (model !== undefined) {
    const parsed = String(model).trim().slice(0, 120);
    if (shouldApplyLegacyField("model", parsed, base.acpModel)) {
      activeProfile.model = parsed;
      touchedActiveLegacyField = true;
    }
  }
  const effort = patch.acpEffort ?? patch.agyEffort;
  if (effort !== undefined) {
    if (!VALID_EFFORTS.has(effort as AcpEffortLevel)) throw new Error(`Invalid acpEffort: ${String(effort)}`);
    const parsed = effort as AcpEffortLevel;
    if (shouldApplyLegacyField("effort", parsed, base.acpEffort)) {
      activeProfile.effort = parsed;
      touchedActiveLegacyField = true;
    }
  }
  const hasAcpSandbox = Object.prototype.hasOwnProperty.call(patch, "acpSandbox") && patch.acpSandbox !== undefined;
  const hasAgySandbox = Object.prototype.hasOwnProperty.call(patch, "agySandbox") && patch.agySandbox !== undefined;
  if (hasAcpSandbox || hasAgySandbox) {
    const rawSandbox = hasAcpSandbox ? patch.acpSandbox : patch.agySandbox;
    const parsed = parseBooleanField(hasAcpSandbox ? "acpSandbox" : "agySandbox", rawSandbox, base.acpSandbox, strict);
    if (shouldApplyLegacyField("sandbox", parsed, base.acpSandbox)) {
      activeProfile.sandbox = parsed;
      touchedActiveLegacyField = true;
    }
  }
  const hasAcpWt = Object.prototype.hasOwnProperty.call(patch, "acpWorktreeIsolation") && patch.acpWorktreeIsolation !== undefined;
  const hasAgyWt = Object.prototype.hasOwnProperty.call(patch, "agyWorktreeIsolation") && patch.agyWorktreeIsolation !== undefined;
  if (hasAcpWt || hasAgyWt) {
    const rawWt = hasAcpWt ? patch.acpWorktreeIsolation : patch.agyWorktreeIsolation;
    const parsed = parseBooleanField(hasAcpWt ? "acpWorktreeIsolation" : "agyWorktreeIsolation", rawWt, base.acpWorktreeIsolation, strict);
    if (shouldApplyLegacyField("worktreeIsolation", parsed, base.acpWorktreeIsolation)) {
      activeProfile.worktreeIsolation = parsed;
      touchedActiveLegacyField = true;
    }
  }
  const timeoutSec = patch.acpTimeoutSec ?? patch.agyTimeoutSec;
  if (timeoutSec !== undefined) {
    const n = Number(timeoutSec);
    if (!Number.isFinite(n) || n < 30 || n > 3600) throw new Error("acpTimeoutSec must be between 30 and 3600.");
    const parsed = Math.floor(n);
    if (shouldApplyLegacyField("timeoutSec", parsed, base.acpTimeoutSec)) {
      activeProfile.timeoutSec = parsed;
      touchedActiveLegacyField = true;
    }
  }

  if (touchedActiveLegacyField) {
    const activeExplicitlyDisabledInProfiles = activeProfilePatched
      && (rawActiveProfilePatch as { enabled?: unknown }).enabled === false;
    if (activeId === "custom" && binPath !== undefined && activeProfile.binaryPath && !activeExplicitlyDisabledInProfiles) {
      activeProfile.enabled = true;
    }
    nextProfiles[activeId] = activeProfile;
  }

  next.acpProfiles = nextProfiles;
  return mirrorActiveProfileToTopLevel(next);
}

/**
 * L3 Work Executor Router: routes `profile: "coding"` (or explicitly requested ACP agents)
 * to the standard `AcpExecutor` (Agent Registry + ACP v1) while keeping private/general tasks
 * on the built-in `RuntimeTaskExecutor` (never silently falling back across providers per V03).
 */
export class WorkExecutorRouter implements TaskExecutor {
  public readonly name = "work_executor_router";
  public readonly capabilities: ExecutorCapabilities = {
    supportsSteer: true,
    supportsFollowUp: true,
    supportsWorktreeIsolation: true,
    supportsReadOnlyMcp: true,
  };

  private readonly activeBySession = new Map<string, TaskExecutor>();
  private readonly cachedStatuses = new Map<AcpAgentPresetId, { status: AcpAgentStatus; cachedAtMs: number }>();
  private readonly statusCacheTtlMs: number;
  private backgroundRefreshPromise: Promise<void> | null = null;
  private capabilityResolver?: () => ReadonlyMap<string, AcpAgentRoutingHealth>;
  private readonly onSettingsChangedListeners: Array<() => void> = [];
  private readonly defaultCodingExecutor: CodingExecutorId;
  private readonly deviceNodeHub?: DeviceNodeHub;
  public readonly remoteNodeExecutor?: RemoteNodeExecutor;

  constructor(
    private readonly db: KernelDatabase,
    private readonly internalExecutor: TaskExecutor,
    public readonly acpExecutor: AcpExecutor,
    options: { defaultCodingExecutor?: CodingExecutorId; deviceNodeHub?: DeviceNodeHub; statusCacheTtlMs?: number } = {},
  ) {
    this.defaultCodingExecutor = options.defaultCodingExecutor ?? "internal";
    this.deviceNodeHub = options.deviceNodeHub;
    this.statusCacheTtlMs = Math.max(1_000, options.statusCacheTtlMs ?? DEFAULT_ACP_PROBE_CACHE_TTL_MS);
    this.remoteNodeExecutor = options.deviceNodeHub
      ? new RemoteNodeExecutor(options.deviceNodeHub, { traceStore: this.acpExecutor.getTraceStore() })
      : undefined;
    this.syncAcpConfig();
  }

  public setCapabilityResolver(resolver: () => ReadonlyMap<string, AcpAgentRoutingHealth>): void {
    this.capabilityResolver = resolver;
  }

  public setOnSettingsChanged(listener: () => void): void {
    this.onSettingsChangedListeners.push(listener);
  }

  private notifySettingsChanged(): void {
    for (const listener of this.onSettingsChangedListeners) {
      try {
        listener();
      } catch {
        // Cache invalidation listeners are fail-open.
      }
    }
  }

  public invalidateStatusCache(agentId?: AcpAgentPresetId): void {
    if (agentId) {
      this.cachedStatuses.delete(agentId);
      clearAcpProbeCache(agentId);
    } else {
      this.cachedStatuses.clear();
      clearAcpProbeCache();
    }
  }

  private storeCachedStatus(agentId: AcpAgentPresetId, status: AcpAgentStatus, nowMs = Date.now()): void {
    this.cachedStatuses.set(agentId, { status, cachedAtMs: nowMs });
  }

  private getFreshCachedStatus(agentId: AcpAgentPresetId, nowMs = Date.now()): AcpAgentStatus | null {
    const entry = this.cachedStatuses.get(agentId);
    if (!entry) return null;
    if (nowMs - entry.cachedAtMs >= this.statusCacheTtlMs) return null;
    return entry.status;
  }

  private getAnyCachedStatus(agentId: AcpAgentPresetId): AcpAgentStatus | null {
    return this.cachedStatuses.get(agentId)?.status ?? null;
  }

  private seedStatusesFromPersistedCards(
    settings: ExternalExecutorSettings,
  ): Record<AcpAgentPresetId, AcpAgentStatus> | null {
    const raw = this.db.getState("acp_capability_cards_v1");
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { cards?: Record<string, Record<string, unknown>> };
      const cards = parsed.cards;
      if (!cards || typeof cards !== "object") return null;
      const out = {} as Record<AcpAgentPresetId, AcpAgentStatus>;
      let matched = 0;
      for (const id of ALL_ACP_AGENT_IDS) {
        const profile = settings.acpProfiles[id];
        const nodeId = (profile?.nodeId ?? "").trim() || DEFAULT_ACP_NODE_ID;
        const card = cards[`${nodeId}::${id}`] ?? cards[`${DEFAULT_ACP_NODE_ID}::${id}`];
        if (!card || typeof card !== "object") return null;
        const available = Boolean(card.available);
        const authenticated = Boolean(card.authenticated);
        const rawAuth = card.authStatus;
        const authStatus: AcpAuthStatus = rawAuth === "verified" || rawAuth === "unverified_binary_only" || rawAuth === "unauthenticated"
          ? rawAuth
          : (authenticated ? "verified" : "unauthenticated");
        const preset = getAcpAgentPreset(id);
        out[id] = {
          agentId: id,
          displayName: preset.displayName,
          protocol: preset.protocol,
          available,
          authenticated,
          authStatus,
          binaryPath: typeof card.binaryPath === "string" ? card.binaryPath : null,
          version: typeof card.version === "string" ? card.version : null,
          commandPreview: typeof card.commandPreview === "string" ? card.commandPreview : "",
          detail: typeof card.detail === "string" ? card.detail : "",
          installCommand: preset.installCommand,
        };
        matched += 1;
      }
      return matched === ALL_ACP_AGENT_IDS.length ? out : null;
    } catch {
      // Ignore corrupt persisted capability cards during cold-start cache seed.
      return null;
    }
  }

  private triggerBackgroundRefresh(): void {
    if (this.backgroundRefreshPromise) return;
    this.backgroundRefreshPromise = this.probeAllStatusesAsync({ forceRefresh: true })
      .then(() => undefined)
      .catch(() => {
        // Background status refresh is best-effort.
      })
      .finally(() => {
        this.backgroundRefreshPromise = null;
      });
  }

  public get budgetCapMode(): BudgetCapMode {
    return this.getSettings().codingExecutor === "acp"
      ? (this.acpExecutor.budgetCapMode ?? "observable")
      : (this.internalExecutor.budgetCapMode ?? "hard_cap");
  }

  public getSettings(): ExternalExecutorSettings {
    const fallback = createDefaultSettings(this.defaultCodingExecutor);
    const raw = this.db.getState(STATE_KEY) ?? this.db.getState(LEGACY_STATE_KEY);
    if (!raw) return fallback;
    try {
      return sanitizeSettings(JSON.parse(raw) as Record<string, unknown>, fallback, false);
    } catch {
      // Corrupt or unparseable settings fall back cleanly to defaults
      return fallback;
    }
  }

  public getProfile(agentId: AcpAgentPresetId): AcpAgentProfile {
    if (!VALID_ACP_AGENT_IDS.has(agentId)) {
      throw new Error(`Unsupported acpAgentId: ${String(agentId)}`);
    }
    const settings = this.getSettings();
    return { ...settings.acpProfiles[agentId] };
  }

  private applyProfileUpdate(agentId: AcpAgentPresetId, patch: Partial<AcpAgentProfile>): {
    next: ExternalExecutorSettings;
    updatedProfile: AcpAgentProfile;
  } {
    if (!VALID_ACP_AGENT_IDS.has(agentId)) {
      throw new Error(`Unsupported acpAgentId: ${String(agentId)}`);
    }
    const current = this.getSettings();
    const updatedProfile = sanitizeProfilePatch(
      agentId,
      patch as Record<string, unknown>,
      current.acpProfiles[agentId],
    );
    const nextProfiles: Record<AcpAgentPresetId, AcpAgentProfile> = {
      ...cloneProfiles(current.acpProfiles),
      [agentId]: updatedProfile,
    };
    const next = mirrorActiveProfileToTopLevel({
      ...current,
      acpProfiles: nextProfiles,
    });
    this.db.setState(STATE_KEY, JSON.stringify(next));
    this.syncAcpConfig(next);
    this.invalidateStatusCache(agentId);
    this.notifySettingsChanged();
    this.db.appendAuditEvent({
      eventType: "settings.acp_profile_updated",
      actor: "user",
      dataClass: "public",
      payload: {
        agentId,
        enabled: updatedProfile.enabled,
        nodeId: updatedProfile.nodeId,
        roleTag: updatedProfile.roleTag,
        mode: updatedProfile.mode,
        model: updatedProfile.model || null,
        effort: updatedProfile.effort || null,
        sandbox: updatedProfile.sandbox,
        worktreeIsolation: updatedProfile.worktreeIsolation,
        timeoutSec: updatedProfile.timeoutSec,
      },
    });
    return { next, updatedProfile };
  }

  public updateProfile(agentId: AcpAgentPresetId, patch: Partial<AcpAgentProfile>): ExecutorSettingsSnapshot {
    this.applyProfileUpdate(agentId, patch);
    const probed = this.acpExecutor.checkStatus(agentId);
    this.storeCachedStatus(agentId, probed);
    return this.getSnapshot();
  }

  public async updateProfileAsync(agentId: AcpAgentPresetId, patch: Partial<AcpAgentProfile>): Promise<ExecutorSettingsSnapshot> {
    this.applyProfileUpdate(agentId, patch);
    await this.probeStatusAsync(agentId, { forceRefresh: true });
    return this.getSnapshotAsync();
  }

  private applySettingsUpdate(patch: Record<string, unknown>): ExternalExecutorSettings {
    const next = sanitizeSettings(patch, this.getSettings());
    this.db.setState(STATE_KEY, JSON.stringify(next));
    this.syncAcpConfig(next);
    this.invalidateStatusCache();
    this.notifySettingsChanged();
    this.db.appendAuditEvent({
      eventType: "settings.executors_updated",
      actor: "user",
      dataClass: "public",
      payload: {
        codingExecutor: next.codingExecutor,
        acpAgentId: next.acpAgentId,
        acpMode: next.acpMode,
        acpModel: next.acpModel || null,
        acpEffort: next.acpEffort || null,
        acpSandbox: next.acpSandbox,
        acpWorktreeIsolation: next.acpWorktreeIsolation,
        acpTimeoutSec: next.acpTimeoutSec,
        acpIdleTtlSec: next.acpIdleTtlSec,
      },
    });
    return next;
  }

  public updateSettings(patch: Record<string, unknown>): ExecutorSettingsSnapshot {
    this.applySettingsUpdate(patch);
    return this.getSnapshot();
  }

  public async updateSettingsAsync(patch: Record<string, unknown>): Promise<ExecutorSettingsSnapshot> {
    this.applySettingsUpdate(patch);
    return this.getSnapshotAsync({ forceRefresh: true });
  }

  private syncAcpConfig(settings = this.getSettings()): void {
    this.acpExecutor.updateConfig({
      agentId: settings.acpAgentId,
      binaryPath: settings.acpBinaryPath || undefined,
      customArgs: parseArgsString(settings.acpCustomArgs),
      mode: settings.acpMode,
      model: settings.acpModel || undefined,
      effort: settings.acpEffort,
      sandbox: settings.acpSandbox,
      worktreeIsolation: settings.acpWorktreeIsolation,
      timeoutSec: settings.acpTimeoutSec,
      idleTtlMs: settings.acpIdleTtlSec * 1000,
      profiles: settings.acpProfiles,
    });
  }

  public probeStatus(agentId?: AcpAgentPresetId): AcpAgentStatus {
    const settings = this.getSettings();
    this.syncAcpConfig(settings);
    const targetId = agentId ?? settings.acpAgentId;
    const status = this.acpExecutor.checkStatus(targetId);
    this.storeCachedStatus(targetId, status);
    return status;
  }

  public async probeStatusAsync(
    agentId?: AcpAgentPresetId,
    options: { forceRefresh?: boolean } = {},
  ): Promise<AcpAgentStatus> {
    const settings = this.getSettings();
    this.syncAcpConfig(settings);
    const targetId = agentId ?? settings.acpAgentId;
    if (!options.forceRefresh) {
      const fresh = this.getFreshCachedStatus(targetId);
      if (fresh) return fresh;
    }
    const status = await this.acpExecutor.checkStatusAsync(targetId, {
      forceRefresh: options.forceRefresh,
      cacheTtlMs: this.statusCacheTtlMs,
    });
    this.storeCachedStatus(targetId, status);
    return status;
  }

  public probeAllStatuses(): Record<AcpAgentPresetId, AcpAgentStatus> {
    const settings = this.getSettings();
    this.syncAcpConfig(settings);
    const out = {} as Record<AcpAgentPresetId, AcpAgentStatus>;
    const nowMs = Date.now();
    for (const id of ALL_ACP_AGENT_IDS) {
      const status = this.acpExecutor.checkStatus(id);
      this.storeCachedStatus(id, status, nowMs);
      out[id] = status;
    }
    return out;
  }

  public async probeAllStatusesAsync(
    options: { forceRefresh?: boolean } = {},
  ): Promise<Record<AcpAgentPresetId, AcpAgentStatus>> {
    const settings = this.getSettings();
    this.syncAcpConfig(settings);
    if (!options.forceRefresh) {
      const freshAll = this.getCachedAllStatuses(true);
      if (freshAll) return freshAll;
    }
    const statuses = await this.acpExecutor.checkAllStatusesAsync({
      forceRefresh: options.forceRefresh,
      cacheTtlMs: this.statusCacheTtlMs,
    });
    const nowMs = Date.now();
    for (const id of ALL_ACP_AGENT_IDS) {
      this.storeCachedStatus(id, statuses[id], nowMs);
    }
    return statuses;
  }

  private getCachedAllStatuses(requireFresh = false): Record<AcpAgentPresetId, AcpAgentStatus> | undefined {
    const nowMs = Date.now();
    for (const id of ALL_ACP_AGENT_IDS) {
      const entry = this.cachedStatuses.get(id);
      if (!entry) return undefined;
      if (requireFresh && nowMs - entry.cachedAtMs >= this.statusCacheTtlMs) return undefined;
    }
    const out = {} as Record<AcpAgentPresetId, AcpAgentStatus>;
    for (const id of ALL_ACP_AGENT_IDS) {
      out[id] = this.cachedStatuses.get(id)!.status;
    }
    return out;
  }

  private buildSnapshot(
    settings: ExternalExecutorSettings,
    acpStatus: AcpAgentStatus,
    acpStatuses?: Record<AcpAgentPresetId, AcpAgentStatus>,
  ): ExecutorSettingsSnapshot {
    return {
      settings,
      acpStatus,
      ...(acpStatuses ? { acpStatuses } : {}),
      acpPresets: listAcpAgentPresets(),
      availableExecutors: [
        {
          id: "internal",
          name: this.internalExecutor.name,
          budgetCapMode: this.internalExecutor.budgetCapMode ?? "hard_cap",
          capabilities: this.internalExecutor.capabilities ?? { supportsSteer: true, supportsFollowUp: true },
        },
        {
          id: "acp",
          name: this.acpExecutor.name,
          budgetCapMode: this.acpExecutor.budgetCapMode,
          capabilities: this.acpExecutor.capabilities,
        },
      ],
    };
  }

  public getSnapshot(options: { includeAllStatuses?: boolean } = {}): ExecutorSettingsSnapshot {
    const settings = this.getSettings();
    this.syncAcpConfig(settings);
    const acpStatuses = options.includeAllStatuses
      ? this.probeAllStatuses()
      : (() => {
          const activeStatus = this.acpExecutor.checkStatus(settings.acpAgentId);
          this.storeCachedStatus(settings.acpAgentId, activeStatus);
          return this.getCachedAllStatuses(false);
        })();
    const acpStatus = acpStatuses
      ? acpStatuses[settings.acpAgentId]
      : this.getAnyCachedStatus(settings.acpAgentId) ?? this.acpExecutor.checkStatus(settings.acpAgentId);
    return this.buildSnapshot(settings, acpStatus, acpStatuses);
  }

  /**
   * Non-blocking snapshot getter for HTTP/background paths:
   * - Fresh 60s TTL cache returns immediately (`< 1ms`).
   * - Expired cache (or persisted capability cards on cold start) returns immediately and refreshes asynchronously in background.
   * - Cold start without persisted cards awaits async `Bun.spawn` probing and populates the 60s cache.
   */
  public async getSnapshotAsync(
    options: { includeAllStatuses?: boolean; forceRefresh?: boolean } = {},
  ): Promise<ExecutorSettingsSnapshot> {
    const settings = this.getSettings();
    this.syncAcpConfig(settings);

    if (options.includeAllStatuses) {
      if (!options.forceRefresh) {
        const freshAll = this.getCachedAllStatuses(true);
        if (freshAll) {
          return this.buildSnapshot(settings, freshAll[settings.acpAgentId], freshAll);
        }
        const staleAll = this.getCachedAllStatuses(false);
        if (staleAll) {
          this.triggerBackgroundRefresh();
          return this.buildSnapshot(settings, staleAll[settings.acpAgentId], staleAll);
        }
        const seeded = this.seedStatusesFromPersistedCards(settings);
        if (seeded) {
          const staleStamp = Date.now() - this.statusCacheTtlMs;
          for (const id of ALL_ACP_AGENT_IDS) {
            this.storeCachedStatus(id, seeded[id], staleStamp);
          }
          this.triggerBackgroundRefresh();
          return this.buildSnapshot(settings, seeded[settings.acpAgentId], seeded);
        }
      }
      const probedAll = await this.probeAllStatusesAsync({ forceRefresh: options.forceRefresh });
      return this.buildSnapshot(settings, probedAll[settings.acpAgentId], probedAll);
    }

    let activeStatus: AcpAgentStatus;
    if (!options.forceRefresh) {
      const freshActive = this.getFreshCachedStatus(settings.acpAgentId);
      if (freshActive) {
        activeStatus = freshActive;
      } else {
        const staleActive = this.getAnyCachedStatus(settings.acpAgentId);
        if (staleActive) {
          activeStatus = staleActive;
          this.triggerBackgroundRefresh();
        } else {
          activeStatus = await this.probeStatusAsync(settings.acpAgentId, { forceRefresh: false });
        }
      }
    } else {
      activeStatus = await this.probeStatusAsync(settings.acpAgentId, { forceRefresh: true });
    }
    return this.buildSnapshot(settings, activeStatus, this.getCachedAllStatuses(false));
  }

  private resolveTargetAcpAgentId(
    settings: ExternalExecutorSettings,
    explicitExecutor?: string,
    acpAgentId?: string,
  ): AcpAgentPresetId {
    const trimmedAgent = acpAgentId?.trim();
    if (trimmedAgent && VALID_ACP_AGENT_IDS.has(trimmedAgent as AcpAgentPresetId)) {
      return trimmedAgent as AcpAgentPresetId;
    }
    if (explicitExecutor && VALID_ACP_AGENT_IDS.has(explicitExecutor as AcpAgentPresetId)) {
      return explicitExecutor as AcpAgentPresetId;
    }

    const defaultAgent = settings.acpAgentId;
    const healthMap = this.capabilityResolver?.();
    if (!healthMap || healthMap.size === 0) {
      return defaultAgent;
    }

    const getLocalCard = (id: AcpAgentPresetId): AcpAgentRoutingHealth | undefined => {
      const profile = settings.acpProfiles[id];
      const nodeId = (profile?.nodeId ?? "").trim() || DEFAULT_ACP_NODE_ID;
      return healthMap.get(`${nodeId}::${id}`) ?? healthMap.get(`${DEFAULT_ACP_NODE_ID}::${id}`);
    };

    const defaultProfile = settings.acpProfiles[defaultAgent];
    const defaultCard = getLocalCard(defaultAgent);
    const defaultHealthy = Boolean(
      defaultProfile?.enabled !== false
      && defaultCard
      && defaultCard.enabled
      && defaultCard.ready
      && defaultCard.health === "healthy"
      && !defaultCard.wikiUnavailable,
    );
    if (defaultHealthy) {
      return defaultAgent;
    }

    const candidates: AcpAgentRoutingHealth[] = [];
    for (const id of ALL_ACP_AGENT_IDS) {
      const profile = settings.acpProfiles[id];
      if (profile && profile.enabled === false) continue;
      const card = getLocalCard(id);
      if (!card || !card.enabled || !card.ready) continue;
      if (card.health === "circuit_open" || card.wikiUnavailable) continue;
      candidates.push(card);
    }
    if (candidates.length === 0) {
      return defaultAgent;
    }

    const scoreHealth = (h: AcpAgentHealthState): number => (h === "healthy" ? 2 : h === "degraded" ? 1 : 0);
    const scoreAuth = (a: AcpAuthStatus): number => (a === "verified" ? 2 : a === "unverified_binary_only" ? 1 : 0);
    candidates.sort((a, b) => {
      const hDiff = scoreHealth(b.health) - scoreHealth(a.health);
      if (hDiff !== 0) return hDiff;
      const aDiff = scoreAuth(b.authStatus) - scoreAuth(a.authStatus);
      if (aDiff !== 0) return aDiff;
      const dDiff = (b.agentId === defaultAgent ? 1 : 0) - (a.agentId === defaultAgent ? 1 : 0);
      if (dDiff !== 0) return dDiff;
      const aRate = a.totalRuns > 0 ? a.completedRuns / a.totalRuns : 0.5;
      const bRate = b.totalRuns > 0 ? b.completedRuns / b.totalRuns : 0.5;
      if (bRate !== aRate) return bRate - aRate;
      if (b.completedRuns !== a.completedRuns) return b.completedRuns - a.completedRuns;
      return a.agentId.localeCompare(b.agentId);
    });

    return candidates[0]!.agentId;
  }

  private assertAcpAgentEnabled(settings: ExternalExecutorSettings, agentId: AcpAgentPresetId): void {
    const profile = settings.acpProfiles[agentId];
    if (profile && profile.enabled === false) {
      throw new Error(`ACP agent '${agentId}' is disabled in executor settings.`);
    }
  }

  private localHasAgent(settings: ExternalExecutorSettings, agentId: AcpAgentPresetId): boolean {
    const profile = settings.acpProfiles[agentId];
    if (profile && profile.enabled === false) return false;
    const healthMap = this.capabilityResolver?.();
    const card = healthMap?.get(`${DEFAULT_ACP_NODE_ID}::${agentId}`);
    if (card && (card.health === "circuit_open" || card.wikiUnavailable)) return false;
    const status = this.getFreshCachedStatus(agentId) ?? this.acpExecutor.checkStatus(agentId);
    this.storeCachedStatus(agentId, status);
    const authStatus = status.authStatus ?? (status.authenticated ? "verified" : "unauthenticated");
    return Boolean(status.available && authStatus !== "unauthenticated");
  }

  public resolveNodeRoute(params: {
    profile?: "general" | "coding";
    taskKind?: string | null;
    explicitExecutor?: string;
    acpAgentId?: string;
    nodeId?: string;
    nodePolicy?: NodeExecutionPolicy;
  }): {
    status: "ready" | "offline" | "unavailable";
    targetNodeId: string;
    isLocal: boolean;
    reason?: string;
  } {
    const settings = this.getSettings();
    const selected = this.pickExecutor(params.profile, params.explicitExecutor, params.acpAgentId, settings, params.taskKind);
    if (selected !== this.acpExecutor) {
      return { status: "ready", targetNodeId: DEFAULT_ACP_NODE_ID, isLocal: true };
    }
    const rawRequestedNodeId = params.nodeId?.trim() || undefined;
    const requestedNodeId = rawRequestedNodeId && rawRequestedNodeId.toLowerCase() === DEFAULT_ACP_NODE_ID
      ? DEFAULT_ACP_NODE_ID
      : rawRequestedNodeId;
    const requestedPolicy: NodeExecutionPolicy = params.nodePolicy ?? (requestedNodeId && requestedNodeId !== DEFAULT_ACP_NODE_ID ? "pinned_node" : "local");
    const wantsRemoteResolution = Boolean(
      this.deviceNodeHub
      && (requestedPolicy === "pinned_node"
        || requestedPolicy === "any_online"
        || (requestedNodeId && requestedNodeId !== DEFAULT_ACP_NODE_ID)),
    );
    if (!wantsRemoteResolution || !this.deviceNodeHub) {
      return { status: "ready", targetNodeId: DEFAULT_ACP_NODE_ID, isLocal: true };
    }
    const targetAgentId = this.resolveTargetAcpAgentId(settings, params.explicitExecutor, params.acpAgentId);
    const effectiveNodeId = requestedPolicy === "any_online" && requestedNodeId === DEFAULT_ACP_NODE_ID
      ? undefined
      : requestedNodeId;
    const resolved = this.deviceNodeHub.resolveTargetNode({
      nodeId: effectiveNodeId,
      nodePolicy: requestedPolicy,
      agentId: targetAgentId,
      localHasAgent: (aid) => this.localHasAgent(settings, aid),
    });
    if (resolved.status === "ready") {
      return { status: "ready", targetNodeId: resolved.targetNodeId, isLocal: resolved.isLocal };
    }
    return {
      status: resolved.status,
      targetNodeId: resolved.targetNodeId,
      isLocal: false,
      reason: resolved.reason,
    };
  }

  public resolveExecutionTarget(params: {
    profile?: "general" | "coding";
    taskKind?: string | null;
    explicitExecutor?: string;
    acpAgentId?: string;
    allowDisabled?: boolean;
    nodeId?: string;
    nodePolicy?: NodeExecutionPolicy;
  }): {
    executorName: string;
    agentId?: string;
    budgetCapMode: BudgetCapMode;
    isExternal: boolean;
  } {
    const settings = this.getSettings();
    const selected = this.pickExecutor(params.profile, params.explicitExecutor, params.acpAgentId, settings, params.taskKind);
    const isExternal = selected === this.acpExecutor;
    const agentId = isExternal ? this.resolveTargetAcpAgentId(settings, params.explicitExecutor, params.acpAgentId) : undefined;
    if (agentId) {
      const route = this.resolveNodeRoute(params);
      if (this.remoteNodeExecutor && !route.isLocal) {
        return {
          executorName: this.remoteNodeExecutor.name,
          agentId,
          budgetCapMode: this.remoteNodeExecutor.budgetCapMode,
          isExternal: true,
        };
      }
      if (params.allowDisabled !== true) {
        this.assertAcpAgentEnabled(settings, agentId);
      }
    }
    return {
      executorName: selected.name,
      agentId,
      budgetCapMode: selected.budgetCapMode ?? "hard_cap",
      isExternal,
    };
  }

  private pickExecutor(
    profile?: "general" | "coding",
    explicitExecutor?: string,
    acpAgentId?: string,
    settings = this.getSettings(),
    taskKind?: string | null,
  ): TaskExecutor {
    if (taskKind === "computer_ops") return this.internalExecutor;
    if (explicitExecutor === "internal") return this.internalExecutor;
    if (
      explicitExecutor === "acp"
      || explicitExecutor === "agy_cli"
      || (explicitExecutor && VALID_ACP_AGENT_IDS.has(explicitExecutor as AcpAgentPresetId))
    ) {
      return this.acpExecutor;
    }
    if (!explicitExecutor && acpAgentId && VALID_ACP_AGENT_IDS.has(acpAgentId as AcpAgentPresetId)) {
      return this.acpExecutor;
    }
    if (profile === "coding" && settings.codingExecutor === "acp") return this.acpExecutor;
    return this.internalExecutor;
  }

  public async execute(request: TaskExecutionRequest): Promise<TaskExecutionResult> {
    let profile: "general" | "coding" = "general";
    let explicitExecutor: string | undefined;
    let explicitAgentId: string | undefined = request.agentId;
    let nodeId: string | undefined = request.nodeId?.trim() || request.targetDeviceId?.trim() || undefined;
    let nodePolicy: NodeExecutionPolicy | undefined = request.nodePolicy;
    try {
      const spec = JSON.parse(request.workSession.taskSpecJson ?? "{}") as {
        profile?: string;
        executor?: string;
        acpAgentId?: string;
        nodeId?: string;
        nodePolicy?: string;
      };
      if (spec.profile === "coding") profile = "coding";
      if (typeof spec.executor === "string") explicitExecutor = spec.executor;
      if (typeof spec.acpAgentId === "string" && spec.acpAgentId.trim()) explicitAgentId = spec.acpAgentId.trim();
      else if (explicitExecutor && VALID_ACP_AGENT_IDS.has(explicitExecutor as AcpAgentPresetId)) explicitAgentId = explicitExecutor;
      if (!nodeId && typeof spec.nodeId === "string" && spec.nodeId.trim()) nodeId = spec.nodeId.trim();
      if (
        !nodePolicy
        && (spec.nodePolicy === "local" || spec.nodePolicy === "any_online" || spec.nodePolicy === "pinned_node")
      ) {
        nodePolicy = spec.nodePolicy;
      }
    } catch {
      // Malformed taskSpecJson falls back to general
    }

    const settings = this.getSettings();
    this.syncAcpConfig(settings);
    const chosen = this.pickExecutor(profile, explicitExecutor, explicitAgentId, settings, request.workSession.taskKind);
    let resolvedAgentId: AcpAgentPresetId | undefined;
    if (chosen === this.acpExecutor) {
      const targetAgentId = this.resolveTargetAcpAgentId(settings, explicitExecutor, explicitAgentId);
      resolvedAgentId = targetAgentId;
      if (this.deviceNodeHub && this.remoteNodeExecutor) {
        const route = this.resolveNodeRoute({
          profile,
          explicitExecutor,
          acpAgentId: explicitAgentId ?? targetAgentId,
          nodeId,
          nodePolicy,
        });
        if (route.status === "offline") {
          return {
            outputText: "",
            toolExecutions: [],
            aborted: false,
            deviceOffline: true,
            waitingForNodeId: route.targetNodeId,
            nodeId: route.targetNodeId,
            error: route.reason,
          };
        }
        if (route.status === "unavailable") {
          return {
            outputText: "",
            toolExecutions: [],
            aborted: false,
            nodeId: route.targetNodeId,
            error: route.reason,
          };
        }
        if (!route.isLocal) {
          this.activeBySession.set(request.workSession.id, this.remoteNodeExecutor);
          try {
            return await this.remoteNodeExecutor.execute({
              ...request,
              agentId: targetAgentId,
              nodeId: route.targetNodeId,
              nodePolicy: "pinned_node",
            });
          } finally {
            if (this.activeBySession.get(request.workSession.id) === this.remoteNodeExecutor) {
              this.activeBySession.delete(request.workSession.id);
            }
          }
        }
      }
      const targetProfile = settings.acpProfiles[targetAgentId];
      if (targetProfile && targetProfile.enabled === false) {
        return {
          outputText: "",
          toolExecutions: [],
          aborted: false,
          error: `ACP agent '${targetAgentId}' is disabled in executor settings.`,
        };
      }
    }
    this.activeBySession.set(request.workSession.id, chosen);
    try {
      return await chosen.execute({
        ...request,
        agentId: chosen === this.acpExecutor ? (resolvedAgentId ?? explicitAgentId) : explicitAgentId,
      });
    } finally {
      if (this.activeBySession.get(request.workSession.id) === chosen) {
        this.activeBySession.delete(request.workSession.id);
      }
    }
  }

  public async steer(sessionId: string, note: string): Promise<boolean | { accepted: boolean; truncated?: boolean; stopReason?: string }> {
    const active = this.activeBySession.get(sessionId);
    if (active?.steer) return active.steer(sessionId, note);
    return this.acpExecutor.steer(sessionId, note);
  }

  public cancel(sessionId: string): boolean {
    const active = this.activeBySession.get(sessionId);
    if (active?.cancel) return active.cancel(sessionId);
    const r = this.remoteNodeExecutor?.cancel(sessionId) ?? false;
    const a = this.acpExecutor.cancel(sessionId);
    const b = this.internalExecutor.cancel?.(sessionId) ?? false;
    return r || a || b;
  }

  public async dispose(): Promise<void> {
    this.remoteNodeExecutor?.dispose();
    await this.acpExecutor.dispose();
  }
}
