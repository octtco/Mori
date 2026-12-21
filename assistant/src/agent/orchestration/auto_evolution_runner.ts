import crypto from "node:crypto";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { AcpCapabilityRosterSnapshot, AcpCapabilityStore, AcpRosterEntry } from "./acp_capability_store.ts";
import type { DreamEvolutionProposalDraft, DreamReport, DreamingService } from "./dreaming_service.ts";
import {
  SelfEvolutionService,
  type SelfEvolutionCategory,
  type SelfEvolutionProposal,
  validateEvolutionPatchPaths,
} from "./self_evolution_service.ts";

export const AUTO_EVOLUTION_STATE_KEY = "auto_evolution_state_v1";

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

export interface AutoEvolutionRunnerDeps {
  db: KernelDatabase;
  selfEvolution: SelfEvolutionService;
  dreamingService: DreamingService;
  acpCapabilityStore: AcpCapabilityStore;
  selectAgentPair?: (draft: DreamEvolutionProposalDraft, roster: AcpCapabilityRosterSnapshot) => {
    implementerAgentId: string;
    reviewerAgentId: string;
  } | null;
  implementerRunner: (proposal: SelfEvolutionProposal, worktreePath: string, options?: { ignoreBackgroundPause?: boolean }) => Promise<AutoEvolutionImplementerResult>;
  reviewerRunner: (proposal: SelfEvolutionProposal, worktreePath: string, options?: { ignoreBackgroundPause?: boolean }) => Promise<AutoEvolutionReviewerResult>;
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
  return now.toISOString().slice(0, 10);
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
  private readonly selectAgentPairHook?: AutoEvolutionRunnerDeps["selectAgentPair"];
  private readonly implementerRunner: AutoEvolutionRunnerDeps["implementerRunner"];
  private readonly reviewerRunner: AutoEvolutionRunnerDeps["reviewerRunner"];
  private readonly now: () => Date;
  private inFlight = false;

