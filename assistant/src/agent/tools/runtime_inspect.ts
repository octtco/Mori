import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { resolveEffectiveDataClass, toStoredDataClass } from "../../kernel/gateway.ts";
import type { SideEffectLedger, ToolHandler } from "../../kernel/tool_gateway.ts";
import type { DataClass } from "../../types.ts";
import { getCurrentTraceContext } from "../observability/trace_context.ts";
import {
  extractSpanErrorMessage,
  type ActiveWorkBriefItem,
  type PendingApprovalBriefItem,
  type TraceQueryService,
  type TraceSpanRow,
  type TraceViewMode,
} from "../observability/trace_queries.ts";

export interface RuntimeInspectToolDeps {
  db: KernelDatabase;
  sideEffectLedger: SideEffectLedger;
  traceQueries?: TraceQueryService;
}

const COMPACT_CHAR_BUDGET = 4_400;
const DIAGNOSE_CHAR_BUDGET = 4_200;

function clipErrorSnippet(raw: unknown, maxChars = 200): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

/**
 * Resolves a compact human-actionable error message for a failed span from:
 * 1) span summary (`errorMessage`, `errorText`, `error`, `pauseReason`, `stderrSummary`, `reason`, `detail`),
 * 2) correlated `approvals_executions` (`error_text`) for tool / ACP tool spans,
 * 3) correlated work attempt `errorText` or work session `pauseReason` for ACP/work spans.
 * Strictly read-only (0 SQLite writes).
 */
function resolveSpanErrorMessage(
  span: Pick<TraceSpanRow, "kind" | "name" | "sessionId" | "messageId" | "taskId" | "operationId" | "summary">,
  deps: RuntimeInspectToolDeps,
  recentExecCache?: Map<string, ReturnType<SideEffectLedger["listExecutions"]>>,
  maxChars = 200,
): string | null {
  const fromSummary = extractSpanErrorMessage(span.summary, maxChars);
  if (fromSummary) return fromSummary;

  // Fallback 1: Correlate tool_executions.error_text via executionId, operationId, or (sessionId + toolName)
  if (span.kind === "tool" || span.kind === "acp_tool") {
    const execId = typeof span.summary.executionId === "string" && span.summary.executionId.trim()
      ? span.summary.executionId.trim()
      : null;
    if (execId) {
      const ex = deps.sideEffectLedger.getExecution(execId);
      const txt = clipErrorSnippet(ex?.errorText, maxChars);
      if (txt) return txt;
    }
    const cacheKey = span.sessionId ?? "__all__";
    let list = recentExecCache?.get(cacheKey);
    if (!list) {
      list = deps.sideEffectLedger.listExecutions(span.sessionId ?? undefined, 40);
      recentExecCache?.set(cacheKey, list);
    }
    const toolName = typeof span.summary.toolName === "string" && span.summary.toolName.trim()
      ? span.summary.toolName.trim()
      : span.name.replace(/^tool[.:/]/, "").replace(/^acp\.tool[.:/]/, "");
    const matched = list.find((ex) =>
      Boolean(ex.errorText?.trim())
      && (
        (span.operationId && (ex.operationId === span.operationId || ex.idempotencyKey === span.operationId))
        || (span.messageId && ex.messageId === span.messageId && ex.toolName === toolName)
        || (ex.toolName === toolName && (ex.status === "failed" || ex.status === "rejected" || ex.status === "unknown"))
      ),
    );
    const txt = clipErrorSnippet(matched?.errorText, maxChars);
    if (txt) return txt;
  }

  // Fallback 2: Correlate work attempt errorText or work session pauseReason for ACP / work spans
  const taskId = span.taskId
    ?? (typeof span.summary.workSessionId === "string" ? span.summary.workSessionId : null);
  if (taskId) {
    const latestAttempts = deps.db.listWorkAttempts(taskId, 3);
    const failedAttempt = latestAttempts.find((a) => Boolean(a.errorText?.trim()));
    const attemptTxt = clipErrorSnippet(failedAttempt?.errorText, maxChars);
    if (attemptTxt) return attemptTxt;
    const workSess = deps.db.getSession(taskId);
    const pauseTxt = clipErrorSnippet(parsePauseReason(workSess?.taskSpecJson ?? null), maxChars);
    if (pauseTxt) return pauseTxt;
  }

  return null;
}

