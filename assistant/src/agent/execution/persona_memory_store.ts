import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import { parseSideChatSpec, validSideId } from "../cognition/side_chat_policy.ts";

export type PersonaMemoryDomain = "standard" | "local_only";
export type PersonaMemorySourceKind = "direct" | "group";
export type PersonaMemoryEntryKind =
  | "preference"
  | "casual_fact"
  | "relationship_style"
  | "relationship"
  | "commitment"
  | "shared_event"
  | "boundary";
export type PersonaMemorySensitivity = "secret_only" | "discreet_ok";

export interface PersonaMemorySource {
  sessionId: string;
  kind: PersonaMemorySourceKind;
  firstEligibleId: string;
  cursorId: string | null;
  bindingScope: string;
  forgetFloorId?: string;
  closed?: boolean;
}

export type PersonaMemoryPatch = { text?: string; excludeFromGroups?: boolean };

export interface PersonaMemoryEntry {
  entryId: string;
  excludeFromGroups?: boolean;
  userEdited?: boolean;
  source: string;
  refs: string[];
  batchRange: [string, string];
  kind: PersonaMemoryEntryKind;
  sensitivity: PersonaMemorySensitivity;
  text: string;
}

export interface PersonaMemoryDocument {
  version: 1;
  personaId: string;
  privacyMode: PersonaMemoryDomain;
  generation: string;
  revision: number;
  sources: PersonaMemorySource[];
  entries: PersonaMemoryEntry[];
  revokedSourceRefs?: string[];
}

export interface PersonaMemoryViewEntry {
  entryId: string;
  source: string;
  refs: string[];
  excludeFromGroups: boolean;
  userEdited: boolean;
  kind: PersonaMemoryEntryKind;
  sensitivity: PersonaMemorySensitivity;
  text: string;
}

export interface PersonaMemoryView {
  personaId: string;
  privacyMode: PersonaMemoryDomain;
  revision: number;
  versionToken: string;
  direct: PersonaMemoryViewEntry[];
  groups: PersonaMemoryViewEntry[];
}

export class PersonaMemoryCorruptError extends Error {
  constructor(message = "Persona memory file is corrupted or unsafe.") {
    super(message);
    this.name = "PersonaMemoryCorruptError";
  }
}

export class PersonaMemoryPreconditionError extends Error {
  constructor(message = "Persona memory version changed; refresh before changing.") {
    super(message);
    this.name = "PersonaMemoryPreconditionError";
  }
}

export class PersonaMemoryUnavailableError extends Error {
  constructor(message = "Persona memory is temporarily unavailable.") {
    super(message);
    this.name = "PersonaMemoryUnavailableError";
  }
}

export const PERSONA_MEMORY_LIMITS = Object.freeze({
  maxFileBytes: 65_536,
  maxTotalTextChars: 4_000,
  maxEntryChars: 160,
  maxEntries: 32,
  maxRefsPerEntry: 4,
  maxSources: 48,
});

const DOMAINS: readonly PersonaMemoryDomain[] = ["standard", "local_only"];
const SOURCE_KINDS = new Set<PersonaMemorySourceKind>(["direct", "group"]);
const ENTRY_KINDS = new Set<PersonaMemoryEntryKind>([
  "preference",
  "casual_fact",
  "relationship_style",
  "relationship",
  "commitment",
  "shared_event",
  "boundary",
]);
const DISCREET_KINDS = new Set<PersonaMemoryEntryKind>(["preference", "casual_fact", "relationship_style"]);
const SENSITIVITIES = new Set<PersonaMemorySensitivity>(["secret_only", "discreet_ok"]);
const SOURCE_KEYS = new Set(["sessionId", "kind", "firstEligibleId", "cursorId", "bindingScope", "forgetFloorId", "closed"]);
const ENTRY_KEYS = new Set(["entryId", "excludeFromGroups", "userEdited", "source", "refs", "batchRange", "kind", "sensitivity", "text"]);
const META_KEYS = new Set(["version", "personaId", "privacyMode", "generation", "revision", "sources", "revokedSourceRefs"]);
const TMP_FILE_RE = /^\.pm-tmp-[0-9a-f-]{36}$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

export function isPersonaMemoryDomain(value: unknown): value is PersonaMemoryDomain {
  return value === "standard" || value === "local_only";
}

export function isDiscreetAllowedKind(kind: PersonaMemoryEntryKind): boolean {
  return DISCREET_KINDS.has(kind);
}

function validIdToken(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 120 && !CONTROL_CHAR_RE.test(value) && !/\s/.test(value);
}

function containsSecret(text: string): boolean {
  return classifyLocalSensitivity(text).level === "secret" || detectInlineSecretPattern([text]);
}

function sanitizeEntryText(raw: string): string {
  const cleaned = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || CONTROL_CHAR_RE.test(cleaned)) throw new PersonaMemoryCorruptError("Invalid memory entry text.");
  const chars = Array.from(cleaned);
  if (chars.length > PERSONA_MEMORY_LIMITS.maxEntryChars) {
    throw new PersonaMemoryCorruptError("Memory entry exceeds length limit.");
  }
  if (containsSecret(cleaned)) throw new PersonaMemoryCorruptError("Memory entry contains sensitive credentials.");
  return cleaned;
}