  constructor(deps: AutoEvolutionRunnerDeps) {
    this.db = deps.db;
    this.selfEvolution = deps.selfEvolution;
    this.dreamingService = deps.dreamingService;
    this.acpCapabilityStore = deps.acpCapabilityStore;
    this.selectAgentPairHook = deps.selectAgentPair;
    this.implementerRunner = deps.implementerRunner;
    this.reviewerRunner = deps.reviewerRunner;
    this.now = deps.now ?? (() => new Date());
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
    this.db.appendAuditEvent({
      eventType: "evolution.direct_run_started", actor: "user", dataClass: "public", sessionId,
      payload: { proposalId: proposal.id, implementerAgentId: pair.implementerAgentId, reviewerAgentId: pair.reviewerAgentId },
    });
    const completion = this.executeDirectPipeline(proposal, sessionId).finally(() => {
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

  private async executeDirectPipeline(proposal: SelfEvolutionProposal, sessionId: string): Promise<DirectEvolutionPipelineResult> {
    let summary = "";
    try {
      const prepared = this.selfEvolution.prepareWorktree(proposal.id);
      const implement = await this.implementerRunner(prepared, prepared.worktreePath!, { ignoreBackgroundPause: true });
      if (!implement.ok) {
        const reason = implement.error || "Direct implementer failed.";
        this.selfEvolution.rejectProposal(proposal.id, reason);
        summary = `主动自进化实现失败：${reason}`;
        this.dreamingService.enqueueTailNotice({ id: `direct_evo_failed_${proposal.id}`, source: "evolution", text: summary });
        return { started: true, proposal: this.selfEvolution.getProposal(proposal.id) ?? proposal, message: summary, error: reason };
      }
      const verified = await this.selfEvolution.verifyWorktree(proposal.id);
      if (verified.status !== "reviewing" || !verified.verifyPassed) {
        const reason = verified.failureReason || "Evolution verification failed.";
        this.selfEvolution.rejectProposal(proposal.id, reason);
        summary = `主动自进化验证失败：${reason}`;
        this.dreamingService.enqueueTailNotice({ id: `direct_evo_failed_${proposal.id}`, source: "evolution", text: summary });
        return { started: true, proposal: this.selfEvolution.getProposal(proposal.id) ?? verified, message: summary, error: reason };
      }
      const review = await this.reviewerRunner(verified, verified.worktreePath!, { ignoreBackgroundPause: true });
      const reviewed = this.selfEvolution.recordCrossReview(proposal.id, {
        reviewerAgentId: proposal.reviewerAgentId!, verdict: review.verdict, summary: review.summary || "Malformed review output.",
        findings: review.findings, workSessionId: review.workSessionId,
      });
      if (review.verdict === "approved") {
        const approved = this.selfEvolution.requestMergeApproval(proposal.id, sessionId).proposal;
        summary = `提案 ${proposal.id} 已进入人工 Inbox 审批。`;
        this.dreamingService.enqueueTailNotice({ id: `direct_evo_approval_${proposal.id}`, source: "evolution", text: summary });
        return { started: true, proposal: approved, message: summary };
      }
      const reviewSummary = (reviewed.crossReview?.findings ?? []).slice(0, 2).join("；") || reviewed.crossReview?.summary || "独立评审未通过";
      const rejected = this.selfEvolution.rejectProposal(proposal.id, `独立评审要求修改：${reviewSummary}`);
      summary = `提案 ${proposal.id} 被评审要求修改并已清理工作树。`;
      this.dreamingService.enqueueTailNotice({ id: `direct_evo_changes_${proposal.id}`, source: "evolution", text: `主动自进化 ${proposal.id} 需要修改：${reviewSummary}` });
      return { started: true, proposal: rejected, message: summary };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try { this.selfEvolution.rejectProposal(proposal.id, message); } catch (cleanupError) { void cleanupError; }
      summary = `主动自进化失败：${message}`;
      this.dreamingService.enqueueTailNotice({ id: `direct_evo_failed_${proposal.id}`, source: "evolution", text: summary });
      return { started: true, proposal: this.selfEvolution.getProposal(proposal.id) ?? proposal, error: message, message: summary };
    } finally {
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
      const prepared = this.selfEvolution.prepareWorktree(proposal.id);
      const implement = await this.implementerRunner(prepared, prepared.worktreePath!);
      if (!implement.ok) {
        this.selfEvolution.rejectProposal(proposal.id, implement.error || "Autonomous implementer failed.");
        return this.finish(selected.fingerprint, proposal.id, `自动实现失败：${implement.error || "unknown error"}`);
      }

      const verified = await this.selfEvolution.verifyWorktree(proposal.id);
      if (verified.status !== "reviewing" || !verified.verifyPassed) {
        this.selfEvolution.rejectProposal(proposal.id, verified.failureReason || "Evolution verification failed.");
        return this.finish(selected.fingerprint, proposal.id, `验证失败：${verified.failureReason || "unknown error"}`);
      }

      const review = await this.reviewerRunner(verified, verified.worktreePath!);
      const reviewed = this.selfEvolution.recordCrossReview(proposal.id, {
        reviewerAgentId: pair.reviewerAgentId,
        verdict: review.verdict,
        summary: review.summary || "Malformed or empty review output.",
        findings: review.findings,
        workSessionId: review.workSessionId,
      });
      if (review.verdict === "approved") {
        this.selfEvolution.requestMergeApproval(proposal.id, primarySessionId);
        this.dreamingService.enqueueTailNotice({
          id: `auto_evo_approval_${proposal.id}`,
          source: "evolution",
          text: `自动演进 ${proposal.id} 已通过独立评审，等待 Inbox 人工审批。`,
        });
        return this.finish(selected.fingerprint, proposal.id, `提案 ${proposal.id} 已进入人工 Inbox 审批。`);
      }

      const reviewSummary = (reviewed.crossReview?.findings ?? []).slice(0, 2).join("；") || reviewed.crossReview?.summary || "独立评审未通过";
      this.selfEvolution.rejectProposal(proposal.id, `独立评审要求修改：${reviewSummary}`);
      this.dreamingService.enqueueTailNotice({
        id: `auto_evo_changes_${proposal.id}`,
        source: "evolution",
        text: `自动演进 ${proposal.id} 需要修改：${reviewSummary}`,
      });
      return this.finish(selected.fingerprint, proposal.id, `提案 ${proposal.id} 被评审要求修改并已清理工作树。`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (proposal) {
        try {
          this.selfEvolution.rejectProposal(proposal.id, message);
        } catch {
          // Best-effort cleanup after an autonomous pipeline failure.
        }
      }
      return this.finish(selected.fingerprint, proposal?.id, `自动演进失败：${message}`);
    } finally {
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
