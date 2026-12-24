import crypto from "node:crypto";
import type { KernelDatabase } from "../../kernel/db.ts";
import { getCurrentTraceContext, isValidTraceId, newSpanId, newTraceId, runWithTraceContext } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import type { AcpCapabilityRosterSnapshot, AcpCapabilityStore, AcpRosterEntry } from "./acp_capability_store.ts";
import type { DreamEvolutionProposalDraft, DreamReport, DreamingService } from "./dreaming_service.ts";
import {
  SelfEvolutionService,
  type SelfEvolutionCategory,
  type SelfEvolutionProposal,
  validateEvolutionPatchPaths,
} from "./self_evolution_service.ts";

export const AUTO_EVOLUTION_STATE_KEY = "auto_evolution_state_v1";

export function describeWorkSessionNonCompletedReason(params: {
  role: "implementer" | "reviewer";
  status: string;
  pauseReason?: string | null;
  attemptErrorText?: string | null;
  pendingClarificationQuestion?: string | null;
  scopeViolationReason?: string | null;
  waitingForDeviceReason?: string | null;
}): string {
  const clean = (raw: string | null | undefined, maxLen = 280): string => {
    const s = typeof raw === "string" ? raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim() : "";
    if (!s) return "";
    return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
  };
  const detail =
    clean(params.scopeViolationReason)
    || clean(params.pauseReason)
    || clean(params.attemptErrorText)
    || (clean(params.pendingClarificationQuestion) ? `等待澄清：${clean(params.pendingClarificationQuestion, 200)}` : "")
    || (clean(params.waitingForDeviceReason) ? `等待设备节点：${clean(params.waitingForDeviceReason, 200)}` : "");
  if (params.role === "reviewer") {
    return detail
      ? `评审工作会话未完成（${params.status}）：${detail}`
      : `评审工作会话未完成（${params.status}）。`;
  }
  return detail
    ? `Implementer work session ended with status ${params.status}: ${detail}`
    : `Implementer work session ended with status ${params.status}.`;
}

export interface AutoEvolutionState {
  enabled: boolean;
  maxProposalsPerDay: number;
  dailyCounts: Record<string, number>;
  processedDraftKeys: Record<string, { proposalId: string; processedAt: string }>;
  lastRunAt: string | null;
  lastSummary: string | null;
}

export interface AutoEvolutionSettingsSnapshot extends AutoEvolutionState {
  todayCount: number;
  inFlight: boolean;
}

export interface AutoEvolutionRunnerResult {
  processed: boolean;
  skippedReason?:
    | "disabled"
    | "restore_paused"
    | "pause_all_background"
    | "in_flight"
    | "daily_cap_reached"
    | "no_eligible_drafts"
    | "insufficient_distinct_agents";
  proposalId?: string;
  summary?: string;
}

export interface AutoEvolutionImplementerResult {
  ok: boolean;
  workSessionId?: string;
  summary?: string;
  error?: string;
}

export interface AutoEvolutionReviewerResult {
  verdict: "approved" | "changes_requested";
  summary: string;
  findings?: string[];
  workSessionId?: string;
}

export interface DirectEvolutionRunInput {
  proposalId?: string;
  title?: string;
  summary?: string;
  rationale?: string;
  category?: SelfEvolutionCategory;
  targetFiles?: string[];
  evidenceRefs?: string[];
  implementerAgentId?: string;
  reviewerAgentId?: string;
  sessionId?: string;
}

export interface DirectEvolutionPipelineResult {
  started: boolean;
  proposal?: SelfEvolutionProposal;
  skippedReason?: "restore_paused" | "in_flight" | "path_fence_violation" | "insufficient_distinct_agents" | "invalid_proposal_state";
  error?: string;
  message?: string;
}

export interface DirectEvolutionStartResult extends DirectEvolutionPipelineResult {
  completion?: Promise<DirectEvolutionPipelineResult>;
}

export interface AutoEvolutionOutcomeEvent {
  proposal: SelfEvolutionProposal;
  mode: "auto_dream" | "direct";
  outcome: "awaiting_approval" | "rejected" | "failed";
  summary: string;
  detail?: string;
  sessionId: string;
}

export interface AutoEvolutionDecisionPointEvalSummary {
  summary: string;
  totalCases: number;
  basePassRate: number;
  headPassRate: number;
  fixedCount: number;
  regressedCount: number;
}

export interface AutoEvolutionRunnerDeps {
  db: KernelDatabase;
  selfEvolution: SelfEvolutionService;
  dreamingService: DreamingService;
  acpCapabilityStore: AcpCapabilityStore;
  traceStore?: TraceStore;
  selectAgentPair?: (draft: DreamEvolutionProposalDraft, roster: AcpCapabilityRosterSnapshot) => {
    implementerAgentId: string;
    reviewerAgentId: string;
  } | null;
  implementerRunner: (proposal: SelfEvolutionProposal, worktreePath: string, options?: { ignoreBackgroundPause?: boolean }) => Promise<AutoEvolutionImplementerResult>;
  reviewerRunner: (proposal: SelfEvolutionProposal, worktreePath: string, options?: { ignoreBackgroundPause?: boolean }) => Promise<AutoEvolutionReviewerResult>;
  decisionPointEvalHook?: (proposal: SelfEvolutionProposal, worktreePath: string) => Promise<AutoEvolutionDecisionPointEvalSummary | null>;
  onEvolutionOutcome?: (event: AutoEvolutionOutcomeEvent) => void;
  now?: () => Date;
}

