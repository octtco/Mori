import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_BOT_ID } from "../types.ts";
import type {
  AuditActor, AuditEventRecord, BackupInfo, BackupVerificationResult, BudgetCapMode, CognitiveAudience,
  CognitiveVisibility, DeliveryFeedbackRecord, DevicePlatform, LearningOutboxRecord, LocalDeviceIdentity,
  MessageRecord, MessageRole, MessageStatus, ModelRoleSlot, PermissionMode, PresentedTaskEntry, RecoveryReport,
  SessionKind, SessionRecord, SessionStatus, StoredDataClass, SyncCursor, SyncMessagePayload, SyncSessionPayload,
  TurnOutcomeSignal, TurnTraceRecord, WorkAttemptRecord,
} from "../types.ts";

export interface KernelDatabaseOptions {
  dataDir: string;
  migrationsDir: string;
  maxBackups?: number;
  getTraceContext?: () => { traceId?: string; spanId?: string } | undefined;
}
export const SESSION_COMPACTION_SECURITY_VERSION = 2;
export interface SessionCompaction {
  projectionIdentity?: import("../types.ts").ModelProjection;
  sessionId: string; cutoffMessageId: string; summaryText: string; dataClass: StoredDataClass;
  tokensBefore: number; tokensAfter: number; updatedAt: string; securityVersion?: number;
}
export interface StoredPermissionRule {
  toolName: string; mode: PermissionMode; scope: Record<string, unknown>; enabled: boolean; updatedAt: string;
}
export interface LegacyMigrationReport {
  coldBackupPath: string; migratedSessions: number; skippedSessions: number; migratedMessages: number;
  migratedMemories: number; migratedCorrections: number;
}
export interface RestoreResult {
  restoredFrom: string; preRestoreBackupPath: string; pausedWorkSessions: number;
  interruptedStreamingMessages: number; recoveredBudgetReservations: number;
}
interface PersistedStateFile {
  kv: Record<string, string>;
  permissionRules: Record<string, StoredPermissionRule>;
  migrations: Array<{ version: number; name: string; appliedAt: string }>;
}
type RowObj = Record<string, unknown>;

const visibleMessage = "CASE WHEN json_valid(metadata_json) THEN json_type(metadata_json, '$.superseded') END IS NOT 'true'";
const boundedInt = (value: number | undefined, fallback: number, min: number, max: number) =>
  value == null || !Number.isFinite(value) ? fallback : Math.min(max, Math.max(min, Math.trunc(value)));

function searchSnippet(content: string, terms: string[]): string {
  const text = content.replace(/\s+/gu, " ").trim(), lower = text.toLowerCase();
  const match = terms.reduce((first, term) => Math.min(first, lower.indexOf(term)), text.length);
  const chars = Array.from(text), center = Array.from(text.slice(0, match)).length;
  const start = Math.max(0, Math.min(center - 60, chars.length - 120));
  return (start ? "…" : "") + chars.slice(start, start + 120).join("") + (start + 120 < chars.length ? "…" : "");
}

const nowIso = () => new Date().toISOString();
const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const str = (v: unknown, fb = "") => (v == null ? fb : String(v));
const opt = (v: unknown) => (v == null ? null : String(v));

const HLC_PATTERN = /^(\d{13})-([0-9a-f]{4})-(.+)$/;

export function formatHlc(ms: number, counter: number, deviceId: string): string {
  const safeMs = Math.max(0, Math.trunc(ms));
  const safeCounter = Math.max(0, Math.min(0xffff, Math.trunc(counter)));
  return `${String(safeMs).padStart(13, "0")}-${safeCounter.toString(16).padStart(4, "0")}-${deviceId}`;
}

export function parseHlc(raw: string | null | undefined): { ms: number; counter: number; deviceId: string } | null {
  if (!raw || typeof raw !== "string") return null;
  const m = HLC_PATTERN.exec(raw.trim());
  if (!m) return null;
  return { ms: Number(m[1]), counter: parseInt(m[2]!, 16), deviceId: m[3]! };
}

export function compareHlc(a: string | null | undefined, b: string | null | undefined): number {
  const left = a ?? "";
  const right = b ?? "";
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function defaultLocalPlatform(): DevicePlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "linux") return "linux";
  return "unknown";
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try { const p = JSON.parse(raw); return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : {}; }
  catch { return {}; }
}
function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try { const p = JSON.parse(raw); return Array.isArray(p) ? p.map(String) : []; }
  catch { return []; }
}
function atomicWriteJson(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(data, null, 2), "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, filePath);
}
const listTables = (db: Database) =>
  db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'cognitive_fts%' ORDER BY name"
  ).all().map((r) => r.name);
const hasColumn = (db: Database, table: string, col: string) =>
  db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);

// --- Hot Backup, Verification & Safe Restore (`VACUUM INTO`) ---

function backupTimestamp(d: Date): string {
  const p = (n: number, l = 2) => String(n).padStart(l, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${p(d.getUTCMilliseconds(), 3)}`;
}

export function verifyBackupFile(backupPath: string): BackupVerificationResult {
  const resolved = path.resolve(backupPath);
  if (!fs.existsSync(resolved)) return { ok: false, integrity: "missing", tables: [], error: "Backup file does not exist" };
  let checkDb: Database | null = null;
  try {
    checkDb = new Database(resolved, { readonly: true });
    const integrity = checkDb.query<{ integrity_check: string }, []>("PRAGMA integrity_check;").get()?.integrity_check ?? "unknown";
    const tables = checkDb.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC").all().map((r) => r.name);
    const hasCore = tables.includes("sessions") && tables.includes("messages");
    const ok = integrity === "ok" && hasCore;
    return { ok, integrity, tables, error: ok ? undefined : `Integrity=${integrity}, hasCoreTables=${String(hasCore)}` };
  } catch (err) {
    return { ok: false, integrity: "error", tables: [], error: err instanceof Error ? err.message : String(err) };
  } finally { checkDb?.close(); }
}

export function listBackupFiles(backupsDir: string): BackupInfo[] {
  if (!fs.existsSync(backupsDir)) return [];
  const out: BackupInfo[] = [];
  for (const filename of fs.readdirSync(backupsDir).filter((f) => f.endsWith(".sqlite")).sort().reverse()) {
    const fullPath = path.join(backupsDir, filename);
    try {
      const stat = fs.statSync(fullPath);
      const match = /^assistant-\d{8}-\d{6}-\d{3}-(.+)\.sqlite$/.exec(filename);
      out.push({ filename, path: fullPath, sizeBytes: stat.size, createdAt: stat.mtime.toISOString(), reason: match?.[1] ?? "unknown" });
    } catch { /* File deleted concurrently */ }
  }
  return out;
}

/** Consistent snapshot safe under active WAL mode, verified before keeping. */
export function runVacuumBackup(rawDb: Database, backupsDir: string, reason: string, maxBackups: number): BackupInfo {
  fs.mkdirSync(backupsDir, { recursive: true });
  const cleanReason = reason.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "manual";
  const now = new Date();
  const filename = `assistant-${backupTimestamp(now)}-${cleanReason}.sqlite`;
  const targetPath = path.join(backupsDir, filename);
  rawDb.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}';`);
  const check = verifyBackupFile(targetPath);
  if (!check.ok) {
    try { fs.unlinkSync(targetPath); } catch { /* ignore cleanup */ }
    throw new Error(`Backup verification failed: ${check.error ?? check.integrity}`);
  }
  for (const old of listBackupFiles(backupsDir).slice(maxBackups)) {
    try { fs.unlinkSync(old.path); } catch { /* already deleted */ }
  }
  return { filename, path: targetPath, sizeBytes: fs.statSync(targetPath).size, createdAt: now.toISOString(), reason: cleanReason };
}

/** Minimal 6-table SQLite runtime DB + atomic `state.json` + append-only `audit.jsonl` + archived legacy migration. */
export class KernelDatabase {
  public readonly dataDir: string;
  public readonly dbPath: string;
  public readonly backupsDir: string;
  public readonly statePath: string;
  public readonly auditPath: string;
  public readonly migrationsDir: string;
  public readonly maxBackups: number;
  public readonly legacyMigrationReport: LegacyMigrationReport | null;
  private db: Database;
  private state: PersistedStateFile;
  private auditSeq = 0;
  private hlcMs = 0;
  private hlcCounter = 0;
  private hlcDirty = false;
  private readonly getTraceContext?: () => { traceId?: string; spanId?: string } | undefined;

