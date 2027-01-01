import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { BudgetExceededError, detectInlineSecretPattern, EgressBlockedError, resolveEffectiveDataClass } from "../../kernel/gateway.ts";
import { isPrivateOrLocalIp, type KernelToolGateway } from "../../kernel/tool_gateway.ts";
import type {
  ApprovalRequestRecord, BudgetSummary, ChannelDataScope, ModelConversationItem, ModelToolCall, ModelUsage,
  PersistedToolTraceEntry, RuntimeEvent, SessionRecord, StoredDataClass, StructuredFactCard, ToolDescriptor, ToolExecutionRecord,
} from "../../types.ts";
import { buildTraceCarrier, getCurrentTraceContext, newSpanId, runWithTraceContext } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import { PRIVATE_SCOPE_TOOLS, toolAllowedInSession, traceArguments } from "./context_builder.ts";
import { toolTaskContext, type ToolTurnSource } from "./permission_policy.ts";
import { writeToolReplay } from "../replay/tool_replay_store.ts";
import { parseToolArguments, reserveToolCallId } from "../model_wire/tool_calls.ts";

export const TOOL_OUTPUT_SPILL_THRESHOLD_CHARS = 10_000;
export const MAX_IDENTICAL_TOOL_CALLS_PER_TURN = 2;

