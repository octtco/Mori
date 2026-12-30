import type { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { AuditEventRecord } from "../../types.ts";
import { formatLocalTimestamp } from "../core/rolling_context.ts";
import type { TraceHealthSnapshot, TraceStore } from "./trace_store.ts";

export interface TraceRunRow {
  traceId: string;
  fingerprintId: string | null;
  rootKind: string;
  rootAt: string;
  lastAt: string;
  status: string;
  clientRequestId: string | null;
  sessionId: string | null;
  messageId: string | null;
  taskId: string | null;
  taskRevision: number | null;
  redactionVersion: number;
  schemaVersion: number;
}

export interface TraceSpanRow {
  spanId: string;
  traceId: string;
  parentSpanId: string | null;
  eventSeq: number;
  kind: string;
  name: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  sessionId: string | null;
  messageId: string | null;
  taskId: string | null;
  taskRevision: number | null;
  attemptId: string | null;
  operationId: string | null;
  approvalId: string | null;
  learningEventId: string | null;
  errorCode: string | null;
  errorClass: string | null;
  summary: Record<string, unknown>;
}

export interface TraceLinkRow {
  fromTraceId: string;
  toTraceId: string;
  fromSpanId: string | null;
  toSpanId: string | null;
  relation: string;
  createdAt: string;
  metadata: Record<string, unknown>;
}

export interface TraceBlobMetaRow {
  blobHash: string;
  spanId: string;
  role: string;
  kind: string;
  sizeBytes: number;
  dataClass: string;
  redactionVersion: number;
  createdAt: string;
  expiresAt: string;
  tombstoned: boolean;
  payload?: unknown;
}

export interface FingerprintSummaryRow {
  fingerprintId: string;
  gitSha: string;
  dirtyTree: boolean;
  appVersion: string;
  bunVersion: string;
  schemaVersion: string;
  redactionVersion: number;
  modelSlots: Record<string, unknown>;
  acpAgents: Record<string, unknown>;
  createdAt: string;
  runCount: number;
}

export interface LinkedTraceSummaryRow {
  depth: number;
  direction: "outgoing" | "incoming";
  relation: string;
  run: TraceRunRow;
  spanCount: number;
  errorCount?: number;
  lastErrorCode?: string | null;
  durationMs?: number | null;
}

export interface TraceTimelineResult {
  run: TraceRunRow;
  fingerprint: FingerprintSummaryRow | null;
  spans: TraceSpanRow[];
  refs: Array<{ spanId: string; refType: string; refId: string }>;
  blobs: TraceBlobMetaRow[];
  links: { outgoing: TraceLinkRow[]; incoming: TraceLinkRow[] };
  linkedTraces: LinkedTraceSummaryRow[];
  auditEvents: AuditEventRecord[];
  truncatedSpans: boolean;
}

export type TraceViewMode = "summary" | "context_diff" | "acp_summary" | "raw";

export interface AcpFramesDigest {
  agentId: string | null;
  workSessionId: string | null;
  attemptId: string | null;
  mode: string | null;
  status: string | null;
  stopReason: string | null;
  exitCode: number | null;
  waitReason: string | null;
  frameCount: number;
  validLineCount: number;
  toolCount: number;
  failedToolCount: number;
  toolCalls: Array<{ toolCallId: string; name: string; status: string | null; error?: string }>;
  permissionRequests: Array<{ toolName: string; decision: string | null; at: string | null }>;
  stderrSummary: string | null;
  error: string | null;
  worktree?: { isolated: boolean; changedFilesCount: number; diffStatPreview?: string } | null;
}

export interface StuckRunningTraceRow {
  traceId: string;
  rootKind: string;
  sessionId: string | null;
  messageId: string | null;
  taskId: string | null;
  rootAt: string;
  lastAt: string;
  ageMs: number;
  activeInMemory: boolean;
  openSpanKind: string | null;
  openSpanName: string | null;
}

export interface CacheLaneBreakdown {
  calls: number;
  inputTokens: number;
  cachedTokens: number;
  hitPct: number;
}

export interface CacheHealthSummary {
  windowHours: number;
  totalCalls: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  overallHitPct: number;
  zeroCacheCalls: number;
  byLane: Record<string, CacheLaneBreakdown>;
  recentZeroCacheTraceIds: string[];
}

export type LikelyCauseCategory =
  | "config_error"
  | "expected_human_wait"
  | "cache_miss"
  | "provider_transient"
  | "process_restart"
  | "runtime_bug";

export interface DiagnosticLikelyCause {
  category: LikelyCauseCategory;
  confidence: "high" | "medium";
  summary: string;
  evidenceTraceIds: string[];
  suggestion: string;
}

export interface ActiveWorkBriefItem {
  workSessionId: string;
  title: string;
  status: string;
  pauseReason: string | null;
  waitingForApproval: boolean;
  latestAttemptStatus: string | null;
  latestAttemptError: string | null;
}

export interface PendingApprovalBriefItem {
  id: string;
  kind: string;
  title: string;
  sessionId: string;
  taskId: string | null;
  createdAt: string;
  expiresAt: string | null;
}

export interface DiagnosticRunBrief {
  traceId: string;
  rootKind: string;
  status: string;
  rootAt: string;
  durationMs: number | null;
  errorCode: string | null;
  model: string | null;
  inputTokens: number;
  cachedTokens: number;
  cacheHitPct: number | null;
  outputTokens: number;
  toolSummary: string[];
  acpSummary?: {
    agent: string | null;
    status: string | null;
    waitReason: string | null;
    toolCount: number;
    failedToolCount: number;
    exitCode: number | null;
  };
  linkedTraces: Array<{
    depth: number;
    relation: string;
    traceId: string;
    rootKind: string;
    status: string;
    errorCode: string | null;
  }>;
}

export interface DiagnosticBriefResult {
  scope: {
    sessionId: string | null;
    excludedActiveTraceId: string | null;
    windowHours: number;
    generatedAt: string;
  };
  recentRuns: DiagnosticRunBrief[];
  recentErrors: Array<{
    source: "trace" | "stuck_running" | "audit";
    traceId: string | null;
    at: string;
    code: string;
    kind: string;
    message: string;
  }>;
  activeOrWaitingWork: ActiveWorkBriefItem[];
  pendingApprovals: PendingApprovalBriefItem[];
  cacheHealth: CacheHealthSummary;
  traceHealth: {
    ok: boolean;
    degraded: boolean;
    reason: string | null;
    droppedOps: number;
    spoolFiles: number;
    stuckRunningCount: number;
  };
  likelyCauses: DiagnosticLikelyCause[];
  truncated?: boolean;
}

export interface FingerprintMetrics {
  fingerprintId: string;
  gitSha: string;
  dirtyTree: boolean;
  runCount: number;
  errorRunCount: number;
  modelSpanCount: number;
  modelErrorCount: number;
  modelErrorRate: number;
  retrySpanCount: number;
  retryRate: number;
  truncatedCount: number;
  truncationRate: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  cacheHitRate: number;
  avgInputTokens: number;
  avgOutputTokens: number;
  avgCostUsd: number;
  errorCodeBreakdown: Record<string, number>;
}

export interface FingerprintCompareReport {
  from: FingerprintMetrics;
  to: FingerprintMetrics;
  delta: {
    modelErrorRateDelta: number;
    retryRateDelta: number;
    truncationRateDelta: number;
    ttftP50MsDelta: number | null;
    ttftP95MsDelta: number | null;
    cacheHitRateDelta: number;
    avgInputTokensDelta: number;
    avgOutputTokensDelta: number;
    avgCostUsdDelta: number;
  };
}

type RawRow = Record<string, unknown>;

function parseJsonObj(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const p = JSON.parse(raw);
    return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function mapRun(r: RawRow): TraceRunRow {
  return {
    traceId: String(r.trace_id),
    fingerprintId: r.fingerprint_id == null ? null : String(r.fingerprint_id),
    rootKind: String(r.root_kind),
    rootAt: String(r.root_at),
    lastAt: String(r.last_at),
    status: String(r.status),
    clientRequestId: r.client_request_id == null ? null : String(r.client_request_id),
    sessionId: r.session_id == null ? null : String(r.session_id),
    messageId: r.message_id == null ? null : String(r.message_id),
    taskId: r.task_id == null ? null : String(r.task_id),
    taskRevision: r.task_revision == null ? null : Number(r.task_revision),
    redactionVersion: Number(r.redaction_version ?? 1),
    schemaVersion: Number(r.schema_version ?? 1),
  };
}

function mapSpan(r: RawRow): TraceSpanRow {
  const startedAt = String(r.started_at);
  const endedAt = r.ended_at == null ? null : String(r.ended_at);
  const sMs = Date.parse(startedAt);
  const eMs = endedAt ? Date.parse(endedAt) : NaN;
  const durationMs = Number.isFinite(sMs) && Number.isFinite(eMs) ? Math.max(0, eMs - sMs) : null;
  return {
    spanId: String(r.span_id),
    traceId: String(r.trace_id),
    parentSpanId: r.parent_span_id == null ? null : String(r.parent_span_id),
    eventSeq: Number(r.event_seq ?? 0),
    kind: String(r.kind),
    name: String(r.name),
    status: String(r.status),
    startedAt,
    endedAt,
    durationMs,
    sessionId: r.session_id == null ? null : String(r.session_id),
    messageId: r.message_id == null ? null : String(r.message_id),
    taskId: r.task_id == null ? null : String(r.task_id),
    taskRevision: r.task_revision == null ? null : Number(r.task_revision),
    attemptId: r.attempt_id == null ? null : String(r.attempt_id),
    operationId: r.operation_id == null ? null : String(r.operation_id),
    approvalId: r.approval_id == null ? null : String(r.approval_id),
    learningEventId: r.learning_event_id == null ? null : String(r.learning_event_id),
    errorCode: r.error_code == null ? null : String(r.error_code),
    errorClass: r.error_class == null ? null : String(r.error_class),
    summary: parseJsonObj(r.summary_json),
  };
}

function mapLink(r: RawRow): TraceLinkRow {
  return {
    fromTraceId: String(r.from_trace_id),
    toTraceId: String(r.to_trace_id),
    fromSpanId: r.from_span_id == null ? null : String(r.from_span_id),
    toSpanId: r.to_span_id == null ? null : String(r.to_span_id),
    relation: String(r.relation),
    createdAt: String(r.created_at),
    metadata: parseJsonObj(r.metadata_json),
  };
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function runDurationMs(rootAt: string, lastAt: string): number | null {
  const s = Date.parse(rootAt);
  const e = Date.parse(lastAt);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return Math.max(0, e - s);
}

function pct(num: number, denom: number): number | null {
  if (denom <= 0) return null;
  return Math.round((num / denom) * 1000) / 10;
}

function clipStr(raw: unknown, maxChars = 160): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

export function extractSpanErrorMessage(summary: Record<string, unknown>, maxChars = 180): string | null {
  return clipStr(
    summary.errorMessage
      ?? summary.errorText
      ?? summary.error
      ?? summary.pauseReason
      ?? summary.stderrSummary
      ?? summary.reason
      ?? summary.detail,
    maxChars,
  );
}

const AUDIT_ERROR_EVENT_RE = /(?:fail|error|reject|block|interrupt|abort|timeout|stall|corrupt|invalid|dead_letter|rollback|orphan|denied)/i;
const AUDIT_DISRUPTION_EVENTS = new Set([
  "recovery.work_sessions_paused",
  "recovery.work_session_paused",
  "recovery.pending_tools_marked_unknown",
  "db.restored_paused",
]);
const AUDIT_BENIGN_EVENTS = new Set(["dreaming.completed", "db.backup_created", "cognition.forgotten_t5", "gateway.model_completed", "runtime.started"]);

function isErrorLikeAuditEvent(ev: AuditEventRecord): boolean {
  if (AUDIT_BENIGN_EVENTS.has(ev.eventType)) return false;
  if (AUDIT_DISRUPTION_EVENTS.has(ev.eventType)) return true;
  if (ev.eventType === "runtime.shutdown") {
    const p = ev.payload && typeof ev.payload === "object" ? ev.payload : null;
    if (!p) return false;
    const hasSignal = typeof p.signal === "string" && p.signal.trim().length > 0;
    const interruptedActive = typeof p.activeWorkCount === "number" && p.activeWorkCount > 0;
    return hasSignal || interruptedActive;
  }
  if (AUDIT_ERROR_EVENT_RE.test(ev.eventType)) return true;
  if (ev.payload && typeof ev.payload === "object") {
    const p = ev.payload;
    if (typeof p.error === "string" && p.error.trim()) return true;
    if (typeof p.errorCode === "string" && p.errorCode.trim()) return true;
  }
  return false;
}

function formatAuditEventDiagnosticMessage(ev: AuditEventRecord): string {
  const p = ev.payload && typeof ev.payload === "object" ? ev.payload : {};
  if (ev.eventType === "runtime.shutdown") {
    const signal = typeof p.signal === "string" && p.signal.trim() ? p.signal.trim() : null;
    const reason = typeof p.reason === "string" && p.reason.trim() ? p.reason.trim() : "shutdown";
    const pid = typeof p.pid === "number" ? `pid=${p.pid}` : "";
    const ids = Array.isArray(p.activeWorkSessionIds)
      ? p.activeWorkSessionIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : [];
    const activeCount = typeof p.activeWorkCount === "number" ? p.activeWorkCount : ids.length;
    const workPart = activeCount > 0
      ? `，中断 ${activeCount} 个活动任务${ids.length > 0 ? `（${ids.slice(0, 3).join(",")}）` : ""}`
      : "";
    return clipStr(
      `后端进程退出（${signal ? `signal=${signal}` : reason}${pid ? `, ${pid}` : ""}${workPart}）`,
      140,
    ) ?? ev.eventType;
  }
  if (ev.eventType === "recovery.work_sessions_paused" || ev.eventType === "recovery.work_session_paused") {
    const reason = typeof p.reason === "string" && p.reason.trim() ? p.reason.trim() : "process_restart";
    const ids = Array.isArray(p.workSessionIds)
      ? p.workSessionIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : (typeof p.workSessionId === "string" && p.workSessionId.trim() ? [p.workSessionId.trim()] : (ev.sessionId ? [ev.sessionId] : []));
    const count = typeof p.count === "number" ? p.count : Math.max(1, ids.length);
    return clipStr(
      `进程重启恢复暂停了 ${count} 个后台任务${ids.length > 0 ? `（${ids.slice(0, 3).join(",")}）` : ""}（reason=${reason}）`,
      140,
    ) ?? ev.eventType;
  }
  if (ev.eventType === "recovery.pending_tools_marked_unknown") {
    const count = typeof p.count === "number" ? p.count : 1;
    return clipStr(`进程重启导致 ${count} 个执行中工具标记为 unknown（reason=process_restart）`, 140) ?? ev.eventType;
  }
  return clipStr(p.reason ?? p.error ?? p.message ?? ev.eventType, 140) ?? ev.eventType;
}

/** Parses an archived `acp_frames_ndjson` string into a bounded structured diagnostic digest. */
export function parseAcpFramesSummary(ndjson: string, meta?: { agentId?: string | null; workSessionId?: string | null; attemptId?: string | null }): AcpFramesDigest {
  let agentId: string | null = meta?.agentId ?? null;
  let workSessionId: string | null = meta?.workSessionId ?? null;
  let attemptId: string | null = meta?.attemptId ?? null;
  let mode: string | null = null;
  let status: string | null = null;
  let stopReason: string | null = null;
  let exitCode: number | null = null;
  let error: string | null = null;
  let worktree: AcpFramesDigest["worktree"] = null;
  let frameCount = 0;
  let validLineCount = 0;

  const toolCallsMap = new Map<string, { toolCallId: string; name: string; status: string | null; error?: string }>();
  const permissionRequests: Array<{ toolName: string; decision: string | null; at: string | null; rpcId?: string | number | null }> = [];
  const stderrParts: string[] = [];

  for (const rawLine of ndjson.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    frameCount += 1;
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      frame = parsed as Record<string, unknown>;
      validLineCount += 1;
    } catch (parseErr) {
      void parseErr;
      continue;
    }

    const method = typeof frame.method === "string" ? frame.method : null;
    const eventKind = typeof frame.eventKind === "string" ? frame.eventKind : null;
    const at = typeof frame.at === "string" ? frame.at : null;
    const payload = frame.payload && typeof frame.payload === "object" && !Array.isArray(frame.payload)
      ? (frame.payload as Record<string, unknown>)
      : null;

    if (eventKind === "attempt_start" && payload) {
      if (typeof payload.agentId === "string") agentId = payload.agentId;
      if (typeof payload.workSessionId === "string") workSessionId = payload.workSessionId;
      if (typeof payload.attemptId === "string") attemptId = payload.attemptId;
    } else if (method === "session/set_mode" && payload && typeof payload.modeId === "string") {
      mode = payload.modeId;
    } else if (eventKind === "attempt_finish" && payload) {
      if (typeof payload.status === "string") status = payload.status;
      if (typeof payload.stopReason === "string") stopReason = payload.stopReason;
      if (typeof payload.exitCode === "number") exitCode = payload.exitCode;
      if (typeof payload.error === "string" && payload.error.trim()) error = clipStr(payload.error, 200);
      if (payload.worktree && typeof payload.worktree === "object") {
        const wt = payload.worktree as Record<string, unknown>;
        worktree = {
          isolated: wt.isolated === true,
          changedFilesCount: Number(wt.changedFilesCount ?? 0),
          ...(typeof wt.diffStat === "string" && wt.diffStat.trim() ? { diffStatPreview: clipStr(wt.diffStat, 160) ?? undefined } : {}),
        };
      }
    } else if (eventKind === "process_exit" && payload) {
      if (typeof payload.exitCode === "number" && exitCode === null) exitCode = payload.exitCode;
    } else if (eventKind === "stderr" || eventKind === "rpc_error" || eventKind === "rpc_timeout") {
      const msg = clipStr(payload?.text ?? payload?.message ?? payload?.error ?? JSON.stringify(payload ?? ""), 160);
      if (msg && stderrParts.length < 4) stderrParts.push(msg);
      if (!error && msg) error = msg;
    } else if (method === "session/request_permission" || eventKind === "permission_request") {
      const tc = payload?.toolCall && typeof payload.toolCall === "object" ? (payload.toolCall as Record<string, unknown>) : null;
      const toolName = String(tc?.name ?? payload?.title ?? "permission").slice(0, 60);
      permissionRequests.push({ toolName, decision: null, at, rpcId: (frame.rpcId as string | number | null) ?? null });
    } else if (method === "permission_response" || eventKind === "permission_response") {
      const decision = clipStr(payload?.decision ?? payload?.outcome ?? payload?.optionId ?? "responded", 40);
      const lastPending = [...permissionRequests].reverse().find((p) => p.decision === null);
      if (lastPending) lastPending.decision = decision;
    } else if (method === "session/update" && payload?.update && typeof payload.update === "object") {
      const u = payload.update as Record<string, unknown>;
      if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
        const id = typeof u.toolCallId === "string" && u.toolCallId ? u.toolCallId : `tc_${toolCallsMap.size + 1}`;
        const prev = toolCallsMap.get(id);
        const name = typeof u.name === "string" && u.name
          ? u.name.slice(0, 60)
          : (typeof u.title === "string" && u.title ? u.title.slice(0, 60) : (prev?.name ?? "tool"));
        const tcStatus = typeof u.status === "string" ? u.status : (prev?.status ?? null);
        let tcErr = prev?.error;
        if (tcStatus === "failed" || tcStatus === "error") {
          tcErr = clipStr(u.error ?? u.rawOutput ?? u.content, 120) ?? "tool_failed";
        }
        toolCallsMap.set(id, { toolCallId: id, name, status: tcStatus, ...(tcErr ? { error: tcErr } : {}) });
      }
    }
  }

  const allTools = Array.from(toolCallsMap.values());
  const failedToolCount = allTools.filter((t) => t.status === "failed" || t.status === "error" || Boolean(t.error)).length;
  const unresolvedPerm = permissionRequests.some((p) => p.decision === null);
  const waitReason = unresolvedPerm
    ? "awaiting_human_permission"
    : permissionRequests.length > 0 && status === "paused"
      ? "paused_after_permission"
      : null;

  return {
    agentId,
    workSessionId,
    attemptId,
    mode,
    status,
    stopReason,
    exitCode,
    waitReason,
    frameCount,
    validLineCount,
    toolCount: allTools.length,
    failedToolCount,
    toolCalls: allTools.slice(0, 12),
    permissionRequests: permissionRequests.slice(0, 6).map(({ toolName, decision, at }) => ({ toolName, decision, at })),
    stderrSummary: stderrParts.length > 0 ? stderrParts.join(" | ").slice(0, 240) : null,
    error,
    ...(worktree ? { worktree } : {}),
  };
}

export class TraceQueryService {
  private readonly resolvedAuditLogPath: string;

  constructor(
    private readonly store: TraceStore,
    private readonly listAuditEventsFn?: (limit?: number) => AuditEventRecord[],
    auditLogPath?: string,
  ) {
    this.resolvedAuditLogPath = auditLogPath ?? path.join(path.dirname(store.traceDir), "audit.jsonl");
  }

  public getStore(): TraceStore {
    return this.store;
  }

  public getHealth(): TraceHealthSnapshot {
    return this.store.getHealth();
  }

  private getDb(): Database | null {
    return this.store.getReadableDb();
  }

  /**
   * Backward chunked scan over `audit.jsonl` (up to 8MB tail) so trace-specific and error queries
   * are NEVER truncated by a global 200-line cap while keeping O(matched) memory and fast prefiltering.
   */
  private scanAuditLogBackwards(
    matcher: (parsed: AuditEventRecord) => boolean,
    options: { limit?: number; prefilter?: (rawLine: string) => boolean; maxScanBytes?: number } = {},
  ): AuditEventRecord[] {
    const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50)));
    const maxScanBytes = options.maxScanBytes ?? 8 * 1024 * 1024;
    const auditPath = this.resolvedAuditLogPath;

    if (fs.existsSync(auditPath)) {
      let fd: number | null = null;
      try {
        const stat = fs.statSync(auditPath);
        if (stat.size === 0) return [];
        fd = fs.openSync(auditPath, "r");
        const chunkSize = 64 * 1024;
        const buf = Buffer.allocUnsafe(chunkSize);
        let pos = stat.size;
        let scanned = 0;
        let trailingPartial = "";
        const results: AuditEventRecord[] = [];

        while (pos > 0 && scanned < maxScanBytes && results.length < limit) {
          const toRead = Math.min(chunkSize, pos);
          pos -= toRead;
          const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
          scanned += bytesRead;
          const chunkStr = buf.subarray(0, bytesRead).toString("utf8") + trailingPartial;
          const lines = chunkStr.split(/\r?\n/);
          trailingPartial = pos > 0 ? (lines.shift() ?? "") : "";

          for (let i = lines.length - 1; i >= 0 && results.length < limit; i -= 1) {
            const line = lines[i]?.trim();
            if (!line) continue;
            if (options.prefilter && !options.prefilter(line)) continue;
            try {
              const parsed = JSON.parse(line) as AuditEventRecord;
              if (parsed && typeof parsed === "object" && matcher(parsed)) {
                results.push(parsed);
              }
            } catch (parseErr) {
              void parseErr;
            }
          }
        }

        if (pos === 0 && trailingPartial.trim() && results.length < limit) {
          const line = trailingPartial.trim();
          if (!options.prefilter || options.prefilter(line)) {
            try {
              const parsed = JSON.parse(line) as AuditEventRecord;
              if (parsed && typeof parsed === "object" && matcher(parsed)) {
                results.push(parsed);
              }
            } catch (parseErr) {
              void parseErr;
            }
          }
        }
        return results;
      } catch (readErr) {
        void readErr;
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
        }
      }
    }

    if (!this.listAuditEventsFn) return [];
    return this.listAuditEventsFn(500).filter(matcher).slice(0, limit);
  }

  public findAuditEventsByTraceId(traceId: string, limit = 50): AuditEventRecord[] {
    const clean = traceId.trim();
    if (!clean) return [];
    return this.scanAuditLogBackwards(
      (ev) => ev.traceId === clean,
      { limit, prefilter: (line) => line.includes(clean) },
    );
  }

  public listRecentAuditErrors(options: {
    since?: string;
    limit?: number;
    traceId?: string;
    sessionId?: string;
  } = {}): AuditEventRecord[] {
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 20)));
    const traceId = options.traceId?.trim();
    const sessionId = options.sessionId?.trim();
    const since = options.since?.trim();
    return this.scanAuditLogBackwards(
      (ev) => {
        if (since && ev.createdAt < since) return false;
        if (traceId && ev.traceId !== traceId) return false;
        if (sessionId && ev.sessionId && ev.sessionId !== sessionId) return false;
        return this.getStore().allowDiagnostics(ev.sessionId) && isErrorLikeAuditEvent(ev);
      },
      {
        limit,
        prefilter: traceId ? (line) => line.includes(traceId) : undefined,
      },
    );
  }

  public getFingerprint(fingerprintId: string): FingerprintSummaryRow | null {
    const db = this.getDb();
    if (!db) return null;
    const r = db.query<RawRow, [string]>(
      `SELECT f.*, (SELECT COUNT(*) FROM trace_runs r WHERE r.fingerprint_id = f.fingerprint_id AND r.deleted_at IS NULL) AS run_count
       FROM runtime_fingerprints f WHERE f.fingerprint_id = ?`,
    ).get(fingerprintId);
    if (!r) return null;
    return {
      fingerprintId: String(r.fingerprint_id),
      gitSha: String(r.git_sha),
      dirtyTree: Number(r.dirty_tree ?? 0) === 1,
      appVersion: String(r.app_version),
      bunVersion: String(r.bun_version),
      schemaVersion: String(r.schema_version),
      redactionVersion: Number(r.redaction_version ?? 1),
      modelSlots: parseJsonObj(r.model_slots_json),
      acpAgents: parseJsonObj(r.acp_agents_json),
      createdAt: String(r.created_at),
      runCount: Number(r.run_count ?? 0),
    };
  }

  public listFingerprints(limit = 20): FingerprintSummaryRow[] {
    const db = this.getDb();
    if (!db) return [];
    const lim = Math.min(100, Math.max(1, Math.trunc(limit)));
    return db.query<RawRow, [number]>(
      `SELECT f.*, (SELECT COUNT(*) FROM trace_runs r WHERE r.fingerprint_id = f.fingerprint_id AND r.deleted_at IS NULL) AS run_count
       FROM runtime_fingerprints f ORDER BY f.created_at DESC LIMIT ?`,
    ).all(lim).map((r) => ({
      fingerprintId: String(r.fingerprint_id),
      gitSha: String(r.git_sha),
      dirtyTree: Number(r.dirty_tree ?? 0) === 1,
      appVersion: String(r.app_version),
      bunVersion: String(r.bun_version),
      schemaVersion: String(r.schema_version),
      redactionVersion: Number(r.redaction_version ?? 1),
      modelSlots: parseJsonObj(r.model_slots_json),
      acpAgents: parseJsonObj(r.acp_agents_json),
      createdAt: String(r.created_at),
      runCount: Number(r.run_count ?? 0),
    }));
  }

  public getTimeline(
    traceId: string,
    options: { depth?: number; maxSpans?: number; includePayloads?: boolean } = {},
  ): TraceTimelineResult | null {
    const db = this.getDb();
    if (!db) return null;
    const runRow = db.query<RawRow, [string]>("SELECT * FROM trace_runs WHERE trace_id = ? AND deleted_at IS NULL").get(traceId);
    if (!runRow) return null;
    const run = mapRun(runRow);
    const maxSpans = Math.min(500, Math.max(1, Math.trunc(options.maxSpans ?? 200)));
    const depthLimit = Math.min(4, Math.max(0, Math.trunc(options.depth ?? 3)));

    const allSpans = db.query<RawRow, [string, number]>(
      "SELECT * FROM trace_spans WHERE trace_id = ? ORDER BY event_seq ASC LIMIT ?",
    ).all(traceId, maxSpans + 1);
    const truncatedSpans = allSpans.length > maxSpans;
    const spans = allSpans.slice(0, maxSpans).map(mapSpan);

    const refs = db.query<{ span_id: string; ref_type: string; ref_id: string }, [string]>(
      "SELECT span_id, ref_type, ref_id FROM trace_refs WHERE trace_id = ?",
    ).all(traceId).map((r) => ({ spanId: r.span_id, refType: r.ref_type, refId: r.ref_id }));

    const blobRows = db.query<RawRow, [string]>(
      `SELECT DISTINCT b.blob_hash, r.span_id, r.role, b.kind, b.size_bytes, b.data_class, b.redaction_version, b.created_at, b.expires_at, b.tombstoned_at
       FROM trace_blob_refs r
       JOIN trace_blobs b ON b.blob_hash = r.blob_hash
       JOIN trace_spans s ON s.span_id = r.span_id
       WHERE s.trace_id = ?`,
    ).all(traceId);

    const blobs: TraceBlobMetaRow[] = blobRows.map((b) => {
      const hash = String(b.blob_hash);
      const tombstoned = b.tombstoned_at != null;
      return {
        blobHash: hash,
        spanId: String(b.span_id),
        role: String(b.role),
        kind: String(b.kind),
        sizeBytes: Number(b.size_bytes ?? 0),
        dataClass: String(b.data_class),
        redactionVersion: Number(b.redaction_version ?? 1),
        createdAt: String(b.created_at),
        expiresAt: String(b.expires_at),
        tombstoned,
        ...(options.includePayloads
          ? { payload: tombstoned ? "[redacted: forgotten_source]" : this.store.readBlobPayload(hash) }
          : {}),
      };
    });

    const outgoing = db.query<RawRow, [string]>("SELECT * FROM trace_links WHERE from_trace_id = ? ORDER BY created_at ASC").all(traceId).map(mapLink);
    const incoming = db.query<RawRow, [string]>("SELECT * FROM trace_links WHERE to_trace_id = ? ORDER BY created_at ASC").all(traceId).map(mapLink);

    // Bounded DAG BFS traversal (default depth 3, max 4) with batched peer stats (zero N+1)
    const linkedTraces: TraceTimelineResult["linkedTraces"] = [];
    if (depthLimit > 0) {
      const visited = new Set<string>([traceId]);
      const frontier: Array<{ id: string; depth: number }> = [{ id: traceId, depth: 0 }];
      const discovered: Array<{ depth: number; direction: "outgoing" | "incoming"; relation: string; peerId: string }> = [];
      while (frontier.length > 0 && discovered.length < 40) {
        const cur = frontier.shift()!;
        if (cur.depth >= depthLimit) continue;
        const outLinks = db.query<RawRow, [string]>("SELECT * FROM trace_links WHERE from_trace_id = ?").all(cur.id).map(mapLink);
        const inLinks = db.query<RawRow, [string]>("SELECT * FROM trace_links WHERE to_trace_id = ?").all(cur.id).map(mapLink);
        for (const [direction, linkList] of [["outgoing", outLinks], ["incoming", inLinks]] as const) {
          for (const link of linkList) {
            if (discovered.length >= 40) break;
            const peerId = direction === "outgoing" ? link.toTraceId : link.fromTraceId;
            if (visited.has(peerId)) continue;
            visited.add(peerId);
            discovered.push({ depth: cur.depth + 1, direction, relation: link.relation, peerId });
            frontier.push({ id: peerId, depth: cur.depth + 1 });
          }
        }
      }
      if (discovered.length > 0) {
        const peerIds = discovered.map((d) => d.peerId);
        const ph = peerIds.map(() => "?").join(", ");
        const peerRuns = new Map<string, TraceRunRow>();
        for (const row of db.query<RawRow, string[]>(`SELECT * FROM trace_runs WHERE trace_id IN (${ph}) AND deleted_at IS NULL`).all(...peerIds)) {
          const mapped = mapRun(row);
          peerRuns.set(mapped.traceId, mapped);
        }
        const peerStats = new Map<string, { spanCount: number; errorCount: number; lastErrorCode: string | null }>();
        for (const row of db.query<{ trace_id: string; span_count: number; error_count: number }, string[]>(
          `SELECT trace_id, COUNT(*) AS span_count, SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_count
           FROM trace_spans WHERE trace_id IN (${ph}) GROUP BY trace_id`,
        ).all(...peerIds)) {
          peerStats.set(row.trace_id, { spanCount: Number(row.span_count ?? 0), errorCount: Number(row.error_count ?? 0), lastErrorCode: null });
        }
        for (const row of db.query<{ trace_id: string; error_code: string }, string[]>(
          `SELECT trace_id, error_code FROM trace_spans WHERE trace_id IN (${ph}) AND error_code IS NOT NULL ORDER BY event_seq DESC`,
        ).all(...peerIds)) {
          const st = peerStats.get(row.trace_id);
          if (st && st.lastErrorCode === null) st.lastErrorCode = row.error_code;
        }
        for (const d of discovered) {
          const peerRun = peerRuns.get(d.peerId);
          if (!peerRun) continue;
          const st = peerStats.get(d.peerId);
          linkedTraces.push({
            depth: d.depth,
            direction: d.direction,
            relation: d.relation,
            run: peerRun,
            spanCount: st?.spanCount ?? 0,
            errorCount: st?.errorCount ?? 0,
            lastErrorCode: st?.lastErrorCode ?? null,
            durationMs: runDurationMs(peerRun.rootAt, peerRun.lastAt),
          });
        }
      }
    }

    const auditEvents = this.findAuditEventsByTraceId(traceId, 50);

    return {
      run,
      fingerprint: run.fingerprintId ? this.getFingerprint(run.fingerprintId) : null,
      spans,
      refs,
      blobs,
      links: { outgoing, incoming },
      linkedTraces,
      auditEvents,
      truncatedSpans,
    };
  }

  public getHistoricalContextSummary(traceId: string): {
    traceId: string;
    capturedAt: string;
    capturedAtLocal: string;
    stepIndex: number;
    includedDynamicBlocks: Array<{ name: string; tokenEstimate: number; publicPreview?: string }>;
    includedMemoryIds: string[];
    includedRuleIds: string[];
    historyMessageCount: number;
    historyTailMessageIds: string[];
    temporalBoundaryNote: string;
  } | null {
    const db = this.getDb();
    if (!db) return null;
    const row = db.query<{ blob_hash: string; created_at: string; tombstoned_at: string | null }, [string]>(
      `SELECT b.blob_hash, b.created_at, b.tombstoned_at
       FROM trace_blob_refs r
       JOIN trace_blobs b ON b.blob_hash = r.blob_hash
       JOIN trace_spans s ON s.span_id = r.span_id
       WHERE s.trace_id = ? AND b.kind = 'context_manifest'
       ORDER BY s.event_seq ASC
       LIMIT 1`,
    ).get(traceId);
    if (!row || row.tombstoned_at != null) return null;
    const raw = this.store.readBlobPayload(row.blob_hash) as { data?: Record<string, unknown> } | Record<string, unknown> | null;
    const manifest = (raw && typeof raw === "object" && "data" in raw && raw.data && typeof raw.data === "object"
      ? raw.data
      : raw) as Record<string, unknown> | null;
    if (!manifest) return null;
    const dynamicBlocks = Array.isArray(manifest.dynamicBlocks)
      ? (manifest.dynamicBlocks as Array<{ name?: unknown; included?: unknown; tokenEstimate?: unknown; publicPreview?: unknown }>)
          .filter((b) => b?.included === true && typeof b.name === "string")
          .map((b) => ({
            name: String(b.name),
            tokenEstimate: Number(b.tokenEstimate ?? 0),
            ...(typeof b.publicPreview === "string" && b.publicPreview.trim() ? { publicPreview: b.publicPreview } : {}),
          }))
      : [];
    const includedMemoryIds = Array.isArray(manifest.memoryCandidates)
      ? (manifest.memoryCandidates as Array<{ id?: unknown; decision?: unknown }>)
          .filter((c) => c?.decision === "included" && typeof c.id === "string")
          .map((c) => String(c.id))
      : [];
    const includedRuleIds = Array.isArray(manifest.rules)
      ? (manifest.rules as Array<{ id?: unknown; decision?: unknown }>)
          .filter((r) => (r?.decision === "applied" || r?.decision === "candidate") && typeof r.id === "string")
          .map((r) => String(r.id))
      : [];
    const historyObj = manifest.history && typeof manifest.history === "object"
      ? (manifest.history as { messageIds?: unknown })
      : null;
    const historyIds = Array.isArray(historyObj?.messageIds) ? historyObj.messageIds.map(String) : [];
    const capturedAtLocal = formatLocalTimestamp(row.created_at, { includeSeconds: true });
    return {
      traceId,
      capturedAt: row.created_at,
      capturedAtLocal,
      stepIndex: Number(manifest.stepIndex ?? 1),
      includedDynamicBlocks: dynamicBlocks,
      includedMemoryIds,
      includedRuleIds,
      historyMessageCount: historyIds.length,
      historyTailMessageIds: historyIds.slice(-8),
      temporalBoundaryNote: `以上为历史回合 ${traceId} 在 ${capturedAtLocal} 实际注入模型的上下文清单；任何未列在 includedMemoryIds 中、或记录时间晚于 ${capturedAtLocal} 的记忆与状态，在该历史决策时刻均不存在，严禁与当前回合的 <harness_turn_context> 混淆。`,
    };
  }

  public findTraces(query: {
    messageId?: string;
    sessionId?: string;
    taskId?: string;
    approvalId?: string;
    clientRequestId?: string;
    errorCode?: string;
    fingerprintId?: string;
    rootKind?: string | readonly string[];
    status?: string | readonly string[];
    excludeTraceIds?: readonly string[];
    since?: string;
    until?: string;
    limit?: number;
  } = {}): Array<TraceRunRow & { spanCount: number; errorCount: number; lastErrorCode: string | null }> {
    const db = this.getDb();
    if (!db) return [];
    const lim = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 30)));
    const clauses: string[] = ["r.deleted_at IS NULL"];
    const args: Array<string | number> = [];

    const addRefClause = (refType: string, refId?: string) => {
      if (!refId?.trim()) return;
      clauses.push("r.trace_id IN (SELECT rf.trace_id FROM trace_refs rf WHERE rf.ref_type = ? AND rf.ref_id = ?)");
      args.push(refType, refId.trim());
    };

    addRefClause("message", query.messageId);
    addRefClause("task", query.taskId);
    addRefClause("approval", query.approvalId);
    addRefClause("client_request", query.clientRequestId);

    if (query.sessionId?.trim()) {
      clauses.push("(r.session_id = ? OR r.trace_id IN (SELECT rf.trace_id FROM trace_refs rf WHERE rf.ref_type = 'session' AND rf.ref_id = ?))");
      args.push(query.sessionId.trim(), query.sessionId.trim());
    }
    if (query.errorCode?.trim()) {
      clauses.push("r.trace_id IN (SELECT s.trace_id FROM trace_spans s WHERE s.error_code = ? OR s.error_class = ?)");
      args.push(query.errorCode.trim(), query.errorCode.trim());
    }
    if (query.fingerprintId?.trim()) {
      clauses.push("r.fingerprint_id LIKE ?");
      args.push(`${query.fingerprintId.trim()}%`);
    }
    if (query.rootKind) {
      const kinds = (Array.isArray(query.rootKind) ? query.rootKind : [query.rootKind]).map((k) => k.trim()).filter(Boolean);
      if (kinds.length === 1) {
        clauses.push("r.root_kind = ?");
        args.push(kinds[0]!);
      } else if (kinds.length > 1) {
        clauses.push(`r.root_kind IN (${kinds.map(() => "?").join(", ")})`);
        args.push(...kinds);
      }
    }
    if (query.status) {
      const statuses = (Array.isArray(query.status) ? query.status : [query.status]).map((s) => s.trim()).filter(Boolean);
      if (statuses.length === 1) {
        clauses.push("r.status = ?");
        args.push(statuses[0]!);
      } else if (statuses.length > 1) {
        clauses.push(`r.status IN (${statuses.map(() => "?").join(", ")})`);
        args.push(...statuses);
      }
    }
    if (query.excludeTraceIds?.length) {
      const excluded = query.excludeTraceIds.map((id) => id.trim()).filter(Boolean);
      if (excluded.length > 0) {
        clauses.push(`r.trace_id NOT IN (${excluded.map(() => "?").join(", ")})`);
        args.push(...excluded);
      }
    }
    if (query.since?.trim()) {
      clauses.push("r.root_at >= ?");
      args.push(query.since.trim());
    }
    if (query.until?.trim()) {
      clauses.push("r.root_at <= ?");
      args.push(query.until.trim());
    }

    const sql = `
      SELECT r.*
      FROM trace_runs r
      WHERE ${clauses.join(" AND ")}
      ORDER BY r.root_at DESC
    `;
    const runRows: TraceRunRow[] = [];
    for (const raw of db.query<RawRow, Array<string | number>>(sql).iterate(...args)) {
      const run = mapRun(raw);
      if (!this.getStore().allowDiagnostics(run.sessionId)) continue;
      runRows.push(run);
      if (runRows.length >= lim) break;
    }
    if (runRows.length === 0) return [];

    // Batched IN(...) aggregation — eliminates 3N correlated subqueries per findTraces() call.
    const traceIds = runRows.map((r) => r.traceId);
    const ph = traceIds.map(() => "?").join(", ");
    const statsByTrace = new Map<string, { spanCount: number; errorCount: number; lastErrorCode: string | null }>();
    for (const row of db.query<{ trace_id: string; span_count: number; error_count: number }, string[]>(
      `SELECT trace_id, COUNT(*) AS span_count, SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_count
       FROM trace_spans
       WHERE trace_id IN (${ph})
       GROUP BY trace_id`,
    ).all(...traceIds)) {
      statsByTrace.set(row.trace_id, {
        spanCount: Number(row.span_count ?? 0),
        errorCount: Number(row.error_count ?? 0),
        lastErrorCode: null,
      });
    }
    for (const row of db.query<{ trace_id: string; error_code: string }, string[]>(
      `SELECT trace_id, error_code
       FROM trace_spans
       WHERE trace_id IN (${ph}) AND error_code IS NOT NULL
       ORDER BY event_seq DESC`,
    ).all(...traceIds)) {
      const st = statsByTrace.get(row.trace_id);
      if (st && st.lastErrorCode === null) st.lastErrorCode = row.error_code;
    }

    return runRows.map((run) => {
      const st = statsByTrace.get(run.traceId);
      return {
        ...run,
        spanCount: st?.spanCount ?? 0,
        errorCount: st?.errorCount ?? 0,
        lastErrorCode: st?.lastErrorCode ?? null,
      };
    });
  }

  /** Resolves `"latest"` or `"previous"` aliases while skipping the current active diagnostic trace. */
  public resolveTraceAlias(
    aliasOrId: string,
    options: { sessionId?: string; excludeTraceId?: string } = {},
  ): { traceId: string | null; resolvedFromAlias: "latest" | "previous" | null; availableRecentTraceIds: string[] } {
    const clean = aliasOrId.trim();
    if (clean !== "latest" && clean !== "previous") {
      return { traceId: clean || null, resolvedFromAlias: null, availableRecentTraceIds: [] };
    }
    const excludeTraceIds = options.excludeTraceId ? [options.excludeTraceId] : [];
    const conversationalKinds = ["user_turn", "task_followup", "card_action"];

    let candidates = options.sessionId
      ? this.findTraces({ sessionId: options.sessionId, rootKind: conversationalKinds, excludeTraceIds, limit: 8 })
      : [];
    if (candidates.length === 0 && options.sessionId) {
      candidates = this.findTraces({ sessionId: options.sessionId, excludeTraceIds, limit: 8 });
    }
    if (candidates.length === 0) {
      candidates = this.findTraces({ rootKind: conversationalKinds, excludeTraceIds, limit: 8 });
    }
    if (candidates.length === 0) {
      candidates = this.findTraces({ excludeTraceIds, limit: 8 });
    }
    const availableRecentTraceIds = candidates.slice(0, 5).map((r) => r.traceId);
    if (candidates.length === 0) {
      return { traceId: null, resolvedFromAlias: clean, availableRecentTraceIds: [] };
    }
    if (clean === "latest") {
      return { traceId: candidates[0]!.traceId, resolvedFromAlias: "latest", availableRecentTraceIds };
    }
    // When called from inside an active turn (`excludeTraceId` skipped), `candidates[0]` IS the previous turn.
    // When called outside an active turn, `candidates[1]` is the turn before the latest (falling back to `candidates[0]`).
    const chosen = options.excludeTraceId ? candidates[0]! : (candidates[1] ?? candidates[0]!);
    return { traceId: chosen.traceId, resolvedFromAlias: "previous", availableRecentTraceIds };
  }

  public listStuckRunningTraces(options: {
    olderThanMs?: number;
    limit?: number;
    excludeTraceIds?: readonly string[];
    nowMs?: number;
  } = {}): StuckRunningTraceRow[] {
    const db = this.getDb();
    if (!db) return [];
    const nowMs = options.nowMs ?? Date.now();
    const olderThanMs = Math.max(0, options.olderThanMs ?? 10 * 60_000);
    const cutoffIso = new Date(nowMs - olderThanMs).toISOString();
    const lim = Math.min(50, Math.max(1, Math.trunc(options.limit ?? 20)));
    const excluded = new Set((options.excludeTraceIds ?? []).map((id) => id.trim()).filter(Boolean));

    const rows = db.query<RawRow, [string, number]>(
      `SELECT * FROM trace_runs
       WHERE status = 'running' AND deleted_at IS NULL AND last_at < ?
       ORDER BY last_at ASC
       LIMIT ?`,
    ).all(cutoffIso, lim + excluded.size);

    const filtered = rows.map(mapRun).filter((r) => !excluded.has(r.traceId) && this.getStore().allowDiagnostics(r.sessionId)).slice(0, lim);
    if (filtered.length === 0) return [];

    const ids = filtered.map((r) => r.traceId);
    const ph = ids.map(() => "?").join(", ");
    const openSpanByTrace = new Map<string, { kind: string; name: string }>();
    for (const sp of db.query<{ trace_id: string; kind: string; name: string }, string[]>(
      `SELECT trace_id, kind, name FROM trace_spans
       WHERE trace_id IN (${ph}) AND status = 'running'
       ORDER BY event_seq DESC`,
    ).all(...ids)) {
      if (!openSpanByTrace.has(sp.trace_id)) openSpanByTrace.set(sp.trace_id, { kind: sp.kind, name: sp.name });
    }

    return filtered.map((r) => {
      const lastMs = Date.parse(r.lastAt);
      const open = openSpanByTrace.get(r.traceId);
      return {
        traceId: r.traceId,
        rootKind: r.rootKind,
        sessionId: r.sessionId,
        messageId: r.messageId,
        taskId: r.taskId,
        rootAt: r.rootAt,
        lastAt: r.lastAt,
        ageMs: Number.isFinite(lastMs) ? Math.max(0, nowMs - lastMs) : olderThanMs,
        activeInMemory: this.store.isRunActiveInMemory(r.traceId),
        openSpanKind: open?.kind ?? null,
        openSpanName: open?.name ?? null,
      };
    });
  }

  public computeCacheSummary(options: { windowHours?: number; since?: string; sessionId?: string } = {}): CacheHealthSummary {
    const windowHours = Math.max(1, Math.min(168, Math.round(options.windowHours ?? 24)));
    const sinceIso = options.since ?? new Date(Date.now() - windowHours * 3_600_000).toISOString();
    const empty: CacheHealthSummary = {
      windowHours,
      totalCalls: 0,
      totalInputTokens: 0,
      totalCachedTokens: 0,
      overallHitPct: 0,
      zeroCacheCalls: 0,
      byLane: {},
      recentZeroCacheTraceIds: [],
    };
    const db = this.getDb();
    if (!db) return empty;

    const clauses = ["s.kind = 'model'", "s.started_at >= ?", "r.deleted_at IS NULL"];
    const args: Array<string | number> = [sinceIso];
    if (options.sessionId?.trim()) {
      clauses.push("s.session_id = ?");
      args.push(options.sessionId.trim());
    }
    const rows = db.query<{ trace_id: string; summary_json: string }, Array<string | number>>(
      `SELECT s.trace_id, s.summary_json
       FROM trace_spans s
       JOIN trace_runs r ON r.trace_id = s.trace_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY s.started_at DESC
       LIMIT 300`,
    ).all(...args);

    let totalCalls = 0;
    let totalInputTokens = 0;
    let totalCachedTokens = 0;
    let zeroCacheCalls = 0;
    const laneAcc = new Map<string, { calls: number; inputTokens: number; cachedTokens: number }>();
    const recentZeroCacheTraceIds: string[] = [];

    for (const row of rows) {
      const sum = parseJsonObj(row.summary_json);
      const usage = sum.usage && typeof sum.usage === "object" ? (sum.usage as Record<string, unknown>) : null;
      if (!usage) continue;
      const inTok = Number(usage.inputTokens ?? 0);
      const cachedTok = Number(usage.cachedTokens ?? 0);
      if (!Number.isFinite(inTok) || inTok <= 0) continue;

      totalCalls += 1;
      totalInputTokens += inTok;
      totalCachedTokens += Math.max(0, cachedTok);
      if (cachedTok === 0 && inTok >= 1024 && sum.isMock !== true) {
        zeroCacheCalls += 1;
        if (recentZeroCacheTraceIds.length < 5 && !recentZeroCacheTraceIds.includes(row.trace_id)) {
          recentZeroCacheTraceIds.push(row.trace_id);
        }
      }

      const rawLane = typeof sum.cacheLane === "string" && sum.cacheLane.trim() ? sum.cacheLane.trim() : "other";
      const stepIdx = typeof sum.stepIndex === "number" ? sum.stepIndex : null;
      const laneKey = rawLane === "turn"
        ? (stepIdx !== null && stepIdx > 1 ? "turn_step2plus" : "turn_step1")
        : rawLane;
      const bucket = laneAcc.get(laneKey) ?? { calls: 0, inputTokens: 0, cachedTokens: 0 };
      bucket.calls += 1;
      bucket.inputTokens += inTok;
      bucket.cachedTokens += Math.max(0, cachedTok);
      laneAcc.set(laneKey, bucket);
    }

    const byLane: Record<string, CacheLaneBreakdown> = {};
    for (const [k, v] of laneAcc) {
      byLane[k] = {
        calls: v.calls,
        inputTokens: v.inputTokens,
        cachedTokens: v.cachedTokens,
        hitPct: pct(v.cachedTokens, v.inputTokens) ?? 0,
      };
    }

    return {
      windowHours,
      totalCalls,
      totalInputTokens,
      totalCachedTokens,
      overallHitPct: pct(totalCachedTokens, totalInputTokens) ?? 0,
      zeroCacheCalls,
      byLane,
      recentZeroCacheTraceIds,
    };
  }

  private extractAcpDigestForTrace(traceId: string, blobs?: readonly TraceBlobMetaRow[]): AcpFramesDigest | null {
    const db = this.getDb();
    if (!db) return null;
    let blobHash: string | null = blobs?.find((b) => (b.role === "acp_frames" || b.kind === "acp_frames_ndjson") && !b.tombstoned)?.blobHash ?? null;
    if (!blobHash) {
      const row = db.query<{ blob_hash: string; tombstoned_at: string | null }, [string]>(
        `SELECT b.blob_hash, b.tombstoned_at
         FROM trace_blob_refs r
         JOIN trace_blobs b ON b.blob_hash = r.blob_hash
         JOIN trace_spans s ON s.span_id = r.span_id
         WHERE s.trace_id = ? AND (r.role = 'acp_frames' OR b.kind = 'acp_frames_ndjson')
         ORDER BY s.event_seq DESC
         LIMIT 1`,
      ).get(traceId);
      if (row && !row.tombstoned_at) blobHash = row.blob_hash;
    }
    if (!blobHash) return null;
    const raw = this.store.readBlobPayload(blobHash) as { data?: Record<string, unknown> } | Record<string, unknown> | null;
    const data = (raw && typeof raw === "object" && "data" in raw && raw.data && typeof raw.data === "object" ? raw.data : raw) as Record<string, unknown> | null;
    if (!data || typeof data.ndjson !== "string") return null;
    return parseAcpFramesSummary(data.ndjson, {
      agentId: typeof data.agentId === "string" ? data.agentId : null,
      workSessionId: typeof data.workSessionId === "string" ? data.workSessionId : null,
      attemptId: typeof data.attemptId === "string" ? data.attemptId : null,
    });
  }

  /**
   * Returns a strictly bounded (<4.5KB) view of a trace timeline so Alcor NEVER spills 95KB JSON to disk.
   * Supports `view: "summary" | "context_diff" | "acp_summary" | "raw"` (default `"summary"`), default `depth: 3`.
   */
  public getCompactTimeline(
    traceId: string,
    options: { view?: TraceViewMode; depth?: number; maxSpans?: number; maxChars?: number } = {},
  ): Record<string, unknown> | null {
    const view: TraceViewMode = options.view ?? "summary";
    const depth = Math.min(4, Math.max(0, Math.trunc(options.depth ?? 3)));
    const maxChars = Math.max(1200, Math.min(8000, options.maxChars ?? 4200));

    if (view === "raw") {
      const rawTl = this.getTimeline(traceId, { depth, maxSpans: options.maxSpans ?? 100, includePayloads: true });
      return rawTl ? (rawTl as unknown as Record<string, unknown>) : null;
    }

    const tl = this.getTimeline(traceId, { depth, maxSpans: options.maxSpans ?? 120, includePayloads: false });
    if (!tl) return null;

    const runSummary = {
      traceId: tl.run.traceId,
      rootKind: tl.run.rootKind,
      status: tl.run.status,
      rootAt: tl.run.rootAt,
      lastAt: tl.run.lastAt,
      durationMs: runDurationMs(tl.run.rootAt, tl.run.lastAt),
      sessionId: tl.run.sessionId,
      messageId: tl.run.messageId,
      taskId: tl.run.taskId,
      fingerprintId: tl.run.fingerprintId,
    };

    if (view === "context_diff") {
      const hist = this.getHistoricalContextSummary(traceId);
      const manifestSpans = tl.spans.filter((s) => s.kind === "context_manifest");
      const uniqueManifestBlobs = tl.blobs.filter((b) => b.role === "context_manifest" && !b.tombstoned);
      let step1Details: Record<string, unknown> | null = null;
      if (uniqueManifestBlobs[0]) {
        const raw = this.store.readBlobPayload(uniqueManifestBlobs[0].blobHash) as { data?: Record<string, unknown> } | null;
        const m = raw?.data;
        if (m) {
          const mems = Array.isArray(m.memoryCandidates) ? (m.memoryCandidates as Array<Record<string, unknown>>) : [];
          const rules = Array.isArray(m.rules) ? (m.rules as Array<Record<string, unknown>>) : [];
          const blocks = Array.isArray(m.dynamicBlocks) ? (m.dynamicBlocks as Array<Record<string, unknown>>) : [];
          step1Details = {
            stepIndex: Number(m.stepIndex ?? 1),
            instructionsHash: (m.instructions as Record<string, unknown> | undefined)?.contentHash ?? null,
            dynamicBlocks: blocks.filter((b) => b.included === true).slice(0, 8).map((b) => ({
              name: String(b.name ?? ""),
              tokens: Number(b.tokenEstimate ?? 0),
              ...(typeof b.publicPreview === "string" ? { preview: clipStr(b.publicPreview, 220) } : {}),
            })),
            includedMemories: mems.filter((c) => c.decision === "included").slice(0, 8).map((c) => ({ id: c.id, reason: c.reason })),
            suppressedMemories: mems.filter((c) => c.decision === "suppressed").slice(0, 8).map((c) => ({ id: c.id, reason: c.reason })),
            appliedRules: rules.filter((r) => r.decision === "applied" || r.decision === "candidate").slice(0, 8).map((r) => ({ id: r.id, key: r.ruleKey ?? null })),
            excludedRules: rules.filter((r) => r.decision === "excluded" || r.decision === "suppressed").slice(0, 6).map((r) => ({ id: r.id, reason: r.reason })),
          };
        }
      }
      const stepDiffs = manifestSpans.slice(1, 8).map((s) => ({
        stepIndex: s.summary.stepIndex ?? null,
        deduplicated: s.summary.deduplicated === true,
        wireInputHash: s.summary.wireInputHash ?? null,
        historyMessageCount: s.summary.historyMessageCount ?? null,
        totalTokens: (s.summary.tokenEstimate as Record<string, unknown> | undefined)?.total ?? null,
      }));
      return this.fitObjectToCharBudget({
        view: "context_diff",
        run: runSummary,
        historicalContextSummary: hist,
        step1Details,
        stepDiffs,
      }, maxChars);
    }

    if (view === "acp_summary") {
      let acpDigest = this.extractAcpDigestForTrace(traceId, tl.blobs);
      let acpSourceTraceId = traceId;
      if (!acpDigest) {
        for (const lt of tl.linkedTraces) {
          const candidate = this.extractAcpDigestForTrace(lt.run.traceId);
          if (candidate) {
            acpDigest = candidate;
            acpSourceTraceId = lt.run.traceId;
            break;
          }
        }
      }
      const acpSpans = tl.spans
        .filter((s) => s.kind === "acp_execute" || s.kind === "acp_tool" || s.kind === "acp_orphan_recovered" || s.kind === "acp_late_archived")
        .slice(0, 20)
        .map((s) => ({
          spanId: s.spanId,
          kind: s.kind,
          name: s.name,
          status: s.status,
          durationMs: s.durationMs,
          errorCode: s.errorCode,
          agentId: s.summary.agentId ?? null,
          exitCode: s.summary.exitCode ?? null,
          error: extractSpanErrorMessage(s.summary, 160),
        }));
      return this.fitObjectToCharBudget({
        view: "acp_summary",
        run: runSummary,
        acpSourceTraceId,
        acpSummary: acpDigest,
        acpSpans,
        linkedTraces: tl.linkedTraces.slice(0, 8).map((lt) => ({
          depth: lt.depth,
          direction: lt.direction,
          relation: lt.relation,
          traceId: lt.run.traceId,
          rootKind: lt.run.rootKind,
          status: lt.run.status,
          errorCode: lt.lastErrorCode ?? null,
        })),
      }, maxChars);
    }

    // Default `view: "summary"`
    let model: string | null = null;
    let provider: string | null = null;
    let modelSteps = 0;
    let inputTokens = 0;
    let cachedTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    let maxTtftMs: number | null = null;
    let retries = 0;
    let truncated = false;
    let lastErrorCode: string | null = null;

    const compactSpans: Array<Record<string, unknown>> = [];
    const errors: Array<{ traceId: string; kind: string; name: string; errorCode: string | null; message: string | null }> = [];

    for (const s of tl.spans) {
      if (s.kind === "model") {
        modelSteps += 1;
        if (typeof s.summary.model === "string") model = s.summary.model;
        if (typeof s.summary.provider === "string") provider = s.summary.provider;
        const usage = s.summary.usage && typeof s.summary.usage === "object" ? (s.summary.usage as Record<string, unknown>) : null;
        if (usage) {
          inputTokens += Number(usage.inputTokens ?? 0);
          cachedTokens += Number(usage.cachedTokens ?? 0);
          outputTokens += Number(usage.outputTokens ?? 0);
          costUsd += Number(usage.estimatedCostUsd ?? 0);
        }
        if (typeof s.summary.ttftMs === "number") {
          maxTtftMs = maxTtftMs === null ? s.summary.ttftMs : Math.max(maxTtftMs, s.summary.ttftMs);
        }
        retries += Number(s.summary.retryCount ?? 0);
        if (s.summary.truncated === true) truncated = true;
      }
      if (s.status === "error" || s.errorCode) {
        lastErrorCode = s.errorCode ?? lastErrorCode;
        if (errors.length < 8) {
          errors.push({
            traceId: tl.run.traceId,
            kind: s.kind,
            name: s.name,
            errorCode: s.errorCode,
            message: extractSpanErrorMessage(s.summary, 140),
          });
        }
      }
      if (s.kind === "tool_policy" && s.status === "ok") continue;
      if (compactSpans.length < 18) {
        const entry: Record<string, unknown> = {
          seq: s.eventSeq,
          kind: s.kind,
          name: s.name,
          status: s.status,
          ...(s.durationMs !== null ? { ms: s.durationMs } : {}),
          ...(s.errorCode ? { err: s.errorCode } : {}),
        };
        if (s.kind === "model") {
          const usage = s.summary.usage && typeof s.summary.usage === "object" ? (s.summary.usage as Record<string, unknown>) : null;
          if (usage) {
            const inT = Number(usage.inputTokens ?? 0);
            const cT = Number(usage.cachedTokens ?? 0);
            entry.inTok = inT;
            entry.cachedTok = cT;
            entry.hitPct = pct(cT, inT);
            entry.outTok = Number(usage.outputTokens ?? 0);
          }
          if (typeof s.summary.ttftMs === "number") entry.ttftMs = s.summary.ttftMs;
          if (typeof s.summary.httpStatus === "number") entry.httpStatus = s.summary.httpStatus;
        } else if (s.kind === "tool" || s.kind === "acp_tool") {
          if (typeof s.summary.spillId === "string") entry.spillId = s.summary.spillId;
          const errTxt = extractSpanErrorMessage(s.summary, 120);
          if (errTxt) entry.msg = errTxt;
        } else if (s.kind === "context_manifest") {
          entry.step = s.summary.stepIndex ?? null;
          entry.histMsgs = s.summary.historyMessageCount ?? null;
          entry.mems = s.summary.includedMemoryCount ?? null;
          entry.rules = s.summary.appliedRuleCount ?? null;
          if (s.summary.deduplicated === true) entry.dedup = true;
        } else if (s.kind === "acp_execute") {
          entry.agent = s.summary.agentId ?? null;
          if (typeof s.summary.exitCode === "number") entry.exitCode = s.summary.exitCode;
        }
        compactSpans.push(entry);
      }
    }

    // Roll up linked trace errors so multi-hop causes show up in 1 call!
    for (const lt of tl.linkedTraces) {
      if ((lt.errorCount ?? 0) > 0 || lt.run.status === "error") {
        if (errors.length < 10) {
          errors.push({
            traceId: lt.run.traceId,
            kind: lt.run.rootKind,
            name: `${lt.relation}(d${lt.depth})`,
            errorCode: lt.lastErrorCode ?? "linked_trace_error",
            message: `Linked ${lt.run.rootKind} ended status=${lt.run.status}`,
          });
        }
      }
    }

    const acpDigest = this.extractAcpDigestForTrace(traceId, tl.blobs);
    const firstManifestSpan = tl.spans.find((s) => s.kind === "context_manifest");
    const contextSummary = firstManifestSpan
      ? {
          steps: tl.spans.filter((s) => s.kind === "context_manifest").length,
          historyMessages: firstManifestSpan.summary.historyMessageCount ?? null,
          includedMemories: firstManifestSpan.summary.includedMemoryCount ?? null,
          suppressedMemories: firstManifestSpan.summary.suppressedMemoryCount ?? null,
          appliedRules: firstManifestSpan.summary.appliedRuleCount ?? null,
          totalTokenEstimate: (firstManifestSpan.summary.tokenEstimate as Record<string, unknown> | undefined)?.total ?? null,
        }
      : null;

    const compactResult: Record<string, unknown> = {
      view: "summary",
      run: runSummary,
      tokensAndCache: {
        provider,
        model,
        steps: modelSteps,
        inputTokens,
        cachedTokens,
        cacheHitPct: pct(cachedTokens, inputTokens),
        outputTokens,
        costUsd: Number(costUsd.toFixed(6)),
        maxTtftMs,
        retries,
        truncated,
        errorCode: lastErrorCode,
      },
      spans: compactSpans,
      ...(contextSummary ? { contextSummary } : {}),
      ...(acpDigest
        ? {
            acpSummary: {
              agent: acpDigest.agentId,
              status: acpDigest.status,
              stopReason: acpDigest.stopReason,
              waitReason: acpDigest.waitReason,
              toolCount: acpDigest.toolCount,
              failedToolCount: acpDigest.failedToolCount,
              exitCode: acpDigest.exitCode,
              error: acpDigest.error,
              stderrSummary: acpDigest.stderrSummary,
            },
          }
        : {}),
      linkedTraces: tl.linkedTraces.slice(0, 10).map((lt) => ({
        depth: lt.depth,
        direction: lt.direction,
        relation: lt.relation,
        traceId: lt.run.traceId,
        rootKind: lt.run.rootKind,
        status: lt.run.status,
        durationMs: lt.durationMs ?? null,
        errorCount: lt.errorCount ?? 0,
        errorCode: lt.lastErrorCode ?? null,
      })),
      errors,
      auditEvents: tl.auditEvents.slice(0, 6).map((e) => ({
        id: e.id,
        eventType: e.eventType,
        at: e.createdAt,
        reason: clipStr(e.payload?.reason ?? e.payload?.error ?? e.payload?.status, 100),
      })),
      blobSummary: tl.blobs.slice(0, 8).map((b) => ({
        role: b.role,
        kind: b.kind,
        bytes: b.sizeBytes,
        tombstoned: b.tombstoned,
      })),
    };

    return this.fitObjectToCharBudget(compactResult, maxChars);
  }

  /**
   * Builds the 1-call, zero-spill (<4.5KB) Alcor self-diagnosis brief combining:
   * recent runs (excluding current active trace), token/cache metrics, compact ACP/tool summaries,
   * multi-hop linked traces (depth 3), unified trace.sqlite + audit.jsonl errors, stuck running runs,
   * active/waiting work sessions & approvals, and rule-based likelyCauses classification.
   */
  public buildDiagnosticBrief(options: {
    sessionId?: string;
    excludeTraceId?: string;
    windowHours?: number;
    limit?: number;
    activeOrWaitingWork?: ActiveWorkBriefItem[];
    pendingApprovals?: PendingApprovalBriefItem[];
    maxChars?: number;
  } = {}): DiagnosticBriefResult {
    const windowHours = Math.max(1, Math.min(168, Math.round(options.windowHours ?? 24)));
    const sinceIso = new Date(Date.now() - windowHours * 3_600_000).toISOString();
    const excludeTraceIds = options.excludeTraceId ? [options.excludeTraceId] : [];
    const runLimit = Math.min(8, Math.max(1, Math.trunc(options.limit ?? 8)));
    const maxChars = Math.max(1500, Math.min(4400, options.maxChars ?? 4200));

    // Fetch recent primary/conversational runs for current session first so leaf runs
    // (`notification_delivery`, `learning_event`, `ws_connect`) never crowd out user turns.
    const primaryKinds = ["user_turn", "task_followup", "card_action", "routine_run"];
    const seenRunIds = new Set<string>();
    const runs: Array<TraceRunRow & { spanCount: number; errorCount: number; lastErrorCode: string | null }> = [];
    const appendUnique = (list: Array<TraceRunRow & { spanCount: number; errorCount: number; lastErrorCode: string | null }>) => {
      for (const r of list) {
        if (runs.length >= runLimit) break;
        if (seenRunIds.has(r.traceId)) continue;
        seenRunIds.add(r.traceId);
        runs.push(r);
      }
    };
    if (options.sessionId) {
      appendUnique(this.findTraces({ sessionId: options.sessionId, rootKind: primaryKinds, excludeTraceIds, limit: runLimit }));
      if (runs.length < runLimit) {
        appendUnique(this.findTraces({ sessionId: options.sessionId, excludeTraceIds: [...excludeTraceIds, ...seenRunIds], limit: runLimit - runs.length }));
      }
    }
    if (runs.length < runLimit) {
      appendUnique(this.findTraces({ since: sinceIso, rootKind: primaryKinds, excludeTraceIds: [...excludeTraceIds, ...seenRunIds], limit: runLimit - runs.length }));
    }
    if (runs.length < runLimit) {
      appendUnique(this.findTraces({ since: sinceIso, excludeTraceIds: [...excludeTraceIds, ...seenRunIds], limit: runLimit - runs.length }));
    }

    const db = this.getDb();
    const spansByTrace = new Map<string, TraceSpanRow[]>();
    if (db && runs.length > 0) {
      const ids = runs.map((r) => r.traceId);
      const ph = ids.map(() => "?").join(", ");
      for (const raw of db.query<RawRow, string[]>(
        `SELECT * FROM trace_spans WHERE trace_id IN (${ph}) ORDER BY event_seq ASC`,
      ).all(...ids)) {
        const sp = mapSpan(raw);
        const list = spansByTrace.get(sp.traceId) ?? [];
        list.push(sp);
        spansByTrace.set(sp.traceId, list);
      }
    }

    const recentRuns: DiagnosticRunBrief[] = runs.map((run) => {
      const spans = spansByTrace.get(run.traceId) ?? [];
      let model: string | null = null;
      let inputTokens = 0;
      let cachedTokens = 0;
      let outputTokens = 0;
      const toolSummary: string[] = [];
      let acpSpan: TraceSpanRow | undefined;

      for (const s of spans) {
        if (s.kind === "model") {
          if (typeof s.summary.model === "string") model = s.summary.model;
          const usage = s.summary.usage && typeof s.summary.usage === "object" ? (s.summary.usage as Record<string, unknown>) : null;
          if (usage) {
            inputTokens += Number(usage.inputTokens ?? 0);
            cachedTokens += Number(usage.cachedTokens ?? 0);
            outputTokens += Number(usage.outputTokens ?? 0);
          }
        } else if ((s.kind === "tool" || s.kind === "acp_tool") && toolSummary.length < 6) {
          const tName = typeof s.summary.toolName === "string" ? s.summary.toolName : s.name.replace(/^tool[.:/]/, "");
          toolSummary.push(s.errorCode ? `${tName}(err:${s.errorCode})` : `${tName}(${s.status})`);
        } else if (s.kind === "acp_execute") {
          acpSpan = s;
        }
      }

      const tl = this.getTimeline(run.traceId, { depth: 3, maxSpans: 1, includePayloads: false });
      const linkedTraces = (tl?.linkedTraces ?? []).slice(0, 6).map((lt) => ({
        depth: lt.depth,
        relation: lt.relation,
        traceId: lt.run.traceId,
        rootKind: lt.run.rootKind,
        status: lt.run.status,
        errorCode: lt.lastErrorCode ?? null,
      }));

      const acpDigest = acpSpan ? this.extractAcpDigestForTrace(run.traceId) : null;
      const acpSummary = acpSpan || acpDigest
        ? {
            agent: acpDigest?.agentId ?? (typeof acpSpan?.summary.agentId === "string" ? acpSpan.summary.agentId : null),
            status: acpDigest?.status ?? acpSpan?.status ?? null,
            waitReason: acpDigest?.waitReason ?? null,
            toolCount: acpDigest?.toolCount ?? spans.filter((s) => s.kind === "acp_tool").length,
            failedToolCount: acpDigest?.failedToolCount ?? spans.filter((s) => s.kind === "acp_tool" && s.status === "error").length,
            exitCode: acpDigest?.exitCode ?? (typeof acpSpan?.summary.exitCode === "number" ? acpSpan.summary.exitCode : null),
          }
        : undefined;

      return {
        traceId: run.traceId,
        rootKind: run.rootKind,
        status: run.status,
        rootAt: run.rootAt,
        durationMs: runDurationMs(run.rootAt, run.lastAt),
        errorCode: run.lastErrorCode,
        model,
        inputTokens,
        cachedTokens,
        cacheHitPct: pct(cachedTokens, inputTokens),
        outputTokens,
        toolSummary,
        ...(acpSummary ? { acpSummary } : {}),
        linkedTraces,
      };
    });

    const recentTraceErrors = this.listRecentErrors({ since: sinceIso, limit: 12 })
      .filter((e) => !excludeTraceIds.includes(e.traceId));
    const stuckRunning = this.listStuckRunningTraces({ olderThanMs: 10 * 60_000, limit: 8, excludeTraceIds });
    const recentAuditErrors = this.listRecentAuditErrors({ since: sinceIso, limit: 10 })
      .filter((e) => !e.traceId || !excludeTraceIds.includes(e.traceId));

    const recentErrors: DiagnosticBriefResult["recentErrors"] = [];
    const seenErrKey = new Set<string>();
    for (const sp of recentTraceErrors) {
      const code = sp.errorCode ?? sp.errorClass ?? "span_error";
      const key = `${sp.traceId}:${code}`;
      if (seenErrKey.has(key)) continue;
      seenErrKey.add(key);
      recentErrors.push({
        source: "trace",
        traceId: sp.traceId,
        at: sp.startedAt,
        code,
        kind: sp.kind,
        message: extractSpanErrorMessage(sp.summary, 180) ?? sp.name,
      });
    }
    for (const st of stuckRunning) {
      recentErrors.push({
        source: "stuck_running",
        traceId: st.traceId,
        at: st.lastAt,
        code: "stuck_running_trace",
        kind: st.rootKind,
        message: `Running for ${Math.round(st.ageMs / 60_000)}m without finish (openSpan=${st.openSpanKind ?? "none"})`,
      });
    }
    const aggregatePauseTimestamps = new Set(
      recentAuditErrors
        .filter((ev) => ev.eventType === "recovery.work_sessions_paused" && typeof ev.payload?.recoveredAt === "string")
        .map((ev) => String(ev.payload.recoveredAt)),
    );
    for (const ev of recentAuditErrors) {
      if (
        ev.eventType === "recovery.work_session_paused"
        && typeof ev.payload?.recoveredAt === "string"
        && aggregatePauseTimestamps.has(ev.payload.recoveredAt)
      ) {
        continue;
      }
      const key = `${ev.traceId ?? "no_trace"}:${ev.eventType}:${ev.sessionId ?? ""}`;
      if (seenErrKey.has(key)) continue;
      seenErrKey.add(key);
      recentErrors.push({
        source: "audit",
        traceId: ev.traceId ?? null,
        at: ev.createdAt,
        code: ev.eventType,
        kind: ev.actor,
        message: formatAuditEventDiagnosticMessage(ev),
      });
    }
    // Sort recentErrors keeping currently-stuck running traces & newest errors visible at the top.
    recentErrors.sort((a, b) => {
      if (a.source === "stuck_running" && b.source !== "stuck_running") return -1;
      if (b.source === "stuck_running" && a.source !== "stuck_running") return 1;
      return b.at.localeCompare(a.at);
    });
    const boundedErrors = recentErrors.slice(0, 8);

    const cacheHealth = this.computeCacheSummary({ windowHours, since: sinceIso });
    const health = this.store.getHealth();
    const activeOrWaitingWork = (options.activeOrWaitingWork ?? []).slice(0, 5);
    const pendingApprovals = (options.pendingApprovals ?? []).slice(0, 5);

    const likelyCauses = this.classifyDiagnosticCauses({
      recentRuns,
      recentErrors: boundedErrors,
      stuckRunning,
      activeOrWaitingWork,
      pendingApprovals,
      cacheHealth,
    });

    const brief: DiagnosticBriefResult = {
      scope: {
        sessionId: options.sessionId ?? null,
        excludedActiveTraceId: options.excludeTraceId ?? null,
        windowHours,
        generatedAt: new Date().toISOString(),
      },
      recentRuns,
      recentErrors: boundedErrors,
      activeOrWaitingWork,
      pendingApprovals,
      cacheHealth,
      traceHealth: {
        ok: health.ok,
        degraded: health.degraded,
        reason: health.reason,
        droppedOps: health.droppedOps,
        spoolFiles: health.spoolFiles,
        stuckRunningCount: stuckRunning.length,
      },
      likelyCauses,
    };

    return this.fitObjectToCharBudget(brief as unknown as Record<string, unknown>, maxChars) as unknown as DiagnosticBriefResult;
  }

  private classifyDiagnosticCauses(input: {
    recentRuns: DiagnosticRunBrief[];
    recentErrors: DiagnosticBriefResult["recentErrors"];
    stuckRunning: StuckRunningTraceRow[];
    activeOrWaitingWork: ActiveWorkBriefItem[];
    pendingApprovals: PendingApprovalBriefItem[];
    cacheHealth: CacheHealthSummary;
  }): DiagnosticLikelyCause[] {
    const causes: DiagnosticLikelyCause[] = [];
    const configEvidence = new Set<string>();
    const transientEvidence = new Set<string>();
    const restartEvidence = new Set<string>();
    const runtimeEvidence = new Set<string>();
    const configSamples: string[] = [];
    const transientSamples: string[] = [];
    const restartSamples: string[] = [];
    const runtimeSamples: string[] = [];

    for (const err of input.recentErrors) {
      const hay = `${err.code} ${err.kind} ${err.message}`.toLowerCase();
      if (
        err.code === "runtime.shutdown"
        || err.code === "recovery.work_sessions_paused"
        || err.code === "recovery.work_session_paused"
        || err.code === "recovery.streaming_interrupted"
        || err.code === "recovery.pending_tools_marked_unknown"
        || hay.includes("process_restart")
      ) {
        if (err.traceId) restartEvidence.add(err.traceId);
        if (restartSamples.length < 2) restartSamples.push(`${err.code}: ${err.message}`);
      } else if (
        hay.includes("bark") && /(400|401|403|device|key|密钥|token)/.test(hay)
        || /(invalid_api_key|authentication_error|unauthorized|http_401|http_403|permission_denied|未授权|设备密钥)/.test(hay)
      ) {
        if (err.traceId) configEvidence.add(err.traceId);
        if (configSamples.length < 2) configSamples.push(`${err.code}: ${err.message}`);
      } else if (/(429|500|502|503|504|overloaded|rate_limit|econnreset|etimedout|network|provider_retry)/.test(hay)) {
        if (err.traceId) transientEvidence.add(err.traceId);
        if (transientSamples.length < 2) transientSamples.push(`${err.code}: ${err.message}`);
      } else {
        if (err.traceId) runtimeEvidence.add(err.traceId);
        if (runtimeSamples.length < 2) runtimeSamples.push(`${err.code}: ${err.message}`);
      }
    }

    if (restartSamples.length > 0) {
      causes.push({
        category: "process_restart",
        confidence: "high",
        summary: `后端进程发生重启或收到退出信号导致任务中断：${restartSamples.join("；")}`,
        evidenceTraceIds: Array.from(restartEvidence).slice(0, 4),
        suggestion: "属于后端进程重启触发的安全恢复暂停（非权限审批拦截）；核实任务进度后可继续，并检查外部是否有 launchctl、热重载或系统信号触发了重启。",
      });
    }

    if (configSamples.length > 0) {
      causes.push({
        category: "config_error",
        confidence: "high",
        summary: `配置或凭证问题：${configSamples.join("；")}`,
        evidenceTraceIds: Array.from(configEvidence).slice(0, 4),
        suggestion: "请在设置中核对对应密钥/权限（如 Bark 首页 Device Key 或 API Key），无需修改代码。",
      });
    }

    const waitingWork = input.activeOrWaitingWork.filter((w) => w.waitingForApproval);
    const acpWaitingRuns = input.recentRuns.filter((r) => r.acpSummary?.waitReason === "awaiting_human_permission");
    if (input.pendingApprovals.length > 0 || waitingWork.length > 0 || acpWaitingRuns.length > 0) {
      causes.push({
        category: "expected_human_wait",
        confidence: "high",
        summary: `当前有 ${input.pendingApprovals.length} 项待审批操作${waitingWork.length > 0 ? `，${waitingWork.length} 个后台任务正在等待人工确认` : ""}。`,
        evidenceTraceIds: acpWaitingRuns.map((r) => r.traceId).slice(0, 4),
        suggestion: "请在 Inbox 中批准或拒绝对应审批卡，任务会自动继续。",
      });
    }

    if (transientSamples.length > 0) {
      causes.push({
        category: "provider_transient",
        confidence: "medium",
        summary: `上游模型/网络偶发波动：${transientSamples.join("；")}`,
        evidenceTraceIds: Array.from(transientEvidence).slice(0, 4),
        suggestion: "多为上游限流或短暂抖动，可稍后重试或切换模型槽位。",
      });
    }

    if (
      (input.cacheHealth.totalCalls >= 2 && input.cacheHealth.totalInputTokens >= 2048 && input.cacheHealth.overallHitPct < 35)
      || input.cacheHealth.zeroCacheCalls >= 2
    ) {
      causes.push({
        category: "cache_miss",
        confidence: "medium",
        summary: `近 ${input.cacheHealth.windowHours}h Prompt Cache 命中率偏低（${input.cacheHealth.overallHitPct}%，0% 命中 ${input.cacheHealth.zeroCacheCalls} 次）。`,
        evidenceTraceIds: input.cacheHealth.recentZeroCacheTraceIds.slice(0, 4),
        suggestion: "检查中转 relay 的 prompt_cache_key 透传或前缀稳定性（可用 view='context_diff' 核查）。",
      });
    }

    if (runtimeSamples.length > 0 || input.stuckRunning.length > 0) {
      for (const st of input.stuckRunning) runtimeEvidence.add(st.traceId);
      causes.push({
        category: "runtime_bug",
        confidence: "high",
        summary: input.stuckRunning.length > 0 && runtimeSamples.length === 0
          ? `检测到 ${input.stuckRunning.length} 条长时间未关闭的 running 轨迹（可能存在卡死或孤儿任务）。`
          : `运行时异常：${runtimeSamples.join("；")}`,
        evidenceTraceIds: Array.from(runtimeEvidence).slice(0, 4),
        suggestion: "可用 runtime_audit_inspect(section='trace', traceId=对应ID, view='summary'|'acp_summary') 查看根因。",
      });
    }

    return causes;
  }

  /** Deterministically trims low-priority lists so JSON output ALWAYS stays strictly below `maxChars` (zero spill!). */
  private fitObjectToCharBudget(obj: Record<string, unknown>, maxChars: number): Record<string, unknown> {
    if (JSON.stringify(obj).length <= maxChars) return obj;
    const copy: Record<string, unknown> = structuredClone(obj);

    // Pass 1: compact verbose sub-fields inside `recentRuns` & `cacheHealth` before dropping items!
    if (copy.cacheHealth && typeof copy.cacheHealth === "object") {
      const ch = copy.cacheHealth as Record<string, unknown>;
      if (Array.isArray(ch.recentZeroCacheTraceIds) && ch.recentZeroCacheTraceIds.length > 2) {
        ch.recentZeroCacheTraceIds = ch.recentZeroCacheTraceIds.slice(0, 2);
      }
    }
    if (Array.isArray(copy.recentRuns)) {
      const runsArr = copy.recentRuns as Array<Record<string, unknown>>;
      for (let i = 0; i < runsArr.length; i += 1) {
        const run = runsArr[i]!;
        const maxLinks = i === 0 ? 4 : 1;
        if (Array.isArray(run.linkedTraces) && run.linkedTraces.length > maxLinks) {
          run.linkedTraces = run.linkedTraces.slice(0, maxLinks);
          copy.truncated = true;
        }
        if (Array.isArray(run.toolSummary) && run.toolSummary.length > 3) {
          run.toolSummary = run.toolSummary.slice(0, 3);
          copy.truncated = true;
        }
      }
      if (JSON.stringify(copy).length <= maxChars) return copy;
      // Clear secondary linkedTraces on older runs (i >= 1) BEFORE dropping recentRuns below 6-8!
      for (let i = 1; i < runsArr.length; i += 1) {
        const run = runsArr[i]!;
        if (Array.isArray(run.linkedTraces) && run.linkedTraces.length > 0) {
          run.linkedTraces = [];
          copy.truncated = true;
        }
      }
      if (JSON.stringify(copy).length <= maxChars) return copy;
      // Keep up to 6 recent runs before trimming lower-priority lists
      while (runsArr.length > 6 && JSON.stringify(copy).length > maxChars) {
        runsArr.pop();
        copy.truncated = true;
      }
      if (JSON.stringify(copy).length <= maxChars) return copy;
    }

    // Pass 2: trim lower-priority top-level arrays while keeping up to 4 recentErrors & 6 recentRuns!
    const trimOrder: Array<[string, number]> = [
      ["auditEvents", 1],
      ["blobSummary", 1],
      ["spans", 2],
      ["stepDiffs", 1],
      ["linkedTraces", 2],
      ["acpSpans", 1],
      ["activeOrWaitingWork", 2],
      ["pendingApprovals", 2],
      ["recentErrors", 4],
      ["recentRuns", 6],
    ];
    for (const [key, minKeep] of trimOrder) {
      const val = copy[key];
      if (!Array.isArray(val)) continue;
      while (val.length > minKeep && JSON.stringify(copy).length > maxChars) {
        val.pop();
        copy.truncated = true;
      }
      if (JSON.stringify(copy).length <= maxChars) return copy;
    }

    // Pass 3: compact `cacheHealth.byLane` and clip verbose cause text before dropping recentRuns below 6.
    if (copy.cacheHealth && typeof copy.cacheHealth === "object") {
      (copy.cacheHealth as Record<string, unknown>).byLane = {};
      copy.truncated = true;
      if (JSON.stringify(copy).length <= maxChars) return copy;
    }
    if (Array.isArray(copy.likelyCauses)) {
      for (const cause of copy.likelyCauses as Array<Record<string, unknown>>) {
        if (typeof cause.suggestion === "string" && cause.suggestion.length > 48) {
          cause.suggestion = `${cause.suggestion.slice(0, 47)}…`;
          copy.truncated = true;
        }
      }
      if (JSON.stringify(copy).length <= maxChars) return copy;
    }
    for (const [key, minKeep] of [["recentErrors", 3], ["recentRuns", 3], ["recentErrors", 1], ["recentRuns", 1]] as const) {
      const val = copy[key];
      if (!Array.isArray(val)) continue;
      while (val.length > minKeep && JSON.stringify(copy).length > maxChars) {
        val.pop();
        copy.truncated = true;
      }
      if (JSON.stringify(copy).length <= maxChars) return copy;
    }
    if (copy.historicalContextSummary && typeof copy.historicalContextSummary === "object") {
      const hist = copy.historicalContextSummary as Record<string, unknown>;
      if (Array.isArray(hist.includedDynamicBlocks)) {
        hist.includedDynamicBlocks = (hist.includedDynamicBlocks as Array<Record<string, unknown>>).map((b) => ({
          name: b.name,
          tokenEstimate: b.tokenEstimate,
          ...(typeof b.publicPreview === "string" ? { publicPreview: clipStr(b.publicPreview, 120) } : {}),
        }));
        copy.truncated = true;
      }
    }
    return copy;
  }

  public listRecentErrors(options: { code?: string; since?: string; limit?: number } = {}): Array<TraceSpanRow & { rootKind: string; fingerprintId: string | null }> {
    const db = this.getDb();
    if (!db) return [];
    const lim = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 30)));
    const clauses = ["r.deleted_at IS NULL", "(s.status = 'error' OR s.error_code IS NOT NULL)"];
    const args: Array<string | number> = [];
    if (options.code?.trim()) {
      clauses.push("(s.error_code = ? OR s.error_class = ?)");
      args.push(options.code.trim(), options.code.trim());
    }
    if (options.since?.trim()) {
      clauses.push("s.started_at >= ?");
      args.push(options.since.trim());
    }
    args.push(lim);
    const rows = db.query<RawRow, Array<string | number>>(
      `SELECT s.*, r.root_kind, r.fingerprint_id
       FROM trace_spans s
       JOIN trace_runs r ON r.trace_id = s.trace_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY s.started_at DESC
       LIMIT ?`,
    ).all(...args);
    return rows.filter(row => this.getStore().allowDiagnostics(row.session_id as string | null)).map((row) => ({
      ...mapSpan(row),
      rootKind: String(row.root_kind),
      fingerprintId: row.fingerprint_id == null ? null : String(row.fingerprint_id),
    }));
  }

  private resolveFingerprintId(selector: string): string | null {
    const db = this.getDb();
    if (!db) return null;
    const clean = selector.trim();
    if (!clean) return null;
    const exact = db.query<{ fingerprint_id: string }, [string]>("SELECT fingerprint_id FROM runtime_fingerprints WHERE fingerprint_id = ?").get(clean);
    if (exact) return exact.fingerprint_id;
    const byPrefix = db.query<{ fingerprint_id: string }, [string, string]>(
      "SELECT fingerprint_id FROM runtime_fingerprints WHERE fingerprint_id LIKE ? OR git_sha LIKE ? ORDER BY created_at DESC LIMIT 1",
    ).get(`${clean}%`, `${clean}%`);
    return byPrefix?.fingerprint_id ?? null;
  }

  public computeFingerprintMetrics(selector: string): FingerprintMetrics | null {
    const db = this.getDb();
    if (!db) return null;
    const fpId = this.resolveFingerprintId(selector);
    if (!fpId) return null;
    const fp = this.getFingerprint(fpId);
    if (!fp) return null;

    const runs = db.query<{ status: string }, [string]>(
      "SELECT status FROM trace_runs WHERE fingerprint_id = ? AND deleted_at IS NULL",
    ).all(fpId);
    const modelSpans = db.query<{ status: string; error_code: string | null; summary_json: string }, [string]>(
      `SELECT s.status, s.error_code, s.summary_json
       FROM trace_spans s
       JOIN trace_runs r ON r.trace_id = s.trace_id
       WHERE r.fingerprint_id = ? AND r.deleted_at IS NULL AND s.kind = 'model'`,
    ).all(fpId);

    const ttfts: number[] = [];
    const latencies: number[] = [];
    let modelErrorCount = 0;
    let retrySpanCount = 0;
    let truncatedCount = 0;
    let totalInput = 0;
    let totalCached = 0;
    let totalOutput = 0;
    let totalCost = 0;
    const errorCodeBreakdown: Record<string, number> = {};

    for (const s of modelSpans) {
      const sum = parseJsonObj(s.summary_json);
      if (s.status === "error") {
        modelErrorCount += 1;
        const code = s.error_code ?? "unknown";
        errorCodeBreakdown[code] = (errorCodeBreakdown[code] ?? 0) + 1;
      }
      if (Number(sum.retryCount ?? 0) > 0) retrySpanCount += 1;
      if (sum.truncated === true) truncatedCount += 1;
      if (typeof sum.ttftMs === "number" && Number.isFinite(sum.ttftMs)) ttfts.push(sum.ttftMs);
      if (typeof sum.latencyMs === "number" && Number.isFinite(sum.latencyMs)) latencies.push(sum.latencyMs);
      const usage = sum.usage && typeof sum.usage === "object" ? (sum.usage as Record<string, unknown>) : null;
      if (usage) {
        totalInput += Number(usage.inputTokens ?? 0);
        totalCached += Number(usage.cachedTokens ?? 0);
        totalOutput += Number(usage.outputTokens ?? 0);
        totalCost += Number(usage.estimatedCostUsd ?? 0);
      }
    }

    const denom = Math.max(1, modelSpans.length);
    return {
      fingerprintId: fp.fingerprintId,
      gitSha: fp.gitSha,
      dirtyTree: fp.dirtyTree,
      runCount: runs.length,
      errorRunCount: runs.filter((r) => r.status === "error").length,
      modelSpanCount: modelSpans.length,
      modelErrorCount,
      modelErrorRate: modelSpans.length > 0 ? round4(modelErrorCount / denom) : 0,
      retrySpanCount,
      retryRate: modelSpans.length > 0 ? round4(retrySpanCount / denom) : 0,
      truncatedCount,
      truncationRate: modelSpans.length > 0 ? round4(truncatedCount / denom) : 0,
      ttftP50Ms: percentile(ttfts, 50),
      ttftP95Ms: percentile(ttfts, 95),
      latencyP50Ms: percentile(latencies, 50),
      latencyP95Ms: percentile(latencies, 95),
      cacheHitRate: totalInput > 0 ? round4(totalCached / totalInput) : 0,
      avgInputTokens: modelSpans.length > 0 ? Math.round(totalInput / denom) : 0,
      avgOutputTokens: modelSpans.length > 0 ? Math.round(totalOutput / denom) : 0,
      avgCostUsd: modelSpans.length > 0 ? Number((totalCost / denom).toFixed(6)) : 0,
      errorCodeBreakdown,
    };
  }

  public compareFingerprints(fromSelector: string, toSelector: string): FingerprintCompareReport | null {
    const from = this.computeFingerprintMetrics(fromSelector);
    const to = this.computeFingerprintMetrics(toSelector);
    if (!from || !to) return null;
    return {
      from,
      to,
      delta: {
        modelErrorRateDelta: round4(to.modelErrorRate - from.modelErrorRate),
        retryRateDelta: round4(to.retryRate - from.retryRate),
        truncationRateDelta: round4(to.truncationRate - from.truncationRate),
        ttftP50MsDelta: from.ttftP50Ms !== null && to.ttftP50Ms !== null ? to.ttftP50Ms - from.ttftP50Ms : null,
        ttftP95MsDelta: from.ttftP95Ms !== null && to.ttftP95Ms !== null ? to.ttftP95Ms - from.ttftP95Ms : null,
        cacheHitRateDelta: round4(to.cacheHitRate - from.cacheHitRate),
        avgInputTokensDelta: to.avgInputTokens - from.avgInputTokens,
        avgOutputTokensDelta: to.avgOutputTokens - from.avgOutputTokens,
        avgCostUsdDelta: Number((to.avgCostUsd - from.avgCostUsd).toFixed(6)),
      },
    };
  }
}
