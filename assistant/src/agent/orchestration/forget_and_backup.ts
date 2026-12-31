import { clearToolReplays, purgeToolReplays } from "../replay/tool_replay_store.ts";
import { PersonaStore, formatCard, parseCard } from "../execution/persona_store.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BackupService, type KernelDatabase, runVacuumBackup, verifyBackupFile } from "../../kernel/db.ts";
import type { CognitiveIndex } from "../cognition/cognitive_index.ts";
import type { DecisionPointStore } from "../eval/decision_point_store.ts";
import type { WorkSessionManager } from "../execution/work_sessions.ts";
import type { WorkTaskSpec } from "../execution/work_contracts.ts";
import { isWorkSourceRevoked } from "../execution/work_sources.ts";
import type { TraceStore } from "../observability/trace_store.ts";

const MAX_MANIFEST_ENTRY_BYTES = 512 * 1024 * 1024;

export interface ForgetReport {
  tombstoneWritten: boolean;
  deletedCognitiveIds: string[];
  rewrittenCognitiveIds: string[];
  purgedSnapshots: number;
  deletedOutboxEvents: number;
  clearedCompactions: number;
  scrubbedTaskBriefs: number;
  deletedSpills: number;
  scrubbedAuditEvents: number;
  tombstonedTraceBlobs: number;
  deletedTraceRunFiles: number;
  scrubbedReplayFixtures: number;
  purgedDecisionPoints?: number;
}

export interface ManifestFileEntry {
  relPath: string;
  sha256: string;
  sizeBytes: number;
}

export interface BackupManifest {
  hasPersonasDir?: boolean;
  version: 1;
  createdAt: string;
  reason: string;
  originDeviceId?: string;
  syncClock?: string | null;
  files: ManifestFileEntry[];
}

export interface ManifestBackupResult {
  snapshotDir: string;
  manifestPath: string;
  fileCount: number;
  createdAt: string;
}

export interface ManifestRestoreResult {
  ok: boolean;
  restoredFrom: string;
  restorePaused: true;
  missingFiles: string[];
  corruptedFiles: string[];
  scrubbedRevokedFiles: number;
  scrubbedRevokedSnapshots: number;
  rebuiltIndexCount: number;
  scrubbedAuditEvents?: number;
  mergedTraceTombstones?: number;
  tombstonedTraceBlobs?: number;
  orphanedTracesAfterRestore?: number;
  error?: string;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function copyTreeFiltered(srcDir: string, dstDir: string, skipPredicate?: (rel: string) => boolean, root = srcDir): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const srcFull = path.join(srcDir, entry.name);
    const rel = path.relative(root, srcFull);
    if (skipPredicate?.(rel)) continue;
    const dstFull = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeFiltered(srcFull, dstFull, skipPredicate, root);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcFull, dstFull);
    }
  }
}

function walkFiles(dir: string, root = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, root));
    else if (entry.isFile()) out.push(path.relative(root, full));
  }
  return out.sort();
}

/** Also cover direct SQLite restores outside the HTTP reconciliation path. */
export class AssistantBackupService extends BackupService {
  constructor(private readonly database: KernelDatabase, maxBackups: number) {
    super(database, maxBackups);
  }

  override restoreFromBackup(backupPath: string) {
    const result = super.restoreFromBackup(backupPath);
    clearToolReplays(this.database.dataDir);
    return result;
  }
}

export interface ArtifactsRestoredContext {
  restoreKind: "manifest" | "sqlite_only";
}

/**
 * T5 Full Forget & T6 Manifest Consistent Backup/Restore Service (V1.3 §6.2 / A10 / R11 / V05).
 */
export class ForgetAndBackupService {
  private onForgetScrub?: (params: {
    sessionIds: ReadonlySet<string>;
    messageIds: ReadonlySet<string>;
    matchTokens: readonly string[];
  }) => void;
  private onBeforeDatabaseSwap?: () => void;

  constructor(
    private readonly db: KernelDatabase,
    private readonly cognitiveIndex: CognitiveIndex,
    private readonly onArtifactsRestored?: (context?: ArtifactsRestoredContext) => void,
    private readonly traceStore?: TraceStore,
    private readonly decisionPointStore?: DecisionPointStore,
    private readonly workSessions?: WorkSessionManager,
  ) {}

  public setOnForgetScrub(hook: typeof this.onForgetScrub): void {
    this.onForgetScrub = hook;
  }

  public setOnBeforeDatabaseSwap(hook: (() => void) | undefined): void {
    this.onBeforeDatabaseSwap = hook;
  }