function validateSource(raw: unknown): PersonaMemorySource {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PersonaMemoryCorruptError("Invalid source metadata.");
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).some((k) => !SOURCE_KEYS.has(k))) throw new PersonaMemoryCorruptError("Unknown source metadata key.");
  if (!validIdToken(obj.sessionId) || !SOURCE_KINDS.has(obj.kind as PersonaMemorySourceKind)) {
    throw new PersonaMemoryCorruptError("Invalid source identity.");
  }
  if (!validIdToken(obj.firstEligibleId)) throw new PersonaMemoryCorruptError("Invalid firstEligibleId.");
  if (obj.cursorId !== null && !validIdToken(obj.cursorId)) throw new PersonaMemoryCorruptError("Invalid cursorId.");
  if (typeof obj.bindingScope !== "string" || !/^[0-9a-f]{16,64}$/i.test(obj.bindingScope)) {
    throw new PersonaMemoryCorruptError("Invalid bindingScope.");
  }
  if (obj.forgetFloorId !== undefined && !validIdToken(obj.forgetFloorId)) {
    throw new PersonaMemoryCorruptError("Invalid forgetFloorId.");
  }
  if (obj.closed !== undefined && typeof obj.closed !== "boolean") {
    throw new PersonaMemoryCorruptError("Invalid closed flag.");
  }
  return {
    sessionId: obj.sessionId,
    kind: obj.kind as PersonaMemorySourceKind,
    firstEligibleId: obj.firstEligibleId,
    cursorId: obj.cursorId as string | null,
    bindingScope: obj.bindingScope,
    ...(obj.forgetFloorId ? { forgetFloorId: obj.forgetFloorId } : {}),
    ...(obj.closed ? { closed: true } : {}),
  };
}

const MAX_REVOKED = 200;
function fingerprint(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

function revocationKeys(entry: PersonaMemoryEntry): string[] {
  return [
    ...entry.refs.map((id) => fingerprint("ref", entry.source, id)),
    fingerprint("text", normalizeForDedup(entry.text) || entry.text),
  ];
}

function validateEntry(raw: unknown, legacySeed?: string): PersonaMemoryEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PersonaMemoryCorruptError("Invalid memory entry.");
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).some((k) => !ENTRY_KEYS.has(k))) throw new PersonaMemoryCorruptError("Unknown memory entry key.");
  if (!validIdToken(obj.source)) throw new PersonaMemoryCorruptError("Invalid entry source.");
  if (!Array.isArray(obj.refs) || obj.refs.length < 1 || obj.refs.length > PERSONA_MEMORY_LIMITS.maxRefsPerEntry
    || !obj.refs.every(validIdToken)) {
    throw new PersonaMemoryCorruptError("Invalid entry refs.");
  }
  if (!Array.isArray(obj.batchRange) || obj.batchRange.length !== 2 || !validIdToken(obj.batchRange[0]) || !validIdToken(obj.batchRange[1])) {
    throw new PersonaMemoryCorruptError("Invalid entry batchRange.");
  }
  if (!ENTRY_KINDS.has(obj.kind as PersonaMemoryEntryKind)) throw new PersonaMemoryCorruptError("Invalid entry kind.");
  if (!SENSITIVITIES.has(obj.sensitivity as PersonaMemorySensitivity)) throw new PersonaMemoryCorruptError("Invalid entry sensitivity.");
  const kind = obj.kind as PersonaMemoryEntryKind;
  const sensitivity: PersonaMemorySensitivity =
    obj.sensitivity === "discreet_ok" && isDiscreetAllowedKind(kind) ? "discreet_ok" : "secret_only";
  if (typeof obj.text !== "string") throw new PersonaMemoryCorruptError("Invalid entry text.");
  const text = sanitizeEntryText(obj.text);
  const entryId = obj.entryId === undefined ? "pme_" + fingerprint(legacySeed ?? randomUUID(), obj.source, obj.refs) : obj.entryId;
  if (typeof entryId !== "string" || !/^pme_[a-f0-9]{12,32}$/.test(entryId)
    || (obj.excludeFromGroups !== undefined && typeof obj.excludeFromGroups !== "boolean")
    || (obj.userEdited !== undefined && typeof obj.userEdited !== "boolean")) {
    throw new PersonaMemoryCorruptError("Invalid memory entry attributes.");
  }
  return {
    entryId,
    ...(obj.excludeFromGroups ? { excludeFromGroups: true } : {}),
    ...(obj.userEdited ? { userEdited: true } : {}),
    source: obj.source,
    refs: [...new Set(obj.refs)],
    batchRange: [obj.batchRange[0], obj.batchRange[1]],
    kind,
    sensitivity,
    text,
  };
}

