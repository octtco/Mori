import type { DreamRunResult } from "../agent/orchestration/dreaming_service.ts";
import { redactSecretString } from "../agent/observability/redaction.ts";
import { cleanupExpiredToolReplays, cleanupExpiredToolSpills } from "../agent/observability/trace_store.ts";
import type { BootstrappedAssistant, BootstrapOverrides, MaintenanceTickReport } from "./types.ts";

const DAILY_DREAM_LOCAL_HOUR = 3;

export function getLatestDailyDreamSlotStart(nowDate: Date): Date {
  const todaySlot = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
    DAILY_DREAM_LOCAL_HOUR,
    0,
    0,
    0,
  );
  if (nowDate.getTime() >= todaySlot.getTime()) {
    return todaySlot;
  }
  return new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 1,
    DAILY_DREAM_LOCAL_HOUR,
    0,
    0,
    0,
  );
}

export function isDailyDreamDue(lastDreamAt: string | null, nowDate: Date): boolean {
  if (!lastDreamAt) return true;
  const lastDreamMs = Date.parse(lastDreamAt);
  if (!Number.isFinite(lastDreamMs)) return true;
  return lastDreamMs < getLatestDailyDreamSlotStart(nowDate).getTime();
}

type MaintenanceInputs = Pick<BootstrappedAssistant,
  "config" | "db" | "deviceNodeHub" | "forgetAndBackup" | "traceStore" | "selfEvolution" | "dreamingService" | "autoEvolutionRunner"
> & {
  overrides: Pick<BootstrapOverrides, "disableBackgroundTimers" | "disableAutoEvolution">;
  signal: AbortSignal;
};

