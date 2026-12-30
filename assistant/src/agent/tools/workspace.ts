import { isUtf8 } from "node:buffer";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ToolHandler } from "../../kernel/tool_gateway.ts";
import { DEFAULT_TRUST_PROFILE, type TrustProfile } from "../core/permission_policy.ts";

export interface WorkspaceConfig {
  workspaceDir: string; snapshotsDir: string;
  maxFileBytes?: number; maxTotalBytes?: number; maxSnapshotBytes?: number;
}

const mimeTypes: Record<string, string> = {
  ".md": "text/markdown", ".txt": "text/plain", ".json": "application/json", ".ts": "text/typescript", ".tsx": "text/typescript",
  ".js": "text/javascript", ".jsx": "text/javascript", ".py": "text/x-python", ".swift": "text/x-swift", ".html": "text/html",
  ".css": "text/css", ".csv": "text/csv", ".tsv": "text/tab-separated-values", ".yaml": "application/yaml", ".yml": "application/yaml",
  ".xml": "application/xml", ".svg": "image/svg+xml", ".sh": "text/x-shellscript", ".sql": "application/sql",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf",
};

/** Hardened workspace sandbox: blocks traversal, symlinks (every segment), hardlinks, enforces quotas & reversible snapshots. */
export class ReversibleWorkspace {
  public readonly workspaceDir: string;
  public readonly snapshotsDir: string;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxSnapshotBytes: number;
  private readonly inspectCache = new Map<string, {
    mtimeNs: bigint;
    ctimeNs: bigint;
    size: bigint;
    ino: bigint;
    dev: bigint;
    mimeType: string;
    isText: boolean;
    isImage: boolean;
    contentHash: string | null;
  }>();

  constructor(config: WorkspaceConfig) {
    fs.mkdirSync(config.workspaceDir, { recursive: true });
    fs.mkdirSync(config.snapshotsDir, { recursive: true });
    this.workspaceDir = fs.realpathSync(config.workspaceDir);
    this.snapshotsDir = fs.realpathSync(config.snapshotsDir);
    this.maxFileBytes = config.maxFileBytes ?? 2 * 1024 * 1024;
    this.maxTotalBytes = config.maxTotalBytes ?? 50 * 1024 * 1024;
    this.maxSnapshotBytes = config.maxSnapshotBytes ?? 25 * 1024 * 1024;
  }

  public resolveSafePath(relativePath: string, options: { allowRoot?: boolean } = {}): string {
    if (typeof relativePath !== "string" || relativePath.includes("\0")) throw new Error("Invalid workspace path.");
    const trimmed = relativePath.trim();
    if (!trimmed || trimmed === "." || (options.allowRoot && (trimmed === "/" || trimmed === "./"))) {
      if (options.allowRoot) return this.workspaceDir;
      throw new Error("Workspace file path cannot be empty.");
    }
    if (path.isAbsolute(trimmed)) throw new Error("Absolute paths are forbidden in workspace.");
    if (trimmed.split(path.sep).includes("..")) throw new Error("Path traversal ('..') is forbidden in workspace.");
    const normalized = path.normalize(trimmed);
    const segments = normalized.split(path.sep).filter(Boolean);
    if (segments.some((s) => s === ".." || s === ".")) throw new Error("Path traversal ('..') is forbidden in workspace.");

    // Walk every existing segment with lstat to reject symlinks and hardlinks anywhere in the path.
    let current = this.workspaceDir;
    for (const seg of segments) {
      current = path.join(current, seg);
      const st = fs.lstatSync(current, { throwIfNoEntry: false });
      if (st) {
        if (st.isSymbolicLink()) throw new Error(`Symbolic link access is forbidden in workspace: ${seg}`);
        if (st.isFile() && st.nlink > 1) throw new Error(`Hardlinked file access is forbidden in workspace: ${seg}`);
        const real = fs.realpathSync(current);
        if (real !== this.workspaceDir && !real.startsWith(`${this.workspaceDir}${path.sep}`)) throw new Error("Resolved path escapes authorized workspace root.");
      }
    }
    const candidate = path.resolve(this.workspaceDir, normalized);
    if (candidate !== this.workspaceDir && !candidate.startsWith(`${this.workspaceDir}${path.sep}`)) throw new Error("Target path escapes authorized workspace root.");
    return candidate;
  }