const DEFAULT_STATE: AutoEvolutionState = {
  enabled: true,
  maxProposalsPerDay: 1,
  dailyCounts: {},
  processedDraftKeys: {},
  lastRunAt: null,
  lastSummary: null,
};

function cloneState(state: AutoEvolutionState): AutoEvolutionState {
  return {
    enabled: state.enabled,
    maxProposalsPerDay: state.maxProposalsPerDay,
    dailyCounts: { ...state.dailyCounts },
    processedDraftKeys: Object.fromEntries(
      Object.entries(state.processedDraftKeys).map(([key, value]) => [key, { ...value }]),
    ),
    lastRunAt: state.lastRunAt,
    lastSummary: state.lastSummary,
  };
}

function normalizedText(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").toLowerCase() : "";
}

function draftFingerprint(draft: DreamEvolutionProposalDraft): string {
  const payload = {
    category: normalizedText(draft.category),
    title: normalizedText(draft.title),
    evidenceRefs: Array.from(new Set(draft.evidenceRefs.map(normalizedText).filter(Boolean))).sort(),
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

function todayKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function pruneState(state: AutoEvolutionState, now: Date): AutoEvolutionState {
  const cutoff = new Date(now.getTime() - 13 * 24 * 60 * 60 * 1000);
  const dailyCounts: Record<string, number> = {};
  for (const [key, count] of Object.entries(state.dailyCounts)) {
    const parsed = Date.parse(`${key}T00:00:00.000Z`);
    if (Number.isFinite(parsed) && parsed >= cutoff.getTime() && Number.isInteger(count) && count >= 0) {
      dailyCounts[key] = count;
    }
  }
  const processedDraftKeys = Object.fromEntries(
    Object.entries(state.processedDraftKeys)
      .filter(([, value]) => value && typeof value.proposalId === "string" && typeof value.processedAt === "string")
      .sort((a, b) => b[1].processedAt.localeCompare(a[1].processedAt))
      .slice(0, 100),
  );
  return {
    enabled: state.enabled,
    maxProposalsPerDay: Math.min(3, Math.max(1, Math.trunc(state.maxProposalsPerDay))),
    dailyCounts,
    processedDraftKeys,
    lastRunAt: state.lastRunAt,
    lastSummary: state.lastSummary,
  };
}

function parseState(raw: string | null, now: Date): AutoEvolutionState {
  if (!raw) return cloneState(DEFAULT_STATE);
  try {
    const parsed = JSON.parse(raw) as Partial<AutoEvolutionState>;
    const state: AutoEvolutionState = {
      enabled: parsed.enabled !== false,
      maxProposalsPerDay: typeof parsed.maxProposalsPerDay === "number" && Number.isInteger(parsed.maxProposalsPerDay)
        ? parsed.maxProposalsPerDay
        : DEFAULT_STATE.maxProposalsPerDay,
      dailyCounts: parsed.dailyCounts && typeof parsed.dailyCounts === "object" && !Array.isArray(parsed.dailyCounts)
        ? Object.fromEntries(Object.entries(parsed.dailyCounts).filter(([, value]) => typeof value === "number" && Number.isInteger(value) && value >= 0)) as Record<string, number>
        : {},
      processedDraftKeys: parsed.processedDraftKeys && typeof parsed.processedDraftKeys === "object" && !Array.isArray(parsed.processedDraftKeys)
        ? Object.fromEntries(Object.entries(parsed.processedDraftKeys).filter(([, value]) => value && typeof value === "object" && typeof (value as { proposalId?: unknown }).proposalId === "string" && typeof (value as { processedAt?: unknown }).processedAt === "string")) as AutoEvolutionState["processedDraftKeys"]
        : {},
      lastRunAt: typeof parsed.lastRunAt === "string" ? parsed.lastRunAt : null,
      lastSummary: typeof parsed.lastSummary === "string" ? parsed.lastSummary : null,
    };
    return pruneState(state, now);
  } catch {
    return cloneState(DEFAULT_STATE);
  }
}

function roleFit(entry: AcpRosterEntry, category: string): number {
  const role = normalizedText(entry.roleTag);
  if (category === "acp_routing" && /(routing|infra|platform|systems)/.test(role)) return 2;
  if (category === "memory_or_prompt" && /(prompt|memory|reason|general)/.test(role)) return 2;
  if (category === "agent_code_fix" && /(coding|code|engineering|developer)/.test(role)) return 2;
  return 0;
}

function agentScore(entry: AcpRosterEntry, category: string): number {
  const total = entry.stats.totalRuns;
  const passRate = total > 0 ? entry.stats.completedRuns / total : 0;
  const reworkRate = total > 0 ? entry.stats.reworkCount / total : 0;
  return roleFit(entry, category) * 100 + passRate * 20 - reworkRate * 10 + Math.min(total, 20) * 0.01;
}

function chooseAgentPair(draft: DreamEvolutionProposalDraft, roster: AcpCapabilityRosterSnapshot): { implementerAgentId: string; reviewerAgentId: string } | null {
  const ready = roster.entries.filter((entry) => entry.ready && entry.enabled && entry.nodeId === "local");
  if (ready.length < 2) return null;
  const sorted = [...ready].sort((a, b) => agentScore(b, draft.category) - agentScore(a, draft.category) || a.agentId.localeCompare(b.agentId));
  return { implementerAgentId: sorted[0]!.agentId, reviewerAgentId: sorted[1]!.agentId };
}

export class AutoEvolutionRunner {
  private readonly db: KernelDatabase;
  private readonly selfEvolution: SelfEvolutionService;
  private readonly dreamingService: DreamingService;
  private readonly acpCapabilityStore: AcpCapabilityStore;
  private readonly traceStore?: TraceStore;
  private readonly selectAgentPairHook?: AutoEvolutionRunnerDeps["selectAgentPair"];
  private readonly implementerRunner: AutoEvolutionRunnerDeps["implementerRunner"];
  private readonly reviewerRunner: AutoEvolutionRunnerDeps["reviewerRunner"];
  private readonly decisionPointEvalHook?: AutoEvolutionRunnerDeps["decisionPointEvalHook"];
  private readonly onEvolutionOutcome?: AutoEvolutionRunnerDeps["onEvolutionOutcome"];
  private readonly now: () => Date;
  private inFlight = false;

  constructor(deps: AutoEvolutionRunnerDeps) {
    this.db = deps.db;
    this.selfEvolution = deps.selfEvolution;
    this.dreamingService = deps.dreamingService;
    this.acpCapabilityStore = deps.acpCapabilityStore;
    this.traceStore = deps.traceStore ?? deps.dreamingService.getTraceStore();
    this.selectAgentPairHook = deps.selectAgentPair;
    this.implementerRunner = deps.implementerRunner;
    this.reviewerRunner = deps.reviewerRunner;
    this.decisionPointEvalHook = deps.decisionPointEvalHook;
    this.onEvolutionOutcome = deps.onEvolutionOutcome;
    this.now = deps.now ?? (() => new Date());
  }

  private shouldRunDecisionPointEval(proposal: SelfEvolutionProposal): boolean {
    if (!this.decisionPointEvalHook) return false;
    if (proposal.category === "memory_or_prompt") return true;
    return proposal.targetFiles.some((f) => /(?:kernel_prompt|identity_store)\.ts$/i.test(f));
  }

  private async runOptionalDecisionPointEval(
    proposal: SelfEvolutionProposal,
    worktreePath: string,
  ): Promise<AutoEvolutionDecisionPointEvalSummary | null> {
    if (!this.shouldRunDecisionPointEval(proposal) || !this.decisionPointEvalHook) return null;
    try {
      return await this.decisionPointEvalHook(proposal, worktreePath);
    } catch {
      // Decision-point A/B evaluation is strictly advisory/fail-open so transient model glitches never block verified patches.
      return null;
    }
  }

  private notifyOutcome(event: AutoEvolutionOutcomeEvent): void {
    if (!this.onEvolutionOutcome) return;
    try {
      this.onEvolutionOutcome(event);
    } catch (err) {
      // Outcome notification callbacks must never break evolution cleanup.
      void err;
    }
  }

  private async runEvolutionPhase<T>(
    traceId: string | null,
    rootSpanId: string | null,
    phaseName: string,
    proposalId: string,
    sessionId: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    if (!this.traceStore || !traceId) {
      return await fn();
    }
    const phaseSpanId = newSpanId();
    this.traceStore.startSpan({
      spanId: phaseSpanId,
      traceId,
      parentSpanId: rootSpanId,
      kind: "evolution_phase",
      name: `evolution.${phaseName}`,
      status: "running",
      sessionId,
      taskId: proposalId,
      summary: { phase: phaseName, proposalId },
    });
    try {
      const result = await runWithTraceContext({ traceId, spanId: phaseSpanId, rootKind: "self_evolution" }, () => fn());
      const resultObj = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
      const maybeWorkId = typeof resultObj?.workSessionId === "string" ? resultObj.workSessionId : null;
      if (maybeWorkId) {
        this.traceStore.addRef(traceId, phaseSpanId, "task", maybeWorkId);
      }
      this.traceStore.finishSpan({
        spanId: phaseSpanId,
        traceId,
        status: "ok",
        summaryPatch: maybeWorkId ? { workSessionId: maybeWorkId } : undefined,
      });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.traceStore.finishSpan({
        spanId: phaseSpanId,
        traceId,
        status: "error",
        errorCode: `evolution_${phaseName}_failed`,
        errorClass: err instanceof Error ? err.name : "Error",
        summaryPatch: { error: msg.slice(0, 240) },
      });
      throw err;
    }
  }

  public getSettingsSnapshot(): AutoEvolutionSettingsSnapshot {
    const state = parseState(this.db.getState(AUTO_EVOLUTION_STATE_KEY), this.now());
    return {
      ...cloneState(state),
      todayCount: state.dailyCounts[todayKey(this.now())] ?? 0,
      inFlight: this.inFlight,
    };
  }

  public updateSettings(update: { enabled?: boolean; maxProposalsPerDay?: number }): AutoEvolutionState {
    const now = this.now();
    const current = parseState(this.db.getState(AUTO_EVOLUTION_STATE_KEY), now);
    const next = pruneState({
      ...current,
      enabled: update.enabled ?? current.enabled,
      maxProposalsPerDay: update.maxProposalsPerDay ?? current.maxProposalsPerDay,
    }, now);
    this.db.setState(AUTO_EVOLUTION_STATE_KEY, JSON.stringify(next));
    return cloneState(next);
  }

  public startDirectProposal(input: DirectEvolutionRunInput): DirectEvolutionStartResult {
    if (this.db.getState("restore_paused") === "true") {
      return { started: false, skippedReason: "restore_paused", error: "Database restore is paused; direct self-evolution is unavailable." };
    }
    if (this.inFlight) {
      return { started: false, skippedReason: "in_flight", error: "Another self-evolution pipeline is already running." };
    }

    const providedSessionId = input.sessionId?.trim() || "";
    const existing = input.proposalId ? this.selfEvolution.getProposal(input.proposalId) : null;
    if (input.proposalId && !existing) {
      return { started: false, skippedReason: "invalid_proposal_state", error: `Self-evolution proposal not found: ${input.proposalId}` };
    }
    if (existing && existing.status !== "draft") {
      return { started: false, skippedReason: "invalid_proposal_state", error: `Proposal '${existing.id}' must be in draft status.` };
    }

    const requestedTargetFiles = Array.isArray(input.targetFiles) ? input.targetFiles : [];
    const effectiveTargetFiles = requestedTargetFiles.length > 0 ? requestedTargetFiles : (existing?.targetFiles ?? []);
    if (effectiveTargetFiles.length > 0) {
      const fence = validateEvolutionPatchPaths(effectiveTargetFiles);
      if (!fence.allowed) {
        return {
          started: false,
          skippedReason: "path_fence_violation",
          error: fence.violations.map((v) => `${v.rawPath} (${v.code}: ${v.reason})`).join("; "),
        };
      }
    }

    const roster = this.acpCapabilityStore.getRosterSnapshot();
    const ready = roster.entries.filter((entry) => entry.ready && entry.enabled && entry.nodeId === "local");
    const implementerRequested = typeof input.implementerAgentId === "string" && input.implementerAgentId.trim()
      ? input.implementerAgentId.trim() : existing?.implementerAgentId?.trim() || "";
    const reviewerRequested = typeof input.reviewerAgentId === "string" && input.reviewerAgentId.trim()
      ? input.reviewerAgentId.trim() : existing?.reviewerAgentId?.trim() || "";
    if (implementerRequested && reviewerRequested && implementerRequested.toLowerCase() === reviewerRequested.toLowerCase()) {
      return { started: false, skippedReason: "insufficient_distinct_agents", error: "Implementer and reviewer agents must be distinct." };
    }
    const findReady = (id: string) => ready.find((entry) => entry.agentId.toLowerCase() === id.toLowerCase());
    const readyImplementer = implementerRequested ? findReady(implementerRequested) : undefined;
    const readyReviewer = reviewerRequested ? findReady(reviewerRequested) : undefined;
    if ((implementerRequested && !readyImplementer) || (reviewerRequested && !readyReviewer)) {
      return { started: false, skippedReason: "insufficient_distinct_agents", error: "Specified ACP agent is not ready, enabled, and local." };
    }

    const draft = {
      title: input.title ?? existing?.title ?? "",
      summary: input.summary ?? existing?.summary ?? "",
      rationale: input.rationale ?? existing?.rationale ?? "",
      category: input.category ?? existing?.category ?? "agent_code_fix",
      evidenceRefs: input.evidenceRefs && input.evidenceRefs.length > 0
        ? input.evidenceRefs
        : (existing?.evidenceRefs ?? [`user_request:${providedSessionId || "direct_run"}`]),
      suggestedFiles: effectiveTargetFiles,
    } as DreamEvolutionProposalDraft;
    let pair: { implementerAgentId: string; reviewerAgentId: string } | null = null;
    if (readyImplementer || readyReviewer) {
      const ranked = [...ready].sort((a, b) => agentScore(b, draft.category) - agentScore(a, draft.category) || a.agentId.localeCompare(b.agentId));
      const implementer = readyImplementer?.agentId
        || ranked.find((entry) => entry.agentId.toLowerCase() !== (readyReviewer?.agentId ?? "").toLowerCase())?.agentId
        || "";
      const reviewer = readyReviewer?.agentId
        || ranked.find((entry) => entry.agentId.toLowerCase() !== implementer.toLowerCase())?.agentId
        || "";
      if (implementer && reviewer && implementer.toLowerCase() !== reviewer.toLowerCase()) pair = { implementerAgentId: implementer, reviewerAgentId: reviewer };
    } else {
      pair = this.selectAgentPairHook?.(draft, roster) ?? chooseAgentPair(draft, roster);
    }
    const canonicalImplementer = pair ? findReady(pair.implementerAgentId)?.agentId : undefined;
    const canonicalReviewer = pair ? findReady(pair.reviewerAgentId)?.agentId : undefined;
    if (
      !canonicalImplementer
      || !canonicalReviewer
      || canonicalImplementer.toLowerCase() === canonicalReviewer.toLowerCase()
    ) {
      return { started: false, skippedReason: "insufficient_distinct_agents", error: "At least two distinct ready local ACP agents are required." };
    }
    pair = { implementerAgentId: canonicalImplementer, reviewerAgentId: canonicalReviewer };

    const sessionId = providedSessionId || this.db.getOrCreatePrimaryBotSession().id;
    let proposal: SelfEvolutionProposal;
    try {
      proposal = existing
        ? this.selfEvolution.assignAgents(existing.id, pair)
        : this.selfEvolution.createProposal({
            title: draft.title,
            summary: draft.summary,
            rationale: draft.rationale,
            category: draft.category,
            evidenceRefs: draft.evidenceRefs,
            implementerAgentId: pair.implementerAgentId,
            reviewerAgentId: pair.reviewerAgentId,
            targetFiles: effectiveTargetFiles,
            sessionId,
          });
    } catch (error) {
      return { started: false, skippedReason: "invalid_proposal_state", error: error instanceof Error ? error.message : String(error) };
    }

    this.inFlight = true;
    const startedAt = this.now().toISOString();
    const parentTrace = getCurrentTraceContext();
    this.db.appendAuditEvent({
      eventType: "evolution.direct_run_started", actor: "user", dataClass: "public", sessionId,
      payload: { proposalId: proposal.id, implementerAgentId: pair.implementerAgentId, reviewerAgentId: pair.reviewerAgentId },
    });
    const completion = this.executeDirectPipeline(proposal, sessionId, parentTrace?.traceId, parentTrace?.spanId).finally(() => {
      this.inFlight = false;
      const finishedAt = this.now().toISOString();
      try {
        this.db.appendAuditEvent({
          eventType: "evolution.direct_run_finished", actor: "system", dataClass: "public", sessionId,
          payload: { proposalId: proposal.id, startedAt, finishedAt },
        });
      } catch (auditErr) {
        // Ignore audit write failure if database closed during shutdown.
        void auditErr;
      }
    });
    completion.catch(() => undefined);
    return {
      started: true,
      proposal,
      message: `已在后台隔离 worktree 启动自进化提案 ${proposal.id}（实现者 ${pair.implementerAgentId}，独立评审者 ${pair.reviewerAgentId}），通过验证与跨模型评审后将自动推入 Inbox 等待人工审批。`,
      completion,
    };
  }

  public retryProposal(
    proposalId: string,
    options?: { implementerAgentId?: string; reviewerAgentId?: string; sessionId?: string },
  ): DirectEvolutionStartResult {
    const source = this.selfEvolution.getProposal(proposalId);
    if (!source) {
      return {
        started: false,
        skippedReason: "invalid_proposal_state",
        error: `Self-evolution proposal not found: ${proposalId}`,
      };
    }
    if (source.status !== "rejected" && source.status !== "failed") {
      return {
        started: false,
        skippedReason: "invalid_proposal_state",
        error: `Proposal '${source.id}' has status '${source.status}'; only 'rejected' or 'failed' proposals can be retried.`,
      };
    }

    const roster = this.acpCapabilityStore.getRosterSnapshot();
    const readyLocalIds = new Set(
      roster.entries
        .filter((entry) => entry.ready && entry.enabled && entry.nodeId === "local")
        .map((entry) => entry.agentId.toLowerCase()),
    );
    const reqImpl = options?.implementerAgentId?.trim() || undefined;
    const reqRev = options?.reviewerAgentId?.trim() || undefined;

    let implementerAgentId = reqImpl;
    let reviewerAgentId = reqRev;
    if (!reqImpl && !reqRev) {
      if (source.implementerAgentId && readyLocalIds.has(source.implementerAgentId.toLowerCase())) {
        implementerAgentId = source.implementerAgentId;
      }
      if (
        source.reviewerAgentId
        && readyLocalIds.has(source.reviewerAgentId.toLowerCase())
        && source.reviewerAgentId.toLowerCase() !== (implementerAgentId ?? "").toLowerCase()
      ) {
        reviewerAgentId = source.reviewerAgentId;
      }
    } else if (reqImpl && !reqRev) {
      if (
        source.reviewerAgentId
        && source.reviewerAgentId.toLowerCase() !== reqImpl.toLowerCase()
        && readyLocalIds.has(source.reviewerAgentId.toLowerCase())
      ) {
        reviewerAgentId = source.reviewerAgentId;
      }
    } else if (!reqImpl && reqRev) {
      if (
        source.implementerAgentId
        && source.implementerAgentId.toLowerCase() !== reqRev.toLowerCase()
        && readyLocalIds.has(source.implementerAgentId.toLowerCase())
      ) {
        implementerAgentId = source.implementerAgentId;
      }
    }

    const evidenceRefs = Array.from(new Set([...source.evidenceRefs, `retry_of:${source.id}`]));
    return this.startDirectProposal({
      title: source.title,
      summary: source.summary,
      rationale: source.rationale,
      category: source.category,
      evidenceRefs,
      targetFiles: [...source.targetFiles],
      implementerAgentId,
      reviewerAgentId,
      sessionId: options?.sessionId?.trim() || source.sessionId || undefined,
    });
  }

  private async executeDirectPipeline(
    proposal: SelfEvolutionProposal,
    sessionId: string,
    parentTraceId?: string,
    parentSpanId?: string,
  ): Promise<DirectEvolutionPipelineResult> {
    let summary = "";
    const evoTraceId = this.traceStore ? newTraceId() : null;
    const evoRootSpanId = this.traceStore ? newSpanId() : null;
    let traceOutcome: "ok" | "error" = "error";
    let traceErrorCode: string | null = null;
    if (this.traceStore && evoTraceId && evoRootSpanId) {
      this.traceStore.startRun({ traceId: evoTraceId, rootKind: "self_evolution", sessionId, taskId: proposal.id });
      this.traceStore.startSpan({
        spanId: evoRootSpanId,
        traceId: evoTraceId,
        kind: "self_evolution",
        name: "evolution.direct_pipeline",
        status: "running",
        sessionId,
        taskId: proposal.id,
        summary: {
          mode: "direct",
          proposalId: proposal.id,
          category: proposal.category,
          implementerAgentId: proposal.implementerAgentId ?? null,
          reviewerAgentId: proposal.reviewerAgentId ?? null,
        },
      });
      if (parentTraceId && isValidTraceId(parentTraceId) && parentTraceId !== evoTraceId) {
        this.traceStore.addLink({
          fromTraceId: parentTraceId,
          toTraceId: evoTraceId,
          fromSpanId: parentSpanId ?? null,
          toSpanId: evoRootSpanId,
          relation: "task_followup",
          metadata: { proposalId: proposal.id },
        });
      }
    }

    try {
      const prepared = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, "prepare_worktree", proposal.id, sessionId, () =>
        this.selfEvolution.prepareWorktree(proposal.id),
      );
      const implement = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, "implement", proposal.id, sessionId, () =>
        this.implementerRunner(prepared, prepared.worktreePath!, { ignoreBackgroundPause: true }),
      );
      if (!implement.ok) {
        const reason = implement.error || "Direct implementer failed.";
        traceErrorCode = "evolution_implement_failed";
        const rejected = this.selfEvolution.rejectProposal(proposal.id, reason);
        summary = `主动自进化实现失败：${reason}`;
        this.dreamingService.enqueueTailNotice({ id: `direct_evo_failed_${proposal.id}`, source: "evolution", text: summary });
        this.notifyOutcome({ proposal: rejected, mode: "direct", outcome: "failed", summary, detail: reason, sessionId });
        return { started: true, proposal: rejected, message: summary, error: reason };
      }
      const verified = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, "verify", proposal.id, sessionId, () =>
        this.selfEvolution.verifyWorktree(proposal.id),
      );
      if (verified.status !== "reviewing" || !verified.verifyPassed) {
        const reason = verified.failureReason || "Evolution verification failed.";
        traceErrorCode = "evolution_verify_failed";
        const rejected = this.selfEvolution.rejectProposal(proposal.id, reason);
        summary = `主动自进化验证失败：${reason}`;
        this.dreamingService.enqueueTailNotice({ id: `direct_evo_failed_${proposal.id}`, source: "evolution", text: summary });
        this.notifyOutcome({ proposal: rejected, mode: "direct", outcome: "failed", summary, detail: reason, sessionId });
        return { started: true, proposal: rejected, message: summary, error: reason };
      }
      const dpEval = await this.runOptionalDecisionPointEval(verified, verified.worktreePath!);
      const review = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, "review", proposal.id, sessionId, () =>
        this.reviewerRunner(verified, verified.worktreePath!, { ignoreBackgroundPause: true }),
      );
      const mergedReviewSummary = dpEval
        ? `${review.summary || "Approved."} | 决策点回归：${dpEval.summary}`
        : (review.summary || "Malformed review output.");
      const reviewed = this.selfEvolution.recordCrossReview(proposal.id, {
        reviewerAgentId: proposal.reviewerAgentId!, verdict: review.verdict, summary: mergedReviewSummary,
        findings: review.findings, workSessionId: review.workSessionId,
      });
      if (review.verdict === "approved") {
        const approved = this.selfEvolution.requestMergeApproval(proposal.id, sessionId).proposal;
        traceOutcome = "ok";
        summary = `提案 ${proposal.id} 已进入人工 Inbox 审批。`;
        this.dreamingService.enqueueTailNotice({ id: `direct_evo_approval_${proposal.id}`, source: "evolution", text: summary });
        this.notifyOutcome({
          proposal: approved,
          mode: "direct",
          outcome: "awaiting_approval",
          summary,
          detail: reviewed.crossReview?.summary,
          sessionId,
        });
        return { started: true, proposal: approved, message: summary };
      }
      const reviewSummary = (reviewed.crossReview?.findings ?? []).slice(0, 2).join("；") || reviewed.crossReview?.summary || "独立评审未通过";
      traceErrorCode = "evolution_review_changes_requested";
      const rejected = this.selfEvolution.rejectProposal(proposal.id, `独立评审要求修改：${reviewSummary}`);
      summary = `提案 ${proposal.id} 被评审要求修改并已清理工作树。`;
      this.dreamingService.enqueueTailNotice({ id: `direct_evo_changes_${proposal.id}`, source: "evolution", text: `主动自进化 ${proposal.id} 需要修改：${reviewSummary}` });
      this.notifyOutcome({
        proposal: rejected,
        mode: "direct",
        outcome: "rejected",
        summary,
        detail: `独立评审要求修改：${reviewSummary}`,
        sessionId,
      });
      return { started: true, proposal: rejected, message: summary };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      traceErrorCode = "evolution_exception";
      let latest = proposal;
      try {
        latest = this.selfEvolution.rejectProposal(proposal.id, message);
      } catch (cleanupError) {
        void cleanupError;
        latest = this.selfEvolution.getProposal(proposal.id) ?? proposal;
      }
      summary = `主动自进化失败：${message}`;
      this.dreamingService.enqueueTailNotice({ id: `direct_evo_failed_${proposal.id}`, source: "evolution", text: summary });
      this.notifyOutcome({ proposal: latest, mode: "direct", outcome: "failed", summary, detail: message, sessionId });
      return { started: true, proposal: latest, error: message, message: summary };
    } finally {
      if (this.traceStore && evoTraceId && evoRootSpanId) {
        this.traceStore.finishSpan({
          spanId: evoRootSpanId,
          traceId: evoTraceId,
          status: traceOutcome,
          errorCode: traceErrorCode,
          summaryPatch: { summary: summary.slice(0, 240) },
        });
        this.traceStore.finishRun(evoTraceId, traceOutcome);
      }
      try {
        const state = parseState(this.db.getState(AUTO_EVOLUTION_STATE_KEY), this.now());
        const next = pruneState({ ...state, lastRunAt: this.now().toISOString(), lastSummary: summary }, this.now());
        this.db.setState(AUTO_EVOLUTION_STATE_KEY, JSON.stringify(next));
      } catch (stateErr) {
        // Ignore state persistence failure if database closed during shutdown.
        void stateErr;
      }
    }
  }

  public async processDreamReport(report: DreamReport): Promise<AutoEvolutionRunnerResult> {
    const now = this.now();
    const state = parseState(this.db.getState(AUTO_EVOLUTION_STATE_KEY), now);
    if (!state.enabled) return { processed: false, skippedReason: "disabled" };
    if (this.db.getState("restore_paused") === "true") return { processed: false, skippedReason: "restore_paused" };
    if (this.db.getState("pause_all_background") === "true") return { processed: false, skippedReason: "pause_all_background" };
    if (this.inFlight) return { processed: false, skippedReason: "in_flight" };

    const day = todayKey(now);
    if ((state.dailyCounts[day] ?? 0) >= state.maxProposalsPerDay) {
      return { processed: false, skippedReason: "daily_cap_reached" };
    }

    const eligible: Array<{ draft: DreamEvolutionProposalDraft; fingerprint: string; targetFiles: string[] }> = [];
    const drafts = Array.isArray(report.evolutionProposals) ? report.evolutionProposals : [];
    for (const draft of drafts) {
      const fence = validateEvolutionPatchPaths(draft.suggestedFiles);
      const fingerprint = draftFingerprint(draft);
      if (!fence.allowed || state.processedDraftKeys[fingerprint]) continue;
      eligible.push({ draft, fingerprint, targetFiles: fence.normalizedPaths });
    }
    if (eligible.length === 0) return { processed: false, skippedReason: "no_eligible_drafts" };

    const selected = eligible[0]!;
    const roster = this.acpCapabilityStore.getRosterSnapshot();
    const pair = this.selectAgentPairHook?.(selected.draft, roster) ?? chooseAgentPair(selected.draft, roster);
    if (!pair || pair.implementerAgentId === pair.reviewerAgentId) {
      return { processed: false, skippedReason: "insufficient_distinct_agents" };
    }

    this.inFlight = true;
    const primarySessionId = this.db.getOrCreatePrimaryBotSession().id;
    const claimedAt = now.toISOString();
    const claimedState = pruneState({
      ...state,
      dailyCounts: { ...state.dailyCounts, [day]: (state.dailyCounts[day] ?? 0) + 1 },
      processedDraftKeys: {
        ...state.processedDraftKeys,
        [selected.fingerprint]: { proposalId: "pending", processedAt: claimedAt },
      },
      lastRunAt: claimedAt,
      lastSummary: `Processing Dreaming report ${report.runId}`,
    }, now);
    this.db.setState(AUTO_EVOLUTION_STATE_KEY, JSON.stringify(claimedState));

    let proposal: SelfEvolutionProposal | null = null;
    const evoTraceId = this.traceStore ? newTraceId() : null;
    const evoRootSpanId = this.traceStore ? newSpanId() : null;
    let traceOutcome: "ok" | "error" = "error";
    let traceErrorCode: string | null = null;
    if (this.traceStore && evoTraceId && evoRootSpanId) {
      this.traceStore.startRun({ traceId: evoTraceId, rootKind: "self_evolution", sessionId: primarySessionId });
      this.traceStore.startSpan({
        spanId: evoRootSpanId,
        traceId: evoTraceId,
        kind: "self_evolution",
        name: "evolution.auto_dream_pipeline",
        status: "running",
        sessionId: primarySessionId,
        summary: {
          mode: "auto_dream",
          dreamRunId: report.runId,
          category: selected.draft.category,
          implementerAgentId: pair.implementerAgentId,
          reviewerAgentId: pair.reviewerAgentId,
        },
      });
      if (report.traceId && isValidTraceId(report.traceId) && report.traceId !== evoTraceId) {
        this.traceStore.addLink({
          fromTraceId: report.traceId,
          toTraceId: evoTraceId,
          toSpanId: evoRootSpanId,
          relation: "derived_from",
          metadata: { dreamRunId: report.runId },
        });
      }
    }

    try {
      proposal = this.selfEvolution.createProposal({
        title: selected.draft.title,
        summary: selected.draft.summary,
        rationale: selected.draft.rationale,
        category: selected.draft.category,
        evidenceRefs: selected.draft.evidenceRefs,
        implementerAgentId: pair.implementerAgentId,
        reviewerAgentId: pair.reviewerAgentId,
        targetFiles: selected.targetFiles,
        sessionId: primarySessionId,
      });
      if (this.traceStore && evoTraceId && evoRootSpanId) {
        this.traceStore.addRef(evoTraceId, evoRootSpanId, "task", proposal.id);
      }
      const prepared = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, "prepare_worktree", proposal.id, primarySessionId, () =>
        this.selfEvolution.prepareWorktree(proposal!.id),
      );
      const implement = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, "implement", proposal.id, primarySessionId, () =>
        this.implementerRunner(prepared, prepared.worktreePath!),
      );
      if (!implement.ok) {
        const reason = implement.error || "Autonomous implementer failed.";
        traceErrorCode = "evolution_implement_failed";
        const rejected = this.selfEvolution.rejectProposal(proposal.id, reason);
        const summary = `自动实现失败：${implement.error || "unknown error"}`;
        this.dreamingService.enqueueTailNotice({
          id: `auto_evo_failed_${proposal.id}`,
          source: "evolution",
          text: `自动演进 ${proposal.id} 实现失败：${reason}`,
        });
        this.notifyOutcome({
          proposal: rejected,
          mode: "auto_dream",
          outcome: "failed",
          summary,
          detail: reason,
          sessionId: primarySessionId,
        });
        return this.finish(selected.fingerprint, proposal.id, summary);
      }

      const verified = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, "verify", proposal.id, primarySessionId, () =>
        this.selfEvolution.verifyWorktree(proposal!.id),
      );
      if (verified.status !== "reviewing" || !verified.verifyPassed) {
        const reason = verified.failureReason || "Evolution verification failed.";
        traceErrorCode = "evolution_verify_failed";
        const rejected = this.selfEvolution.rejectProposal(proposal.id, reason);
        const summary = `验证失败：${verified.failureReason || "unknown error"}`;
        this.dreamingService.enqueueTailNotice({
          id: `auto_evo_verify_failed_${proposal.id}`,
          source: "evolution",
          text: `自动演进 ${proposal.id} 验证失败：${reason}`,
        });
        this.notifyOutcome({
          proposal: rejected,
          mode: "auto_dream",
          outcome: "failed",
          summary,
          detail: reason,
          sessionId: primarySessionId,
        });
        return this.finish(selected.fingerprint, proposal.id, summary);
      }

      const dpEval = await this.runOptionalDecisionPointEval(verified, verified.worktreePath!);
      const review = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, "review", proposal.id, primarySessionId, () =>
        this.reviewerRunner(verified, verified.worktreePath!),
      );
      const mergedReviewSummary = dpEval
        ? `${review.summary || "Approved."} | 决策点回归：${dpEval.summary}`
        : (review.summary || "Malformed or empty review output.");
      const reviewed = this.selfEvolution.recordCrossReview(proposal.id, {
        reviewerAgentId: pair.reviewerAgentId,
        verdict: review.verdict,
        summary: mergedReviewSummary,
        findings: review.findings,
        workSessionId: review.workSessionId,
      });
      if (review.verdict === "approved") {
        traceOutcome = "ok";
        const approved = this.selfEvolution.requestMergeApproval(proposal.id, primarySessionId).proposal;
        const summary = `提案 ${proposal.id} 已进入人工 Inbox 审批。`;
        this.dreamingService.enqueueTailNotice({
          id: `auto_evo_approval_${proposal.id}`,
          source: "evolution",
          text: `自动演进 ${proposal.id} 已通过独立评审，等待 Inbox 人工审批。`,
        });
        this.notifyOutcome({
          proposal: approved,
          mode: "auto_dream",
          outcome: "awaiting_approval",
          summary,
          detail: reviewed.crossReview?.summary,
          sessionId: primarySessionId,
        });
        return this.finish(selected.fingerprint, proposal.id, summary);
      }

      traceErrorCode = "evolution_review_changes_requested";
      const reviewSummary = (reviewed.crossReview?.findings ?? []).slice(0, 2).join("；") || reviewed.crossReview?.summary || "独立评审未通过";
      const rejected = this.selfEvolution.rejectProposal(proposal.id, `独立评审要求修改：${reviewSummary}`);
      const summary = `提案 ${proposal.id} 被评审要求修改并已清理工作树。`;
      this.dreamingService.enqueueTailNotice({
        id: `auto_evo_changes_${proposal.id}`,
        source: "evolution",
        text: `自动演进 ${proposal.id} 需要修改：${reviewSummary}`,
      });
      this.notifyOutcome({
        proposal: rejected,
        mode: "auto_dream",
        outcome: "rejected",
        summary,
        detail: `独立评审要求修改：${reviewSummary}`,
        sessionId: primarySessionId,
      });
      return this.finish(selected.fingerprint, proposal.id, summary);
    } catch (error) {
      traceErrorCode = "evolution_exception";
      const message = error instanceof Error ? error.message : String(error);
      let latest: SelfEvolutionProposal | null = proposal;
      if (proposal) {
        try {
          latest = this.selfEvolution.rejectProposal(proposal.id, message);
        } catch (cleanupErr) {
          void cleanupErr;
          latest = this.selfEvolution.getProposal(proposal.id) ?? proposal;
        }
      }
      const summary = `自动演进失败：${message}`;
      this.dreamingService.enqueueTailNotice({
        id: `auto_evo_error_${proposal?.id ?? selected.fingerprint.slice(0, 10)}`,
        source: "evolution",
        text: `自动演进${proposal ? ` ${proposal.id}` : ""} 失败：${message}`,
      });
      if (latest) {
        this.notifyOutcome({
          proposal: latest,
          mode: "auto_dream",
          outcome: "failed",
          summary,
          detail: message,
          sessionId: primarySessionId,
        });
      }
      return this.finish(selected.fingerprint, proposal?.id, summary);
    } finally {
      if (this.traceStore && evoTraceId && evoRootSpanId) {
        this.traceStore.finishSpan({
          spanId: evoRootSpanId,
          traceId: evoTraceId,
          status: traceOutcome,
          errorCode: traceErrorCode,
          summaryPatch: { proposalId: proposal?.id ?? null },
        });
        this.traceStore.finishRun(evoTraceId, traceOutcome);
      }
      this.inFlight = false;
    }
  }

  private finish(fingerprint: string, proposalId: string | undefined, summary: string): AutoEvolutionRunnerResult {
    const state = parseState(this.db.getState(AUTO_EVOLUTION_STATE_KEY), this.now());
    const existing = state.processedDraftKeys[fingerprint];
    const next = pruneState({
      ...state,
      processedDraftKeys: {
        ...state.processedDraftKeys,
        [fingerprint]: { proposalId: proposalId || existing?.proposalId || "unknown", processedAt: existing?.processedAt || this.now().toISOString() },
      },
      lastRunAt: this.now().toISOString(),
      lastSummary: summary,
    }, this.now());
    this.db.setState(AUTO_EVOLUTION_STATE_KEY, JSON.stringify(next));
    return { processed: true, proposalId, summary };
  }
}
