import crypto from "node:crypto";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { AcpCapabilityRosterSnapshot, AcpCapabilityStore, AcpRosterEntry } from "./acp_capability_store.ts";
import type { DreamEvolutionProposalDraft, DreamReport, DreamingService } from "./dreaming_service.ts";
import {
  SelfEvolutionService,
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

export interface AutoEvolutionRunnerDeps {
  db: KernelDatabase;
  selfEvolution: SelfEvolutionService;
  dreamingService: DreamingService;
  acpCapabilityStore: AcpCapabilityStore;
  selectAgentPair?: (draft: DreamEvolutionProposalDraft, roster: AcpCapabilityRosterSnapshot) => {
    implementerAgentId: string;
    reviewerAgentId: string;
  } | null;
  implementerRunner: (proposal: SelfEvolutionProposal, worktreePath: string) => Promise<AutoEvolutionImplementerResult>;
  reviewerRunner: (proposal: SelfEvolutionProposal, worktreePath: string) => Promise<AutoEvolutionReviewerResult>;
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