  public listFiles(subDir = "."): Array<{ path: string; sizeBytes: number; updatedAt: string }> {
    const startDir = this.resolveSafePath(subDir, { allowRoot: true });
    if (!fs.existsSync(startDir)) return [];
    const results: Array<{ path: string; sizeBytes: number; updatedAt: string }> = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(full);
        else if (st.isFile() && st.nlink === 1) results.push({ path: path.relative(this.workspaceDir, full), sizeBytes: st.size, updatedAt: st.mtime.toISOString() });
      }
    };
    walk(startDir);
    return results.sort((a, b) => a.path.localeCompare(b.path));
  }

  private checkedFile(relativePath: string) {
    const full = this.resolveSafePath(relativePath), stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected a regular, unlinked workspace file.");
    if (stat.size > this.maxFileBytes) throw new Error(`File exceeds maximum readable size (${this.maxFileBytes} bytes).`);
    return { full, stat };
  }

  /** Safely inspects path & lstat metadata WITHOUT throwing on files exceeding `maxFileBytes`, so callers can map >512 KiB cleanly to HTTP 413. */
  public statSafeFile(relativePath: string): { full: string; rel: string; stat: fs.BigIntStats } | null {
    const full = this.resolveSafePath(relativePath);
    const stat = fs.lstatSync(full, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
      throw new Error("Expected a regular, unlinked workspace file.");
    }
    return { full, rel: path.relative(this.workspaceDir, full), stat };
  }

  public validateGeneratedFile(relativePath: string) {
    const { full } = this.checkedFile(relativePath);
    if (this.computeDirSize(this.workspaceDir) > this.maxTotalBytes) throw new Error("Workspace disk quota exceeded.");
    fs.chmodSync(full, 0o600);
    this.inspectCache.delete(path.relative(this.workspaceDir, full));
  }

  public readFileBytes(relativePath: string) {
    const { full, stat } = this.checkedFile(relativePath);
    const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const current = fs.fstatSync(fd);
      if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size) {
        throw new Error("Workspace file changed while opening.");
      }
      const bytes = Buffer.alloc(current.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) throw new Error("Incomplete workspace file.");
        offset += count;
      }
      return bytes;
    } finally { fs.closeSync(fd); }
  }

  public inspectFile(relativePath: string, bytes?: Buffer) {
    const full = this.resolveSafePath(relativePath);
    const stat = fs.lstatSync(full, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Expected a regular, unlinked workspace file.");
    const sizeBytes = Number(stat.size);
    if (sizeBytes > this.maxFileBytes) throw new Error(`File exceeds maximum readable size (${this.maxFileBytes} bytes).`);
    const rel = path.relative(this.workspaceDir, full);
    const inodeKey = `${stat.dev.toString()}:${stat.ino.toString()}`;
    const updatedAt = new Date(Number(stat.mtimeMs)).toISOString();

    if (!bytes) {
      const cached = this.inspectCache.get(rel);
      if (
        cached
        && cached.mtimeNs === stat.mtimeNs
        && cached.ctimeNs === stat.ctimeNs
        && cached.size === stat.size
        && cached.ino === stat.ino
        && cached.dev === stat.dev
      ) {
        return {
          path: rel,
          basename: path.basename(full),
          sizeBytes,
          updatedAt,
          mimeType: cached.mimeType,
          isText: cached.isText,
          isImage: cached.isImage,
          snapshotsCount: this.listSnapshots(rel).length,
          contentHash: cached.contentHash,
          inodeKey,
        };
      }
    }

    const mimeType = mimeTypes[path.extname(full).toLowerCase()] ?? "application/octet-stream";
    const isImage = mimeType.startsWith("image/") && mimeType !== "image/svg+xml";
    const data = bytes ?? (sizeBytes <= 512 * 1024 ? this.readFileBytes(rel) : undefined);
    let isText = !isImage && mimeType !== "application/pdf";
    if (mimeType === "application/octet-stream") {
      const checkBytes = data ?? this.readFileBytes(rel);
      isText = !checkBytes.includes(0) && isUtf8(checkBytes);
    }
    const contentHash = data ? crypto.createHash("sha256").update(data).digest("hex") : null;
    this.inspectCache.set(rel, {
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      size: stat.size,
      ino: stat.ino,
      dev: stat.dev,
      mimeType,
      isText,
      isImage,
      contentHash,
    });
    return {
      path: rel,
      basename: path.basename(full),
      sizeBytes,
      updatedAt,
      mimeType,
      isText,
      isImage,
      snapshotsCount: this.listSnapshots(rel).length,
      contentHash,
      inodeKey,
    };
  }

  public writeConflictCopy(relativePath: string, content: string): { path: string; sizeBytes: number } {
    const ext = path.extname(relativePath);
    const stem = ext ? relativePath.slice(0, -ext.length) : relativePath;
    const conflictRel = `${stem}.conflict.${Date.now()}${ext || ".txt"}`;
    const written = this.writeFile(conflictRel, content);
    return { path: written.path, sizeBytes: written.sizeBytes };
  }

  public listFilesDetailed(subDir = ".") {
    return this.listFiles(subDir).filter((file) => file.sizeBytes <= this.maxFileBytes)
      .map((file) => this.inspectFile(file.path)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public readFile(relativePath: string): { path: string; content: string; sizeBytes: number } {
    const full = this.resolveSafePath(relativePath);
    if (!fs.existsSync(full)) throw new Error(`Workspace file not found: ${relativePath}`);
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1) throw new Error(`Refusing to read non-regular or linked file: ${relativePath}`);
    if (st.size > this.maxFileBytes) throw new Error(`File exceeds maximum readable size (${this.maxFileBytes} bytes).`);
    return { path: path.relative(this.workspaceDir, full), content: fs.readFileSync(full, "utf8"), sizeBytes: st.size };
  }

  public writeFile(relativePath: string, content: string): { path: string; sizeBytes: number; snapshotId: string | null } {
    const full = this.resolveSafePath(relativePath);
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > this.maxFileBytes) throw new Error(`File size (${bytes} bytes) exceeds workspace per-file limit (${this.maxFileBytes} bytes).`);
    const existingBytes = fs.existsSync(full) ? fs.lstatSync(full).size : 0;
    if (this.computeDirSize(this.workspaceDir) - existingBytes + bytes > this.maxTotalBytes) throw new Error(`Workspace disk quota (${this.maxTotalBytes} bytes) exceeded.`);

    const rel = path.relative(this.workspaceDir, full);
    const snapshotId = fs.existsSync(full) ? this.saveSnapshot(rel, full) : null;
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const realParent = fs.realpathSync(path.dirname(full));
    if (realParent !== this.workspaceDir && !realParent.startsWith(`${this.workspaceDir}${path.sep}`)) throw new Error("Parent directory escaped workspace root.");
    const tmp = `${full}.tmp.${crypto.randomUUID().slice(0, 8)}`;
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, full);
    this.inspectCache.delete(rel);
    return { path: rel, sizeBytes: bytes, snapshotId };
  }

  /** Exclusively creates a new workspace file (`O_CREAT | O_EXCL | O_NOFOLLOW`); throws EEXIST if created concurrently. */
  public writeFileExclusiveNew(relativePath: string, content: string, maxBytes: number): { path: string; sizeBytes: number } {
    const full = this.resolveSafePath(relativePath);
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > maxBytes || bytes > this.maxFileBytes) {
      throw new Error(`File size (${bytes} bytes) exceeds limit.`);
    }
    if (this.computeDirSize(this.workspaceDir) + bytes > this.maxTotalBytes) {
      throw new Error(`Workspace disk quota (${this.maxTotalBytes} bytes) exceeded.`);
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const realParent = fs.realpathSync(path.dirname(full));
    if (realParent !== this.workspaceDir && !realParent.startsWith(`${this.workspaceDir}${path.sep}`)) {
      throw new Error("Parent directory escaped workspace root.");
    }
    const fd = fs.openSync(
      full,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const rel = path.relative(this.workspaceDir, full);
    this.inspectCache.delete(rel);
    return { path: rel, sizeBytes: bytes };
  }

  /**
   * Optimistically writes an existing workspace file with hash verification, re-checking
   * inode/size/mtimeNs + contentHash immediately before atomic rename so concurrent external
   * edits cannot be silently clobbered.
   */
  public writeFileWithHashCheck(
    relativePath: string,
    content: string,
    expectedHash: string,
    maxBytes: number,
  ):
    | { ok: true; path: string; sizeBytes: number; snapshotId: string | null }
    | { ok: false; reason: "deleted" | "too_large_readonly" }
    | { ok: false; reason: "conflict"; diskHash: string; diskContent: string; conflictPath: string } {
    const first = this.statSafeFile(relativePath);
    if (!first) return { ok: false, reason: "deleted" };
    if (Number(first.stat.size) > maxBytes) return { ok: false, reason: "too_large_readonly" };

    // Snapshot-free verification path: reads ONLY the target file stat/bytes and computes SHA-256 directly
    // (never calling inspectFile / listSnapshots / readdirSync) so ZERO unrelated disk I/O happens before renameSync.
    const readVerified = () => {
      const st = this.statSafeFile(relativePath);
      if (!st) return { status: "deleted" as const };
      if (Number(st.stat.size) > maxBytes) return { status: "too_large_readonly" as const };
      const raw = this.readFileBytes(relativePath);
      if (raw.length > maxBytes) return { status: "too_large_readonly" as const };
      const mimeType = mimeTypes[path.extname(st.full).toLowerCase()] ?? "application/octet-stream";
      const isImage = mimeType.startsWith("image/") && mimeType !== "image/svg+xml";
      let isText = !isImage && mimeType !== "application/pdf";
      if (mimeType === "application/octet-stream") {
        isText = !raw.includes(0) && isUtf8(raw);
      }
      if (!isText) return { status: "too_large_readonly" as const };
      const contentHash = crypto.createHash("sha256").update(raw).digest("hex");
      return { status: "ok" as const, stat: st.stat, full: st.full, rel: st.rel, raw, contentHash };
    };

    const before = readVerified();
    if (before.status === "deleted") return { ok: false, reason: "deleted" };
    if (before.status === "too_large_readonly") return { ok: false, reason: "too_large_readonly" };
    if (before.contentHash !== expectedHash) {
      const copy = this.writeConflictCopy(relativePath, content);
      return {
        ok: false,
        reason: "conflict",
        diskHash: before.contentHash,
        diskContent: new TextDecoder().decode(before.raw),
        conflictPath: copy.path,
      };
    }

    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > maxBytes || bytes > this.maxFileBytes) {
      throw new Error(`File size (${bytes} bytes) exceeds workspace per-file limit.`);
    }
    if (this.computeDirSize(this.workspaceDir) - before.raw.length + bytes > this.maxTotalBytes) {
      throw new Error(`Workspace disk quota (${this.maxTotalBytes} bytes) exceeded.`);
    }

    const tmp = `${before.full}.tmp.${crypto.randomUUID()}`;
    let preparedSnap: { snapName: string; fullPath: string } | null = null;
    const cleanupUnused = () => {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* best-effort */ }
      if (preparedSnap) {
        try { if (fs.existsSync(preparedSnap.fullPath)) fs.unlinkSync(preparedSnap.fullPath); } catch { /* best-effort */ }
      }
    };
    let committed = false;
    let snapshotId: string | null = null;
    try {
      fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
      // Prepare pre-edit snapshot from verified `before.raw` BEFORE the final snapshot-free disk recheck
      // so ZERO snapshot directory scans or file copies execute between `recheck` and atomic `fs.renameSync`.
      preparedSnap = this.prepareSnapshotFromBuffer(before.rel, before.raw);
      const recheck = readVerified();
      if (recheck.status === "deleted") {
        cleanupUnused();
        return { ok: false, reason: "deleted" };
      }
      if (recheck.status === "too_large_readonly") {
        cleanupUnused();
        return { ok: false, reason: "too_large_readonly" };
      }
      const statChanged = recheck.stat.ino !== before.stat.ino
        || recheck.stat.size !== before.stat.size
        || recheck.stat.mtimeNs !== before.stat.mtimeNs;
      if (statChanged || recheck.contentHash !== expectedHash) {
        cleanupUnused();
        const copy = this.writeConflictCopy(relativePath, content);
        return {
          ok: false,
          reason: "conflict",
          diskHash: recheck.contentHash,
          diskContent: new TextDecoder().decode(recheck.raw),
          conflictPath: copy.path,
        };
      }
      fs.renameSync(tmp, before.full);
      committed = true;
      snapshotId = preparedSnap.snapName;
      preparedSnap = null;
    } catch (err) {
      if (!committed) cleanupUnused();
      throw err;
    }
    // Post-commit maintenance (cache invalidation & quota pruning) must never fail a committed atomic rename.
    this.inspectCache.delete(before.rel);
    try {
      this.enforceSnapshotQuota();
    } catch { /* post-commit maintenance failure must not report a committed write as failed */ }
    return { ok: true, path: before.rel, sizeBytes: bytes, snapshotId };
  }

  public deleteFile(relativePath: string, options: { privacyPurge?: boolean } = {}) {
    const full = this.resolveSafePath(relativePath), rel = path.relative(this.workspaceDir, full);
    if (!fs.existsSync(full)) return { path: rel, deleted: false, snapshotsPurged: false, snapshotId: null as string | null };
    this.inspectCache.delete(rel);
    if (options.privacyPurge) {
      const snapDir = this.snapshotDirFor(rel);
      if (fs.existsSync(snapDir)) fs.rmSync(snapDir, { recursive: true, force: true });
      fs.unlinkSync(full);
      return { path: rel, deleted: true, snapshotsPurged: true, snapshotId: null as string | null };
    }
    const snapshotId = this.saveSnapshot(rel, full);
    fs.unlinkSync(full);
    return { path: rel, deleted: true, snapshotsPurged: false, snapshotId };
  }

  public undoLatest(relativePath: string): { path: string; restoredFrom: string } {
    const full = this.resolveSafePath(relativePath), rel = path.relative(this.workspaceDir, full);
    const snapDir = this.snapshotDirFor(rel);
    const snaps = this.listSnapshots(rel);
    if (!snaps.length) throw new Error(`No reversible snapshot found for: ${rel}`);
    const latest = snaps[0]!, snapPath = path.join(snapDir, latest);
    const snap = fs.lstatSync(snapPath);
    if (!snap.isFile() || snap.nlink !== 1 || snap.size > this.maxFileBytes) throw new Error("Invalid workspace snapshot.");
    const existing = fs.lstatSync(full, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error("Invalid workspace restore target.");
    if (this.computeDirSize(this.workspaceDir) - (existing?.size ?? 0) + snap.size > this.maxTotalBytes) throw new Error("Workspace disk quota exceeded.");
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const tmp = `${full}.tmp.${crypto.randomUUID()}`;
    fs.copyFileSync(snapPath, tmp, fs.constants.COPYFILE_EXCL);
    try { fs.renameSync(tmp, full); } finally { fs.rmSync(tmp, { force: true }); }
    fs.unlinkSync(snapPath);
    this.inspectCache.delete(rel);
    return { path: rel, restoredFrom: latest };
  }

  public listSnapshots(relativePath: string): string[] {
    const snapDir = this.snapshotDirFor(path.relative(this.workspaceDir, this.resolveSafePath(relativePath)));
    return fs.existsSync(snapDir) ? fs.readdirSync(snapDir).filter((f) => f.endsWith(".snap")).sort().reverse() : [];
  }

  private snapshotDirFor(relPath: string): string {
    return path.join(this.snapshotsDir, crypto.createHash("sha256").update(relPath).digest("hex").slice(0, 24));
  }

  private prepareSnapshotFromBuffer(relPath: string, raw: Buffer): { snapName: string; fullPath: string } {
    const snapDir = this.snapshotDirFor(relPath);
    fs.mkdirSync(snapDir, { recursive: true });
    // Snapshot names sort newest-first even for multiple writes in one millisecond.
    const last = Number.parseInt(this.listSnapshots(relPath)[0] ?? "0", 10) || 0;
    const snapName = `${Math.max(Date.now(), last + 1)}-${crypto.randomUUID().slice(0, 6)}.snap`;
    const fullPath = path.join(snapDir, snapName);
    try {
      fs.writeFileSync(fullPath, raw);
    } catch (err) {
      // Remove any truncated/partial `.snap` artifact created before ENOSPC or I/O failure.
      try { if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath); } catch { /* best-effort */ }
      throw err;
    }
    return { snapName, fullPath };
  }

  private saveSnapshot(relPath: string, sourceFullPath: string): string {
    const snapDir = this.snapshotDirFor(relPath);
    fs.mkdirSync(snapDir, { recursive: true });
    // Snapshot names sort newest-first even for multiple writes in one millisecond.
    const last = Number.parseInt(this.listSnapshots(relPath)[0] ?? "0", 10) || 0;
    const snapName = `${Math.max(Date.now(), last + 1)}-${crypto.randomUUID().slice(0, 6)}.snap`;
    fs.copyFileSync(sourceFullPath, path.join(snapDir, snapName));
    this.enforceSnapshotQuota();
    return snapName;
  }

  private enforceSnapshotQuota(): void {
    const snaps: Array<{ path: string; size: number; mtimeMs: number }> = [];
    let total = 0;
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) { const st = fs.statSync(full); total += st.size; snaps.push({ path: full, size: st.size, mtimeMs: st.mtimeMs }); }
      }
    };
    walk(this.snapshotsDir);
    if (total <= this.maxSnapshotBytes) return;
    for (const s of snaps.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (total <= this.maxSnapshotBytes) break;
      try { fs.unlinkSync(s.path); total -= s.size; } catch { /* already deleted */ }
    }
  }

  private computeDirSize(dir: string): number {
    if (!fs.existsSync(dir)) return 0;
    let total = 0;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name), st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      total += st.isDirectory() ? this.computeDirSize(full) : st.isFile() ? st.size : 0;
    }
    return total;
  }
}