export function parsePersonaMemoryMarkdown(
  raw: string,
  expectedPersonaId: string,
  expectedDomain: PersonaMemoryDomain,
): PersonaMemoryDocument {
  if (Buffer.byteLength(raw, "utf8") > PERSONA_MEMORY_LIMITS.maxFileBytes || raw.includes("\0")) {
    throw new PersonaMemoryCorruptError("Persona memory file exceeds size or safety limits.");
  }
  if (containsSecret(raw)) throw new PersonaMemoryCorruptError("Persona memory file contains sensitive credentials.");

  const normalized = raw.replace(/\r\n/g, "\n");
  const match = /^# Persona Memory\n\n```json\n([\s\S]*?)\n```\n\n## 私聊记忆\n([\s\S]*?)\n## 群聊记忆\n([\s\S]*)$/.exec(normalized);
  if (!match) throw new PersonaMemoryCorruptError("Malformed persona memory document structure.");

  let metaRaw: unknown;
  try { metaRaw = JSON.parse(match[1]!); }
  catch { throw new PersonaMemoryCorruptError("Malformed persona memory metadata JSON."); }
  if (!metaRaw || typeof metaRaw !== "object" || Array.isArray(metaRaw)) {
    throw new PersonaMemoryCorruptError("Invalid persona memory metadata object.");
  }
  const meta = metaRaw as Record<string, unknown>;
  if (Object.keys(meta).some((k) => !META_KEYS.has(k))) throw new PersonaMemoryCorruptError("Unknown metadata key.");
  if (meta.version !== 1 || meta.personaId !== expectedPersonaId || meta.privacyMode !== expectedDomain) {
    throw new PersonaMemoryCorruptError("Persona memory identity mismatch.");
  }
  if (!validIdToken(meta.generation) || typeof meta.revision !== "number" || !Number.isInteger(meta.revision) || meta.revision < 0) {
    throw new PersonaMemoryCorruptError("Invalid persona memory version metadata.");
  }
  if (!Array.isArray(meta.sources)) throw new PersonaMemoryCorruptError("Invalid persona memory sources list.");
  const sources = meta.sources.map(validateSource);
  const sourceMap = new Map<string, PersonaMemorySource>();
  for (const src of sources) {
    if (sourceMap.has(src.sessionId)) throw new PersonaMemoryCorruptError("Duplicate source sessionId.");
    sourceMap.set(src.sessionId, src);
  }

  const revoked = meta.revokedSourceRefs;
  if (revoked !== undefined && (!Array.isArray(revoked) || revoked.length > MAX_REVOKED
    || !revoked.every((key) => typeof key === "string" && /^[a-f0-9]{24}$/.test(key)))) {
    throw new PersonaMemoryCorruptError("Invalid revoked source references.");
  }
  const entryIds = new Set<string>();
  const parseSection = (sectionText: string, expectedKind: PersonaMemorySourceKind): PersonaMemoryEntry[] => {
    const out: PersonaMemoryEntry[] = [];
    for (const line of sectionText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!trimmed.startsWith("- ")) throw new PersonaMemoryCorruptError("Unexpected line in persona memory section.");
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed.slice(2)); }
      catch { throw new PersonaMemoryCorruptError("Malformed memory entry JSON."); }
      const seed = [expectedDomain, expectedPersonaId, meta.generation, expectedKind, out.length].join(":");
      const entry = validateEntry(parsed, seed);
      if (entryIds.has(entry.entryId)) throw new PersonaMemoryCorruptError("Duplicate entry ID.");
      entryIds.add(entry.entryId);
      const src = sourceMap.get(entry.source);
      if (!src || src.kind !== expectedKind) {
        throw new PersonaMemoryCorruptError("Memory entry source mismatch.");
      }
      out.push(entry);
    }
    return out;
  };

  const directEntries = parseSection(match[2]!, "direct");
  const groupEntries = parseSection(match[3]!, "group");
  const entries = [...directEntries, ...groupEntries];
  if (entries.length > PERSONA_MEMORY_LIMITS.maxEntries) {
    throw new PersonaMemoryCorruptError("Memory entry count exceeds cap.");
  }
  const totalChars = entries.reduce((sum, e) => sum + Array.from(e.text).length, 0);
  if (totalChars > PERSONA_MEMORY_LIMITS.maxTotalTextChars) {
    throw new PersonaMemoryCorruptError("Memory total text exceeds cap.");
  }

  return {
    version: 1,
    personaId: expectedPersonaId,
    privacyMode: expectedDomain,
    ...(revoked ? { revokedSourceRefs: revoked } : {}),
    generation: meta.generation,
    revision: meta.revision,
    sources,
    entries,
  };
}

export function formatPersonaMemoryMarkdown(doc: PersonaMemoryDocument): string {
  const sourceKindById = new Map(doc.sources.map((s) => [s.sessionId, s.kind]));
  const directLines = doc.entries
    .filter((e) => sourceKindById.get(e.source) === "direct")
    .map((e) => `- ${JSON.stringify(e)}`);
  const groupLines = doc.entries
    .filter((e) => sourceKindById.get(e.source) === "group")
    .map((e) => `- ${JSON.stringify(e)}`);
  const meta = {
    version: doc.version,
    personaId: doc.personaId,
    privacyMode: doc.privacyMode,
    generation: doc.generation,
    revision: doc.revision,
    sources: doc.sources,
    revokedSourceRefs: doc.revokedSourceRefs,
  };
  const raw = [
    "# Persona Memory",
    "",
    "```json",
    JSON.stringify(meta, null, 2),
    "```",
    "",
    "## 私聊记忆",
    ...directLines,
    "",
    "## 群聊记忆",
    ...groupLines,
    "",
  ].join("\n");
  if (Buffer.byteLength(raw, "utf8") > PERSONA_MEMORY_LIMITS.maxFileBytes) {
    throw new PersonaMemoryCorruptError("Serialized persona memory exceeds 64 KiB cap.");
  }
  if (containsSecret(raw)) throw new PersonaMemoryCorruptError("Serialized persona memory contains credentials.");
  return raw;
}

