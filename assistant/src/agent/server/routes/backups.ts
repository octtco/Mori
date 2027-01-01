import fs from "node:fs";
import path from "node:path";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { readJson } from "../http/body.ts";
import { json, err } from "../http/response.ts";
import { withRestorePause } from "../http/restore.ts";

const keys = [
  "backupService", "cognitiveIndex", "forgetAndBackup", "personaMemory", "runtime",
  "segmentedContext", "lorebook", "sideChatState", "db", "workSessions",
] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

export const backupsRoutes = [
  route("GET", "/api/backups", (_ctx, deps) => {
    return json({ backups: deps.backupService.listBackups() });
  }),

  route("POST", "/api/backups", async ({ req }, deps) => {
    const b = req.headers.get("content-length") === "0" ? {} : await readJson<{ reason?: string }>(req).catch(() => ({ reason: "manual" }));
    return json({ backup: deps.backupService.createBackup(b.reason || "manual"), backups: deps.backupService.listBackups() }, 201);
  }),

  route("POST", "/api/backups/verify", async ({ req }, deps) => {
    const b = await readJson<{ filename?: string }>(req);
    return b.filename ? json({ filename: b.filename, verification: deps.backupService.verifyBackup(deps.backupService.resolveManagedBackup(b.filename)) }) : err("`filename` is required.");
  }),

  route("POST", "/api/backups/restore", async ({ req }, deps) => {
    const b = await readJson<{ filename?: string }>(req);
    if (!b.filename) return err("`filename` is required.");
    let backupPath: string;
    try {
      backupPath = deps.backupService.resolveManagedBackup(b.filename);
      if (!fs.lstatSync(backupPath, { throwIfNoEntry: false })?.isFile()) return err("Backup file not found.");
    } catch (e) { return err(e instanceof Error ? e.message : String(e), 400); }
    const preflight = () => {
      const verification = deps.backupService.verifyBackup(backupPath);
      if (!verification.ok) return err("Cannot restore invalid backup: " + (verification.error ?? verification.integrity), 400);
    };
    return withRestorePause(deps, () => {
      deps.lorebook?.markRestoreSwapped();
      deps.sideChatState?.markRestoreSwapped();
      deps.personaMemory?.markRestoreSwapped();
      const result = deps.backupService.restoreFromBackup(backupPath);
      // R02: Enforce T5 revocations, rebuild derived cognitive_index, and reload in-memory caches after SQLite restore!
      const reconciled = deps.forgetAndBackup
        ? deps.forgetAndBackup.reconcileAfterSqliteRestore()
        : (() => {
            deps.segmentedContext?.clearAllStateForSqliteOnlyRestore("sqlite_only_restore_reset");
            if (!deps.cognitiveIndex) return null;
            const s = deps.cognitiveIndex.vault.enforceRevocationsOnDisk();
            const r = deps.cognitiveIndex.rebuildFromScratch();
            return { scrubbedFiles: s.scrubbedFiles, scrubbedSnapshots: s.scrubbedSnapshots, rebuiltIndexCount: r.synced };
          })();
      deps.runtime.emit({ type: "system.status", status: { restorePaused: true, restoredFrom: b.filename } });
      return json({ result, reconciled, backups: deps.backupService.listBackups() });
    }, preflight);
  }),

  route("GET", "/api/backups/manifest", (_ctx, deps) => {
    if (!deps.forgetAndBackup) return null;
    return json({ snapshots: deps.forgetAndBackup.listManifestBackups() });
  }),

  route("POST", "/api/backups/manifest", async ({ req }, deps) => {
    if (!deps.forgetAndBackup) return null;
    const b = req.headers.get("content-length") === "0" ? {} : await readJson<{ reason?: string }>(req).catch(() => ({ reason: "manual" }));
    return json({ snapshot: deps.forgetAndBackup.createManifestBackup(b.reason || "manual") }, 201);
  }),

  route("POST", "/api/backups/manifest/restore", async ({ req }, deps) => {
    if (!deps.forgetAndBackup) return null;
    const b = await readJson<{ snapshotDir?: string; name?: string }>(req);
    const rawTarget = (b.snapshotDir ?? b.name ?? "").trim();
    if (!rawTarget) return err("`snapshotDir` or `name` is required.");
    let resolvedDir: string;
    try { resolvedDir = deps.forgetAndBackup.resolveManagedManifestBackup(rawTarget); }
    catch (e) { return err(e instanceof Error ? e.message : String(e), 400); }
    const backups = deps.forgetAndBackup;
    return withRestorePause(deps, () => {
      const result = backups.restoreFromManifestBackup(resolvedDir);
      deps.runtime.emit({ type: "system.status", status: { restorePaused: true, restoredFrom: path.basename(resolvedDir) } });
      return json({ result, snapshots: backups.listManifestBackups() }, result.ok ? 200 : 400);
    });
  }),
];