export function createWorkspaceTools(
  workspace: ReversibleWorkspace,
  options?: { getTrustProfile?: () => TrustProfile },
): ToolHandler[] {
  const isPrivateCanonical = (rel: string): boolean => rel.split(/[\\/]+/).filter(Boolean)[0]?.toLowerCase() === "private";
  const dcOf = (rawPath: string, allowRoot = false): "restricted" | "personal" => {
    try {
      const resolved = workspace.resolveSafePath(rawPath, { allowRoot });
      return isPrivateCanonical(path.relative(workspace.workspaceDir, resolved)) ? "restricted" : "personal";
    } catch {
      const normalized = path.normalize(rawPath.trim()).replace(/^[\\/]+/, "");
      return isPrivateCanonical(normalized) ? "restricted" : "personal";
    }
  };
  return [
    {
      descriptor: {
        name: "workspace_read",
        description: "只读访问助理专属安全工作区：action=read 读取 UTF-8 文本文件（图片或二进制文件将返回元信息而不输出乱码），action=list 列出文件列表（dir 省略或传 \".\" / \"/\" 均列出工作区根目录，禁止越界与符号链接）。",
        parameters: { type: "object", properties: { action: { type: "string", enum: ["read", "list"] }, path: { type: "string", minLength: 1, maxLength: 240 }, dir: { type: "string" } }, additionalProperties: false },
        defaultPermission: "auto_allow", sideEffect: false, egressTarget: "local", resultDataClass: "personal",
      },
      async execute(args) {
        const action = typeof args.action === "string" ? args.action : (typeof args.path === "string" && args.path.trim() ? "read" : "list");
        if (action === "list") {
          const rawDir = typeof args.dir === "string" ? args.dir.trim() : ".";
          const dir = !rawDir || rawDir === "/" || rawDir === "./" ? "." : rawDir;
          return { output: { files: workspace.listFiles(dir) }, dataClass: dcOf(dir, true) };
        }
        if (typeof args.path !== "string" || !args.path.trim()) throw new Error("`path` is required for workspace_read(action=read).");
        const inspected = workspace.inspectFile(args.path);
        if (!inspected.isText) {
          return {
            output: {
              path: inspected.path,
              binary: true,
              isImage: inspected.isImage,
              mimeType: inspected.mimeType,
              sizeBytes: inspected.sizeBytes,
              note: inspected.isImage
                ? "该文件是二进制图片，不支持纯文本读取。请直接使用网页正文/快照信息，或将路径交给支持图像分析的后台任务处理。"
                : "该文件是二进制文件，不支持纯文本读取。",
            },
            dataClass: isPrivateCanonical(inspected.path) ? "restricted" : "personal",
          };
        }
        const out = workspace.readFile(args.path);
        return { output: out, dataClass: isPrivateCanonical(out.path) ? "restricted" : "personal" };
      },
    },
    {
      descriptor: {
        name: "workspace_write",
        description: "修改助理安全工作区（覆写/删除前自动保存可撤销快照）：action=write 写入，delete 删除（支持 privacyPurge），undo 恢复。",
        parameters: { type: "object", properties: { action: { type: "string", enum: ["write", "delete", "undo"] }, path: { type: "string", minLength: 1, maxLength: 240 }, content: { type: "string" }, privacyPurge: { type: "boolean" } }, required: ["path"], additionalProperties: false },
        defaultPermission: "scoped", sideEffect: true, egressTarget: "local", resultDataClass: "personal",
      },
      checkScope(args) {
        const action = typeof args.action === "string" ? args.action : "write";
        if (action === "delete") {
          return { allowed: false, escalateToApproval: true, reason: "删除工作区文件属于删除类操作，需单次审批确认。" };
        }
        const profile = options?.getTrustProfile ? options.getTrustProfile() : DEFAULT_TRUST_PROFILE;
        if (profile === "strict") {
          return { allowed: false, escalateToApproval: true, reason: "当前权限档位为严格模式（strict），写入工作区需单次审批确认。" };
        }
        return { allowed: true };
      },
      async execute(args) {
        const action = typeof args.action === "string" ? args.action : "write", rel = String(args.path);
        if (action === "delete") {
          const out = workspace.deleteFile(rel, { privacyPurge: args.privacyPurge === true });
          return { output: out, dataClass: isPrivateCanonical(out.path) ? "restricted" : "personal" };
        }
        if (action === "undo") {
          const out = workspace.undoLatest(rel);
          return { output: out, dataClass: isPrivateCanonical(out.path) ? "restricted" : "personal" };
        }
        if (typeof args.content !== "string") throw new Error("`content` is required for workspace_write(action=write).");
        const out = workspace.writeFile(rel, args.content);
        return { output: out, dataClass: isPrivateCanonical(out.path) ? "restricted" : "personal" };
      },
    },
  ];
}