export function createMaintenanceRunner({
  config, db, deviceNodeHub, forgetAndBackup, traceStore, selfEvolution, dreamingService, autoEvolutionRunner, overrides, signal,
}: MaintenanceInputs) {
  const DAILY_MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
  let activeDreamPromise: Promise<void> | null = null;
  let autoDreamInFlight = false;
  const runMaintenanceTick = (options: { now?: Date; force?: boolean } = {}): MaintenanceTickReport => {
    const nowDate = options.now ?? new Date();
    const nowMs = nowDate.getTime();
    const nowIsoStr = nowDate.toISOString();
    const report: MaintenanceTickReport = {
      backupCreated: false,
      backupsPruned: 0,
      traceGcRan: false,
      traceGcDeletedRuns: 0,
      traceGcDeletedBlobs: 0,
      traceGcDeletedRunFiles: 0,
      dreamTriggered: false,
      dreamRan: false,
      staleNodesReaped: 0,
    };
    if (signal.aborted) {
      report.skippedReason = "shutting_down";
      return report;
    }
    try {
      report.staleNodesReaped = deviceNodeHub.reapStaleNodes(nowDate).length;
    } catch {
      console.error("[personal-agent] DeviceNodeHub stale reaper failed during maintenance tick.");
    }
    if (!options.force && (db.getState("restore_paused") === "true" || db.getState("pause_all_background") === "true")) {
      report.skippedReason = "background_paused";
      return report;
    }

    const lastBackupAt = db.getState("last_auto_manifest_backup_at");
    const lastBackupMs = lastBackupAt ? Date.parse(lastBackupAt) : NaN;
    if (options.force || !Number.isFinite(lastBackupMs) || nowMs - lastBackupMs >= DAILY_MAINTENANCE_INTERVAL_MS) {
      try {
        forgetAndBackup.createManifestBackup("daily_auto");
        report.backupCreated = true;
        report.backupsPruned = forgetAndBackup.pruneManifestBackups(Math.max(3, config.maxBackups));
        db.setState("last_auto_manifest_backup_at", nowIsoStr);
      } catch {
        console.error("[personal-agent] Daily automatic manifest backup failed.");
      }
    }

    const lastGcAt = db.getState("last_auto_trace_gc_at");
    const lastGcMs = lastGcAt ? Date.parse(lastGcAt) : NaN;
    if (options.force || !Number.isFinite(lastGcMs) || nowMs - lastGcMs >= DAILY_MAINTENANCE_INTERVAL_MS) {
      try {
        const gc = traceStore.runGc({ now: nowDate, traceRetentionDays: 30, acpRetentionDays: 7, dryRun: false });
        report.traceGcRan = true;
        report.traceGcDeletedRuns = gc.deletedRuns;
        report.traceGcDeletedBlobs = gc.deletedBlobs;
        report.traceGcDeletedRunFiles = gc.deletedRunFiles;
        db.setState("last_auto_trace_gc_at", nowIsoStr);
      } catch {
        console.error("[personal-agent] Daily automatic trace GC failed.");
      }
    }

    try {
      const spillCleanup = cleanupExpiredToolSpills(config.dataDir, 7 * 86_400_000, { nowMs });
      report.expiredSpillsDeleted = spillCleanup.deletedFiles;
      report.expiredSpillsReclaimedBytes = spillCleanup.reclaimedBytes;
      report.expiredReplaysDeleted = cleanupExpiredToolReplays(config.dataDir, 7 * 86_400_000, { nowMs }).deletedFiles;
    } catch (err) {
      console.error(`[personal-agent] Expired tool file cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // A2: Proactively enforce 7-day / max-10 retention pruning for parked `needs_attention` evolution worktrees.
    try {
      selfEvolution.pruneNeedsAttentionRetention({ now: nowDate });
    } catch (err) {
      console.error(`[personal-agent] Self-evolution needs_attention retention prune failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const lastDreamAt = db.getState("last_auto_dream_at");
    const dreamDue = options.force === true || isDailyDreamDue(lastDreamAt, nowDate);
    if (dreamDue && !autoDreamInFlight) {
      autoDreamInFlight = true;
      report.dreamTriggered = true;
      let dreamTask: Promise<DreamRunResult>;
      try {
        dreamTask = dreamingService.runDream({ force: options.force === true, now: nowDate });
      } catch (err) {
        autoDreamInFlight = false;
        report.dreamTriggered = false;
        const message = redactSecretString(err instanceof Error ? err.message : String(err)).value.slice(0, 500);
        if (!signal.aborted) {
          try {
            db.setState("last_auto_dream_error", JSON.stringify({ at: nowIsoStr, error: message }));
          } catch {
            // Ignore state write error if database is closing.
          }
          console.error("[personal-agent] Daily automatic dreaming failed.");
        }
        return report;
      }

      const settledDream = dreamTask
        .then((res) => {
          if (signal.aborted) return res;
          if (res.ran) {
            report.dreamRan = true;
            try {
              db.setState("last_auto_dream_at", nowIsoStr);
              if (db.getState("last_auto_dream_error") !== null) {
                db.deleteState("last_auto_dream_error");
              }
            } catch {
              // Ignore state write error if database closed during shutdown.
            }
            if (!overrides.disableBackgroundTimers && !overrides.disableAutoEvolution && res.report && res.report.evolutionProposals.length > 0) {
              void autoEvolutionRunner.processDreamReport(res.report).catch((error) => {
                if (!signal.aborted) console.error(`[personal-agent] Auto-evolution runner failed: ${error instanceof Error ? error.message : String(error)}`);
              });
            }
          }
          return res;
        })
        .catch((err) => {
          if (!signal.aborted) {
            const message = redactSecretString(err instanceof Error ? err.message : String(err)).value.slice(0, 500);
            try {
              db.setState("last_auto_dream_error", JSON.stringify({ at: nowIsoStr, error: message }));
            } catch {
              // Ignore state write error if database closed during shutdown.
            }
            console.error("[personal-agent] Daily automatic dreaming failed.");
          }
          return null;
        })
        .finally(() => {
          autoDreamInFlight = false;
        });

      let tracked: Promise<void> | null = null;
      tracked = settledDream
        .then(() => undefined)
        .finally(() => {
          if (activeDreamPromise === tracked) activeDreamPromise = null;
        });
      activeDreamPromise = tracked;
      report.dreamTask = settledDream;
    }

    return report;
  };

  return { runMaintenanceTick, getActiveDream: () => activeDreamPromise };
}
