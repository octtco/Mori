import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { ObjectLinkRecord, ObjectRegistryRecord, RailUserPrefRecord, RegisteredObjectKind } from "../../types.ts";

export interface WorkspaceFileScanInput {
  path: string;
  basename: string;
  contentHash?: string | null;
  inodeKey?: string | null;
}

type RowObj = Record<string, unknown>;
const str = (v: unknown, fb = "") => (v == null ? fb : String(v));
const opt = (v: unknown) => (v == null ? null : String(v));
const nowIso = () => new Date().toISOString();

/**
 * Phase 1.5 Stable Object Registry, Object Links & Durable Right-Rail User Preferences.
 *
 * Workspace files receive a stable `object_id` (`obj_<16hex>`) matched across renames/moves by:
 *   1) exact `current_path` match
 *   2) missing old path + matching APFS/POSIX `inode_key` (`dev:ino`)
 *   3) missing old path + unique matching non-empty `content_hash`
 * so pinned files in `AlcorRecents` survive Finder/Obsidian renames without losing pin state!
 */
export class ObjectRegistryService {
  constructor(private readonly db: KernelDatabase) {}

  private mapObject(r: RowObj): ObjectRegistryRecord {
    return {
      objectId: str(r.object_id),
      kind: str(r.kind) as RegisteredObjectKind,
      stableKey: str(r.stable_key),
      currentPath: opt(r.current_path),
      inodeKey: opt(r.inode_key),
      contentHash: opt(r.content_hash),
      title: str(r.title),
      updatedAt: str(r.updated_at),
    };
  }

  private mapPref(r: RowObj): RailUserPrefRecord {
    return {
      objectId: str(r.object_id),
      pinned: Number(r.pinned) === 1,
      pinOrder: Number(r.pin_order ?? 0),
      hidden: Number(r.hidden) === 1,
      lastVisitedAt: opt(r.last_visited_at),
      updatedAt: str(r.updated_at),
    };
  }

  public getObject(objectId: string): ObjectRegistryRecord | null {
    const r = this.db.raw.query<RowObj, [string]>("SELECT * FROM object_registry WHERE object_id = ?").get(objectId);
    return r ? this.mapObject(r) : null;
  }

  public listObjects(kind?: RegisteredObjectKind): ObjectRegistryRecord[] {
    const rows = kind
      ? this.db.raw.query<RowObj, [string]>("SELECT * FROM object_registry WHERE kind = ? ORDER BY updated_at DESC").all(kind)
      : this.db.raw.query<RowObj, []>("SELECT * FROM object_registry ORDER BY updated_at DESC").all();
    return rows.map((r) => this.mapObject(r));
  }

  /** Ensures a deterministic/stable object row for non-file entities (memory, rule, wiki, side_chat, work, artifact) or files. */
  public ensureObject(params: {
    objectId?: string;
    kind: RegisteredObjectKind;
    stableKey: string;
    currentPath?: string | null;
    inodeKey?: string | null;
    contentHash?: string | null;
    title?: string;
  }): ObjectRegistryRecord {
    const now = nowIso();
    const existing = params.objectId
      ? this.getObject(params.objectId)
      : this.findByKindAndKey(params.kind, params.stableKey);

    if (existing) {
      const nextCurrentPath = params.currentPath !== undefined && params.currentPath !== null
        ? params.currentPath
        : existing.currentPath;
      const nextInodeKey = params.inodeKey !== undefined && params.inodeKey !== null
        ? params.inodeKey
        : existing.inodeKey;
      const nextContentHash = params.contentHash !== undefined && params.contentHash !== null
        ? params.contentHash
        : existing.contentHash;
      const nextTitle = params.title && params.title !== "" ? params.title : existing.title;
      const unchanged = existing.stableKey === params.stableKey
        && existing.currentPath === nextCurrentPath
        && existing.inodeKey === nextInodeKey
        && existing.contentHash === nextContentHash
        && existing.title === nextTitle;
      if (unchanged) {
        return existing;
      }
      this.db.raw.query(
        "UPDATE object_registry SET stable_key = ?, current_path = ?, inode_key = ?, content_hash = ?, title = ?, updated_at = ? WHERE object_id = ?"
      ).run(
        params.stableKey,
        nextCurrentPath,
        nextInodeKey,
        nextContentHash,
        nextTitle,
        now,
        existing.objectId,
      );
      return {
        ...existing,
        stableKey: params.stableKey,
        currentPath: nextCurrentPath,
        inodeKey: nextInodeKey,
        contentHash: nextContentHash,
        title: nextTitle,
        updatedAt: now,
      };
    }

    const objectId = params.objectId?.trim() || (params.kind === "file"
      ? `obj_${randomUUID().replace(/-/g, "").slice(0, 16)}`
      : `${params.kind}:${params.stableKey}`);
    this.db.raw.query(
      "INSERT INTO object_registry (object_id, kind, stable_key, current_path, inode_key, content_hash, title, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      objectId,
      params.kind,
      params.stableKey,
      params.currentPath ?? null,
      params.inodeKey ?? null,
      params.contentHash ?? null,
      params.title ?? (params.currentPath ? path.basename(params.currentPath) : params.stableKey),
      now,
    );
    return this.getObject(objectId)!;
  }

