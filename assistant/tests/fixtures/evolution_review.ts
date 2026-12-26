import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../src/kernel/db.ts";
import type { SelfEvolutionProposal } from "../../src/agent/orchestration/self_evolution_service.ts";
import type { StructuredReviewFinding } from "../../src/agent/orchestration/evolution_review.ts";

/** Exercise the production provenance checks against actual session and attempt rows. */
export function completedReview(
  db: KernelDatabase,
  proposal: SelfEvolutionProposal,
  summary: string,
  structuredFindings: StructuredReviewFinding[] = [],
  reviewerAgentId = proposal.reviewerAgentId ?? "codex",
) {
  const { id: proposalId, headSha, patchSha256, worktreePath } = proposal;
  const reviewBinding = { proposalId, headSha, patchSha256 };
  const ws = db.createSession({ kind: "work", channel: "work", title: "Readonly review", dataClass: "personal" });
  const attempt = db.createWorkAttempt({
    taskId: ws.id, taskRevision: 1, ownerGeneration: 1, executorName: "acp_orchestrator",
    briefJson: JSON.stringify({ agentId: reviewerAgentId, worktreePath, reviewBinding }),
  });
  db.updateWorkAttempt(attempt.id, { status: "completed", finishedAt: new Date().toISOString() });
  db.updateSessionTaskSpec(ws.id, JSON.stringify({
    goal: "readonly review", profile: "coding", executor: reviewerAgentId, acpAgentId: reviewerAgentId,
    cwd: worktreePath, worktreePath, executionModeIntent: "readonly", requireVerifiedBoundary: true, reviewBinding,
    lastOutcome: { kind: "succeeded", taskId: ws.id, attemptId: attempt.id, taskRevision: 1 },
    lastExecutionBoundary: { environment: "readonly", verified: true, negotiatedMode: "read-only", agentId: reviewerAgentId },
    lastFinalMessageText: JSON.stringify({ version: 1, summary, findings: structuredFindings }),
  }));
  db.updateSessionStatus(ws.id, "completed");
  return {
    ok: true,
    reviewerAgentId,
    verdict: structuredFindings.some((f) => f.severity === "blocker") ? "changes_requested" as const : "approved" as const,
    summary, structuredFindings, readonlyBoundaryVerified: true,
    workSessionId: ws.id, reviewAttemptId: attempt.id, headSha, patchSha256,
  };
}

export function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Alcor Test",
      GIT_AUTHOR_EMAIL: "alcor@test.local",
      GIT_COMMITTER_NAME: "Alcor Test",
      GIT_COMMITTER_EMAIL: "alcor@test.local",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout ?? "").trim();
}

export function initReviewRepo(repo: string): string {
  fs.mkdirSync(path.join(repo, "assistant/src/agent/core"), { recursive: true });
  fs.mkdirSync(path.join(repo, "assistant/src/kernel"), { recursive: true });
  fs.writeFileSync(path.join(repo, "assistant/src/agent/core/sample.ts"), "export const sample = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "assistant/src/kernel/db.ts"), "export const kernelImmutable = true;\n", "utf8");
  runGit(repo, ["init", "-b", "main"]);
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-m", "init"]);
  return repo;
}