function normalizeForDedup(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function entryRetentionPriority(kind: PersonaMemoryEntryKind): number {
  switch (kind) {
    case "boundary":
    case "preference":
    case "relationship_style":
      return 3;
    case "commitment":
    case "relationship":
      return 2;
    case "casual_fact":
    case "shared_event":
      return 1;
  }
}

function enforceCaps(sources: PersonaMemorySource[], entries: PersonaMemoryEntry[]): {
  sources: PersonaMemorySource[];
  entries: PersonaMemoryEntry[];
} {
  // Deduplicate keeping the newest copy while preserving the STRICTEST sensitivity (never downgrade secret_only -> discreet_ok).
  const byKey = new Map<string, { entry: PersonaMemoryEntry; index: number }>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const key = `${entry.source}:${normalizeForDedup(entry.text)}`;
    const prev = byKey.get(key);
    const mergedSensitivity: PersonaMemorySensitivity =
      prev?.entry.sensitivity === "secret_only" || entry.sensitivity === "secret_only"
        ? "secret_only"
        : entry.sensitivity;
    const retained = prev?.entry.userEdited || prev?.entry.excludeFromGroups ? prev.entry : entry;
    byKey.set(key, { entry: {
      ...retained, entryId: prev?.entry.entryId ?? entry.entryId, sensitivity: mergedSensitivity,
    }, index: i });
  }
  const kept = Array.from(byKey.values())
    .sort((a, b) => a.index - b.index)
    .map((x) => x.entry);

  const totalChars = () => kept.reduce((n, e) => n + Array.from(e.text).length, 0);
  while (kept.length > PERSONA_MEMORY_LIMITS.maxEntries || totalChars() > PERSONA_MEMORY_LIMITS.maxTotalTextChars) {
    // Evict lowest-priority oldest entry first.
    const priority = (e: PersonaMemoryEntry) => e.userEdited || e.excludeFromGroups ? 4 : entryRetentionPriority(e.kind);
    let victimIdx = 0;
    let lowestPrio = priority(kept[0]!);
    for (let i = 1; i < kept.length; i += 1) {
      const p = priority(kept[i]!);
      if (p < lowestPrio) {
        lowestPrio = p;
        victimIdx = i;
      }
    }
    kept.splice(victimIdx, 1);
  }

  let nextSources = [...sources];
  if (nextSources.length > PERSONA_MEMORY_LIMITS.maxSources) {
    const referenced = new Set(kept.map((e) => e.source));
    // Never drop active sources that still hold a valid cursor; only prune closed sources with zero retained entries.
    const trimmed: PersonaMemorySource[] = [];
    let toDrop = nextSources.length - PERSONA_MEMORY_LIMITS.maxSources;
    for (const src of nextSources) {
      if (toDrop > 0 && src.closed && !referenced.has(src.sessionId)) {
        toDrop -= 1;
        continue;
      }
      trimmed.push(src);
    }
    nextSources = trimmed;
  }

  return { sources: nextSources, entries: kept };
}

export class PersonaMemoryStore {
  private restoring = false;
  private restoreSwapped = false;

  constructor(private readonly db: KernelDatabase) {
    this.recoverInterruptedRestoreAndTmpFiles();
  }

  private rootDir(create: boolean): string | null {
    const dataReal = fs.realpathSync(this.db.dataDir);
    const dir = path.join(dataReal, "persona_memory");
    if (!fs.existsSync(dir)) {
      if (!create) return null;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir) {
      throw new PersonaMemoryCorruptError("Unsafe persona_memory root directory.");
    }
    if (create) this.ensureGitignore(dir);
    return dir;
  }

  private domainDir(domain: PersonaMemoryDomain, create: boolean): string | null {
    const root = this.rootDir(create);
    if (!root) return null;
    const dir = path.join(root, domain);
    if (!fs.existsSync(dir)) {
      if (!create) return null;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir) {
      throw new PersonaMemoryCorruptError("Unsafe persona_memory domain directory.");
    }
    return dir;
  }

