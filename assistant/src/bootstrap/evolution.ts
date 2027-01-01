import fs from "node:fs";
import path from "node:path";
import { DecisionPointRunner } from "../agent/eval/decision_point_runner.ts";
import { DecisionPointStore } from "../agent/eval/decision_point_store.ts";
import { COMPANION_GROUNDING_PROTOCOL } from "../agent/identity/kernel_prompt.ts";
import { createAcpAgentManageTool } from "../agent/orchestration/acp_capability_store.ts";
import { DreamingAuditAgent } from "../agent/orchestration/dreaming_auditor.ts";
import { DreamingService } from "../agent/orchestration/dreaming_service.ts";
import { AutoEvolutionRunner, type AutoEvolutionOutcomeEvent } from "../agent/orchestration/auto_evolution_runner.ts";
import { createDefaultPostMergeHealthCheck, createSafeDaemonReloader } from "../agent/orchestration/evolution_reload.ts";
import {
  createSelfEvolutionTool,
  SelfEvolutionService,
  type SelfEvolutionProposal,
} from "../agent/orchestration/self_evolution_service.ts";
import { createWorkDistillationTool, WorkDistillationService } from "../agent/orchestration/work_distillation.ts";
import { toolAllowedInSession } from "../agent/core/context_builder.ts";
import { redactSecretString } from "../agent/observability/redaction.ts";
import type { SideEffectLedger } from "../kernel/tool_gateway.ts";
import type { BootstrappedAssistant, BootstrapOverrides } from "./types.ts";
import { createEvolutionRunners } from "./evolution_runners.ts";

type EvolutionInputs = Pick<BootstrappedAssistant,
  "config" | "db" | "gateway" | "traceQueries" | "traceStore" | "cognitiveIndex" | "feedbackLedger" | "acpCapabilityStore"
  | "deviceNodeHub" | "runtime" | "workSessions" | "identity" | "toolGateway" | "executorRouter"
> & {
  overrides: Pick<BootstrapOverrides,
    "disableAgenticDreamingAudit" | "dreamingGitDiffRunner" | "disableBackgroundTimers" | "selfEvolutionVerifyRunner"
    | "selfEvolutionPostMergeHealthCheck" | "autoEvolutionSelectAgentPair" | "autoEvolutionImplementerRunner"
    | "autoEvolutionReviewerRunner" | "onEvolutionOutcome"
  >;
  env: Record<string, string | undefined>;
  repoRoot: string;
  getDynamicSecrets: () => string[];
  signal: AbortSignal;
  sideEffectLedger: SideEffectLedger;
  bindDreamingService: (service: DreamingService) => void;
};

