import type { Database } from "bun:sqlite";
import type { AuditEventRecord } from "../../types.ts";
import { formatLocalTimestamp } from "../core/rolling_context.ts";
import type { TraceStore } from "./trace_store.ts";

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

export interface TraceTimelineResult {
  run: TraceRunRow;
  fingerprint: FingerprintSummaryRow | null;
  spans: TraceSpanRow[];
  refs: Array<{ spanId: string; refType: string; refId: string }>;
  blobs: TraceBlobMetaRow[];
  links: { outgoing: TraceLinkRow[]; incoming: TraceLinkRow[] };
  linkedTraces: Array<{ depth: number; direction: "outgoing" | "incoming"; relation: string; run: TraceRunRow; spanCount: number }>;
  auditEvents: AuditEventRecord[];
  truncatedSpans: boolean;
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

export class TraceQueryService {
  constructor(
    private readonly store: TraceStore,
    private readonly listAuditEventsFn?: (limit?: number) => AuditEventRecord[],
  ) {}

  private getDb(): Database | null {
    return this.store.getReadableDb();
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
    const depthLimit = Math.min(4, Math.max(0, Math.trunc(options.depth ?? 1)));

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

    // Bounded DAG BFS traversal (default depth 1, max 4)
    const linkedTraces: TraceTimelineResult["linkedTraces"] = [];
    if (depthLimit > 0) {
      const visited = new Set<string>([traceId]);
      const frontier: Array<{ id: string; depth: number }> = [{ id: traceId, depth: 0 }];
      while (frontier.length > 0 && linkedTraces.length < 40) {
        const cur = frontier.shift()!;
        if (cur.depth >= depthLimit) continue;
        const outLinks = db.query<RawRow, [string]>("SELECT * FROM trace_links WHERE from_trace_id = ?").all(cur.id).map(mapLink);
        const inLinks = db.query<RawRow, [string]>("SELECT * FROM trace_links WHERE to_trace_id = ?").all(cur.id).map(mapLink);
        for (const [direction, linkList] of [["outgoing", outLinks], ["incoming", inLinks]] as const) {
          for (const link of linkList) {
            const peerId = direction === "outgoing" ? link.toTraceId : link.fromTraceId;
            if (visited.has(peerId)) continue;
            visited.add(peerId);
            const peerRow = db.query<RawRow, [string]>("SELECT * FROM trace_runs WHERE trace_id = ? AND deleted_at IS NULL").get(peerId);
            if (!peerRow) continue;
            const spanCount = db.query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM trace_spans WHERE trace_id = ?").get(peerId)?.c ?? 0;
            linkedTraces.push({ depth: cur.depth + 1, direction, relation: link.relation, run: mapRun(peerRow), spanCount });
            frontier.push({ id: peerId, depth: cur.depth + 1 });
          }
        }
      }
    }

    const auditEvents = this.listAuditEventsFn
      ? this.listAuditEventsFn(200).filter((e) => e.traceId === traceId).slice(0, 50)
      : [];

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
      clauses.push("EXISTS (SELECT 1 FROM trace_refs rf WHERE rf.trace_id = r.trace_id AND rf.ref_type = ? AND rf.ref_id = ?)");
      args.push(refType, refId.trim());
    };

    addRefClause("message", query.messageId);
    addRefClause("task", query.taskId);
    addRefClause("approval", query.approvalId);
    addRefClause("client_request", query.clientRequestId);

    if (query.sessionId?.trim()) {
      clauses.push("(r.session_id = ? OR EXISTS (SELECT 1 FROM trace_refs rf WHERE rf.trace_id = r.trace_id AND rf.ref_type = 'session' AND rf.ref_id = ?))");
      args.push(query.sessionId.trim(), query.sessionId.trim());
    }
    if (query.errorCode?.trim()) {
      clauses.push("EXISTS (SELECT 1 FROM trace_spans s WHERE s.trace_id = r.trace_id AND (s.error_code = ? OR s.error_class = ?))");
      args.push(query.errorCode.trim(), query.errorCode.trim());
    }
    if (query.fingerprintId?.trim()) {
      clauses.push("r.fingerprint_id LIKE ?");
      args.push(`${query.fingerprintId.trim()}%`);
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
      SELECT r.*,
        (SELECT COUNT(*) FROM trace_spans s WHERE s.trace_id = r.trace_id) AS span_count,
        (SELECT COUNT(*) FROM trace_spans s WHERE s.trace_id = r.trace_id AND s.status = 'error') AS error_count,
        (SELECT s.error_code FROM trace_spans s WHERE s.trace_id = r.trace_id AND s.error_code IS NOT NULL ORDER BY s.event_seq DESC LIMIT 1) AS last_error_code
      FROM trace_runs r
      WHERE ${clauses.join(" AND ")}
      ORDER BY r.root_at DESC
      LIMIT ?
    `;
    args.push(lim);
    return db.query<RawRow, Array<string | number>>(sql).all(...args).map((row) => ({
      ...mapRun(row),
      spanCount: Number(row.span_count ?? 0),
      errorCount: Number(row.error_count ?? 0),
      lastErrorCode: row.last_error_code == null ? null : String(row.last_error_code),
    }));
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
    return rows.map((row) => ({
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
