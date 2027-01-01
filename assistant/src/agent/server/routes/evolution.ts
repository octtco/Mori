import { causeMetadata } from "../../orchestration/evolution_candidates.ts";
import { isSelfEvolutionCategory, isSelfEvolutionStatus, type SelfEvolutionService } from "../../orchestration/self_evolution_service.ts";
import { redactSecretString } from "../../observability/redaction.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { readJsonObject, readOptionalJsonObject } from "../http/body.ts";
import { json, err, rejectIfSecretText } from "../http/response.ts";

const keys = ["autoEvolutionRunner", "dreamingService", "selfEvolution"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

export function evolutionApplyPath(proposalId: string): string {
  return `/api/evolution/proposals/${encodeURIComponent(proposalId)}/apply`;
}

type Proposal = NonNullable<ReturnType<SelfEvolutionService["getProposal"]>>;

export function evolutionApplyBlockFields(proposalId: string, proposal: ReturnType<SelfEvolutionService["getProposal"]>): {
  proposal?: Proposal;
  applyBlock?: NonNullable<Proposal["applyBlock"]>;
  retryable?: boolean;
  applyPath?: string;
} {
  const applyBlock = proposal?.applyBlock ?? null;
  const retryable = proposal?.status === "apply_blocked" && applyBlock?.retryable === true;
  return {
    ...(proposal ? { proposal } : {}),
    ...(applyBlock ? { applyBlock, retryable } : proposal?.status === "apply_blocked" ? { retryable: false } : {}),
    ...(retryable ? { applyPath: evolutionApplyPath(proposalId) } : {}),
  };
}

export const evolutionRoutes = [
  route("GET", "/api/evolution/settings", (_ctx, deps) => {
    if (!deps.autoEvolutionRunner) return err("Auto-evolution runner unavailable.", 503);
    return json(deps.autoEvolutionRunner.getSettingsSnapshot());
  }),

  route("PUT", "/api/evolution/settings", async ({ req }, deps) => {
    if (!deps.autoEvolutionRunner) return err("Auto-evolution runner unavailable.", 503);
    const b = await readOptionalJsonObject(req);
    if (b.enabled === undefined && b.maxProposalsPerDay === undefined) return err("At least one setting field is required.", 400);
    if (b.enabled !== undefined && typeof b.enabled !== "boolean") return err("`enabled` must be a boolean.", 400);
    const maxProposalsPerDay = typeof b.maxProposalsPerDay === "number" ? b.maxProposalsPerDay : undefined;
    if (b.maxProposalsPerDay !== undefined && (maxProposalsPerDay === undefined || !Number.isInteger(maxProposalsPerDay) || maxProposalsPerDay < 1 || maxProposalsPerDay > 3)) {
      return err("`maxProposalsPerDay` must be an integer between 1 and 3.", 400);
    }
    return json(deps.autoEvolutionRunner.updateSettings({
      enabled: b.enabled as boolean | undefined,
      maxProposalsPerDay,
    }));
  }),

  route("POST", "/api/evolution/auto-run", async ({ req }, deps) => {
    if (!deps.autoEvolutionRunner || !deps.dreamingService) return err("Auto-evolution runner unavailable.", 503);
    const b = await readOptionalJsonObject(req);
    if (b.reportId !== undefined && (typeof b.reportId !== "string" || !b.reportId.trim())) return err("`reportId` must be a non-empty string.", 400);
    const reportId = typeof b.reportId === "string" ? b.reportId.trim() : deps.dreamingService.listReports(1)[0]?.runId;
    if (!reportId) return err("No Dreaming report is available.", 404);
    const report = deps.dreamingService.getReport(reportId);
    if (!report) return err("Dreaming report not found.", 404);
    return json(await deps.autoEvolutionRunner.processDreamReport(report, { budgetExempt: b.budgetExempt === true }));
  }),

  route("GET", "/api/evolution/proposals", ({ url }, deps) => {
    if (!deps.selfEvolution) return err("Self-evolution service unavailable.", 503);
    const rawStatus = url.searchParams.get("status")?.trim();
    if (rawStatus !== undefined && rawStatus !== "" && !isSelfEvolutionStatus(rawStatus)) {
      return err(`Invalid evolution proposal status filter: '${rawStatus}'.`, 400);
    }
    return json({
      proposals: deps.selfEvolution.listProposals(rawStatus ? { status: rawStatus } : undefined),
    });
  }),

  route("POST", "/api/evolution/proposals", async ({ req }, deps) => {
    if (!deps.selfEvolution) return err("Self-evolution service unavailable.", 503);
    const b = await readJsonObject(req);
    if (typeof b.title !== "string" || !b.title.trim()) return err("`title` must be a non-empty string.", 400);
    if (typeof b.summary !== "string" || !b.summary.trim()) return err("`summary` must be a non-empty string.", 400);
    if (typeof b.rationale !== "string" || !b.rationale.trim()) return err("`rationale` must be a non-empty string.", 400);
    if (b.category !== undefined && !isSelfEvolutionCategory(b.category)) {
      return err("`category` must be one of 'agent_code_fix' | 'acp_routing' | 'memory_or_prompt'.", 400);
    }
    if (
      !Array.isArray(b.evidenceRefs)
      || b.evidenceRefs.length === 0
      || b.evidenceRefs.some((item) => typeof item !== "string" || !item.trim())
    ) {
      return err("`evidenceRefs` must be a non-empty array of non-empty strings.", 400);
    }
    if (b.implementerAgentId !== undefined && typeof b.implementerAgentId !== "string") {
      return err("`implementerAgentId` must be a string.", 400);
    }
    if (b.reviewerAgentId !== undefined && typeof b.reviewerAgentId !== "string") {
      return err("`reviewerAgentId` must be a string.", 400);
    }
    if (b.targetFiles !== undefined && (!Array.isArray(b.targetFiles) || b.targetFiles.some((f) => typeof f !== "string"))) {
      return err("`targetFiles` must be an array of strings.", 400);
    }
    if (b.sessionId !== undefined && (typeof b.sessionId !== "string" || !b.sessionId.trim())) {
      return err("`sessionId` must be a non-empty string.", 400);
    }
    const secretBlock = rejectIfSecretText(
      [b.title, b.summary, b.rationale, ...(b.evidenceRefs as string[])],
      "Evolution proposal payload",
    );
    if (secretBlock) return secretBlock;
    const proposal = deps.selfEvolution.createProposal({
      ...causeMetadata(b),
      title: b.title,
      summary: b.summary,
      rationale: b.rationale,
      category: b.category as Parameters<SelfEvolutionService["createProposal"]>[0]["category"],
      evidenceRefs: b.evidenceRefs as string[],
      implementerAgentId: b.implementerAgentId,
      reviewerAgentId: b.reviewerAgentId,
      targetFiles: b.targetFiles as string[] | undefined,
      sessionId: typeof b.sessionId === "string" ? b.sessionId.trim() : undefined,
    });
    return json({ proposal }, 201);
  }),

  route("POST", "/api/evolution/proposals/:id/auto-run", async ({ req }, deps, params) => {
    if (!deps.autoEvolutionRunner || !deps.selfEvolution) return err("Auto-evolution runner unavailable.", 503);
    const id = decodeURIComponent(params.id);
    if (!deps.selfEvolution.getProposal(id)) return err("Self-evolution proposal not found.", 404);
    const body = await readOptionalJsonObject(req);
    if (body.awaitCompletion !== undefined && typeof body.awaitCompletion !== "boolean") {
      return err("`awaitCompletion` must be a boolean.", 400);
    }
    const result = deps.autoEvolutionRunner.startDirectProposal({ proposalId: id, budgetExempt: body.budgetExempt === true });
    if (!result.started) {
      return json({ started: false, skippedReason: result.skippedReason, error: result.error }, result.skippedReason === "in_flight" ? 409 : 400);
    }
    result.completion?.catch(() => undefined);
    if (body.awaitCompletion === true && result.completion) {
      const completed = await result.completion;
      return json({ started: true, proposal: completed.proposal ?? result.proposal, result: completed });
    }
    return json({ started: true, proposal: result.proposal }, 202);
  }),

  route("POST", "/api/evolution/proposals/:id/retry", async ({ req }, deps, params) => {
    if (!deps.autoEvolutionRunner || !deps.selfEvolution) return err("Auto-evolution runner unavailable.", 503);
    const id = decodeURIComponent(params.id);
    const existingProposal = deps.selfEvolution.getProposal(id);
    if (!existingProposal) return err("Self-evolution proposal not found.", 404);
    if (existingProposal.status === "apply_blocked") {
      const blockFields = evolutionApplyBlockFields(id, existingProposal);
      const retryable = blockFields.retryable === true;
      const error = retryable
        ? `Proposal '${id}' is already approved and blocked during apply; retry via '${evolutionApplyPath(id)}' instead of re-dispatching implementation.`
        : `Proposal '${id}' is already approved but blocked during apply with a non-retryable failure (${existingProposal.applyBlock?.code ?? "unknown"}); manual intervention is required (inspect and reject or recreate the proposal instead of retrying via /apply).`;
      return json({ started: false, skippedReason: "invalid_proposal_state", error, retryable, ...blockFields }, 400);
    }
    const body = await readOptionalJsonObject(req);
    if (body.implementerAgentId !== undefined && (typeof body.implementerAgentId !== "string" || !body.implementerAgentId.trim())) {
      return err("`implementerAgentId` must be a non-empty string.", 400);
    }
    if (body.reviewerAgentId !== undefined && (typeof body.reviewerAgentId !== "string" || !body.reviewerAgentId.trim())) {
      return err("`reviewerAgentId` must be a non-empty string.", 400);
    }
    if (body.sessionId !== undefined && (typeof body.sessionId !== "string" || !body.sessionId.trim())) {
      return err("`sessionId` must be a non-empty string.", 400);
    }
    if (body.awaitCompletion !== undefined && typeof body.awaitCompletion !== "boolean") {
      return err("`awaitCompletion` must be a boolean.", 400);
    }
    const result = deps.autoEvolutionRunner.retryProposal(id, {
      implementerAgentId: typeof body.implementerAgentId === "string" ? body.implementerAgentId.trim() : undefined,
      reviewerAgentId: typeof body.reviewerAgentId === "string" ? body.reviewerAgentId.trim() : undefined,
      sessionId: typeof body.sessionId === "string" ? body.sessionId.trim() : undefined,
    });
    if (!result.started) {
      return json(
        { started: false, skippedReason: result.skippedReason, error: result.error },
        result.skippedReason === "in_flight" ? 409 : 400,
      );
    }
    result.completion?.catch(() => undefined);
    if (body.awaitCompletion === true && result.completion) {
      const completed = await result.completion;
      return json({
        started: true,
        proposal: completed.proposal ?? result.proposal,
        message: completed.message ?? result.message,
        result: completed,
      });
    }
    return json({ started: true, proposal: result.proposal, message: result.message }, 202);
  }),

  route("POST", "/api/evolution/proposals/:id/:action(prepare-worktree|verify|review|request-approval|apply|reject)", async ({ req }, deps, params) => {
    if (!deps.selfEvolution) return err("Self-evolution service unavailable.", 503);
    const id = decodeURIComponent(params.id);
    const action = params.action;
    if (!deps.selfEvolution.getProposal(id)) return err("Self-evolution proposal not found.", 404);
    if (action === "prepare-worktree") {
      return json({ proposal: deps.selfEvolution.prepareWorktree(id) });
    }
    if (action === "verify") {
      return json({ proposal: await deps.selfEvolution.verifyWorktree(id) });
    }
    if (action === "review") {
      const b = await readJsonObject(req);
      if (typeof b.reviewerAgentId !== "string" || !b.reviewerAgentId.trim()) {
        return err("`reviewerAgentId` must be a non-empty string.", 400);
      }
      if (b.verdict !== "approved" && b.verdict !== "changes_requested") {
        return err("`verdict` must be 'approved' or 'changes_requested'.", 400);
      }
      if (typeof b.summary !== "string" || !b.summary.trim()) {
        return err("`summary` must be a non-empty string.", 400);
      }
      if (b.findings !== undefined && (!Array.isArray(b.findings) || b.findings.some((f) => typeof f !== "string"))) {
        return err("`findings` must be an array of strings.", 400);
      }
      if (b.allowSameAgentFallback !== undefined) {
        return err("`allowSameAgentFallback` is not permitted on the REST review endpoint; an independent reviewerAgentId is required.", 400);
      }
      if (typeof b.workSessionId !== "string" || !b.workSessionId.trim()) {
        return err("`workSessionId` of a completed readonly review work session is required on the REST review endpoint.", 400);
      }
      const secretBlock = rejectIfSecretText(
        [b.summary, ...(Array.isArray(b.findings) ? (b.findings as string[]) : [])],
        "Review payload",
      );
      if (secretBlock) return secretBlock;
      const proposal = deps.selfEvolution.recordCrossReview(id, {
        reviewerAgentId: b.reviewerAgentId,
        verdict: b.verdict,
        summary: b.summary,
        findings: b.findings as string[] | undefined,
        workSessionId: b.workSessionId.trim(),
      });
      return json({ proposal });
    }
    if (action === "request-approval") {
      const b = await readOptionalJsonObject(req);
      if (b.sessionId !== undefined && (typeof b.sessionId !== "string" || !b.sessionId.trim())) {
        return err("`sessionId` must be a non-empty string.", 400);
      }
      const res = deps.selfEvolution.requestMergeApproval(
        id,
        typeof b.sessionId === "string" ? b.sessionId.trim() : undefined,
      );
      return json(res, 201);
    }
    if (action === "apply") {
      const b = await readOptionalJsonObject(req);
      if (b.approvalId !== undefined && (typeof b.approvalId !== "string" || !b.approvalId.trim())) {
        return err("`approvalId` must be a non-empty string.", 400);
      }
      try {
        const proposal = await deps.selfEvolution.applyApprovedProposal(
          id,
          typeof b.approvalId === "string" ? b.approvalId.trim() : undefined,
        );
        return json({ proposal });
      } catch (applyErr) {
        const safeMsg = redactSecretString(applyErr instanceof Error ? applyErr.message : String(applyErr)).value;
        const latestProposal = deps.selfEvolution.getProposal(id);
        const blockFields = evolutionApplyBlockFields(id, latestProposal);
        return json({ error: safeMsg, applied: false, ...(latestProposal?.status === "apply_blocked" ? { retryable: blockFields.retryable === true } : {}), ...blockFields }, 400);
      }
    }
    const b = await readOptionalJsonObject(req);
    if (b.reason !== undefined && typeof b.reason !== "string") {
      return err("`reason` must be a string.", 400);
    }
    const secretBlock = rejectIfSecretText([b.reason as string | undefined], "Rejection reason");
    if (secretBlock) return secretBlock;
    return json({ proposal: deps.selfEvolution.rejectProposal(id, typeof b.reason === "string" ? b.reason : undefined) });
  }),

  route("GET", "/api/evolution/proposals/:id/diff", (_ctx, deps, params) => {
    if (!deps.selfEvolution) return err("Self-evolution service unavailable.", 503);
    const diff = deps.selfEvolution.getProposalDiff(decodeURIComponent(params.id));
    if (!diff) return err("Self-evolution proposal not found.", 404);
    return json({ diff }, 200, { "Cache-Control": "private, no-store", Vary: "Authorization" });
  }),

  route("GET", "/api/evolution/proposals/:id", (_ctx, deps, params) => {
    if (!deps.selfEvolution) return err("Self-evolution service unavailable.", 503);
    const id = decodeURIComponent(params.id);
    const proposal = deps.selfEvolution.getProposal(id);
    return proposal ? json({ proposal }) : err("Self-evolution proposal not found.", 404);
  }),
];