export function createEvolution({
  config, overrides, env, db, gateway, traceQueries, traceStore, repoRoot, getDynamicSecrets, cognitiveIndex,
  feedbackLedger, acpCapabilityStore, deviceNodeHub, runtime, workSessions, signal, sideEffectLedger,
  identity, toolGateway, executorRouter, bindDreamingService,
}: EvolutionInputs) {
  const decisionPointStore = new DecisionPointStore(config.dataDir, db);
  const dreamingAuditor = new DreamingAuditAgent({
    dataDir: config.dataDir,
    db,
    gateway,
    traceQueries,
    traceStore,
    repoRoot,
    getDynamicSecrets,
    includeNonRestrictedSideChats: true,
    maxOutputTokens: config.maxOutputTokens,
  });
  const dreamingService = new DreamingService({
    dataDir: config.dataDir,
    db,
    cognitiveIndex,
    feedbackLedger,
    acpCapabilityStore,
    traceQueries,
    traceStore,
    gateway,
    decisionPointStore,
    agenticAuditor: overrides.disableAgenticDreamingAudit ? undefined : dreamingAuditor,
    repoRoot,
    gitDiffRunner: overrides.dreamingGitDiffRunner,
  });
  bindDreamingService(dreamingService);
  const unsubscribeDeviceNodes = deviceNodeHub.subscribe({
    onNodeOnline: (node) => {
      if (signal.aborted) return;
      acpCapabilityStore.syncRemoteNodeCapabilities(node);
      runtime.emit({
        type: "device.updated",
        nodeId: node.nodeId,
        online: true,
        label: node.label,
        platform: node.platform,
      });
      const resumedIds = workSessions.drainWaitingForDevice(node.nodeId);
      if (resumedIds.length > 0) {
        db.appendAuditEvent({
          eventType: "node.auto_drained",
          actor: "system",
          dataClass: "public",
          payload: { nodeId: node.nodeId, resumedWorkSessionIds: resumedIds },
        });
        dreamingService.enqueueTailNotice({
          id: `node_drain_${node.nodeId}_${Date.now()}`,
          source: "dreaming",
          text: `设备节点「${node.label}」(${node.nodeId}) 已重新上线，自动恢复了 ${resumedIds.length} 项排队中的后台事务。`,
        });
      }
    },
    onNodeUpdated: (node) => {
      if (signal.aborted) return;
      acpCapabilityStore.syncRemoteNodeCapabilities(node);
      runtime.emit({
        type: "device.updated",
        nodeId: node.nodeId,
        online: node.online,
        label: node.label,
        platform: node.platform,
      });
    },
    onNodeOffline: (nodeId, reason) => {
      if (signal.aborted) return;
      acpCapabilityStore.markRemoteNodeOffline(nodeId);
      runtime.emit({
        type: "device.updated",
        nodeId,
        online: false,
        reason,
      });
    },
  });
  const workDistillation = new WorkDistillationService({
    db,
    workSessions,
    traceQueries,
    gateway,
  });
  const daemonReloader = createSafeDaemonReloader({
    db,
    env,
    disableBackgroundTimers: overrides.disableBackgroundTimers,
  });
  const selfEvolution = new SelfEvolutionService({
    dataDir: config.dataDir,
    repoRoot,
    db,
    ledger: sideEffectLedger,
    onInboxUpdated: (approvalId) => runtime.emit({ type: "inbox.updated", approvalId }),
    onProposalApplied: (proposal) => {
      const shaTag = proposal.mergedCommitSha ? ` (${proposal.mergedCommitSha.slice(0, 7)})` : "";
      const fileCount = proposal.changedFiles.length;
      dreamingService.enqueueTailNotice({
        id: `evo_applied_${proposal.id}`,
        source: "evolution",
        text: `Self-evolution applied ${proposal.id}${shaTag}: ${proposal.title} (${fileCount} file${fileCount === 1 ? "" : "s"}).`,
        createdAt: proposal.updatedAt,
      });
      daemonReloader.scheduleReload(proposal);
    },
    onWorktreeCleanedUp: (worktreePath, proposal) => {
      workSessions.cancelWorkSessionsForWorktree(
        worktreePath,
        `自进化提案 ${proposal.id} 已结束并清理隔离工作树，关联旧任务已自动关闭；如需重跑请在自主进化记录中点击「重试」。`,
      );
    },
    verifyCommandRunner: overrides.selfEvolutionVerifyRunner,
    postMergeHealthCheck: overrides.selfEvolutionPostMergeHealthCheck ?? createDefaultPostMergeHealthCheck({ repoRoot, env }),
    getDynamicSecrets,
  });
  workSessions.setEvolutionWorktreeResolver((proposalId) => selfEvolution.resolveActiveWorktreePath(proposalId));
  const { implementerRunner, reviewerRunner } = createEvolutionRunners({ db, workSessions, selfEvolution });
  const formatEvolutionOutcomeMessage = (event: AutoEvolutionOutcomeEvent): string => {
    const { proposal, mode, outcome } = event;
    const modeLabel = mode === "auto_dream" ? "自动演进" : "自进化任务";
    const agentRoute = `${proposal.implementerAgentId ?? "未指定"} → ${proposal.reviewerAgentId ?? "未指定"}`;
    const cleanDetail = redactSecretString(
      (event.detail ?? proposal.rejectionReason ?? proposal.failureReason ?? event.summary ?? "").trim(),
      getDynamicSecrets(),
    ).value.slice(0, 360);
    if (outcome === "awaiting_approval") {
      return [
        `🧬 ${modeLabel}已通过独立评审，等待人工审批`,
        `- 提案：${proposal.title}（\`${proposal.id}\`）`,
        `- 协作链路：${agentRoute}`,
        `- 状态：等待人工审批（已推入 Inbox）`,
        ...(cleanDetail ? [`- 评审摘要：${cleanDetail}`] : []),
        `- 下一步：请在「收件箱 / 设置 → 自主进化记录」查看改动并决定是否合入。`,
      ].join("\n");
    }
    if (outcome === "needs_attention") {
      return [
        `🧭 ${modeLabel}需要人工关注（已保留隔离分支与补丁）`,
        `- 提案：${proposal.title}（\`${proposal.id}\`）`,
        `- 协作链路：${agentRoute}`,
        `- 状态：待人工介入（${proposal.attentionCode ?? "needs_attention"}，保留 7 天）`,
        ...(proposal.branchName ? [`- 分支：\`${proposal.branchName}\``] : []),
        ...(proposal.recoveryPatchPath ? [`- 补丁：\`${proposal.recoveryPatchPath}\``] : []),
        `- 原因：${cleanDetail || "未在自动轮次内收敛"}`,
        `- 下一步：可检查已保留分支/补丁后决定重试或丢弃。`,
      ].join("\n");
    }
    const statusLabel = outcome === "rejected" ? "已驳回并清理工作树" : "执行失败（已中止并清理工作树）";
    return [
      `⚠️ ${modeLabel}${outcome === "rejected" ? "被评审驳回" : "执行失败"}`,
      `- 提案：${proposal.title}（\`${proposal.id}\`）`,
      `- 协作链路：${agentRoute}`,
      `- 状态：${statusLabel}`,
      `- 原因：${cleanDetail || "未知原因"}`,
      `- 下一步：可在设置 → 自主进化记录中一键重试，或直接回复让我换代理重跑 / 诊断原因。`,
    ].join("\n");
  };
  const defaultDecisionPointEvalHook = async (
    proposal: SelfEvolutionProposal,
    worktreePath: string,
  ) => {
    const slot = gateway.getSlotInfo("companion");
    if (slot.isMock || slot.channelDataScope === "public_only") return null;
    const cases = decisionPointStore.list({ status: "active", limit: 10 });
    if (cases.length === 0) return null;
    const wtKernelPath = path.join(worktreePath, "assistant", "src", "agent", "identity", "kernel_prompt.ts");
    if (!fs.existsSync(wtKernelPath)) return null;
    const mod = await import(`${wtKernelPath}?t=${Date.now()}`);
    if (typeof mod.COMPANION_GROUNDING_PROTOCOL !== "string") return null;
    const baseInstructions = identity.compileSystemInstructions(COMPANION_GROUNDING_PROTOCOL, "bot");
    const headInstructions = identity.compileSystemInstructions(mod.COMPANION_GROUNDING_PROTOCOL, "bot");
    if (baseInstructions === headInstructions) return null;
    const companionTools = toolGateway.listDescriptors().filter((t) => toolAllowedInSession(t.name, "bot"));
    const runner = new DecisionPointRunner({ dataDir: config.dataDir, db, gateway });
    const cmp = await runner.compareVariants(
      cases,
      { label: "base", instructions: baseInstructions, tools: companionTools },
      { label: `proposal:${proposal.id}`, instructions: headInstructions, tools: companionTools },
      { concurrency: 2, persist: true },
    );
    return {
      summary: `${cmp.totalCases} 题通过率 ${(cmp.basePassRate * 100).toFixed(0)}% -> ${(cmp.headPassRate * 100).toFixed(0)}%（修好 ${cmp.fixedCount}，退化 ${cmp.regressedCount}）`,
      totalCases: cmp.totalCases,
      basePassRate: cmp.basePassRate,
      headPassRate: cmp.headPassRate,
      fixedCount: cmp.fixedCount,
      regressedCount: cmp.regressedCount,
    };
  };
  const autoEvolutionRunner = new AutoEvolutionRunner({
    db,
    selfEvolution,
    dreamingService,
    acpCapabilityStore,
    traceStore,
    selectAgentPair: overrides.autoEvolutionSelectAgentPair,
    implementerRunner: overrides.autoEvolutionImplementerRunner ?? implementerRunner,
    reviewerRunner: overrides.autoEvolutionReviewerRunner ?? reviewerRunner,
    decisionPointEvalHook: defaultDecisionPointEvalHook,
    onEvolutionOutcome: (event) => {
      if (signal.aborted) return;
      try {
        const primarySession = db.getOrCreatePrimaryBotSession();
        const maybeSession = event.sessionId ? db.getSession(event.sessionId) : null;
        const chatSession = maybeSession && maybeSession.kind === "bot" && maybeSession.channel !== "web_sidechat"
          ? maybeSession
          : primarySession;
        const msg = db.insertMessage({
          sessionId: chatSession.id,
          role: "assistant",
          content: formatEvolutionOutcomeMessage(event),
          status: "committed",
          dataClass: "public",
          metadata: {
            evolutionOutcome: {
              proposalId: event.proposal.id,
              mode: event.mode,
              outcome: event.outcome,
              approvalId: event.proposal.approvalId,
              implementerAgentId: event.proposal.implementerAgentId,
              reviewerAgentId: event.proposal.reviewerAgentId,
            },
          },
        });
        runtime.emit({ type: "message.created", sessionId: chatSession.id, message: msg });
      } catch (err) {
        // Ignore notification write failure if database closed during shutdown.
        void err;
      }
      try {
        runtime.emit({ type: "inbox.updated", approvalId: event.proposal.approvalId ?? event.proposal.id });
      } catch (err) {
        void err;
      }
      try {
        overrides.onEvolutionOutcome?.(event);
      } catch (err) {
        void err;
      }
    },
  });
  toolGateway.registerTool(createWorkDistillationTool(workDistillation));
  toolGateway.registerTool(createAcpAgentManageTool({
    executorRouter,
    acpCapabilityStore,
    onProfileChanged: () => traceStore.refreshFingerprint(),
  }));
  toolGateway.registerTool(createSelfEvolutionTool(selfEvolution, {
    startDirectProposal: (input) => autoEvolutionRunner.startDirectProposal(input),
  }));

  return {
    decisionPointStore, dreamingAuditor, dreamingService, unsubscribeDeviceNodes, daemonReloader,
    workDistillation, selfEvolution, autoEvolutionRunner,
  };
}
