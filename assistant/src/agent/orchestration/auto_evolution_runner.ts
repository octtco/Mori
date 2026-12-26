import crypto from "node:crypto";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { ExecutionBlockReason, ExecutionOutcomeKind } from "../execution/outcome.ts";
import { getCurrentTraceContext, isValidTraceId, newSpanId, newTraceId, runWithTraceContext } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import type { AcpCapabilityRosterSnapshot, AcpCapabilityStore, AcpRosterEntry } from "./acp_capability_store.ts";
import type { DreamEvolutionProposalDraft, DreamReport, DreamingService } from "./dreaming_service.ts";
import {
  formatStructuredFindingLine,
  validateStructuredReviewReport,
  type StructuredReviewFinding,
} from "./evolution_review.ts";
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

export interface AutoEvolutionImplementerFeedback {
  kind: "verify_failed" | "review_changes_requested";
  round: number;
  details: string;
}

export interface AutoEvolutionImplementerOptions {
  ignoreBackgroundPause?: boolean;
  feedback?: AutoEvolutionImplementerFeedback;
}

export interface AutoEvolutionImplementerResult {
  ok: boolean;
  workSessionId?: string;
  summary?: string;
  error?: string;
  outcomeKind?: ExecutionOutcomeKind;
  blockReason?: ExecutionBlockReason | null;
  pendingApprovalId?: string | null;
  workSessionStatus?: string | null;
  attemptStatus?: string | null;
}

export interface AutoEvolutionReviewerContext {
  round: number;
  maxRevisions: number;
  previousFindings?: string[];
  /** True on the single allowed same-patch protocol re-submission retry (does not consume code revision rounds). */
  protocolRetry?: boolean;
  protocolErrorDetail?: string;
}

export interface AutoEvolutionReviewerOptions {
  ignoreBackgroundPause?: boolean;
  reviewContext?: AutoEvolutionReviewerContext;
}

export interface AutoEvolutionReviewerResult {
  ok?: boolean;
  verdict: "approved" | "changes_requested";
  summary: string;
  findings?: string[];
  structuredFindings?: StructuredReviewFinding[];
  protocolError?: boolean;
  protocolErrorCode?: string;
  headSha?: string | null;
  patchSha256?: string | null;
  readonlyBoundaryVerified?: boolean;
  reviewAttemptId?: string | null;
  workSessionId?: string;
  outcomeKind?: ExecutionOutcomeKind;
  blockReason?: ExecutionBlockReason | null;
  pendingApprovalId?: string | null;
  workSessionStatus?: string | null;
  attemptStatus?: string | null;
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
  outcome: "awaiting_approval" | "needs_attention" | "rejected" | "failed";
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
  implementerRunner: (proposal: SelfEvolutionProposal, worktreePath: string, options?: AutoEvolutionImplementerOptions) => Promise<AutoEvolutionImplementerResult>;
  reviewerRunner: (proposal: SelfEvolutionProposal, worktreePath: string, options?: AutoEvolutionReviewerOptions) => Promise<AutoEvolutionReviewerResult>;
  decisionPointEvalHook?: (proposal: SelfEvolutionProposal, worktreePath: string) => Promise<AutoEvolutionDecisionPointEvalSummary | null>;
  onEvolutionOutcome?: (event: AutoEvolutionOutcomeEvent) => void;
  /** Max bounded self-repair rounds when `verifyWorktree` fails on a path-fence-valid change (default 1). */
  maxVerifyRepairs?: number;
  /** Max bounded revision rounds when cross-review returns concrete `blocker` findings (default 2). */
  maxReviewRevisions?: number;
  now?: () => Date;
}

function isCancelledAttempt(result: { outcomeKind?: ExecutionOutcomeKind; attemptStatus?: string | null }): boolean {
  return result.outcomeKind === "cancelled" || result.attemptStatus === "cancelled" || result.attemptStatus === "superseded";
}

interface ClassifiedReviewGate {
  approvalBlocked: boolean;
  cancelled: boolean;
  protocolError: boolean;
  executionFailed: boolean;
  approved: boolean;
  actionableRevision: boolean;
  advisories: StructuredReviewFinding[];
  blockerLines: string[];
  spanStatus: "ok" | "error" | "aborted";
  spanErrorCode: string | null;
}

/**
 * Single authoritative review gate shared by BOTH pipeline transitions and trace span status:
 * - `approval_required` pauses & preserves workspace (never treated as review failure).
 * - `protocolError` triggers at most 1 same-patch retry, then `needs_attention` (never masquerades as code findings).
 * - Structured findings + verified readonly/patch provenance are strictly required: host deterministically
 *   computes `approved = blockers.length === 0` (`advisory` never blocks!).
 */
