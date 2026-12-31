import type { ToolHandler } from "../../kernel/tool_gateway.ts";
import type { ApprovalRequestRecord, StoredDataClass } from "../../types.ts";
import {
  SELF_EVOLUTION_STATUSES, type SelfEvolutionStatus, SELF_EVOLUTION_CATEGORIES, type SelfEvolutionCategory,
  isSelfEvolutionStatus, isSelfEvolutionCategory, type SelfEvolutionProposal,
  type CreateSelfEvolutionProposalInput,
} from "./evolution_contracts.ts";

// --- LLM Tool Handler (`self_evolution_manage` — intentionally NO "apply" or "record_review" action) ---

const TOOL_ALLOWED_ACTIONS = [
  "list",
  "get",
  "create",
  "run",
  "prepare_worktree",
  "verify",
  "request_approval",
  "reject",
] as const;

export interface DirectEvolutionRunToolInput {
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

export interface DirectEvolutionStartResult {
  started: boolean;
  proposal?: SelfEvolutionProposal;
  skippedReason?: string;
  error?: string;
  message?: string;
  completion?: Promise<unknown>;
}

interface EvolutionToolPort {
  listProposals(filter?: { status?: SelfEvolutionStatus }): SelfEvolutionProposal[];
  getProposal(proposalId: string): SelfEvolutionProposal | null;
  createProposal(input: CreateSelfEvolutionProposalInput): SelfEvolutionProposal;
  prepareWorktree(proposalId: string): SelfEvolutionProposal;
  verifyWorktree(proposalId: string): Promise<SelfEvolutionProposal>;
  requestMergeApproval(proposalId: string, sessionId?: string): { proposal: SelfEvolutionProposal; approval: ApprovalRequestRecord };
  rejectProposal(proposalId: string, reason?: string): SelfEvolutionProposal;
}

export function createSelfEvolutionTool(
  service: EvolutionToolPort,
  options?: { startDirectProposal?: (input: DirectEvolutionRunToolInput) => DirectEvolutionStartResult },
): ToolHandler {
  return {
    descriptor: {
      name: "self_evolution_manage",
      description:
        "管理隔离的自进化代码提案。用户要求修改自身后端代码时，先用 local_fs_read(path='self_repo/...') 核实真实文件路径，再优先使用 action=run 一键在后台隔离 worktree 中完成实现、验证与独立评审，通过后自动推入 Inbox 等待人工审批。允许的具体文件路径范围：assistant/src/agent/**、assistant/src/main.ts、assistant/src/types.ts、assistant/tests/**、docs/*.md（禁止传目录路径；assistant/src/kernel/** 为不可变红线，但工具/权限/提示词/记忆/ACP 全在 assistant/src/agent/ 中）。严禁直接合入主仓库，本工具不提供 apply/merge/approve 动作。",
      parameters: {
        type: "object",
        required: ["action"],
        additionalProperties: false,
        properties: {
          action: {
            type: "string",
            enum: TOOL_ALLOWED_ACTIONS,
            description: "执行动作：list | get | create | run | prepare_worktree | verify | request_approval | reject。用户要求修改自身代码时优先使用 run（禁止由模型自行写入评审结论或直接 apply）。",
          },
          proposalId: {
            type: "string",
            minLength: 3,
            maxLength: 80,
            description: "提案 ID（除 list/create 外必填）。",
          },
          status: {
            type: "string",
            enum: SELF_EVOLUTION_STATUSES,
            description: "可选（action=list）：按状态过滤。",
          },
          title: {
            type: "string",
            minLength: 2,
            maxLength: 200,
            description: "提案标题（action=create 必填）。",
          },
          summary: {
            type: "string",
            minLength: 2,
            maxLength: 2000,
            description: "提案摘要（创建新提案时必填）。",
          },
          rationale: {
            type: "string",
            minLength: 2,
            maxLength: 4000,
            description: "问题根因与修改依据（action=create 必填）。",
          },
          category: {
            type: "string",
            enum: SELF_EVOLUTION_CATEGORIES,
            description: "提案分类（默认 agent_code_fix）。",
          },
          evidenceRefs: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 300 },
            description: "至少 1 条一手证据引用（如 traceId、测试路径或复现日志引用；action=create 必填）。",
          },
          implementerAgentId: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "实现者代理 ID（进入校验与跨模型评审前必填，与评审者必须不同）。",
          },
          reviewerAgentId: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "独立评审代理 ID（不得与实现者相同）。",
          },
          targetFiles: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 300 },
            description: "预期修改的仓库相对路径列表（立即执行红线围栏检查）。",
          },
          reason: {
            type: "string",
            minLength: 1,
            maxLength: 1000,
            description: "驳回原因（action=reject 可选）。",
          },
        },
      },
      defaultPermission: "auto_allow",
      sideEffect: true,
      egressTarget: "local",
      resultDataClass: "personal",
    },
    async execute(args, ctx): Promise<{ output: unknown; dataClass?: StoredDataClass }> {
      const action = typeof args.action === "string" ? args.action.trim() : "";

      if (action === "apply" || action === "merge" || action === "approve") {
        throw new Error(
          `Action '${action}' is forbidden in self_evolution_manage tool; applying self-evolution patches requires human Inbox approval via the host control plane.`,
        );
      }

      if (action === "list") {
        const status = isSelfEvolutionStatus(args.status) ? args.status : undefined;
        return { output: { proposals: service.listProposals(status ? { status } : undefined) }, dataClass: "personal" };
      }

      if (action === "get") {
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        const proposal = service.getProposal(proposalId);
        if (!proposal) throw new Error(`Self-evolution proposal not found: ${proposalId}`);
        return { output: { proposal }, dataClass: "personal" };
      }

      if (action === "create") {
        const proposal = service.createProposal({
          title: typeof args.title === "string" ? args.title : "",
          summary: typeof args.summary === "string" ? args.summary : "",
          rationale: typeof args.rationale === "string" ? args.rationale : "",
          category: isSelfEvolutionCategory(args.category) ? args.category : undefined,
          evidenceRefs: Array.isArray(args.evidenceRefs) ? args.evidenceRefs.map(String) : [],
          implementerAgentId: typeof args.implementerAgentId === "string" ? args.implementerAgentId : undefined,
          reviewerAgentId: typeof args.reviewerAgentId === "string" ? args.reviewerAgentId : undefined,
          targetFiles: Array.isArray(args.targetFiles) ? args.targetFiles.map(String) : undefined,
          sessionId: ctx.sessionId,
        });
        return { output: { proposal }, dataClass: "personal" };
      }

      if (action === "run") {
        if ((args as Record<string, unknown>).allowSameAgentFallback !== undefined) {
          throw new Error("'allowSameAgentFallback' is forbidden in self_evolution_manage; an independent reviewer is required.");
        }
        if (!options?.startDirectProposal) throw new Error("Direct self-evolution runner is unavailable.");
        const proposalId = typeof args.proposalId === "string" && args.proposalId.trim() ? args.proposalId.trim() : undefined;
        const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
        const summary = typeof args.summary === "string" && args.summary.trim() ? args.summary.trim() : undefined;
        const rationale = typeof args.rationale === "string" && args.rationale.trim() ? args.rationale.trim() : undefined;
        if (!proposalId && (!title || !summary || !rationale)) {
          throw new Error("action='run' requires title, summary, and rationale when proposalId is omitted.");
        }
        const evidenceRefs = Array.isArray(args.evidenceRefs)
          ? args.evidenceRefs.map(String).map((value) => value.trim()).filter(Boolean)
          : [];
        const result = options.startDirectProposal({
          proposalId,
          title,
          summary,
          rationale,
          category: isSelfEvolutionCategory(args.category) ? args.category : undefined,
          targetFiles: Array.isArray(args.targetFiles) ? args.targetFiles.map(String) : undefined,
          evidenceRefs: evidenceRefs.length > 0 ? evidenceRefs : [`user_request:${ctx.sessionId}`],
          implementerAgentId: typeof args.implementerAgentId === "string" ? args.implementerAgentId : undefined,
          reviewerAgentId: typeof args.reviewerAgentId === "string" ? args.reviewerAgentId : undefined,
          sessionId: ctx.sessionId,
        });
        result.completion?.catch(() => undefined);
        const { completion: _completion, ...immediate } = result;
        return { output: immediate, dataClass: "personal" };
      }

      if (action === "prepare_worktree") {
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        return { output: { proposal: service.prepareWorktree(proposalId) }, dataClass: "personal" };
      }

      if (action === "verify") {
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        const proposal = await service.verifyWorktree(proposalId);
        return { output: { proposal }, dataClass: "personal" };
      }

      if (action === "record_review") {
        throw new Error(
          "Action 'record_review' is forbidden in self_evolution_manage tool; independent reviews must be executed and verified by the host review pipeline.",
        );
      }

      if (action === "request_approval") {
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        const res = service.requestMergeApproval(proposalId, ctx.sessionId);
        return { output: res, dataClass: "personal" };
      }

      if (action === "reject") {
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        const reason = typeof args.reason === "string" ? args.reason : undefined;
        return { output: { proposal: service.rejectProposal(proposalId, reason) }, dataClass: "personal" };
      }

      throw new Error(`Unsupported self_evolution_manage action: '${action}'.`);
    },
  };
}
