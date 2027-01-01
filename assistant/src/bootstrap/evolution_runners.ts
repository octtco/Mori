import {
  describeWorkSessionNonCompletedReason,
  type AutoEvolutionImplementerOptions,
  type AutoEvolutionImplementerResult,
  type AutoEvolutionReviewerOptions,
  type AutoEvolutionReviewerResult,
} from "../agent/orchestration/auto_evolution_runner.ts";
import { formatStructuredReviewPromptContract } from "../agent/execution/structured_review.ts";
import type { SelfEvolutionProposal } from "../agent/orchestration/self_evolution_service.ts";
import type { WorkExecutorChoice } from "../agent/execution/work_contracts.ts";
import type { BootstrappedAssistant } from "./types.ts";

export function createEvolutionRunners({
  db, workSessions, selfEvolution,
}: Pick<BootstrappedAssistant, "db" | "workSessions" | "selfEvolution">) {
  const implementerRunner = async (proposal: SelfEvolutionProposal, worktreePath: string, runOptions?: AutoEvolutionImplementerOptions): Promise<AutoEvolutionImplementerResult> => {
    let workSessionId: string | undefined;
    try {
      const fb = runOptions?.feedback;
      const targetHint = proposal.targetFiles.length > 0
        ? `优先修改这些目标文件：${proposal.targetFiles.join(", ")}。`
        : "请在允许的后端源码与测试目录（assistant/src/agent/*、assistant/tests/*）内定位并修改。";
      const guardRules = "硬红线：禁止触碰 assistant/src/kernel/*、assistant/tests/arch_guard.test.ts、assistant/tests/support/architecture/、assistant/tests/bootstrap_order.test.ts、assistant/scripts/verify.ts、docs/doc.zip、docs/doc/*。自测请使用 `cd assistant && bun run typecheck && bun run lint && bun test <相关测试>`；完成后必须用单行 `git commit -m \"...\"` 将全部修改干净提交到当前隔离分支。";
      const goal = fb
        ? fb.kind === "verify_failed"
          ? `在现有隔离工作树 ${worktreePath} 中修复自进化提案「${proposal.title}」的验证失败（第 ${fb.round} 轮修复）。请先查看报错，精准修正代码或测试并通过 \`cd assistant && bun run verify\`，再用单行 \`git commit -m "..."\` 提交。\n${guardRules}\n验证失败输出：\n${fb.details.slice(0, 2500)}`
          : `在现有隔离工作树 ${worktreePath} 中按独立评审意见修订自进化提案「${proposal.title}」（第 ${fb.round} 轮修订）。请逐条落实合理意见、补齐回归测试并通过验证，再用单行 \`git commit -m "..."\` 提交。\n${guardRules}\n独立评审意见：\n${fb.details.slice(0, 2500)}`
        : `在隔离工作树 ${worktreePath} 中实现自进化提案「${proposal.title}」。${targetHint}${guardRules}\n提案摘要：${proposal.summary}\n依据：${proposal.rationale}`;
      const spawned = workSessions.spawnWorkSession({
        sourceKind: "evolution",
        parentSessionId: null,
        title: fb ? `修复/修订自进化提案：${proposal.title}` : `实现自进化提案：${proposal.title}`,
        goal,
        dataClass: "personal",
        profile: "coding",
        executor: proposal.implementerAgentId as WorkExecutorChoice,
        acpAgentId: proposal.implementerAgentId,
        cwd: worktreePath,
        worktreePath,
        executionModeIntent: "workspace_write",
        requireVerifiedBoundary: true,
        backgroundApprovalPolicy: "pause_and_release",
        ignoreBackgroundPause: runOptions?.ignoreBackgroundPause === true,
        nodeId: "local",
        nodePolicy: "local",
        allowRestrictedModelEgress: false,
      });
      workSessionId = spawned.workSession.id;
      await spawned.completion;
      const detail = workSessions.getWorkSessionDetail(workSessionId);
      const output = detail.spec.lastFinalMessageText
        ?? [...detail.messages].reverse().find((m) => m.role === "assistant")?.content
        ?? detail.artifacts[0]?.content
        ?? "";
      const latestAttempt = db.listWorkAttempts(workSessionId, 1)[0] ?? null;
      const lastOutcome = detail.spec.lastOutcome ?? null;
      const outcomeKind = lastOutcome?.kind;
      const blockReason = lastOutcome?.kind === "blocked" ? lastOutcome.reason : null;
      const pendingApprovalId = lastOutcome?.kind === "blocked"
        ? (lastOutcome.approvalId ?? detail.spec.pendingApprovalId ?? null)
        : (detail.spec.pendingApprovalId ?? null);
      const ok = detail.session.status === "completed"
        && (!outcomeKind || outcomeKind === "succeeded")
        && latestAttempt?.status !== "cancelled"
        && latestAttempt?.status !== "superseded"
        && latestAttempt?.status !== "failed";
      const error = ok
        ? undefined
        : describeWorkSessionNonCompletedReason({
            role: "implementer",
            status: detail.session.status,
            pauseReason: detail.spec.pauseReason,
            attemptErrorText: latestAttempt?.errorText ?? null,
            pendingClarificationQuestion: detail.spec.pendingClarification?.question ?? null,
            scopeViolationReason: detail.spec.scopeViolation?.reason ?? null,
            waitingForDeviceReason: detail.spec.waitingForDeviceReason ?? null,
          });
      return {
        ok,
        workSessionId,
        summary: output.slice(-1000),
        error,
        outcomeKind,
        blockReason,
        pendingApprovalId,
        workSessionStatus: detail.session.status,
        attemptStatus: latestAttempt?.status ?? null,
      };
    } catch (error) {
      const latestSession = workSessionId ? db.getSession(workSessionId) : null;
      const latestAttempt = workSessionId ? (db.listWorkAttempts(workSessionId, 1)[0] ?? null) : null;
      const outcomeKind = latestSession?.status === "cancelled" || latestAttempt?.status === "cancelled" || latestAttempt?.status === "superseded"
        ? "cancelled"
        : "failed";
      return {
        ok: false,
        workSessionId,
        error: error instanceof Error ? error.message : String(error),
        outcomeKind,
        workSessionStatus: latestSession?.status ?? null,
        attemptStatus: latestAttempt?.status ?? null,
      };
    }
  };
  const reviewerRunner = async (proposal: SelfEvolutionProposal, worktreePath: string, runOptions?: AutoEvolutionReviewerOptions): Promise<AutoEvolutionReviewerResult> => {
    let workSessionId: string | undefined;
    try {
      const ctx = runOptions?.reviewContext;
      const isRereview = Boolean(ctx && ctx.round > 1);
      const prevFindingsBlock = isRereview && ctx?.previousFindings?.length
        ? `\n上一轮待修订阻塞项：\n${ctx.previousFindings.map((f, i) => `${i + 1}. ${f}`).join("\n")}`
        : "";
      const protocolRetryNote = ctx?.protocolRetry
        ? `\n【协议格式重试提醒】上一次评审回复未满足严格 JSON 契约（${ctx.protocolErrorDetail ?? "format_error"}）。本次请只输出单个原始 JSON 对象，不要包含任何前后说明文字、不要使用 Markdown 代码块、不要包含 verdict 字段。`
        : "";
      const reviewDiscipline = isRereview
        ? `当前为第 ${ctx!.round} 轮复审（最多 ${ctx!.maxRevisions} 轮修订）。请严格聚焦核验：1）上一轮提出的 blocker 是否已完整修复且补齐测试；2）本次修订是否引入新的阻塞性 bug、回归或红线违规。非阻塞风格或简化建议请标为 advisory（不会打回）。${prevFindingsBlock}`
        : "当前为首轮独立评审。请一次性全面列齐所有真正的阻塞性 bug、安全/红线风险或缺失的关键回归测试（标为 blocker）；非阻塞风格或简化建议请标为 advisory。";
      const contractPrompt = formatStructuredReviewPromptContract({ requireFile: true });
      const expectedHeadSha = proposal.headSha?.trim() || "";
      const expectedPatchSha256 = proposal.patchSha256?.trim() || "";
      if (!expectedHeadSha || !expectedPatchSha256) {
        return {
          ok: false,
          verdict: "changes_requested",
          summary: "提案缺少已验证补丁身份（headSha / patchSha256），拒绝启动独立评审。",
          findings: ["patch_provenance_mismatch"],
          outcomeKind: "failed",
        };
      }
      selfEvolution.assertVerifiedPatchCurrent(proposal);
      const spawned = workSessions.spawnWorkSession({
        sourceKind: "evolution_review",
        parentSessionId: null,
        title: ctx?.protocolRetry
          ? `独立评审协议重提（第 ${ctx.round} 轮）：${proposal.title}`
          : isRereview
            ? `独立复审（第 ${ctx!.round} 轮）：${proposal.title}`
            : `独立评审自进化提案：${proposal.title}`,
        goal: `只读评审 ${worktreePath}。检查 git diff ${proposal.baseCommitSha}..HEAD 是否符合提案「${proposal.title}」、红线路径与测试质量要求。禁止修改文件、禁止提交。\n${reviewDiscipline}${protocolRetryNote}\n${contractPrompt}`,
        dataClass: "personal",
        profile: "coding",
        executor: proposal.reviewerAgentId as WorkExecutorChoice,
        acpAgentId: proposal.reviewerAgentId,
        cwd: worktreePath,
        worktreePath,
        executionModeIntent: "readonly",
        requireVerifiedBoundary: true,
        backgroundApprovalPolicy: "pause_and_release",
        ignoreBackgroundPause: runOptions?.ignoreBackgroundPause === true,
        nodeId: "local",
        nodePolicy: "local",
        allowRestrictedModelEgress: false,
        reviewBinding: {
          proposalId: proposal.id,
          headSha: expectedHeadSha,
          patchSha256: expectedPatchSha256,
        },
      });
      workSessionId = spawned.workSession.id;
      await spawned.completion;
      const detail = workSessions.getWorkSessionDetail(workSessionId);
      const latestAttempt = db.listWorkAttempts(workSessionId, 1)[0] ?? null;
      const lastOutcome = detail.spec.lastOutcome ?? null;
      const outcomeKind = lastOutcome?.kind;
      const blockReason = lastOutcome?.kind === "blocked" ? lastOutcome.reason : null;
      const pendingApprovalId = lastOutcome?.kind === "blocked"
        ? (lastOutcome.approvalId ?? detail.spec.pendingApprovalId ?? null)
        : (detail.spec.pendingApprovalId ?? null);
      const attemptMatchesOutcome = Boolean(
        latestAttempt
        && latestAttempt.status === "completed"
        && lastOutcome?.attemptId === latestAttempt.id,
      );
      const sessionCompleted = detail.session.status === "completed"
        && outcomeKind === "succeeded"
        && attemptMatchesOutcome;
      const readonlyBoundaryVerified = detail.spec.lastExecutionBoundary?.environment === "readonly"
        && detail.spec.lastExecutionBoundary?.verified === true;
      if (!sessionCompleted) {
        const summary = describeWorkSessionNonCompletedReason({
          role: "reviewer",
          status: detail.session.status,
          pauseReason: detail.spec.pauseReason,
          attemptErrorText: latestAttempt?.errorText ?? null,
          pendingClarificationQuestion: detail.spec.pendingClarification?.question ?? null,
          scopeViolationReason: detail.spec.scopeViolation?.reason ?? null,
          waitingForDeviceReason: detail.spec.waitingForDeviceReason ?? null,
        });
        return {
          ok: false,
          verdict: "changes_requested",
          summary,
          findings: ["review_session_not_completed"],
          workSessionId,
          reviewAttemptId: latestAttempt?.id ?? null,
          readonlyBoundaryVerified,
          outcomeKind: outcomeKind ?? "failed",
          blockReason,
          pendingApprovalId,
          workSessionStatus: detail.session.status,
          attemptStatus: latestAttempt?.status ?? null,
        };
      }
      selfEvolution.assertVerifiedPatchCurrent(proposal);
      const { evaluated, boundHeadSha, boundPatchSha256 } = selfEvolution.readReviewSession(
        proposal.id, workSessionId, proposal.reviewerAgentId!,
      );
      return {
        ok: evaluated.ok,
        verdict: evaluated.verdict,
        summary: evaluated.summary,
        findings: evaluated.findingSummaries,
        structuredFindings: evaluated.ok ? evaluated.findings : undefined,
        protocolError: evaluated.protocolError,
        protocolErrorCode: evaluated.errorCode,
        headSha: boundHeadSha,
        patchSha256: boundPatchSha256,
        readonlyBoundaryVerified,
        reviewAttemptId: latestAttempt!.id,
        workSessionId,
        outcomeKind: "succeeded",
        workSessionStatus: detail.session.status,
        attemptStatus: latestAttempt!.status,
      };
    } catch (error) {
      const latestSession = workSessionId ? db.getSession(workSessionId) : null;
      const latestAttempt = workSessionId ? (db.listWorkAttempts(workSessionId, 1)[0] ?? null) : null;
      const outcomeKind = latestSession?.status === "cancelled" || latestAttempt?.status === "cancelled" || latestAttempt?.status === "superseded"
        ? "cancelled"
        : "failed";
      return {
        ok: false,
        verdict: "changes_requested",
        summary: "独立评审运行失败。",
        findings: [error instanceof Error ? error.message : String(error)],
        workSessionId,
        reviewAttemptId: latestAttempt?.id ?? null,
        outcomeKind,
        workSessionStatus: latestSession?.status ?? null,
        attemptStatus: latestAttempt?.status ?? null,
      };
    }
  };

  return { implementerRunner, reviewerRunner };
}
