import fs from "node:fs";
import path from "node:path";
import type { ToolSpillCleanupReport } from "./trace_schema.ts";

export function addHoursIso(hours: number, base = Date.now()): string {
  return new Date(base + hours * 3_600_000).toISOString();
}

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