  private scrubWorkState(tokens: string[] = [], restoring = false): void {
    this.db.raw.transaction(() => {
      const revokedItems = new Set(this.cognitiveIndex.vault.readRevocations()
        .filter((t) => t.scopeKind !== "source" && !t.itemId.startsWith("source:")).map((t) => t.itemId));
      const affectedTasks = new Set<string>();
      if (revokedItems.size) {
        const rows = this.db.raw.query<{ task_id: string; rule: string }, []>(
          "SELECT task_id, value AS rule FROM work_attempts, json_each(brief_json, '$.appliedRuleIds')",
        ).iterate();
        for (const row of rows) if (revokedItems.has(row.rule.replace(/@\d+$/, ""))) affectedTasks.add(row.task_id);
      }
      for (const session of this.db.listSessions("work")) {
        if (!session.taskSpecJson) continue;
        const spec = JSON.parse(session.taskSpecJson) as WorkTaskSpec;
        if (restoring && spec.deliveryIntent?.state === "claimed") {
          Object.assign(spec.deliveryIntent, { state: "pending", batchId: null, leaseUntil: null, updatedAt: new Date().toISOString() });
          this.db.updateSessionTaskSpec(session.id, JSON.stringify(spec));
        }
        const deliveredId = spec.deliveryIntent?.deliveredMessageId;
        if (deliveredId && isWorkSourceRevoked(this.cognitiveIndex.vault, "", [deliveredId])) affectedTasks.add(session.id);
        const review = JSON.stringify([spec.lastAcceptance, spec.shadowReview, spec.internalReworkInstruction, spec.deliveryIntent]);
        if (!affectedTasks.has(session.id) && !isWorkSourceRevoked(this.cognitiveIndex.vault, session.id, [])
          && !isWorkSourceRevoked(this.cognitiveIndex.vault, session.parentSessionId ?? "", spec.sourceMessageIds ?? [])
          && !tokens.some((token) => review.includes(token))) continue;
        affectedTasks.add(session.id);
        delete spec.deliveryIntent;
        delete spec.lastAcceptance;
        delete spec.shadowReview;
        delete spec.internalReworkInstruction;
        this.db.updateSessionTaskSpec(session.id, JSON.stringify(spec));
      }
      const messages = this.db.raw.query<{ id: string }, []>(`SELECT id FROM messages WHERE json_valid(metadata_json)
        AND (json_type(metadata_json,'$.workerDeliveryBatch') IS NOT NULL OR json_type(metadata_json,'$.workerDigest') IS NOT NULL
          OR json_type(metadata_json,'$.workClarification') IS NOT NULL OR json_type(metadata_json,'$.waitingForDevice') IS NOT NULL)`).all();
      for (const { id } of messages) {
        const msg = this.db.getMessage(id)!;
        const meta = msg.metadata;
        type Entry = { workSessionId: string; title: string };
        const batch = meta.workerDeliveryBatch as { items: Entry[] } | undefined;
        const single = (meta.workerDigest ?? meta.workClarification ?? meta.waitingForDevice) as Entry;
        const entries = batch?.items ?? (single ? [single] : []);
        const revoked = isWorkSourceRevoked(this.cognitiveIndex.vault, msg.sessionId, [id]);
        const remaining = entries.filter((item) => !revoked && !affectedTasks.has(item.workSessionId)
          && !tokens.some((t) => JSON.stringify(item).includes(t)));
        if (remaining.length === entries.length && !tokens.some((t) => msg.content.includes(t))) continue;
        // A free-form digest cannot be split safely. Rebuild from surviving items only.
        const first = batch ? remaining[0] : undefined;
        this.db.updateMessage(id, {
          content: first ? remaining.map((item) => "「" + item.title + "」已完成。").join("\n") : "此后台任务汇报已清除。",
          metadata: {
            workerDeliveryBatch: batch && first ? { ...batch, items: remaining } : undefined, workerDigest: first,
            workSessionCard: first ? { workSessionId: first.workSessionId, title: first.title, status: "completed" } : undefined,
            workClarification: undefined, waitingForDevice: undefined, factCard: undefined,
          },
        });
        this.cognitiveIndex.removeMessageIndex(id);
      }
    }).immediate();
  }

