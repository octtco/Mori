import type { KernelDatabase } from "../../kernel/db.ts";
import { resolveEffectiveDataClass, toStoredDataClass } from "../../kernel/gateway.ts";
import type { SideEffectLedger, ToolHandler } from "../../kernel/tool_gateway.ts";
import type { DataClass } from "../../types.ts";
import type { TraceQueryService } from "../observability/trace_queries.ts";

export interface RuntimeInspectToolDeps {
  db: KernelDatabase;
  sideEffectLedger: SideEffectLedger;
  traceQueries?: TraceQueryService;
}

/** Read-only local observability tool letting Companion verify audit/trigger logs, tool executions, approvals, and turn traces. */
export function createRuntimeInspectTools(deps: RuntimeInspectToolDeps): ToolHandler[] {
  return [
    {
      descriptor: {
        name: "runtime_audit_inspect",
        description:
          "只读查询本机运行与全链路可回溯日志：可查 audit（审计事件）、executions（工具账本）、approvals（审批单）、traces（模型轨迹）、trace（按 traceId/messageId/taskId/approvalId/errorCode 查完整因果时间线与报错现场）或 summary（综合概览）。",
        parameters: {
          type: "object",
          properties: {
            section: {
              type: "string",
              enum: ["summary", "audit", "executions", "approvals", "traces", "trace"],
              description: "查询维度，默认 summary。",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 50,
              description: "每类最多返回条数，默认 15。",
            },
            sessionId: {
              type: "string",
              minLength: 3,
              maxLength: 80,
              description: "可选：按会话 ID 过滤执行记录与轨迹。",
            },
            traceId: {
              type: "string",
              minLength: 3,
              maxLength: 100,
              description: "可选：精确查询某条 trace 的完整因果时间线。",
            },
            messageId: {
              type: "string",
              minLength: 3,
              maxLength: 80,
              description: "可选：按消息 ID 反查关联 trace。",
            },
            taskId: {
              type: "string",
              minLength: 3,
              maxLength: 80,
              description: "可选：按后台任务 ID 反查关联 trace。",
            },
            approvalId: {
              type: "string",
              minLength: 3,
              maxLength: 80,
              description: "可选：按审批单 ID 反查关联 trace。",
            },
            errorCode: {
              type: "string",
              minLength: 2,
              maxLength: 80,
              description: "可选：按错误码过滤（例如 gateway.model_error）。",
            },
            since: {
              type: "string",
              minLength: 4,
              maxLength: 40,
              description: "可选：起始 ISO 时间戳。",
            },
            until: {
              type: "string",
              minLength: 4,
              maxLength: 40,
              description: "可选：结束 ISO 时间戳。",
            },
            includePayload: {
              type: "boolean",
              description: "可选：查询 trace 时间线时是否附带脱敏后的 blob 载荷，默认 false。",
            },
          },
          additionalProperties: false,
        },
        defaultPermission: "auto_allow",
        sideEffect: false,
        egressTarget: "local",
        resultDataClass: "personal",
      },
      execute: async (args) => {
        const section = typeof args.section === "string" ? args.section : "summary";
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.min(Math.max(1, Math.floor(args.limit)), 50) : 15;
        const sessionId = typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : undefined;
        const traceId = typeof args.traceId === "string" && args.traceId.trim() ? args.traceId.trim() : undefined;
        const messageId = typeof args.messageId === "string" && args.messageId.trim() ? args.messageId.trim() : undefined;
        const taskId = typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : undefined;
        const approvalId = typeof args.approvalId === "string" && args.approvalId.trim() ? args.approvalId.trim() : undefined;
        const errorCode = typeof args.errorCode === "string" && args.errorCode.trim() ? args.errorCode.trim() : undefined;
        const since = typeof args.since === "string" && args.since.trim() ? args.since.trim() : undefined;
        const until = typeof args.until === "string" && args.until.trim() ? args.until.trim() : undefined;
        const includePayload = args.includePayload === true;

        const classes: DataClass[] = ["personal"];
        const out: Record<string, unknown> = {
          section,
          systemFlags: {
            pauseAllBackground: deps.db.getState("pause_all_background") === "true",
            restorePaused: deps.db.getState("restore_paused") === "true",
            restorePausedReason: deps.db.getState("restore_paused_reason") ?? null,
          },
        };

        if (section === "summary" || section === "audit") {
          const allAudit = deps.db.listAuditEvents(Math.min(limit * 3, 150));
          const filtered = sessionId ? allAudit.filter((e) => !e.sessionId || e.sessionId === sessionId) : allAudit;
          const items = filtered.slice(0, limit);
          for (const item of items) classes.push(item.dataClass);
          out.auditEvents = items.map((e) => ({
            id: e.id,
            eventType: e.eventType,
            actor: e.actor,
            sessionId: e.sessionId,
            dataClass: e.dataClass,
            payload: e.payload,
            createdAt: e.createdAt,
          }));
        }

        if (section === "summary" || section === "executions") {
          const execs = deps.sideEffectLedger.listExecutions(sessionId, limit);
          for (const ex of execs) classes.push(ex.dataClass);
          out.executions = execs.map((e) => ({
            id: e.id,
            sessionId: e.sessionId,
            toolName: e.toolName,
            status: e.status,
            sideEffect: e.sideEffect,
            dataClass: e.dataClass,
            errorText: e.errorText ? e.errorText.slice(0, 300) : null,
            createdAt: e.createdAt,
            updatedAt: e.updatedAt,
          }));
        }

        if (section === "summary" || section === "approvals") {
          const allApps = deps.sideEffectLedger.listApprovals();
          const filtered = sessionId ? allApps.filter((a) => a.sessionId === sessionId) : allApps;
          out.approvals = filtered.slice(0, limit).map((a) => ({
            id: a.id,
            kind: a.kind,
            sessionId: a.sessionId,
            toolExecutionId: a.toolExecutionId,
            title: a.title,
            status: a.status,
            decisionNote: a.decisionNote,
            createdAt: a.createdAt,
            resolvedAt: a.resolvedAt,
          }));
        }

        if (section === "summary" || section === "traces") {
          const traces = deps.db.listTurnTraces(limit, sessionId);
          for (const t of traces) classes.push(t.dataClass);
          out.turnTraces = traces.map((t) => ({
            id: t.id,
            sessionId: t.sessionId,
            messageId: t.messageId,
            roleSlot: t.roleSlot,
            provider: t.provider,
            model: t.model,
            dataClass: t.dataClass,
            outcomeSignal: t.outcomeSignal,
            latencyMs: t.latencyMs,
            createdAt: t.createdAt,
          }));
        }

        if (section === "trace" || traceId || messageId || taskId || approvalId || errorCode) {
          if (!deps.traceQueries) {
            out.trace = { available: false, reason: "Trace query service not initialized." };
          } else if (traceId) {
            const historicalContextSummary = deps.traceQueries.getHistoricalContextSummary(traceId);
            if (historicalContextSummary) out.historicalContextSummary = historicalContextSummary;
            out.traceTimeline = deps.traceQueries.getTimeline(traceId, { depth: 1, maxSpans: Math.min(limit * 4, 100), includePayloads: includePayload });
          } else {
            out.matchedTraces = deps.traceQueries.findTraces({
              sessionId, messageId, taskId, approvalId, errorCode, since, until, limit,
            });
            if (errorCode && !messageId && !taskId && !approvalId) {
              out.recentErrorSpans = deps.traceQueries.listRecentErrors({ code: errorCode, since, limit });
            }
          }
        }

        return {
          output: out,
          dataClass: toStoredDataClass(resolveEffectiveDataClass(classes)),
        };
      },
    },
  ];
}
