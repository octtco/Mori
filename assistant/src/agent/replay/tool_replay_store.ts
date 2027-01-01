import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import type { ChannelDataScope, PersistedToolTraceEntry, StoredDataClass } from "../../types.ts";

export const VALID_REPLAY_ID = /^rpl_[a-f0-9]{16}$/;
const MANAGED_FILE = /^(rpl_[a-f0-9]{16})\.(?:txt|meta\.json)(?:\.[a-f0-9-]+\.tmp)?$/;
const TTL_MS = 7 * 86_400_000;

interface ReplayBinding {
  sessionId: string;
  messageId: string;
  callId: string;
  toolName: string;
  dataClass: StoredDataClass;
}

interface ReplayMeta extends ReplayBinding {
  replayId: string;
  outputChars: number;
  createdAt: string;
}

// Bind the handle to both provenance and bytes, including same-length corruption.
function replayKey(meta: Omit<ReplayMeta, "replayId">, text: string): string {
  const header = [meta.sessionId, meta.messageId, meta.callId, meta.toolName, meta.dataClass, meta.outputChars, meta.createdAt];
  return "rpl_" + createHash("sha256").update(JSON.stringify(header)).update(text).digest("hex").slice(0, 16);
}

function directory(dataDir: string, create = false): string | undefined {
  const dir = path.join(fs.realpathSync(dataDir), "tool_replay");
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || fs.realpathSync(dir) !== dir) throw new Error("Unsafe tool replay directory");
  if (create && (stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return dir;
}

function readFile(file: string, maxBytes: number): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error("Invalid replay file");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(fd));
  } finally {
    fs.closeSync(fd);
  }
}

function publish(file: string, contents: string): void {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, contents, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function writeToolReplay(dataDir: string, binding: ReplayBinding, text: string): string | undefined {
  if (!text || detectInlineSecretPattern([text])) return;
  const fields = { ...binding, outputChars: text.length, createdAt: new Date().toISOString() };
  const replayId = replayKey(fields, text);
  try {
    const dir = directory(dataDir, true)!;
    publish(path.join(dir, replayId + ".txt"), text);
    // Publish metadata last: a partial write can never become a replay hit.
    publish(path.join(dir, replayId + ".meta.json"), JSON.stringify({ replayId, ...fields }));
    return replayId;
  } catch {
    removeToolReplay(dataDir, replayId);
    return undefined;
  }
}

export function readToolReplay(
  dataDir: string, sessionId: string, messageId: string, trace: PersistedToolTraceEntry,
  dataClass: StoredDataClass, scope: ChannelDataScope,
): string | undefined {
  const id = trace.replayId;
  if (typeof id !== "string" || !VALID_REPLAY_ID.test(id)) return;
  try {
    const dir = directory(dataDir);
    if (!dir) return;
    const meta = JSON.parse(readFile(path.join(dir, id + ".meta.json"), 64 * 1024)) as ReplayMeta;
    if (meta.replayId !== id || meta.sessionId !== sessionId || meta.messageId !== messageId
      || meta.callId !== trace.callId || meta.toolName !== trace.toolName || meta.dataClass !== dataClass
      || (scope === "public_only" && meta.dataClass !== "public")
      || !Number.isSafeInteger(meta.outputChars) || meta.outputChars <= 0 || meta.outputChars !== trace.outputChars
      || !(Date.parse(meta.createdAt) > Date.now() - TTL_MS)) return;
    const text = readFile(path.join(dir, id + ".txt"), meta.outputChars * 3);
    if (text.length !== meta.outputChars || replayKey(meta, text) !== id || detectInlineSecretPattern([text])) return;
    return text;
  } catch {
    return undefined; // Local cache miss: the trace receipt remains authoritative.
  }
}

function removePair(dir: string, id: string): void {
  fs.rmSync(path.join(dir, id + ".meta.json"), { force: true });
  fs.rmSync(path.join(dir, id + ".txt"), { force: true });
}

export function removeToolReplay(dataDir: string, id: string): void {
  if (typeof id !== "string" || !VALID_REPLAY_ID.test(id)) return;
  try {
    const dir = directory(dataDir);
    if (dir) removePair(dir, id);
  } catch { /* Watermark and aborted turns remain usable; TTL reclaims leftovers. */ }
}

export function purgeToolReplays(dataDir: string, filter: {
  sessionIds?: ReadonlySet<string>; messageIds?: ReadonlySet<string>; matchTokens?: readonly string[];
}): void {
  const dir = directory(dataDir);
  if (!dir) return;
  const tokens = filter.matchTokens ?? [];
  const ids = new Set<string>();
  for (const name of fs.readdirSync(dir)) {
    const id = MANAGED_FILE.exec(name)?.[1];
    if (!id) continue;
    if (name.endsWith(".tmp")) fs.rmSync(path.join(dir, name), { force: true });
    else ids.add(id);
  }
  for (const id of ids) {
    let purge: boolean;
    try {
      const raw = readFile(path.join(dir, id + ".meta.json"), 64 * 1024);
      const meta = JSON.parse(raw) as ReplayMeta;
      purge = !meta.sessionId || !meta.messageId || !!filter.sessionIds?.has(meta.sessionId)
        || !!filter.messageIds?.has(meta.messageId) || tokens.some(token => raw.includes(token));
      if (!purge && tokens.length) {
        const text = readFile(path.join(dir, id + ".txt"), meta.outputChars * 3);
        purge = tokens.some(token => text.includes(token));
      }
    } catch {
      purge = true; // Cannot establish ownership of an orphan during erasure.
    }
    if (purge) removePair(dir, id);
  }
}

export function clearToolReplays(dataDir: string): void {
  fs.rmSync(path.join(dataDir, "tool_replay"), { recursive: true, force: true });
}

export function cleanupExpiredToolReplays(
  dataDir: string, maxAgeMs = TTL_MS, options: { nowMs?: number; dryRun?: boolean } = {},
) {
  const report = { scannedFiles: 0, deletedFiles: 0, reclaimedBytes: 0 };
  if (!fs.existsSync(dataDir)) return report;
  const dir = directory(dataDir);
  if (!dir) return report;
  const cutoff = (options.nowMs ?? Date.now()) - Math.max(0, maxAgeMs);
  const expired = new Set<string>();
  const files = [];
  for (const name of fs.readdirSync(dir)) {
    const id = MANAGED_FILE.exec(name)?.[1];
    if (!id) continue;
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    report.scannedFiles++;
    files.push({ id, file, size: stat.size });
    if (stat.mtimeMs <= cutoff) expired.add(id);
  }
  for (const { id, file, size } of files) {
    if (!expired.has(id)) continue;
    if (!options.dryRun) fs.rmSync(file, { force: true });
    report.deletedFiles++;
    report.reclaimedBytes += size;
  }
  return report;
}