  /**
   * T5 Full Forget (reverse order: fsync tombstone FIRST, then scrub MD, snapshots, derived index,
   * learning_outbox, session compactions, work_attempts Task Briefs, and linked tool_spills/).
   */
  public forget(params: { itemId?: string; sourceRef?: string; matchText?: string; extraMatchTokens?: string[]; reason?: string }): ForgetReport {
    this.workSessions?.bumpOwnerGeneration();
    const reason = params.reason ?? "user_forgotten";
    const deletedCognitiveIds: string[] = [];
    const rewrittenCognitiveIds: string[] = [];
    let purgedSnapshots = 0;
    let deletedOutboxEvents = 0;

    const matchTokens = new Set<string>();
    if (params.itemId) matchTokens.add(params.itemId);
    if (params.sourceRef) matchTokens.add(params.sourceRef);
    if (params.matchText?.trim()) matchTokens.add(params.matchText.trim());
    if (params.extraMatchTokens) {
      for (const token of params.extraMatchTokens) {
        if (token.trim()) matchTokens.add(token.trim());
      }
    }

    const itemIdsForTrace = new Set<string>();
    const sourceRefsForTrace = new Set<string>();
    if (params.itemId) itemIdsForTrace.add(params.itemId);
    if (params.sourceRef) sourceRefsForTrace.add(params.sourceRef);

    if (params.itemId) {
      const existing = this.cognitiveIndex.vault.readDocumentById(params.itemId);
      if (existing) {
        for (const r of existing.sourceRefs) {
          matchTokens.add(r);
          if (!r.startsWith("session:")) sourceRefsForTrace.add(r);
        }
      }
      const res = this.cognitiveIndex.revokeAndForget(params.itemId, reason);
      if (res.revoked) deletedCognitiveIds.push(params.itemId);
    }

    if (params.sourceRef) {
      const res = this.cognitiveIndex.purgeSourceAndSync(params.sourceRef, reason);
      deletedCognitiveIds.push(...res.deletedIds);
      rewrittenCognitiveIds.push(...res.rewrittenIds);
      for (const id of res.deletedIds) itemIdsForTrace.add(id);
      purgedSnapshots += res.purgedSnapshots;
      deletedOutboxEvents += this.db.deleteLearningEventsBySourceRef(params.sourceRef);
    }

    for (const token of matchTokens) {
      if (token.startsWith("message:") || token.startsWith("session:")) {
        deletedOutboxEvents += this.db.deleteLearningEventsBySourceRef(token);
      }
    }

    // Scrub matching session compactions & work_attempts Task Briefs
    let clearedCompactions = 0;
    let scrubbedTaskBriefs = 0;
    const tokensArr = Array.from(matchTokens).filter((t) => t.length >= 3);
    this.scrubWorkState(tokensArr);
    this.workSessions?.recoverPendingDeliveries();
    if (tokensArr.length > 0) {
      this.db.raw.transaction(() => {
        for (const row of this.db.raw.query<{ id: string; compaction_json: string | null }, []>("SELECT id, compaction_json FROM sessions WHERE compaction_json IS NOT NULL").all()) {
          if (row.compaction_json && tokensArr.some((t) => row.compaction_json!.includes(t))) {
            this.db.raw.query("UPDATE sessions SET compaction_json = NULL WHERE id = ?").run(row.id);
            clearedCompactions += 1;
          }
        }
        for (const row of this.db.raw.query<{ id: string; brief_json: string }, []>("SELECT id, brief_json FROM work_attempts").all()) {
          if (row.brief_json && tokensArr.some((t) => row.brief_json.includes(t))) {
            this.db.raw.query("UPDATE work_attempts SET brief_json = '{}' WHERE id = ?").run(row.id);
            scrubbedTaskBriefs += 1;
          }
        }
      })();
    }

    // Scrub linked tool_spills/ files (Red-Team P0-8)
    let deletedSpills = 0;
    const spillDir = path.join(this.db.dataDir, "tool_spills");
    if (tokensArr.length > 0 && fs.existsSync(spillDir)) {
      for (const file of fs.readdirSync(spillDir).filter((f) => f.endsWith(".txt"))) {
        const full = path.join(spillDir, file);
        const metaFull = full.replace(/\.txt$/, ".meta.json");
        try {
          const text = fs.readFileSync(full, "utf8");
          const metaText = fs.existsSync(metaFull) ? fs.readFileSync(metaFull, "utf8") : "";
          if (tokensArr.some((t) => text.includes(t) || metaText.includes(t))) {
            fs.unlinkSync(full);
            if (fs.existsSync(metaFull)) fs.unlinkSync(metaFull);
            deletedSpills += 1;
          }
        } catch { /* ignore concurrent cleanup */ }
      }
    }

    // T5 Sidecar trace/blob/runs/exports purge (V1.1 §4.2: indexed taint hit, zero full-text blob scan)
    const traceReport = this.traceStore
      ? this.traceStore.forgetByTombstone({
          itemIds: Array.from(itemIdsForTrace),
          sourceRefs: Array.from(sourceRefsForTrace),
          matchTokens: tokensArr,
          reason,
        })
      : { tombstonesWritten: 0, tombstonedBlobs: 0, deletedBlobFiles: 0, deletedRunFiles: 0, scrubbedExportLines: 0, redactedSpans: 0 };

    // T5 Purge matching decision-point regression cases (zero resurrection)
    const dpPurge = this.decisionPointStore
      ? this.decisionPointStore.purgeForForget({
          itemIds: Array.from(itemIdsForTrace),
          sourceRefs: Array.from(sourceRefsForTrace),
          matchTokens: tokensArr,
        })
      : { removedCount: 0, removedIds: [] };

    // Preserve short explicit matches (e.g. two-character CJK names) for local erasure.
    const sessionIds = new Set<string>(), messageIds = new Set<string>();
    for (const token of matchTokens) {
      const ref = /^(?:source:)?(session|message):(.+)$/.exec(token);
      if (ref) (ref[1] === "session" ? sessionIds : messageIds).add(ref[2]!.trim());
    }
    if (matchTokens.size) purgeToolReplays(this.db.dataDir, { sessionIds, messageIds, matchTokens: [...matchTokens] });
    this.onForgetScrub?.({
      sessionIds, messageIds,
      matchTokens: params.matchText?.trim() ? [params.matchText.trim(), ...(params.extraMatchTokens ?? [])] : (params.extraMatchTokens ?? []),
    });

    // T5 Controlled audit.jsonl compaction rewrite (strip matching sensitive entries before appending public count-only audit)
    let scrubbedAuditEvents = 0;
    if (tokensArr.length > 0) {
      const compacted = this.db.compactAuditLogForForget((record, rawLine) => {
        if (record.eventType === "cognition.forgotten_t5") return false;
        return tokensArr.some((tok) => rawLine.includes(tok));
      });
      scrubbedAuditEvents = compacted.removedCount;
    }

    this.db.appendAuditEvent({
      eventType: "cognition.forgotten_t5", actor: "user", dataClass: "public",
      payload: {
        deletedCount: deletedCognitiveIds.length, rewrittenCount: rewrittenCognitiveIds.length,
        purgedSnapshots, deletedOutboxEvents, clearedCompactions, scrubbedTaskBriefs, deletedSpills,
        scrubbedAuditEvents,
        deletedTraceBlobCount: traceReport.tombstonedBlobs,
        deletedTraceRunFiles: traceReport.deletedRunFiles,
        scrubbedReplayFixtures: traceReport.scrubbedExportLines,
        purgedDecisionPoints: dpPurge.removedCount,
      },
    });

    return {
      tombstoneWritten: Boolean(params.itemId || params.sourceRef || traceReport.tombstonesWritten > 0),
      deletedCognitiveIds, rewrittenCognitiveIds, purgedSnapshots,
      deletedOutboxEvents, clearedCompactions, scrubbedTaskBriefs, deletedSpills,
      scrubbedAuditEvents,
      tombstonedTraceBlobs: traceReport.tombstonedBlobs,
      deletedTraceRunFiles: traceReport.deletedRunFiles,
      scrubbedReplayFixtures: traceReport.scrubbedExportLines,
      purgedDecisionPoints: dpPurge.removedCount,
    };
  }

