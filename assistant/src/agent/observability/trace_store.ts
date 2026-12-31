import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { KernelDatabase } from "../../kernel/db.ts";
import type {
  ContextManifest,
  DeviceContext,
  KernelModelTraceComplete,
  KernelModelTraceError,
  KernelModelTraceStart,
  KernelProviderRetryEvent,
  KernelToolTraceSink,
  KernelTraceSink,
  KernelWireCaptureInput,
  ProviderRetryDetail,
  StoredDataClass,
  TraceBlobSourceRef,
  TraceLinkRelation,
  TraceRootKind,
} from "../../types.ts";
import { stripTaskSourceBlock } from "../model_wire/task_source.ts";
import { computeRuntimeFingerprint, type RuntimeFingerprintInput, type RuntimeFingerprintRecord } from "./fingerprint.ts";
import { compactNdjsonForArchive, MAX_STORED_NDJSON_BYTES } from "./acp_frame_archive.ts";
import { extractWhitelistedHeaders, REDACTION_VERSION, redactNdjsonLines, redactSecretString, redactUnknown } from "./redaction.ts";
import {
  getCurrentTraceContext,
  isValidSpanId,
  isValidTraceId,
  newSpanId,
  newTraceId,
  parseTraceCarrier,
  TRACE_LINK_RELATIONS,
} from "./trace_context.ts";

export type DebugWireCaptureMode = "off" | "errors_only" | "24h";

export interface TraceStoreOptions {
  allowGlobalDiagnostics?: (sessionId: string) => boolean;
  dataDir: string;
  fingerprintProvider?: () => RuntimeFingerprintInput;
  getDynamicSecrets?: () => string[];
  debugWireCapture?: DebugWireCaptureMode;
  flushIntervalMs?: number;
  maxQueueSize?: number;
}

export interface TraceHealthSnapshot {
  ok: boolean;
  degraded: boolean;
  reason: string | null;
  lastDegradedAt: string | null;
  lastDegradedReason: string | null;
  queuedOps: number;
  droppedOps: number;
  spoolFiles: number;
  fingerprintId: string | null;
  debugWireCapture: DebugWireCaptureMode;
  sidecarPath: string;
}

export interface StartTraceRunParams {
  traceId?: string;
  rootKind: TraceRootKind;
  clientRequestId?: string | null;
  sessionId?: string | null;
  messageId?: string | null;
  taskId?: string | null;
  taskRevision?: number | null;
  startedAt?: string;
}

export interface RecordSpanParams {
  spanId?: string;
  traceId: string;
  parentSpanId?: string | null;
  kind: string;
  name: string;
  status?: "running" | "ok" | "error" | "aborted" | "skipped" | "orphaned";
  startedAt?: string;
  endedAt?: string | null;
  sessionId?: string | null;
  messageId?: string | null;
  taskId?: string | null;
  taskRevision?: number | null;
  attemptId?: string | null;
  operationId?: string | null;
  approvalId?: string | null;
  learningEventId?: string | null;
  errorCode?: string | null;
  errorClass?: string | null;
  summary?: Record<string, unknown>;
  priority?: "critical" | "low";
}

export interface FinishSpanParams {
  spanId: string;
  traceId: string;
  status: "ok" | "error" | "aborted" | "skipped";
  endedAt?: string;
  errorCode?: string | null;
  errorClass?: string | null;
  summaryPatch?: Record<string, unknown>;
}

export interface LinkTraceParams {
  fromTraceId: string;
  toTraceId: string;
  fromSpanId?: string | null;
  toSpanId?: string | null;
  relation: TraceLinkRelation;
  metadata?: Record<string, unknown>;
}

export interface PutBlobParams {
  traceId: string;
  spanId: string;
  role: string;
  kind: string;
  payload: unknown;
  dataClass?: StoredDataClass;
  ttlHours?: number;
  sourceRefs?: Array<{ sourceKind: string; sourceId: string; sourceVersion?: string | null; sensitive?: boolean }>;
}

export interface TraceTombstoneRecord {
  tombstoneId: string;
  scopeKind: string;
  scopeValue: string;
  sourceRef: string | null;
  createdAt: string;
  reason: string;
}

export interface TraceForgetReport {
  tombstonesWritten: number;
  tombstonedBlobs: number;
  deletedBlobFiles: number;
  deletedRunFiles: number;
  scrubbedExportLines: number;
  redactedSpans: number;
}

export interface TraceRestoreReconcileReport {
  mergedTombstones: number;
  tombstonedBlobs: number;
  deletedBlobFiles: number;
  deletedRunFiles: number;
  scrubbedExportLines: number;
  orphanedTraces: number;
}

export interface TraceGcReport {
  dryRun: boolean;
  deletedRuns: number;
  deletedSpans: number;
  deletedBlobs: number;
  deletedBlobFiles: number;
  deletedRunFiles: number;
  preservedFixtureBlobs: number;
  incrementalVacuumRan: boolean;
}

export interface ClientDiagnosticInput {
  clientRequestId?: string | null;
  traceId?: string | null;
  device?: DeviceContext;
  clientVersion?: string | null;
  errorKind: string;
  websocketState?: string | null;
  networkState?: string | null;
  decodeTarget?: string | null;
  summary: string;
}

type QueuedOp =
  | { priority: "critical"; kind: "upsert_fingerprint"; fp: RuntimeFingerprintRecord }
  | { priority: "critical"; kind: "start_run"; run: Required<Pick<StartTraceRunParams, "traceId" | "rootKind">> & StartTraceRunParams & { fingerprintId: string | null; at: string } }
  | { priority: "critical"; kind: "finish_run"; traceId: string; status: string; at: string }
  | { priority: "critical" | "low"; kind: "start_span"; span: RecordSpanParams & { spanId: string; eventSeq: number; startedAt: string; status: string } }
  | { priority: "critical"; kind: "finish_span"; finish: FinishSpanParams & { endedAt: string } }
  | { priority: "critical"; kind: "add_ref"; traceId: string; spanId: string; refType: string; refId: string }
  | { priority: "critical"; kind: "add_link"; link: LinkTraceParams & { createdAt: string } }
  | { priority: "critical"; kind: "put_blob"; blobHash: string; kindName: string; mime: string; compression: string; sizeBytes: number; inlinePayload: Uint8Array | null; fileRelPath: string | null; dataClass: StoredDataClass; createdAt: string; expiresAt: string; spanId: string; role: string; sourceRefs: Array<{ sourceKind: string; sourceId: string; sourceVersion?: string | null; sensitive?: boolean }> }
  | { priority: "critical"; kind: "tombstone"; tombstoneId: string; scopeKind: string; scopeValue: string; sourceRef: string | null; createdAt: string; reason: string };

const INLINE_BLOB_THRESHOLD_BYTES = 16_384;
const DEFAULT_MAX_QUEUE = 4096;
const DEFAULT_FLUSH_INTERVAL_MS = 500;
const CLIENT_DIAG_RATE_LIMIT_PER_MIN = 30;
const CLIENT_DIAG_VALID_KINDS = new Set([
  "decode_error",
  "network_error",
  "ws_disconnect",
  "ws_gap",
  "send_failed",
  "auth_error",
  "ui_desync",
  "other",
]);