  private findByKindAndKey(kind: RegisteredObjectKind, stableKey: string): ObjectRegistryRecord | null {
    const r = this.db.raw.query<RowObj, [string, string, string]>(
      "SELECT * FROM object_registry WHERE kind = ? AND (stable_key = ? OR current_path = ?) LIMIT 1"
    ).get(kind, stableKey, stableKey);
    return r ? this.mapObject(r) : null;
  }

  /**
   * Reconciles current workspace files against `object_registry` inside one short SQLite transaction:
   * detects renamed/moved files by `inode_key` first, then unique `content_hash`, preserving `object_id` & pins!
   */
  public reconcileWorkspaceFiles(files: readonly WorkspaceFileScanInput[]): Map<string, ObjectRegistryRecord> {
    const now = nowIso();
    const result = new Map<string, ObjectRegistryRecord>();
    const existingFiles = this.listObjects("file");
    const presentPaths = new Set(files.map((f) => f.path));

    const byPath = new Map<string, ObjectRegistryRecord>();
    const missingByInode = new Map<string, ObjectRegistryRecord>();
    const missingByHash = new Map<string, ObjectRegistryRecord[]>();

    for (const rec of existingFiles) {
      if (rec.currentPath) byPath.set(rec.currentPath, rec);
      if (rec.currentPath && !presentPaths.has(rec.currentPath)) {
        if (rec.inodeKey) missingByInode.set(rec.inodeKey, rec);
        if (rec.contentHash) {
          const arr = missingByHash.get(rec.contentHash) ?? [];
          arr.push(rec);
          missingByHash.set(rec.contentHash, arr);
        }
      }
    }

    const claimedIds = new Set<string>();
    const toUpdate: Array<{ objectId: string; file: WorkspaceFileScanInput; prev: ObjectRegistryRecord }> = [];
    const toInsert: Array<{ objectId: string; file: WorkspaceFileScanInput }> = [];

    for (const file of files) {
      let matched: ObjectRegistryRecord | undefined = byPath.get(file.path);

      if (!matched && file.inodeKey) {
        const byInode = missingByInode.get(file.inodeKey);
        if (byInode && !claimedIds.has(byInode.objectId)) matched = byInode;
      }

      if (!matched && file.contentHash) {
        const candidates = (missingByHash.get(file.contentHash) ?? []).filter((c) => !claimedIds.has(c.objectId));
        if (candidates.length === 1) matched = candidates[0];
      }

      const nextInode = file.inodeKey ?? null;
      const nextHash = file.contentHash ?? null;

      if (matched) {
        claimedIds.add(matched.objectId);
        const unchanged = matched.stableKey === file.path
          && matched.currentPath === file.path
          && (matched.inodeKey ?? null) === nextInode
          && (matched.contentHash ?? null) === nextHash
          && matched.title === file.basename;
        if (unchanged) {
          result.set(file.path, matched);
        } else {
          toUpdate.push({ objectId: matched.objectId, file, prev: matched });
        }
      } else {
        const objectId = `obj_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        toInsert.push({ objectId, file });
      }
    }

    // Zero SQLite writes (and zero write transactions) when every file matches its persisted metadata!
    if (toUpdate.length > 0 || toInsert.length > 0) {
      this.db.raw.transaction(() => {
        if (toUpdate.length > 0) {
          const updateStmt = this.db.raw.query(
            "UPDATE object_registry SET stable_key = ?, current_path = ?, inode_key = ?, content_hash = ?, title = ?, updated_at = ? WHERE object_id = ?",
          );
          for (const { objectId, file, prev } of toUpdate) {
            const nextInode = file.inodeKey ?? null;
            const nextHash = file.contentHash ?? null;
            updateStmt.run(file.path, file.path, nextInode, nextHash, file.basename, now, objectId);
            result.set(file.path, {
              ...prev,
              stableKey: file.path,
              currentPath: file.path,
              inodeKey: nextInode,
              contentHash: nextHash,
              title: file.basename,
              updatedAt: now,
            });
          }
        }
        if (toInsert.length > 0) {
          const insertStmt = this.db.raw.query(
            "INSERT INTO object_registry (object_id, kind, stable_key, current_path, inode_key, content_hash, title, updated_at) VALUES (?, 'file', ?, ?, ?, ?, ?, ?)",
          );
          for (const { objectId, file } of toInsert) {
            const nextInode = file.inodeKey ?? null;
            const nextHash = file.contentHash ?? null;
            insertStmt.run(objectId, file.path, file.path, nextInode, nextHash, file.basename, now);
            result.set(file.path, {
              objectId,
              kind: "file",
              stableKey: file.path,
              currentPath: file.path,
              inodeKey: nextInode,
              contentHash: nextHash,
              title: file.basename,
              updatedAt: now,
            });
          }
        }
      })();
    }

    return result;
  }

  public addLink(fromObjectId: string, toObjectId: string, relation: string): ObjectLinkRecord {
    const now = nowIso();
    this.db.raw.query(
      "INSERT OR IGNORE INTO object_links (from_object_id, to_object_id, relation, created_at) VALUES (?, ?, ?, ?)"
    ).run(fromObjectId, toObjectId, relation, now);
    return { fromObjectId, toObjectId, relation, createdAt: now };
  }

  public listLinks(objectId: string): ObjectLinkRecord[] {
    return this.db.raw.query<RowObj, [string, string]>(
      "SELECT * FROM object_links WHERE from_object_id = ? OR to_object_id = ? ORDER BY created_at DESC"
    ).all(objectId, objectId).map((r) => ({
      fromObjectId: str(r.from_object_id),
      toObjectId: str(r.to_object_id),
      relation: str(r.relation),
      createdAt: str(r.created_at),
    }));
  }

  public canAccessRail(input: { objectId?: string; kind?: RegisteredObjectKind; stableKey?: string }, v2: boolean) {
    const obj = (input.objectId && this.getObject(input.objectId)) || input;
    const id = obj.objectId?.startsWith("side:") ? obj.objectId.slice(5)
      : obj.kind === "side_chat" ? obj.stableKey?.replace(/^side:/, "") : undefined;
    if (!id) return obj.kind !== "side_chat";
    const session = this.db.getSession(id);
    return session?.channel === "web_sidechat" && (v2 || !resolveSideChatCapabilities(session).isLocalOnly);
  }

  public listRailPrefs(v2 = false): { prefs: RailUserPrefRecord[]; objects: ObjectRegistryRecord[] } {
    const prefs = this.db.raw.query<RowObj, []>(
      "SELECT * FROM rail_user_prefs ORDER BY pinned DESC, pin_order ASC, last_visited_at DESC, updated_at DESC"
    ).all().map((r) => this.mapPref(r));
    const objects = this.listObjects().filter(o => o.kind !== "side_chat" && !o.objectId.startsWith("side:") || this.canAccessRail(o, v2));
    const visible = new Set(objects.map(o => o.objectId));
    return { prefs: prefs.filter(p => visible.has(p.objectId)), objects };
  }

  public upsertRailPref(params: {
    objectId?: string;
    kind?: RegisteredObjectKind;
    stableKey?: string;
    currentPath?: string | null;
    title?: string;
    pinned?: boolean;
    hidden?: boolean;
    markVisited?: boolean;
  }, v2 = false): { pref: RailUserPrefRecord; object: ObjectRegistryRecord } {
    if (!this.canAccessRail(params, v2)) throw new Error("Side chat is not accessible.");
    const now = nowIso();
    let obj = params.objectId ? this.getObject(params.objectId) : null;
    if (!obj) {
      if (!params.kind || !params.stableKey) {
        throw new Error("Either an existing `objectId` or (`kind` + `stableKey`) is required.");
      }
      obj = this.ensureObject({
        objectId: params.objectId,
        kind: params.kind,
        stableKey: params.stableKey,
        currentPath: params.currentPath ?? (params.kind === "file" ? params.stableKey : null),
        title: params.title,
      });
    }

    const existingRow = this.db.raw.query<RowObj, [string]>("SELECT * FROM rail_user_prefs WHERE object_id = ?").get(obj.objectId);
    const existing = existingRow ? this.mapPref(existingRow) : null;

    const nextPinned = params.pinned !== undefined ? params.pinned : (existing?.pinned ?? false);
    const nextHidden = nextPinned ? false : (params.hidden !== undefined ? params.hidden : (existing?.hidden ?? false));
    let nextPinOrder = existing?.pinOrder ?? 0;
    if (nextPinned && !existing?.pinned) {
      const minOrder = this.db.raw.query<{ m: number | null }, []>("SELECT MIN(pin_order) AS m FROM rail_user_prefs WHERE pinned = 1").get()?.m ?? 0;
      nextPinOrder = minOrder - 1;
    }
    const nextVisited = params.markVisited ? now : (existing?.lastVisitedAt ?? null);

    this.db.raw.query(
      `INSERT INTO rail_user_prefs (object_id, pinned, pin_order, hidden, last_visited_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(object_id) DO UPDATE SET
         pinned = excluded.pinned,
         pin_order = excluded.pin_order,
         hidden = excluded.hidden,
         last_visited_at = excluded.last_visited_at,
         updated_at = excluded.updated_at`
    ).run(obj.objectId, nextPinned ? 1 : 0, nextPinOrder, nextHidden ? 1 : 0, nextVisited, now);

    const saved = this.mapPref(this.db.raw.query<RowObj, [string]>("SELECT * FROM rail_user_prefs WHERE object_id = ?").get(obj.objectId)!);
    return { pref: saved, object: obj };
  }
}