  /**
   * T6 Consistent Manifest Snapshot Backup:
   * Bundles `assistant.sqlite` (VACUUM INTO) + `state.json` + `audit.jsonl` + `routines.json` + `identity/` + `memory/` + `work_artifacts/`
   * with SHA-256 `manifest.json`. Excludes local tool_replay/, tool_spills/ and memory_meta/revocations.jsonl.
   */
  public createManifestBackup(reason = "manual"): ManifestBackupResult {
    const cleanReason = reason.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "manual";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const snapshotDir = path.join(this.db.backupsDir, `manifest-${stamp}-${cleanReason}`);
    fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });

    // 1. Consistent SQLite snapshot via VACUUM INTO
    const vac = runVacuumBackup(this.db.raw, snapshotDir, "sqlite", 5);
    const sqliteDest = path.join(snapshotDir, "assistant.sqlite");
    fs.renameSync(vac.path, sqliteDest);

    // 2. state.json (permissions & settings, P1-3) + audit.jsonl + routines.json (S07)
    if (fs.existsSync(this.db.statePath)) fs.copyFileSync(this.db.statePath, path.join(snapshotDir, "state.json"));
    if (fs.existsSync(this.db.auditPath)) fs.copyFileSync(this.db.auditPath, path.join(snapshotDir, "audit.jsonl"));
    const routinesPath = path.join(this.db.dataDir, "routines.json");
    if (fs.existsSync(routinesPath)) fs.copyFileSync(routinesPath, path.join(snapshotDir, "routines.json"));

    // 3. identity/, memory/, work_artifacts/ (never memory_meta/revocations.jsonl!)
    //    Also include lightweight trace/tombstones.jsonl (if present) so T6 restore can union tombstones across backups without copying trace.sqlite or blobs/.
    copyTreeFiltered(path.join(this.db.dataDir, "identity"), path.join(snapshotDir, "identity"));
    copyTreeFiltered(path.join(this.db.dataDir, "memory"), path.join(snapshotDir, "memory"));
    copyTreeFiltered(path.join(this.db.dataDir, "work_artifacts"), path.join(snapshotDir, "work_artifacts"), (rel) => rel.startsWith("archived"));
    const hasPersonasDir = fs.existsSync(path.join(this.db.dataDir, "personas"));
    if (hasPersonasDir) {
      const target = path.join(snapshotDir, "personas");
      fs.mkdirSync(target, { mode: 0o700 });
      for (const card of new PersonaStore(this.db).list()) {
        fs.writeFileSync(path.join(target, card.id + ".md"), formatCard(card), { mode: 0o600 });
      }
    }
    const traceTombstonesSrc = this.traceStore?.tombstonesPath ?? path.join(this.db.dataDir, "trace", "tombstones.jsonl");
    if (fs.existsSync(traceTombstonesSrc) && fs.lstatSync(traceTombstonesSrc).isFile()) {
      const traceBackupDir = path.join(snapshotDir, "trace");
      fs.mkdirSync(traceBackupDir, { recursive: true, mode: 0o700 });
      fs.copyFileSync(traceTombstonesSrc, path.join(traceBackupDir, "tombstones.jsonl"));
    }

    // 4. Write SHA-256 manifest.json
    const createdAt = new Date().toISOString();
    const relFiles = walkFiles(snapshotDir).filter((f) => f !== "manifest.json");
    const entries: ManifestFileEntry[] = relFiles.map((relPath) => {
      const full = path.join(snapshotDir, relPath);
      return { relPath, sha256: sha256File(full), sizeBytes: fs.statSync(full).size };
    });
    const originDevice = this.db.getLocalDeviceIdentity();
    const manifest: BackupManifest = {
      version: 1,
      createdAt,
      reason: cleanReason,
      originDeviceId: originDevice.deviceId,
      syncClock: this.db.getLatestSyncClock(),
      hasPersonasDir, files: entries,
    };
    const manifestPath = path.join(snapshotDir, "manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { encoding: "utf8", mode: 0o600 });

    this.db.appendAuditEvent({
      eventType: "db.manifest_backup_created", actor: "kernel", dataClass: "public",
      payload: { snapshotDir: path.basename(snapshotDir), fileCount: entries.length, reason: cleanReason },
    });
    return { snapshotDir, manifestPath, fileCount: entries.length, createdAt };
  }

  /**
   * T6 Consistent Manifest Restore (R11 / V05):
   * 1) Always pauses background execution (`restore_paused = "true"`).
   * 2) Verifies ALL files in `manifest.json` exist & match SHA-256 — if ANY file (e.g. artifact) is missing/corrupt,
   *    reports exact missing/corrupted files and stays paused without auto-resuming!
   * 3) Restores SQLite + state.json + audit.jsonl + identity/ + memory/ + work_artifacts/.
   * 4) Loads external `memory_meta/revocations.jsonl` FIRST, scrubs resurrected revoked files/snapshots & rebuilds derived index!
   */
  public restoreFromManifestBackup(snapshotDir: string): ManifestRestoreResult {
    const resolved = path.resolve(snapshotDir);
    const manifestPath = path.join(resolved, "manifest.json");
    this.workSessions?.bumpOwnerGeneration();
    // Always engage restore pause immediately before touching live data.
    this.db.setState("restore_paused", "true");

    if (!fs.existsSync(manifestPath)) {
      const error = "Manifest file manifest.json is missing from backup snapshot; staying paused.";
      this.db.setState("restore_paused_reason", error);
      return {
        ok: false, restoredFrom: resolved, restorePaused: true,
        missingFiles: ["manifest.json"], corruptedFiles: [],
        scrubbedRevokedFiles: 0, scrubbedRevokedSnapshots: 0, rebuiltIndexCount: 0, error,
      };
    }

    let manifest: BackupManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as BackupManifest;
    } catch {
      const error = "Manifest file manifest.json is corrupted; staying paused.";
      this.db.setState("restore_paused_reason", error);
      return {
        ok: false, restoredFrom: resolved, restorePaused: true,
        missingFiles: [], corruptedFiles: ["manifest.json"],
        scrubbedRevokedFiles: 0, scrubbedRevokedSnapshots: 0, rebuiltIndexCount: 0, error,
      };
    }

    const missingFiles: string[] = [];
    const corruptedFiles: string[] = [];
    const personas = new Map<string, Buffer>();
    for (const entry of manifest.files) {
      // V1.1 §4.2 Path safety validation: reject traversal (`..`), absolute paths, symlinks, and oversized entries.
      const relRaw = typeof entry?.relPath === "string" ? entry.relPath : "";
      const normRel = path.normalize(relRaw);
      if (
        !relRaw
        || path.isAbsolute(relRaw)
        || normRel === ".."
        || normRel.startsWith(`..${path.sep}`)
        || relRaw.includes("\0")
      ) {
        corruptedFiles.push(relRaw || "<invalid_relPath>");
        continue;
      }
      const full = path.resolve(resolved, normRel);
      if (!full.startsWith(`${resolved}${path.sep}`)) {
        corruptedFiles.push(relRaw);
        continue;
      }
      if (!fs.existsSync(full)) { missingFiles.push(entry.relPath); continue; }
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        corruptedFiles.push(entry.relPath);
        continue;
      }
      if (lstat.size > MAX_MANIFEST_ENTRY_BYTES || (typeof entry.sizeBytes === "number" && lstat.size !== entry.sizeBytes)) {
        corruptedFiles.push(entry.relPath);
        continue;
      }
      if (normRel.startsWith("personas/")) {
        const id = /^personas\/([a-zA-Z0-9_-]{1,80})\.md$/.exec(relRaw)?.[1];
        if (!id || lstat.nlink !== 1 || fs.realpathSync(full) !== path.join(fs.realpathSync(resolved), normRel)) {
          corruptedFiles.push(relRaw);
          continue;
        }
        const bytes = fs.readFileSync(full);
        if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) corruptedFiles.push(relRaw);
        else {
          try { parseCard(id, bytes.toString("utf8")); personas.set(id, bytes); }
          catch { corruptedFiles.push(relRaw); }
        }
      } else if (sha256File(full) !== entry.sha256) corruptedFiles.push(entry.relPath);
    }

    const sqliteBackup = path.join(resolved, "assistant.sqlite");
    if (!missingFiles.includes("assistant.sqlite") && !verifyBackupFile(sqliteBackup).ok) {
      corruptedFiles.push("assistant.sqlite");
    }

    if (missingFiles.length > 0 || corruptedFiles.length > 0) {
      const error = `Backup manifest verification failed (missing: ${missingFiles.join(", ") || "none"}; corrupted: ${corruptedFiles.join(", ") || "none"}). System remains paused.`;
      this.db.setState("restore_paused_reason", error);
      this.db.appendAuditEvent({
        eventType: "db.manifest_restore_failed", actor: "kernel", dataClass: "public",
        payload: { snapshotDir: path.basename(resolved), missingFiles, corruptedFiles },
      });
      return {
        ok: false, restoredFrom: resolved, restorePaused: true,
        missingFiles, corruptedFiles,
        scrubbedRevokedFiles: 0, scrubbedRevokedSnapshots: 0, rebuiltIndexCount: 0, error,
      };
    }

    // V1.1 §4.2 T6 Restore: snapshot current machine tombstones BEFORE touching restored files!
    const preRestoreTraceTombstones = this.traceStore?.readTombstonesFromDisk() ?? [];

    // Restore SQLite + state.json + audit.jsonl + routines.json + identity/ + memory/ + work_artifacts/
    clearToolReplays(this.db.dataDir);
    this.onBeforeDatabaseSwap?.();
    this.db.replaceDatabaseFile(sqliteBackup);
    if (fs.existsSync(path.join(resolved, "state.json"))) {
      fs.copyFileSync(path.join(resolved, "state.json"), this.db.statePath);
    }
    if (fs.existsSync(path.join(resolved, "audit.jsonl"))) {
      fs.copyFileSync(path.join(resolved, "audit.jsonl"), this.db.auditPath);
    }
    const routinesBackup = path.join(resolved, "routines.json");
    const routinesLive = path.join(this.db.dataDir, "routines.json");
    if (fs.existsSync(routinesBackup)) {
      fs.copyFileSync(routinesBackup, routinesLive);
    } else if (fs.existsSync(routinesLive)) {
      fs.unlinkSync(routinesLive);
    }
    // CRITICAL: Reload state.json from disk into memory BEFORE writing restore_paused,
    // so stale pre-restore in-memory settings NEVER clobber the restored snapshot!
    this.db.reloadStateFromDisk({ preserveLocalDeviceIdentity: true });

    for (const dirName of ["identity", "memory", "work_artifacts"] as const) {
      const src = path.join(resolved, dirName);
      const dst = path.join(this.db.dataDir, dirName);
      if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true });
      if (fs.existsSync(src)) copyTreeFiltered(src, dst);
      else fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
    }

    if (manifest.hasPersonasDir !== undefined) {
      const dir = path.join(this.db.dataDir, "personas");
      fs.rmSync(dir, { recursive: true, force: true });
      if (manifest.hasPersonasDir) {
        fs.mkdirSync(dir, { mode: 0o700 });
        for (const [id, bytes] of personas) fs.writeFileSync(path.join(dir, id + ".md"), bytes, { flag: "wx", mode: 0o600 });
      }
    }

    // Pause active work & mark dispatching executions unknown, keep restore_paused=true
    const now = new Date().toISOString();
    this.db.raw.transaction(() => {
      this.db.raw.query("UPDATE sessions SET status = 'paused', updated_at = ? WHERE kind = 'work' AND status = 'active'").run(now);
      this.db.raw.query("UPDATE messages SET status = 'interrupted', updated_at = ? WHERE status = 'streaming'").run(now);
      this.db.raw.query("UPDATE budget_ledger SET status = 'stale_recovered', settled_at = ? WHERE status = 'reserved'").run(now);
      this.db.raw.query("UPDATE approvals_executions SET status = 'unknown', execution_state = 'unknown', error_text = 'Restored from manifest backup while in-flight', updated_at = ? WHERE record_kind = 'execution' AND (status = 'pending' OR execution_state = 'dispatching')").run(now);
    })();
    this.db.setState("restore_paused", "true");
    this.db.setState("restore_paused_reason", `已从清单快照 ${path.basename(resolved)} 恢复并清洗撤销墓碑，请核实后解除暂停。`);

    // CRITICAL (R11 / A10 / V1.1 §4.2): Apply union of external revocations.jsonl + trace tombstones.jsonl BEFORE rebuilding index!
    const scrubbed = this.cognitiveIndex.vault.enforceRevocationsOnDisk();
    const revocations = this.cognitiveIndex.vault.readRevocations();
    this.scrubWorkState(revocations.map((t) => t.itemId), true);
    const auditScrubTokens = new Set<string>();
    for (const tomb of revocations) {
      const kind = tomb.scopeKind ?? (tomb.itemId.startsWith("source:") ? "source" : "item");
      if (tomb.itemId && !tomb.itemId.startsWith("source:")) auditScrubTokens.add(tomb.itemId);
      for (const ref of tomb.sourceRefs) {
        if (ref && !ref.startsWith("session:")) auditScrubTokens.add(ref);
      }
      if (kind === "source") {
        for (const ref of tomb.sourceRefs) {
          if (!ref.startsWith("session:")) this.db.deleteLearningEventsBySourceRef(ref);
        }
      }
    }
    for (const t of preRestoreTraceTombstones) {
      if (t.scopeValue && t.scopeKind !== "session") auditScrubTokens.add(t.scopeValue);
      if (t.sourceRef && !t.sourceRef.startsWith("session:")) auditScrubTokens.add(t.sourceRef);
    }
    const auditTokensArr = Array.from(auditScrubTokens).filter((s) => s.length >= 3);
    const scrubbedAuditEvents = auditTokensArr.length > 0
      ? this.db.compactAuditLogForForget((record, rawLine) => {
          if (record.eventType === "cognition.forgotten_t5" || record.eventType === "db.manifest_restored") return false;
          return auditTokensArr.some((tok) => rawLine.includes(tok));
        }).removedCount
      : 0;
    const backupTombstonesPath = path.join(resolved, "trace", "tombstones.jsonl");
    const traceReconciled = this.traceStore
      ? this.traceStore.mergeAndEnforceTombstonesAfterRestore({
          mainDb: this.db,
          preRestoreTombstones: preRestoreTraceTombstones,
          backupTombstonesPath: fs.existsSync(backupTombstonesPath) ? backupTombstonesPath : null,
          revocationTombstones: revocations,
        })
      : { mergedTombstones: 0, tombstonedBlobs: 0, deletedBlobFiles: 0, deletedRunFiles: 0, scrubbedExportLines: 0, orphanedTraces: 0 };

    const rebuilt = this.cognitiveIndex.rebuildFromScratch();
    this.cognitiveIndex.backfillMessages({ reset: true, batchSize: 1000 });
    this.onArtifactsRestored?.({ restoreKind: "manifest" });

    this.db.appendAuditEvent({
      eventType: "db.manifest_restored", actor: "kernel", dataClass: "public",
      payload: {
        snapshotDir: path.basename(resolved),
        scrubbedRevokedFiles: scrubbed.scrubbedFiles,
        scrubbedRevokedSnapshots: scrubbed.scrubbedSnapshots,
        rebuiltIndexCount: rebuilt.synced,
        scrubbedAuditEvents,
        mergedTraceTombstones: traceReconciled.mergedTombstones,
        tombstonedTraceBlobs: traceReconciled.tombstonedBlobs,
        orphanedTracesAfterRestore: traceReconciled.orphanedTraces,
      },
    });

    return {
      ok: true,
      restoredFrom: resolved,
      restorePaused: true,
      missingFiles: [],
      corruptedFiles: [],
      scrubbedRevokedFiles: scrubbed.scrubbedFiles,
      scrubbedRevokedSnapshots: scrubbed.scrubbedSnapshots,
      rebuiltIndexCount: rebuilt.synced,
      scrubbedAuditEvents,
      mergedTraceTombstones: traceReconciled.mergedTombstones,
      tombstonedTraceBlobs: traceReconciled.tombstonedBlobs,
      orphanedTracesAfterRestore: traceReconciled.orphanedTraces,
    };
  }

  /** R02: Lists managed T6 manifest snapshot directories under `backups/`. */
  public listManifestBackups(): Array<{ name: string; snapshotDir: string; createdAt: string; reason: string; fileCount: number }> {
    if (!fs.existsSync(this.db.backupsDir)) return [];
    const results: Array<{ name: string; snapshotDir: string; createdAt: string; reason: string; fileCount: number }> = [];
    for (const entry of fs.readdirSync(this.db.backupsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const snapshotDir = path.join(this.db.backupsDir, entry.name);
      const manifestPath = path.join(snapshotDir, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const m = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as BackupManifest;
        results.push({
          name: entry.name,
          snapshotDir,
          createdAt: typeof m.createdAt === "string" ? m.createdAt : "",
          reason: typeof m.reason === "string" ? m.reason : "manual",
          fileCount: Array.isArray(m.files) ? m.files.length : 0,
        });
      } catch { /* skip unreadable manifest dir */ }
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
  }

  /** Prunes oldest managed T6 manifest snapshots beyond `maxKeep` (defaults to 7) so daily auto-backups stay bounded. */
  public pruneManifestBackups(maxKeep = 7): number {
    const keep = Math.max(1, Math.floor(maxKeep));
    const list = this.listManifestBackups();
    if (list.length <= keep) return 0;
    let deleted = 0;
    for (const entry of list.slice(keep)) {
      try {
        fs.rmSync(entry.snapshotDir, { recursive: true, force: true });
        deleted += 1;
      } catch { /* ignore concurrent cleanup */ }
    }
    if (deleted > 0) {
      this.db.appendAuditEvent({
        eventType: "db.manifest_backups_pruned",
        actor: "system",
        dataClass: "public",
        payload: { deleted, kept: keep },
      });
    }
    return deleted;
  }

  /** Resolves a managed manifest snapshot name or path strictly inside `backupsDir` (prevents path traversal). */
  public resolveManagedManifestBackup(nameOrPath: string): string {
    const raw = nameOrPath.trim();
    if (!raw) throw new Error("Manifest backup name or snapshotDir is required.");
    const root = path.resolve(this.db.backupsDir);
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    if (!candidate.startsWith(`${root}${path.sep}`)) {
      throw new Error("Manifest backup path must be inside managed backups directory.");
    }
    return candidate;
  }

  /**
   * R02: Post-restore T5 revocation enforcement & derived-index reconciliation for SQLite-only restores
   * (`POST /api/backups/restore`), ensuring forgotten rules/facts never resurrect from restored SQLite tables.
   */
  public reconcileAfterSqliteRestore(): {
    scrubbedFiles: number; scrubbedSnapshots: number; rebuiltIndexCount: number;
    scrubbedAuditEvents: number; tombstonedTraceBlobs: number; orphanedTracesAfterRestore: number;
  } {
    clearToolReplays(this.db.dataDir);
    this.onBeforeDatabaseSwap?.();
    this.workSessions?.bumpOwnerGeneration();
    this.db.reloadStateFromDisk({ preserveLocalDeviceIdentity: true });
    this.db.setState("restore_paused", "true");
    const scrubbed = this.cognitiveIndex.vault.enforceRevocationsOnDisk();
    const revocations = this.cognitiveIndex.vault.readRevocations();
    this.scrubWorkState(revocations.map((t) => t.itemId), true);
    const auditTokens = new Set<string>();
    for (const tomb of revocations) {
      if (tomb.itemId && !tomb.itemId.startsWith("source:")) auditTokens.add(tomb.itemId);
      for (const ref of tomb.sourceRefs) {
        if (!ref.startsWith("session:")) {
          auditTokens.add(ref);
          this.db.deleteLearningEventsBySourceRef(ref);
        }
      }
    }
    const tokensArr = Array.from(auditTokens).filter((s) => s.length >= 3);
    const scrubbedAuditEvents = tokensArr.length > 0
      ? this.db.compactAuditLogForForget((record, rawLine) => {
          if (record.eventType === "cognition.forgotten_t5") return false;
          return tokensArr.some((tok) => rawLine.includes(tok));
        }).removedCount
      : 0;
    const traceReconciled = this.traceStore
      ? this.traceStore.mergeAndEnforceTombstonesAfterRestore({
          mainDb: this.db,
          preRestoreTombstones: this.traceStore.readTombstonesFromDisk(),
          revocationTombstones: revocations,
        })
      : { mergedTombstones: 0, tombstonedBlobs: 0, deletedBlobFiles: 0, deletedRunFiles: 0, scrubbedExportLines: 0, orphanedTraces: 0 };
    const rebuilt = this.cognitiveIndex.rebuildFromScratch();
    this.cognitiveIndex.backfillMessages({ reset: true, batchSize: 1000 });
    this.onArtifactsRestored?.({ restoreKind: "sqlite_only" });
    return {
      scrubbedFiles: scrubbed.scrubbedFiles,
      scrubbedSnapshots: scrubbed.scrubbedSnapshots,
      rebuiltIndexCount: rebuilt.synced,
      scrubbedAuditEvents,
      tombstonedTraceBlobs: traceReconciled.tombstonedBlobs,
      orphanedTracesAfterRestore: traceReconciled.orphanedTraces,
    };
  }
}