function fileSizeOrZero(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch (err) {
    void err;
    return 0;
  }
}

function parsePauseReason(taskSpecJson: string | null): string | null {
  if (!taskSpecJson) return null;
  try {
    const parsed = JSON.parse(taskSpecJson) as { pauseReason?: unknown; waitingForDeviceReason?: unknown; pendingClarification?: { question?: unknown } };
    const candidate = parsed.pauseReason ?? parsed.waitingForDeviceReason ?? parsed.pendingClarification?.question;
    return typeof candidate === "string" && candidate.trim() ? candidate.trim().slice(0, 140) : null;
  } catch (err) {
    void err;
    return null;
  }
}

function enforceCompactBudget(out: Record<string, unknown>, maxChars = COMPACT_CHAR_BUDGET): Record<string, unknown> {
  if (JSON.stringify(out).length <= maxChars) return out;
  const trimTarget = (obj: Record<string, unknown>, keys: Array<string | [string, number]>) => {
    for (const entry of keys) {
      const [k, minKeep] = typeof entry === "string" ? [entry, 0] : entry;
      const arr = obj[k];
      if (!Array.isArray(arr)) continue;
      while (arr.length > minKeep && JSON.stringify(out).length > maxChars) {
        arr.pop();
        out.truncated = true;
      }
      if (JSON.stringify(out).length <= maxChars) return true;
    }
    return JSON.stringify(out).length <= maxChars;
  };

  if (out.traceTimeline && typeof out.traceTimeline === "object" && !Array.isArray(out.traceTimeline)) {
    if (trimTarget(out.traceTimeline as Record<string, unknown>, ["auditEvents", "blobSummary", "spans", "stepDiffs", "linkedTraces", "errors", "acpSpans"])) {
      return out;
    }
  }
  if (out.diagnosis && typeof out.diagnosis === "object" && !Array.isArray(out.diagnosis)) {
    const diag = out.diagnosis as Record<string, unknown>;
    if (trimTarget(diag, [["activeOrWaitingWork", 1], ["pendingApprovals", 1], ["recentErrors", 3], ["recentRuns", 6]])) {
      return out;
    }
    if (diag.cacheHealth && typeof diag.cacheHealth === "object") {
      (diag.cacheHealth as Record<string, unknown>).byLane = {};
      out.truncated = true;
      if (JSON.stringify(out).length <= maxChars) return out;
    }
    if (trimTarget(diag, [["recentErrors", 1], ["recentRuns", 2], "activeOrWaitingWork", "pendingApprovals", "likelyCauses"])) {
      return out;
    }
  }
  trimTarget(out, ["auditEvents", "recentErrorSpans", "recentAuditErrors", "matchedTraces", "executions", "approvals", "turnTraces"]);
  return out;
}

/**
 * Read-only local observability & self-diagnosis tool.
 * Lets Alcor answer casual user complaints ("刚才怎么卡了一下？", "你是不是又出问题了？", "那个任务怎么没动静了？")
 * in 1 zero-spill call (< 4.5 KB) without requiring traceIds or errorCodes.
 */