export interface ToolRepeatTrackerEntry {
  count: number;
  lastOutputHash: string | null;
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeJson((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

// --- FIFO Reader-Writer Lock for Parallel Safe Tools ---

interface Waiter { shared: boolean; admit: () => void; }

export class ToolRwLock {
  private readonly queue: Waiter[] = [];
  private readers = 0;
  private writer = false;

  public runShared<T>(fn: () => Promise<T>): Promise<T> { return this.run(true, fn); }
  public runExclusive<T>(fn: () => Promise<T>): Promise<T> { return this.run(false, fn); }

  private async run<T>(shared: boolean, fn: () => Promise<T>): Promise<T> {
    await new Promise<void>((admit) => { this.queue.push({ shared, admit }); this.drain(); });
    try { return await fn(); } finally {
      if (shared) this.readers -= 1; else this.writer = false;
      this.drain();
    }
  }

  private drain(): void {
    while (!this.writer && this.queue.length) {
      const next = this.queue[0]!;
      if (!next.shared && this.readers > 0) return;
      this.queue.shift();
      if (next.shared) this.readers += 1; else this.writer = true;
      next.admit();
    }
  }
}

export function canRunToolInParallel(toolName: string, descriptor: ToolDescriptor | null, effectiveMode?: string): boolean {
  return descriptor !== null && descriptor.sideEffect === false && !descriptor.cognitionWrite
    && toolName !== "tool_search" && toolName !== "host_read_file" && toolName !== "browser_read"
    && effectiveMode !== "single_approval" && descriptor.defaultPermission !== "single_approval";
}

// --- Fact Cards, Tool Summaries & Disk Spill ---

export function formatHonestError(err: unknown): string {
  if (err instanceof EgressBlockedError) return `数据出站拦截：${err.message}`;
  if (err instanceof BudgetExceededError) return `预算上限拦截：${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export function summarizeToolStart(toolName: string, args: Record<string, unknown>): string {
  const f = (k: string) => (typeof args[k] === "string" ? args[k] : "");
  switch (toolName) {
    case "browser_read": {
      const reason = f("reason").trim();
      const safeReason = reason && !detectInlineSecretPattern([reason]) ? reason.slice(0, 60) : "";
      const actions: Record<string, string> = {
        navigate: `浏览网页：${URL.parse(f("url"))?.hostname ?? ""}`, extract: "提取网页正文", snapshot: "读取页面快照", screenshot: "截取网页截图",
        tabs: "查看浏览器标签页", hand_off: safeReason ? `交由用户操作浏览器：${safeReason}` : "交由用户操作浏览器", close: "关闭浏览器任务空间",
      };
      return actions[f("action")] ?? "读取浏览器";
    }
    case "browser_act": return f("action") === "resume" ? "恢复浏览器控制" : `网页交互(${f("action")})：${(f("label") || f("selector") || f("pageLabel") || "当前页面").slice(0, 60)}`;
    case "web_search": return `搜索网页：${f("query").slice(0, 60)}`;
    case "web_fetch": return `抓取网页：${f("url").slice(0, 70)}`;
    case "memory_search": return `检索记忆：${f("query").slice(0, 60)}`;
    case "memory_write": return `写入长期记忆(${f("kind")})`;
    case "memory_forget": return `遗忘记忆：${(f("matchText") || f("itemId") || "指定记录").slice(0, 60)}`;
    case "local_fs": return `整理文件：${f("action")} ${f("path")}`;
    case "local_exec": return `本机诊断或命令：${f("diagnostic") || "argv"}`;
    case "local_fs_read": {
      const a = f("action") || "list";
      const target = (f("query") || f("path") || "~").slice(0, 60);
      if (a === "read") return `只读本机文件：${target}`;
      if (a === "find") return `查找本机文件：${target}`;
      if (a === "grep") return `搜索本机内容：${target}`;
      return `浏览本机目录：${target}`;
    }
    case "workspace_read":
    case "workspace_write": return `${toolName === "workspace_read" ? "读取" : "写入"}工作区：${f("path")}`;
    case "work_session": return f("action") === "spawn" ? `派发后台任务：${f("title").slice(0, 60)}` : `管理后台任务(${f("action") || "control"})：${f("workSessionId").slice(0, 24)}`;
    default: return toolName;
  }
}

const toolTracePreview = (text: string, limit: number) => (detectInlineSecretPattern([text]) ? "[redacted secret]" : text.slice(0, limit));

export function spillLargeToolOutputWithMeta(
  dataDir: string,
  _callId: string,
  toolName: string,
  rawOutput: string,
  acl?: { sessionId: string; visibilityKind?: "global" | "project" | "side_chat"; visibilityId?: string },
): { text: string; spillId: string | null } {
  if (rawOutput.length <= TOOL_OUTPUT_SPILL_THRESHOLD_CHARS || toolName === "sandbox_bash" || toolName === "spill_read" || detectInlineSecretPattern([rawOutput])) {
    return { text: rawOutput, spillId: null };
  }
  try {
    const dir = path.join(dataDir, "tool_spills");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const spillId = `spl_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const filePath = path.join(dir, `${spillId}.txt`);
    const metaPath = path.join(dir, `${spillId}.meta.json`);
    const totalLines = rawOutput.split(/\r?\n/).length;
    fs.writeFileSync(filePath, rawOutput, { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(metaPath, JSON.stringify({
      spillId,
      sessionId: acl?.sessionId ?? "",
      visibilityKind: acl?.visibilityKind ?? "global",
      visibilityId: acl?.visibilityId ?? "",
      toolName,
      totalChars: rawOutput.length,
      totalLines,
      createdAt: new Date().toISOString(),
    }), { encoding: "utf8", mode: 0o600 });
    // U01: NEVER expose host absolute paths; emit head+tail preview + opaque spillId handle!
    return {
      spillId,
      text: `${rawOutput.slice(0, 4_000)}\n\n[... 已省略中间 ${rawOutput.length - 5_200} 字符；完整输出（共 ${rawOutput.length} 字符，${totalLines} 行）已无损落盘至句柄 spillId="${spillId}"，请按需调用 spill_read(spillId="${spillId}", offset=4000, maxChars=4000) 分段查看 ...]\n\n${rawOutput.slice(-1_200)}`,
    };
  } catch {
    return { text: rawOutput, spillId: null };
  }
}

export function spillLargeToolOutput(
  dataDir: string,
  callId: string,
  toolName: string,
  rawOutput: string,
  acl?: { sessionId: string; visibilityKind?: "global" | "project" | "side_chat"; visibilityId?: string },
): string {
  return spillLargeToolOutputWithMeta(dataDir, callId, toolName, rawOutput, acl).text;
}

export function buildToolFactCard(executions: readonly ToolExecutionRecord[]): StructuredFactCard | undefined {
  if (executions.length === 0) return undefined;
  let succeededCount = 0, failedCount = 0, pendingCount = 0, unknownCount = 0;
  const items = executions.map((ex) => {
    if (ex.status === "completed") succeededCount += 1;
    else if (ex.status === "awaiting_approval" || ex.status === "pending" || ex.status === "planned" || ex.status === "approved") pendingCount += 1;
    else if (ex.status === "unknown") unknownCount += 1;
    else failedCount += 1;
    const browser = ex.toolName === "browser_read" || ex.toolName === "browser_act";
    const resultObj = ex.result && typeof ex.result === "object" ? (ex.result as Record<string, unknown>) : null;
    const screenshot = typeof resultObj?.screenshotWorkspacePath === "string" ? resultObj.screenshotWorkspacePath : undefined;
    const handOffReason = ex.toolName === "browser_read" && resultObj?.handedOff === true && typeof resultObj?.reason === "string" && resultObj.reason.trim()
      ? `交由用户接管：${resultObj.reason.trim().slice(0, 140)}`
      : undefined;
    const detail = ex.errorText ?? (browser ? screenshot ?? handOffReason ?? summarizeToolStart(ex.toolName, ex.args) : undefined);
    return { label: ex.toolName, status: ex.status, detail, sideEffect: ex.sideEffect };
  });
  const status: StructuredFactCard["status"] = unknownCount > 0 ? "unknown"
    : pendingCount > 0 ? "awaiting_approval" : failedCount > 0 && succeededCount > 0 ? "partial" : failedCount > 0 ? "failed" : "completed";
  return { kind: "tool_batch", title: `工具执行事实摘要（共 ${executions.length} 项）`, status, succeededCount, failedCount, pendingCount, unknownCount, items };
}

function formatSafeDisplayUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === "about:blank" || trimmed === "[local_or_internal_url]") return null;
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) return null;
  const host = parsed.hostname.replace(/^\[|\]$|\.$/g, "").toLowerCase();
  const local = isIP(host)
    ? isPrivateOrLocalIp(host)
    : !host.includes(".") || /\.(localhost|local|internal)$/.test(host) || host === "localhost.localdomain";
  if (local) return null;
  // Strip query string and fragment so share/session/OAuth tokens are never echoed into user chat history.
  return `${parsed.origin}${parsed.pathname}`;
}

const PREVIEW_LIMIT = 1_500;

function browserReceipt(ex: ToolExecutionRecord, action: unknown, outputChars: number): string {
  const result = (ex.result ?? {}) as Record<string, unknown>;
  const safeField = (value: unknown, limit: number) => {
    if (typeof value !== "string" || detectInlineSecretPattern([value])) return;
    return value.replace(/\p{Cc}/gu, " ").trim().slice(0, limit).toWellFormed() || undefined;
  };
  const url = formatSafeDisplayUrl(result.url);
  const body = action === "snapshot" || !result.text ? result.snapshot : result.text;
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const returnedChars = count(result.returnedChars) ?? (typeof body === "string" ? body.length : outputChars);
  const success = ex.status === "completed";
  const note = success
    ? `原轮已成功向模型返回内容（${returnedChars} 字符）。仅历史预览省略正文，不代表原轮读取失败或未读。可重新 extract 或 snapshot 核对。`
    : `原轮工具状态为 ${ex.status}，仅历史预览省略了返回详情。`;
  return JSON.stringify({
    _untrusted_data: true, status: ex.status, action: safeField(action, 32),
    previewOmitted: true, omittedFromHistoryReplayOnly: true,
    pageLabel: safeField(result.pageLabel, 40),
    url: url && url.length <= 500 && !detectInlineSecretPattern([url]) ? url : undefined,
    title: safeField(result.title, 120), returnedChars,
    totalChars: count(result.totalChars),
    hasMore: typeof result.hasMore === "boolean" ? result.hasMore : undefined, note,
  });
}

function outputReceipt(text: string, spillId: string | null): string {
  const safe = text.toWellFormed();
  if (detectInlineSecretPattern([safe])) return "[redacted secret]";
  if (safe.length <= PREVIEW_LIMIT) return safe;
  const suffix = spillId
    ? `\n[原输出共 ${safe.length} 字符，原轮已返回头尾和句柄。可用 spill_read 分段核对，spillId="${spillId}"]`
    : `\n[原轮已向模型完整返回 ${safe.length} 字符，仅历史预览截断，不代表原轮返回缺失。]`;
  return safe.slice(0, PREVIEW_LIMIT - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix;
}

export function formatBrowserHandOffNotice(
  executions: readonly ToolExecutionRecord[],
  existingText?: string,
): string {
  const handOffExec = [...executions].reverse().find(
    (e) => e.toolName === "browser_read" && e.status === "completed" && (e.result as { handedOff?: boolean })?.handedOff === true,
  );
  const handOffResult = handOffExec?.result && typeof handOffExec.result === "object"
    ? (handOffExec.result as Record<string, unknown>)
    : null;
  const rawResultReason = typeof handOffResult?.reason === "string" ? handOffResult.reason.trim() : "";
  const rawArgReason = typeof handOffExec?.args.reason === "string" ? handOffExec.args.reason.trim() : "";
  const safeArgReason = rawArgReason && !detectInlineSecretPattern([rawArgReason]) ? rawArgReason.slice(0, 300) : "";
  const reason = rawResultReason || safeArgReason || "当前页面需要你手动完成登录、验证码、二次验证或支付等操作。";

  const adapter = typeof handOffResult?.adapter === "string" ? handOffResult.adapter : "";
  const browserLabel = adapter === "ego_lite" ? " Mac 上的 ego lite 浏览器" : "浏览器";

  let rawTitle = typeof handOffResult?.title === "string" ? handOffResult.title.trim() : "";
  let displayUrl = formatSafeDisplayUrl(handOffResult?.url);
  if (!rawTitle || !displayUrl) {
    for (let i = executions.length - 1; i >= 0; i -= 1) {
      const ex = executions[i]!;
      if (ex.status !== "completed" || (ex.toolName !== "browser_read" && ex.toolName !== "browser_act")) continue;
      const res = ex.result && typeof ex.result === "object" ? (ex.result as Record<string, unknown>) : null;
      if (!res) continue;
      if (!rawTitle && typeof res.title === "string" && res.title.trim()) rawTitle = res.title.trim();
      if (!displayUrl) displayUrl = formatSafeDisplayUrl(res.url);
      if (rawTitle && displayUrl) break;
    }
  }
  const safeTitle = rawTitle && rawTitle !== "[local_or_internal_tab]" && !detectInlineSecretPattern([rawTitle])
    ? rawTitle.slice(0, 140)
    : "";
  const pageSummary = safeTitle && displayUrl
    ? `${safeTitle}（${displayUrl}）`
    : safeTitle || displayUrl || "";

  const normalizedExisting = existingText?.trim() ?? "";
  if (normalizedExisting && normalizedExisting.includes(reason)) {
    const pagePart = pageSummary ? `（当前页面：${pageSummary}）` : "";
    return `已暂停自动操作，并将${browserLabel}交给你接管${pagePart}。完成后直接在这里告诉我「好了 / 继续」，我会接手继续处理。`;
  }

  const lines = [
    `已暂停自动操作，并将${browserLabel}交给你接管：`,
    "",
    `- **原因**：${reason}`,
    ...(pageSummary ? [`- **当前页面**：${pageSummary}`] : []),
    "",
    "完成后直接在这里告诉我「好了 / 继续」，我会接手继续帮你查看和处理。",
  ];
  return lines.join("\n");
}

// --- Batch Tool Dispatch ---

type ToolCallItem = Extract<ModelConversationItem, { type: "function_call" }>;
type ToolOutputItem = Extract<ModelConversationItem, { type: "function_call_output" }>;
type ToolAdmission = "parallel" | "exclusive";

interface ToolBatchResult {
  admission: ToolAdmission; call: ToolCallItem; output?: ToolOutputItem;
  trace?: PersistedToolTraceEntry; execution?: ToolExecutionRecord; approval?: ApprovalRequestRecord;
}

export async function executeToolBatch(params: {
  turnSource?: ToolTurnSource;
  interactive?: boolean;
  db: KernelDatabase; toolGateway: KernelToolGateway; rwLock: ToolRwLock; session: SessionRecord;
  assistantMessageId: string; userDataClass: StoredDataClass; contextDataClasses: readonly StoredDataClass[];
  responseDataClass: StoredDataClass; scope: ChannelDataScope; pendingCalls: readonly ModelToolCall[];
  usedCallIds: Set<string>; stepIndex: number; effectiveMaxSteps: number; startedAt: number;
  aggregateUsage: ModelUsage; getBudgetSummary?: () => BudgetSummary; signal: AbortSignal;
  emit: (event: RuntimeEvent) => void; items: ModelConversationItem[];
  executedTools: ToolExecutionRecord[]; turnApprovals: ApprovalRequestRecord[]; turnToolTrace: PersistedToolTraceEntry[];
  traceStore?: TraceStore; traceId?: string; parentSpanId?: string;
  assistantStepText?: string; stepTextEnd?: number; toolCallRepeatCounts?: Map<string, ToolRepeatTrackerEntry>;
}): Promise<void> {
  const { db, toolGateway, rwLock, session, assistantMessageId, scope, responseDataClass, signal, emit, traceStore } = params;
  const activeTrace = getCurrentTraceContext();
  const traceId = params.traceId ?? activeTrace?.traceId ?? null;
  const parentSpanId = params.parentSpanId ?? activeTrace?.spanId ?? null;
  if (!resolveSideChatCapabilities(session).allowTools) throw new Error("Tools disabled in this conversation.");
  const initialCount = params.executedTools.length;
  const batchFailure: { error?: unknown; failed: boolean } = { failed: false };
  const batchRepeatSeen = new Map<string, number>();

  let batchHaltedReason: string | null = null;
  const plannedCalls = params.pendingCalls.map((call) => {
    const callId = reserveToolCallId(call.callId, params.usedCallIds);
    const resolvedName = toolGateway.resolveToolName(call.name);
    const descriptor = toolGateway.getDescriptor(resolvedName);
    const permission = descriptor && toolGateway.policy.resolveEffectivePermission(descriptor).mode;
    const admission: ToolAdmission = permission !== "scoped" && canRunToolInParallel(resolvedName, descriptor, permission ?? undefined) ? "parallel" : "exclusive";
    return { call, callId, resolvedName, admission };
  });

  const runSingle = async (entry: (typeof plannedCalls)[number]): Promise<ToolBatchResult | null> => {
    const { call, callId, resolvedName, admission } = entry;
    if (signal.aborted || batchFailure.failed) return null;
    const rawArgumentsJson = typeof call.argumentsJson === "string" ? call.argumentsJson : "";
    const rawTrimmed = rawArgumentsJson.trim();
    const parsedMaybe = parseToolArguments(rawArgumentsJson);
    const malformedArgs = rawTrimmed.length > 0 && parsedMaybe === undefined;
    const parsedArgs = parsedMaybe ?? {};
    const argumentsJson = JSON.stringify(parsedArgs);
    const canonicalArgsJson = malformedArgs ? rawTrimmed : JSON.stringify(canonicalizeJson(parsedArgs));
    const argsHash = createHash("sha256").update(canonicalArgsJson, "utf8").digest("hex").slice(0, 16);
    const traceVendorExtra = call.vendorExtra && !detectInlineSecretPattern([JSON.stringify(call.vendorExtra)]) ? call.vendorExtra : undefined;
    const callItem: ToolCallItem = { ...call, type: "function_call", callId, argumentsJson, dataClass: responseDataClass };
    const res: ToolBatchResult = { call: callItem, admission };
    const activity = { sessionId: session.id, messageId: assistantMessageId, callId: call.callId, toolName: call.name };
    const rawOrCanonicalForTrace = malformedArgs ? rawTrimmed : argumentsJson;
    const traceCall = { callId: call.callId, toolName: call.name, argsPreview: toolTracePreview(rawOrCanonicalForTrace, 240), argumentsJson: traceArguments(rawOrCanonicalForTrace), vendorExtra: traceVendorExtra, admission };
    const setOutput = (output: string) => { res.output = { type: "function_call_output", callId, output, dataClass: callItem.dataClass }; };
    const toolStartedMs = Date.now();
    const toolSpanId = traceStore && traceId ? newSpanId() : null;
    if (traceStore && traceId && toolSpanId) {
      traceStore.startSpan({
        spanId: toolSpanId,
        traceId,
        parentSpanId,
        kind: "tool",
        name: `tool.${resolvedName}`,
        status: "running",
        sessionId: session.id,
        messageId: assistantMessageId,
        taskId: session.kind === "work" ? session.id : null,
        taskRevision: session.kind === "work" ? (session.taskRevision ?? 1) : null,
        summary: {
          toolName: call.name,
          resolvedName,
          callId: call.callId,
          stepIndex: params.stepIndex,
          admission,
          argsHash,
          argsSummary: toolTracePreview(argumentsJson, 240),
        },
      });
    }
    const finishToolSpan = (
      status: "ok" | "error" | "skipped",
      patch: Record<string, unknown>,
      errorCode?: string | null,
      errorClass?: string | null,
    ) => {
      if (!traceStore || !traceId || !toolSpanId) return;
      traceStore.finishSpan({
        spanId: toolSpanId,
        traceId,
        status,
        errorCode: errorCode ?? null,
        errorClass: errorClass ?? null,
        summaryPatch: { ...patch, durationMs: Math.max(0, Date.now() - toolStartedMs) },
      });
    };

    const runBody = async (): Promise<ToolBatchResult | null> => {
      try {
        // C01: Once any earlier call in the batch triggers approval, handoff, or unknown, close remaining permissions & return paired skipped output!
        if (batchHaltedReason) {
          res.trace = { ...traceCall, status: "skipped", dataClass: responseDataClass, outputPreview: batchHaltedReason };
          setOutput(JSON.stringify({ skipped: true, reason: batchHaltedReason }));
          finishToolSpan("skipped", { status: "skipped", reason: batchHaltedReason });
          return res;
        }
        const scopeBlocked = scope === "public_only" && (PRIVATE_SCOPE_TOOLS.has(call.name) || PRIVATE_SCOPE_TOOLS.has(resolvedName));
        if (scopeBlocked || !toolAllowedInSession(resolvedName, session.kind)) {
          const reason = scopeBlocked ? "Tool unavailable in public-only scope." : "Tool unavailable in this session.";
          setOutput(reason);
          finishToolSpan("skipped", { status: "blocked", reason, permissionSource: scopeBlocked ? "public_only_scope" : "session_kind" });
          return res;
        }
        if (malformedArgs) {
          const detail = "工具调用参数不是合法的 JSON 对象（可能被截断或格式损坏），本次工具未执行。";
          const rawPreview = toolTracePreview(rawTrimmed, 200);
          res.trace = { ...traceCall, status: "failed", dataClass: responseDataClass, errorText: detail };
          emit({ type: "tool.completed", ...activity, status: "failed", detail });
          setOutput(JSON.stringify({
            error: "invalid_tool_arguments_json",
            tool: call.name,
            message: `${detail}请重新生成完整、合法的 JSON 对象参数后再调用。`,
            rawPreview,
          }));
          finishToolSpan("error", { status: "failed", reason: "invalid_tool_arguments_json", errorText: detail }, "tool.invalid_arguments_json", "SyntaxError");
          return res;
        }
        const repeatKey = `${resolvedName}:${argsHash}`;
        const prevRepeat = params.toolCallRepeatCounts?.get(repeatKey);
        const batchSeen = (batchRepeatSeen.get(repeatKey) ?? 0) + 1;
        batchRepeatSeen.set(repeatKey, batchSeen);
        const projectedRepeatCount = (prevRepeat?.count ?? 0) + batchSeen;
        if (params.toolCallRepeatCounts && projectedRepeatCount > MAX_IDENTICAL_TOOL_CALLS_PER_TURN) {
          const detail = `检测到同一工具 ${resolvedName} 使用完全相同参数连续无进展重复调用第 ${projectedRepeatCount} 次，已拦截以避免死循环。`;
          res.trace = { ...traceCall, status: "failed", dataClass: responseDataClass, errorText: detail };
          emit({ type: "tool.completed", ...activity, status: "failed", detail });
          setOutput(JSON.stringify({
            error: "tool_loop_detected",
            tool: resolvedName,
            repeatCount: projectedRepeatCount,
            message: `${detail}请更换参数/策略、改用其他工具，或直接向用户如实说明当前已获取的信息与限制。`,
          }));
          finishToolSpan("error", { status: "failed", reason: "tool_loop_detected", repeatCount: projectedRepeatCount, errorText: detail }, "tool.loop_detected", "ToolLoopGuard");
          return res;
        }
        emit({ type: "tool.started", ...activity, summary: summarizeToolStart(call.name, parsedArgs) });
        const isInteractive = params.interactive ?? (session.kind === "bot");
        const outcome = await toolTaskContext.run(Object.freeze({
          ...params.turnSource,
          sessionId: session.id, interaction: isInteractive ? "foreground" : "background",
          authorization: scope === "full_trust" && (isInteractive || session.parentSessionId) ? "task" : "none",
        }), () => toolGateway.invoke(call.name, parsedArgs, {
          sessionId: session.id, messageId: assistantMessageId, channel: session.channel,
          contextDataClasses: [params.userDataClass, ...params.contextDataClasses], channelDataScope: scope,
        }));
        const ex = outcome.execution;
        if (params.toolCallRepeatCounts) {
          const outputHash = createHash("sha256")
            .update(`${ex.status}:${ex.errorText ?? ""}:${outcome.outputText}`, "utf8")
            .digest("hex")
            .slice(0, 16);
          const curEntry = params.toolCallRepeatCounts.get(repeatKey);
          const nextEntry: ToolRepeatTrackerEntry = curEntry && curEntry.lastOutputHash === outputHash
            ? { count: curEntry.count + 1, lastOutputHash: outputHash }
            : { count: 1, lastOutputHash: outputHash };
          if (ex.sideEffect && ex.status === "completed") {
            params.toolCallRepeatCounts.clear();
          }
          params.toolCallRepeatCounts.set(repeatKey, nextEntry);
        }
        res.execution = ex;
        res.approval = outcome.approval;
        if (traceStore && traceId && toolSpanId) {
          if (ex.operationId) traceStore.addRef(traceId, toolSpanId, "operation", ex.operationId);
          if (outcome.approval) {
            const carrier = buildTraceCarrier({ traceId, originSpanId: toolSpanId, rootKind: activeTrace?.rootKind ?? "user_turn" });
            toolGateway.ledger.updateApprovalDetails(outcome.approval.id, { ...outcome.approval.details, _trace: carrier });
            traceStore.addRef(traceId, toolSpanId, "approval", outcome.approval.id);
          }
        }
        const browser = resolvedName === "browser_read" || resolvedName === "browser_act";
        const handedOff = browser && Boolean((ex.result as { handedOff?: boolean } | null)?.handedOff);
        if (outcome.approval || ex.status === "awaiting_approval" || ex.status === "unknown" || handedOff) {
          batchHaltedReason = handedOff
            ? "浏览器操作已交由用户接管，本批后续工具未执行。"
            : ex.status === "unknown"
              ? "前置外部操作结果未核实（unknown），本批后续工具已截停。"
              : "前置工具等待用户审批，本批后续工具未执行。";
        }
        const traceClass = resolveEffectiveDataClass([responseDataClass, ex.dataClass]) as StoredDataClass;
        res.trace = {
          ...traceCall, status: ex.status, dataClass: traceClass,
          ...(resolvedName === "workspace_write" && ex.status === "completed" && parsedArgs.action !== "delete" && typeof parsedArgs.path === "string"
            ? { workspacePath: toolTracePreview(parsedArgs.path, 1024) } : {}),
          errorText: ex.errorText ? toolTracePreview(ex.errorText, 400) : undefined, approvalId: outcome.approval?.id,
        };
        emit({ type: "tool.completed", ...activity, status: ex.status, detail: ex.errorText ?? outcome.approval?.title, approval: outcome.approval });
        const hide = scope === "public_only" && traceClass !== "public";
        if (!hide) callItem.dataClass = traceClass;
        const spillAcl = {
          sessionId: session.id,
          visibilityKind: (session.channel === "web_sidechat" ? "side_chat" : session.projectId ? "project" : "global") as "global" | "project" | "side_chat",
          visibilityId: session.channel === "web_sidechat" ? session.id : (session.projectId ?? ""),
        };
        const spilled = hide
          ? { text: "Tool result unavailable in public-only scope.", spillId: null }
          : spillLargeToolOutputWithMeta(db.dataDir, callId, resolvedName, outcome.outputText, spillAcl);
        if (spilled.spillId && traceStore && traceId && toolSpanId) {
          traceStore.addRef(traceId, toolSpanId, "tool_spill", spilled.spillId);
        }
        res.trace.outputPreview = browser && !hide && outcome.outputText.length > PREVIEW_LIMIT
          ? browserReceipt(ex, parsedArgs.action, outcome.outputText.length)
          : outputReceipt(hide ? spilled.text : outcome.outputText, spilled.spillId);
        setOutput(spilled.text.toWellFormed());
        const spanStatus = ex.status === "failed" || ex.status === "rejected" || ex.status === "unknown" ? "error" : "ok";
        finishToolSpan(
          spanStatus,
          {
            executionId: ex.id,
            operationId: ex.operationId ?? ex.idempotencyKey ?? null,
            approvalId: outcome.approval?.id ?? null,
            status: ex.status,
            executionState: ex.executionState ?? null,
            approvalState: ex.approvalState ?? null,
            permissionMode: outcome.effectiveMode ?? ex.permissionMode,
            permissionSource: outcome.permissionSource ?? null,
            sideEffect: ex.sideEffect,
            untrustedOutput: outcome.untrustedOutput,
            dataClass: traceClass,
            spillId: spilled.spillId,
            outputChars: outcome.outputText.length,
            errorText: ex.errorText ? toolTracePreview(ex.errorText, 300) : null,
          },
          spanStatus === "error" ? `tool.${ex.status}` : null,
          spanStatus === "error" ? "ToolExecutionStatus" : null,
        );
        return res;
      } catch (error) {
        if (!batchFailure.failed) Object.assign(batchFailure, { error, failed: true });
        const detail = formatHonestError(error);
        res.trace = { ...traceCall, status: "failed", dataClass: responseDataClass, errorText: toolTracePreview(detail, 400) };
        emit({ type: "tool.completed", ...activity, status: "failed", detail });
        finishToolSpan("error", { status: "failed", errorText: toolTracePreview(detail, 300) }, "tool.exception", error instanceof Error ? error.name : "Error");
        return res;
      }
    };

    if (traceId && toolSpanId) {
      return runWithTraceContext({ traceId, spanId: toolSpanId, rootKind: activeTrace?.rootKind ?? "user_turn", clientRequestId: activeTrace?.clientRequestId }, runBody);
    }
    return runBody();
  };

  // Consecutive pure read-only calls overlap in parallel (FIFO reader-writer lock), while exclusive / approval / side-effect
  // calls run serially so C01 short-circuits any remaining calls in the batch after awaiting_approval / unknown / hand_off.
  const results: Array<ToolBatchResult | null> = [];
  for (let i = 0; i < plannedCalls.length; ) {
    if (plannedCalls[i]!.admission === "parallel") {
      const parallelRun: typeof plannedCalls = [];
      while (i < plannedCalls.length && plannedCalls[i]!.admission === "parallel") {
        parallelRun.push(plannedCalls[i]!);
        i += 1;
      }
      results.push(...await Promise.all(parallelRun.map((entry) => rwLock.runShared(() => runSingle(entry)))));
    } else {
      const entry = plannedCalls[i]!;
      i += 1;
      results.push(await rwLock.runExclusive(() => runSingle(entry)));
    }
  }

  const stepCalls: ToolCallItem[] = [], stepOutputs: ToolOutputItem[] = [];
  const admissions: Array<{ toolName: string; admission: ToolAdmission }> = [];
  for (const r of results) {
    if (!r) continue;
    stepCalls.push(r.call);
    if (r.output) stepOutputs.push(r.output);
    if (r.trace) params.turnToolTrace.push(r.trace);
    if (r.execution) params.executedTools.push(r.execution);
    if (r.approval) { params.turnApprovals.push(r.approval); emit({ type: "inbox.updated", approvalId: r.approval.id, botId: session.botId }); }
    admissions.push({ toolName: r.call.name, admission: r.admission });
    db.appendAuditEvent({ eventType: "tool.admitted", sessionId: session.id, actor: "agent", dataClass: "public", payload: { messageId: assistantMessageId, stepIndex: params.stepIndex, toolName: r.call.name, admission: r.admission } });
  }
  db.mergeTurnTraceStepMetadata(assistantMessageId, params.stepIndex, { toolAdmissions: admissions });
  if (batchFailure.failed) throw batchFailure.error;
  signal.throwIfAborted();

  if (params.assistantStepText?.trim()) {
    params.items.push({
      type: "message",
      role: "assistant",
      content: params.assistantStepText,
      dataClass: responseDataClass,
      messageId: assistantMessageId,
    });
  }
  params.items.push(...stepCalls, ...stepOutputs);
  const last = params.items.at(-1);
  if (params.executedTools.length > initialCount && last?.type === "function_call_output") {
    const { inputTokens, cachedTokens, outputTokens, estimatedCostUsd } = params.aggregateUsage;
    const cachedPct = inputTokens ? Math.round(100 * cachedTokens / inputTokens) : 0;
    const budget = params.getBudgetSummary?.();
    const budgetPart = budget
      ? (budget.unlimited ? ` | spent $${budget.settledUsd.toFixed(2)}` : ` | daily left $${budget.remainingUsd.toFixed(2)}`)
      : "";
    const meter = `[meter] step ${params.stepIndex}/${params.effectiveMaxSteps} | in ${inputTokens} (cached ${cachedPct}%) out ${outputTokens} | cost $${estimatedCostUsd.toFixed(4)}${budgetPart} | ${((Date.now() - params.startedAt) / 1000).toFixed(1)}s`;
    const name = stepCalls.find(c => c.callId === last.callId)?.name;
    if ((name === "browser_read" || name === "browser_act") && last.output.startsWith("{")) {
      try { last.output = JSON.stringify({ ...JSON.parse(last.output), _meter: meter }); }
      catch { last.output += `\n${meter}`; }
    } else last.output += `\n${meter}`;
  }

  // Finalize only admitted outputs, after the last wire mutation (including the step meter).
  const first = results.find((r) => r?.trace)?.trace;
  if (first && params.assistantStepText?.trim() && params.stepTextEnd !== undefined) {
    first.stepTextRange = [params.stepTextEnd - params.assistantStepText.length, params.stepTextEnd];
  }
  for (const result of results) {
    if (!result?.trace || !result.output) continue;
    const { trace, output } = result;
    if (stepCalls.length > 1) trace.batchStep = params.stepIndex;
    const wire = output.output;
    trace.outputChars = wire.length;
    if (wire === trace.outputPreview || (scope === "public_only" && trace.dataClass !== "public")) continue;
    trace.replayId = writeToolReplay(db.dataDir, {
      sessionId: session.id, messageId: assistantMessageId, callId: trace.callId,
      toolName: trace.toolName, dataClass: trace.dataClass ?? responseDataClass,
    }, wire);
  }
}
