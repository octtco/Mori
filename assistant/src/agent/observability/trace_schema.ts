import type {
  DeviceContext, KernelModelTraceStart, StoredDataClass, TraceLinkRelation, TraceRootKind,
} from "../../types.ts";
import type { RuntimeFingerprintInput } from "./fingerprint.ts";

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

export const TRACE_DB_SCHEMA = `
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

export function isCorruptionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(msg);
}

export function inferSyntheticRootKind(ev: KernelModelTraceStart): TraceRootKind {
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