const TRACE_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA busy_timeout = 2000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS runtime_fingerprints (
  fingerprint_id TEXT PRIMARY KEY,
  full_hash TEXT NOT NULL UNIQUE,
  git_sha TEXT NOT NULL,
  dirty_tree INTEGER NOT NULL DEFAULT 0,
  app_version TEXT NOT NULL,
  bun_version TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  prompt_protocol_hash TEXT NOT NULL,
  context_policy_hash TEXT NOT NULL,
  memory_ranking_hash TEXT NOT NULL,
  router_policy_hash TEXT NOT NULL,
  learning_protocol_hash TEXT NOT NULL,
  model_slots_json TEXT NOT NULL DEFAULT '{}',
  acp_agents_json TEXT NOT NULL DEFAULT '{}',
  feature_flags_hash TEXT NOT NULL,
  redaction_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trace_runs (
  trace_id TEXT PRIMARY KEY,
  fingerprint_id TEXT REFERENCES runtime_fingerprints(fingerprint_id),
  root_kind TEXT NOT NULL,
  root_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  client_request_id TEXT,
  session_id TEXT,
  message_id TEXT,
  task_id TEXT,
  task_revision INTEGER,
  redaction_version INTEGER NOT NULL DEFAULT 1,
  schema_version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_trace_runs_root_at ON trace_runs(root_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_runs_session ON trace_runs(session_id, root_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_runs_fingerprint ON trace_runs(fingerprint_id, root_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_runs_client_req ON trace_runs(client_request_id);
CREATE INDEX IF NOT EXISTS idx_trace_runs_last_at ON trace_runs(last_at);
CREATE INDEX IF NOT EXISTS idx_trace_runs_status_last_at ON trace_runs(status, last_at);
CREATE INDEX IF NOT EXISTS idx_trace_runs_message ON trace_runs(message_id);

CREATE TABLE IF NOT EXISTS trace_spans (
  span_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL REFERENCES trace_runs(trace_id) ON DELETE CASCADE,
  parent_span_id TEXT,
  event_seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  session_id TEXT,
  message_id TEXT,
  task_id TEXT,
  task_revision INTEGER,
  attempt_id TEXT,
  operation_id TEXT,
  approval_id TEXT,
  learning_event_id TEXT,
  error_code TEXT,
  error_class TEXT,
  summary_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_trace_spans_trace_seq ON trace_spans(trace_id, event_seq ASC);
CREATE INDEX IF NOT EXISTS idx_trace_spans_trace_started ON trace_spans(trace_id, started_at);
CREATE INDEX IF NOT EXISTS idx_trace_spans_kind_started ON trace_spans(kind, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_spans_session ON trace_spans(session_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_spans_message ON trace_spans(message_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_spans_task ON trace_spans(task_id, task_revision, attempt_id);
CREATE INDEX IF NOT EXISTS idx_trace_spans_approval ON trace_spans(approval_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_spans_error ON trace_spans(error_code, started_at DESC);

CREATE TABLE IF NOT EXISTS trace_links (
  from_trace_id TEXT NOT NULL,
  to_trace_id TEXT NOT NULL,
  from_span_id TEXT,
  to_span_id TEXT,
  relation TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (from_trace_id, to_trace_id, relation)
);

CREATE INDEX IF NOT EXISTS idx_trace_links_from ON trace_links(from_trace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_links_to ON trace_links(to_trace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_links_from_trace ON trace_links(from_trace_id);
CREATE INDEX IF NOT EXISTS idx_trace_links_to_trace ON trace_links(to_trace_id);

CREATE TABLE IF NOT EXISTS trace_refs (
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  ref_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  PRIMARY KEY (trace_id, span_id, ref_type, ref_id)
);

CREATE INDEX IF NOT EXISTS idx_trace_refs_lookup ON trace_refs(ref_type, ref_id);
CREATE INDEX IF NOT EXISTS idx_trace_refs_trace ON trace_refs(trace_id);

CREATE TABLE IF NOT EXISTS trace_blobs (
  blob_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/json',
  compression TEXT NOT NULL DEFAULT 'gzip',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  payload BLOB,
  file_rel_path TEXT,
  data_class TEXT NOT NULL DEFAULT 'personal',
  redaction_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  tombstoned_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_trace_blobs_expires ON trace_blobs(expires_at ASC);

CREATE TABLE IF NOT EXISTS trace_blob_refs (
  blob_hash TEXT NOT NULL REFERENCES trace_blobs(blob_hash) ON DELETE CASCADE,
  span_id TEXT NOT NULL,
  role TEXT NOT NULL,
  source_kind TEXT NOT NULL DEFAULT 'none',
  source_id TEXT NOT NULL DEFAULT '',
  source_version TEXT,
  sensitive INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (blob_hash, span_id, role, source_kind, source_id)
);

CREATE INDEX IF NOT EXISTS idx_trace_blob_refs_span ON trace_blob_refs(span_id);
CREATE INDEX IF NOT EXISTS idx_trace_blob_refs_source ON trace_blob_refs(source_kind, source_id);
CREATE INDEX IF NOT EXISTS idx_trace_blob_refs_source_id ON trace_blob_refs(source_id);

CREATE TABLE IF NOT EXISTS trace_tombstones (
  tombstone_id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL,
  scope_value TEXT NOT NULL,
  source_ref TEXT,
  created_at TEXT NOT NULL,
  reason TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trace_tombstones_scope ON trace_tombstones(scope_kind, scope_value);
`;

function nowIso(): string {
  return new Date().toISOString();
}

function addHoursIso(hours: number, base = Date.now()): string {
  return new Date(base + hours * 3_600_000).toISOString();
}

function isCorruptionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(msg);
}

function inferSyntheticRootKind(ev: KernelModelTraceStart): TraceRootKind {
  const lane = (ev.cacheLane ?? "").trim().toLowerCase();
  if (lane === "decision_point_eval" || lane === "decision_point_judge" || lane.startsWith("decision_point_")) return "replay";
  if (lane === "dreaming" || lane.startsWith("dreaming")) return "dreaming";
  if (lane === "side_distill" || lane.startsWith("side_distill")) return "side_distill";
  if (lane === "self_evolution" || lane.startsWith("evolution")) return "self_evolution";
  if (lane === "digest" || lane === "work_distill" || lane === "work_handoff") return "work_handoff";
  if (lane === "learning_extract" || lane.startsWith("learning")) return "learning_event";
  if (ev.taskKind === "side_chat") return "side_distill";
  if (ev.roleSlot === "utility") return "learning_event";
  return "user_turn";
}

export interface OrphanRunningReconcileReport {
  checked: number;
  markedOrphaned: number;
  traceIds: string[];
}

export interface ToolSpillCleanupReport {
  scannedFiles: number;
  deletedFiles: number;
  reclaimedBytes: number;
}

export { cleanupExpiredToolReplays } from "../replay/tool_replay_store.ts";

const MANAGED_SPILL_FILE_RE = /^spl_[a-zA-Z0-9_-]+\.(?:txt|meta\.json)$/;

/**
 * Deletes expired files under `<dataDir>/tool_spills/` older than `maxAgeMs` (default 7 days).
 * Performs strictly ZERO writes when the directory does not exist or no files are expired.
 */
export function cleanupExpiredToolSpills(
  dataDir: string,
  maxAgeMs = 7 * 86_400_000,
  options: { nowMs?: number; dryRun?: boolean } = {},
): ToolSpillCleanupReport {
  const spillsDir = path.join(path.resolve(dataDir), "tool_spills");
  if (!fs.existsSync(spillsDir)) {
    return { scannedFiles: 0, deletedFiles: 0, reclaimedBytes: 0 };
  }
  const nowMs = options.nowMs ?? Date.now();
  const cutoffMs = nowMs - Math.max(0, maxAgeMs);
  const dryRun = options.dryRun === true;
  let scannedFiles = 0;
  let deletedFiles = 0;
  let reclaimedBytes = 0;

  try {
    for (const entry of fs.readdirSync(spillsDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (!MANAGED_SPILL_FILE_RE.test(entry.name)) continue;
      scannedFiles += 1;
      const fullPath = path.join(spillsDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffMs) {
          deletedFiles += 1;
          reclaimedBytes += stat.size;
          if (!dryRun) {
            fs.rmSync(fullPath, { force: true });
          }
        }
      } catch (statErr) {
        void statErr;
      }
    }
  } catch (dirErr) {
    void dirErr;
  }
  return { scannedFiles, deletedFiles, reclaimedBytes };
}

/**
 * Sidecar observability store (`data/assistant/trace/trace.sqlite`).
 * Strictly fail-open: sidecar I/O, locking, or corruption NEVER blocks or fails Alcor core operations.
 */
export class TraceStore {
  public readonly traceDir: string;
  public readonly dbPath: string;
  public readonly blobsDir: string;
  public readonly spoolDir: string;
  public readonly runsDir: string;
  public readonly exportsDir: string;
  public readonly replayExportPath: string;
  public readonly tombstonesPath: string;

  private db: Database | null = null;
  private queue: QueuedOp[] = [];
  private readonly maxQueueSize: number;
  private readonly flushIntervalMs: number;
  private readonly seqByTrace = new Map<string, number>();
  private readonly privateRuns = new Set<string>();
  private readonly activeRunIds = new Set<string>();
  private readonly syntheticModelRuns = new Map<string, { traceId: string; ownsRun: boolean; startedAtMs: number }>();
  private readonly lastManifestByTrace = new Map<string, { blobHash: string; structuralKey: string; stepIndex: number }>();
  private readonly retriesByModelSpan = new Map<string, ProviderRetryDetail[]>();
  private readonly clientDiagWindows = new Map<string, number[]>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private currentFingerprint: RuntimeFingerprintRecord | null = null;
  private degraded = false;
  private degradedReason: string | null = null;
  private lastDegradedAt: string | null = null;
  private lastDegradedReason: string | null = null;
  private droppedOps = 0;
  private debugWireCaptureMode: DebugWireCaptureMode;
  private debugWireCaptureExpiresAt: number | null = null;
  private closed = false;

  constructor(private readonly options: TraceStoreOptions) {
    this.traceDir = path.join(path.resolve(options.dataDir), "trace");
    this.dbPath = path.join(this.traceDir, "trace.sqlite");
    this.blobsDir = path.join(this.traceDir, "blobs");
    this.spoolDir = path.join(this.traceDir, "spool");
    this.runsDir = path.join(this.traceDir, "runs");
    this.exportsDir = path.join(this.traceDir, "exports");
    this.replayExportPath = path.join(this.exportsDir, "Alcor_Replay_Cases.jsonl");
    this.tombstonesPath = path.join(this.traceDir, "tombstones.jsonl");
    this.maxQueueSize = Math.max(256, options.maxQueueSize ?? DEFAULT_MAX_QUEUE);
    this.flushIntervalMs = Math.max(50, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.debugWireCaptureMode = options.debugWireCapture ?? "errors_only";

    this.initSidecar();
    this.refreshFingerprint();
    this.replaySpoolFiles();
  }

  private scheduleFlush(): void {
    if (this.closed || this.flushTimer !== null || this.queue.length === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private getSecrets(): string[] {
    try {
      return this.options.getDynamicSecrets?.().filter((s) => typeof s === "string" && s.trim().length >= 6) ?? [];
    } catch {
      return [];
    }
  }

  private initSidecar(): void {
    try {
      fs.mkdirSync(this.traceDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });
      const conn = new Database(this.dbPath, { create: true });
      conn.exec(TRACE_SCHEMA_SQL);
      const integrity = conn.query<{ quick_check: string }, []>("PRAGMA quick_check(1);").get()?.quick_check;
      if (integrity && integrity !== "ok") {
        conn.close();
        throw new Error(`SQLITE_CORRUPT: quick_check=${integrity}`);
      }
      this.db = conn;
      this.degraded = false;
      this.degradedReason = null;
    } catch (err) {
      this.handleSidecarFailure(err);
    }
  }

  private handleSidecarFailure(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.degraded = true;
    this.degradedReason = msg.slice(0, 240);
    this.lastDegradedAt = nowIso();
    this.lastDegradedReason = this.degradedReason;
    if (isCorruptionError(err)) {
      try { this.db?.close(); } catch { /* ignore */ }
      this.db = null;
      const stamp = Date.now();
      for (const suffix of ["", "-wal", "-shm"]) {
        const src = `${this.dbPath}${suffix}`;
        if (fs.existsSync(src)) {
          try { fs.renameSync(src, `${this.dbPath}.corrupt.${stamp}${suffix}`); } catch { /* ignore */ }
        }
      }
      try {
        fs.mkdirSync(this.traceDir, { recursive: true, mode: 0o700 });
        const fresh = new Database(this.dbPath, { create: true });
        fresh.exec(TRACE_SCHEMA_SQL);
        this.db = fresh;
      } catch (recreateErr) {
        this.db = null;
        this.degradedReason = `recreate_failed: ${recreateErr instanceof Error ? recreateErr.message : String(recreateErr)}`.slice(0, 240);
        this.lastDegradedReason = this.degradedReason;
      }
    }
  }

  public getDebugWireCaptureMode(): DebugWireCaptureMode {
    if (this.debugWireCaptureMode === "24h" && this.debugWireCaptureExpiresAt !== null && Date.now() > this.debugWireCaptureExpiresAt) {
      this.debugWireCaptureMode = "errors_only";
      this.debugWireCaptureExpiresAt = null;
    }
    return this.debugWireCaptureMode;
  }

  public getDebugWireCaptureExpiresAt(): string | null {
    this.getDebugWireCaptureMode();
    return this.debugWireCaptureExpiresAt ? new Date(this.debugWireCaptureExpiresAt).toISOString() : null;
  }

  public setDebugWireCaptureMode(mode: DebugWireCaptureMode): void {
    this.debugWireCaptureMode = mode;
    this.debugWireCaptureExpiresAt = mode === "24h" ? Date.now() + 24 * 3_600_000 : null;
    this.refreshFingerprint();
  }

  /**
   * Stores a component-level redacted wire capture (V1.1 §3.3 Hop 2):
   * separates static instructions/tools from per-message components so T5 Forget
   * tombstones only matching message/cognitive components without wiping static blocks.
   */
  public storeComponentWireCapture(params: {
    traceId: string;
    spanId: string;
    captureMode: DebugWireCaptureMode;
    trigger: "error" | "truncated" | "debug_24h";
    messageId?: string | null;
    wireCapture: KernelWireCaptureInput;
    ttlHours?: number;
  }): string | null {
    const wc = params.wireCapture;
    const ttlHours = params.ttlHours ?? 72;
    const instrHash = this.putBlob({
      traceId: params.traceId,
      spanId: params.spanId,
      role: "wire_instructions",
      kind: "wire_component",
      dataClass: "personal",
      ttlHours,
      payload: { instructionsHash: wc.instructionsHash, preview: wc.instructionsPreview },
      sourceRefs: [{ sourceKind: "static_prompt", sourceId: wc.instructionsHash, sensitive: false }],
    });
    const toolsHash = this.putBlob({
      traceId: params.traceId,
      spanId: params.spanId,
      role: "wire_tools",
      kind: "wire_component",
      dataClass: "public",
      ttlHours,
      payload: { toolsHash: wc.toolsHash, toolNames: wc.toolNames },
      sourceRefs: [{ sourceKind: "static_tools", sourceId: wc.toolsHash, sensitive: false }],
    });

    const messageComponents: Array<{ role: string; messageId: string | null; dataClass: string; blobHash: string | null }> = [];
    for (let idx = 0; idx < wc.messages.length; idx += 1) {
      const m = wc.messages[idx]!;
      const msgSourceId = m.messageId ?? (idx === wc.messages.length - 1 ? (params.messageId ?? "") : "");
      const compHash = this.putBlob({
        traceId: params.traceId,
        spanId: params.spanId,
        role: "wire_message_component",
        kind: "wire_component",
        dataClass: (m.dataClass === "public" || m.dataClass === "restricted" ? m.dataClass : "personal") as StoredDataClass,
        ttlHours,
        payload: {
          index: idx,
          messageId: m.messageId ?? null,
          role: m.role,
          dataClass: m.dataClass,
          content: stripTaskSourceBlock(m.content).slice(0, 1500),
        },
        sourceRefs: msgSourceId
          ? [{ sourceKind: "message", sourceId: msgSourceId, sensitive: true }]
          : [{ sourceKind: "wire_ephemeral", sourceId: `${params.spanId}:${idx}`, sensitive: true }],
      });
      messageComponents.push({ role: m.role, messageId: m.messageId ?? null, dataClass: m.dataClass, blobHash: compHash });
    }

    const cognitiveRefs: TraceBlobSourceRef[] = wc.recalledMemoryIds.map((id) => ({
      sourceKind: "cognitive_doc",
      sourceId: id,
      sensitive: true,
    }));

    return this.putBlob({
      traceId: params.traceId,
      spanId: params.spanId,
      role: "wire_capture",
      kind: "wire_capture_manifest",
      dataClass: wc.dataClass,
      ttlHours,
      payload: {
        captureMode: params.captureMode,
        trigger: params.trigger,
        instructionsBlobHash: instrHash,
        toolsBlobHash: toolsHash,
        recalledMemoryIds: wc.recalledMemoryIds,
        messageComponentBlobs: messageComponents,
      },
      sourceRefs: cognitiveRefs.length ? cognitiveRefs : [{ sourceKind: "wire_manifest", sourceId: params.spanId, sensitive: false }],
    });
  }

  /**
   * Records a lightweight Hop 2 ContextManifest span + gzipped blob with compact source taint:
   * - Deduplicates unchanged structural manifests across multi-step tool turns (step > 1 reuses step 1 blobHash).
   * - Avoids writing 60+ unchanged per-message `trace_blob_refs` rows on every step while preserving
   *   tombstone/forget cascades for the current turn messages, anchor/compaction boundaries, retired history,
   *   and ALL memory/rule candidates (including suppressed/excluded items).
   */
  public recordContextManifest(params: {
    traceId: string;
    parentSpanId: string;
    sessionId: string;
    messageId: string;
    manifest: ContextManifest;
    extraSourceRefs?: readonly TraceBlobSourceRef[];
  }): { spanId: string; blobHash: string | null } {
    if (!this.allowDiagnostics(params.sessionId)) throw new Error("Context manifests are disabled for private sessions.");
    const m = params.manifest;
    const includedMemories = m.memoryCandidates.filter((c) => c.decision === "included");
    const suppressedMemories = m.memoryCandidates.filter((c) => c.decision === "suppressed");
    const appliedRules = m.rules.filter((r) => r.decision === "applied");
    const candidateRules = m.rules.filter((r) => r.decision === "candidate");
    const suppressedRules = m.rules.filter((r) => r.decision === "suppressed");
    const excludedRules = m.rules.filter((r) => r.decision === "excluded");
    const conflictRules = m.rules.filter((r) => r.decision === "conflict");
    const now = nowIso();
    const spanId = newSpanId();

    const structuralKey = createHash("sha256")
      .update(
        JSON.stringify({
          instructionsHash: m.instructions.contentHash,
          itemOrderHash: m.history.itemOrderHash,
          windowAnchorMessageId: m.history.windowAnchorMessageId,
          compactionCutoffMessageId: m.history.compactionCutoffMessageId,
          historyMessageIds: m.history.messageIds,
          memoryCandidates: m.memoryCandidates,
          rules: m.rules,
          dynamicBlocks: m.dynamicBlocks,
          tools: m.tools,
          egress: m.egress,
        }),
        "utf8",
      )
      .digest("hex");

    const baseSummary: Record<string, unknown> = {
      stepIndex: m.stepIndex,
      wireInputHash: m.wireInputHash,
      instructionsHash: m.instructions.contentHash,
      itemOrderHash: m.history.itemOrderHash,
      windowAnchorMessageId: m.history.windowAnchorMessageId,
      compactionCutoffMessageId: m.history.compactionCutoffMessageId,
      historyMessageCount: m.history.messageIds.length,
      excludedMessageCount: m.history.excludedMessageCount,
      includedMemoryCount: includedMemories.length,
      suppressedMemoryCount: suppressedMemories.length,
      appliedRuleCount: appliedRules.length,
      candidateRuleCount: candidateRules.length,
      suppressedRuleCount: suppressedRules.length,
      excludedRuleCount: excludedRules.length,
      conflictRuleCount: conflictRules.length,
      toolCount: m.tools.length,
      tokenEstimate: m.tokenEstimate,
      egressScope: m.egress.scope,
      egressDataClass: m.egress.dataClass,
    };

    // Fast path for unchanged multi-step turns (step > 1): reuse step-1 blobHash, zero duplicate blob/ref bloat!
    const prevManifest = this.lastManifestByTrace.get(params.traceId);
    if (m.stepIndex > 1 && prevManifest && prevManifest.structuralKey === structuralKey) {
      this.startSpan({
        spanId,
        traceId: params.traceId,
        parentSpanId: params.parentSpanId,
        kind: "context_manifest",
        name: `context.manifest.step_${m.stepIndex}`,
        status: "ok",
        startedAt: now,
        endedAt: now,
        sessionId: params.sessionId,
        messageId: params.messageId,
        summary: {
          ...baseSummary,
          manifestBlobHash: prevManifest.blobHash,
          inheritedFromStep: prevManifest.stepIndex,
          deduplicated: true,
        },
      });
      return { spanId, blobHash: prevManifest.blobHash };
    }

    const taintMap = new Map<string, TraceBlobSourceRef>();
    const pushRef = (ref: TraceBlobSourceRef) => {
      const key = `${ref.sourceKind}:${ref.sourceId}`;
      if (!taintMap.has(key)) taintMap.set(key, ref);
    };
    pushRef({ sourceKind: "session", sourceId: params.sessionId, sensitive: false });
    if (params.messageId) {
      pushRef({ sourceKind: "message", sourceId: params.messageId, sensitive: true });
    }
    if (m.history.windowAnchorMessageId) {
      pushRef({ sourceKind: "message", sourceId: m.history.windowAnchorMessageId, sensitive: true });
    }
    if (m.history.compactionCutoffMessageId) {
      pushRef({ sourceKind: "message", sourceId: m.history.compactionCutoffMessageId, sensitive: true });
    }
    // Keep compact tail message refs (current turn user/steer/assistant messages) instead of 60+ unchanged older IDs.
    for (const msgId of m.history.messageIds.slice(-4)) {
      pushRef({ sourceKind: "message", sourceId: msgId, sensitive: true });
    }
    for (const mem of m.memoryCandidates) {
      const sourceKind = mem.source === "retired_history" ? "message" : "cognitive_doc";
      pushRef({ sourceKind, sourceId: mem.id, sourceVersion: mem.version != null ? String(mem.version) : null, sensitive: true });
      if (mem.decision === "included") {
        this.addRef(params.traceId, spanId, sourceKind, mem.id);
      }
    }
    for (const rule of m.rules) {
      pushRef({ sourceKind: "cognitive_doc", sourceId: rule.id, sourceVersion: rule.version != null ? String(rule.version) : null, sensitive: true });
      if (rule.decision === "applied" || rule.decision === "candidate") {
        this.addRef(params.traceId, spanId, "cognitive_doc", rule.id);
      }
    }
    for (const ref of params.extraSourceRefs ?? []) pushRef(ref);

    const blobHash = this.putBlob({
      traceId: params.traceId,
      spanId,
      role: "context_manifest",
      kind: "context_manifest",
      dataClass: m.egress.dataClass,
      ttlHours: 24 * 14,
      payload: m,
      sourceRefs: Array.from(taintMap.values()),
    });

    this.startSpan({
      spanId,
      traceId: params.traceId,
      parentSpanId: params.parentSpanId,
      kind: "context_manifest",
      name: `context.manifest.step_${m.stepIndex}`,
      status: "ok",
      startedAt: now,
      endedAt: now,
      sessionId: params.sessionId,
      messageId: params.messageId,
      summary: {
        ...baseSummary,
        ...(blobHash ? { manifestBlobHash: blobHash } : {}),
      },
    });

    if (blobHash) {
      this.lastManifestByTrace.set(params.traceId, { blobHash, structuralKey, stepIndex: m.stepIndex });
      if (this.lastManifestByTrace.size > 256) {
        const oldest = this.lastManifestByTrace.keys().next().value;
        if (oldest) this.lastManifestByTrace.delete(oldest);
      }
    }
    return { spanId, blobHash };
  }

  public refreshFingerprint(): RuntimeFingerprintRecord | null {
    try {
      const input = this.options.fingerprintProvider?.() ?? { schemaVersion: "1,2,3" };
      const fp = computeRuntimeFingerprint(input);
      if (this.currentFingerprint?.fingerprintId !== fp.fingerprintId) {
        this.currentFingerprint = fp;
        this.enqueue({ priority: "critical", kind: "upsert_fingerprint", fp });
      }
      return this.currentFingerprint;
    } catch {
      return this.currentFingerprint;
    }
  }

  public getCurrentFingerprint(): RuntimeFingerprintRecord | null {
    return this.currentFingerprint ?? this.refreshFingerprint();
  }

  private countSpoolFiles(): number {
    let spoolFiles = 0;
    try {
      if (fs.existsSync(this.spoolDir)) {
        for (const day of fs.readdirSync(this.spoolDir)) {
          const full = path.join(this.spoolDir, day);
          if (fs.statSync(full).isDirectory()) {
            spoolFiles += fs.readdirSync(full).filter((f) => f.endsWith(".jsonl")).length;
          }
        }
      }
    } catch { /* ignore */ }
    return spoolFiles;
  }

  public getHealth(): TraceHealthSnapshot {
    const spoolFiles = this.countSpoolFiles();
    return {
      ok: !this.degraded && this.db !== null,
      degraded: this.degraded || this.db === null,
      reason: this.degradedReason,
      lastDegradedAt: this.lastDegradedAt,
      lastDegradedReason: this.lastDegradedReason,
      queuedOps: this.queue.length,
      droppedOps: this.droppedOps,
      spoolFiles,
      fingerprintId: this.currentFingerprint?.fingerprintId ?? null,
      debugWireCapture: this.getDebugWireCaptureMode(),
      sidecarPath: this.dbPath,
    };
  }

  private nextEventSeq(traceId: string): number {
    let cur = this.seqByTrace.get(traceId);
    if (cur === undefined) {
      cur = 0;
      if (this.db) {
        try {
          const row = this.db.query<{ max_seq: number | null }, [string]>("SELECT MAX(event_seq) AS max_seq FROM trace_spans WHERE trace_id = ?").get(traceId);
          cur = row?.max_seq ?? 0;
        } catch { /* ignore */ }
      }
    }
    const next = cur + 1;
    this.seqByTrace.set(traceId, next);
    if (this.seqByTrace.size > 2048) {
      const oldestKey = this.seqByTrace.keys().next().value;
      if (oldestKey) this.seqByTrace.delete(oldestKey);
    }
    return next;
  }

  private enqueue(op: QueuedOp): void {
    if (this.closed) return;
    if (this.queue.length >= this.maxQueueSize) {
      if (op.priority === "low") {
        this.droppedOps += 1;
        return;
      }
      const lowIdx = this.queue.findIndex((item) => item.priority === "low");
      if (lowIdx >= 0) {
        this.queue.splice(lowIdx, 1);
        this.droppedOps += 1;
      } else {
        this.flush();
      }
    }
    this.queue.push(op);
    this.scheduleFlush();
  }

  public startRun(params: StartTraceRunParams): { traceId: string; fingerprintId: string | null } {
    const isFreshId = !(params.traceId && isValidTraceId(params.traceId));
    const traceId = isFreshId ? newTraceId() : params.traceId!;
    const isPrivate = !this.allowDiagnostics(params.sessionId);
    if (isPrivate) this.privateRuns.add(traceId);
    const fp = isPrivate ? null : this.getCurrentFingerprint();
    const at = params.startedAt ?? nowIso();
    this.activeRunIds.add(traceId);
    if (isFreshId && !this.seqByTrace.has(traceId)) {
      this.seqByTrace.set(traceId, 0);
      if (this.seqByTrace.size > 2048) {
        const oldestKey = this.seqByTrace.keys().next().value;
        if (oldestKey) this.seqByTrace.delete(oldestKey);
      }
    }
    this.enqueue({
      priority: "critical",
      kind: "start_run",
      run: { ...params, traceId, fingerprintId: fp?.fingerprintId ?? null, at },
    });
    if (params.clientRequestId) this.addRef(traceId, "run", "client_request", params.clientRequestId);
    if (params.sessionId) this.addRef(traceId, "run", "session", params.sessionId);
    if (params.messageId) this.addRef(traceId, "run", "message", params.messageId);
    if (params.taskId) this.addRef(traceId, "run", "task", params.taskId);
    return { traceId, fingerprintId: fp?.fingerprintId ?? null };
  }

  public finishRun(traceId: string, status: "ok" | "error" | "aborted" | "orphaned", endedAt?: string): void {
    if (!isValidTraceId(traceId)) return;
    this.privateRuns.delete(traceId);
    this.activeRunIds.delete(traceId);
    this.lastManifestByTrace.delete(traceId);
    this.enqueue({ priority: "critical", kind: "finish_run", traceId, status, at: endedAt ?? nowIso() });
  }

  public isRunActiveInMemory(traceId: string): boolean {
    return this.activeRunIds.has(traceId);
  }

  /**
   * Marks stale orphaned `running` traces (not tracked as active in-memory) as `error`
   * with `error_code = "orphaned_running_trace"`. Performs STRICTLY ZERO writes when none are orphaned.
   */
  public reconcileOrphanedRunningTraces(maxAgeMs = 10 * 60_000, nowMs = Date.now()): OrphanRunningReconcileReport {
    this.flush();
    if (!this.db) return { checked: 0, markedOrphaned: 0, traceIds: [] };
    const cutoffIso = new Date(nowMs - Math.max(0, maxAgeMs)).toISOString();
    try {
      const candidates = this.db.query<{
        trace_id: string;
        root_kind: string;
        session_id: string | null;
        message_id: string | null;
        task_id: string | null;
        last_at: string;
      }, [string]>(
        "SELECT trace_id, root_kind, session_id, message_id, task_id, last_at FROM trace_runs WHERE status = 'running' AND deleted_at IS NULL AND last_at < ?",
      ).all(cutoffIso);

      const orphaned = candidates.filter((row) => !this.activeRunIds.has(row.trace_id));
      if (orphaned.length === 0) {
        return { checked: candidates.length, markedOrphaned: 0, traceIds: [] };
      }

      const now = new Date(nowMs).toISOString();
      const db = this.db;
      const updRun = db.query("UPDATE trace_runs SET status = 'error', last_at = ? WHERE trace_id = ? AND status = 'running'");
      const updSpans = db.query(
        `UPDATE trace_spans
         SET status = 'error',
             ended_at = COALESCE(ended_at, ?),
             error_code = COALESCE(error_code, 'orphaned_running_trace'),
             error_class = COALESCE(error_class, 'OrphanedRunningTrace')
         WHERE trace_id = ? AND status = 'running'`,
      );
      const maxSeqStmt = db.query<{ max_seq: number | null }, [string]>(
        "SELECT MAX(event_seq) AS max_seq FROM trace_spans WHERE trace_id = ?",
      );
      const insOrphanSpan = db.query(
        `INSERT OR REPLACE INTO trace_spans
         (span_id, trace_id, parent_span_id, event_seq, kind, name, status, started_at, ended_at,
          session_id, message_id, task_id, error_code, error_class, summary_json)
         VALUES (?, ?, NULL, ?, 'orphan_reconciled', 'trace.orphaned_running', 'error', ?, ?, ?, ?, ?, 'orphaned_running_trace', 'OrphanedRunningTrace', ?)`,
      );

      db.transaction(() => {
        for (const row of orphaned) {
          updRun.run(now, row.trace_id);
          const spanRes = updSpans.run(now, row.trace_id);
          if (spanRes.changes === 0) {
            const nextSeq = Number(maxSeqStmt.get(row.trace_id)?.max_seq ?? 0) + 1;
            insOrphanSpan.run(
              newSpanId(),
              row.trace_id,
              nextSeq,
              row.last_at,
              now,
              row.session_id,
              row.message_id,
              row.task_id,
              JSON.stringify({
                rootKind: row.root_kind,
                lastActiveAt: row.last_at,
                reconciledAt: now,
                reason: "orphaned_running_trace",
              }),
            );
          }
        }
      })();

      return {
        checked: candidates.length,
        markedOrphaned: orphaned.length,
        traceIds: orphaned.map((r) => r.trace_id),
      };
    } catch (err) {
      void err;
      return { checked: 0, markedOrphaned: 0, traceIds: [] };
    }
  }

  public startSpan(params: RecordSpanParams): string {
    const spanId = params.spanId && isValidSpanId(params.spanId) ? params.spanId : newSpanId();
    const startedAt = params.startedAt ?? nowIso();
    const status = params.status ?? (params.endedAt ? "ok" : "running");
    const eventSeq = this.nextEventSeq(params.traceId);
    const redactedSummary = params.summary
      ? (redactUnknown(params.summary, { extraSecrets: this.privateRuns.has(params.traceId) ? [] : this.getSecrets() }).value as Record<string, unknown>)
      : {};
    this.enqueue({
      priority: params.priority ?? "critical",
      kind: "start_span",
      span: { ...params, spanId, eventSeq, startedAt, status, summary: redactedSummary },
    });
    if (params.sessionId) this.addRef(params.traceId, spanId, "session", params.sessionId);
    if (params.messageId) this.addRef(params.traceId, spanId, "message", params.messageId);
    if (params.taskId) this.addRef(params.traceId, spanId, "task", params.taskId);
    if (params.attemptId) this.addRef(params.traceId, spanId, "attempt", params.attemptId);
    if (params.operationId) this.addRef(params.traceId, spanId, "operation", params.operationId);
    if (params.approvalId) this.addRef(params.traceId, spanId, "approval", params.approvalId);
    if (params.learningEventId) this.addRef(params.traceId, spanId, "learning_event", params.learningEventId);
    return spanId;
  }

  public finishSpan(params: FinishSpanParams): void {
    const endedAt = params.endedAt ?? nowIso();
    const redactedPatch = params.summaryPatch
      ? (redactUnknown(params.summaryPatch, { extraSecrets: this.privateRuns.has(params.traceId) ? [] : this.getSecrets() }).value as Record<string, unknown>)
      : undefined;
    this.enqueue({
      priority: "critical",
      kind: "finish_span",
      finish: { ...params, summaryPatch: redactedPatch, endedAt },
    });
  }

  public addRef(traceId: string, spanId: string, refType: string, refId: string): void {
    if (!traceId || !refType || !refId) return;
    this.enqueue({ priority: "critical", kind: "add_ref", traceId, spanId, refType, refId });
  }

  private wouldCreateLinkCycle(fromTraceId: string, toTraceId: string, includeQueued: boolean): boolean {
    if (fromTraceId === toTraceId) return true;
    const queuedAdj = new Map<string, string[]>();
    if (includeQueued) {
      for (const op of this.queue) {
        if (op.kind !== "add_link") continue;
        const list = queuedAdj.get(op.link.fromTraceId) ?? [];
        list.push(op.link.toTraceId);
        queuedAdj.set(op.link.fromTraceId, list);
      }
    }
    const visited = new Set<string>([toTraceId]);
    const frontier: string[] = [toTraceId];
    const MAX_VISITED = 256;
    while (frontier.length > 0 && visited.size < MAX_VISITED) {
      const current = frontier.shift()!;
      const nextIds: string[] = [];
      if (this.db) {
        try {
          const rows = this.db.query<{ to_trace_id: string }, [string]>(
            "SELECT to_trace_id FROM trace_links WHERE from_trace_id = ?",
          ).all(current);
          for (const r of rows) nextIds.push(r.to_trace_id);
        } catch { /* fail-open */ }
      }
      const qNext = queuedAdj.get(current);
      if (qNext) nextIds.push(...qNext);
      for (const next of nextIds) {
        if (next === fromTraceId) return true;
        if (!visited.has(next)) {
          visited.add(next);
          frontier.push(next);
        }
      }
    }
    return false;
  }

  public addLink(params: LinkTraceParams): boolean {
    if (!isValidTraceId(params.fromTraceId) || !isValidTraceId(params.toTraceId)) return false;
    if (params.fromTraceId === params.toTraceId) return false; // DAG: reject self-loop
    if (!TRACE_LINK_RELATIONS.has(params.relation)) return false;
    // Enforce multi-hop DAG acyclicity across persisted `trace_links` and queued edges.
    if (this.wouldCreateLinkCycle(params.fromTraceId, params.toTraceId, true)) return false;
    const safeMeta = params.metadata
      ? (redactUnknown(params.metadata, { extraSecrets: this.getSecrets() }).value as Record<string, unknown>)
      : {};
    this.enqueue({ priority: "critical", kind: "add_link", link: { ...params, metadata: safeMeta, createdAt: nowIso() } });
    return true;
  }

  /** Verifies that a blob hash is actually committed in `trace_blobs` (used before unlinking live `.acp.ndjson`). */
  public isBlobPersisted(blobHash: string): boolean {
    if (!blobHash || !this.db) return false;
    try {
      const row = this.db.query<{ c: number }, [string]>(
        "SELECT 1 AS c FROM trace_blobs WHERE blob_hash = ? LIMIT 1",
      ).get(blobHash);
      return Boolean(row);
    } catch {
      return false;
    }
  }

  /** Checks whether an un-tombstoned blob for `(sourceKind, sourceId[, role])` is already persisted in `trace_blobs`. */
  public hasPersistedBlobForSource(sourceKind: string, sourceId: string, role?: string): boolean {
    if (!sourceKind || !sourceId || !this.db) return false;
    try {
      const row = role
        ? this.db.query<{ c: number }, [string, string, string]>(
            `SELECT 1 AS c
             FROM trace_blob_refs r
             JOIN trace_blobs b ON b.blob_hash = r.blob_hash
             WHERE r.source_kind = ? AND r.source_id = ? AND r.role = ? AND b.tombstoned_at IS NULL
             LIMIT 1`,
          ).get(sourceKind, sourceId, role)
        : this.db.query<{ c: number }, [string, string]>(
            `SELECT 1 AS c
             FROM trace_blob_refs r
             JOIN trace_blobs b ON b.blob_hash = r.blob_hash
             WHERE r.source_kind = ? AND r.source_id = ? AND b.tombstoned_at IS NULL
             LIMIT 1`,
          ).get(sourceKind, sourceId);
      return Boolean(row);
    } catch {
      return false;
    }
  }

  public putBlob(params: PutBlobParams): string | null {
    try {
      const secrets = this.getSecrets();
      let redactedValue: unknown;
      let replacedCount = 0;

      if (
        params.kind === "acp_frames_ndjson"
        && params.payload
        && typeof params.payload === "object"
        && !Array.isArray(params.payload)
        && typeof (params.payload as Record<string, unknown>).ndjson === "string"
      ) {
        // Redact ACP NDJSON frame-by-frame without 16KB mid-JSON slicing (supports up to 512KB cleanly).
        const { ndjson, ...rest } = params.payload as Record<string, unknown> & { ndjson: string };
        const restRedacted = redactUnknown(rest, { extraSecrets: secrets });
        const ndjsonRedacted = redactNdjsonLines(ndjson, { extraSecrets: secrets, maxNestedStringChars: 8_192 });
        const boundedNdjson = Buffer.byteLength(ndjsonRedacted.value, "utf8") > MAX_STORED_NDJSON_BYTES
          ? compactNdjsonForArchive(ndjsonRedacted.value, MAX_STORED_NDJSON_BYTES)
          : ndjsonRedacted.value;
        redactedValue = {
          ...(restRedacted.value as Record<string, unknown>),
          ndjson: boundedNdjson,
          validLineCount: ndjsonRedacted.validLineCount,
          ...(ndjsonRedacted.truncatedLineCount > 0 ? { truncatedStringLines: ndjsonRedacted.truncatedLineCount } : {}),
        };
        replacedCount = restRedacted.replacedCount + ndjsonRedacted.replacedCount;
      } else {
        const maxStringChars = params.kind === "wire_capture_manifest" || params.kind === "provider_error_body"
          ? 65_536
          : 16_384;
        const redacted = redactUnknown(params.payload, { extraSecrets: secrets, maxStringChars });
        redactedValue = redacted.value;
        replacedCount = redacted.replacedCount;
      }

      const serialized = JSON.stringify({
        redactionVersion: REDACTION_VERSION,
        replacedSecrets: replacedCount,
        data: redactedValue,
      });
      const compressed = gzipSync(Buffer.from(serialized, "utf8"));
      const blobHash = createHash("sha256").update(compressed).digest("hex");
      const createdAt = nowIso();
      const expiresAt = addHoursIso(params.ttlHours ?? 24 * 14);
      let inlinePayload: Uint8Array | null = null;
      let fileRelPath: string | null = null;

      if (compressed.byteLength < INLINE_BLOB_THRESHOLD_BYTES) {
        inlinePayload = new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
      } else {
        const shard = blobHash.slice(0, 2);
        fileRelPath = path.join("blobs", shard, `${blobHash}.json.gz`);
        const full = path.join(this.traceDir, fileRelPath);
        if (!fs.existsSync(full)) {
          fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
          const tmp = `${full}.${randomUUID().slice(0, 8)}.tmp`;
          fs.writeFileSync(tmp, compressed, { mode: 0o600 });
          fs.renameSync(tmp, full);
        }
      }

      const sourceRefs = params.sourceRefs?.length
        ? params.sourceRefs
        : [{ sourceKind: "none", sourceId: "", sourceVersion: null, sensitive: false }];

      this.enqueue({
        priority: "critical",
        kind: "put_blob",
        blobHash,
        kindName: params.kind,
        mime: "application/json",
        compression: "gzip",
        sizeBytes: compressed.byteLength,
        inlinePayload,
        fileRelPath,
        dataClass: params.dataClass ?? "personal",
        createdAt,
        expiresAt,
        spanId: params.spanId,
        role: params.role,
        sourceRefs,
      });
      return blobHash;
    } catch {
      return null;
    }
  }

  public readBlobPayload(blobHash: string): unknown | null {
    this.flush();
    if (!this.db) return null;
    try {
      const row = this.db.query<{
        payload: Uint8Array | null;
        file_rel_path: string | null;
        tombstoned_at: string | null;
      }, [string]>("SELECT payload, file_rel_path, tombstoned_at FROM trace_blobs WHERE blob_hash = ?").get(blobHash);
      if (!row || row.tombstoned_at) return null;
      let rawBytes: Buffer | null = null;
      if (row.payload) {
        rawBytes = Buffer.from(row.payload);
      } else if (row.file_rel_path) {
        const safeRel = path.normalize(row.file_rel_path);
        if (safeRel.startsWith("..") || path.isAbsolute(safeRel)) return null;
        const full = path.join(this.traceDir, safeRel);
        if (fs.existsSync(full)) rawBytes = fs.readFileSync(full);
      }
      if (!rawBytes) return null;
      const decompressed = gunzipSync(rawBytes).toString("utf8");
      return JSON.parse(decompressed);
    } catch {
      return null;
    }
  }

  public readTombstonesFromDisk(customPath?: string): TraceTombstoneRecord[] {
    const file = customPath ?? this.tombstonesPath;
    if (!fs.existsSync(file)) return [];
    const out: TraceTombstoneRecord[] = [];
    try {
      for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Partial<TraceTombstoneRecord>;
          if (typeof parsed.scopeKind === "string" && typeof parsed.scopeValue === "string") {
            out.push({
              tombstoneId: typeof parsed.tombstoneId === "string" ? parsed.tombstoneId : `tmb_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
              scopeKind: parsed.scopeKind,
              scopeValue: parsed.scopeValue,
              sourceRef: typeof parsed.sourceRef === "string" ? parsed.sourceRef : null,
              createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : nowIso(),
              reason: typeof parsed.reason === "string" ? parsed.reason : "forgotten",
            });
          }
        } catch { /* skip partial line */ }
      }
    } catch { /* fail-open */ }
    return out;
  }

  private writeTombstonesAtomic(records: readonly TraceTombstoneRecord[]): void {
    try {
      fs.mkdirSync(this.traceDir, { recursive: true, mode: 0o700 });
      const tmp = `${this.tombstonesPath}.${randomUUID().slice(0, 8)}.tmp`;
      const fd = fs.openSync(tmp, "wx", 0o600);
      try {
        const content = records.length ? `${records.map((r) => JSON.stringify(r)).join("\n")}\n` : "";
        if (content) fs.writeFileSync(fd, content, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.tombstonesPath);
    } catch { /* fail-open */ }
  }

  private overwriteAndUnlinkBlobFile(fileRelPath: string): boolean {
    const safeRel = path.normalize(fileRelPath);
    if (safeRel.startsWith("..") || path.isAbsolute(safeRel)) return false;
    const full = path.join(this.traceDir, safeRel);
    try {
      if (!fs.existsSync(full) || fs.lstatSync(full).isSymbolicLink()) return false;
      const stat = fs.statSync(full);
      if (stat.size > 0 && stat.size <= 32 * 1024 * 1024) {
        const fd = fs.openSync(full, "r+");
        try {
          fs.writeSync(fd, Buffer.alloc(stat.size, 0), 0, stat.size, 0);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      }
      fs.unlinkSync(full);
      return true;
    } catch {
      try { fs.rmSync(full, { force: true }); return true; } catch { return false; }
    }
  }

  private existingReplayExports(): string[] {
    return [this.replayExportPath, path.join(this.exportsDir, "Mori_Replay_Cases.jsonl")].filter(fs.existsSync);
  }

  private scrubReplayExports(matchTokens: ReadonlySet<string>): number {
    const tokens = Array.from(matchTokens).filter((t) => t.length >= 3);
    if (tokens.length === 0) return 0;
    let scrubbed = 0;
    for (const file of this.existingReplayExports()) {
      scrubbed += this.scrubReplayFile(file, tokens);
    }
    return scrubbed;
  }

  private scrubReplayFile(exportFile: string, tokens: readonly string[]): number {
    try {
      const raw = fs.readFileSync(exportFile, "utf8");
      const kept: string[] = [];
      let scrubbed = 0;
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (tokens.some((t) => trimmed.includes(t))) {
          scrubbed += 1;
        } else {
          kept.push(trimmed);
        }
      }
      if (scrubbed > 0) {
        const tmp = `${exportFile}.${randomUUID().slice(0, 8)}.tmp`;
        const fd = fs.openSync(tmp, "wx", 0o600);
        try {
          const out = kept.length ? `${kept.join("\n")}\n` : "";
          if (out) fs.writeFileSync(fd, out, "utf8");
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmp, exportFile);
      }
      return scrubbed;
    } catch {
      return 0;
    }
  }

  /**
   * T5 Full Forget on sidecar `trace.sqlite`, component blobs, live `.acp.ndjson`, and replay exports (V1.1 §4.2):
   * - Targets blobs purely via `trace_blob_refs` source taint & `trace_refs` (ZERO full-text blob scanning).
   * - Physically overwrites & unlinks blob files, marks `tombstoned_at`, keeps span skeletons with `[redacted: forgotten_source]`.
   */
  public forgetByTombstone(params: {
    itemIds?: readonly string[];
    sourceRefs?: readonly string[];
    messageIds?: readonly string[];
    sessionIds?: readonly string[];
    matchTokens?: readonly string[];
    reason: string;
    skipRecordTombstone?: boolean;
  }): TraceForgetReport {
    this.flush();
    const itemIds = new Set((params.itemIds ?? []).map((s) => s.trim()).filter(Boolean));
    const sourceRefs = new Set((params.sourceRefs ?? []).map((s) => s.trim()).filter(Boolean));
    const messageIds = new Set((params.messageIds ?? []).map((s) => s.trim()).filter(Boolean));
    const sessionIds = new Set((params.sessionIds ?? []).map((s) => s.trim()).filter(Boolean));
    for (const ref of sourceRefs) {
      if (ref.startsWith("message:")) messageIds.add(ref.slice("message:".length));
      else if (ref.startsWith("session:")) sessionIds.add(ref.slice("session:".length));
    }

    let tombstonesWritten = 0;
    if (!params.skipRecordTombstone) {
      for (const id of itemIds) {
        this.recordTombstone({ scopeKind: "item", scopeValue: id, reason: params.reason });
        tombstonesWritten += 1;
      }
      for (const ref of sourceRefs) {
        this.recordTombstone({ scopeKind: "source", scopeValue: ref, sourceRef: ref, reason: params.reason });
        tombstonesWritten += 1;
      }
      for (const msgId of messageIds) {
        if (!sourceRefs.has(`message:${msgId}`)) {
          this.recordTombstone({ scopeKind: "message", scopeValue: msgId, sourceRef: `message:${msgId}`, reason: params.reason });
          tombstonesWritten += 1;
        }
      }
      for (const sessId of sessionIds) {
        if (!sourceRefs.has(`session:${sessId}`)) {
          this.recordTombstone({ scopeKind: "session", scopeValue: sessId, sourceRef: `session:${sessId}`, reason: params.reason });
          tombstonesWritten += 1;
        }
      }
      this.flush();
    }

    let tombstonedBlobs = 0;
    let deletedBlobFiles = 0;
    let deletedRunFiles = 0;
    let redactedSpans = 0;
    const affectedTraceIds = new Set<string>();
    const affectedSpanIds = new Set<string>();
    const affectedAttemptIds = new Set<string>();
    const targetBlobHashes = new Set<string>();

    if (this.db) {
      const db = this.db;
      const queryIn = <T>(sqlPrefix: string, values: string[], sqlSuffix = ""): T[] => {
        if (values.length === 0) return [];
        const ph = values.map(() => "?").join(", ");
        return db.query<T, string[]>(`${sqlPrefix} (${ph}) ${sqlSuffix}`).all(...values);
      };

      const itemArr = Array.from(itemIds);
      const msgArr = Array.from(messageIds);
      const sessArr = Array.from(sessionIds);
      const srcArr = Array.from(sourceRefs);

      // 1. Direct component-level source taint hits in `trace_blob_refs` (never scans blob contents!)
      for (const r of queryIn<{ blob_hash: string; span_id: string }>("SELECT blob_hash, span_id FROM trace_blob_refs WHERE source_kind = 'cognitive_doc' AND source_id IN", itemArr)) {
        targetBlobHashes.add(r.blob_hash);
        affectedSpanIds.add(r.span_id);
      }
      for (const r of queryIn<{ blob_hash: string; span_id: string }>("SELECT blob_hash, span_id FROM trace_blob_refs WHERE source_kind = 'message' AND source_id IN", msgArr)) {
        targetBlobHashes.add(r.blob_hash);
        affectedSpanIds.add(r.span_id);
      }
      for (const r of queryIn<{ blob_hash: string; span_id: string }>("SELECT blob_hash, span_id FROM trace_blob_refs WHERE source_kind IN ('session', 'task') AND source_id IN", sessArr)) {
        targetBlobHashes.add(r.blob_hash);
        affectedSpanIds.add(r.span_id);
      }
      for (const r of queryIn<{ blob_hash: string; span_id: string }>("SELECT blob_hash, span_id FROM trace_blob_refs WHERE source_id IN", srcArr)) {
        targetBlobHashes.add(r.blob_hash);
        affectedSpanIds.add(r.span_id);
      }

      // 2. Indexed lookup via `trace_refs` for linked spans/traces (only tombstones `sensitive = 1` blobs on those spans, preserving non-sensitive static prompt/tool blocks!)
      const collectRefs = (refType: string, values: string[]) => {
        if (values.length === 0) return;
        const ph = values.map(() => "?").join(", ");
        const rows = db.query<{ trace_id: string; span_id: string }, string[]>(
          `SELECT trace_id, span_id FROM trace_refs WHERE ref_type = ? AND ref_id IN (${ph})`,
        ).all(refType, ...values);
        for (const row of rows) {
          affectedTraceIds.add(row.trace_id);
          if (row.span_id && row.span_id !== "run") affectedSpanIds.add(row.span_id);
        }
      };
      collectRefs("cognitive_doc", itemArr);
      collectRefs("message", msgArr);
      collectRefs("session", sessArr);
      collectRefs("task", sessArr);

      // Also collect spans/traces directly referencing session/message/task columns
      for (const row of queryIn<{ trace_id: string; span_id: string; attempt_id: string | null }>("SELECT trace_id, span_id, attempt_id FROM trace_spans WHERE message_id IN", msgArr)) {
        affectedTraceIds.add(row.trace_id);
        affectedSpanIds.add(row.span_id);
        if (row.attempt_id) affectedAttemptIds.add(row.attempt_id);
      }
      for (const row of queryIn<{ trace_id: string; span_id: string; attempt_id: string | null }>("SELECT trace_id, span_id, attempt_id FROM trace_spans WHERE session_id IN", sessArr)) {
        affectedTraceIds.add(row.trace_id);
        affectedSpanIds.add(row.span_id);
        if (row.attempt_id) affectedAttemptIds.add(row.attempt_id);
      }
      for (const row of queryIn<{ trace_id: string }>("SELECT trace_id FROM trace_runs WHERE message_id IN", msgArr)) {
        affectedTraceIds.add(row.trace_id);
      }
      for (const row of queryIn<{ trace_id: string }>("SELECT trace_id FROM trace_runs WHERE session_id IN", sessArr)) {
        affectedTraceIds.add(row.trace_id);
      }

      if (affectedSpanIds.size > 0) {
        const spanArr = Array.from(affectedSpanIds);
        for (const r of queryIn<{ blob_hash: string }>("SELECT DISTINCT blob_hash FROM trace_blob_refs WHERE sensitive = 1 AND span_id IN", spanArr)) {
          targetBlobHashes.add(r.blob_hash);
        }
        for (const r of queryIn<{ trace_id: string; attempt_id: string | null }>("SELECT trace_id, attempt_id FROM trace_spans WHERE span_id IN", spanArr)) {
          affectedTraceIds.add(r.trace_id);
          if (r.attempt_id) affectedAttemptIds.add(r.attempt_id);
        }
      }

      // 3. Physically scrub & tombstone targeted blobs
      const now = nowIso();
      if (targetBlobHashes.size > 0) {
        const hashArr = Array.from(targetBlobHashes);
        const rows = queryIn<{ blob_hash: string; file_rel_path: string | null; tombstoned_at: string | null }>(
          "SELECT blob_hash, file_rel_path, tombstoned_at FROM trace_blobs WHERE blob_hash IN",
          hashArr,
        );
        const updateStmt = db.query(
          "UPDATE trace_blobs SET payload = NULL, file_rel_path = NULL, size_bytes = 0, tombstoned_at = ? WHERE blob_hash = ?",
        );
        db.transaction(() => {
          for (const row of rows) {
            if (row.file_rel_path && this.overwriteAndUnlinkBlobFile(row.file_rel_path)) {
              deletedBlobFiles += 1;
            }
            if (!row.tombstoned_at) {
              updateStmt.run(now, row.blob_hash);
              tombstonedBlobs += 1;
            }
          }
        })();
      }

      // 4. Redact matching tokens inside affected span summaries while keeping span skeletons intact
      const redactTokens = Array.from(new Set([
        ...itemIds,
        ...sourceRefs,
        ...messageIds,
        ...(params.matchTokens ?? []).map((t) => t.trim()),
      ])).filter((t) => t.length >= 3);
      if (redactTokens.length > 0 && affectedSpanIds.size > 0) {
        const spanRows = queryIn<{ span_id: string; summary_json: string }>(
          "SELECT span_id, summary_json FROM trace_spans WHERE span_id IN",
          Array.from(affectedSpanIds),
        );
        const updSpan = db.query("UPDATE trace_spans SET summary_json = ? WHERE span_id = ?");
        db.transaction(() => {
          for (const row of spanRows) {
            if (!row.summary_json) continue;
            let next = row.summary_json;
            let changed = false;
            for (const tok of redactTokens) {
              if (next.includes(tok)) {
                next = next.split(tok).join("[redacted: forgotten_source]");
                changed = true;
              }
            }
            if (changed) {
              // Ensure valid JSON even if token replacement touched string content
              try {
                JSON.parse(next);
                updSpan.run(next, row.span_id);
              } catch {
                updSpan.run(JSON.stringify({ redacted: "[redacted: forgotten_source]" }), row.span_id);
              }
              redactedSpans += 1;
            }
          }
        })();
      }
    }

    // 5. Remove matching live uncompressed `.acp.ndjson` files under `trace/runs/`
    if (fs.existsSync(this.runsDir) && (affectedTraceIds.size > 0 || affectedAttemptIds.size > 0)) {
      try {
        for (const dirEntry of fs.readdirSync(this.runsDir, { withFileTypes: true })) {
          if (!dirEntry.isDirectory() || dirEntry.isSymbolicLink()) continue;
          const dirFull = path.join(this.runsDir, dirEntry.name);
          const traceHit = affectedTraceIds.has(dirEntry.name);
          for (const fEntry of fs.readdirSync(dirFull, { withFileTypes: true })) {
            if (!fEntry.isFile() || fEntry.isSymbolicLink()) continue;
            const attemptId = fEntry.name.endsWith(".acp.ndjson") ? fEntry.name.slice(0, -".acp.ndjson".length) : "";
            if (traceHit || (attemptId && affectedAttemptIds.has(attemptId))) {
              try {
                fs.rmSync(path.join(dirFull, fEntry.name), { force: true });
                deletedRunFiles += 1;
              } catch { /* ignore */ }
            }
          }
          try {
            if (fs.existsSync(dirFull) && fs.readdirSync(dirFull).length === 0) fs.rmdirSync(dirFull);
          } catch { /* ignore */ }
        }
      } catch { /* fail-open */ }
    }

    // 6. Scrub matching lines from both current and legacy replay exports.
    const exportMatchTokens = new Set<string>([
      ...itemIds,
      ...sourceRefs,
      ...messageIds,
      ...sessionIds,
      ...affectedTraceIds,
      ...(params.matchTokens ?? []).map((t) => t.trim()).filter((t) => t.length >= 3),
    ]);
    const scrubbedExportLines = this.scrubReplayExports(exportMatchTokens);

    return {
      tombstonesWritten,
      tombstonedBlobs,
      deletedBlobFiles,
      deletedRunFiles,
      scrubbedExportLines,
      redactedSpans,
    };
  }

  /**
   * T6 Restore tombstone union & reconciliation (V1.1 §4.2):
   * Merges current machine `tombstones.jsonl`, backup tombstones (if any), and vault `revocations.jsonl`,
   * enforces scrubs across sidecar DB / blobs / runs / exports, and marks traces whose main-DB objects
   * no longer exist as `orphaned_after_restore`.
   */
  public mergeAndEnforceTombstonesAfterRestore(params: {
    mainDb: KernelDatabase;
    preRestoreTombstones?: readonly TraceTombstoneRecord[];
    backupTombstonesPath?: string | null;
    revocationTombstones?: ReadonlyArray<{ itemId: string; sourceRefs: string[]; scopeKind?: string; reason: string; revokedAt?: string }>;
  }): TraceRestoreReconcileReport {
    this.flush();
    const byKey = new Map<string, TraceTombstoneRecord>();
    const addRecord = (rec: TraceTombstoneRecord) => {
      const key = `${rec.scopeKind}:${rec.scopeValue}`;
      if (!byKey.has(key)) byKey.set(key, rec);
    };

    for (const r of params.preRestoreTombstones ?? []) addRecord(r);
    for (const r of this.readTombstonesFromDisk()) addRecord(r);
    if (params.backupTombstonesPath && fs.existsSync(params.backupTombstonesPath)) {
      for (const r of this.readTombstonesFromDisk(params.backupTombstonesPath)) addRecord(r);
    }
    for (const rev of params.revocationTombstones ?? []) {
      const kind = rev.scopeKind ?? (rev.itemId.startsWith("source:") ? "source" : "item");
      if (kind === "source") {
        const val = rev.itemId.startsWith("source:") ? rev.itemId.slice("source:".length) : (rev.sourceRefs[0] ?? rev.itemId);
        addRecord({
          tombstoneId: `tmb_${createHash("sha256").update(`source:${val}`).digest("hex").slice(0, 16)}`,
          scopeKind: "source",
          scopeValue: val,
          sourceRef: val,
          createdAt: rev.revokedAt ?? nowIso(),
          reason: rev.reason,
        });
      } else {
        addRecord({
          tombstoneId: `tmb_${createHash("sha256").update(`item:${rev.itemId}`).digest("hex").slice(0, 16)}`,
          scopeKind: "item",
          scopeValue: rev.itemId,
          sourceRef: rev.sourceRefs[0] ?? null,
          createdAt: rev.revokedAt ?? nowIso(),
          reason: rev.reason,
        });
      }
    }

    const merged = Array.from(byKey.values());
    if (merged.length > 0) {
      this.writeTombstonesAtomic(merged);
      if (this.db) {
        const ins = this.db.query(
          "INSERT OR IGNORE INTO trace_tombstones (tombstone_id, scope_kind, scope_value, source_ref, created_at, reason) VALUES (?, ?, ?, ?, ?, ?)",
        );
        this.db.transaction(() => {
          for (const r of merged) ins.run(r.tombstoneId, r.scopeKind, r.scopeValue, r.sourceRef, r.createdAt, r.reason);
        })();
      }
    }

    const itemIds: string[] = [];
    const sourceRefs: string[] = [];
    const messageIds: string[] = [];
    const sessionIds: string[] = [];
    for (const r of merged) {
      if (r.scopeKind === "item") itemIds.push(r.scopeValue);
      else if (r.scopeKind === "source") sourceRefs.push(r.scopeValue);
      else if (r.scopeKind === "message") messageIds.push(r.scopeValue);
      else if (r.scopeKind === "session") sessionIds.push(r.scopeValue);
    }

    const forgetRes = merged.length > 0
      ? this.forgetByTombstone({ itemIds, sourceRefs, messageIds, sessionIds, reason: "restore_tombstone_enforce", skipRecordTombstone: true })
      : { tombstonesWritten: 0, tombstonedBlobs: 0, deletedBlobFiles: 0, deletedRunFiles: 0, scrubbedExportLines: 0, redactedSpans: 0 };

    // Mark traces whose referenced main-DB objects no longer exist after restore as `orphaned_after_restore`
    let orphanedTraces = 0;
    if (this.db) {
      try {
        const runs = this.db.query<{ trace_id: string; session_id: string | null; message_id: string | null; task_id: string | null; status: string }, []>(
          "SELECT trace_id, session_id, message_id, task_id, status FROM trace_runs WHERE deleted_at IS NULL AND status != 'orphaned_after_restore'",
        ).all();
        const upd = this.db.query("UPDATE trace_runs SET status = 'orphaned_after_restore' WHERE trace_id = ?");
        const toOrphan: string[] = [];
        for (const r of runs) {
          const missingSession = r.session_id ? !params.mainDb.getSession(r.session_id) : false;
          const missingMessage = r.message_id ? !params.mainDb.getMessage(r.message_id) : false;
          const missingTask = r.task_id ? !params.mainDb.getSession(r.task_id) : false;
          if (missingSession || missingMessage || missingTask) toOrphan.push(r.trace_id);
        }
        if (toOrphan.length > 0) {
          this.db.transaction(() => {
            for (const tid of toOrphan) upd.run(tid);
          })();
          orphanedTraces = toOrphan.length;
        }
      } catch { /* fail-open */ }
    }

    return {
      mergedTombstones: merged.length,
      tombstonedBlobs: forgetRes.tombstonedBlobs,
      deletedBlobFiles: forgetRes.deletedBlobFiles,
      deletedRunFiles: forgetRes.deletedRunFiles,
      scrubbedExportLines: forgetRes.scrubbedExportLines,
      orphanedTraces,
    };
  }

  private collectProtectedFixtureIdentifiers(): { traceIds: Set<string>; blobHashes: Set<string> } {
    const traceIds = new Set<string>();
    const blobHashes = new Set<string>();
    for (const exportFile of this.existingReplayExports()) {
      try {
        const raw = fs.readFileSync(exportFile, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as Record<string, unknown>;
            if (typeof obj.sourceTraceId === "string") traceIds.add(obj.sourceTraceId);
            if (typeof obj.traceId === "string") traceIds.add(obj.traceId);
            if (Array.isArray(obj.blobHashes)) {
              for (const h of obj.blobHashes) if (typeof h === "string") blobHashes.add(h);
            }
          } catch { /* skip malformed line */ }
          for (const m of trimmed.matchAll(/\b([a-f0-9]{64})\b/g)) {
            if (m[1]) blobHashes.add(m[1]);
          }
        }
      } catch { /* ignore */ }
    }
    if (this.db) {
      try {
        for (const r of this.db.query<{ trace_id: string }, []>("SELECT trace_id FROM trace_runs WHERE status = 'pinned'").all()) {
          traceIds.add(r.trace_id);
        }
        for (const r of this.db.query<{ trace_id: string }, []>("SELECT DISTINCT trace_id FROM trace_refs WHERE ref_type = 'pinned_baseline'").all()) {
          traceIds.add(r.trace_id);
        }
        if (traceIds.size > 0) {
          const arr = Array.from(traceIds);
          const ph = arr.map(() => "?").join(", ");
          for (const r of this.db.query<{ blob_hash: string }, string[]>(
            `SELECT DISTINCT r.blob_hash FROM trace_blob_refs r JOIN trace_spans s ON s.span_id = r.span_id WHERE s.trace_id IN (${ph})`,
          ).all(...arr)) {
            blobHashes.add(r.blob_hash);
          }
        }
      } catch { /* ignore */ }
    }
    return { traceIds, blobHashes };
  }

  /**
   * Mark-and-Sweep TTL GC (Spec V1.1 §4.3):
   * - `trace_runs`/`trace_spans`/`trace_refs`/`trace_links`: default 30d (`runtime_fingerprints` & `trace_tombstones` are NEVER deleted).
   * - `trace_blobs`: expires per `expires_at` (14d manifests/errors, 72h wire_capture, 7d ACP frames), skipping fixture/pinned blobs.
   * - Reclaims disk pages with `PRAGMA incremental_vacuum` (never full `VACUUM` write amplification).
   */
  public runGc(options: { now?: Date; traceRetentionDays?: number; acpRetentionDays?: number; dryRun?: boolean } = {}): TraceGcReport {
    this.flush();
    const dryRun = options.dryRun === true;
    const nowDate = options.now ?? new Date();
    const nowIsoStr = nowDate.toISOString();
    const traceDays = Math.max(1, options.traceRetentionDays ?? 30);
    const acpDays = Math.max(1, options.acpRetentionDays ?? 7);
    const traceCutoffIso = new Date(nowDate.getTime() - traceDays * 86_400_000).toISOString();
    const acpCutoffMs = nowDate.getTime() - acpDays * 86_400_000;

    if (!this.db) {
      return { dryRun, deletedRuns: 0, deletedSpans: 0, deletedBlobs: 0, deletedBlobFiles: 0, deletedRunFiles: 0, preservedFixtureBlobs: 0, incrementalVacuumRan: false };
    }
    const db = this.db;
    const protectedIds = this.collectProtectedFixtureIdentifiers();

    const expiredRuns = db.query<{ trace_id: string }, [string]>(
      "SELECT trace_id FROM trace_runs WHERE last_at < ?",
    ).all(traceCutoffIso).map((r) => r.trace_id).filter((id) => !protectedIds.traceIds.has(id));

    let deletedSpans = 0;
    if (expiredRuns.length > 0) {
      const ph = expiredRuns.map(() => "?").join(", ");
      deletedSpans = db.query<{ c: number }, string[]>(
        `SELECT COUNT(*) AS c FROM trace_spans WHERE trace_id IN (${ph})`,
      ).get(...expiredRuns)?.c ?? 0;
    }

    const expiredBlobsAll = db.query<{ blob_hash: string; file_rel_path: string | null }, [string]>(
      "SELECT blob_hash, file_rel_path FROM trace_blobs WHERE expires_at < ?",
    ).all(nowIsoStr);

    let preservedFixtureBlobs = 0;
    const blobsToDelete: Array<{ blob_hash: string; file_rel_path: string | null }> = [];
    for (const b of expiredBlobsAll) {
      if (protectedIds.blobHashes.has(b.blob_hash)) {
        preservedFixtureBlobs += 1;
        continue;
      }
      blobsToDelete.push(b);
    }

    let deletedBlobFiles = 0;
    let deletedRunFiles = 0;
    let incrementalVacuumRan = false;
    if (!dryRun) {
      db.transaction(() => {
        if (expiredRuns.length > 0) {
          const ph = expiredRuns.map(() => "?").join(", ");
          db.query(`DELETE FROM trace_refs WHERE trace_id IN (${ph})`).run(...expiredRuns);
          db.query(`DELETE FROM trace_links WHERE from_trace_id IN (${ph}) OR to_trace_id IN (${ph})`).run(...expiredRuns, ...expiredRuns);
          db.query(`DELETE FROM trace_runs WHERE trace_id IN (${ph})`).run(...expiredRuns);
        }
        if (blobsToDelete.length > 0) {
          const delBlob = db.query("DELETE FROM trace_blobs WHERE blob_hash = ?");
          for (const b of blobsToDelete) {
            delBlob.run(b.blob_hash);
          }
        }
        // Clean dangling `trace_blob_refs` whose span was cascade-deleted
        db.query("DELETE FROM trace_blob_refs WHERE span_id NOT IN (SELECT span_id FROM trace_spans)").run();
      })();

      for (const b of blobsToDelete) {
        if (b.file_rel_path) {
          const safeRel = path.normalize(b.file_rel_path);
          if (!safeRel.startsWith("..") && !path.isAbsolute(safeRel)) {
            const full = path.join(this.traceDir, safeRel);
            if (fs.existsSync(full)) {
              try { fs.rmSync(full, { force: true }); deletedBlobFiles += 1; } catch { /* ignore */ }
            }
          }
        }
      }

      try {
        db.exec("PRAGMA incremental_vacuum(200);");
        incrementalVacuumRan = true;
      } catch { /* ignore */ }
    } else {
      deletedBlobFiles = blobsToDelete.filter((b) => Boolean(b.file_rel_path)).length;
    }

    // Also sweep expired residual `.acp.ndjson` files under `trace/runs/` (7d default retention).
    if (fs.existsSync(this.runsDir)) {
      try {
        for (const dirEntry of fs.readdirSync(this.runsDir, { withFileTypes: true })) {
          if (!dirEntry.isDirectory() || dirEntry.isSymbolicLink()) continue;
          if (protectedIds.traceIds.has(dirEntry.name)) continue;
          const dirFull = path.join(this.runsDir, dirEntry.name);
          for (const fEntry of fs.readdirSync(dirFull, { withFileTypes: true })) {
            if (!fEntry.isFile() || fEntry.isSymbolicLink() || !fEntry.name.endsWith(".acp.ndjson")) continue;
            const fileFull = path.join(dirFull, fEntry.name);
            try {
              const stat = fs.statSync(fileFull);
              if (stat.mtimeMs < acpCutoffMs) {
                deletedRunFiles += 1;
                if (!dryRun) fs.rmSync(fileFull, { force: true });
              }
            } catch { /* ignore */ }
          }
          if (!dryRun) {
            try {
              if (fs.existsSync(dirFull) && fs.readdirSync(dirFull).length === 0) fs.rmdirSync(dirFull);
            } catch { /* ignore */ }
          }
        }
      } catch { /* fail-open */ }
    }

    return {
      dryRun,
      deletedRuns: expiredRuns.length,
      deletedSpans,
      deletedBlobs: blobsToDelete.length,
      deletedBlobFiles,
      deletedRunFiles,
      preservedFixtureBlobs,
      incrementalVacuumRan,
    };
  }

  public recordTombstone(params: { scopeKind: string; scopeValue: string; sourceRef?: string | null; reason: string }): string {
    const tombstoneId = `tmb_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const createdAt = nowIso();
    const record = {
      tombstoneId,
      scopeKind: params.scopeKind,
      scopeValue: params.scopeValue,
      sourceRef: params.sourceRef ?? null,
      createdAt,
      reason: params.reason,
    };
    try {
      fs.mkdirSync(this.traceDir, { recursive: true, mode: 0o700 });
      const fd = fs.openSync(this.tombstonesPath, "a", 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch { /* fail-open */ }
    this.enqueue({
      priority: "critical",
      kind: "tombstone",
      tombstoneId,
      scopeKind: params.scopeKind,
      scopeValue: params.scopeValue,
      sourceRef: params.sourceRef ?? null,
      createdAt,
      reason: params.reason,
    });
    return tombstoneId;
  }

  /**
   * Fail-open `KernelTraceSink` injected into `KernelGatewayOptions.traceSink` (preserves kernel <- agent DAG).
   */
  public allowDiagnostics(sessionId?: string | null): boolean {
    return !sessionId || (this.options.allowGlobalDiagnostics?.(sessionId) ?? true);
  }

  public createKernelTraceSink(): KernelTraceSink {
    const isolated = new Map<string, string>();
    const finishIsolated = (ev: KernelModelTraceComplete | KernelModelTraceError) => {
      const traceId = isolated.get(ev.modelSpanId);
      if (!traceId) return !this.allowDiagnostics(ev.sessionId);
      isolated.delete(ev.modelSpanId);
      const failed = "outcome" in ev;
      const status = failed ? ev.outcome : "ok";
      this.finishSpan({ traceId, spanId: ev.modelSpanId, status, errorCode: failed ? "model_" + status : null,
        summaryPatch: { ttftMs: ev.ttftMs, latencyMs: ev.latencyMs, retryCount: ev.retryCount,
          ...(failed ? { httpStatus: ev.httpStatus } : { usage: ev.usage }) } });
      return true;
    };
    return {
      onModelStart: (ev: KernelModelTraceStart) => {
        if (!this.allowDiagnostics(ev.sessionId)) {
          if (!ev.traceId) return;
          isolated.set(ev.modelSpanId, ev.traceId);
          this.startSpan({ traceId: ev.traceId, spanId: ev.modelSpanId, sessionId: ev.sessionId,
            kind: "model", name: "model.isolated", status: "running",
            summary: { roleSlot: ev.roleSlot, taskKind: ev.taskKind, provider: ev.provider, model: ev.model } });
          return;
        }
        try {
          const active = getCurrentTraceContext();
          let traceId = (ev.traceId && isValidTraceId(ev.traceId) ? ev.traceId : active?.traceId) ?? null;
          let ownsRun = false;
          if (!traceId) {
            const syntheticRootKind = inferSyntheticRootKind(ev);
            traceId = this.startRun({
              rootKind: syntheticRootKind,
              sessionId: syntheticRootKind === "replay" ? null : ev.sessionId,
              messageId: syntheticRootKind === "replay" ? null : ev.messageId,
              startedAt: ev.startedAt,
            }).traceId;
            ownsRun = true;
          }
          this.syntheticModelRuns.set(ev.modelSpanId, { traceId, ownsRun, startedAtMs: Date.now() });
          this.retriesByModelSpan.set(ev.modelSpanId, []);
          this.startSpan({
            spanId: ev.modelSpanId,
            traceId,
            parentSpanId: ev.parentSpanId ?? active?.spanId ?? null,
            kind: "model",
            name: `model.${ev.provider}.${ev.model}`,
            status: "running",
            startedAt: ev.startedAt,
            sessionId: ev.sessionId,
            messageId: ev.messageId,
            summary: {
              provider: ev.provider,
              model: ev.model,
              isMock: ev.isMock,
              roleSlot: ev.roleSlot,
              taskKind: ev.taskKind,
              stepIndex: ev.stepIndex,
              scope: ev.scope,
              pool: ev.pool,
              dataClass: ev.dataClass,
              cacheLane: ev.cacheLane,
              instructionsHash: ev.instructionsHash,
              toolsHash: ev.toolsHash,
              toolCount: ev.toolCount,
              messageCount: ev.messageCount,
              itemCount: ev.itemCount,
              maxOutputTokens: ev.maxOutputTokens,
              reasoningEffort: ev.reasoningEffort ?? null,
              cachePrefixDrift: ev.cachePrefixDrift,
            },
          });
          if (ev.reservationId) this.addRef(traceId, ev.modelSpanId, "reservation", ev.reservationId);
        } catch (err) {
          void err; /* fail-open */
        }
      },

      onProviderRetry: (ev: KernelProviderRetryEvent) => {
        if (isolated.has(ev.modelSpanId) || !this.allowDiagnostics(ev.sessionId)) return;
        try {
          const list = this.retriesByModelSpan.get(ev.modelSpanId) ?? [];
          list.push(ev.detail);
          this.retriesByModelSpan.set(ev.modelSpanId, list);
          const tracked = this.syntheticModelRuns.get(ev.modelSpanId);
          const traceId = (ev.traceId && isValidTraceId(ev.traceId) ? ev.traceId : undefined)
            ?? getCurrentTraceContext()?.traceId
            ?? tracked?.traceId;
          if (!traceId) return;
          this.startSpan({
            traceId,
            parentSpanId: ev.modelSpanId,
            kind: "provider_retry",
            name: `provider.retry.${ev.detail.attempt}`,
            status: "error",
            startedAt: ev.at,
            endedAt: ev.at,
            sessionId: ev.sessionId,
            messageId: ev.messageId,
            errorCode: ev.detail.code ?? (ev.detail.status ? `http_${ev.detail.status}` : ev.detail.errorName),
            errorClass: ev.detail.errorName,
            summary: {
              provider: ev.provider,
              model: ev.model,
              attempt: ev.detail.attempt,
              delayMs: ev.detail.delayMs,
              httpStatus: ev.detail.status ?? null,
              providerErrorCode: ev.detail.code ?? null,
              providerRequestId: ev.detail.providerRequestId ?? null,
              retryAfterMs: ev.detail.retryAfterMs ?? null,
            },
          });
          if (ev.detail.providerRequestId) {
            this.addRef(traceId, ev.modelSpanId, "provider_request", ev.detail.providerRequestId);
          }
        } catch (err) {
          void err; /* fail-open */
        }
      },

      onModelComplete: (ev: KernelModelTraceComplete) => {
        if (finishIsolated(ev)) return;
        const tracked = this.syntheticModelRuns.get(ev.modelSpanId);
        const traceId = (ev.traceId && isValidTraceId(ev.traceId) ? ev.traceId : undefined)
          ?? getCurrentTraceContext()?.traceId
          ?? tracked?.traceId;
        const retries = this.retriesByModelSpan.get(ev.modelSpanId) ?? [];
        try {
          if (!traceId) return;
          const safeHeaders = extractWhitelistedHeaders(ev.responseHeaders, this.getSecrets());
          const captureMode = this.getDebugWireCaptureMode();
          let wireCaptureBlobHash: string | null = null;
          if (ev.wireCapture && (captureMode === "24h" || (captureMode === "errors_only" && ev.truncated))) {
            wireCaptureBlobHash = this.storeComponentWireCapture({
              traceId,
              spanId: ev.modelSpanId,
              captureMode,
              trigger: ev.truncated ? "truncated" : "debug_24h",
              messageId: ev.messageId,
              wireCapture: ev.wireCapture,
              ttlHours: 72,
            });
          }
          this.finishSpan({
            spanId: ev.modelSpanId,
            traceId,
            status: "ok",
            endedAt: ev.endedAt,
            summaryPatch: {
              responseId: ev.responseId,
              providerRequestId: ev.providerRequestId,
              responseHeaders: safeHeaders,
              finishReason: ev.finishReason,
              truncated: ev.truncated,
              ttftMs: ev.ttftMs,
              latencyMs: ev.latencyMs,
              retryCount: ev.retryCount,
              retries,
              usage: ev.usage,
              cachePrefixDrift: ev.cachePrefixDrift,
              ...(wireCaptureBlobHash ? { wireCaptureBlobHash } : {}),
            },
          });
          if (ev.providerRequestId) this.addRef(traceId, ev.modelSpanId, "provider_request", ev.providerRequestId);
          if (ev.responseId) this.addRef(traceId, ev.modelSpanId, "provider_response", ev.responseId);
          if (tracked?.ownsRun) {
            this.finishRun(traceId, "ok");
          }
        } catch (err) {
          void err;
          if (tracked?.ownsRun && traceId) {
            this.finishRun(traceId, "error");
          }
        } finally {
          this.syntheticModelRuns.delete(ev.modelSpanId);
          this.retriesByModelSpan.delete(ev.modelSpanId);
        }
      },

      onModelError: (ev: KernelModelTraceError) => {
        if (finishIsolated(ev)) return;
        const tracked = this.syntheticModelRuns.get(ev.modelSpanId);
        const traceId = (ev.traceId && isValidTraceId(ev.traceId) ? ev.traceId : undefined)
          ?? getCurrentTraceContext()?.traceId
          ?? tracked?.traceId;
        const retries = this.retriesByModelSpan.get(ev.modelSpanId) ?? [];
        const finalStatus: "aborted" | "error" = ev.outcome === "aborted" ? "aborted" : "error";
        try {
          if (!traceId) return;
          const secrets = this.getSecrets();
          const safeHeaders = extractWhitelistedHeaders(ev.responseHeaders, secrets);
          const safeMessage = redactSecretString(ev.errorMessage, secrets).value.slice(0, 600);
          let errorBodyBlobHash: string | null = null;
          if (ev.rawErrorBody) {
            errorBodyBlobHash = this.putBlob({
              traceId,
              spanId: ev.modelSpanId,
              role: "provider_error",
              kind: "provider_error_body",
              dataClass: "public",
              ttlHours: 24 * 14,
              payload: {
                provider: ev.provider,
                model: ev.model,
                httpStatus: ev.httpStatus,
                providerErrorCode: ev.providerErrorCode,
                providerRequestId: ev.providerRequestId,
                responseHeaders: safeHeaders,
                body: ev.rawErrorBody.slice(0, 8192),
              },
              sourceRefs: ev.messageId
                ? [{ sourceKind: "message", sourceId: ev.messageId, sensitive: false }]
                : undefined,
            });
          }

          // V1.1 effectiveness-first default (`errors_only`): capture redacted component-level wire snapshot on error!
          let wireCaptureBlobHash: string | null = null;
          const captureMode = this.getDebugWireCaptureMode();
          if (ev.wireCapture && captureMode !== "off") {
            wireCaptureBlobHash = this.storeComponentWireCapture({
              traceId,
              spanId: ev.modelSpanId,
              captureMode,
              trigger: "error",
              messageId: ev.messageId,
              wireCapture: ev.wireCapture,
              ttlHours: 72,
            });
          }

          this.finishSpan({
            spanId: ev.modelSpanId,
            traceId,
            status: finalStatus,
            endedAt: ev.endedAt,
            errorCode: ev.errorCode,
            errorClass: ev.errorName,
            summaryPatch: {
              errorMessage: safeMessage,
              httpStatus: ev.httpStatus,
              providerErrorCode: ev.providerErrorCode,
              providerRequestId: ev.providerRequestId,
              retryAfterMs: ev.retryAfterMs,
              responseHeaders: safeHeaders,
              errorBodyBlobHash,
              wireCaptureBlobHash,
              partialChars: ev.partialChars,
              ttftMs: ev.ttftMs,
              latencyMs: ev.latencyMs,
              retryCount: ev.retryCount,
              retries,
              cachePrefixDrift: ev.cachePrefixDrift,
            },
          });
          if (ev.providerRequestId) this.addRef(traceId, ev.modelSpanId, "provider_request", ev.providerRequestId);
          if (tracked?.ownsRun) {
            this.finishRun(traceId, finalStatus);
          }
          this.flush();
        } catch (err) {
          void err;
          if (tracked?.ownsRun && traceId) {
            this.finishRun(traceId, finalStatus);
          }
        } finally {
          this.syntheticModelRuns.delete(ev.modelSpanId);
          this.retriesByModelSpan.delete(ev.modelSpanId);
        }
      },
    };
  }

  /**
   * Fail-open `KernelToolTraceSink` injected into `KernelToolGateway` & `SideEffectLedger`
   * (preserves strict `kernel <- agent` unidirectional DAG).
   */
  public createKernelToolTraceSink(): KernelToolTraceSink {
    return {
      onToolPermissionEvaluated: (ev) => {
        try {
          const active = getCurrentTraceContext();
          if (!active?.traceId) return;
          const now = nowIso();
          this.startSpan({
            traceId: active.traceId,
            parentSpanId: active.spanId,
            kind: "tool_policy",
            name: `tool.policy.${ev.toolName}`,
            status: ev.effectiveMode === "deny" ? "error" : "ok",
            startedAt: now,
            endedAt: now,
            sessionId: ev.sessionId,
            messageId: ev.messageId,
            errorCode: ev.effectiveMode === "deny" ? `policy.${ev.ruleSource}` : null,
            summary: {
              toolName: ev.toolName,
              argsHash: ev.argsHash,
              effectiveMode: ev.effectiveMode,
              ruleSource: ev.ruleSource,
              reason: ev.reason ?? null,
            },
            priority: "low",
          });
        } catch { /* fail-open */ }
      },
      onApprovalCreated: (ev) => {
        try {
          const active = getCurrentTraceContext();
          if (!active?.traceId) return;
          const spanId = this.startSpan({
            traceId: active.traceId,
            parentSpanId: active.spanId,
            kind: "approval_created",
            name: `approval.created.${ev.kind}`,
            status: "ok",
            startedAt: ev.createdAt,
            endedAt: ev.createdAt,
            sessionId: ev.sessionId,
            taskId: ev.taskId,
            taskRevision: ev.taskRevision,
            attemptId: ev.attemptId,
            approvalId: ev.approvalId,
            summary: {
              approvalId: ev.approvalId,
              executionId: ev.executionId,
              kind: ev.kind,
              bindingHash: ev.bindingHash,
              expiresAt: ev.expiresAt,
            },
          });
          this.addRef(active.traceId, spanId, "approval", ev.approvalId);
        } catch { /* fail-open */ }
      },
      onApprovalResolved: (ev) => {
        try {
          const active = getCurrentTraceContext();
          if (!active?.traceId) return;
          const spanId = this.startSpan({
            traceId: active.traceId,
            parentSpanId: active.spanId,
            kind: "approval_resolved",
            name: `approval.resolved.${ev.status}`,
            status: ev.status === "expired" ? "error" : "ok",
            startedAt: ev.resolvedAt,
            endedAt: ev.resolvedAt,
            sessionId: ev.sessionId,
            approvalId: ev.approvalId,
            summary: {
              approvalId: ev.approvalId,
              executionId: ev.executionId,
              status: ev.status,
              approvalState: ev.approvalState,
              waitMs: ev.waitMs,
              note: ev.note ? ev.note.slice(0, 200) : null,
            },
          });
          this.addRef(active.traceId, spanId, "approval", ev.approvalId);
        } catch { /* fail-open */ }
      },
    };
  }

  /**
   * Rate-limited client diagnostics intake (`POST /api/client-diagnostics`).
   * Strictly rejects message plaintext / raw bodies / URL queries; links `client_reported_for`.
   */
  public recordClientDiagnostic(input: ClientDiagnosticInput): { ok: true; traceId: string } | { ok: false; status: number; error: string } {
    const deviceKey = input.device?.deviceId?.trim() || "unknown_device";
    const nowMs = Date.now();
    const recent = (this.clientDiagWindows.get(deviceKey) ?? []).filter((ts) => nowMs - ts < 60_000);
    if (recent.length >= CLIENT_DIAG_RATE_LIMIT_PER_MIN) {
      this.clientDiagWindows.set(deviceKey, recent);
      return { ok: false, status: 429, error: "Client diagnostic rate limit exceeded." };
    }
    recent.push(nowMs);
    this.clientDiagWindows.set(deviceKey, recent);

    const errorKind = CLIENT_DIAG_VALID_KINDS.has(input.errorKind) ? input.errorKind : "other";
    const safeSummary = redactSecretString(String(input.summary ?? "").slice(0, 500), this.getSecrets()).value;
    const { traceId } = this.startRun({
      rootKind: "client_diagnostic",
      clientRequestId: input.clientRequestId?.slice(0, 120) ?? null,
    });
    const spanId = this.startSpan({
      traceId,
      kind: "client_diagnostic",
      name: `client.${errorKind}`,
      status: "error",
      endedAt: nowIso(),
      errorCode: `client.${errorKind}`,
      errorClass: "ClientDiagnostic",
      summary: {
        errorKind,
        summary: safeSummary,
        device: input.device ?? null,
        clientVersion: input.clientVersion?.slice(0, 40) ?? null,
        websocketState: input.websocketState?.slice(0, 60) ?? null,
        networkState: input.networkState?.slice(0, 60) ?? null,
        decodeTarget: input.decodeTarget?.slice(0, 80) ?? null,
        referencedTraceId: input.traceId && isValidTraceId(input.traceId) ? input.traceId : null,
      },
    });
    if (input.traceId && isValidTraceId(input.traceId)) {
      this.addLink({
        fromTraceId: input.traceId,
        toTraceId: traceId,
        toSpanId: spanId,
        relation: "client_reported_for",
        metadata: { errorKind, deviceId: deviceKey },
      });
    }
    this.finishRun(traceId, "error");
    this.flush();
    return { ok: true, traceId };
  }

  /**
   * Startup carrier reconciliation (Spec V1.1 §3.1): scans unfinished learning_outbox,
   * pending approvals, and active/paused work_attempts for `_trace` carriers.
   */
  public reconcileCarriers(mainDb: KernelDatabase): { checked: number; orphanedStubs: number; invalidCarriers: number } {
    let checked = 0;
    let orphanedStubs = 0;
    let invalidCarriers = 0;
    this.flush();
    if (!this.db) return { checked, orphanedStubs, invalidCarriers };

    const checkOne = (entityKind: string, entityId: string, container: unknown, sessionId?: string | null) => {
      checked += 1;
      const parsed = parseTraceCarrier(container);
      if (!parsed.present) return;
      if (!parsed.valid || !parsed.carrier) {
        invalidCarriers += 1;
        const { traceId } = this.startRun({ rootKind: "watchdog_recovery", sessionId: sessionId ?? null });
        this.startSpan({
          traceId,
          kind: "carrier_reconcile",
          name: "trace_carrier_invalid",
          status: "error",
          endedAt: nowIso(),
          sessionId: sessionId ?? null,
          errorCode: "trace_carrier_invalid",
          errorClass: "CarrierValidationError",
          summary: { entityKind, entityId, reason: parsed.reason ?? "invalid" },
        });
        this.finishRun(traceId, "error");
        return;
      }
      const { traceId, originSpanId, rootKind, createdAt } = parsed.carrier;
      const exists = this.db?.query<{ c: number }, [string]>("SELECT 1 AS c FROM trace_runs WHERE trace_id = ?").get(traceId);
      if (!exists) {
        orphanedStubs += 1;
        this.startRun({ traceId, rootKind, sessionId: sessionId ?? null, startedAt: createdAt });
        this.startSpan({
          spanId: originSpanId,
          traceId,
          kind: "orphan_reconciled",
          name: `orphan.${entityKind}`,
          status: "orphaned",
          startedAt: createdAt,
          endedAt: nowIso(),
          sessionId: sessionId ?? null,
          summary: { entityKind, entityId, recoveredAtStartup: true },
        });
        this.finishRun(traceId, "orphaned");
      }
    };

    try {
      for (const ev of mainDb.listLearningOutbox("pending", 100)) {
        checkOne("learning_outbox", ev.eventId, ev.payload, ev.sessionId);
      }
      for (const ev of mainDb.listLearningOutbox("leased", 100)) {
        checkOne("learning_outbox", ev.eventId, ev.payload, ev.sessionId);
      }
      const pendingApprovals = mainDb.raw
        .query<{ id: string; session_id: string; details_json: string }, []>(
          "SELECT id, session_id, details_json FROM approvals_executions WHERE record_kind = 'approval' AND status = 'pending' LIMIT 200",
        )
        .all();
      for (const appr of pendingApprovals) {
        try {
          checkOne("approval", appr.id, JSON.parse(appr.details_json || "{}"), appr.session_id);
        } catch { /* ignore */ }
      }
      for (const sess of mainDb.listSessions("work")) {
        if (sess.status !== "active" && sess.status !== "paused") continue;
        const latest = mainDb.listWorkAttempts(sess.id, 1)[0];
        if (latest?.briefJson) {
          try { checkOne("work_attempt", latest.id, JSON.parse(latest.briefJson), sess.id); } catch { /* ignore */ }
        }
      }
      if (orphanedStubs > 0 || invalidCarriers > 0) this.flush();
    } catch { /* fail-open */ }

    return { checked, orphanedStubs, invalidCarriers };
  }

  private writeSpoolFallback(ops: QueuedOp[]): void {
    try {
      const day = nowIso().slice(0, 10);
      const dir = path.join(this.spoolDir, day);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, "events-001.jsonl");
      const serializable = ops.map((op) =>
        op.kind === "put_blob" && op.inlinePayload
          ? { ...op, inlinePayload: Buffer.from(op.inlinePayload).toString("base64") }
          : op,
      );
      const fd = fs.openSync(file, "a", 0o600);
      try {
        fs.writeFileSync(fd, `${serializable.map((o) => JSON.stringify(o)).join("\n")}\n`, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      this.droppedOps += ops.length;
      this.degraded = true;
      this.degradedReason = `spool_write_failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 240);
      this.lastDegradedAt = nowIso();
      this.lastDegradedReason = this.degradedReason;
    }
  }

  private quarantineCorruptSpoolLines(spoolFilePath: string, corruptLines: readonly string[]): void {
    if (corruptLines.length === 0) return;
    try {
      const corruptPath = `${spoolFilePath}.corrupt`;
      const fd = fs.openSync(corruptPath, "a", 0o600);
      try {
        fs.writeFileSync(fd, `${corruptLines.join("\n")}\n`, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch { /* fail-open */ }
  }

  private replaySpoolFiles(): void {
    if (!this.db || !fs.existsSync(this.spoolDir)) return;
    try {
      const days = fs.readdirSync(this.spoolDir).sort();
      for (const day of days) {
        const dir = path.join(this.spoolDir, day);
        if (!fs.statSync(dir).isDirectory()) continue;
        for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
          const full = path.join(dir, file);
          const lines = fs.readFileSync(full, "utf8").split("\n").filter((l) => l.trim().length > 0);
          const ops: QueuedOp[] = [];
          const corruptLines: string[] = [];
          for (const line of lines) {
            try {
              const rawParsed = JSON.parse(line) as Record<string, unknown>;
              if (rawParsed && typeof rawParsed === "object" && typeof rawParsed.kind === "string") {
                if (rawParsed.kind === "put_blob" && typeof rawParsed.inlinePayload === "string") {
                  rawParsed.inlinePayload = new Uint8Array(Buffer.from(rawParsed.inlinePayload, "base64"));
                }
                ops.push(rawParsed as unknown as QueuedOp);
              } else {
                corruptLines.push(line);
              }
            } catch {
              corruptLines.push(line);
            }
          }
          if (ops.length > 0) {
            if (this.applyBatch(ops)) {
              if (corruptLines.length > 0) this.quarantineCorruptSpoolLines(full, corruptLines);
              fs.rmSync(full, { force: true });
            }
          } else {
            if (corruptLines.length > 0) this.quarantineCorruptSpoolLines(full, corruptLines);
            fs.rmSync(full, { force: true });
          }
        }
        if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      }
      if (this.degraded && this.db !== null && this.countSpoolFiles() === 0) {
        this.degraded = false;
        this.degradedReason = null;
      }
    } catch { /* fail-open */ }
  }

  /**
   * Coalesces matching `start_span` + `finish_span` pairs within the same flush batch into a single
   * `INSERT` (eliminating `SELECT` + `JSON.parse` + `UPDATE trace_spans` round-trips).
   */
  private coalesceBatch(batch: QueuedOp[]): QueuedOp[] {
    const out: QueuedOp[] = [];
    const startSpanIdxById = new Map<string, number>();

    for (const op of batch) {
      if (op.kind === "start_span") {
        const cloned: QueuedOp = {
          priority: op.priority,
          kind: "start_span",
          span: { ...op.span, summary: op.span.summary ? { ...op.span.summary } : {} },
        };
        startSpanIdxById.set(op.span.spanId, out.length);
        out.push(cloned);
        continue;
      }
      if (op.kind === "finish_span") {
        const idx = startSpanIdxById.get(op.finish.spanId);
        if (idx !== undefined) {
          const target = out[idx];
          if (target && target.kind === "start_span") {
            const f = op.finish;
            target.span.status = f.status;
            target.span.endedAt = f.endedAt;
            if (f.errorCode !== undefined && f.errorCode !== null) target.span.errorCode = f.errorCode;
            if (f.errorClass !== undefined && f.errorClass !== null) target.span.errorClass = f.errorClass;
            if (f.summaryPatch) {
              target.span.summary = { ...(target.span.summary ?? {}), ...f.summaryPatch };
            }
            continue;
          }
        }
      }
      out.push(op);
    }
    return out;
  }

  private applyBatch(batch: QueuedOp[]): boolean {
    if (!this.db || batch.length === 0) return false;
    const coalesced = this.coalesceBatch(batch);
    try {
      const db = this.db;
      const runTx = db.transaction((ops: QueuedOp[]) => {
        const ensuredRuns = new Set<string>();
        const deferredLastAt = new Map<string, string>();
        const recordLastAt = (traceId: string, at: string) => {
          const prev = deferredLastAt.get(traceId);
          if (!prev || at > prev) deferredLastAt.set(traceId, at);
        };

        for (const op of ops) {
          switch (op.kind) {
            case "upsert_fingerprint": {
              const f = op.fp;
              db.query(
                `INSERT OR IGNORE INTO runtime_fingerprints
                 (fingerprint_id, full_hash, git_sha, dirty_tree, app_version, bun_version, schema_version,
                  prompt_protocol_hash, context_policy_hash, memory_ranking_hash, router_policy_hash, learning_protocol_hash,
                  model_slots_json, acp_agents_json, feature_flags_hash, redaction_version, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              ).run(
                f.fingerprintId, f.fullHash, f.gitSha, f.dirtyTree ? 1 : 0, f.appVersion, f.bunVersion, f.schemaVersion,
                f.promptProtocolHash, f.contextPolicyHash, f.memoryRankingHash, f.routerPolicyHash, f.learningProtocolHash,
                f.modelSlotsJson, f.acpAgentsJson, f.featureFlagsHash, f.redactionVersion, f.createdAt,
              );
              break;
            }
            case "start_run": {
              const r = op.run;
              db.query(
                `INSERT INTO trace_runs
                 (trace_id, fingerprint_id, root_kind, root_at, last_at, status, client_request_id, session_id, message_id, task_id, task_revision, redaction_version, schema_version)
                 VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, 1)
                 ON CONFLICT(trace_id) DO UPDATE SET
                   last_at = excluded.last_at,
                   client_request_id = COALESCE(trace_runs.client_request_id, excluded.client_request_id),
                   session_id = COALESCE(trace_runs.session_id, excluded.session_id),
                   message_id = COALESCE(trace_runs.message_id, excluded.message_id),
                   task_id = COALESCE(trace_runs.task_id, excluded.task_id),
                   task_revision = COALESCE(trace_runs.task_revision, excluded.task_revision)`,
              ).run(
                r.traceId, r.fingerprintId, r.rootKind, r.at, r.at,
                r.clientRequestId ?? null, r.sessionId ?? null, r.messageId ?? null, r.taskId ?? null, r.taskRevision ?? null,
                REDACTION_VERSION,
              );
              ensuredRuns.add(r.traceId);
              break;
            }
            case "finish_run": {
              db.query("UPDATE trace_runs SET status = ?, last_at = ? WHERE trace_id = ?").run(op.status, op.at, op.traceId);
              deferredLastAt.delete(op.traceId);
              break;
            }
            case "start_span": {
              const s = op.span;
              // Ensure parent trace_run exists even if startSpan raced startRun
              if (!ensuredRuns.has(s.traceId)) {
                db.query(
                  `INSERT OR IGNORE INTO trace_runs (trace_id, fingerprint_id, root_kind, root_at, last_at, status, session_id, message_id, task_id, task_revision, redaction_version, schema_version)
                   VALUES (?, ?, 'user_turn', ?, ?, 'running', ?, ?, ?, ?, ?, 1)`,
                ).run(
                  s.traceId, this.currentFingerprint?.fingerprintId ?? null, s.startedAt, s.startedAt,
                  s.sessionId ?? null, s.messageId ?? null, s.taskId ?? null, s.taskRevision ?? null, REDACTION_VERSION,
                );
                ensuredRuns.add(s.traceId);
              }
              db.query(
                `INSERT OR REPLACE INTO trace_spans
                 (span_id, trace_id, parent_span_id, event_seq, kind, name, status, started_at, ended_at,
                  session_id, message_id, task_id, task_revision, attempt_id, operation_id, approval_id, learning_event_id,
                  error_code, error_class, summary_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              ).run(
                s.spanId, s.traceId, s.parentSpanId ?? null, s.eventSeq, s.kind, s.name, s.status, s.startedAt, s.endedAt ?? null,
                s.sessionId ?? null, s.messageId ?? null, s.taskId ?? null, s.taskRevision ?? null,
                s.attemptId ?? null, s.operationId ?? null, s.approvalId ?? null, s.learningEventId ?? null,
                s.errorCode ?? null, s.errorClass ?? null, JSON.stringify(s.summary ?? {}),
              );
              recordLastAt(s.traceId, s.endedAt ?? s.startedAt);
              break;
            }
            case "finish_span": {
              const f = op.finish;
              const existing = db.query<{ summary_json: string }, [string]>("SELECT summary_json FROM trace_spans WHERE span_id = ?").get(f.spanId);
              if (existing) {
                let merged: Record<string, unknown> = {};
                try { merged = JSON.parse(existing.summary_json) as Record<string, unknown>; } catch (parseErr) { void parseErr; }
                if (f.summaryPatch) merged = { ...merged, ...f.summaryPatch };
                db.query(
                  `UPDATE trace_spans SET status = ?, ended_at = ?, error_code = COALESCE(?, error_code), error_class = COALESCE(?, error_class), summary_json = ? WHERE span_id = ?`,
                ).run(f.status, f.endedAt, f.errorCode ?? null, f.errorClass ?? null, JSON.stringify(merged), f.spanId);
                recordLastAt(f.traceId, f.endedAt);
              }
              break;
            }
            case "add_ref": {
              db.query("INSERT OR IGNORE INTO trace_refs (trace_id, span_id, ref_type, ref_id) VALUES (?, ?, ?, ?)")
                .run(op.traceId, op.spanId, op.refType, op.refId);
              break;
            }
            case "add_link": {
              const l = op.link;
              if (this.wouldCreateLinkCycle(l.fromTraceId, l.toTraceId, false)) break;
              db.query(
                `INSERT OR IGNORE INTO trace_links (from_trace_id, to_trace_id, from_span_id, to_span_id, relation, created_at, metadata_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ).run(l.fromTraceId, l.toTraceId, l.fromSpanId ?? null, l.toSpanId ?? null, l.relation, l.createdAt, JSON.stringify(l.metadata ?? {}));
              break;
            }
            case "put_blob": {
              db.query(
                `INSERT OR IGNORE INTO trace_blobs
                 (blob_hash, kind, mime, compression, size_bytes, payload, file_rel_path, data_class, redaction_version, created_at, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              ).run(
                op.blobHash, op.kindName, op.mime, op.compression, op.sizeBytes, op.inlinePayload, op.fileRelPath,
                op.dataClass, REDACTION_VERSION, op.createdAt, op.expiresAt,
              );
              for (const sr of op.sourceRefs) {
                db.query(
                  `INSERT OR IGNORE INTO trace_blob_refs (blob_hash, span_id, role, source_kind, source_id, source_version, sensitive)
                   VALUES (?, ?, ?, ?, ?, ?, ?)`,
                ).run(op.blobHash, op.spanId, op.role, sr.sourceKind, sr.sourceId, sr.sourceVersion ?? null, sr.sensitive ? 1 : 0);
              }
              break;
            }
            case "tombstone": {
              db.query(
                `INSERT OR IGNORE INTO trace_tombstones (tombstone_id, scope_kind, scope_value, source_ref, created_at, reason)
                 VALUES (?, ?, ?, ?, ?, ?)`,
              ).run(op.tombstoneId, op.scopeKind, op.scopeValue, op.sourceRef, op.createdAt, op.reason);
              break;
            }
          }
        }
        if (deferredLastAt.size > 0) {
          const updLastAt = db.query("UPDATE trace_runs SET last_at = ? WHERE trace_id = ? AND last_at < ?");
          for (const [tid, at] of deferredLastAt) {
            updLastAt.run(at, tid, at);
          }
        }
      });
      runTx(coalesced);
      if (this.degraded && this.countSpoolFiles() === 0) {
        this.degraded = false;
        this.degradedReason = null;
      }
      return true;
    } catch (err) {
      this.handleSidecarFailure(err);
      this.writeSpoolFallback(batch);
      return false;
    }
  }

  public flush(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.queue.length === 0) return;
    const batch = this.queue.splice(0, this.queue.length);
    if (!this.db) {
      this.writeSpoolFallback(batch);
      return;
    }
    this.applyBatch(batch);
  }

  /** Read handle for `trace_queries.ts` (automatically flushes queued writes first). */
  public getReadableDb(): Database | null {
    this.flush();
    return this.db;
  }

  public close(): void {
    if (this.closed) return;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const [spanId, tracked] of this.syntheticModelRuns) {
      if (tracked.ownsRun) {
        this.finishSpan({
          spanId,
          traceId: tracked.traceId,
          status: "aborted",
          errorCode: "trace_store_closed",
        });
        this.finishRun(tracked.traceId, "aborted");
      }
    }
    this.syntheticModelRuns.clear();
    this.retriesByModelSpan.clear();
    this.activeRunIds.clear();
    this.lastManifestByTrace.clear();
    this.flush();
    this.closed = true;
    try { this.db?.close(); } catch (closeErr) { void closeErr; }
    this.db = null;
  }
}