export function createRuntimeInspectTools(deps: RuntimeInspectToolDeps): ToolHandler[] {
  return [
    {
      descriptor: {
        name: "runtime_audit_inspect",
        description:
          "只读自检与全链路排障工具。当用户口语化询问“刚才怎么卡了一下/变慢了/失败了/没推送/任务没动静/是不是在疯狂写盘/你刚才为什么这么选或忘了什么”时，无需用户提供 traceId 或 errorCode，优先直接调用 section=\"diagnose\"（单次调用 <4.5KB，零落盘，自动排除当前排障回合，汇总最近回合 token/缓存命中率、ACP/工具摘要、depth=3 关联链、trace+audit 报错、待审批/阻塞任务、DB/WAL 磁盘健康状态及根因分类）；排查上一回合具体上下文快照时调用 section=\"trace\", traceId=\"previous\", view=\"context_diff\"。也支持 section: errors / trace / summary / audit / executions / approvals / traces。",
        parameters: {
          type: "object",
          properties: {
            section: {
              type: "string",
              enum: ["diagnose", "summary", "trace", "errors", "audit", "executions", "approvals", "traces"],
              description: "查询维度：排查异常/卡顿/慢/失败优先用 diagnose；单条轨迹用 trace；全局报错用 errors；兼容概览默认 summary。",
            },
            view: {
              type: "string",
              enum: ["summary", "context_diff", "acp_summary", "raw"],
              description: "仅 section=\"trace\" 生效：默认 summary（紧凑 <4.5KB 零落盘）；context_diff 看当时上下文与步间变化；acp_summary 看 ACP 帧与工具摘要；仅确需原始 blob 时才传 raw。",
            },
            depth: {
              type: "integer",
              minimum: 0,
              maximum: 4,
              description: "可选：trace 关联链追踪深度，默认 3。",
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
              description: "可选：按会话 ID 过滤（diagnose 与 latest/previous 默认自动绑定当前会话）。",
            },
            traceId: {
              type: "string",
              minLength: 3,
              maxLength: 100,
              description: "可选：精确 traceId，或传 \"latest\" / \"previous\" 自动定位当前会话最近/上一条非活跃轨迹。",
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
              description: "可选：按错误码过滤（留空则返回全部近期报错）。",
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
              description: "兼容参数：仅配合 view=\"raw\" 返回完整原始 blob；默认仍返回紧凑摘要防落盘。",
            },
          },
          additionalProperties: false,
        },
        defaultPermission: "auto_allow",
        sideEffect: false,
        egressTarget: "local",
        resultDataClass: "personal",
      },
      execute: async (args, ctx) => {
        const section = typeof args.section === "string" ? args.section : "summary";
        const view: TraceViewMode = (args.view === "summary" || args.view === "context_diff" || args.view === "acp_summary" || args.view === "raw")
          ? args.view
          : "summary";
        const depth = typeof args.depth === "number" && Number.isFinite(args.depth)
          ? Math.min(4, Math.max(0, Math.trunc(args.depth)))
          : 3;
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.min(Math.max(1, Math.floor(args.limit)), 50) : 15;
        const explicitSessionId = typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : undefined;
        const effectiveSessionId = explicitSessionId ?? (ctx?.sessionId?.trim() || undefined);
        const rawTraceId = typeof args.traceId === "string" && args.traceId.trim() ? args.traceId.trim() : undefined;
        const messageId = typeof args.messageId === "string" && args.messageId.trim() ? args.messageId.trim() : undefined;
        const taskId = typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : undefined;
        const approvalId = typeof args.approvalId === "string" && args.approvalId.trim() ? args.approvalId.trim() : undefined;
        const errorCode = typeof args.errorCode === "string" && args.errorCode.trim() ? args.errorCode.trim() : undefined;
        const since = typeof args.since === "string" && args.since.trim() ? args.since.trim() : undefined;
        const until = typeof args.until === "string" && args.until.trim() ? args.until.trim() : undefined;
        const activeTraceId = getCurrentTraceContext()?.traceId;

        const allowed = (id?: string | null) => !id || resolveSideChatCapabilities(deps.db.getSession(id)).allowGlobalDiagnostics;
        if (!allowed(explicitSessionId) || (messageId && !allowed(deps.db.getMessage(messageId)?.sessionId))) {
          throw new Error("Private conversation diagnostics are unavailable.");
        }
        const classes: DataClass[] = ["personal"];
        const out: Record<string, unknown> = {
          section,
          systemFlags: {
            pauseAllBackground: deps.db.getState("pause_all_background") === "true",
            restorePaused: deps.db.getState("restore_paused") === "true",
            restorePausedReason: deps.db.getState("restore_paused_reason") ?? null,
          },
        };

        // Resolve "latest" | "previous" aliases cleanly while skipping the active diagnostic trace.
        let resolvedTraceId = rawTraceId;
        if (rawTraceId && (rawTraceId === "latest" || rawTraceId === "previous") && deps.traceQueries) {
          const aliasRes = deps.traceQueries.resolveTraceAlias(rawTraceId, {
            sessionId: effectiveSessionId,
            excludeTraceId: activeTraceId,
          });
          resolvedTraceId = aliasRes.traceId ?? undefined;
          out.resolvedAlias = {
            requested: rawTraceId,
            resolvedTraceId: aliasRes.traceId,
            availableRecentTraceIds: aliasRes.availableRecentTraceIds,
          };
        }

        if (section === "diagnose") {
          const pendingApps = deps.sideEffectLedger.listApprovals("pending");
          const pendingByTask = new Set(pendingApps.map((a) => a.taskId).filter((id): id is string => Boolean(id)));
          const pendingApprovals: PendingApprovalBriefItem[] = pendingApps.slice(0, 5).map((a) => ({
            id: a.id,
            kind: a.kind,
            title: a.title.slice(0, 80),
            sessionId: a.sessionId,
            taskId: a.taskId ?? null,
            createdAt: a.createdAt,
            expiresAt: a.expiresAt ?? null,
          }));

          const allWorkSessions = deps.db.listSessions("work");
          const activeWorkCount = allWorkSessions.filter((s) => s.status === "active").length;
          const activeOrWaitingWork: ActiveWorkBriefItem[] = allWorkSessions
            .filter((s) => s.status === "active" || s.status === "paused")
            .slice(0, 5)
            .map((s) => {
              const latestAttempt = deps.db.listWorkAttempts(s.id, 1)[0];
              return {
                workSessionId: s.id,
                title: s.title.slice(0, 80),
                status: s.status,
                pauseReason: parsePauseReason(s.taskSpecJson),
                waitingForApproval: pendingByTask.has(s.id),
                latestAttemptStatus: latestAttempt?.status ?? null,
                latestAttemptError: latestAttempt?.errorText ? latestAttempt.errorText.slice(0, 140) : null,
              };
            });

          const traceDbPath = deps.traceQueries?.getStore().dbPath
            ?? path.join(deps.db.dataDir, "trace", "trace.sqlite");
          out.storageHealth = {
            dbBytes: fileSizeOrZero(deps.db.dbPath),
            dbWalBytes: fileSizeOrZero(`${deps.db.dbPath}-wal`),
            traceDbBytes: fileSizeOrZero(traceDbPath),
            traceWalBytes: fileSizeOrZero(`${traceDbPath}-wal`),
            activeWorkCount,
          };

          if (deps.traceQueries) {
            const diagnosis = deps.traceQueries.buildDiagnosticBrief({
              sessionId: effectiveSessionId,
              excludeTraceId: activeTraceId,
              windowHours: 24,
              limit: Math.min(Math.max(limit, 1), 8),
              activeOrWaitingWork,
              pendingApprovals,
              maxChars: 3_780,
            });
            // Enrich any trace error entries whose message fell back to raw span name (e.g. `tool.browser_read`)
            // using correlated `approvals_executions.error_text` or work attempt / ACP pause reasons.
            if (diagnosis.recentErrors.some((e) => e.source === "trace" && e.traceId && (/^(?:tool|acp|work)\./.test(e.message) || !e.message.trim()))) {
              const execCache = new Map<string, ReturnType<SideEffectLedger["listExecutions"]>>();
              const recentSpans = deps.traceQueries.listRecentErrors({ limit: 20 });
              const spanByKey = new Map<string, TraceSpanRow>();
              for (const sp of recentSpans) {
                const key = `${sp.traceId}:${sp.errorCode ?? sp.errorClass ?? "span_error"}`;
                if (!spanByKey.has(key)) spanByKey.set(key, sp);
              }
              for (const errEntry of diagnosis.recentErrors) {
                if (errEntry.source !== "trace" || !errEntry.traceId) continue;
                const sp = spanByKey.get(`${errEntry.traceId}:${errEntry.code}`);
                if (!sp) continue;
                const resolved = resolveSpanErrorMessage(sp, deps, execCache, 180);
                if (resolved && resolved !== sp.name) {
                  errEntry.message = resolved;
                }
              }
            }
            out.diagnosis = diagnosis;
          } else {
            out.diagnosis = {
              available: false,
              reason: "Trace query service not initialized.",
              activeOrWaitingWork,
              pendingApprovals,
            };
          }
          return {
            output: enforceCompactBudget(out, DIAGNOSE_CHAR_BUDGET),
            dataClass: toStoredDataClass(resolveEffectiveDataClass(classes)),
          };
        }

        if (section === "errors") {
          if (deps.traceQueries) {
            const execCache = new Map<string, ReturnType<SideEffectLedger["listExecutions"]>>();
            out.recentErrorSpans = deps.traceQueries
              .listRecentErrors({ code: errorCode, since, limit: Math.min(limit, 20) })
              .filter((e) => !activeTraceId || e.traceId !== activeTraceId)
              .map((s) => {
                const resolvedMsg = resolveSpanErrorMessage(s, deps, execCache, 200);
                return {
                  traceId: s.traceId,
                  spanId: s.spanId,
                  rootKind: s.rootKind,
                  kind: s.kind,
                  name: s.name,
                  status: s.status,
                  startedAt: s.startedAt,
                  durationMs: s.durationMs,
                  errorCode: s.errorCode,
                  errorClass: s.errorClass,
                  errorMessage: resolvedMsg,
                  message: resolvedMsg,
                };
              });
            out.stuckRunningTraces = deps.traceQueries.listStuckRunningTraces({
              olderThanMs: 10 * 60_000,
              limit: 10,
              excludeTraceIds: activeTraceId ? [activeTraceId] : [],
            });
            out.recentAuditErrors = deps.traceQueries.listRecentAuditErrors({
              since,
              traceId: resolvedTraceId,
              sessionId: explicitSessionId,
              limit: Math.min(limit, 15),
            }).map((e) => ({
              id: e.id,
              eventType: e.eventType,
              actor: e.actor,
              sessionId: e.sessionId,
              traceId: e.traceId ?? null,
              spanId: e.spanId ?? null,
              payload: e.payload,
              createdAt: e.createdAt,
            }));
          } else {
            out.recentErrorSpans = [];
            out.stuckRunningTraces = [];
            out.recentAuditErrors = deps.db
              .listAuditEvents(Math.min(limit * 4, 150))
              .filter((e) => allowed(e.sessionId) && /(?:fail|error|reject|block|abort|timeout|interrupt|recovery\.work_session|recovery\.pending_tools_marked_unknown|runtime\.shutdown|db\.restored_paused)/i.test(e.eventType))
              .slice(0, limit);
          }
          return {
            output: enforceCompactBudget(out, COMPACT_CHAR_BUDGET),
            dataClass: toStoredDataClass(resolveEffectiveDataClass(classes)),
          };
        }

        if (section === "summary" || section === "audit") {
          let items = resolvedTraceId && deps.traceQueries
            ? deps.traceQueries.findAuditEventsByTraceId(resolvedTraceId, limit)
            : (() => {
                const allAudit = deps.db.listAuditEvents(Math.min(limit * 3, 150));
                const filtered = explicitSessionId
                  ? allAudit.filter((e) => !e.sessionId || e.sessionId === explicitSessionId)
                  : allAudit;
                return filtered.slice(0, limit);
              })();
          items = items.filter(e => allowed(e.sessionId));
          if (resolvedTraceId && !deps.traceQueries) {
            items = items.filter((e) => e.traceId === resolvedTraceId);
          }
          for (const item of items) classes.push(item.dataClass);
          out.auditEvents = items.map((e) => ({
            id: e.id,
            eventType: e.eventType,
            actor: e.actor,
            sessionId: e.sessionId,
            traceId: e.traceId ?? null,
            spanId: e.spanId ?? null,
            dataClass: e.dataClass,
            payload: e.payload,
            createdAt: e.createdAt,
          }));
        }

        if (section === "summary" || section === "executions") {
          const execs = deps.sideEffectLedger.listExecutions(explicitSessionId, limit);
          for (const ex of execs) classes.push(ex.dataClass);
          out.executions = execs.map((e) => ({
            id: e.id,
            sessionId: e.sessionId,
            messageId: e.messageId,
            taskId: e.taskId ?? null,
            attemptId: e.attemptId ?? null,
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
          const filtered = explicitSessionId ? allApps.filter((a) => a.sessionId === explicitSessionId) : allApps;
          out.approvals = filtered.slice(0, limit).map((a) => ({
            id: a.id,
            kind: a.kind,
            sessionId: a.sessionId,
            taskId: a.taskId ?? null,
            toolExecutionId: a.toolExecutionId,
            title: a.title,
            status: a.status,
            decisionNote: a.decisionNote,
            createdAt: a.createdAt,
            resolvedAt: a.resolvedAt,
          }));
        }

        if (section === "summary" || section === "traces") {
          const traces = deps.db.listTurnTraces(limit, explicitSessionId).filter(t => allowed(t.sessionId));
          for (const t of traces) classes.push(t.dataClass);
          out.turnTraces = traces.map((t) => {
            const meta = t.metadata ?? {};
            const hitPct = t.inputTokens > 0 ? Math.round((t.cachedTokens / t.inputTokens) * 1000) / 10 : null;
            return {
              id: t.id,
              sessionId: t.sessionId,
              messageId: t.messageId,
              traceId: typeof meta.traceId === "string" ? meta.traceId : null,
              spanId: typeof meta.spanId === "string" ? meta.spanId : null,
              roleSlot: t.roleSlot,
              provider: t.provider,
              model: t.model,
              dataClass: t.dataClass,
              outcomeSignal: t.outcomeSignal,
              latencyMs: t.latencyMs,
              inputTokens: t.inputTokens,
              cachedTokens: t.cachedTokens,
              cacheHitPct: hitPct,
              outputTokens: t.outputTokens,
              costUsd: t.costUsd,
              ttftMs: typeof meta.ttftMs === "number" ? meta.ttftMs : null,
              finishReason: typeof meta.finishReason === "string" ? meta.finishReason : null,
              retryCount: typeof meta.retryCount === "number" ? meta.retryCount : 0,
              errorCode: typeof meta.errorCode === "string" ? meta.errorCode : null,
              cachePrefixDrift: meta.cachePrefixDrift ?? null,
              createdAt: t.createdAt,
            };
          });
        }

        if (section === "summary" && deps.traceQueries) {
          const health = deps.traceQueries.getHealth();
          const recentErrs = deps.traceQueries.listRecentErrors({ limit: 5 })
            .filter((e) => !activeTraceId || e.traceId !== activeTraceId);
          const stuck = deps.traceQueries.listStuckRunningTraces({
            olderThanMs: 10 * 60_000,
            limit: 5,
            excludeTraceIds: activeTraceId ? [activeTraceId] : [],
          });
          out.traceHealth = {
            ok: health.ok,
            degraded: health.degraded,
            droppedOps: health.droppedOps,
            recentErrorCount: recentErrs.length,
            stuckRunningCount: stuck.length,
          };
        }

        const isTraceQuery = section === "trace" || Boolean(rawTraceId || messageId || taskId || approvalId || errorCode);
        if (isTraceQuery && section !== "audit") {
          if (!deps.traceQueries) {
            out.trace = { available: false, reason: "Trace query service not initialized." };
          } else if (resolvedTraceId) {
            const timeline = deps.traceQueries.getTimeline(resolvedTraceId, { depth: 0, maxSpans: 1 });
            if (!allowed(timeline?.run.sessionId)) throw new Error("Private trace unavailable.");
            const historicalContextSummary = deps.traceQueries.getHistoricalContextSummary(resolvedTraceId);
            if (historicalContextSummary && view !== "acp_summary") {
              out.historicalContextSummary = historicalContextSummary;
            }
            const timelineBudget = view === "raw" ? 200_000 : (historicalContextSummary ? 3_100 : 3_900);
            out.traceTimeline = deps.traceQueries.getCompactTimeline(resolvedTraceId, {
              view,
              depth,
              maxSpans: Math.min(limit * 4, 100),
              maxChars: timelineBudget,
            });
            if (view !== "raw") {
              enforceCompactBudget(out, COMPACT_CHAR_BUDGET);
            }
          } else if (rawTraceId && (rawTraceId === "latest" || rawTraceId === "previous")) {
            out.traceTimeline = null;
          } else {
            out.matchedTraces = deps.traceQueries.findTraces({
              sessionId: explicitSessionId,
              messageId,
              taskId,
              approvalId,
              errorCode,
              since,
              until,
              excludeTraceIds: activeTraceId ? [activeTraceId] : undefined,
              limit,
            });
            if (!messageId && !taskId && !approvalId) {
              const execCache = new Map<string, ReturnType<SideEffectLedger["listExecutions"]>>();
              out.recentErrorSpans = deps.traceQueries
                .listRecentErrors({ code: errorCode, since, limit: Math.min(limit, 15) })
                .filter((e) => !activeTraceId || e.traceId !== activeTraceId)
                .map((s) => {
                  const resolvedMsg = resolveSpanErrorMessage(s, deps, execCache, 200);
                  return {
                    ...s,
                    errorMessage: resolvedMsg,
                  };
                });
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