function classifyReviewGate(
  review: AutoEvolutionReviewerResult,
  expectedPatch?: { headSha?: string | null; patchSha256?: string | null },
): ClassifiedReviewGate {
  const approvalBlocked = review.outcomeKind === "blocked" && review.blockReason === "approval_required";
  const cancelled = isCancelledAttempt(review);
  const parsed = validateStructuredReviewReport({
    version: 1, summary: review.summary, findings: review.structuredFindings,
  }, { requireFile: true });
  const incomplete = (review.outcomeKind !== undefined && review.outcomeKind !== "succeeded")
    || (review.attemptStatus != null && review.attemptStatus !== "completed")
    || (review.workSessionStatus != null && review.workSessionStatus !== "completed");
  const protocolError = !approvalBlocked && !cancelled && !incomplete
    && (review.protocolError === true || (review.ok === true && !parsed.ok));
  const executionFailed = !approvalBlocked && !cancelled && !protocolError && (
    incomplete || review.ok !== true || !parsed.ok
    || review.readonlyBoundaryVerified !== true
    || !review.workSessionId?.trim() || !review.reviewAttemptId?.trim()
    || !review.headSha || review.headSha !== expectedPatch?.headSha
    || !review.patchSha256 || review.patchSha256 !== expectedPatch?.patchSha256
  );
  const structured = parsed.ok ? parsed.report.findings : [];
  const blockers = structured.filter((f) => f.severity === "blocker");
  const advisories = structured.filter((f) => f.severity === "advisory");
  const blockerLines = blockers.map(formatStructuredFindingLine);
  const valid = !approvalBlocked && !cancelled && !protocolError && !executionFailed;
  const approved = valid && blockers.length === 0;
  const actionableRevision = valid && blockers.length > 0;

  let spanStatus: "ok" | "error" | "aborted" = "ok";
  let spanErrorCode: string | null = null;
  if (approvalBlocked) {
    spanStatus = "aborted";
    spanErrorCode = "evolution_review_awaiting_approval";
  } else if (cancelled) {
    spanStatus = "aborted";
    spanErrorCode = "evolution_review_aborted";
  } else if (protocolError) {
    spanStatus = "error";
    spanErrorCode = "evolution_review_protocol_error";
  } else if (executionFailed) {
    spanStatus = "error";
    spanErrorCode = "evolution_review_failed";
  } else if (!approved) {
    spanStatus = "error";
    spanErrorCode = review.verdict === "approved"
      ? "evolution_review_invalid_approval"
      : "evolution_review_changes_requested";
  }

  return {
    approvalBlocked,
    cancelled,
    protocolError,
    executionFailed,
    approved,
    actionableRevision,
    advisories,
    blockerLines,
    spanStatus,
    spanErrorCode,
  };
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
  private readonly maxVerifyRepairs: number;
  private readonly maxReviewRevisions: number;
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
    this.maxVerifyRepairs = Math.max(0, Math.min(2, Math.trunc(deps.maxVerifyRepairs ?? 1)));
    this.maxReviewRevisions = Math.max(0, Math.min(3, Math.trunc(deps.maxReviewRevisions ?? 2)));
    this.now = deps.now ?? (() => new Date());
  }

  private async runImplementAndVerifyWithRepair(params: {
    proposal: SelfEvolutionProposal;
    worktreePath: string;
    sessionId: string;
    evoTraceId: string | null;
    evoRootSpanId: string | null;
    ignoreBackgroundPause?: boolean;
    initialFeedback?: AutoEvolutionImplementerFeedback;
    phasePrefix?: string;
    previousPatchIdentity?: { headSha: string | null; patchSha256: string | null } | null;
  }): Promise<
    | { ok: true; verified: SelfEvolutionProposal }
    | {
        ok: false;
        stage: "implement" | "verify" | "path_fence" | "no_change" | "blocked_approval";
        reason: string;
        pendingApprovalId?: string | null;
        cancelled?: boolean;
      }
  > {
    const { proposal, worktreePath, sessionId, evoTraceId, evoRootSpanId, ignoreBackgroundPause } = params;
    const prefix = params.phasePrefix ?? "";

    const impl = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, `${prefix}implement`, proposal.id, sessionId, () =>
      this.implementerRunner(proposal, worktreePath, {
        ...(ignoreBackgroundPause ? { ignoreBackgroundPause: true } : {}),
        ...(params.initialFeedback ? { feedback: params.initialFeedback } : {}),
      }),
    );
    if (impl.outcomeKind === "no_change") {
      return { ok: false, stage: "no_change", reason: impl.error || "实现未交付有效改动。" };
    }
    if (!impl.ok || (impl.outcomeKind && impl.outcomeKind !== "succeeded") || isCancelledAttempt(impl)) {
      if (impl.outcomeKind === "blocked" && impl.blockReason === "approval_required") {
        return {
          ok: false,
          stage: "blocked_approval",
          reason: impl.error || "等待人工审批，已保留隔离工作树与现场。",
          pendingApprovalId: impl.pendingApprovalId ?? null,
        };
      }
      return { ok: false, stage: "implement", reason: impl.error || "Implementer failed.", cancelled: isCancelledAttempt(impl) };
    }

    // Safely auto-commit clean, path-fence-verified edits if the implementer forgot `git commit`.
    const autoCommit = this.selfEvolution.commitIsolatedWorktreeChangesIfSafe(proposal.id);
    if (autoCommit.blockedReason) {
      return { ok: false, stage: autoCommit.pathFenceBlocked ? "path_fence" : "implement", reason: autoCommit.blockedReason };
    }
    if (!autoCommit.changedFiles.length) {
      return { ok: false, stage: "no_change", reason: "当前工作树相对基线没有有效改动，已停止验证与评审。" };
    }
    // Short-circuit no-op revision rounds BEFORE burning another verify + independent review on identical code.
    if (params.previousPatchIdentity) {
      const afterIdentity = this.selfEvolution.getWorktreePatchIdentity(proposal.id);
      const prevHead = params.previousPatchIdentity.headSha;
      const prevPatch = params.previousPatchIdentity.patchSha256;
      const sameHead = Boolean(prevHead && afterIdentity && afterIdentity.headSha === prevHead);
      const samePatch = Boolean(prevPatch && afterIdentity && afterIdentity.patchSha256 === prevPatch);
      if (afterIdentity && !afterIdentity.hasUncommittedChanges && (sameHead || samePatch)) {
        return {
          ok: false,
          stage: "no_change",
          reason: `修订轮次未产生新的有效代码改动（HEAD=${afterIdentity.headSha.slice(0, 8)}，补丁指纹未变），已短路终止并保留已有验证与分支。`,
        };
      }
    }

    let verified = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, `${prefix}verify`, proposal.id, sessionId, () =>
      this.selfEvolution.verifyWorktree(proposal.id),
    );
    let repairRound = 0;
    while (
      (verified.status !== "reviewing" || !verified.verifyPassed)
      && verified.pathFencePassed
      && Boolean(verified.verifySummary)
      && repairRound < this.maxVerifyRepairs
    ) {
      repairRound += 1;
      const details = verified.verifySummary?.outputPreview?.trim() || verified.failureReason || "Verification failed.";
      let repairImpl: AutoEvolutionImplementerResult;
      try {
        repairImpl = await this.runEvolutionPhase(
          evoTraceId,
          evoRootSpanId,
          `${prefix}verify_repair_${repairRound}`,
          proposal.id,
          sessionId,
          () =>
            this.implementerRunner(verified, worktreePath, {
              ...(ignoreBackgroundPause ? { ignoreBackgroundPause: true } : {}),
              feedback: { kind: "verify_failed", round: repairRound, details },
            }),
        );
      } catch (repairErr) {
        const errMsg = repairErr instanceof Error ? repairErr.message : String(repairErr);
        return {
          ok: false,
          stage: "verify",
          reason: `${verified.failureReason || "Evolution verification failed."}（自动修复第 ${repairRound} 轮异常：${errMsg}）`,
        };
      }
      if (!repairImpl.ok || (repairImpl.outcomeKind && repairImpl.outcomeKind !== "succeeded") || isCancelledAttempt(repairImpl)) {
        if (repairImpl.outcomeKind === "blocked" && repairImpl.blockReason === "approval_required") {
          return {
            ok: false,
            stage: "blocked_approval",
            reason: repairImpl.error || "验证修复阶段等待人工审批，已保留隔离工作树与现场。",
            pendingApprovalId: repairImpl.pendingApprovalId ?? null,
          };
        }
        return {
          ok: false,
          stage: "verify",
          reason: `${verified.failureReason || "Evolution verification failed."}（自动修复第 ${repairRound} 轮未完成：${repairImpl.error || "unknown"}）`,
          cancelled: isCancelledAttempt(repairImpl),
        };
      }
      const repairAutoCommit = this.selfEvolution.commitIsolatedWorktreeChangesIfSafe(proposal.id);
      if (repairAutoCommit.blockedReason) {
        return { ok: false, stage: repairAutoCommit.pathFenceBlocked ? "path_fence" : "verify", reason: repairAutoCommit.blockedReason };
      }
      const repaired = this.selfEvolution.getWorktreePatchIdentity(proposal.id);
      if (repaired && !repaired.hasUncommittedChanges
        && (repaired.headSha === verified.headSha || repaired.patchSha256 === verified.patchSha256)) {
        return { ok: false, stage: "verify", reason: "验证修复未产生有效改动，已保留上次验证结果。" };
      }
      verified = await this.runEvolutionPhase(
        evoTraceId,
        evoRootSpanId,
        `${prefix}verify_retry_${repairRound}`,
        proposal.id,
        sessionId,
        () => this.selfEvolution.verifyWorktree(proposal.id),
      );
    }

    if (verified.status !== "reviewing" || !verified.verifyPassed) {
      const hitHardFence = !verified.pathFencePassed && verified.pathFenceViolations.length > 0;
      return {
        ok: false,
        stage: hitHardFence ? "path_fence" : "verify",
        reason: verified.failureReason || "Evolution verification failed.",
      };
    }
    return { ok: true, verified };
  }

  private async runReviewWithSingleProtocolRetry(params: {
    proposal: SelfEvolutionProposal;
    worktreePath: string;
    sessionId: string;
    evoTraceId: string | null;
    evoRootSpanId: string | null;
    ignoreBackgroundPause: boolean;
    phaseName: string;
    round: number;
    previousFindings?: string[];
  }): Promise<{ review: AutoEvolutionReviewerResult; gate: ClassifiedReviewGate }> {
    const runOnce = (protocolRetry: boolean, protocolErrorDetail?: string) =>
      this.runEvolutionPhase(
        params.evoTraceId,
        params.evoRootSpanId,
        protocolRetry ? `${params.phaseName}_protocol_retry` : params.phaseName,
        params.proposal.id,
        params.sessionId,
        () =>
          this.reviewerRunner(params.proposal, params.worktreePath, {
            ...(params.ignoreBackgroundPause ? { ignoreBackgroundPause: true } : {}),
            reviewContext: {
              round: params.round,
              maxRevisions: this.maxReviewRevisions,
              ...(params.previousFindings?.length ? { previousFindings: params.previousFindings } : {}),
              ...(protocolRetry ? { protocolRetry: true, protocolErrorDetail } : {}),
            },
          }),
      );

    const expectedPatch = { headSha: params.proposal.headSha, patchSha256: params.proposal.patchSha256 };
    let review = await runOnce(false);
    let gate = classifyReviewGate(review, expectedPatch);
    // Plan §3.14: Allow exactly 1 same-patch re-submission on structured protocol failure without
    // burning a code revision round.
    if (gate.protocolError) {
      review = await runOnce(true, review.protocolErrorCode || "malformed_review_output");
      gate = classifyReviewGate(review, expectedPatch);
    }
    return { review, gate };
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

      let spanStatus: "ok" | "error" | "aborted" = "ok";
      let spanErrorCode: string | null = null;
      const outcomeKind = typeof resultObj?.outcomeKind === "string" ? resultObj.outcomeKind : null;
      const blockReason = typeof resultObj?.blockReason === "string" ? resultObj.blockReason : null;
      const attemptStatus = typeof resultObj?.attemptStatus === "string" ? resultObj.attemptStatus : null;
      const isCancelled = outcomeKind === "cancelled" || attemptStatus === "cancelled" || attemptStatus === "superseded";
      const isReviewPhase = /(?:^|_)review(?:_revision_\d+)?(?:_protocol_retry)?$/.test(phaseName);

      if (isReviewPhase && resultObj && "verdict" in resultObj) {
        const curProp = this.selfEvolution.getProposal(proposalId);
        const gate = classifyReviewGate(
          resultObj as unknown as AutoEvolutionReviewerResult,
          curProp ? { headSha: curProp.headSha, patchSha256: curProp.patchSha256 } : undefined,
        );
        spanStatus = gate.spanStatus;
        spanErrorCode = gate.spanErrorCode;
      } else if (resultObj?.ok === false || isCancelled || (outcomeKind && outcomeKind !== "succeeded")) {
        if (outcomeKind === "blocked" && blockReason === "approval_required") {
          spanStatus = "aborted";
          spanErrorCode = `evolution_${phaseName}_awaiting_approval`;
        } else {
          spanStatus = isCancelled ? "aborted" : "error";
          spanErrorCode = isCancelled ? `evolution_${phaseName}_aborted` : `evolution_${phaseName}_failed`;
        }
      } else if (/(?:^|_)verify(?:_retry_\d+)?$/.test(phaseName) && resultObj && "verifyPassed" in resultObj && resultObj.verifyPassed !== true) {
        spanStatus = "error";
        spanErrorCode = "evolution_verify_failed";
      }

      this.traceStore.finishSpan({
        spanId: phaseSpanId,
        traceId,
        status: spanStatus,
        errorCode: spanErrorCode,
        summaryPatch: {
          ...(maybeWorkId ? { workSessionId: maybeWorkId } : {}),
          ...(outcomeKind ? { outcomeKind } : {}),
          ...(typeof resultObj?.error === "string" && resultObj.error ? { error: resultObj.error.slice(0, 240) } : {}),
        },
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

  /**
   * Single unified self-evolution execution pipeline shared by BOTH direct user-triggered runs
   * and automated Dreaming runs:
   * prepare -> implement (+verify/repair) -> independent readonly structured review (+1 protocol retry)
   * -> bounded blocker-only revision with headSha/patchSha256 no-change short-circuit
   * -> Inbox approval OR `needs_attention` (preserving verified worktree/branch/patch).
   * Only confirmed red-line violations or empty pre-edit failures destroy the worktree (`rejected`, `actor: "system"`).
   */
  private async runProposalPipeline(params: {
    mode: "direct" | "auto_dream";
    proposal: SelfEvolutionProposal;
    sessionId: string;
    ignoreBackgroundPause: boolean;
    parentTrace?: {
      traceId?: string | null;
      spanId?: string | null;
      relation: "task_followup" | "derived_from";
      metadata?: Record<string, unknown>;
    };
  }): Promise<{
    proposal: SelfEvolutionProposal;
    outcome: "awaiting_approval" | "needs_attention" | "paused_approval" | "rejected" | "failed";
    summary: string;
    error?: string;
  }> {
    const { mode, proposal, sessionId, ignoreBackgroundPause } = params;
    const modeLabel = mode === "direct" ? "主动自进化" : "自动演进";
    const noticePrefix = mode === "direct" ? "direct_evo" : "auto_evo";

    let summary = "";
    const evoTraceId = this.traceStore ? newTraceId() : null;
    const evoRootSpanId = this.traceStore ? newSpanId() : null;
    let traceOutcome: "ok" | "error" | "aborted" = "error";
    let traceErrorCode: string | null = null;

    if (this.traceStore && evoTraceId && evoRootSpanId) {
      this.traceStore.startRun({ traceId: evoTraceId, rootKind: "self_evolution", sessionId, taskId: proposal.id });
      this.traceStore.startSpan({
        spanId: evoRootSpanId,
        traceId: evoTraceId,
        kind: "self_evolution",
        name: mode === "direct" ? "evolution.direct_pipeline" : "evolution.auto_dream_pipeline",
        status: "running",
        sessionId,
        taskId: proposal.id,
        summary: {
          mode,
          proposalId: proposal.id,
          category: proposal.category,
          implementerAgentId: proposal.implementerAgentId ?? null,
          reviewerAgentId: proposal.reviewerAgentId ?? null,
          ...(params.parentTrace?.metadata ?? {}),
        },
      });
      this.traceStore.addRef(evoTraceId, evoRootSpanId, "task", proposal.id);
      if (params.parentTrace?.traceId && isValidTraceId(params.parentTrace.traceId) && params.parentTrace.traceId !== evoTraceId) {
        this.traceStore.addLink({
          fromTraceId: params.parentTrace.traceId,
          toTraceId: evoTraceId,
          ...(params.parentTrace.spanId ? { fromSpanId: params.parentTrace.spanId } : {}),
          toSpanId: evoRootSpanId,
          relation: params.parentTrace.relation,
          metadata: { proposalId: proposal.id, ...(params.parentTrace.metadata ?? {}) },
        });
      }
    }

    const parkForApproval = (
      preservedFallback: SelfEvolutionProposal,
      stageLabel: string,
      pendingApprovalId: string | null | undefined,
      reason: string,
    ) => {
      const fence = this.selfEvolution.inspectWorktreePathFence(proposal.id);
      if (!fence.allowed) return rejectFence(fence);
      traceOutcome = "aborted";
      traceErrorCode = "evolution_awaiting_permission_approval";
      const preserved = this.selfEvolution.getProposal(proposal.id) ?? preservedFallback;
      summary = `${modeLabel}${stageLabel}暂停等待人工审批（${pendingApprovalId ?? "Inbox"}），已保留隔离工作树与分支：${reason}`;
      this.dreamingService.enqueueTailNotice({ id: `${noticePrefix}_blocked_${proposal.id}`, source: "evolution", text: summary });
      return { proposal: preserved, outcome: "paused_approval" as const, summary };
    };

    const parkNeedsAttention = (
      code: Parameters<SelfEvolutionService["markNeedsAttention"]>[1]["code"],
      errorCode: string,
      reason: string,
      summaryPrefix: string,
      desiredTraceOutcome: "error" | "aborted" = "error",
    ) => {
      traceOutcome = desiredTraceOutcome;
      traceErrorCode = errorCode;
      const marked = this.selfEvolution.markNeedsAttention(proposal.id, { code, reason, actor: "system" });
      const patchHint = marked.recoveryPatchPath ? `（已保留分支 ${marked.branchName ?? ""} 与补丁 ${marked.recoveryPatchPath}）` : "";
      summary = `${summaryPrefix}：${reason}${patchHint}`;
      this.dreamingService.enqueueTailNotice({
        id: `${noticePrefix}_attention_${proposal.id}`,
        source: "evolution",
        text: `${modeLabel} ${proposal.id} 需人工介入（${code}），已保留分支与补丁：${reason}`,
      });
      this.notifyOutcome({
        proposal: marked,
        mode,
        outcome: "needs_attention",
        summary,
        detail: reason,
        sessionId,
      });
      return { proposal: marked, outcome: "needs_attention" as const, summary, error: reason };
    };

    const rejectHard = (errorCode: string, reason: string, summaryPrefix: string, notifyAs: "rejected" | "failed", cancelled = false) => {
      traceOutcome = cancelled ? "aborted" : "error";
      traceErrorCode = errorCode;
      const rejected = this.selfEvolution.rejectProposal(proposal.id, reason, { actor: "system" });
      const patchHint = rejected.recoveryPatchPath ? `（已保留补丁：${rejected.recoveryPatchPath}）` : "";
      summary = `${summaryPrefix}：${reason}${patchHint}`;
      this.dreamingService.enqueueTailNotice({
        id: `${noticePrefix}_failed_${proposal.id}`,
        source: "evolution",
        text: `${modeLabel} ${proposal.id} ${summaryPrefix}：${reason}`,
      });
      this.notifyOutcome({
        proposal: rejected,
        mode,
        outcome: notifyAs,
        summary,
        detail: reason,
        sessionId,
      });
      return { proposal: rejected, outcome: notifyAs, summary, error: reason };
    };

    const rejectFence = (fence: ReturnType<SelfEvolutionService["inspectWorktreePathFence"]>) => {
      const paths = fence.violations.map((v) => `${v.rawPath} [${v.code}]`).join(", ");
      return rejectHard("evolution_path_fence_blocked", `Evolution red-line path fence violated: ${paths}`, `${modeLabel}触发红线围栏已驳回`, "rejected");
    };

    try {
      const prepared = await this.runEvolutionPhase(evoTraceId, evoRootSpanId, "prepare_worktree", proposal.id, sessionId, () =>
        this.selfEvolution.prepareWorktree(proposal.id),
      );
      const firstPass = await this.runImplementAndVerifyWithRepair({
        proposal: prepared,
        worktreePath: prepared.worktreePath!,
        sessionId,
        evoTraceId,
        evoRootSpanId,
        ignoreBackgroundPause,
      });
      if (!firstPass.ok) {
        if (firstPass.stage === "blocked_approval") {
          return parkForApproval(prepared, "", firstPass.pendingApprovalId, firstPass.reason);
        }
        if (firstPass.stage === "no_change") {
          return parkNeedsAttention("no_change", "evolution_no_change", firstPass.reason, `${modeLabel}无有效改动`);
        }
        if (firstPass.stage === "path_fence") {
          return rejectHard("evolution_path_fence_blocked", firstPass.reason, `${modeLabel}触发红线围栏已驳回`, "rejected");
        }
        const fenceCheck = this.selfEvolution.inspectWorktreePathFence(proposal.id);
        if (!fenceCheck.allowed) return rejectFence(fenceCheck);
        if (fenceCheck.hasChanges) {
          // Preserve non-empty path-fence-valid worktree edits in `needs_attention` instead of destroying work!
          this.selfEvolution.commitIsolatedWorktreeChangesIfSafe(proposal.id);
          return parkNeedsAttention(
            firstPass.stage === "verify" ? "verify_failed" : "implement_failed",
            firstPass.cancelled ? "evolution_implement_aborted" : firstPass.stage === "verify" ? "evolution_verify_failed" : "evolution_implement_failed",
            firstPass.reason,
            firstPass.stage === "verify" ? `${modeLabel}验证未通过（已保留工作树）` : `${modeLabel}实现中断（已保留工作树改动）`,
            firstPass.cancelled ? "aborted" : "error",
          );
        }
        return rejectHard(
          firstPass.cancelled ? "evolution_implement_aborted" : firstPass.stage === "implement" ? "evolution_implement_failed" : "evolution_verify_failed",
          firstPass.reason,
          firstPass.stage === "implement" ? `${modeLabel}实现失败` : `${modeLabel}验证失败`,
          "failed",
          firstPass.cancelled,
        );
      }

      let currentVerified = firstPass.verified;
      let revisionRound = 0;
      let previousFindings: string[] | undefined;

      while (true) {
        const dpEval = await this.runOptionalDecisionPointEval(currentVerified, currentVerified.worktreePath!);
        const reviewPhaseName = revisionRound === 0 ? "review" : `review_revision_${revisionRound}`;
        const { review, gate } = await this.runReviewWithSingleProtocolRetry({
          proposal: currentVerified,
          worktreePath: currentVerified.worktreePath!,
          sessionId,
          evoTraceId,
          evoRootSpanId,
          ignoreBackgroundPause,
          phaseName: reviewPhaseName,
          round: revisionRound + 1,
          previousFindings,
        });

        if (gate.approvalBlocked) {
          return parkForApproval(currentVerified, revisionRound === 0 ? "独立评审" : "复审", review.pendingApprovalId, review.summary);
        }
        if (gate.protocolError) {
          return parkNeedsAttention(
            "review_protocol_error",
            "evolution_review_protocol_error",
            `独立评审结构化输出校验失败（同补丁重试 1 次后仍未通过）：${review.summary || review.protocolErrorCode || "malformed_review_output"}`,
            `${modeLabel}评审协议异常（已保留验证分支）`,
          );
        }
        if (gate.cancelled || gate.executionFailed) {
          return parkNeedsAttention(
            "review_incomplete",
            gate.cancelled ? "evolution_review_aborted" : "evolution_review_failed",
            review.summary || "独立评审未能正常完成或缺少完整来源校验。",
            `${modeLabel}评审未完成（已保留验证分支）`,
            gate.cancelled ? "aborted" : "error",
          );
        }

        const advisoryNote = gate.approved && gate.advisories.length > 0
          ? `（附 ${gate.advisories.length} 条非阻塞建议）`
          : "";
        const reviewed = this.selfEvolution.recordCrossReview(proposal.id, {
          reviewerAgentId: proposal.reviewerAgentId!,
          verdict: gate.approved ? "approved" : "changes_requested",
          summary: review.summary,
          decisionPointSummary: dpEval?.summary,
          structuredFindings: review.structuredFindings,
          headSha: review.headSha,
          patchSha256: review.patchSha256,
          readonlyBoundaryVerified: review.readonlyBoundaryVerified,
          reviewAttemptId: review.reviewAttemptId ?? null,
          workSessionId: review.workSessionId,
        });

        if (gate.approved) {
          const approved = this.selfEvolution.requestMergeApproval(proposal.id, sessionId).proposal;
          traceOutcome = "ok";
          summary = `提案 ${proposal.id} 已通过独立评审${advisoryNote}，进入人工 Inbox 审批。`;
          this.dreamingService.enqueueTailNotice({ id: `${noticePrefix}_approval_${proposal.id}`, source: "evolution", text: summary });
          this.notifyOutcome({
            proposal: approved,
            mode,
            outcome: "awaiting_approval",
            summary,
            detail: reviewed.crossReview?.summary,
            sessionId,
          });
          return { proposal: approved, outcome: "awaiting_approval", summary };
        }

        if (!gate.actionableRevision || revisionRound >= this.maxReviewRevisions) {
          const blockerSummary = gate.blockerLines.slice(0, 3).join("；") || reviewed.crossReview?.summary || "独立评审仍有未解决阻塞项";
          return parkNeedsAttention(
            "revision_cap_reached",
            "evolution_review_changes_requested",
            `独立评审阻塞项在 ${revisionRound} 轮修订后仍未收敛：${blockerSummary}`,
            `${modeLabel}达到修订上限（已保留验证分支与补丁）`,
          );
        }

        revisionRound += 1;
        // A1: Feed strictly ONLY `gate.blockerLines` (never raw `review.summary` or advisories) into revision!
        previousFindings = [...gate.blockerLines];
        const reviewDetails = previousFindings.map((f, idx) => `${idx + 1}. ${f}`).join("\n");

        const revPass = await this.runImplementAndVerifyWithRepair({
          proposal: reviewed,
          worktreePath: currentVerified.worktreePath!,
          sessionId,
          evoTraceId,
          evoRootSpanId,
          ignoreBackgroundPause,
          initialFeedback: { kind: "review_changes_requested", round: revisionRound, details: reviewDetails },
          phasePrefix: `revision_${revisionRound}_`,
          previousPatchIdentity: { headSha: currentVerified.headSha, patchSha256: currentVerified.patchSha256 },
        });
        if (!revPass.ok) {
          if (revPass.stage === "blocked_approval") {
            return parkForApproval(reviewed, "修订", revPass.pendingApprovalId, revPass.reason);
          }
          if (revPass.stage === "path_fence") {
            return rejectHard("evolution_path_fence_blocked", revPass.reason, `${modeLabel}修订触发红线围栏已驳回`, "rejected");
          }
          if (revPass.stage === "no_change") {
            return parkNeedsAttention(
              "revision_no_change",
              "evolution_revision_no_change",
              revPass.reason,
              `${modeLabel}修订无有效代码变化（已短路并保留原分支）`,
            );
          }
          return parkNeedsAttention(
            revPass.stage === "verify" ? "verify_failed" : "implement_failed",
            revPass.cancelled ? "evolution_implement_aborted" : revPass.stage === "verify" ? "evolution_verify_failed" : "evolution_implement_failed",
            revPass.reason,
            `${modeLabel}按评审修订未完成（已保留工作树与补丁）`,
            revPass.cancelled ? "aborted" : "error",
          );
        }
        currentVerified = revPass.verified;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      traceOutcome = "error";
      traceErrorCode = "evolution_exception";
      let latest = proposal;
      try {
        const current = this.selfEvolution.getProposal(proposal.id);
        if (current?.status === "awaiting_approval") {
          traceOutcome = "ok";
          traceErrorCode = null;
          return { proposal: current, outcome: "awaiting_approval", summary };
        }
        if (current?.status === "rejected" || current?.status === "applied") {
          return { proposal: current, outcome: "failed", summary: message, error: message };
        }
        const excFence = this.selfEvolution.inspectWorktreePathFence(proposal.id);
        if (!excFence.allowed) return rejectFence(excFence);
        if (excFence.hasChanges) {
          latest = this.selfEvolution.markNeedsAttention(proposal.id, { code: "implement_failed", reason: message, actor: "system" });
        } else {
          latest = this.selfEvolution.rejectProposal(proposal.id, message, { actor: "system" });
        }
      } catch (cleanupError) {
        void cleanupError;
        latest = this.selfEvolution.getProposal(proposal.id) ?? proposal;
      }
      summary = `${modeLabel}异常中止：${message}`;
      this.dreamingService.enqueueTailNotice({ id: `${noticePrefix}_error_${proposal.id}`, source: "evolution", text: summary });
      this.notifyOutcome({
        proposal: latest,
        mode,
        outcome: latest.status === "needs_attention" ? "needs_attention" : "failed",
        summary,
        detail: message,
        sessionId,
      });
      return {
        proposal: latest,
        outcome: latest.status === "needs_attention" ? "needs_attention" : "failed",
        summary,
        error: message,
      };
    } finally {
      if (this.traceStore && evoTraceId && evoRootSpanId) {
        const spanStatus: "ok" | "error" | "aborted" = traceOutcome;
        this.traceStore.finishSpan({
          spanId: evoRootSpanId,
          traceId: evoTraceId,
          status: spanStatus,
          errorCode: traceErrorCode,
          summaryPatch: { proposalId: proposal.id, summary: summary.slice(0, 240) },
        });
        this.traceStore.finishRun(evoTraceId, spanStatus);
      }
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
    const completion = this.runProposalPipeline({
      mode: "direct",
      proposal,
      sessionId,
      ignoreBackgroundPause: true,
      parentTrace: parentTrace ? { traceId: parentTrace.traceId, spanId: parentTrace.spanId, relation: "task_followup" } : undefined,
    }).then((res): DirectEvolutionPipelineResult => {
      try {
        const state = parseState(this.db.getState(AUTO_EVOLUTION_STATE_KEY), this.now());
        const next = pruneState({ ...state, lastRunAt: this.now().toISOString(), lastSummary: res.summary }, this.now());
        this.db.setState(AUTO_EVOLUTION_STATE_KEY, JSON.stringify(next));
      } catch (stateErr) {
        void stateErr;
      }
      return {
        started: true,
        proposal: res.proposal,
        message: res.summary,
        ...(res.error ? { error: res.error } : {}),
      };
    }).finally(() => {
      this.inFlight = false;
      const finishedAt = this.now().toISOString();
      try {
        this.db.appendAuditEvent({
          eventType: "evolution.direct_run_finished", actor: "system", dataClass: "public", sessionId,
          payload: { proposalId: proposal.id, startedAt, finishedAt },
        });
      } catch (auditErr) {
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
    if (source.status !== "rejected" && source.status !== "failed" && source.status !== "needs_attention") {
      return {
        started: false,
        skippedReason: "invalid_proposal_state",
        error: `Proposal '${source.id}' has status '${source.status}'; only 'rejected', 'failed', or 'needs_attention' proposals can be retried.`,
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

    try {
      const proposal = this.selfEvolution.createProposal({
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
      const res = await this.runProposalPipeline({
        mode: "auto_dream",
        proposal,
        sessionId: primarySessionId,
        ignoreBackgroundPause: false,
        parentTrace: {
          traceId: report.traceId,
          relation: "derived_from",
          metadata: { dreamRunId: report.runId },
        },
      });
      return this.finish(selected.fingerprint, proposal.id, res.summary);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const summary = `自动演进创建提案失败：${message}`;
      this.dreamingService.enqueueTailNotice({
        id: `auto_evo_error_${selected.fingerprint.slice(0, 10)}`,
        source: "evolution",
        text: summary,
      });
      return this.finish(selected.fingerprint, undefined, summary);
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