  private ensureGitignore(root: string): void {
    const file = path.join(root, ".gitignore");
    if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file) {
        throw new PersonaMemoryCorruptError("Unsafe persona_memory .gitignore file.");
      }
      const text = fs.readFileSync(file, "utf8");
      if (text.trim() !== "*") throw new PersonaMemoryCorruptError("Tampered persona_memory .gitignore file.");
      return;
    }
    try {
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      try {
        fs.writeFileSync(fd, "*\n", "utf8");
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      this.syncDir(root);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }

  private syncDir(dir: string): void {
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }

  private filePath(domain: PersonaMemoryDomain, personaId: string, createDir: boolean): string | null {
    if (!validSideId(personaId)) throw new PersonaMemoryCorruptError("Invalid persona id.");
    const dir = this.domainDir(domain, createDir);
    return dir ? path.join(dir, `${personaId}.md`) : null;
  }

  private restoringMarkerPath(createRoot: boolean): string | null {
    const root = this.rootDir(createRoot);
    return root ? path.join(root, ".restoring") : null;
  }

  private recoverInterruptedRestoreAndTmpFiles(): void {
    try {
      const root = this.rootDir(false);
      if (!root) return;
      const marker = path.join(root, ".restoring");
      if (fs.existsSync(marker)) {
        this.clearAllDerivedFilesSync();
        fs.rmSync(marker, { force: true });
        this.syncDir(root);
      }
      for (const domain of DOMAINS) {
        const dir = this.domainDir(domain, false);
        if (!dir) continue;
        for (const entry of fs.readdirSync(dir)) {
          if (TMP_FILE_RE.test(entry)) {
            fs.rmSync(path.join(dir, entry), { force: true });
          }
        }
      }
    } catch {
      // Fail-closed on subsequent operations if directory itself was tampered with.
    }
  }

  private readRestoringMarkerState(): "none" | "pre_swap" | "swapped" {
    const marker = this.restoringMarkerPath(false);
    if (!marker || !fs.existsSync(marker)) return "none";
    const stat = fs.lstatSync(marker);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      throw new PersonaMemoryCorruptError("Unsafe persona_memory restore marker.");
    }
    const content = fs.readFileSync(marker, "utf8").trim();
    return content.startsWith("swapped:") ? "swapped" : "pre_swap";
  }

  private writeRestoringMarker(state: "pre_swap" | "swapped"): void {
    const marker = this.restoringMarkerPath(true)!;
    const dir = path.dirname(marker);
    const tmp = path.join(dir, `.pm-tmp-${randomUUID()}`);
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      try {
        fs.writeFileSync(fd, `${state}:${new Date().toISOString()}`, "utf8");
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, marker);
      this.syncDir(dir);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  public isRestoring(): boolean {
    if (this.restoring) return true;
    return this.readRestoringMarkerState() !== "none";
  }

  public beginRestore(): void {
    // Never downgrade an already post-swap frozen restore marker (prevents consecutive pre-swap failure from unlocking stale memory!).
    const diskState = this.readRestoringMarkerState();
    if (this.restoreSwapped || diskState === "swapped") {
      this.restoring = true;
      this.restoreSwapped = true;
      return;
    }
    this.writeRestoringMarker("pre_swap");
    this.restoring = true;
    this.restoreSwapped = false;
  }

  public markRestoreSwapped(): void {
    this.writeRestoringMarker("swapped");
    this.restoring = true;
    this.restoreSwapped = true;
  }

  public finishRestore(clearDerived: boolean): void {
    if (clearDerived) {
      this.clearAllDerivedFilesSync();
      const marker = this.restoringMarkerPath(false);
      if (marker && fs.existsSync(marker)) {
        fs.rmSync(marker, { force: true });
        this.syncDir(path.dirname(marker));
      }
      this.restoring = false;
      this.restoreSwapped = false;
      return;
    }
    // If database was already swapped (in memory or on disk), keep .restoring fail-closed until a clean clear succeeds!
    if (this.restoreSwapped || this.readRestoringMarkerState() === "swapped") {
      this.restoring = true;
      this.restoreSwapped = true;
      return;
    }
    const marker = this.restoringMarkerPath(false);
    if (marker && fs.existsSync(marker)) {
      fs.rmSync(marker, { force: true });
      this.syncDir(path.dirname(marker));
    }
    this.restoring = false;
  }

  private clearAllDerivedFilesSync(): void {
    const root = this.rootDir(false);
    if (!root) return;
    for (const domain of DOMAINS) {
      const dir = this.domainDir(domain, false);
      if (!dir) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (entry.endsWith(".md") || TMP_FILE_RE.test(entry)) {
          fs.rmSync(path.join(dir, entry), { force: true });
        }
      }
      this.syncDir(dir);
    }
  }

  public computeVersionToken(domain: PersonaMemoryDomain, personaId: string, doc: PersonaMemoryDocument | null): string {
    const basis = doc ? `${domain}:${personaId}:${doc.generation}:${doc.revision}` : `empty:${domain}:${personaId}:0`;
    return createHash("sha256").update(basis).digest("hex").slice(0, 24);
  }

  public read(domain: PersonaMemoryDomain, personaId: string): PersonaMemoryDocument | null {
    if (this.isRestoring()) throw new PersonaMemoryUnavailableError();
    const file = this.filePath(domain, personaId, false);
    if (!file) return null;
    let fd: number;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new PersonaMemoryCorruptError("Unable to safely open persona memory file.");
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > PERSONA_MEMORY_LIMITS.maxFileBytes || fs.realpathSync(file) !== file) {
        throw new PersonaMemoryCorruptError("Unsafe persona memory file.");
      }
      const raw = fs.readFileSync(fd, "utf8");
      return parsePersonaMemoryMarkdown(raw, personaId, domain);
    } finally { fs.closeSync(fd); }
  }

  private writeAtomic(doc: PersonaMemoryDocument): void {
    const raw = formatPersonaMemoryMarkdown(doc);
    // Re-parse before writing to guarantee canonical round-trip validity.
    parsePersonaMemoryMarkdown(raw, doc.personaId, doc.privacyMode);
    const file = this.filePath(doc.privacyMode, doc.personaId, true)!;
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.pm-tmp-${randomUUID()}`);
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      try {
        fs.writeFileSync(fd, raw, "utf8");
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      this.syncDir(dir);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  public getView(domain: PersonaMemoryDomain, personaId: string): PersonaMemoryView {
    const doc = this.read(domain, personaId);
    return this.viewFor(domain, personaId, doc);
  }

  private viewFor(domain: PersonaMemoryDomain, personaId: string, doc: PersonaMemoryDocument | null): PersonaMemoryView {
    const versionToken = this.computeVersionToken(domain, personaId, doc);
    if (!doc) {
      return { personaId, privacyMode: domain, revision: 0, versionToken, direct: [], groups: [] };
    }
    const kindBySource = new Map(doc.sources.map((s) => [s.sessionId, s.kind]));
    const liveSessionCache = new Map<string, boolean>();
    const isSourceAlive = (sid: string): boolean => {
      const cached = liveSessionCache.get(sid);
      if (cached !== undefined) return cached;
      const session = this.db.getSession(sid);
      const spec = session && parseSideChatSpec(session).spec;
      const alive = spec?.privacyMode === domain
        && (spec.personaId === personaId || spec.participantPersonaIds?.includes(personaId) === true);
      liveSessionCache.set(sid, alive);
      return alive;
    };
    const direct: PersonaMemoryViewEntry[] = [];
    const groups: PersonaMemoryViewEntry[] = [];
    for (const entry of doc.entries) {
      if (!isSourceAlive(entry.source)) continue;
      const { entryId, source, refs, kind, sensitivity, text, excludeFromGroups = false, userEdited = false } = entry;
      const viewItem = { entryId, source, refs, kind, sensitivity, text, excludeFromGroups, userEdited };
      if (kindBySource.get(entry.source) === "group") groups.push(viewItem);
      else direct.push(viewItem);
    }
    return { personaId, privacyMode: domain, revision: doc.revision, versionToken, direct, groups };
  }

  public registerSource(
    domain: PersonaMemoryDomain,
    personaId: string,
    input: { sessionId: string; kind: PersonaMemorySourceKind; firstEligibleId: string; bindingScope: string },
  ): PersonaMemoryDocument | null {
    if (this.isRestoring()) return null;
    let existing: PersonaMemoryDocument | null;
    try { existing = this.read(domain, personaId); }
    catch (err) {
      if (err instanceof PersonaMemoryCorruptError) return null;
      throw err;
    }
    const prevSources = existing?.sources ?? [];
    const current = prevSources.find((s) => s.sessionId === input.sessionId);
    if (current && !current.closed && current.bindingScope === input.bindingScope) {
      return existing;
    }
    // If bindingScope changed for the same session, drop old entries from the previous endpoint!
    const scopeChanged = Boolean(current && current.bindingScope !== input.bindingScope);
    const prevEntries = scopeChanged
      ? (existing?.entries ?? []).filter((e) => e.source !== input.sessionId)
      : (existing?.entries ?? []);
    const filtered = prevSources.filter((s) => s.sessionId !== input.sessionId);
    const nextSource: PersonaMemorySource = {
      sessionId: input.sessionId,
      kind: input.kind,
      firstEligibleId: input.firstEligibleId,
      cursorId: null,
      bindingScope: input.bindingScope,
    };
    const capped = enforceCaps([...filtered, nextSource], prevEntries);
    const next: PersonaMemoryDocument = {
      version: 1,
      personaId,
      privacyMode: domain,
      revokedSourceRefs: existing?.revokedSourceRefs,
      generation: scopeChanged ? randomUUID() : (existing?.generation ?? randomUUID()),
      revision: (existing?.revision ?? 0) + 1,
      sources: capped.sources,
      entries: capped.entries,
    };
    this.writeAtomic(next);
    return next;
  }

  public commitDistillation(params: {
    domain: PersonaMemoryDomain;
    personaId: string;
    sessionId: string;
    expectedGeneration: string;
    expectedCursorId: string | null;
    expectedBindingScope: string;
    nextCursorId: string;
    newEntries: Omit<PersonaMemoryEntry, "entryId" | "excludeFromGroups" | "userEdited">[];
    validateBeforeCommit?: () => boolean;
  }): { committed: boolean; reason?: string } {
    if (this.isRestoring()) return { committed: false, reason: "restoring" };
    if (params.validateBeforeCommit && !params.validateBeforeCommit()) {
      return { committed: false, reason: "stale_context" };
    }
    const doc = this.read(params.domain, params.personaId);
    if (!doc) return { committed: false, reason: "missing_doc" };
    if (doc.generation !== params.expectedGeneration) return { committed: false, reason: "generation_mismatch" };
    const srcIdx = doc.sources.findIndex((s) => s.sessionId === params.sessionId && !s.closed);
    if (srcIdx < 0) return { committed: false, reason: "missing_source" };
    const src = doc.sources[srcIdx]!;
    if (src.bindingScope !== params.expectedBindingScope) return { committed: false, reason: "binding_scope_mismatch" };
    if (src.cursorId !== params.expectedCursorId) return { committed: false, reason: "cursor_mismatch" };

    const revoked = new Set(doc.revokedSourceRefs);
    const validatedEntries = params.newEntries.map((raw) => {
      if (raw.source !== params.sessionId) throw new PersonaMemoryCorruptError("Unexpected distillation source.");
      return validateEntry(raw);
    }).filter((entry) => !revocationKeys(entry).some((key) => revoked.has(key)));
    const nextSources = doc.sources.map((s, idx) => idx === srcIdx ? { ...s, cursorId: params.nextCursorId } : s);
    const capped = enforceCaps(nextSources, [...doc.entries, ...validatedEntries]);
    const next: PersonaMemoryDocument = {
      ...doc,
      revision: doc.revision + 1,
      sources: capped.sources,
      entries: capped.entries,
    };
    this.writeAtomic(next);
    return { committed: true };
  }

  public patchEntry(personaId: string, domain: PersonaMemoryDomain, entryId: string, patch: PersonaMemoryPatch, expectedVersionToken: string) {
    return this.changeEntry(personaId, domain, entryId, patch, expectedVersionToken);
  }

  public deleteEntry(personaId: string, domain: PersonaMemoryDomain, entryId: string, expectedVersionToken: string) {
    return this.changeEntry(personaId, domain, entryId, null, expectedVersionToken);
  }

  private changeEntry(personaId: string, domain: PersonaMemoryDomain, id: string, patch: PersonaMemoryPatch | null, token: string) {
    const doc = this.read(domain, personaId);
    if (!doc) return null;
    if (this.computeVersionToken(domain, personaId, doc) !== token) throw new PersonaMemoryPreconditionError();
    const entry = doc.entries.find((e) => e.entryId === id);
    if (!entry) return null;
    const revoked = new Set(doc.revokedSourceRefs);
    if (!patch || patch.text !== undefined || patch.excludeFromGroups) {
      for (const key of revocationKeys(entry)) {
        revoked.delete(key);
        revoked.add(key);
      }
    }
    if (patch) {
      if (patch.text !== undefined) {
        try { entry.text = sanitizeEntryText(patch.text); }
        catch { throw new RangeError("Invalid correction."); }
        entry.userEdited = true;
      }
      if (patch.excludeFromGroups !== undefined) entry.excludeFromGroups = patch.excludeFromGroups;
      if (doc.entries.reduce((n, e) => n + Array.from(e.text).length, 0) > PERSONA_MEMORY_LIMITS.maxTotalTextChars) {
        throw new RangeError("Total text exceeds limit.");
      }
    } else {
      doc.entries = doc.entries.filter((e) => e !== entry);
    }
    doc.revokedSourceRefs = [...revoked].slice(-MAX_REVOKED);
    doc.generation = randomUUID();
    doc.revision++;
    this.writeAtomic(doc);
    return this.viewFor(domain, personaId, doc);
  }

  public clearDomain(
    domain: PersonaMemoryDomain,
    personaId: string,
    expectedVersionToken?: string,
  ): { cleared: true; privacyMode: PersonaMemoryDomain; versionToken: string } {
    if (this.isRestoring()) throw new PersonaMemoryUnavailableError();
    let prev: PersonaMemoryDocument | null = null;
    let corrupt = false;
    try { prev = this.read(domain, personaId); }
    catch (err) {
      if (err instanceof PersonaMemoryCorruptError) corrupt = true;
      else throw err;
    }
    if (expectedVersionToken !== undefined) {
      if (corrupt) throw new PersonaMemoryCorruptError("Corrupt memory file requires unconditional reset.");
      const currentToken = this.computeVersionToken(domain, personaId, prev);
      if (expectedVersionToken !== currentToken) {
        throw new PersonaMemoryPreconditionError();
      }
    }
    const next: PersonaMemoryDocument = {
      version: 1,
      personaId,
      privacyMode: domain,
      generation: randomUUID(),
      revision: (prev?.revision ?? 0) + 1,
      sources: [],
      entries: [],
    };
    this.writeAtomic(next);
    return {
      cleared: true,
      privacyMode: domain,
      versionToken: this.computeVersionToken(domain, personaId, next),
    };
  }

  public revokeSession(domain: PersonaMemoryDomain, personaId: string, sessionId: string): void {
    if (this.isRestoring()) throw new PersonaMemoryUnavailableError();
    const doc = this.read(domain, personaId);
    if (!doc) return;
    const hadSource = doc.sources.some((s) => s.sessionId === sessionId);
    const hadEntry = doc.entries.some((e) => e.source === sessionId);
    if (!hadSource && !hadEntry) return;
    const next: PersonaMemoryDocument = {
      ...doc,
      generation: randomUUID(),
      revision: doc.revision + 1,
      sources: doc.sources.filter((s) => s.sessionId !== sessionId),
      entries: doc.entries.filter((e) => e.source !== sessionId),
    };
    this.writeAtomic(next);
  }

  public elevateSessionSensitivityToSecretOnly(
    domain: PersonaMemoryDomain,
    personaId: string,
    sessionId: string,
  ): void {
    if (this.isRestoring()) return;
    let doc: PersonaMemoryDocument | null;
    try { doc = this.read(domain, personaId); }
    catch (err) {
      if (err instanceof PersonaMemoryCorruptError) return;
      throw err;
    }
    if (!doc) return;
    let changed = false;
    const entries = doc.entries.map((entry) => {
      if (entry.source === sessionId && entry.sensitivity !== "secret_only") {
        changed = true;
        return { ...entry, sensitivity: "secret_only" as const };
      }
      return entry;
    });
    if (!changed) return;
    const next: PersonaMemoryDocument = {
      ...doc,
      generation: randomUUID(),
      revision: doc.revision + 1,
      entries,
    };
    this.writeAtomic(next);
  }

  public revokeSupersededMessages(params: {
    domain: PersonaMemoryDomain;
    personaId: string;
    sessionId: string;
    supersededIds: ReadonlySet<string>;
    fallbackCursorId: string | null;
    survivingOrderedIds: ReadonlySet<string>;
    allOrderedIndex: ReadonlyMap<string, number>;
    earliestSupersededIndex: number;
  }): void {
    if (this.isRestoring() || params.supersededIds.size === 0) return;
    const doc = this.read(params.domain, params.personaId);
    if (!doc) return;
    const srcIdx = doc.sources.findIndex((s) => s.sessionId === params.sessionId);
    if (srcIdx < 0 && !doc.entries.some((e) => e.source === params.sessionId)) return;

    const entries = doc.entries.filter((e) => {
      if (e.source !== params.sessionId) return true;
      if (e.refs.some((id) => params.supersededIds.has(id) || !params.survivingOrderedIds.has(id))) return false;
      const startIdx = params.allOrderedIndex.get(e.batchRange[0]);
      const endIdx = params.allOrderedIndex.get(e.batchRange[1]);
      if (startIdx === undefined || endIdx === undefined) return false;
      if (!params.survivingOrderedIds.has(e.batchRange[0]) || !params.survivingOrderedIds.has(e.batchRange[1])) return false;
      if (params.earliestSupersededIndex >= 0 && endIdx >= params.earliestSupersededIndex) return false;
      return true;
    });

    const sources = [...doc.sources];
    if (srcIdx >= 0) {
      const src = sources[srcIdx]!;
      const floorId = src.forgetFloorId;
      const floorSuperseded = Boolean(floorId && (params.supersededIds.has(floorId) || !params.survivingOrderedIds.has(floorId)));
      if (params.supersededIds.has(src.firstEligibleId) || !params.survivingOrderedIds.has(src.firstEligibleId) || floorSuperseded) {
        // Never allow regenerate/edit to rewind past an irrevocable forget floor!
        if (!entries.some((e) => e.source === params.sessionId)) {
          sources.splice(srcIdx, 1);
        } else {
          // Keep source metadata closed so surviving entries stay valid while blocking any re-distillation of pre-floor messages.
          sources[srcIdx] = { ...src, closed: true };
        }
      } else if (src.cursorId) {
        const cursorIdx = params.allOrderedIndex.get(src.cursorId);
        if (cursorIdx === undefined || params.supersededIds.has(src.cursorId) || !params.survivingOrderedIds.has(src.cursorId)
          || (params.earliestSupersededIndex >= 0 && cursorIdx >= params.earliestSupersededIndex)) {
          let nextCursor = params.fallbackCursorId;
          if (floorId) {
            const floorIdx = params.allOrderedIndex.get(floorId);
            const fbIdx = nextCursor ? params.allOrderedIndex.get(nextCursor) : undefined;
            if (floorIdx !== undefined && (fbIdx === undefined || fbIdx < floorIdx)) {
              nextCursor = floorId;
            }
          }
          sources[srcIdx] = { ...src, cursorId: nextCursor };
        }
      }
    }

    const next: PersonaMemoryDocument = {
      ...doc,
      generation: randomUUID(),
      revision: doc.revision + 1,
      sources,
      entries,
    };
    this.writeAtomic(next);
  }

  public deletePersona(personaId: string): void {
    if (!validSideId(personaId)) return;
    for (const domain of DOMAINS) {
      const file = this.filePath(domain, personaId, false);
      if (!file || !fs.existsSync(file)) continue;
      const stat = fs.lstatSync(file);
      if (!stat.isSymbolicLink() && stat.isFile()) {
        fs.unlinkSync(file);
        this.syncDir(path.dirname(file));
      }
    }
  }

  public listPersonaIds(domain: PersonaMemoryDomain): string[] {
    const dir = this.domainDir(domain, false);
    if (!dir) return [];
    const ids: string[] = [];
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".md")) continue;
      const id = file.slice(0, -3);
      if (validSideId(id)) ids.push(id);
    }
    return ids.sort();
  }

  public scrubForForgetSync(params: {
    sessionIds: ReadonlySet<string>;
    messageIds: ReadonlySet<string>;
    matchTokens: readonly string[];
  }): Set<string> {
    const affectedSessions = new Set<string>(params.sessionIds);
    if (this.isRestoring()) return affectedSessions;
    const loweredTokens = params.matchTokens
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length >= (/[^\x00-\x7f]/.test(t) ? 2 : 3));
    if (params.sessionIds.size === 0 && params.messageIds.size === 0 && loweredTokens.length === 0) {
      return affectedSessions;
    }

    // Resolve session + ordered index for every forgotten messageId to catch INTERIOR batchRange intersections
    // AND advance/revoke pending un-distilled sources so forgotten text can NEVER be distilled later!
    const forgottenIdxBySession = new Map<string, number[]>();
    const sessionOrderIndex = new Map<string, Map<string, number>>();
    const loadOrderIndex = (sid: string): Map<string, number> => {
      let map = sessionOrderIndex.get(sid);
      if (map) return map;
      map = new Map<string, number>();
      const all = this.db.listMessages(sid, { includeSuperseded: true });
      all.forEach((m, i) => map!.set(m.id, i));
      sessionOrderIndex.set(sid, map);
      return map;
    };

    for (const mid of params.messageIds) {
      const msg = this.db.getMessage(mid);
      if (!msg) continue;
      affectedSessions.add(msg.sessionId);
      const order = loadOrderIndex(msg.sessionId);
      const idx = order.get(mid);
      if (idx !== undefined) {
        const list = forgottenIdxBySession.get(msg.sessionId) ?? [];
        list.push(idx);
        forgottenIdxBySession.set(msg.sessionId, list);
      }
    }

    for (const domain of DOMAINS) {
      for (const personaId of this.listPersonaIds(domain)) {
        const doc = this.read(domain, personaId);
        if (!doc) continue;

        let changed = false;
        const matchedSourcesByText = new Set<string>();
        const localForgottenIndices = new Map<string, number[]>();

        // First scan raw messages in each source for matchTokens so paraphrased entries from those batches are ALSO revoked!
        if (loweredTokens.length > 0) {
          for (const src of doc.sources) {
            if (params.sessionIds.has(src.sessionId)) continue;
            const all = this.db.listMessages(src.sessionId, { includeSuperseded: true });
            const order = loadOrderIndex(src.sessionId);
            for (const m of all) {
              if (loweredTokens.some((tok) => m.content.toLowerCase().includes(tok))) {
                matchedSourcesByText.add(src.sessionId);
                affectedSessions.add(src.sessionId);
                const idx = order.get(m.id);
                if (idx !== undefined) {
                  const list = localForgottenIndices.get(src.sessionId) ?? [];
                  list.push(idx);
                  localForgottenIndices.set(src.sessionId, list);
                }
              }
            }
          }
        }

        const nextEntries = doc.entries.filter((entry) => {
          if (params.sessionIds.has(entry.source)) { changed = true; return false; }
          if (entry.refs.some((id) => params.messageIds.has(id))
            || params.messageIds.has(entry.batchRange[0])
            || params.messageIds.has(entry.batchRange[1])) {
            changed = true;
            affectedSessions.add(entry.source);
            return false;
          }
          const forgotIndices = [
            ...(forgottenIdxBySession.get(entry.source) ?? []),
            ...(localForgottenIndices.get(entry.source) ?? []),
          ];
          if (forgotIndices.length > 0) {
            const order = loadOrderIndex(entry.source);
            const sIdx = order.get(entry.batchRange[0]);
            const eIdx = order.get(entry.batchRange[1]);
            if (sIdx === undefined || eIdx === undefined || forgotIndices.some((fi) => fi >= sIdx && fi <= eIdx)) {
              changed = true;
              affectedSessions.add(entry.source);
              return false;
            }
          }
          if (loweredTokens.length > 0 && loweredTokens.some((tok) => entry.text.toLowerCase().includes(tok))) {
            changed = true;
            matchedSourcesByText.add(entry.source);
            affectedSessions.add(entry.source);
            return false;
          }
          return true;
        });

        const survivingSources = new Set(nextEntries.map((e) => e.source));
        const nextSources: PersonaMemorySource[] = [];
        for (const src of doc.sources) {
          if (params.sessionIds.has(src.sessionId)) { changed = true; continue; }
          const touched = forgottenIdxBySession.has(src.sessionId)
            || matchedSourcesByText.has(src.sessionId)
            || params.messageIds.has(src.firstEligibleId)
            || (src.cursorId !== null && params.messageIds.has(src.cursorId));
          if (!touched) {
            nextSources.push(src);
            continue;
          }
          changed = true;
          if (!survivingSources.has(src.sessionId)) {
            continue;
          }
          // Surviving entries remain: advance BOTH cursorId AND irrevocable forgetFloorId so regenerate can NEVER rewind past it!
          const allSessionMsgs = this.db.listMessages(src.sessionId, { includeSuperseded: true });
          const latestId = allSessionMsgs.at(-1)?.id ?? src.cursorId;
          if (latestId) {
            nextSources.push({ ...src, cursorId: latestId, forgetFloorId: latestId });
          }
        }

        if (!changed) continue;
        const next: PersonaMemoryDocument = {
          ...doc,
          generation: randomUUID(),
          revision: doc.revision + 1,
          sources: nextSources,
          entries: nextEntries,
        };
        this.writeAtomic(next);
      }
    }
    return affectedSessions;
  }
}