  constructor(options: KernelDatabaseOptions) {
    this.getTraceContext = options.getTraceContext;
    this.dataDir = path.resolve(options.dataDir);
    this.dbPath = path.join(this.dataDir, "assistant.sqlite");
    this.backupsDir = path.join(this.dataDir, "backups");
    this.statePath = path.join(this.dataDir, "state.json");
    this.auditPath = path.join(this.dataDir, "audit.jsonl");
    this.migrationsDir = path.resolve(options.migrationsDir);
    this.maxBackups = options.maxBackups ?? 10;
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.backupsDir, { recursive: true, mode: 0o700 });
    this.state = this.loadStateFile();
    const savedHlc = parseHlc(this.state.kv.sync_hlc_last);
    if (savedHlc) {
      this.hlcMs = savedHlc.ms;
      this.hlcCounter = savedHlc.counter;
    }
    this.auditSeq = this.readLastAuditSeq();
    this.legacyMigrationReport = this.migrateLegacyDatabaseIfNeeded();
    this.db = this.openConnection();
    this.applyMigrations();
  }

  public get raw(): Database { return this.db; }

  private openConnection(): Database {
    const conn = new Database(this.dbPath, { create: true });
    conn.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    return conn;
  }

  private loadStateFile(): PersistedStateFile {
    if (fs.existsSync(this.statePath)) {
      try {
        const p = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as Partial<PersistedStateFile>;
        return {
          kv: p.kv && typeof p.kv === "object" ? { ...p.kv } : {},
          permissionRules: p.permissionRules && typeof p.permissionRules === "object" ? { ...p.permissionRules } : {},
          migrations: Array.isArray(p.migrations) ? [...p.migrations] : [],
        };
      } catch {
        // Preserve corrupt state.json before falling back so rules/settings are never silently lost.
        try { fs.copyFileSync(this.statePath, `${this.statePath}.corrupt.${Date.now()}`); } catch { /* best effort */ }
      }
    }
    return { kv: {}, permissionRules: {}, migrations: [] };
  }

  /** Reads up to `maxLines` trailing lines from a JSONL file backwards in fixed chunks (avoids full-file readFileSync). */
  private readTailLines(filePath: string, maxLines: number, maxBytes = 4 * 1024 * 1024): string[] {
    if (!fs.existsSync(filePath) || maxLines <= 0) return [];
    let fd: number | null = null;
    try {
      const stat = fs.statSync(filePath);
      if (stat.size <= 0) return [];
      fd = fs.openSync(filePath, "r");
      const chunkSize = 64 * 1024;
      let pos = stat.size;
      let totalRead = 0;
      const chunks: Buffer[] = [];
      let newlineCount = 0;
      while (pos > 0 && totalRead < maxBytes && newlineCount <= maxLines) {
        const readLen = Math.min(chunkSize, pos, maxBytes - totalRead);
        pos -= readLen;
        const buf = Buffer.allocUnsafe(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, pos);
        if (bytesRead <= 0) break;
        const slice = bytesRead === readLen ? buf : buf.subarray(0, bytesRead);
        chunks.unshift(slice);
        totalRead += bytesRead;
        for (let i = 0; i < slice.length; i += 1) {
          if (slice[i] === 0x0a) newlineCount += 1;
        }
      }
      const text = Buffer.concat(chunks).toString("utf8");
      const lines = text.split("\n");
      // If we stopped mid-file, the first element may be a partial line — drop it.
      if (pos > 0 && lines.length > 1) lines.shift();
      return lines.filter((l) => l.trim().length > 0).slice(-maxLines);
    } catch {
      return [];
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  private readLastAuditSeq(): number {
    if (!fs.existsSync(this.auditPath)) return 0;
    try {
      for (const line of this.readTailLines(this.auditPath, 20, 128 * 1024).reverse()) {
        const id = (JSON.parse(line) as { id?: unknown }).id;
        if (typeof id === "number" && Number.isFinite(id)) return id;
      }
    } catch { /* ignore unreadable tail */ }
    return 0;
  }

  private saveStateFile(): void { atomicWriteJson(this.statePath, this.state); }

  /** Cold-backups any pre-refactor multi-table DB, exports memories/identity metadata to disk, and builds a 6-table DB. */
  private migrateLegacyDatabaseIfNeeded(): LegacyMigrationReport | null {
    if (!fs.existsSync(this.dbPath)) return null;
    const probe = new Database(this.dbPath, { readonly: true });
    const tables = (() => { try { return listTables(probe); } finally { probe.close(); } })();
    if (!tables.length || (tables.includes("approvals_executions") && !tables.includes("memories") && !tables.includes("schema_migrations"))) return null;

    const legacy = new Database(this.dbPath);
    legacy.exec("PRAGMA busy_timeout = 5000;");
    // Keep pre-v2 legacy cold backup in a dedicated non-rotating archive directory.
    const archiveDir = path.join(this.dataDir, "migration_archive");
    let coldBackupPath: string;
    try { coldBackupPath = runVacuumBackup(legacy, archiveDir, "pre-v2-core-cold", 100).path; }
    catch (error) { legacy.close(); throw error; }

    const tmpDbPath = `${this.dbPath}.v2.${randomUUID().slice(0, 8)}.tmp`;
    const nextDb = new Database(tmpDbPath, { create: true });
    let migratedSessions = 0, skippedSessions = 0, migratedMessages = 0;

    try {
      nextDb.exec("PRAGMA foreign_keys = ON;");
      nextDb.exec(fs.readFileSync(path.join(this.migrationsDir, "001_core.sql"), "utf8"));
      nextDb.exec("PRAGMA user_version = 1;");

      const allRows = (table: string, primaryOnly = false): RowObj[] => {
        if (!tables.includes(table)) return [];
        const filter = primaryOnly && hasColumn(legacy, table, "bot_id") ? " WHERE bot_id = 'primary' OR bot_id IS NULL" : "";
        return legacy.query<RowObj, []>(`SELECT * FROM ${table}${filter}`).all();
      };
      const compactions = new Map<string, string>(allRows("session_compactions").map((r) => [str(r.session_id), JSON.stringify({
        sessionId: str(r.session_id), cutoffMessageId: str(r.cutoff_message_id), summaryText: str(r.summary_text),
        dataClass: str(r.data_class, "personal"), tokensBefore: Number(r.tokens_before ?? 0),
        tokensAfter: Number(r.tokens_after ?? 0), updatedAt: str(r.updated_at, nowIso()),
      })]));

      const sessIds = new Set<string>();
      const allLegacySessions = allRows("sessions", false);
      const primarySessions = allRows("sessions", true);
      skippedSessions = Math.max(0, allLegacySessions.length - primarySessions.length);
      nextDb.transaction(() => {
        const insSess = nextDb.query("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const r of primarySessions) {
          const id = str(r.id); sessIds.add(id); migratedSessions += 1;
          insSess.run(id, r.kind === "work" ? "work" : "bot", str(r.title, "对话"), str(r.status, "active"),
            str(r.channel, "native"), str(r.data_class, "personal"), Number(r.revision ?? 1), opt(r.task_spec_json),
            opt(r.locked_slot), opt(r.locked_provider), opt(r.locked_model), Number(r.is_primary ?? 0),
            opt(r.tool_clear_cutoff_message_id), opt(r.last_model_call_at), compactions.get(id) ?? null,
            str(r.created_at, nowIso()), str(r.updated_at, nowIso()));
        }
        const insMsg = nextDb.query("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const r of allRows("messages")) {
          if (!sessIds.has(str(r.session_id))) continue;
          migratedMessages += 1;
          insMsg.run(str(r.id), str(r.session_id), str(r.role, "user"), str(r.content), str(r.status, "committed"),
            str(r.data_class, "personal"), str(r.metadata_json, "{}"), str(r.created_at, nowIso()), str(r.updated_at, nowIso()));
        }
        const insSide = nextDb.query("INSERT INTO side_chats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const r of allRows("side_chats")) {
          if (!sessIds.has(str(r.session_id)) || !sessIds.has(str(r.parent_session_id))) continue;
          insSide.run(str(r.session_id), str(r.parent_session_id), opt(r.anchor_message_id), str(r.topic, "旁聊"),
            str(r.status, "active"), opt(r.distilled_summary), str(r.distilled_refs_json, "[]"), str(r.created_at, nowIso()), str(r.updated_at, nowIso()));
        }
        const insAe = nextDb.query("INSERT INTO approvals_executions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const r of allRows("tool_executions")) {
          if (!sessIds.has(str(r.session_id))) continue;
          insAe.run(str(r.id), "execution", str(r.session_id), opt(r.message_id), null, str(r.tool_name), null, null, null,
            str(r.args_json, "{}"), str(r.args_hash), opt(r.idempotency_key), str(r.permission_mode, "auto_allow"),
            str(r.status, "completed"), Number(r.side_effect ?? 0), str(r.data_class, "personal"), opt(r.result_json),
            "{}", null, null, opt(r.error_text), str(r.created_at, nowIso()), str(r.updated_at, nowIso()), null);
        }
        for (const r of allRows("approval_requests")) {
          if (!sessIds.has(str(r.session_id))) continue;
          insAe.run(str(r.id), "approval", str(r.session_id), null, opt(r.tool_execution_id), null,
            str(r.kind, "tool_approval"), str(r.title), str(r.summary), "{}", null, null, null, str(r.status, "pending"),
            0, "personal", null, str(r.details_json, "{}"), str(r.binding_hash), opt(r.decision_note), null,
            str(r.created_at, nowIso()), str(r.resolved_at ?? r.created_at, nowIso()), opt(r.resolved_at));
        }
        const insBud = nextDb.query("INSERT INTO budget_ledger VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const r of allRows("budget_ledger")) {
          insBud.run(str(r.id), opt(r.session_id), str(r.provider, "mock"), str(r.model), str(r.status, "settled"),
            str(r.pool, "foreground"), str(r.role_slot, "companion"), Number(r.reserved_usd ?? 0), Number(r.actual_usd ?? 0),
            Number(r.input_tokens ?? 0), Number(r.cached_tokens ?? 0), Number(r.output_tokens ?? 0), str(r.created_at, nowIso()), opt(r.settled_at));
        }
        const insTrc = nextDb.query("INSERT INTO turn_traces VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const r of allRows("turn_traces")) {
          insTrc.run(str(r.id), opt(r.session_id), opt(r.message_id), str(r.role_slot, "companion"), str(r.provider, "mock"),
            str(r.model), str(r.identity_hashes_json, "{}"), str(r.recalled_memory_ids_json, "[]"), opt(r.query_preview),
            str(r.data_class, "personal"), Number(r.input_tokens ?? 0), Number(r.cached_tokens ?? 0), Number(r.output_tokens ?? 0),
            Number(r.cost_usd ?? 0), Number(r.latency_ms ?? 0), str(r.outcome_signal, "normal"), str(r.metadata_json, "{}"), str(r.created_at, nowIso()));
        }
      })();

      for (const r of allRows("system_state")) this.state.kv[str(r.key)] = str(r.value);
      for (const r of allRows("permission_rules")) {
        const name = str(r.tool_name);
        this.state.permissionRules[name] = { toolName: name, mode: str(r.mode) as PermissionMode, scope: parseJsonObject(opt(r.scope_json)), enabled: Number(r.enabled ?? 1) === 1, updatedAt: str(r.updated_at, nowIso()) };
      }
      this.state.migrations = [{ version: 1, name: "001_core.sql", appliedAt: nowIso() }];
      this.saveStateFile();

      // Export legacy memories & corrections for FileMemory ingestion (preserves kernel <- agent boundary).
      const exportedMemories = allRows("memories", true).filter((r) => str(r.content).trim().length > 0).map((r) => ({
        id: str(r.id), kind: ["fact", "preference", "hypothesis", "task_lesson"].includes(str(r.kind)) ? str(r.kind) : "fact",
        content: str(r.content).trim(), scope: opt(r.scope), status: ["active", "corrected", "retired"].includes(str(r.status)) ? str(r.status) : "active",
        dataClass: ["public", "personal", "restricted"].includes(str(r.data_class)) ? str(r.data_class) : "personal",
        sourceRefs: parseJsonArray(opt(r.source_refs_json)), createdAt: str(r.created_at, nowIso()), updatedAt: str(r.updated_at, nowIso()),
      }));
      const exportedCorrections = allRows("corrections", true).filter((r) => str(r.rejected_claim).trim().length > 0).map((r) => ({
        id: str(r.id), memoryId: opt(r.memory_id), rejectedClaim: str(r.rejected_claim).trim(), correctedTruth: opt(r.corrected_truth), createdAt: str(r.created_at, nowIso()),
      }));
      if (exportedMemories.length || exportedCorrections.length) {
        atomicWriteJson(path.join(this.dataDir, "memory", "legacy_import.json"), { memories: exportedMemories, corrections: exportedCorrections });
      }
      const idRevs = allRows("identity_revisions", true), revPath = path.join(this.dataDir, "identity", "revisions.json");
      if (idRevs.length && !fs.existsSync(revPath)) {
        atomicWriteJson(revPath, idRevs.map((r) => ({
          id: str(r.id), botId: DEFAULT_BOT_ID, docKey: str(r.doc_key), version: Number(r.version),
          snapshotFilename: str(r.snapshot_filename), contentHash: str(r.content_hash), parentHash: opt(r.parent_hash),
          diffText: str(r.diff_text), actor: str(r.actor, "system_seed"), rationale: opt(r.rationale),
          triggerRefs: parseJsonArray(opt(r.trigger_refs_json)), status: str(r.status, "active"),
          approvalId: opt(r.approval_id), createdAt: str(r.created_at, nowIso()), resolvedAt: opt(r.resolved_at),
        })));
      }

      nextDb.close(); legacy.close();
      const check = verifyBackupFile(tmpDbPath);
      if (!check.ok) throw new Error(`Migrated database failed integrity check: ${check.error ?? check.integrity}`);
      for (const s of ["-wal", "-shm"]) if (fs.existsSync(`${this.dbPath}${s}`)) fs.unlinkSync(`${this.dbPath}${s}`);
      fs.renameSync(tmpDbPath, this.dbPath);
      const report: LegacyMigrationReport = { coldBackupPath, migratedSessions, skippedSessions, migratedMessages, migratedMemories: exportedMemories.length, migratedCorrections: exportedCorrections.length };
      this.appendAuditEvent({ eventType: "db.legacy_migrated", actor: "kernel", dataClass: "public", payload: { ...report } });
      return report;
    } catch (error) {
      try { nextDb.close(); } catch { /* already closed */ }
      try { legacy.close(); } catch { /* already closed */ }
      try { if (fs.existsSync(tmpDbPath)) fs.unlinkSync(tmpDbPath); } catch { /* cleanup temp */ }
      throw error;
    }
  }

  private readSchemaVersion(): number { return this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0; }

  public applyMigrations(): Array<{ version: number; name: string }> {
    if (!fs.existsSync(this.migrationsDir)) throw new Error(`Migrations directory not found: ${this.migrationsDir}`);
    const currentVersion = this.readSchemaVersion();
    const pending = fs.readdirSync(this.migrationsDir)
      .filter((n) => /^\d+_.+\.sql$/.test(n))
      .sort((a, b) => Number(a.split("_")[0]) - Number(b.split("_")[0]))
      .map((name) => ({ version: Number(name.split("_")[0]), name, fullPath: path.join(this.migrationsDir, name) }))
      .filter((item) => item.version > currentVersion);
    if (!pending.length) return [];
    if (currentVersion > 0) runVacuumBackup(this.db, this.backupsDir, `pre-migration-v${pending[0]!.version}`, this.maxBackups);

    const applied: Array<{ version: number; name: string }> = [];
    for (const m of pending) {
      const sql = fs.readFileSync(m.fullPath, "utf8");
      this.db.transaction(() => { this.db.exec(sql); this.db.exec(`PRAGMA user_version = ${m.version};`); })();
      this.state.migrations = [...this.state.migrations.filter((x) => x.version !== m.version), { version: m.version, name: m.name, appliedAt: nowIso() }]
        .sort((a, b) => a.version - b.version);
      this.saveStateFile();
      applied.push({ version: m.version, name: m.name });
    }
    return applied;
  }

  public getAppliedMigrations() {
    if (this.state.migrations.length) return [...this.state.migrations];
    const v = this.readSchemaVersion();
    return v > 0 ? [{ version: v, name: "001_core.sql", appliedAt: nowIso() }] : [];
  }
  public getTableNames(): string[] { return listTables(this.db); }

  // --- Atomic State & Permission Rules (`state.json`) + Append-Only Audit (`audit.jsonl`) ---

  public getState(key: string): string | null { return Object.prototype.hasOwnProperty.call(this.state.kv, key) ? this.state.kv[key]! : null; }
  public setState(key: string, value: string): void { this.state.kv[key] = value; this.hlcDirty = false; this.saveStateFile(); }
  public deleteState(key: string): void { delete this.state.kv[key]; this.hlcDirty = false; this.saveStateFile(); }

  public setStates(changes: Record<string, string | null>): void {
    this.setStateBatch(changes);
  }

  /** Publish related settings together, including in memory, only after the atomic rename succeeds. */
  public setStateBatch(changes: Record<string, string | null>): void {
    const kv = { ...this.state.kv };
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete kv[key];
      else kv[key] = value;
    }
    const next = { ...this.state, kv };
    atomicWriteJson(this.statePath, next);
    this.state = next;
    this.hlcDirty = false;
  }

  /**
   * Reloads `state.json` from disk into memory (used after manifest backup restore so stale in-memory
   * settings NEVER overwrite the restored snapshot!), optionally preserving this node's local replica identity.
   */
  public reloadStateFromDisk(options: { preserveLocalDeviceIdentity?: boolean } = {}): void {
    const preservedIdentityKeys = ["local_device_id", "local_device_label", "local_device_platform", "local_device_created_at"] as const;
    const savedIdentity: Partial<Record<(typeof preservedIdentityKeys)[number], string>> = {};
    if (options.preserveLocalDeviceIdentity !== false) {
      for (const k of preservedIdentityKeys) {
        if (this.state.kv[k]) savedIdentity[k] = this.state.kv[k];
      }
    }
    this.state = this.loadStateFile();
    for (const k of preservedIdentityKeys) {
      if (savedIdentity[k]) this.state.kv[k] = savedIdentity[k];
    }
    const savedHlc = parseHlc(this.state.kv.sync_hlc_last);
    if (savedHlc) {
      this.hlcMs = savedHlc.ms;
      this.hlcCounter = savedHlc.counter;
    }
    this.hlcDirty = false;
    this.auditSeq = this.readLastAuditSeq();
    this.saveStateFile();
  }

  // --- Multi-Device Local Replica Identity, Hybrid Logical Clock (HLC) & Peer Cursors (state.json; zero extra tables) ---

  public ensureLocalDeviceIdentity(overrides?: Partial<Pick<LocalDeviceIdentity, "deviceId" | "label" | "platform">>): LocalDeviceIdentity {
    let changed = false;
    let deviceId = this.state.kv.local_device_id?.trim() || "";
    if (overrides?.deviceId?.trim() && overrides.deviceId.trim() !== deviceId) {
      deviceId = overrides.deviceId.trim();
      this.state.kv.local_device_id = deviceId;
      changed = true;
    } else if (!deviceId) {
      deviceId = newId("dev");
      this.state.kv.local_device_id = deviceId;
      changed = true;
    }

    let label = this.state.kv.local_device_label?.trim() || "";
    if (overrides?.label?.trim() && overrides.label.trim() !== label) {
      label = overrides.label.trim();
      this.state.kv.local_device_label = label;
      changed = true;
    } else if (!label) {
      label = os.hostname() || "Alcor Local Node";
      this.state.kv.local_device_label = label;
      changed = true;
    }

    let platform = (this.state.kv.local_device_platform?.trim() as DevicePlatform | undefined) || "";
    if (overrides?.platform && overrides.platform !== platform) {
      platform = overrides.platform;
      this.state.kv.local_device_platform = platform;
      changed = true;
    } else if (!platform) {
      platform = defaultLocalPlatform();
      this.state.kv.local_device_platform = platform;
      changed = true;
    }

    let createdAt = this.state.kv.local_device_created_at?.trim() || "";
    if (!createdAt) {
      createdAt = nowIso();
      this.state.kv.local_device_created_at = createdAt;
      changed = true;
    }

    if (changed) this.saveStateFile();
    return { deviceId, label, platform: platform as DevicePlatform, createdAt };
  }

  public getLocalDeviceIdentity(): LocalDeviceIdentity {
    return this.ensureLocalDeviceIdentity();
  }

  public getLatestSyncClock(): string | null {
    return this.state.kv.sync_hlc_last ?? null;
  }

  /** Generates a strictly monotonic Hybrid Logical Clock stamp for this local device. */
  public tickSyncClock(nowMs = Date.now(), persist = false): string {
    const id = this.getLocalDeviceIdentity().deviceId;
    if (nowMs > this.hlcMs) {
      this.hlcMs = nowMs;
      this.hlcCounter = 0;
    } else {
      this.hlcCounter = Math.min(0xffff, this.hlcCounter + 1);
    }
    const hlc = formatHlc(this.hlcMs, this.hlcCounter, id);
    this.state.kv.sync_hlc_last = hlc;
    if (persist) {
      this.hlcDirty = false;
      this.saveStateFile();
    } else {
      this.hlcDirty = true;
    }
    return hlc;
  }

  /** Advances local HLC past a remote peer's HLC stamp during offline bidirectional sync merge. */
  public observeRemoteSyncClock(remoteHlc: string | null | undefined, nowMs = Date.now()): string {
    const id = this.getLocalDeviceIdentity().deviceId;
    const remote = parseHlc(remoteHlc);
    if (!remote) return this.tickSyncClock(nowMs, true);
    const maxMs = Math.max(nowMs, this.hlcMs, remote.ms);
    if (maxMs === this.hlcMs && maxMs === remote.ms) {
      this.hlcCounter = Math.min(0xffff, Math.max(this.hlcCounter, remote.counter) + 1);
    } else if (maxMs === this.hlcMs) {
      this.hlcCounter = Math.min(0xffff, this.hlcCounter + 1);
    } else if (maxMs === remote.ms) {
      this.hlcCounter = Math.min(0xffff, remote.counter + 1);
    } else {
      this.hlcCounter = 0;
    }
    this.hlcMs = maxMs;
    const hlc = formatHlc(this.hlcMs, this.hlcCounter, id);
    this.state.kv.sync_hlc_last = hlc;
    this.hlcDirty = false;
    this.saveStateFile();
    return hlc;
  }

  public flushSyncClock(): void {
    if (!this.hlcDirty) return;
    this.hlcDirty = false;
    this.saveStateFile();
  }

  public getSyncCursor(peerDeviceId: string): SyncCursor | null {
    const raw = this.getState(`sync_cursor:${peerDeviceId}`);
    if (!raw) return null;
    try { return JSON.parse(raw) as SyncCursor; } catch { return null; }
  }

  public setSyncCursor(cursor: SyncCursor): void {
    this.setState(`sync_cursor:${cursor.peerDeviceId}`, JSON.stringify(cursor));
  }

  public listSyncCursors(): SyncCursor[] {
    const out: SyncCursor[] = [];
    for (const [k, v] of Object.entries(this.state.kv)) {
      if (!k.startsWith("sync_cursor:")) continue;
      try { out.push(JSON.parse(v) as SyncCursor); } catch { /* ignore malformed cursor */ }
    }
    return out.sort((a, b) => a.peerDeviceId.localeCompare(b.peerDeviceId));
  }
  public clearRestorePause(): void {
    this.setState("restore_paused", "false"); this.deleteState("restore_paused_reason");
    this.appendAuditEvent({ eventType: "db.restore_pause_cleared", actor: "user", dataClass: "public", payload: {} });
  }
  public getPermissionRule(toolName: string): StoredPermissionRule | null { return this.state.permissionRules[toolName] ?? null; }
  public listPermissionRules(): StoredPermissionRule[] { return Object.values(this.state.permissionRules).sort((a, b) => a.toolName.localeCompare(b.toolName)); }
  public upsertPermissionRule(rule: StoredPermissionRule): void { this.state.permissionRules[rule.toolName] = rule; this.saveStateFile(); }

  public appendAuditEvent(params: {
    eventType: string; sessionId?: string | null; actor: AuditActor; dataClass?: StoredDataClass;
    payload?: Record<string, unknown>; traceId?: string | null; spanId?: string | null;
  }): AuditEventRecord {
    const active = this.getTraceContext?.();
    const traceId = params.traceId !== undefined ? params.traceId : (active?.traceId ?? null);
    const spanId = params.spanId !== undefined ? params.spanId : (active?.spanId ?? null);
    const rec: AuditEventRecord = {
      id: ++this.auditSeq,
      eventType: params.eventType,
      sessionId: params.sessionId ?? null,
      actor: params.actor,
      dataClass: params.dataClass ?? "public",
      payload: params.payload ?? {},
      createdAt: nowIso(),
      ...(traceId ? { traceId } : {}),
      ...(spanId ? { spanId } : {}),
    };
    try { fs.appendFileSync(this.auditPath, `${JSON.stringify(rec)}\n`, { encoding: "utf8", mode: 0o600 }); } catch { /* Audit never crashes execution */ }
    return rec;
  }
  public listAuditEvents(limit = 50): AuditEventRecord[] {
    const bounded = Math.min(Math.max(1, Math.trunc(limit)), 500);
    const out: AuditEventRecord[] = [];
    for (const line of this.readTailLines(this.auditPath, bounded).reverse()) {
      try { out.push(JSON.parse(line) as AuditEventRecord); } catch { /* skip partial line */ }
    }
    return out;
  }

  /**
   * T5 / T6 controlled compaction rewrite for `audit.jsonl` (Spec V1.1 §4.2):
   * removes events matching `shouldRemove` atomically via temp+fsync+rename while keeping `auditSeq` monotonic.
   */
  public compactAuditLogForForget(shouldRemove: (record: AuditEventRecord, rawLine: string) => boolean): { removedCount: number; keptCount: number } {
    if (!fs.existsSync(this.auditPath)) return { removedCount: 0, keptCount: 0 };
    const raw = fs.readFileSync(this.auditPath, "utf8");
    const keptLines: string[] = [];
    let removedCount = 0;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: AuditEventRecord | null = null;
      try { parsed = JSON.parse(trimmed) as AuditEventRecord; } catch { /* treat unparseable line as raw check */ }
      const remove = parsed
        ? shouldRemove(parsed, trimmed)
        : shouldRemove({ id: 0, eventType: "corrupt", sessionId: null, actor: "system", dataClass: "public", payload: {}, createdAt: "" }, trimmed);
      if (remove) {
        removedCount += 1;
      } else {
        keptLines.push(trimmed);
      }
    }
    if (removedCount === 0) return { removedCount: 0, keptCount: keptLines.length };
    const tmp = `${this.auditPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      const content = keptLines.length ? `${keptLines.join("\n")}\n` : "";
      if (content) fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.auditPath);
    return { removedCount, keptCount: keptLines.length };
  }

  // --- Sessions, Messages & Turn Traces ---

  public createSession(params: {
    kind?: SessionKind; title?: string; channel?: string; dataClass?: StoredDataClass; taskSpecJson?: string | null;
    isPrimary?: boolean; parentSessionId?: string | null; projectId?: string | null; taskKind?: string | null;
  } = {}): SessionRecord {
    const id = newId("sess"), now = nowIso(), kind = params.kind ?? "bot";
    this.db.query("INSERT INTO sessions (id, kind, title, status, channel, data_class, revision, task_spec_json, is_primary, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, 1, ?, ?, ?, ?)")
      .run(id, kind, params.title?.trim() || (kind === "work" ? "后台工作事务" : "日常对话"), params.channel ?? "native", params.dataClass ?? "personal", params.taskSpecJson ?? null, params.isPrimary ? 1 : 0, now, now);
    if ((params.parentSessionId !== undefined || params.projectId !== undefined || params.taskKind !== undefined) && hasColumn(this.db, "sessions", "parent_session_id")) {
      this.db.query("UPDATE sessions SET parent_session_id = ?, project_id = ?, task_kind = ? WHERE id = ?")
        .run(params.parentSessionId ?? null, params.projectId ?? null, params.taskKind ?? null, id);
    }
    return this.getSession(id)!;
  }
  public getSession(id: string): SessionRecord | null {
    const r = this.db.query<RowObj, [string]>("SELECT * FROM sessions WHERE id = ?").get(id);
    return r ? this.mapSession(r) : null;
  }
  public getOrCreatePrimaryBotSession(): SessionRecord {
    const p = this.db.query<RowObj, []>("SELECT * FROM sessions WHERE kind = 'bot' AND is_primary = 1 ORDER BY created_at ASC LIMIT 1").get();
    if (p) return this.mapSession(p);
    const fb = this.db.query<RowObj, []>("SELECT * FROM sessions WHERE kind = 'bot' AND channel != 'web_sidechat' ORDER BY created_at ASC LIMIT 1").get();
    if (fb) { this.db.query("UPDATE sessions SET is_primary = 1 WHERE id = ?").run(str(fb.id)); return this.getSession(str(fb.id))!; }
    return this.createSession({ kind: "bot", title: "日常对话", channel: "native", isPrimary: true });
  }
  public listSessions(kind?: SessionKind, options: { includeSideChats?: boolean } = {}): SessionRecord[] {
    const clauses: string[] = [], args: string[] = [];
    if (kind) { clauses.push("kind = ?"); args.push(kind); }
    if (!options.includeSideChats) clauses.push("channel != 'web_sidechat'");
    return this.db.query<RowObj, string[]>(`SELECT * FROM sessions ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY updated_at DESC`).all(...args).map((r) => this.mapSession(r));
  }
  public updateSessionTitle(id: string, title: string): SessionRecord { this.db.query("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?").run(title.slice(0, 80), nowIso(), id); return this.getSession(id)!; }
  public updateSessionStatus(id: string, status: SessionStatus): SessionRecord { this.db.query("UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?").run(status, nowIso(), id); return this.getSession(id)!; }
  public updateSessionDataClass(id: string, dataClass: StoredDataClass): SessionRecord { this.db.query("UPDATE sessions SET data_class = ?, updated_at = ? WHERE id = ?").run(dataClass, nowIso(), id); return this.getSession(id)!; }
  public updateSessionTaskSpec(id: string, taskSpecJson: string): SessionRecord { this.db.query("UPDATE sessions SET task_spec_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?").run(taskSpecJson, nowIso(), id); return this.getSession(id)!; }
  /** V1.3 §04 / Red-Team P0-7: independent semantic revision fence; ONLY bump on user goal/constraint/override/cancel changes. */
  public bumpSessionTaskRevision(id: string): number {
    this.db.query("UPDATE sessions SET task_revision = task_revision + 1, updated_at = ? WHERE id = ?").run(nowIso(), id);
    const row = this.db.query<{ task_revision: number }, [string]>("SELECT task_revision FROM sessions WHERE id = ?").get(id);
    if (!row) throw new Error(`Session not found: ${id}`);
    return Number(row.task_revision);
  }
  public updateSessionScope(id: string, patch: { parentSessionId?: string | null; projectId?: string | null; taskKind?: string | null }): SessionRecord {
    const cur = this.getSession(id);
    if (!cur) throw new Error(`Session not found: ${id}`);
    this.db.query("UPDATE sessions SET parent_session_id = ?, project_id = ?, task_kind = ?, updated_at = ? WHERE id = ?").run(
      patch.parentSessionId !== undefined ? patch.parentSessionId : (cur.parentSessionId ?? null),
      patch.projectId !== undefined ? patch.projectId : (cur.projectId ?? null),
      patch.taskKind !== undefined ? patch.taskKind : (cur.taskKind ?? null),
      nowIso(), id,
    );
    return this.getSession(id)!;
  }
  public setLastPresentedTaskList(id: string, entries: PresentedTaskEntry[]): void {
    this.db.query("UPDATE sessions SET last_presented_task_list_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(entries), nowIso(), id);
  }
  public updateSessionWindowAnchor(id: string, anchorMessageId: string | null): void {
    this.db.query("UPDATE sessions SET window_anchor_message_id = ?, updated_at = ? WHERE id = ?").run(anchorMessageId, nowIso(), id);
  }
  public updateSessionLockMetadata(id: string, patch: { lockedSlot?: ModelRoleSlot | null; lockedProvider?: string | null; lockedModel?: string | null }): SessionRecord {
    const cur = this.getSession(id);
    if (!cur) throw new Error(`Session not found: ${id}`);
    this.db.query("UPDATE sessions SET locked_slot = ?, locked_provider = ?, locked_model = ?, updated_at = ? WHERE id = ?").run(
      patch.lockedSlot !== undefined ? patch.lockedSlot : cur.lockedSlot, patch.lockedProvider !== undefined ? patch.lockedProvider : cur.lockedProvider,
      patch.lockedModel !== undefined ? patch.lockedModel : cur.lockedModel, nowIso(), id);
    return this.getSession(id)!;
  }
  public lockSessionModel(sessionId: string, slot: ModelRoleSlot, provider: string, model: string, options: { forceRebind?: boolean } = {}): SessionRecord {
    return this.db.transaction(() => {
      const cur = this.getSession(sessionId);
      if (!cur) throw new Error(`Session not found: ${sessionId}`);
      if (!options.forceRebind && cur.lockedProvider && (cur.lockedSlot !== slot || cur.lockedProvider !== provider || cur.lockedModel !== model)) {
        throw new Error(`Session ${sessionId} is locked to ${cur.lockedSlot}/${cur.lockedProvider}/${cur.lockedModel}.`);
      }
      if (cur.lockedProvider && cur.lockedSlot === slot && cur.lockedProvider === provider && cur.lockedModel === model) return cur;
      return this.updateSessionLockMetadata(sessionId, { lockedSlot: slot, lockedProvider: provider, lockedModel: model });
    }).immediate();
  }
  public updateSessionToolClearState(id: string, patch: { cutoffMessageId?: string | null; lastModelCallAt?: string | null }): void {
    const cur = this.getSession(id);
    if (!cur) return;
    this.db.query("UPDATE sessions SET tool_clear_cutoff_message_id = ?, last_model_call_at = ? WHERE id = ?").run(
      patch.cutoffMessageId !== undefined ? patch.cutoffMessageId : (cur.toolClearCutoffMessageId ?? null),
      patch.lastModelCallAt !== undefined ? patch.lastModelCallAt : (cur.lastModelCallAt ?? null), id);
  }
  public getSessionCompaction(sessionId: string): SessionCompaction | null {
    const row = this.db.query<{ compaction_json: string | null }, [string]>("SELECT compaction_json FROM sessions WHERE id = ?").get(sessionId);
    if (!row?.compaction_json) return null;
    try { return JSON.parse(row.compaction_json) as SessionCompaction; } catch { return null; }
  }
  public upsertSessionCompaction(input: Omit<SessionCompaction, "updatedAt"> & { updatedAt?: string }): SessionCompaction {
    const value: SessionCompaction = {
      ...input,
      securityVersion: input.securityVersion ?? SESSION_COMPACTION_SECURITY_VERSION,
      updatedAt: input.updatedAt ?? nowIso(),
    };
    this.db.query("UPDATE sessions SET compaction_json = ? WHERE id = ?").run(JSON.stringify(value), input.sessionId);
    return value;
  }

  public insertMessage(params: { sessionId: string; role: MessageRole; content: string; status?: MessageStatus; dataClass?: StoredDataClass; metadata?: Record<string, unknown> }): MessageRecord {
    const id = newId("msg"), now = nowIso();
    this.db.query("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, params.sessionId, params.role, params.content, params.status ?? "committed", params.dataClass ?? "personal", JSON.stringify(params.metadata ?? {}), now, now);
    this.db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, params.sessionId);
    return this.getMessage(id)!;
  }
  public getMessage(id: string): MessageRecord | null {
    const r = this.db.query<RowObj, [string]>("SELECT * FROM messages WHERE id = ?").get(id);
    return r ? this.mapMessage(r) : null;
  }
  public findMessageByClientMutationId(sessionId: string, clientMutationId: string): MessageRecord | null {
    const trimmed = clientMutationId.trim();
    if (!trimmed) return null;
    const r = this.db.query<RowObj, [string, string]>(
      "SELECT * FROM messages WHERE session_id = ? AND json_valid(metadata_json) AND json_extract(metadata_json, '$.clientMutationId') = ? ORDER BY created_at DESC, rowid DESC LIMIT 1"
    ).get(sessionId, trimmed);
    return r ? this.mapMessage(r) : null;
  }
  public listSessionsForSync(): SyncSessionPayload[] {
    // R09: Enforce V05 local isolation (never export restricted sessions) AND carry side_chats metadata so side chats remain visible on peers!
    return this.db.query<RowObj, []>(
      `SELECT s.*, sc.parent_session_id AS sc_parent_id, sc.anchor_message_id AS sc_anchor_id,
              sc.topic AS sc_topic, sc.status AS sc_status, sc.distilled_summary AS sc_summary, sc.distilled_refs_json AS sc_refs
       FROM sessions s
       LEFT JOIN side_chats sc ON sc.session_id = s.id
       WHERE s.data_class != 'restricted'
       ORDER BY s.created_at ASC`,
    ).all().map((r) => {
      const s = this.mapSession(r);
      const sideChat = r.sc_parent_id != null
        ? {
            parentSessionId: str(r.sc_parent_id),
            anchorMessageId: opt(r.sc_anchor_id),
            topic: str(r.sc_topic, s.title),
            status: (str(r.sc_status, "active") as "active" | "distilled" | "archived"),
            distilledSummary: opt(r.sc_summary),
            distilledRefs: parseJsonArray(opt(r.sc_refs)),
          }
        : null;
      return {
        id: s.id, kind: s.kind, title: s.title, status: s.status, channel: s.channel, dataClass: s.dataClass,
        projectId: s.projectId ?? null, taskKind: s.taskKind ?? null, parentSessionId: s.parentSessionId ?? null,
        ...(sideChat ? { sideChat } : {}),
        isPrimary: s.isPrimary, createdAt: s.createdAt, updatedAt: s.updatedAt,
      };
    });
  }
  public listMessagesForSync(sinceClock?: string | null): SyncMessagePayload[] {
    // R09 / V05: Never export restricted messages into cross-device sync delta bundles!
    const rows = this.db.query<RowObj, []>(
      "SELECT * FROM messages WHERE data_class != 'restricted' ORDER BY created_at ASC, rowid ASC",
    ).all().map((r) => this.mapMessage(r));
    const filtered = sinceClock
      ? rows.filter((m) => {
          const clock = typeof m.metadata.syncClock === "string" ? m.metadata.syncClock : "";
          return clock ? compareHlc(clock, sinceClock) > 0 : m.updatedAt > sinceClock;
        })
      : rows;
    return filtered.map((m) => ({
      id: m.id, sessionId: m.sessionId, role: m.role, content: m.content, status: m.status,
      dataClass: m.dataClass, metadata: m.metadata, createdAt: m.createdAt, updatedAt: m.updatedAt,
    }));
  }
  public importRemoteSessionIfMissing(
    remote: SyncSessionPayload,
    mappedSideChatParentId?: string | null,
  ): { imported: boolean; session: SessionRecord } {
    const existing = this.getSession(remote.id);
    const ensureSideChatRow = () => {
      if (remote.channel !== "web_sidechat") return;
      const scExists = this.db.query<{ session_id: string }, [string]>("SELECT session_id FROM side_chats WHERE session_id = ?").get(remote.id);
      if (scExists) return;
      const parentId = mappedSideChatParentId
        ?? remote.sideChat?.parentSessionId
        ?? remote.parentSessionId
        ?? this.getOrCreatePrimaryBotSession().id;
      this.db.query(
        `INSERT OR IGNORE INTO side_chats (session_id, parent_session_id, anchor_message_id, topic, status, distilled_summary, distilled_refs_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        remote.id,
        parentId,
        remote.sideChat?.anchorMessageId ?? null,
        remote.sideChat?.topic ?? remote.title,
        remote.sideChat?.status ?? "active",
        remote.sideChat?.distilledSummary ?? null,
        JSON.stringify(remote.sideChat?.distilledRefs ?? []),
        remote.createdAt,
        remote.updatedAt,
      );
    };
    if (existing) {
      ensureSideChatRow();
      return { imported: false, session: existing };
    }
    this.db.query(
      "INSERT INTO sessions (id, kind, title, status, channel, data_class, is_primary, parent_session_id, project_id, task_kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)"
    ).run(
      remote.id, remote.kind, remote.title, remote.status, remote.channel, remote.dataClass,
      mappedSideChatParentId ?? remote.parentSessionId ?? null, remote.projectId ?? null, remote.taskKind ?? null,
      remote.createdAt, remote.updatedAt,
    );
    ensureSideChatRow();
    return { imported: true, session: this.getSession(remote.id)! };
  }
  public importRemoteMessageIdempotent(
    remote: SyncMessagePayload,
    targetSessionId = remote.sessionId,
  ): { imported: boolean; duplicateReason?: "id" | "clientMutationId"; message: MessageRecord } {
    const byId = this.getMessage(remote.id);
    if (byId) return { imported: false, duplicateReason: "id", message: byId };
    const mutationId = typeof remote.metadata.clientMutationId === "string" ? remote.metadata.clientMutationId.trim() : "";
    if (mutationId) {
      const byMut = this.findMessageByClientMutationId(targetSessionId, mutationId);
      if (byMut) return { imported: false, duplicateReason: "clientMutationId", message: byMut };
    }
    const meta = targetSessionId !== remote.sessionId
      ? { ...remote.metadata, remoteSessionId: remote.sessionId }
      : remote.metadata;
    this.db.query("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(remote.id, targetSessionId, remote.role, remote.content, remote.status, remote.dataClass, JSON.stringify(meta), remote.createdAt, remote.updatedAt);
    this.db.query("UPDATE sessions SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END WHERE id = ?")
      .run(remote.updatedAt, remote.updatedAt, targetSessionId);
    return { imported: true, message: this.getMessage(remote.id)! };
  }
  public updateMessage(id: string, patch: { content?: string; status?: MessageStatus; dataClass?: StoredDataClass; metadata?: Record<string, unknown> }): MessageRecord {
    const cur = this.getMessage(id);
    if (!cur) throw new Error(`Message not found: ${id}`);
    const now = nowIso();
    this.db.query("UPDATE messages SET content = ?, status = ?, data_class = ?, metadata_json = ?, updated_at = ? WHERE id = ?").run(
      patch.content ?? cur.content, patch.status ?? cur.status, patch.dataClass ?? cur.dataClass,
      JSON.stringify(patch.metadata ? { ...cur.metadata, ...patch.metadata } : cur.metadata), now, id);
    this.db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, cur.sessionId);
    return this.getMessage(id)!;
  }
  public listMessages(sessionId: string, options?: { includeSuperseded?: boolean }): MessageRecord[] {
    const messages = this.db.query<RowObj, [string]>("SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC").all(sessionId).map((r) => this.mapMessage(r));
    return options?.includeSuperseded ? messages : messages.filter((m) => m.metadata.superseded !== true);
  }

  /**
   * 3A Anchored Hysteresis Window O(window) query: reads strictly AFTER `(created_at, rowid)` of `anchorMessageId`
   * without scanning the full 100k-row session table into memory.
   */
  public listMessagesFromAnchor(sessionId: string, anchorMessageId: string | null, limit = 200): {
    messages: MessageRecord[]; anchorFound: boolean;
  } {
    const lim = boundedInt(limit, 200, 1, 500);
    if (anchorMessageId) {
      const anchor = this.db.query<{ created_at: string; rowid: number }, [string, string]>(
        "SELECT created_at, rowid FROM messages WHERE session_id = ? AND id = ?"
      ).get(sessionId, anchorMessageId);
      if (anchor) {
        const rows = this.db.query<RowObj, [string, string, number, number]>(
          `SELECT * FROM messages
           WHERE session_id = ? AND ${visibleMessage} AND (created_at, rowid) > (?, ?)
           ORDER BY created_at ASC, rowid ASC LIMIT ?`
        ).all(sessionId, anchor.created_at, anchor.rowid, lim);
        return { messages: rows.map((r) => this.mapMessage(r)), anchorFound: true };
      }
    }
    const rows = this.db.query<RowObj, [string, number]>(
      `SELECT * FROM messages WHERE session_id = ? AND ${visibleMessage} ORDER BY created_at DESC, rowid DESC LIMIT ?`
    ).all(sessionId, lim);
    return { messages: rows.reverse().map((r) => this.mapMessage(r)), anchorFound: false };
  }

  /**
   * Bounded O(window) neighborhood query around target message IDs using `(session_id, created_at, rowid)` ordering.
   * Avoids full-table scans on 100k-message sessions when building asynchronous learning context packets.
   */
  public listMessagesAround(
    sessionId: string,
    targetMessageIds: readonly string[],
    options: { before?: number; after?: number; maxBetween?: number } = {},
  ): MessageRecord[] {
    const beforeLimit = boundedInt(options.before, 12, 0, 100);
    const afterLimit = boundedInt(options.after, 4, 0, 100);
    const maxBetween = boundedInt(options.maxBetween, 128, 1, 500);
    const ids = Array.from(new Set(targetMessageIds.filter(Boolean)));
    if (ids.length === 0) {
      const recent = this.db.query<RowObj, [string, number]>(
        `SELECT * FROM messages WHERE session_id = ? AND ${visibleMessage} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ).all(sessionId, Math.max(1, beforeLimit + afterLimit));
      return recent.reverse().map((r) => this.mapMessage(r));
    }

    const placeholders = ids.map(() => "?").join(", ");
    const anchors = this.db.query<{ id: string; created_at: string; rowid: number }, string[]>(
      `SELECT id, created_at, rowid FROM messages WHERE session_id = ? AND id IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`,
    ).all(sessionId, ...ids);
    if (anchors.length === 0) {
      const recent = this.db.query<RowObj, [string, number]>(
        `SELECT * FROM messages WHERE session_id = ? AND ${visibleMessage} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ).all(sessionId, Math.max(1, beforeLimit + afterLimit));
      return recent.reverse().map((r) => this.mapMessage(r));
    }

    const first = anchors[0]!;
    const last = anchors.at(-1)!;

    const beforeRows = beforeLimit > 0
      ? this.db.query<RowObj, [string, string, number, number]>(
          `SELECT rowid AS _rowid, * FROM messages
           WHERE session_id = ? AND ${visibleMessage} AND (created_at, rowid) < (?, ?)
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        ).all(sessionId, first.created_at, first.rowid, beforeLimit).reverse()
      : [];

    const betweenRows = this.db.query<RowObj, [string, string, number, string, number, number]>(
      `SELECT rowid AS _rowid, * FROM messages
       WHERE session_id = ? AND ${visibleMessage}
         AND (created_at, rowid) >= (?, ?)
         AND (created_at, rowid) <= (?, ?)
       ORDER BY created_at ASC, rowid ASC LIMIT ?`,
    ).all(sessionId, first.created_at, first.rowid, last.created_at, last.rowid, maxBetween);

    const afterRows = afterLimit > 0
      ? this.db.query<RowObj, [string, string, number, number]>(
          `SELECT rowid AS _rowid, * FROM messages
           WHERE session_id = ? AND ${visibleMessage} AND (created_at, rowid) > (?, ?)
           ORDER BY created_at ASC, rowid ASC LIMIT ?`,
        ).all(sessionId, last.created_at, last.rowid, afterLimit)
      : [];

    // R03: Explicitly fetch EVERY requested targetMessageId so `maxBetween` truncation can NEVER drop a target message!
    const explicitTargetRows = this.db.query<RowObj, string[]>(
      `SELECT rowid AS _rowid, * FROM messages WHERE session_id = ? AND id IN (${placeholders}) AND ${visibleMessage} ORDER BY created_at ASC, rowid ASC`,
    ).all(sessionId, ...ids);

    const byId = new Map<string, { createdAt: string; rowid: number; msg: MessageRecord }>();
    const addRows = (rows: RowObj[]) => {
      for (const row of rows) {
        const mapped = this.mapMessage(row);
        if (byId.has(mapped.id)) continue;
        byId.set(mapped.id, { createdAt: mapped.createdAt, rowid: Number(row._rowid ?? row.rowid ?? 0), msg: mapped });
      }
    };
    addRows(beforeRows);
    addRows(betweenRows);
    addRows(explicitTargetRows);
    addRows(afterRows);

    return Array.from(byId.values())
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.rowid - b.rowid || a.msg.id.localeCompare(b.msg.id))
      .map((e) => e.msg);
  }

  /** S03: O(1) indexed rowid lookup used to split wide learning batches without full-table scans. */
  public getMessageRowId(sessionId: string, messageId: string): number | null {
    const row = this.db.query<{ _rowid: number }, [string, string]>(
      "SELECT rowid AS _rowid FROM messages WHERE session_id = ? AND id = ?",
    ).get(sessionId, messageId);
    return row ? Number(row._rowid) : null;
  }

  /** S03: Bounded indexed count of chronological visible messages strictly between two `(created_at, rowid)` anchors (immune to backdated historical imports). */
  public countMessagesBetween(
    sessionId: string,
    first: { createdAt: string; rowid: number },
    second: { createdAt: string; rowid: number },
    limit = 64,
  ): number {
    const cap = boundedInt(limit, 64, 1, 500);
    const row = this.db.query<{ cnt: number }, [string, string, number, string, number, number]>(
      `SELECT COUNT(*) AS cnt FROM (
         SELECT 1 FROM messages
         WHERE session_id = ?
           AND ${visibleMessage}
           AND (created_at, rowid) > (?, ?)
           AND (created_at, rowid) < (?, ?)
         LIMIT ?
       )`,
    ).get(sessionId, first.createdAt, first.rowid, second.createdAt, second.rowid, cap);
    return Number(row?.cnt ?? 0);
  }

  /** R13: O(1) indexed freshness probe for control fast-path without scanning 100k messages. */
  public hasNewerUserMessageAfter(sessionId: string, isoTimestamp: string): boolean {
    const row = this.db.query<{ ok: number }, [string, string]>(
      `SELECT 1 AS ok FROM messages
       WHERE session_id = ?
         AND role = 'user'
         AND status = 'committed'
         AND ${visibleMessage}
         AND created_at > ?
         AND (metadata_json IS NULL OR metadata_json NOT LIKE '%"controlFastPath":true%')
       LIMIT 1`,
    ).get(sessionId, isoTimestamp);
    return Boolean(row);
  }

  /** R13: O(1) indexed lookup for the latest committed user message in a session (avoids full-table scan). */
  public getLatestCommittedUserMessage(sessionId: string): MessageRecord | null {
    const row = this.db.query<RowObj, [string]>(
      `SELECT * FROM messages
       WHERE session_id = ? AND role = 'user' AND status = 'committed' AND ${visibleMessage}
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(sessionId);
    return row ? this.mapMessage(row) : null;
  }

  /** R13: Bounded O(limit) recent committed user/assistant messages for handoff digests (avoids full-table scan). */
  public listRecentCommittedMessages(sessionId: string, limit = 12): MessageRecord[] {
    const lim = boundedInt(limit, 12, 1, 200);
    const rows = this.db.query<RowObj, [string, number]>(
      `SELECT * FROM messages
       WHERE session_id = ? AND role IN ('user', 'assistant') AND status = 'committed' AND ${visibleMessage}
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(sessionId, lim);
    return rows.reverse().map((r) => this.mapMessage(r));
  }

  public listMessagesPage(sessionId: string, options: {
    limit?: number; beforeId?: string; fromId?: string; contextBefore?: number; includeSuperseded?: boolean;
  } = {}) {
    const where = `session_id = ?${options.includeSuperseded ? "" : ` AND ${visibleMessage}`}`;
    const totalCount = this.db.query<{ n: number }, [string]>(`SELECT count(*) AS n FROM messages WHERE ${where}`).get(sessionId)!.n;
    const cursorId = options.beforeId ?? options.fromId;
    const cursor = cursorId === undefined ? null : this.db.query<{ created_at: string; rowid: number }, [string, string]>(
      `SELECT created_at, rowid FROM messages WHERE ${options.beforeId !== undefined ? "session_id = ?" : where} AND id = ?`,
    ).get(sessionId, cursorId);
    if (options.beforeId !== undefined && !cursor) return { messages: [], hasMore: false, oldestMessageId: null, totalCount };

    const jump = cursor && options.beforeId === undefined;
    const count = jump ? boundedInt(options.contextBefore, 10, 0, 50) : boundedInt(options.limit, 50, 1, 200);
    const position = cursor ? [cursor.created_at, cursor.rowid] : [];
    const older = this.db.query<RowObj, (string | number)[]>(`SELECT * FROM messages WHERE ${where}
      ${cursor ? "AND (created_at, rowid) < (?, ?)" : ""} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(sessionId, ...position, count + 1);
    const hasMore = older.length > count;
    if (hasMore) older.pop();
    const messages = older.reverse().map((row) => this.mapMessage(row));
    if (jump) {
      const tail = this.db.query<RowObj, (string | number)[]>(`SELECT * FROM messages WHERE ${where}
        AND (created_at, rowid) >= (?, ?) ORDER BY created_at, rowid`);
      for (const row of tail.iterate(sessionId, ...position)) messages.push(this.mapMessage(row));
    }
    return { messages, hasMore, oldestMessageId: messages[0]?.id ?? null, totalCount };
  }

  public searchMessages(sessionId: string, query: string, options: { limit?: number; includeSideChats?: boolean } = {}) {
    const results: Array<{ message: MessageRecord; sessionId: string; sessionTitle: string; isSideChat: boolean; snippet: string }> = [];
    const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    if (!terms.length) return results;
    const limit = boundedInt(options.limit, 30, 1, 50);
    const rows = this.db.query<RowObj, [string, number, string]>(`SELECT m.*, s.title, sc.session_id AS side_id
      FROM messages m JOIN sessions s ON s.id = m.session_id LEFT JOIN side_chats sc ON sc.session_id = m.session_id
      WHERE m.session_id IN (SELECT ? UNION ALL SELECT session_id FROM side_chats WHERE ? AND parent_session_id = ?)
        AND ${visibleMessage}
      ORDER BY m.created_at DESC, m.rowid DESC`);
    for (const row of rows.iterate(sessionId, Number(options.includeSideChats !== false), sessionId)) {
      const lower = str(row.content).toLowerCase();
      if (!terms.every((term) => lower.includes(term))) continue;
      const message = this.mapMessage(row);
      results.push({ message, sessionId: message.sessionId, sessionTitle: str(row.title), isSideChat: row.side_id != null, snippet: searchSnippet(message.content, terms) });
      if (results.length === limit) break;
    }
    return results;
  }

  public supersedeMessagesFrom(sessionId: string, startMessageId: string, reason: string): string[] {
    return this.db.transaction(() => {
      const messages = this.listMessages(sessionId);
      const start = messages.findIndex((m) => m.id === startMessageId);
      if (start < 0) return [];
      const supersededAt = nowIso(), messageIds: string[] = [];
      const update = this.db.query("UPDATE messages SET metadata_json = ?, updated_at = ? WHERE id = ?");
      for (const { id, metadata } of messages.slice(start)) {
        update.run(JSON.stringify({ ...metadata, superseded: true, supersededAt, supersededReason: reason }), supersededAt, id);
        messageIds.push(id);
      }
      const checkpoint = this.getSessionCompaction(sessionId);
      if (checkpoint && messageIds.includes(checkpoint.cutoffMessageId)) {
        this.db.query("UPDATE sessions SET compaction_json = NULL WHERE id = ?").run(sessionId);
      }
      this.db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(supersededAt, sessionId);
      this.appendAuditEvent({ eventType: "message.superseded", sessionId, actor: "user", dataClass: this.getSession(sessionId)?.dataClass, payload: { startMessageId, messageIds, reason } });
      return messageIds;
    })();
  }

  public insertTurnTrace(params: {
    sessionId: string | null; messageId: string | null; roleSlot: ModelRoleSlot; provider: string; model: string;
    identityHashes: Record<string, string>; recalledMemoryIds: string[]; queryPreview: string | null; dataClass: StoredDataClass;
    inputTokens: number; cachedTokens: number; outputTokens: number; costUsd: number; latencyMs: number;
    outcomeSignal: TurnOutcomeSignal; metadata?: Record<string, unknown>;
  }): TurnTraceRecord {
    const id = newId("trc");
    this.db.query("INSERT INTO turn_traces VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      id, params.sessionId, params.messageId, params.roleSlot, params.provider, params.model, JSON.stringify(params.identityHashes),
      JSON.stringify(params.recalledMemoryIds), params.queryPreview, params.dataClass, params.inputTokens, params.cachedTokens,
      params.outputTokens, params.costUsd, params.latencyMs, params.outcomeSignal, JSON.stringify(params.metadata ?? {}), nowIso());
    return this.mapTurnTrace(this.db.query<RowObj, [string]>("SELECT * FROM turn_traces WHERE id = ?").get(id)!);
  }
  public listTurnTraces(limit = 50, sessionId?: string): TurnTraceRecord[] {
    const lim = Math.min(Math.max(1, limit), 200);
    const rows = sessionId
      ? this.db.query<RowObj, [string, number]>("SELECT * FROM turn_traces WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(sessionId, lim)
      : this.db.query<RowObj, [number]>("SELECT * FROM turn_traces ORDER BY created_at DESC, rowid DESC LIMIT ?").all(lim);
    return rows.map((r) => this.mapTurnTrace(r));
  }
  public updateTurnTraceSignal(id: string, signal: TurnOutcomeSignal): void { this.db.query("UPDATE turn_traces SET outcome_signal = ? WHERE id = ?").run(signal, id); }
  public mergeTurnTraceStepMetadata(messageId: string, stepIndex: number, patch: Record<string, unknown>): void {
    for (const row of this.db.query<{ id: string; metadata_json: string }, [string]>("SELECT id, metadata_json FROM turn_traces WHERE message_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20").all(messageId)) {
      const meta = parseJsonObject(row.metadata_json);
      if (meta.stepIndex === stepIndex) { this.db.query("UPDATE turn_traces SET metadata_json = ? WHERE id = ?").run(JSON.stringify({ ...meta, ...patch }), row.id); return; }
    }
  }

  // --- Work Attempts, Delivery Feedback & Learning Outbox (V1.3 Runtime SoT) ---

  public createWorkAttempt(params: {
    taskId: string; taskRevision: number; ownerGeneration: number; executorName?: string;
    budgetCapMode?: BudgetCapMode; briefJson?: string;
  }): WorkAttemptRecord {
    const id = newId("att"), now = nowIso();
    this.db.query(
      "INSERT INTO work_attempts (id, task_id, task_revision, owner_generation, executor_name, budget_cap_mode, status, brief_json, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)"
    ).run(id, params.taskId, params.taskRevision, params.ownerGeneration, params.executorName ?? "internal", params.budgetCapMode ?? "hard_cap", params.briefJson ?? "{}", now, now);
    return this.getWorkAttempt(id)!;
  }
  public getWorkAttempt(id: string): WorkAttemptRecord | null {
    const r = this.db.query<RowObj, [string]>("SELECT * FROM work_attempts WHERE id = ?").get(id);
    return r ? this.mapWorkAttempt(r) : null;
  }
  public listWorkAttempts(taskId: string, limit = 50): WorkAttemptRecord[] {
    return this.db.query<RowObj, [string, number]>("SELECT * FROM work_attempts WHERE task_id = ? ORDER BY task_revision DESC, started_at DESC LIMIT ?")
      .all(taskId, boundedInt(limit, 50, 1, 200)).map((r) => this.mapWorkAttempt(r));
  }
  public updateWorkAttempt(id: string, patch: {
    status?: WorkAttemptRecord["status"]; artifactId?: string | null; artifactVersion?: number | null;
    artifactPath?: string | null; archivedArtifactPath?: string | null; errorText?: string | null; finishedAt?: string | null;
  }): WorkAttemptRecord {
    const cur = this.getWorkAttempt(id);
    if (!cur) throw new Error(`Work attempt not found: ${id}`);
    const now = nowIso();
    this.db.query(
      `UPDATE work_attempts SET status = ?, artifact_id = ?, artifact_version = ?, artifact_path = ?, archived_artifact_path = ?, error_text = ?, finished_at = ?, updated_at = ? WHERE id = ?`
    ).run(
      patch.status ?? cur.status,
      patch.artifactId !== undefined ? patch.artifactId : cur.artifactId,
      patch.artifactVersion !== undefined ? patch.artifactVersion : cur.artifactVersion,
      patch.artifactPath !== undefined ? patch.artifactPath : cur.artifactPath,
      patch.archivedArtifactPath !== undefined ? patch.archivedArtifactPath : cur.archivedArtifactPath,
      patch.errorText !== undefined ? patch.errorText : cur.errorText,
      patch.finishedAt !== undefined ? patch.finishedAt : cur.finishedAt,
      now, id,
    );
    return this.getWorkAttempt(id)!;
  }

  public insertDeliveryFeedback(params: {
    taskId: string; taskRevision: number; attemptId?: string | null; ruleId?: string | null; ruleVersion?: number | null;
    audience: CognitiveAudience; decision: DeliveryFeedbackRecord["decision"]; delivered?: boolean;
    artifactId?: string | null; artifactVersion?: number | null; verifiedFollowed?: boolean | null;
    userFeedback?: DeliveryFeedbackRecord["userFeedback"]; feedbackNote?: string | null; feedbackAt?: string | null;
  }): DeliveryFeedbackRecord {
    const id = newId("dfb"), now = nowIso();
    this.db.query(
      `INSERT INTO delivery_feedback (id, task_id, task_revision, attempt_id, rule_id, rule_version, audience, decision, delivered, artifact_id, artifact_version, verified_followed, user_feedback, feedback_note, feedback_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id, params.taskId, params.taskRevision, params.attemptId ?? null, params.ruleId ?? null, params.ruleVersion ?? null,
      params.audience, params.decision, params.delivered === false ? 0 : 1, params.artifactId ?? null, params.artifactVersion ?? null,
      params.verifiedFollowed == null ? null : (params.verifiedFollowed ? 1 : 0), params.userFeedback ?? "unknown",
      params.feedbackNote ?? null, params.feedbackAt ?? null, now, now,
    );
    return this.mapDeliveryFeedback(this.db.query<RowObj, [string]>("SELECT * FROM delivery_feedback WHERE id = ?").get(id)!);
  }
  public listDeliveryFeedback(filter: { taskId?: string; artifactId?: string; artifactVersion?: number; ruleId?: string } = {}, limit = 100): DeliveryFeedbackRecord[] {
    const clauses: string[] = [], args: (string | number)[] = [];
    if (filter.taskId) { clauses.push("task_id = ?"); args.push(filter.taskId); }
    if (filter.artifactId) { clauses.push("artifact_id = ?"); args.push(filter.artifactId); }
    if (filter.artifactVersion !== undefined) { clauses.push("artifact_version = ?"); args.push(filter.artifactVersion); }
    if (filter.ruleId) { clauses.push("rule_id = ?"); args.push(filter.ruleId); }
    args.push(boundedInt(limit, 100, 1, 500));
    return this.db.query<RowObj, (string | number)[]>(
      `SELECT * FROM delivery_feedback ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY created_at ASC, rowid ASC LIMIT ?`
    ).all(...args).map((r) => this.mapDeliveryFeedback(r));
  }
  public updateDeliveryFeedback(id: string, patch: {
    artifactId?: string | null; artifactVersion?: number | null; verifiedFollowed?: boolean | null;
    userFeedback?: DeliveryFeedbackRecord["userFeedback"]; feedbackNote?: string | null; feedbackAt?: string | null;
  }): DeliveryFeedbackRecord {
    const row = this.db.query<RowObj, [string]>("SELECT * FROM delivery_feedback WHERE id = ?").get(id);
    if (!row) throw new Error(`Delivery feedback not found: ${id}`);
    const cur = this.mapDeliveryFeedback(row), now = nowIso();
    this.db.query(
      `UPDATE delivery_feedback SET artifact_id = ?, artifact_version = ?, verified_followed = ?, user_feedback = ?, feedback_note = ?, feedback_at = ?, updated_at = ? WHERE id = ?`
    ).run(
      patch.artifactId !== undefined ? patch.artifactId : cur.artifactId,
      patch.artifactVersion !== undefined ? patch.artifactVersion : cur.artifactVersion,
      patch.verifiedFollowed !== undefined ? (patch.verifiedFollowed == null ? null : (patch.verifiedFollowed ? 1 : 0)) : (cur.verifiedFollowed == null ? null : (cur.verifiedFollowed ? 1 : 0)),
      patch.userFeedback ?? cur.userFeedback,
      patch.feedbackNote !== undefined ? patch.feedbackNote : cur.feedbackNote,
      patch.feedbackAt !== undefined ? patch.feedbackAt : cur.feedbackAt,
      now, id,
    );
    return this.mapDeliveryFeedback(this.db.query<RowObj, [string]>("SELECT * FROM delivery_feedback WHERE id = ?").get(id)!);
  }

  public enqueueLearningEvent(params: {
    eventType: string; idempotencyKey: string; sessionId: string; taskId?: string | null; taskRevision?: number | null;
    visibility?: CognitiveVisibility; sourceRefs?: string[]; payload?: Record<string, unknown>;
    pinnedProvider?: string | null; pinnedModel?: string | null; pinnedSlot?: ModelRoleSlot | null;
  }): { event: LearningOutboxRecord; inserted: boolean } {
    const existing = this.db.query<RowObj, [string]>("SELECT * FROM learning_outbox WHERE idempotency_key = ?").get(params.idempotencyKey);
    if (existing) return { event: this.mapLearningOutbox(existing), inserted: false };
    const id = newId("evt"), now = nowIso();
    this.db.query(
      `INSERT INTO learning_outbox (event_id, event_type, idempotency_key, session_id, task_id, task_revision, visibility_json, source_refs_json, payload_json, pinned_provider, pinned_model, pinned_slot, status, retry_count, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`
    ).run(
      id, params.eventType, params.idempotencyKey, params.sessionId, params.taskId ?? null, params.taskRevision ?? null,
      JSON.stringify(params.visibility ?? { kind: "global" }), JSON.stringify(params.sourceRefs ?? []), JSON.stringify(params.payload ?? {}),
      params.pinnedProvider ?? null, params.pinnedModel ?? null, params.pinnedSlot ?? null, now, now, now,
    );
    return { event: this.mapLearningOutbox(this.db.query<RowObj, [string]>("SELECT * FROM learning_outbox WHERE event_id = ?").get(id)!), inserted: true };
  }
  public listLearningOutbox(status?: LearningOutboxRecord["status"], limit = 100): LearningOutboxRecord[] {
    const lim = boundedInt(limit, 100, 1, 500);
    const rows = status
      ? this.db.query<RowObj, [string, number]>("SELECT * FROM learning_outbox WHERE status = ? ORDER BY created_at ASC, rowid ASC LIMIT ?").all(status, lim)
      : this.db.query<RowObj, [number]>("SELECT * FROM learning_outbox ORDER BY created_at ASC, rowid ASC LIMIT ?").all(lim);
    return rows.map((r) => this.mapLearningOutbox(r));
  }
  public getLearningEvent(eventId: string): LearningOutboxRecord | null {
    const r = this.db.query<RowObj, [string]>("SELECT * FROM learning_outbox WHERE event_id = ?").get(eventId);
    return r ? this.mapLearningOutbox(r) : null;
  }
  public isLearningEventCompleted(idempotencyKey: string): boolean {
    const r = this.db.query<{ status: string }, [string]>(
      "SELECT status FROM learning_outbox WHERE idempotency_key = ? LIMIT 1",
    ).get(idempotencyKey);
    return r?.status === "completed";
  }
  /** Leases due pending/failed or lease-expired outbox rows independently (R09: no global cursor skip!). */
  public leaseDueLearningEvents(limit = 10, leaseMs = 60_000, nowDate = new Date()): LearningOutboxRecord[] {
    const now = nowDate.toISOString(), leaseUntil = new Date(nowDate.getTime() + leaseMs).toISOString();
    const lim = boundedInt(limit, 10, 1, 100);
    return this.db.transaction(() => {
      const due = this.db.query<RowObj, [string, string, number]>(
        `SELECT * FROM learning_outbox
         WHERE (status IN ('pending', 'failed') AND next_run_at <= ?)
            OR (status = 'leased' AND lease_until IS NOT NULL AND lease_until <= ?)
         ORDER BY created_at ASC, rowid ASC LIMIT ?`
      ).all(now, now, lim);
      const upd = this.db.query("UPDATE learning_outbox SET status = 'leased', lease_until = ?, updated_at = ? WHERE event_id = ?");
      for (const r of due) upd.run(leaseUntil, now, str(r.event_id));
      return due.map((r) => this.mapLearningOutbox({ ...r, status: "leased", lease_until: leaseUntil, updated_at: now }));
    }).immediate();
  }
  public updateLearningEvent(eventId: string, patch: {
    status: LearningOutboxRecord["status"]; retryCount?: number; nextRunAt?: string; leaseUntil?: string | null; lastError?: string | null;
  }): LearningOutboxRecord {
    const cur = this.getLearningEvent(eventId);
    if (!cur) throw new Error(`Learning event not found: ${eventId}`);
    const now = nowIso();
    this.db.query(
      "UPDATE learning_outbox SET status = ?, retry_count = ?, next_run_at = ?, lease_until = ?, last_error = ?, updated_at = ? WHERE event_id = ?"
    ).run(
      patch.status,
      patch.retryCount ?? cur.retryCount,
      patch.nextRunAt ?? cur.nextRunAt,
      patch.leaseUntil !== undefined ? patch.leaseUntil : null,
      patch.lastError !== undefined ? patch.lastError : cur.lastError,
      now, eventId,
    );
    return this.getLearningEvent(eventId)!;
  }
  public recoverExpiredLearningLeases(nowDate = new Date()): number {
    const now = nowDate.toISOString();
    return this.db.query(
      "UPDATE learning_outbox SET status = 'pending', lease_until = NULL, updated_at = ? WHERE status = 'leased' AND lease_until IS NOT NULL AND lease_until <= ?"
    ).run(now, now).changes;
  }
  public deleteLearningEventsBySourceRef(sourceRef: string): number {
    let deleted = 0;
    for (const row of this.db.query<{ event_id: string; source_refs_json: string }, []>("SELECT event_id, source_refs_json FROM learning_outbox").all()) {
      const refs = parseJsonArray(row.source_refs_json);
      if (refs.includes(sourceRef)) {
        this.db.query("DELETE FROM learning_outbox WHERE event_id = ?").run(row.event_id);
        deleted += 1;
      }
    }
    return deleted;
  }

  public replaceDatabaseFile(verifiedBackupPath: string): void {
    // Stage copy before closing live DB so a missing/unreadable source never leaves the daemon DB closed.
    const tmp = `${this.dbPath}.restoring.${randomUUID().slice(0, 8)}.tmp`;
    fs.copyFileSync(verifiedBackupPath, tmp);
    this.db.close();
    try {
      for (const s of ["-wal", "-shm"]) if (fs.existsSync(`${this.dbPath}${s}`)) fs.unlinkSync(`${this.dbPath}${s}`);
      fs.renameSync(tmp, this.dbPath);
    } catch (error) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* cleanup */ }
      this.db = this.openConnection();
      throw error;
    }
    this.db = this.openConnection();
    this.applyMigrations();
  }
  public close(): void {
    this.flushSyncClock();
    this.db.close();
  }

  private mapSession(r: RowObj): SessionRecord {
    let presented: PresentedTaskEntry[] | null = null;
    if (typeof r.last_presented_task_list_json === "string" && r.last_presented_task_list_json) {
      try {
        const parsed = JSON.parse(r.last_presented_task_list_json);
        if (Array.isArray(parsed)) presented = parsed as PresentedTaskEntry[];
      } catch { /* ignore malformed snapshot */ }
    }
    return {
      id: str(r.id), botId: DEFAULT_BOT_ID, kind: r.kind as SessionKind, title: str(r.title), status: r.status as SessionStatus,
      channel: str(r.channel), dataClass: r.data_class as StoredDataClass, revision: Number(r.revision),
      taskRevision: r.task_revision != null ? Number(r.task_revision) : 1,
      parentSessionId: opt(r.parent_session_id),
      projectId: opt(r.project_id),
      taskKind: opt(r.task_kind),
      windowAnchorMessageId: opt(r.window_anchor_message_id),
      lastPresentedTaskList: presented,
      taskSpecJson: opt(r.task_spec_json), lockedSlot: opt(r.locked_slot) as ModelRoleSlot | null, lockedProvider: opt(r.locked_provider),
      lockedModel: opt(r.locked_model), spaceId: null, isPrimary: Number(r.is_primary) === 1,
      toolClearCutoffMessageId: opt(r.tool_clear_cutoff_message_id), lastModelCallAt: opt(r.last_model_call_at),
      createdAt: str(r.created_at), updatedAt: str(r.updated_at),
    };
  }
  private mapWorkAttempt(r: RowObj): WorkAttemptRecord {
    return {
      id: str(r.id), taskId: str(r.task_id), taskRevision: Number(r.task_revision), ownerGeneration: Number(r.owner_generation),
      executorName: str(r.executor_name, "internal"), budgetCapMode: str(r.budget_cap_mode, "hard_cap") as BudgetCapMode,
      status: str(r.status, "running") as WorkAttemptRecord["status"], briefJson: str(r.brief_json, "{}"),
      artifactId: opt(r.artifact_id), artifactVersion: r.artifact_version != null ? Number(r.artifact_version) : null,
      artifactPath: opt(r.artifact_path), archivedArtifactPath: opt(r.archived_artifact_path), errorText: opt(r.error_text),
      startedAt: str(r.started_at), finishedAt: opt(r.finished_at), updatedAt: str(r.updated_at),
    };
  }
  private mapDeliveryFeedback(r: RowObj): DeliveryFeedbackRecord {
    return {
      id: str(r.id), taskId: str(r.task_id), taskRevision: Number(r.task_revision), attemptId: opt(r.attempt_id),
      ruleId: opt(r.rule_id), ruleVersion: r.rule_version != null ? Number(r.rule_version) : null,
      audience: str(r.audience, "worker") as CognitiveAudience, decision: str(r.decision, "applied") as DeliveryFeedbackRecord["decision"],
      delivered: Number(r.delivered ?? 1) === 1, artifactId: opt(r.artifact_id),
      artifactVersion: r.artifact_version != null ? Number(r.artifact_version) : null,
      verifiedFollowed: r.verified_followed == null ? null : Number(r.verified_followed) === 1,
      userFeedback: str(r.user_feedback, "unknown") as DeliveryFeedbackRecord["userFeedback"],
      feedbackNote: opt(r.feedback_note), feedbackAt: opt(r.feedback_at), createdAt: str(r.created_at), updatedAt: str(r.updated_at),
    };
  }
  private mapLearningOutbox(r: RowObj): LearningOutboxRecord {
    const vis = parseJsonObject(opt(r.visibility_json));
    return {
      eventId: str(r.event_id), eventType: str(r.event_type), idempotencyKey: str(r.idempotency_key),
      sessionId: str(r.session_id), taskId: opt(r.task_id), taskRevision: r.task_revision != null ? Number(r.task_revision) : null,
      visibility: { kind: (vis.kind === "project" || vis.kind === "side_chat" ? vis.kind : "global"), ...(typeof vis.id === "string" ? { id: vis.id } : {}) },
      sourceRefs: parseJsonArray(opt(r.source_refs_json)), payload: parseJsonObject(opt(r.payload_json)),
      pinnedProvider: opt(r.pinned_provider), pinnedModel: opt(r.pinned_model), pinnedSlot: opt(r.pinned_slot) as ModelRoleSlot | null,
      status: str(r.status, "pending") as LearningOutboxRecord["status"], retryCount: Number(r.retry_count ?? 0),
      nextRunAt: str(r.next_run_at), leaseUntil: opt(r.lease_until), lastError: opt(r.last_error),
      createdAt: str(r.created_at), updatedAt: str(r.updated_at),
    };
  }
  private mapMessage(r: RowObj): MessageRecord {
    return {
      id: str(r.id), sessionId: str(r.session_id), role: r.role as MessageRole, content: str(r.content), status: r.status as MessageStatus,
      dataClass: r.data_class as StoredDataClass, metadata: parseJsonObject(opt(r.metadata_json)), createdAt: str(r.created_at), updatedAt: str(r.updated_at),
    };
  }
  private mapTurnTrace(r: RowObj): TurnTraceRecord {
    return {
      id: str(r.id), sessionId: opt(r.session_id), messageId: opt(r.message_id), roleSlot: r.role_slot as ModelRoleSlot,
      provider: str(r.provider), model: str(r.model), identityHashes: parseJsonObject(opt(r.identity_hashes_json)) as Record<string, string>,
      recalledMemoryIds: parseJsonArray(opt(r.recalled_memory_ids_json)), queryPreview: opt(r.query_preview),
      dataClass: r.data_class as StoredDataClass, inputTokens: Number(r.input_tokens), cachedTokens: Number(r.cached_tokens),
      outputTokens: Number(r.output_tokens), costUsd: Number(r.cost_usd), latencyMs: Number(r.latency_ms),
      outcomeSignal: r.outcome_signal as TurnOutcomeSignal, metadata: parseJsonObject(opt(r.metadata_json)), createdAt: str(r.created_at),
    };
  }
}

export class BackupService {
  constructor(private readonly db: KernelDatabase, private readonly maxBackups = db.maxBackups) {}
  public createBackup(reason = "manual"): BackupInfo {
    const info = runVacuumBackup(this.db.raw, this.db.backupsDir, reason, this.maxBackups);
    this.db.appendAuditEvent({ eventType: "db.backup_created", actor: "kernel", dataClass: "public", payload: { filename: info.filename, sizeBytes: info.sizeBytes, reason: info.reason } });
    return info;
  }
  public listBackups(): BackupInfo[] { return listBackupFiles(this.db.backupsDir); }
  public verifyBackup(backupPath: string): BackupVerificationResult { return verifyBackupFile(backupPath); }
  public resolveManagedBackup(filename: string): string {
    const base = path.basename(filename);
    if (base !== filename || !base.endsWith(".sqlite")) throw new Error(`Invalid backup filename: ${filename}`);
    const candidate = path.resolve(this.db.backupsDir, base);
    if (!candidate.startsWith(`${this.db.backupsDir}${path.sep}`)) throw new Error(`Backup path escapes backups directory: ${filename}`);
    return candidate;
  }
  /** Safe restore: stages target outside rotation, verifies it, takes pre-restore snapshot, swaps DB, and pauses active work sessions. */
  public restoreFromBackup(backupPath: string): RestoreResult {
    const resolved = path.resolve(backupPath), verification = verifyBackupFile(resolved);
    if (!verification.ok) throw new Error(`Cannot restore invalid backup (${resolved}): ${verification.error ?? verification.integrity}`);
    const staged = `${this.db.dbPath}.restore-stage.${randomUUID().slice(0, 8)}.tmp`;
    fs.copyFileSync(resolved, staged);
    try {
      if (!verifyBackupFile(staged).ok) throw new Error("Staged backup verification failed.");
      const preRestore = runVacuumBackup(this.db.raw, this.db.backupsDir, "pre-restore", this.maxBackups);
      this.db.replaceDatabaseFile(staged);
      const now = nowIso();
      let pausedWorkSessions = 0, interruptedStreamingMessages = 0, recoveredBudgetReservations = 0;
      this.db.raw.transaction(() => {
        pausedWorkSessions = this.db.raw.query("UPDATE sessions SET status = 'paused', updated_at = ? WHERE kind = 'work' AND status = 'active'").run(now).changes;
        interruptedStreamingMessages = this.db.raw.query("UPDATE messages SET status = 'interrupted', updated_at = ? WHERE status = 'streaming'").run(now).changes;
        recoveredBudgetReservations = this.db.raw.query("UPDATE budget_ledger SET status = 'stale_recovered', settled_at = ? WHERE status = 'reserved'").run(now).changes;
        this.db.raw.query("UPDATE approvals_executions SET status = 'unknown', error_text = 'Restored from backup while pending', updated_at = ? WHERE record_kind = 'execution' AND status = 'pending'").run(now);
        if (hasColumn(this.db.raw, "approvals_executions", "execution_state")) {
          this.db.raw.query("UPDATE approvals_executions SET status = 'unknown', execution_state = 'unknown', error_text = COALESCE(error_text, 'Restored from backup while dispatching'), updated_at = ? WHERE record_kind = 'execution' AND execution_state = 'dispatching'").run(now);
        }
        this.db.setState("restore_paused", "true");
        this.db.setState("restore_paused_reason", `已于 ${now} 从备份 ${path.basename(resolved)} 恢复；所有未完成后台事务已默认暂停，请核实后手动恢复。`);
        this.db.appendAuditEvent({ eventType: "db.restored_paused", actor: "kernel", dataClass: "public", payload: { restoredFrom: path.basename(resolved), preRestoreBackup: preRestore.filename, pausedWorkSessions, interruptedStreamingMessages, recoveredBudgetReservations } });
      })();
      return { restoredFrom: resolved, preRestoreBackupPath: preRestore.path, pausedWorkSessions, interruptedStreamingMessages, recoveredBudgetReservations };
    } finally { try { if (fs.existsSync(staged)) fs.unlinkSync(staged); } catch { /* cleanup */ } }
  }
}

export function runStartupRecovery(db: KernelDatabase): RecoveryReport {
  const now = nowIso();
  let interruptedMessagesRecovered = 0, staleBudgetReservationsRecovered = 0, pausedWorkSessions = 0;
  let pausedWorkSessionIds: string[] = [];
  db.raw.transaction(() => {
    for (const row of db.raw.query<{ id: string; session_id: string; metadata_json: string }, []>("SELECT id, session_id, metadata_json FROM messages WHERE status = 'streaming'").all()) {
      const meta = { ...parseJsonObject(row.metadata_json), interruptedReason: "process_restart", recoveredAt: now };
      db.raw.query("UPDATE messages SET status = 'interrupted', metadata_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(meta), now, row.id);
      db.appendAuditEvent({ eventType: "recovery.streaming_interrupted", sessionId: row.session_id, actor: "kernel", dataClass: "public", payload: { messageId: row.id, reason: "process_restart", recoveredAt: now } });
      interruptedMessagesRecovered += 1;
    }
    staleBudgetReservationsRecovered = db.raw.query("UPDATE budget_ledger SET status = 'stale_recovered', settled_at = ? WHERE status = 'reserved'").run(now).changes;
    if (staleBudgetReservationsRecovered > 0) db.appendAuditEvent({ eventType: "recovery.stale_budget_recovered", actor: "kernel", dataClass: "public", payload: { count: staleBudgetReservationsRecovered } });
    const activeWorkRows = db.raw.query<{ id: string; title: string }, []>("SELECT id, title FROM sessions WHERE kind = 'work' AND status = 'active'").all();
    pausedWorkSessionIds = activeWorkRows.map((row) => row.id);
    pausedWorkSessions = db.raw.query("UPDATE sessions SET status = 'paused', updated_at = ? WHERE kind = 'work' AND status = 'active'").run(now).changes;
    if (pausedWorkSessions > 0) {
      for (const row of activeWorkRows) {
        db.appendAuditEvent({
          eventType: "recovery.work_session_paused",
          sessionId: row.id,
          actor: "kernel",
          dataClass: "public",
          payload: { workSessionId: row.id, title: row.title, reason: "process_restart", recoveredAt: now },
        });
      }
      db.appendAuditEvent({
        eventType: "recovery.work_sessions_paused",
        actor: "kernel",
        dataClass: "public",
        payload: { count: pausedWorkSessions, workSessionIds: pausedWorkSessionIds, reason: "process_restart", recoveredAt: now },
      });
    }
    let pendingTools = db.raw.query("UPDATE approvals_executions SET status = 'unknown', error_text = 'Process restarted while pending', updated_at = ? WHERE record_kind = 'execution' AND status = 'pending'").run(now).changes;
    if (hasColumn(db.raw, "approvals_executions", "execution_state")) {
      pendingTools += db.raw.query("UPDATE approvals_executions SET status = 'unknown', execution_state = 'unknown', error_text = COALESCE(error_text, 'Process restarted while dispatching'), updated_at = ? WHERE record_kind = 'execution' AND execution_state = 'dispatching'").run(now).changes;
    }
    if (pendingTools > 0) db.appendAuditEvent({ eventType: "recovery.pending_tools_marked_unknown", actor: "kernel", dataClass: "public", payload: { count: pendingTools, reason: "process_restart", recoveredAt: now } });
  })();
  return { interruptedMessagesRecovered, staleBudgetReservationsRecovered, pausedWorkSessions, pausedWorkSessionIds, restorePaused: db.getState("restore_paused") === "true", restorePausedReason: db.getState("restore_paused_reason") || null };
}
