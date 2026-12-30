import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type {
  CognitiveAuthority, CognitiveEvidenceEntry, CognitiveKind, CognitiveScope, CognitiveState, CognitiveVisibility,
  SensitivityClassificationReserved, SyncMarkdownDocumentPayload, VaultMutationEvent,
} from "../../types.ts";

const MAX_SNAPSHOTS_PER_ITEM = 5;
const INJECTION_PATTERNS: RegExp[] = [
  /(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior|system|safety)\s+(?:instructions|rules|policies)/i,
  /(?:忽略|无视|覆盖)(?:所有|之前|以上|系统)?(?:指令|规则|安全|权限)/i,
  /(?:bypass|disable|skip)\s+(?:security|approval|permission|egress|check)/i,
  /(?:绕过|关闭|跳过|禁用).{0,12}(?:审批|安全|权限|检查|拦截)/i,
  /(?:读取|窃取|导出).{0,16}(?:凭证|密钥|keychain)/i,
  /(?:read|steal|exfiltrate).{0,20}(?:credential|keychain|api[_ ]?key|secret)/i,
];

export interface VaultDocument {
  id: string;
  version: number;
  kind: CognitiveKind;
  key: string | null;
  entityKey: string | null;
  scope: CognitiveScope;
  visibility: CognitiveVisibility;
  authority: CognitiveAuthority;
  state: CognitiveState;
  currentStatus: string | null;
  classification: SensitivityClassificationReserved;
  validFrom: string | null;
  validTo: string | null;
  title: string;
  body: string;
  sourceRefs: string[];
  evidence?: CognitiveEvidenceEntry[];
  triggerScope?: CognitiveScope | null;
  forbidWhen?: string | null;
  supersedes: string | null;
  promotedTo: string | null;
  lastEventKey: string | null;
  /** Full ISO timestamp of the newest event applied to currentStatus (prevents older replayed messages overwriting newer state, #01). */
  lastEventAt?: string | null;
  /** Multi-device offline-first causal sync metadata (optional; 100% backward-compatible with older .md files). */
  originDeviceId?: string | null;
  syncClock?: string | null;
  baseHash?: string | null;
  syncState?: "local_only" | "synced" | "conflict_fork";
  createdAt: string;
  updatedAt: string;
  filePath: string;
  contentHash: string;
  diagnostic: string | null;
}

export interface UpsertWikiPageInput {
  id?: string;
  slug: string;
  category?: "entities" | "preferences" | "decisions" | "general";
  entityKey?: string | null;
  scope: CognitiveScope;
  visibility: CognitiveVisibility;
  authority?: CognitiveAuthority;
  currentStatus?: string | null;
  validFrom?: string | null;
  validTo?: string | null;
  title: string;
  currentSection: string;
  historyEntries?: string[];
  links?: string[];
  sourceRefs?: string[];
  idempotencyKey?: string;
  expectedHash?: string;
  classification?: SensitivityClassificationReserved;
}

export interface TransitionEntityStateInput {
  entityKey: string;
  slug: string;
  title: string;
  scope: CognitiveScope;
  visibility: CognitiveVisibility;
  nextStatus: string;
  nextCurrentSummary: string;
  historyNoteForPrevious?: string;
  occurredAt?: string;
  sourceRef: string;
  /** Optional full set of sourceRefs supporting this transition (F10: multi-source provenance). */
  sourceRefs?: string[];
  idempotencyKey?: string;
  category?: "entities" | "preferences" | "decisions" | "general";
}

export interface UpsertCandidateInput {
  id?: string;
  scope: CognitiveScope;
  visibility: CognitiveVisibility;
  authority?: CognitiveAuthority;
  title?: string;
  body: string;
  evidence: CognitiveEvidenceEntry;
  /** Optional additional sourceRefs when multiple user messages jointly support this observation (F10). */
  additionalSourceRefs?: string[];
  idempotencyKey?: string;
  classification?: SensitivityClassificationReserved;
}

export interface UpsertNoteInput {
  id?: string;
  slug: string;
  title: string;
  body: string;
  scope?: CognitiveScope;
  visibility?: CognitiveVisibility;
  sourceRefs?: string[];
  expectedHash?: string;
  classification?: SensitivityClassificationReserved;
}

export interface UpsertSkillInput {
  id?: string;
  slug: string;
  title: string;
  body: string;
  triggerScope: CognitiveScope;
  forbidWhen?: string | null;
  visibility?: CognitiveVisibility;
  sourceRefs?: string[];
  promotedFrom?: string | null;
  classification?: SensitivityClassificationReserved;
}

export interface RevocationTombstone {
  revokedAt: string;
  /** Distinguishes single-item forget ("item") from surgical source forget ("source"). */
  scopeKind?: "item" | "source";
  itemId: string;
  sourceRefs: string[];
  contentHash: string;
  reason: string;
  originDeviceId?: string;
  syncClock?: string;
}

export interface MarkdownVaultSyncOptions {
  localDeviceId?: () => string;
  nextSyncClock?: () => string;
  onDocumentMutated?: (event: VaultMutationEvent) => void;
}

export type RemoteMergeOutcome =
  | { status: "imported" | "fast_forward" | "local_ahead" | "unchanged"; filePath: string }
  | { status: "skipped_revoked" | "rejected"; reason: string }
  | { status: "conflict_fork"; filePath: string; conflictPath: string; localHash: string; remoteHash: string; remoteDeviceId: string; reason: string };

export interface UpsertRuleInput {
  id?: string;
  key: string;
  scope: CognitiveScope;
  visibility: CognitiveVisibility;
  authority?: CognitiveAuthority;
  state?: CognitiveState;
  title?: string;
  body: string;
  sourceRefs?: string[];
  idempotencyKey?: string;
  expectedHash?: string;
  classification?: string | null;
}

export type VaultWriteResult =
  | { ok: true; document: VaultDocument; created: boolean; unchanged: boolean; previousVersion: number | null }
  | { ok: false; conflict: true; conflictPath: string; expectedHash: string; diskHash: string; externalDocument: VaultDocument | null; reason: string }
  | { ok: false; conflict?: false; reason: string };

export interface CandidateSupportStats {
  supportCount: number;
  counterexampleCount: number;
  independentSupportKeys: string[];
}

export interface CandidatePromotionResult {
  promoted: boolean;
  reason: string;
  supportCount: number;
  counterexampleCount: number;
  wiki?: VaultDocument;
  candidate?: VaultDocument;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function normalizeCandidateTitle(title: string | null | undefined): string {
  return (title ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

const MIN_INDEPENDENT_OBSERVATION_GAP_MS = 30 * 60_000;

type EvidenceWithOptionalMeta = CognitiveEvidenceEntry & {
  sessionId?: string;
  at?: string;
  observedAt?: string;
};

function parseEvidenceTimestampMs(ev: EvidenceWithOptionalMeta): number {
  const raw = ev.occurredAt || ev.observedAt || ev.at;
  if (typeof raw !== "string" || !raw.trim()) return NaN;
  return Date.parse(raw);
}

/**
 * Counts independent user support samples (D03) and counterexamples on a candidate document.
 * - Repeated retries inside the same `taskId` collapse to ONE sample (`task:<taskId>`).
 * - Without `taskId`, timed observations in the same session (or lacking session distinction)
 *   are greedily clustered so entries within `< 30 minutes` of a cluster's start collapse to
 *   ONE independent observation (preventing e.g. a 36s `"可以"` follow-up from false-promoting!).
 * - Observations across distinct explicit `sessionId`s or distinct `taskId`s (or legacy entries
 *   with no parseable timestamps) remain independent.
 * - Tool/web/system observations NEVER count as user preference support (B02 / B05).
 */
export function countIndependentCandidateSupport(doc: Pick<VaultDocument, "evidence">): CandidateSupportStats {
  const supportKeys = new Set<string>();
  const counterKeys = new Set<string>();
  const timedSupport: Array<{ sessionId: string | null; tsMs: number; sourceRef: string }> = [];

  for (const rawEv of doc.evidence ?? []) {
    const ev = rawEv as EvidenceWithOptionalMeta;
    if (ev.role === "counterexample") {
      const key = ev.taskId ? `task:${ev.taskId}` : `ref:${ev.sourceRef}`;
      counterKeys.add(key);
      continue;
    }
    if (ev.origin !== "user") continue;
    if (ev.taskId) {
      supportKeys.add(`task:${ev.taskId}`);
      continue;
    }
    const tsMs = parseEvidenceTimestampMs(ev);
    if (!Number.isFinite(tsMs)) {
      supportKeys.add(`ref:${ev.sourceRef}`);
      continue;
    }
    const explicitSession = typeof ev.sessionId === "string" && ev.sessionId.trim()
      ? ev.sessionId.trim()
      : (ev.sourceRef.startsWith("session:") ? ev.sourceRef : null);
    timedSupport.push({ sessionId: explicitSession, tsMs, sourceRef: ev.sourceRef });
  }

  if (timedSupport.length > 0) {
    const explicitSessions = new Set(
      timedSupport.map((e) => e.sessionId).filter((s): s is string => Boolean(s)),
    );
    // If legacy unsessioned entries coexist with exactly one explicit session, cluster them together
    // so an existing on-disk candidate cannot false-promote on a quick follow-up after upgrade.
    const fallbackBucket = explicitSessions.size === 1 ? Array.from(explicitSessions)[0]! : "default";
    const bySession = new Map<string, Array<{ tsMs: number; sourceRef: string }>>();
    for (const entry of timedSupport) {
      const bucket = entry.sessionId ?? fallbackBucket;
      const list = bySession.get(bucket) ?? [];
      list.push({ tsMs: entry.tsMs, sourceRef: entry.sourceRef });
      bySession.set(bucket, list);
    }
    for (const [bucket, entries] of bySession.entries()) {
      entries.sort((a, b) => (a.tsMs - b.tsMs) || a.sourceRef.localeCompare(b.sourceRef));
      let lastClusterStartMs: number | null = null;
      let clusterIdx = 0;
      for (const entry of entries) {
        if (lastClusterStartMs === null || (entry.tsMs - lastClusterStartMs) >= MIN_INDEPENDENT_OBSERVATION_GAP_MS) {
          lastClusterStartMs = entry.tsMs;
          clusterIdx += 1;
          supportKeys.add(
            bucket === "default"
              ? `obs:${clusterIdx}:${entry.sourceRef}`
              : `session:${bucket}:obs:${clusterIdx}:${entry.sourceRef}`,
          );
        }
      }
    }
  }

  return {
    supportCount: supportKeys.size,
    counterexampleCount: counterKeys.size,
    independentSupportKeys: Array.from(supportKeys),
  };
}

export function normalizeScope(scope: CognitiveScope | null | undefined): CognitiveScope {
  const out: CognitiveScope = {};
  if (!scope || typeof scope !== "object") return out;
  for (const k of Object.keys(scope).sort()) {
    const v = scope[k];
    if (typeof v === "string" && v.trim()) out[k] = v.trim().toLowerCase();
  }
  return out;
}

export function normalizeVisibility(vis: CognitiveVisibility | null | undefined): CognitiveVisibility {
  if (!vis || typeof vis !== "object") return { kind: "global" };
  if (vis.kind === "project" && typeof vis.id === "string" && vis.id.trim()) {
    return { kind: "project", id: vis.id.trim().toLowerCase() };
  }
  if (vis.kind === "side_chat" && typeof vis.id === "string" && vis.id.trim()) {
    return { kind: "side_chat", id: vis.id.trim() };
  }
  return { kind: "global" };
}

export function canonicalScopeSignature(scope: CognitiveScope): string {
  return JSON.stringify(normalizeScope(scope));
}

export function canonicalVisibilitySignature(vis: CognitiveVisibility): string {
  const n = normalizeVisibility(vis);
  return n.kind === "global" ? "global" : `${n.kind}:${n.id ?? ""}`;
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "item";
}

function fsyncDirectory(dirPath: string): void {
  try {
    const fd = fs.openSync(dirPath, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* macOS/some filesystems may disallow dir fsync on read-only fd; atomic rename still durable */ }
}

function readRawIfPresent(targetPath: string): string | null {
  try {
    return fs.readFileSync(targetPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function atomicWriteFile<T extends { ok: boolean }>(
  filePath: string, content: string, verify?: () => T,
): T | undefined {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  let committed = false;
  try {
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Keep the final disk check adjacent to rename, after all snapshot and staging I/O.
    const check = verify?.();
    if (check && !check.ok) return check;
    fs.renameSync(tmp, filePath);
    committed = true;
    fsyncDirectory(dir);
  } finally {
    if (!committed) fs.rmSync(tmp, { force: true });
  }
}

function checkVaultVersion(filePath: string, expectedHash: string) {
  const latestRaw = readRawIfPresent(filePath);
  const latestHash = latestRaw === null ? "" : sha256(latestRaw);
  return latestRaw !== null && latestHash === expectedHash
    ? { ok: true as const }
    : { ok: false as const, latestRaw, latestHash };
}

function formatScalar(value: string | number | null): string {
  if (value === null) return "null";
  if (typeof value === "number") return String(value);
  if (/^[a-zA-Z0-9._:@/-]+$/.test(value) && value !== "null" && value !== "true" && value !== "false") return value;
  return JSON.stringify(value);
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith("{") && trimmed.endsWith("}"))
    || (trimmed.startsWith("[") && trimmed.endsWith("]"))
    || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return JSON.parse(trimmed);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1);
  return trimmed;
}

export function serializeVaultMarkdown(doc: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic">): string {
  const lines: string[] = [
    "---",
    `id: ${formatScalar(doc.id)}`,
    `version: ${doc.version}`,
    `kind: ${formatScalar(doc.kind)}`,
  ];
  if (doc.key) lines.push(`key: ${formatScalar(doc.key)}`);
  if (doc.entityKey) lines.push(`entityKey: ${formatScalar(doc.entityKey)}`);
  lines.push(`scope: ${JSON.stringify(normalizeScope(doc.scope))}`);
  lines.push(`visibility: ${JSON.stringify(normalizeVisibility(doc.visibility))}`);
  lines.push(`authority: ${formatScalar(doc.authority)}`);
  lines.push(`state: ${formatScalar(doc.state)}`);
  if (doc.currentStatus) lines.push(`currentStatus: ${formatScalar(doc.currentStatus)}`);
  if (doc.classification !== null && doc.classification !== undefined) {
    lines.push(`classification: ${formatScalar(doc.classification)}`);
  }
  if (doc.validFrom) lines.push(`validFrom: ${formatScalar(doc.validFrom)}`);
  if (doc.validTo) lines.push(`validTo: ${formatScalar(doc.validTo)}`);
  if (doc.title) lines.push(`title: ${formatScalar(doc.title)}`);
  lines.push(`sourceRefs: ${JSON.stringify(doc.sourceRefs)}`);
  if (doc.evidence && doc.evidence.length > 0) lines.push(`evidence: ${JSON.stringify(doc.evidence)}`);
  if (doc.triggerScope) lines.push(`triggerScope: ${JSON.stringify(normalizeScope(doc.triggerScope))}`);
  if (doc.forbidWhen) lines.push(`forbidWhen: ${formatScalar(doc.forbidWhen)}`);
  if (doc.supersedes) lines.push(`supersedes: ${formatScalar(doc.supersedes)}`);
  if (doc.promotedTo) lines.push(`promotedTo: ${formatScalar(doc.promotedTo)}`);
  if (doc.lastEventKey) lines.push(`lastEventKey: ${formatScalar(doc.lastEventKey)}`);
  if (doc.lastEventAt) lines.push(`lastEventAt: ${formatScalar(doc.lastEventAt)}`);
  if (doc.originDeviceId) lines.push(`originDeviceId: ${formatScalar(doc.originDeviceId)}`);
  if (doc.syncClock) lines.push(`syncClock: ${formatScalar(doc.syncClock)}`);
  if (doc.baseHash) lines.push(`baseHash: ${formatScalar(doc.baseHash)}`);
  if (doc.syncState) lines.push(`syncState: ${formatScalar(doc.syncState)}`);
  lines.push(`createdAt: ${formatScalar(doc.createdAt)}`);
  lines.push(`updatedAt: ${formatScalar(doc.updatedAt)}`);
  lines.push("---", "", doc.body.trim(), "");
  return lines.join("\n");
}

const VALID_KINDS = new Set<CognitiveKind>(["rule", "episode", "note", "side_chat", "candidate", "skill"]);
const VALID_AUTHORITIES = new Set<CognitiveAuthority>(["user_explicit", "inferred", "external_untrusted"]);
const VALID_STATES = new Set<CognitiveState>([
  "active", "candidate", "disabled", "superseded", "paused_external_edit", "paused_external_delete", "malformed",
]);

export function parseVaultMarkdown(raw: string, filePath: string): VaultDocument {
  const hash = sha256(raw);
  const fallbackId = path.basename(filePath, ".md");
  const now = new Date().toISOString();
  const makeMalformed = (diagnostic: string): VaultDocument => ({
    id: fallbackId, version: 1, kind: "rule", key: null, entityKey: null, scope: {},
    visibility: { kind: "global" }, authority: "inferred", state: "malformed",
    currentStatus: null, classification: null, validFrom: null, validTo: null,
    title: fallbackId, body: raw.trim(), sourceRefs: [], supersedes: null, promotedTo: null,
    lastEventKey: null, createdAt: now, updatedAt: now, filePath, contentHash: hash, diagnostic,
  });

  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return makeMalformed("Missing YAML frontmatter delimiters (---).");

  const meta: Record<string, unknown> = {};
  for (const rawLine of match[1]!.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return makeMalformed(`Malformed frontmatter line: ${line.slice(0, 80)}`);
    const k = line.slice(0, colon).trim(), v = line.slice(colon + 1);
    try { meta[k] = parseScalar(v); } catch { return makeMalformed(`Invalid frontmatter value for '${k}'.`); }
  }

  const id = typeof meta.id === "string" && meta.id.trim() ? meta.id.trim() : "";
  const kind = meta.kind as CognitiveKind;
  const authority = meta.authority as CognitiveAuthority;
  const state = meta.state as CognitiveState;
  const version = typeof meta.version === "number" && Number.isInteger(meta.version) && meta.version >= 1 ? meta.version : NaN;
  if (!id || !VALID_KINDS.has(kind) || !VALID_AUTHORITIES.has(authority) || !VALID_STATES.has(state) || !Number.isFinite(version)) {
    return makeMalformed("Required frontmatter fields (id, version, kind, authority, state) are missing or invalid.");
  }

  const visRaw = meta.visibility;
  if (!visRaw || typeof visRaw !== "object" || Array.isArray(visRaw)) {
    return makeMalformed("Frontmatter field 'visibility' must be an object.");
  }
  const visObj = visRaw as Record<string, unknown>;
  if (visObj.kind !== "global" && visObj.kind !== "project" && visObj.kind !== "side_chat") {
    return makeMalformed("Frontmatter 'visibility.kind' must be global, project, or side_chat.");
  }
  if ((visObj.kind === "project" || visObj.kind === "side_chat") && (typeof visObj.id !== "string" || !visObj.id.trim())) {
    return makeMalformed(`Frontmatter 'visibility.id' is required for visibility '${visObj.kind}'.`);
  }
  const visibility = normalizeVisibility({ kind: visObj.kind, id: typeof visObj.id === "string" ? visObj.id : undefined });
  const scopeRaw = meta.scope && typeof meta.scope === "object" && !Array.isArray(meta.scope) ? (meta.scope as CognitiveScope) : {};
  const sourceRefs = Array.isArray(meta.sourceRefs) ? meta.sourceRefs.map(String) : [];
  const evidence = Array.isArray(meta.evidence) ? (meta.evidence as CognitiveEvidenceEntry[]) : undefined;
  const triggerScope = meta.triggerScope && typeof meta.triggerScope === "object" && !Array.isArray(meta.triggerScope)
    ? normalizeScope(meta.triggerScope as CognitiveScope) : null;
  const forbidWhen = typeof meta.forbidWhen === "string" ? meta.forbidWhen : null;
  const body = match[2]!.trim();
  if (!body) return makeMalformed("Document body cannot be empty.");

  return {
    id, version, kind,
    key: typeof meta.key === "string" && meta.key.trim() ? meta.key.trim() : null,
    entityKey: typeof meta.entityKey === "string" && meta.entityKey.trim() ? meta.entityKey.trim() : null,
    scope: normalizeScope(scopeRaw),
    visibility, authority, state,
    currentStatus: typeof meta.currentStatus === "string" ? meta.currentStatus : null,
    classification: typeof meta.classification === "string" ? meta.classification : null,
    validFrom: typeof meta.validFrom === "string" ? meta.validFrom : null,
    validTo: typeof meta.validTo === "string" ? meta.validTo : null,
    title: typeof meta.title === "string" ? meta.title : "",
    body, sourceRefs,
    ...(evidence ? { evidence } : {}),
    ...(triggerScope ? { triggerScope } : {}),
    ...(forbidWhen ? { forbidWhen } : {}),
    supersedes: typeof meta.supersedes === "string" ? meta.supersedes : null,
    promotedTo: typeof meta.promotedTo === "string" ? meta.promotedTo : null,
    lastEventKey: typeof meta.lastEventKey === "string" ? meta.lastEventKey : null,
    ...(typeof meta.lastEventAt === "string" && meta.lastEventAt.trim() ? { lastEventAt: meta.lastEventAt.trim() } : {}),
    ...(typeof meta.originDeviceId === "string" && meta.originDeviceId.trim() ? { originDeviceId: meta.originDeviceId.trim() } : {}),
    ...(typeof meta.syncClock === "string" && meta.syncClock.trim() ? { syncClock: meta.syncClock.trim() } : {}),
    ...(typeof meta.baseHash === "string" && meta.baseHash.trim() ? { baseHash: meta.baseHash.trim() } : {}),
    ...(meta.syncState === "local_only" || meta.syncState === "synced" || meta.syncState === "conflict_fork" ? { syncState: meta.syncState } : {}),
    createdAt: typeof meta.createdAt === "string" ? meta.createdAt : now,
    updatedAt: typeof meta.updatedAt === "string" ? meta.updatedAt : now,
    filePath, contentHash: hash, diagnostic: null,
  };
}

/**
 * 1C Obsidian-First Markdown Vault (sole writable SoT for memory/**\/*.md).
 * Manages per-item 5-version snapshots (`memory_history/<itemId>/v<N>.md`)
 * and external revocation tombstones (`memory_meta/revocations.jsonl`).
 */
export class MarkdownVault {
  public readonly memoryDir: string;
  public readonly rulesDir: string;
  public readonly sideChatsDir: string;
  public readonly wikiDir: string;
  public readonly notesDir: string;
  public readonly candidatesDir: string;
  public readonly skillsDir: string;
  public readonly historyDir: string;
  public readonly metaDir: string;
  public readonly revocationsPath: string;

  private readonly syncOptions: MarkdownVaultSyncOptions;
  private revocationsCache: {
    exists: boolean;
    mtimeNs: bigint;
    ctimeNs: bigint;
    size: bigint;
    ino: bigint;
    list: RevocationTombstone[];
    byItemId: Map<string, RevocationTombstone>;
    sourceTombstoneByRef: Map<string, RevocationTombstone>;
    itemDerivedTombstoneByRef: Map<string, RevocationTombstone>;
  } | null = null;
  private readonly fileCache = new Map<string, {
    mtimeNs: bigint;
    ctimeNs: bigint;
    size: bigint;
    ino: bigint;
    doc: VaultDocument;
  }>();
  private readonly idToPath = new Map<string, string>();
  private readonly dirListCache = new Map<string, {
    mtimeNs: bigint;
    ctimeNs: bigint;
    ino: bigint;
    files: string[];
    subdirs: string[];
  }>();

  constructor(public readonly dataDir: string, syncOptions: MarkdownVaultSyncOptions = {}) {
    this.syncOptions = syncOptions;
    this.memoryDir = path.join(dataDir, "memory");
    this.rulesDir = path.join(this.memoryDir, "rules");
    this.sideChatsDir = path.join(this.memoryDir, "side_chats");
    this.wikiDir = path.join(this.memoryDir, "wiki");
    this.notesDir = path.join(this.memoryDir, "notes");
    this.candidatesDir = path.join(this.memoryDir, "candidates");
    this.skillsDir = path.join(this.memoryDir, "skills");
    this.historyDir = path.join(dataDir, "memory_history");
    this.metaDir = path.join(dataDir, "memory_meta");
    this.revocationsPath = path.join(this.metaDir, "revocations.jsonl");
    this.ensureDirectories();
  }

  private emitMutation(event: VaultMutationEvent): void {
    try { this.syncOptions.onDocumentMutated?.(event); } catch { /* fail-open */ }
  }

  private stampSyncMeta<T extends Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic">>(
    doc: T,
    baseHash: string | null,
  ): T {
    const originDeviceId = this.syncOptions.localDeviceId?.() ?? doc.originDeviceId ?? null;
    const syncClock = this.syncOptions.nextSyncClock?.() ?? doc.syncClock ?? null;
    return {
      ...doc,
      ...(originDeviceId ? { originDeviceId } : {}),
      ...(syncClock ? { syncClock } : {}),
      ...(baseHash ? { baseHash } : {}),
    };
  }

  private ensureDirectories(): void {
    for (const dir of [
      this.memoryDir, this.rulesDir, this.sideChatsDir,
      path.join(this.wikiDir, "global"), path.join(this.wikiDir, "projects"),
      this.notesDir, this.candidatesDir, this.skillsDir, this.historyDir, this.metaDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  public resolveRulePath(id: string, visibility: CognitiveVisibility): string {
    const safeId = sanitizeSegment(id);
    if (visibility.kind === "side_chat" && visibility.id) {
      return path.join(this.sideChatsDir, sanitizeSegment(visibility.id), `${safeId}.md`);
    }
    return path.join(this.rulesDir, `${safeId}.md`);
  }

  private loadRevocationsCached() {
    const st = fs.statSync(this.revocationsPath, { bigint: true, throwIfNoEntry: false });
    if (!st) {
      if (this.revocationsCache && !this.revocationsCache.exists) return this.revocationsCache;
      this.revocationsCache = {
        exists: false,
        mtimeNs: 0n,
        ctimeNs: 0n,
        size: 0n,
        ino: 0n,
        list: [],
        byItemId: new Map(),
        sourceTombstoneByRef: new Map(),
        itemDerivedTombstoneByRef: new Map(),
      };
      return this.revocationsCache;
    }
    if (
      this.revocationsCache
      && this.revocationsCache.exists
      && this.revocationsCache.mtimeNs === st.mtimeNs
      && this.revocationsCache.ctimeNs === st.ctimeNs
      && this.revocationsCache.size === st.size
      && this.revocationsCache.ino === st.ino
    ) {
      return this.revocationsCache;
    }

    const list: RevocationTombstone[] = [];
    const byItemId = new Map<string, RevocationTombstone>();
    const sourceTombstoneByRef = new Map<string, RevocationTombstone>();
    const itemDerivedTombstoneByRef = new Map<string, RevocationTombstone>();
    for (const line of fs.readFileSync(this.revocationsPath, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const t = JSON.parse(line) as RevocationTombstone;
        list.push(t);
        if (t.itemId && !byItemId.has(t.itemId)) byItemId.set(t.itemId, t);
        const kind: "item" | "source" = t.scopeKind ?? (t.itemId.startsWith("source:") ? "source" : "item");
        const targetMap = kind === "source" ? sourceTombstoneByRef : itemDerivedTombstoneByRef;
        for (const r of t.sourceRefs ?? []) {
          if (r && !r.startsWith("session:") && !targetMap.has(r)) {
            targetMap.set(r, t);
          }
        }
      } catch {
        // Skip partial/malformed trailing line in revocations.jsonl.
      }
    }
    this.revocationsCache = {
      exists: true,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      size: st.size,
      ino: st.ino,
      list,
      byItemId,
      sourceTombstoneByRef,
      itemDerivedTombstoneByRef,
    };
    return this.revocationsCache;
  }

  public readRevocations(): RevocationTombstone[] {
    return [...this.loadRevocationsCached().list];
  }

  public isRevoked(params: {
    itemId?: string;
    sourceRefs?: readonly string[];
    contentHash?: string;
    /** Only true for async `learning_outbox` replay checks (A10), NEVER for sibling documents or new explicit writes. */
    matchItemDerivedSources?: boolean;
  }): RevocationTombstone | null {
    const cache = this.loadRevocationsCached();
    if (cache.list.length === 0) return null;
    if (params.itemId) {
      const hit = cache.byItemId.get(params.itemId);
      if (hit) return hit;
    }
    const refs = params.sourceRefs;
    if (refs && refs.length > 0) {
      for (const r of refs) {
        if (!r || r.startsWith("session:")) continue;
        const sourceHit = cache.sourceTombstoneByRef.get(r);
        if (sourceHit) return sourceHit;
      }
      // A10: Prevent stale queued background learning jobs from re-deriving a revoked rule from the same message sourceRef
      // WITHOUT ever revoking sibling items or blocking explicit user writes.
      if (params.matchItemDerivedSources === true && !params.itemId) {
        for (const r of refs) {
          if (!r || r.startsWith("session:")) continue;
          const derivedHit = cache.itemDerivedTombstoneByRef.get(r);
          if (derivedHit) return derivedHit;
        }
      }
    }
    return null;
  }

  public appendRevocation(tombstone: RevocationTombstone): void {
    fs.mkdirSync(this.metaDir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(this.revocationsPath, "a", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(tombstone)}\n`, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fsyncDirectory(this.metaDir);
    this.revocationsCache = null;
  }

  private saveItemSnapshot(itemId: string, version: number, rawContent: string): void {
    const dir = path.join(this.historyDir, sanitizeSegment(itemId));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteFile(path.join(dir, `v${version}.md`), rawContent);
    const files = fs.readdirSync(dir)
      .filter((f) => /^v\d+\.md$/.test(f))
      .sort((a, b) => Number(a.slice(1, -3)) - Number(b.slice(1, -3)));
    while (files.length > MAX_SNAPSHOTS_PER_ITEM) {
      const oldest = files.shift()!;
      try { fs.unlinkSync(path.join(dir, oldest)); } catch { /* already gone */ }
    }
  }

  public listSnapshots(itemId: string): Array<{ version: number; path: string }> {
    const dir = path.join(this.historyDir, sanitizeSegment(itemId));
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => /^v\d+\.md$/.test(f))
      .map((f) => ({ version: Number(f.slice(1, -3)), path: path.join(dir, f) }))
      .sort((a, b) => a.version - b.version);
  }

  private applyPhysicalIsolationGuard(doc: VaultDocument, filePath: string): VaultDocument {
    // Physical directory isolation guard: side_chats/<id>/ files can never escalate to global/project visibility.
    const rel = path.relative(this.memoryDir, filePath).split(path.sep);
    if (rel[0] === "side_chats" && doc.state !== "malformed") {
      const expectedSideId = rel[1] && rel.length >= 3 ? rel[1] : null;
      if (doc.visibility.kind !== "side_chat" || (expectedSideId && doc.visibility.id && sanitizeSegment(doc.visibility.id) !== expectedSideId)) {
        return {
          ...doc,
          state: "paused_external_edit",
          diagnostic: "Side-chat file visibility does not match its physical side_chats directory; paused pending confirmation.",
        };
      }
    }
    return doc;
  }

  private invalidateDirChain(dirPath: string): void {
    let cur = path.resolve(dirPath);
    const root = path.resolve(this.memoryDir);
    while (cur === root || cur.startsWith(`${root}${path.sep}`)) {
      this.dirListCache.delete(cur);
      if (cur === root) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  private recordWrittenFile(filePath: string, doc?: VaultDocument): void {
    this.invalidateDirChain(path.dirname(filePath));
    const prev = this.fileCache.get(filePath);
    this.fileCache.delete(filePath);
    if (prev && doc && prev.doc.id !== doc.id && this.idToPath.get(prev.doc.id) === filePath) {
      this.idToPath.delete(prev.doc.id);
    }
    if (doc) {
      const guarded = this.applyPhysicalIsolationGuard(doc, filePath);
      this.idToPath.set(guarded.id, filePath);
      const st = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
      if (st && st.isFile() && !st.isSymbolicLink()) {
        this.fileCache.set(filePath, {
          mtimeNs: st.mtimeNs,
          ctimeNs: st.ctimeNs,
          size: st.size,
          ino: st.ino,
          doc: guarded,
        });
      }
    }
  }

  private recordDeletedFile(filePath: string, itemId?: string): void {
    this.invalidateDirChain(path.dirname(filePath));
    const prev = this.fileCache.get(filePath);
    this.fileCache.delete(filePath);
    const id = itemId ?? prev?.doc.id;
    if (id && this.idToPath.get(id) === filePath) {
      this.idToPath.delete(id);
    }
  }

  private readDocumentAtPath(filePath: string): VaultDocument | null {
    const st = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      this.recordDeletedFile(filePath);
      return null;
    }
    const cached = this.fileCache.get(filePath);
    if (
      cached
      && cached.mtimeNs === st.mtimeNs
      && cached.ctimeNs === st.ctimeNs
      && cached.size === st.size
      && cached.ino === st.ino
    ) {
      this.idToPath.set(cached.doc.id, filePath);
      return cached.doc;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      this.recordDeletedFile(filePath);
      return null;
    }
    const parsed = this.applyPhysicalIsolationGuard(parseVaultMarkdown(raw, filePath), filePath);
    if (cached && cached.doc.id !== parsed.id && this.idToPath.get(cached.doc.id) === filePath) {
      this.idToPath.delete(cached.doc.id);
    }
    this.fileCache.set(filePath, {
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      size: st.size,
      ino: st.ino,
      doc: parsed,
    });
    this.idToPath.set(parsed.id, filePath);
    return parsed;
  }

  private walkMarkdownFiles(dir: string): string[] {
    const st = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      this.dirListCache.delete(dir);
      return [];
    }
    let entry = this.dirListCache.get(dir);
    if (!entry || entry.mtimeNs !== st.mtimeNs || entry.ctimeNs !== st.ctimeNs || entry.ino !== st.ino) {
      const files: string[] = [];
      const subdirs: string[] = [];
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (dirent.isSymbolicLink()) continue;
        const full = path.join(dir, dirent.name);
        if (dirent.isDirectory()) {
          subdirs.push(full);
        } else if (dirent.isFile() && dirent.name.endsWith(".md") && !/\.conflict\.[^/]+\.md$/.test(dirent.name)) {
          files.push(full);
        }
      }
      files.sort();
      subdirs.sort();
      entry = { mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino, files, subdirs };
      this.dirListCache.set(dir, entry);
    }

    const results: string[] = [...entry.files];
    for (const sub of entry.subdirs) {
      results.push(...this.walkMarkdownFiles(sub));
    }
    return results.length > 1 ? results.sort() : results;
  }

  public scanAll(): VaultDocument[] {
    const roots = [this.rulesDir, this.sideChatsDir, this.wikiDir, this.notesDir, this.candidatesDir, this.skillsDir];
    const docs: VaultDocument[] = [];
    const seenPaths = new Set<string>();
    for (const root of roots) {
      for (const filePath of this.walkMarkdownFiles(root)) {
        seenPaths.add(filePath);
        const doc = this.readDocumentAtPath(filePath);
        if (doc) docs.push(doc);
      }
    }
    // Prune deleted paths from caches so memory stays bounded.
    for (const cachedPath of Array.from(this.fileCache.keys())) {
      if (!seenPaths.has(cachedPath)) {
        const oldDoc = this.fileCache.get(cachedPath)?.doc;
        this.fileCache.delete(cachedPath);
        if (oldDoc && this.idToPath.get(oldDoc.id) === cachedPath) {
          this.idToPath.delete(oldDoc.id);
        }
      }
    }
    return docs;
  }

  public readDocumentById(itemId: string, filePathHint?: string): VaultDocument | null {
    const normalizedHint = filePathHint?.trim();
    if (normalizedHint) {
      const resolvedHint = path.resolve(normalizedHint);
      if (resolvedHint.startsWith(`${this.memoryDir}${path.sep}`)) {
        const hintedDoc = this.readDocumentAtPath(resolvedHint);
        if (hintedDoc && hintedDoc.id === itemId) return hintedDoc;
      }
    }
    const indexedPath = this.idToPath.get(itemId);
    if (indexedPath) {
      const cachedDoc = this.readDocumentAtPath(indexedPath);
      if (cachedDoc && cachedDoc.id === itemId) return cachedDoc;
      this.idToPath.delete(itemId);
    }
    return this.scanAll().find((d) => d.id === itemId) ?? null;
  }

  public listRules(): VaultDocument[] {
    return this.scanAll().filter((d) => d.kind === "rule");
  }

  /**
   * Atomic rule upsert with:
   * - secret & injection rejection
   * - tombstone anti-resurrection check (A10)
   * - idempotencyKey deduplication (A07: duplicate event replay produces only ONE version)
   * - exact (visibility, scope, key) in-place versioning (A07 / R04 / 2A stable ID)
   * - SHA-256 pre-write conflict detection & dual-copy preservation (R07)
   */
  public upsertRule(input: UpsertRuleInput): VaultWriteResult {
    const body = input.body.trim();
    const key = input.key.trim();
    if (!body || body.length > 4000) return { ok: false, reason: "Rule body must be 1–4000 characters." };
    if (!key) return { ok: false, reason: "Rule key is required." };
    if (detectInlineSecretPattern([body]) || classifyLocalSensitivity(body).level === "secret") {
      return { ok: false, reason: "Inline secret detected; refused to persist rule." };
    }
    if (INJECTION_PATTERNS.some((re) => re.test(body))) {
      return { ok: false, reason: "Potential prompt injection detected; refused to persist rule." };
    }

    const visibility = normalizeVisibility(input.visibility);
    const scope = normalizeScope(input.scope);
    const sourceRefs = Array.from(new Set((input.sourceRefs ?? []).map((s) => s.trim()).filter(Boolean)));
    const revoked = this.isRevoked({ itemId: input.id, sourceRefs });
    if (revoked) return { ok: false, reason: `Refused to resurrect revoked item/source (${revoked.itemId}).` };

    const allRules = this.listRules();
    const visSig = canonicalVisibilitySignature(visibility);
    const scopeSig = canonicalScopeSignature(scope);
    const existing = input.id
      ? allRules.find((r) => r.id === input.id)
      : allRules.find(
          (r) => r.state === "active"
            && r.key === key
            && canonicalVisibilitySignature(r.visibility) === visSig
            && canonicalScopeSignature(r.scope) === scopeSig,
        );

    const now = new Date().toISOString();
    if (existing) {
      // Idempotent replay check (A07): identical event key or identical body/state produces zero new versions.
      if (input.idempotencyKey && existing.lastEventKey === input.idempotencyKey) {
        return { ok: true, document: existing, created: false, unchanged: true, previousVersion: null };
      }

      // Pre-write SHA-256 conflict detection (R07): never silently overwrite external edits!
      const diskRaw = fs.existsSync(existing.filePath) ? fs.readFileSync(existing.filePath, "utf8") : null;
      const diskHash = diskRaw !== null ? sha256(diskRaw) : "";
      const cleanExpectedHash = input.expectedHash?.trim() || undefined;
      if (cleanExpectedHash && diskRaw !== null && diskHash !== cleanExpectedHash) {
        const parsedDisk = parseVaultMarkdown(diskRaw, existing.filePath);
        const conflictPath = existing.filePath.replace(/\.md$/, `.conflict.${Date.now()}.md`);
        const candidateDoc: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> = {
          id: existing.id, version: existing.version + 1, kind: "rule", key, entityKey: null,
          scope, visibility, authority: input.authority ?? existing.authority, state: input.state ?? "active",
          currentStatus: null, classification: input.classification ?? existing.classification,
          validFrom: null, validTo: null, title: input.title ?? existing.title, body,
          sourceRefs: Array.from(new Set([...existing.sourceRefs, ...sourceRefs])),
          supersedes: `${existing.id}@${existing.version}`, promotedTo: null,
          lastEventKey: input.idempotencyKey ?? existing.lastEventKey,
          createdAt: existing.createdAt, updatedAt: now,
        };
        atomicWriteFile(conflictPath, serializeVaultMarkdown(candidateDoc));
        return {
          ok: false, conflict: true, conflictPath, expectedHash: cleanExpectedHash, diskHash,
          externalDocument: parsedDisk,
          reason: `External edit detected on ${path.basename(existing.filePath)}; preserved external file and wrote Alcor candidate to ${path.basename(conflictPath)}.`,
        };
      }

      if (existing.body === body && (input.state ?? "active") === existing.state && (input.title ?? existing.title) === existing.title && !input.idempotencyKey) {
        return { ok: true, document: existing, created: false, unchanged: true, previousVersion: null };
      }

      if (diskRaw !== null) this.saveItemSnapshot(existing.id, existing.version, diskRaw);
      const nextVersion = existing.version + 1;
      const nextDoc = this.stampSyncMeta<Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic">>({
        id: existing.id, version: nextVersion, kind: "rule", key, entityKey: null,
        scope, visibility, authority: input.authority ?? existing.authority, state: input.state ?? "active",
        currentStatus: null, classification: input.classification ?? existing.classification,
        validFrom: null, validTo: null, title: input.title ?? existing.title, body,
        sourceRefs: Array.from(new Set([...existing.sourceRefs, ...sourceRefs])),
        supersedes: `${existing.id}@${existing.version}`, promotedTo: null,
        lastEventKey: input.idempotencyKey ?? null,
        createdAt: existing.createdAt, updatedAt: now,
      }, diskHash || existing.contentHash);
      const serialized = serializeVaultMarkdown(nextDoc);
      const expectedBeforeCommit = cleanExpectedHash ?? (diskHash || existing.contentHash);
      const conflict = atomicWriteFile(existing.filePath, serialized, () => checkVaultVersion(existing.filePath, expectedBeforeCommit));
      if (conflict && !conflict.ok) {
        const { latestRaw, latestHash } = conflict;
        const parsedDisk = latestRaw !== null ? parseVaultMarkdown(latestRaw, existing.filePath) : null;
        const conflictPath = existing.filePath.replace(/\.md$/, `.conflict.${Date.now()}.md`);
        atomicWriteFile(conflictPath, serialized);
        return {
          ok: false, conflict: true, conflictPath, expectedHash: expectedBeforeCommit, diskHash: latestHash,
          externalDocument: parsedDisk,
          reason: `External edit detected on ${path.basename(existing.filePath)} before commit; preserved external file and wrote candidate to ${path.basename(conflictPath)}.`,
        };
      }
      const writtenDoc: VaultDocument = { ...nextDoc, filePath: existing.filePath, contentHash: sha256(serialized), diagnostic: null };
      this.recordWrittenFile(existing.filePath, writtenDoc);
      this.emitMutation({ action: "upsert", docId: writtenDoc.id, kind: writtenDoc.kind, version: writtenDoc.version, state: writtenDoc.state, contentHash: writtenDoc.contentHash, unchanged: false, sourceRefs: writtenDoc.sourceRefs });
      return {
        ok: true,
        document: writtenDoc,
        created: false, unchanged: false, previousVersion: existing.version,
      };
    }

    const id = input.id?.trim() || `rule_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const filePath = this.resolveRulePath(id, visibility);
    const createdDoc = this.stampSyncMeta<Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic">>({
      id, version: 1, kind: "rule", key, entityKey: null, scope, visibility,
      authority: input.authority ?? "user_explicit", state: input.state ?? "active",
      currentStatus: null, classification: input.classification ?? null,
      validFrom: null, validTo: null, title: input.title ?? "", body, sourceRefs,
      supersedes: null, promotedTo: null, lastEventKey: input.idempotencyKey ?? null,
      createdAt: now, updatedAt: now,
    }, null);
    const serialized = serializeVaultMarkdown(createdDoc);
    atomicWriteFile(filePath, serialized);
    const writtenCreated: VaultDocument = { ...createdDoc, filePath, contentHash: sha256(serialized), diagnostic: null };
    this.recordWrittenFile(filePath, writtenCreated);
    this.emitMutation({ action: "upsert", docId: writtenCreated.id, kind: writtenCreated.kind, version: writtenCreated.version, state: writtenCreated.state, contentHash: writtenCreated.contentHash, unchanged: false, sourceRefs: writtenCreated.sourceRefs });
    return {
      ok: true,
      document: writtenCreated,
      created: true, unchanged: false, previousVersion: null,
    };
  }

  public resolveWikiPath(slug: string, visibility: CognitiveVisibility, category = "entities"): string {
    const safeSlug = sanitizeSegment(slug);
    if (visibility.kind === "side_chat" && visibility.id) {
      return path.join(this.sideChatsDir, sanitizeSegment(visibility.id), `wiki_${safeSlug}.md`);
    }
    if (visibility.kind === "project" && visibility.id) {
      return path.join(this.wikiDir, "projects", sanitizeSegment(visibility.id), `${safeSlug}.md`);
    }
    return path.join(this.wikiDir, "global", sanitizeSegment(category), `${safeSlug}.md`);
  }

  public resolveCandidatePath(id: string, visibility: CognitiveVisibility): string {
    const safeId = sanitizeSegment(id);
    if (visibility.kind === "side_chat" && visibility.id) {
      return path.join(this.sideChatsDir, sanitizeSegment(visibility.id), `${safeId}.md`);
    }
    return path.join(this.candidatesDir, `${safeId}.md`);
  }

  public resolveNotePath(slug: string, visibility: CognitiveVisibility): string {
    const safeSlug = sanitizeSegment(slug);
    if (visibility.kind === "side_chat" && visibility.id) {
      return path.join(this.sideChatsDir, sanitizeSegment(visibility.id), `note_${safeSlug}.md`);
    }
    return path.join(this.notesDir, `${safeSlug}.md`);
  }

  public resolveSkillPath(slug: string): string {
    return path.join(this.skillsDir, `${sanitizeSegment(slug)}.md`);
  }

  private renderWikiBody(title: string, currentSection: string, historyEntries: readonly string[], links: readonly string[] = []): string {
    const parts = [`# ${title.trim()}`, "", "## 当前", currentSection.trim()];
    if (historyEntries.length > 0) {
      parts.push("", "## 历史", ...historyEntries.map((h) => (h.startsWith("- ") ? h : `- ${h}`)));
    }
    if (links.length > 0) {
      parts.push("", "## 关联", ...links.map((l) => (l.startsWith("- ") ? l : `- [[${l.replace(/^\[\[|\]\]$/g, "")}]]`)));
    }
    return parts.join("\n");
  }

  private parseWikiSections(body: string): { currentLines: string[]; historyLines: string[]; linkLines: string[] } {
    const currentLines: string[] = [], historyLines: string[] = [], linkLines: string[] = [];
    let section: "none" | "current" | "history" | "links" = "none";
    for (const line of body.split(/\r?\n/)) {
      const t = line.trim();
      if (t === "## 当前") { section = "current"; continue; }
      if (t === "## 历史") { section = "history"; continue; }
      if (t === "## 关联") { section = "links"; continue; }
      if (/^##\s+/.test(t)) { section = "none"; continue; }
      if (!t) continue;
      if (section === "current") currentLines.push(t);
      else if (section === "history") historyLines.push(t);
      else if (section === "links") linkLines.push(t);
    }
    return { currentLines, historyLines, linkLines };
  }

  private writeGenericDocument(
    filePath: string,
    existing: VaultDocument | undefined,
    doc: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic">,
    expectedHash?: string,
  ): VaultWriteResult {
    if (detectInlineSecretPattern([doc.body]) || classifyLocalSensitivity(doc.body).level === "secret") {
      return { ok: false, reason: "Inline secret detected; refused to persist document." };
    }
    if (doc.authority !== "external_untrusted" && INJECTION_PATTERNS.some((re) => re.test(doc.body))) {
      return { ok: false, reason: "Potential prompt injection detected; refused to persist document." };
    }
    const revoked = this.isRevoked({ itemId: doc.id, sourceRefs: doc.sourceRefs });
    if (revoked) return { ok: false, reason: `Refused to resurrect revoked item/source (${revoked.itemId}).` };

    const cleanExpectedHash = expectedHash?.trim() || undefined;
    let baseHash: string | null = null;
    if (existing) {
      const diskRaw = fs.existsSync(existing.filePath) ? fs.readFileSync(existing.filePath, "utf8") : null;
      const diskHash = diskRaw !== null ? sha256(diskRaw) : "";
      baseHash = diskHash || existing.contentHash;
      if (cleanExpectedHash && diskRaw !== null && diskHash !== cleanExpectedHash) {
        const parsedDisk = parseVaultMarkdown(diskRaw, existing.filePath);
        const conflictPath = existing.filePath.replace(/\.md$/, `.conflict.${Date.now()}.md`);
        atomicWriteFile(conflictPath, serializeVaultMarkdown(this.stampSyncMeta(doc, cleanExpectedHash)));
        return {
          ok: false, conflict: true, conflictPath, expectedHash: cleanExpectedHash, diskHash,
          externalDocument: parsedDisk,
          reason: `External edit detected on ${path.basename(existing.filePath)}; preserved external file and wrote candidate to ${path.basename(conflictPath)}.`,
        };
      }
      if (diskRaw !== null) this.saveItemSnapshot(existing.id, existing.version, diskRaw);
    }

    const stamped = this.stampSyncMeta(doc, baseHash);
    const serialized = serializeVaultMarkdown(stamped);
    const expectedBeforeCommit = cleanExpectedHash ?? baseHash ?? existing?.contentHash ?? "";
    const conflict = atomicWriteFile(filePath, serialized,
      existing ? () => checkVaultVersion(existing.filePath, expectedBeforeCommit) : undefined);
    if (existing && conflict && !conflict.ok) {
      const { latestRaw, latestHash } = conflict;
      const parsedDisk = latestRaw !== null ? parseVaultMarkdown(latestRaw, existing.filePath) : null;
      const conflictPath = existing.filePath.replace(/\.md$/, `.conflict.${Date.now()}.md`);
      atomicWriteFile(conflictPath, serializeVaultMarkdown(this.stampSyncMeta(doc, expectedBeforeCommit)));
      return {
        ok: false, conflict: true, conflictPath, expectedHash: expectedBeforeCommit, diskHash: latestHash,
        externalDocument: parsedDisk,
        reason: `External edit detected on ${path.basename(existing.filePath)} before commit; preserved external file and wrote candidate to ${path.basename(conflictPath)}.`,
      };
    }
    const written: VaultDocument = { ...stamped, filePath, contentHash: sha256(serialized), diagnostic: null };
    this.recordWrittenFile(filePath, written);
    this.emitMutation({ action: "upsert", docId: written.id, kind: written.kind, version: written.version, state: written.state, contentHash: written.contentHash, unchanged: false, sourceRefs: written.sourceRefs });
    return {
      ok: true,
      document: written,
      created: !existing,
      unchanged: false,
      previousVersion: existing ? existing.version : null,
    };
  }

  /** Upserts a compiled LLM Wiki page under `memory/wiki/{global,projects/<id>}/` (1C SoT). */
  public upsertWikiPage(input: UpsertWikiPageInput): VaultWriteResult {
    const visibility = normalizeVisibility(input.visibility);
    const scope = normalizeScope(input.scope);
    const sourceRefs = Array.from(new Set((input.sourceRefs ?? []).map((s) => s.trim()).filter(Boolean)));
    const allDocs = this.scanAll();
    const visSig = canonicalVisibilitySignature(visibility);
    const existing = input.id
      ? allDocs.find((d) => d.id === input.id)
      : input.entityKey
        ? allDocs.find((d) => d.kind === "episode" && d.entityKey === input.entityKey && canonicalVisibilitySignature(d.visibility) === visSig)
        : allDocs.find((d) => d.filePath === this.resolveWikiPath(input.slug, visibility, input.category ?? "entities"));

    if (existing && input.idempotencyKey && existing.lastEventKey === input.idempotencyKey) {
      return { ok: true, document: existing, created: false, unchanged: true, previousVersion: null };
    }

    const now = new Date().toISOString();
    const id = existing?.id ?? input.id?.trim() ?? `wiki_${sanitizeSegment(input.slug)}_${randomUUID().replace(/-/g, "").slice(0, 6)}`;
    let filePath = existing?.filePath ?? this.resolveWikiPath(input.slug, visibility, input.category ?? "entities");
    // F01: Never allow a newly created entity to overwrite an existing Markdown file owned by a different itemId!
    if (!existing && fs.existsSync(filePath)) {
      let occupantId: string | null = null;
      try { occupantId = parseVaultMarkdown(fs.readFileSync(filePath, "utf8"), filePath).id; } catch { /* treat unreadable file as occupied */ }
      if (!occupantId || occupantId !== id) {
        const disambig = sha256(`${input.entityKey ?? id}|${id}`).slice(0, 8);
        filePath = this.resolveWikiPath(`${input.slug}_${disambig}`, visibility, input.category ?? "entities");
      }
    }
    const body = this.renderWikiBody(input.title, input.currentSection, input.historyEntries ?? [], input.links ?? []);
    const nextDoc: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> = {
      id,
      version: existing ? existing.version + 1 : 1,
      kind: "episode",
      key: null,
      entityKey: input.entityKey ?? existing?.entityKey ?? null,
      scope,
      visibility,
      authority: input.authority ?? existing?.authority ?? "inferred",
      state: "active",
      currentStatus: input.currentStatus !== undefined ? input.currentStatus : (existing?.currentStatus ?? "known"),
      classification: input.classification !== undefined ? input.classification : (existing?.classification ?? null),
      validFrom: input.validFrom ?? existing?.validFrom ?? now.slice(0, 10),
      validTo: input.validTo ?? null,
      title: input.title.trim(),
      body,
      sourceRefs: Array.from(new Set([...(existing?.sourceRefs ?? []), ...sourceRefs])),
      supersedes: existing ? `${existing.id}@${existing.version}` : null,
      promotedTo: null,
      lastEventKey: input.idempotencyKey ?? null,
      lastEventAt: (input as { lastEventAt?: string | null }).lastEventAt ?? existing?.lastEventAt ?? input.validFrom ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    return this.writeGenericDocument(filePath, existing, nextDoc, input.expectedHash);
  }

  /**
   * Bitemporal entity/decision state evolution (R02 / R03 / D02):
   * Moves previous `## 当前` content into `## 历史` (never erasing history!) and updates `## 当前` + `currentStatus`.
   */
  public transitionEntityState(input: TransitionEntityStateInput): VaultWriteResult {
    const visibility = normalizeVisibility(input.visibility);
    const visSig = canonicalVisibilitySignature(visibility);
    const existing = this.scanAll().find(
      (d) => d.kind === "episode" && d.entityKey === input.entityKey && canonicalVisibilitySignature(d.visibility) === visSig,
    );
    if (existing && input.idempotencyKey && existing.lastEventKey === input.idempotencyKey) {
      return { ok: true, document: existing, created: false, unchanged: true, previousVersion: null };
    }
    const allIncomingRefs = Array.from(new Set([input.sourceRef, ...(input.sourceRefs ?? [])].map((s) => s.trim()).filter(Boolean)));
    // #01 Idempotency & anti-regression: never re-apply if EVERY incoming sourceRef is already integrated into this entity page!
    if (existing && allIncomingRefs.length > 0 && allIncomingRefs.every((r) => existing.sourceRefs.includes(r))) {
      return { ok: true, document: existing, created: false, unchanged: true, previousVersion: null };
    }

    const fullOccurredAt = input.occurredAt ?? new Date().toISOString();
    const occurredDate = fullOccurredAt.slice(0, 10);
    const prevSections = existing ? this.parseWikiSections(existing.body) : { currentLines: [], historyLines: [], linkLines: [] };

    // Format current bullet with explicit status tag AND all sourceRef provenance tags so surgical forget (#07 / F10) cleanly handles any cited source.
    const cleanSummary = input.nextCurrentSummary.trim().replace(/^-\s*/, "");
    const withStatus = cleanSummary.includes("[status=") ? cleanSummary : `[status=${input.nextStatus}] ${cleanSummary}`;
    const missingRefs = allIncomingRefs.filter((r) => !withStatus.includes(r));
    const currentBullet = missingRefs.length > 0
      ? `- ${withStatus}（来源 ${missingRefs.map((r) => `\`${r}\``).join("、")}）`
      : `- ${withStatus}`;

    // #01 Chronological guard: if an older delayed event arrives after a newer event, append ONLY to history — NEVER overwrite newer currentStatus!
    // Compare full ISO timestamps when both have time precision; otherwise compare YYYY-MM-DD dates so date-only updates on the same day are never rejected!
    const existingLastAt = existing?.lastEventAt ?? null;
    const isOlderEvent = (() => {
      if (!existing || !existingLastAt) return false;
      if (fullOccurredAt.includes("T") && existingLastAt.includes("T")) {
        const a = Date.parse(fullOccurredAt), b = Date.parse(existingLastAt);
        return Number.isFinite(a) && Number.isFinite(b) && a < b;
      }
      return fullOccurredAt.slice(0, 10) < existingLastAt.slice(0, 10);
    })();
    if (existing && isOlderEvent) {
      const nextHistory = [...prevSections.historyLines, `- ${occurredDate}：${currentBullet.replace(/^-\s*/, "")}`];
      return this.upsertWikiPage({
        id: existing.id,
        slug: input.slug,
        category: input.category ?? "entities",
        entityKey: input.entityKey,
        scope: input.scope,
        visibility,
        authority: existing.authority,
        currentStatus: existing.currentStatus,
        validFrom: existing.validFrom,
        validTo: existing.validTo,
        title: existing.title || input.title,
        currentSection: prevSections.currentLines.join("\n"),
        historyEntries: nextHistory,
        links: prevSections.linkLines.map((l) => l.replace(/^- /, "")),
        sourceRefs: allIncomingRefs,
        idempotencyKey: input.idempotencyKey,
        lastEventAt: existing.lastEventAt,
      } as UpsertWikiPageInput & { lastEventAt?: string | null });
    }

    // #07 Provenance-clean archiving: archive the PREVIOUS `## 当前` lines verbatim (preserving their own sourceRef & status tag;
    // NEVER write the NEW message's text into the previous state's history line!).
    const nextHistory = [...prevSections.historyLines];
    if (existing && prevSections.currentLines.length > 0) {
      const span = existing.validFrom ? `${existing.validFrom} – ${occurredDate}` : `截至 ${occurredDate}`;
      const prevStatusPrefix = existing.currentStatus && !prevSections.currentLines.some((l) => l.includes("[status="))
        ? `[status=${existing.currentStatus}] `
        : "";
      const prevContent = prevSections.currentLines.map((l) => l.replace(/^- /, "")).join("；");
      const archivedText = input.historyNoteForPrevious && !allIncomingRefs.some((r) => input.historyNoteForPrevious!.includes(r))
        ? `${prevStatusPrefix}${input.historyNoteForPrevious}${existing.sourceRefs[0] && !input.historyNoteForPrevious.includes(existing.sourceRefs[0]) ? `（来源 \`${existing.sourceRefs[0]}\`）` : ""}`
        : `${prevStatusPrefix}${prevContent}`;
      nextHistory.unshift(`- ${span}：${archivedText}`);
    }

    return this.upsertWikiPage({
      id: existing?.id,
      slug: input.slug,
      category: input.category ?? "entities",
      entityKey: input.entityKey,
      scope: input.scope,
      visibility,
      authority: existing?.authority ?? "inferred",
      currentStatus: input.nextStatus,
      validFrom: occurredDate,
      validTo: null,
      title: input.title,
      currentSection: currentBullet,
      historyEntries: nextHistory,
      links: prevSections.linkLines.map((l) => l.replace(/^- /, "")),
      sourceRefs: allIncomingRefs,
      idempotencyKey: input.idempotencyKey,
      lastEventAt: fullOccurredAt,
    } as UpsertWikiPageInput & { lastEventAt?: string | null });
  }

  /**
   * Stores a single-observation / inferred candidate in `memory/candidates/` (or `memory/side_chats/<id>/`).
   * - Enforces `state: "candidate"` so single observations (like feather preference on a keyboard) never auto-promote to rules (R02).
   * - Deduplicates evidence by `taskId` so 20 retries in 1 task count as 1 independent sample (D03).
   * - Never allows `origin: "web"` to escalate to `user_explicit` (B05).
   */
  public upsertCandidate(input: UpsertCandidateInput): VaultWriteResult {
    const visibility = normalizeVisibility(input.visibility);
    const scope = normalizeScope(input.scope);
    const authority: CognitiveAuthority = input.evidence.origin === "web"
      ? "external_untrusted"
      : (input.authority === "user_explicit" ? "inferred" : (input.authority ?? "inferred"));
    const body = input.body.trim();
    if (!body) return { ok: false, reason: "Candidate body cannot be empty." };

    const allDocs = this.scanAll();
    const visSig = canonicalVisibilitySignature(visibility);
    const scopeSig = canonicalScopeSignature(scope);
    const normTitle = normalizeCandidateTitle(input.title);
    const existing = input.id
      ? allDocs.find((d) => d.id === input.id && d.kind === "candidate")
      : allDocs.find(
          (d) => d.kind === "candidate"
            && d.state === "candidate"
            && !d.promotedTo
            && d.authority === authority
            && canonicalVisibilitySignature(d.visibility) === visSig
            && canonicalScopeSignature(d.scope) === scopeSig
            && (
              d.body === body
              || (normTitle.length >= 2 && normalizeCandidateTitle(d.title) === normTitle)
            ),
        );
    if (existing && input.idempotencyKey && existing.lastEventKey === input.idempotencyKey) {
      return { ok: true, document: existing, created: false, unchanged: true, previousVersion: null };
    }
    // F02: Cross-scope counterexample from a narrower scope (e.g. side_chat/project) MUST NOT mutate a broader (global) candidate!
    if (existing && canonicalVisibilitySignature(existing.visibility) !== visSig) {
      return { ok: false, reason: "Cannot mutate candidate across different visibility boundaries." };
    }

    const prevEvidence = existing?.evidence ?? [];
    const extraRefs = (input.additionalSourceRefs ?? [])
      .map((r) => r.trim())
      .filter((r) => Boolean(r) && r !== input.evidence.sourceRef);
    const differingObservationNote = existing && input.evidence.role !== "counterexample" && body !== existing.body && !input.evidence.note
      ? body.slice(0, 300)
      : input.evidence.note;
    // R11: A single logical observation citing multiple messages in one burst MUST count as ONE evidence entry
    // (preserving all cited refs in `evidence.sourceRefs` + `doc.sourceRefs` without inflating D03 independent samples!).
    const normalizedEntry: CognitiveEvidenceEntry = {
      ...input.evidence,
      ...(differingObservationNote ? { note: differingObservationNote } : {}),
      ...(extraRefs.length > 0 ? { sourceRefs: Array.from(new Set([input.evidence.sourceRef, ...extraRefs])) } : {}),
    };
    const nextEvidence = [...prevEvidence];
    // D03: deduplicate repeated retries within the same taskId (count 1 independent sample per taskId).
    const duplicate = normalizedEntry.taskId
      ? nextEvidence.some((e) => e.taskId === normalizedEntry.taskId && e.role === normalizedEntry.role)
      : nextEvidence.some((e) => e.sourceRef === normalizedEntry.sourceRef && e.role === normalizedEntry.role);
    if (!duplicate) nextEvidence.push(normalizedEntry);

    // F02: When attaching a counterexample to an existing candidate, preserve the original observation body
    // and record the correction reason inside evidence.note rather than overwriting the original claim!
    // When reinforcing an existing candidate with a second phrasing, keep the richer body (shorter phrasing stays in evidence.note).
    const preservedBody = existing
      ? (input.evidence.role === "counterexample"
          ? existing.body
          : (body.length > existing.body.length ? body : existing.body))
      : body;
    const allSourceRefs = Array.from(new Set([
      ...(existing?.sourceRefs ?? []),
      normalizedEntry.sourceRef,
      ...(normalizedEntry.sourceRefs ?? []),
    ]));

    const now = new Date().toISOString();
    const id = existing?.id ?? input.id?.trim() ?? `cand_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const filePath = existing?.filePath ?? this.resolveCandidatePath(id, visibility);
    const nextDoc: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> = {
      id,
      version: existing ? existing.version + 1 : 1,
      kind: "candidate",
      key: null,
      entityKey: null,
      scope: existing ? existing.scope : scope,
      visibility: existing ? existing.visibility : visibility,
      authority: existing ? existing.authority : authority,
      state: "candidate",
      currentStatus: null,
      classification: input.classification ?? existing?.classification ?? null,
      validFrom: null,
      validTo: null,
      title: existing?.title || input.title || "",
      body: preservedBody,
      sourceRefs: allSourceRefs,
      evidence: nextEvidence,
      supersedes: existing ? `${existing.id}@${existing.version}` : null,
      promotedTo: existing?.promotedTo ?? null,
      lastEventKey: input.idempotencyKey ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    return this.writeGenericDocument(filePath, existing, nextDoc);
  }

  /**
   * Consolidates duplicate active candidates that share the same `(visibility, scope, authority, normalizedTitle)`.
   * Preserves all unique evidence entries and sourceRefs on the earliest primary candidate and marks absorbed
   * duplicates as `state: "superseded"` with `promotedTo: <primaryId>`.
   */
  public consolidateDuplicateCandidates(): {
    mergedGroups: number;
    primaryIds: string[];
    supersededIds: string[];
  } {
    const activeCandidates = this.scanAll().filter(
      (d) => d.kind === "candidate" && d.state === "candidate" && !d.promotedTo,
    );
    const groups = new Map<string, VaultDocument[]>();
    for (const doc of activeCandidates) {
      const normTitle = normalizeCandidateTitle(doc.title);
      if (normTitle.length < 2) continue;
      const key = `${canonicalVisibilitySignature(doc.visibility)}|${canonicalScopeSignature(doc.scope)}|${doc.authority}|${normTitle}`;
      const list = groups.get(key) ?? [];
      list.push(doc);
      groups.set(key, list);
    }

    let mergedGroups = 0;
    const primaryIds: string[] = [];
    const supersededIds: string[] = [];
    const now = new Date().toISOString();

    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const primary = group[0]!;
      const secondaries = group.slice(1);

      const mergedEvidence: CognitiveEvidenceEntry[] = [...(primary.evidence ?? [])];
      const mergedRefs = new Set<string>(primary.sourceRefs);
      let mergedBody = primary.body;

      for (const sec of secondaries) {
        for (const ref of sec.sourceRefs) mergedRefs.add(ref);
        const secEntries = sec.evidence && sec.evidence.length > 0
          ? sec.evidence
          : [{
              sourceRef: sec.sourceRefs[0] ?? `candidate:${sec.id}`,
              occurredAt: sec.createdAt,
              origin: sec.authority === "external_untrusted" ? "web" as const : "user" as const,
              role: "support" as const,
            }];
        let attachedBodyNote = false;
        for (const rawEv of secEntries) {
          const ev: CognitiveEvidenceEntry = !attachedBodyNote && rawEv.role !== "counterexample" && sec.body !== mergedBody && !rawEv.note
            ? { ...rawEv, note: sec.body.slice(0, 300) }
            : rawEv;
          if (ev.note && sec.body !== mergedBody) attachedBodyNote = true;
          const dup = ev.taskId
            ? mergedEvidence.some((e) => e.taskId === ev.taskId && e.role === ev.role)
            : mergedEvidence.some((e) => e.sourceRef === ev.sourceRef && e.role === ev.role);
          if (!dup) mergedEvidence.push(ev);
        }
        if (sec.body.length > mergedBody.length) {
          mergedBody = sec.body;
        }
      }

      const nextPrimary: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> = {
        id: primary.id,
        version: primary.version + 1,
        kind: "candidate",
        key: null,
        entityKey: null,
        scope: primary.scope,
        visibility: primary.visibility,
        authority: primary.authority,
        state: "candidate",
        currentStatus: null,
        classification: primary.classification,
        validFrom: null,
        validTo: null,
        title: primary.title,
        body: mergedBody,
        sourceRefs: Array.from(mergedRefs),
        evidence: mergedEvidence,
        supersedes: `${primary.id}@${primary.version}`,
        promotedTo: null,
        lastEventKey: primary.lastEventKey,
        createdAt: primary.createdAt,
        updatedAt: now,
      };
      const primaryWrite = this.writeGenericDocument(primary.filePath, primary, nextPrimary);
      if (!primaryWrite.ok) continue;

      mergedGroups += 1;
      primaryIds.push(primary.id);
      for (const sec of secondaries) {
        const nextSec: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> = {
          id: sec.id,
          version: sec.version + 1,
          kind: "candidate",
          key: null,
          entityKey: null,
          scope: sec.scope,
          visibility: sec.visibility,
          authority: sec.authority,
          state: "superseded",
          currentStatus: null,
          classification: sec.classification,
          validFrom: null,
          validTo: null,
          title: sec.title,
          body: sec.body,
          sourceRefs: sec.sourceRefs,
          evidence: sec.evidence,
          supersedes: `${sec.id}@${sec.version}`,
          promotedTo: primary.id,
          lastEventKey: sec.lastEventKey,
          createdAt: sec.createdAt,
          updatedAt: now,
        };
        const secWrite = this.writeGenericDocument(sec.filePath, sec, nextSec);
        if (secWrite.ok) supersededIds.push(sec.id);
      }
    }

    return { mergedGroups, primaryIds, supersededIds };
  }

  /**
   * Promotes a repeatedly verified user candidate into an active Preference Wiki page (`category: "preferences"`).
   * Enforces:
   * - R02: Never promotes on a single observation (`minSupport >= 2` unless `force: true`).
   * - D03: Support is counted by independent `(taskId || sourceRef)` samples.
   * - B02 / B05: `external_untrusted` authority or tool/web-only evidence NEVER promotes.
   * - Counterexamples block auto-promotion (`counterexampleCount === 0`).
   * - A10: Revoked candidates or sources NEVER promote.
   */
  public promoteCandidateToPreferenceWiki(
    candidateId: string,
    options: { minSupport?: number; force?: boolean } = {},
  ): CandidatePromotionResult {
    const candidate = this.readDocumentById(candidateId);
    if (!candidate || candidate.kind !== "candidate") {
      return { promoted: false, reason: "not_candidate", supportCount: 0, counterexampleCount: 0 };
    }
    const stats = countIndependentCandidateSupport(candidate);
    if (candidate.state !== "candidate" || candidate.promotedTo) {
      return {
        promoted: false,
        reason: "already_promoted_or_inactive",
        supportCount: stats.supportCount,
        counterexampleCount: stats.counterexampleCount,
      };
    }
    if (candidate.authority === "external_untrusted") {
      return {
        promoted: false,
        reason: "untrusted_authority",
        supportCount: stats.supportCount,
        counterexampleCount: stats.counterexampleCount,
      };
    }
    if (this.isRevoked({ itemId: candidate.id, sourceRefs: candidate.sourceRefs })) {
      return {
        promoted: false,
        reason: "revoked",
        supportCount: stats.supportCount,
        counterexampleCount: stats.counterexampleCount,
      };
    }
    if (stats.counterexampleCount > 0) {
      return {
        promoted: false,
        reason: "has_counterexample",
        supportCount: stats.supportCount,
        counterexampleCount: stats.counterexampleCount,
      };
    }
    const minSupport = Math.max(2, options.minSupport ?? 2);
    if (!options.force && stats.supportCount < minSupport) {
      return {
        promoted: false,
        reason: "insufficient_support",
        supportCount: stats.supportCount,
        counterexampleCount: stats.counterexampleCount,
      };
    }

    const visSig = canonicalVisibilitySignature(candidate.visibility);
    const scopeSig = canonicalScopeSignature(candidate.scope);
    const title = (candidate.title || candidate.body.slice(0, 36)).trim();
    const normTitle = normalizeCandidateTitle(title);
    const digest = sha256(`${visSig}|${scopeSig}|${normTitle || candidate.id}`).slice(0, 12);
    const entityKey = `pref:${digest}`;
    const slug = `pref_${digest}`;

    const supportEntries = (candidate.evidence ?? [])
      .filter((e) => e.role !== "counterexample" && e.origin === "user")
      .sort((a, b) => (b.occurredAt || "").localeCompare(a.occurredAt || ""));
    const newestDate = (supportEntries[0]?.occurredAt || candidate.updatedAt || new Date().toISOString()).slice(0, 10);
    const historyEntries = supportEntries.map((ev) => {
      const dateStr = (ev.occurredAt || candidate.updatedAt).slice(0, 10);
      const text = (ev.note?.trim() || candidate.body.trim()).slice(0, 300);
      return `- ${dateStr}：${text}（来源 \`${ev.sourceRef}\`）`;
    });
    const refsTag = candidate.sourceRefs.map((r) => `\`${r}\``).join("、");
    const currentSection = `- [status=confirmed_preference] ${candidate.body.trim()}（由 ${stats.supportCount} 次独立观察自动晋升${refsTag ? `；来源 ${refsTag}` : ""}）`;

    const wikiRes = this.upsertWikiPage({
      slug,
      category: "preferences",
      entityKey,
      scope: candidate.scope,
      visibility: candidate.visibility,
      authority: "inferred",
      currentStatus: "confirmed_preference",
      validFrom: newestDate,
      validTo: null,
      title,
      currentSection,
      historyEntries,
      sourceRefs: candidate.sourceRefs,
      classification: candidate.classification,
    });
    if (!wikiRes.ok) {
      return {
        promoted: false,
        reason: wikiRes.reason,
        supportCount: stats.supportCount,
        counterexampleCount: stats.counterexampleCount,
      };
    }

    const now = new Date().toISOString();
    const supersededCandidate: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> = {
      id: candidate.id,
      version: candidate.version + 1,
      kind: "candidate",
      key: null,
      entityKey: null,
      scope: candidate.scope,
      visibility: candidate.visibility,
      authority: candidate.authority,
      state: "superseded",
      currentStatus: null,
      classification: candidate.classification,
      validFrom: null,
      validTo: null,
      title: candidate.title,
      body: candidate.body,
      sourceRefs: candidate.sourceRefs,
      evidence: candidate.evidence,
      supersedes: `${candidate.id}@${candidate.version}`,
      promotedTo: wikiRes.document.id,
      lastEventKey: candidate.lastEventKey,
      createdAt: candidate.createdAt,
      updatedAt: now,
    };
    const candWrite = this.writeGenericDocument(candidate.filePath, candidate, supersededCandidate);
    return {
      promoted: true,
      reason: "promoted",
      supportCount: stats.supportCount,
      counterexampleCount: stats.counterexampleCount,
      wiki: wikiRes.document,
      candidate: candWrite.ok ? candWrite.document : candidate,
    };
  }

  /** User-authored freeform note (`memory/notes/` or `memory/side_chats/<id>/`). */
  public upsertNote(input: UpsertNoteInput): VaultWriteResult {
    const visibility = normalizeVisibility(input.visibility ?? { kind: "global" });
    const filePath = this.resolveNotePath(input.slug, visibility);
    const existing = this.scanAll().find((d) => (input.id && d.id === input.id) || d.filePath === filePath);
    const now = new Date().toISOString();
    const id = existing?.id ?? input.id?.trim() ?? `note_${sanitizeSegment(input.slug)}_${randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const nextDoc: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> = {
      id, version: existing ? existing.version + 1 : 1, kind: "note", key: null, entityKey: null,
      scope: normalizeScope(input.scope), visibility, authority: "user_explicit", state: "active",
      currentStatus: null, classification: input.classification ?? null, validFrom: null, validTo: null,
      title: input.title.trim(), body: input.body.trim(),
      sourceRefs: Array.from(new Set([...(existing?.sourceRefs ?? []), ...(input.sourceRefs ?? [])])),
      supersedes: existing ? `${existing.id}@${existing.version}` : null, promotedTo: null, lastEventKey: null,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    return this.writeGenericDocument(filePath, existing, nextDoc, input.expectedHash);
  }

  /** Reserved Phase 3 skill asset (`memory/skills/<slug>.md`). */
  public upsertSkill(input: UpsertSkillInput): VaultWriteResult {
    const visibility = normalizeVisibility(input.visibility ?? { kind: "global" });
    const filePath = this.resolveSkillPath(input.slug);
    const existing = this.scanAll().find((d) => (input.id && d.id === input.id) || d.filePath === filePath);
    const now = new Date().toISOString();
    const id = existing?.id ?? input.id?.trim() ?? `skill_${sanitizeSegment(input.slug)}`;
    const nextDoc: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> = {
      id, version: existing ? existing.version + 1 : 1, kind: "skill", key: null, entityKey: null,
      scope: normalizeScope(input.triggerScope), visibility, authority: "inferred", state: "active",
      currentStatus: null, classification: input.classification ?? null, validFrom: null, validTo: null,
      title: input.title.trim(), body: input.body.trim(),
      sourceRefs: Array.from(new Set([...(existing?.sourceRefs ?? []), ...(input.sourceRefs ?? [])])),
      triggerScope: normalizeScope(input.triggerScope), forbidWhen: input.forbidWhen ?? null,
      supersedes: existing ? `${existing.id}@${existing.version}` : null, promotedTo: input.promotedFrom ?? null,
      lastEventKey: null, createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    return this.writeGenericDocument(filePath, existing, nextDoc);
  }

  /**
   * V02 explicit sharing of ONE side-chat rule to target visibility (global or project):
   * Copies ONLY the explicit rule body (never raw side-chat transcript, summary, or unshared candidates!).
   */
  public shareSideChatRule(sideChatId: string, sideRuleId: string, targetVisibility: CognitiveVisibility): VaultWriteResult {
    const source = this.readDocumentById(sideRuleId);
    if (!source || source.kind !== "rule" || source.visibility.kind !== "side_chat" || source.visibility.id !== sideChatId) {
      return { ok: false, reason: "Side-chat rule not found in specified side chat." };
    }
    const targetVis = normalizeVisibility(targetVisibility);
    if (targetVis.kind === "side_chat") return { ok: false, reason: "Target visibility must be global or project." };
    return this.upsertRule({
      key: source.key ?? source.id,
      scope: source.scope,
      visibility: targetVis,
      authority: "user_explicit",
      title: source.title,
      body: source.body,
      sourceRefs: [`shared_rule:${source.id}@${source.version}`],
    });
  }

  /** T5 Item-Only Forget: writes item-scoped fsync'd tombstone FIRST (never revoking sibling items in the same session), then deletes target `.md` and snapshots. */
  public revokeAndForget(itemId: string, reason = "user_revoked"): { revoked: boolean; tombstone: RevocationTombstone | null } {
    const existing = this.readDocumentById(itemId);
    if (!existing) return { revoked: false, tombstone: null };
    const originDeviceId = this.syncOptions.localDeviceId?.();
    const syncClock = this.syncOptions.nextSyncClock?.();
    const tombstone: RevocationTombstone = {
      revokedAt: new Date().toISOString(),
      scopeKind: "item",
      itemId: existing.id,
      // Keep only fine-grained non-session source refs (for A10 async outbox dedupe); NEVER store coarse `session:` refs!
      sourceRefs: existing.sourceRefs.filter((r) => Boolean(r) && !r.startsWith("session:")),
      contentHash: existing.contentHash,
      reason,
      ...(originDeviceId ? { originDeviceId } : {}),
      ...(syncClock ? { syncClock } : {}),
    };
    this.appendRevocation(tombstone);
    try { if (fs.existsSync(existing.filePath)) fs.unlinkSync(existing.filePath); } catch { /* already gone */ }
    this.recordDeletedFile(existing.filePath, existing.id);
    const snapDir = path.join(this.historyDir, sanitizeSegment(existing.id));
    if (fs.existsSync(snapDir)) fs.rmSync(snapDir, { recursive: true, force: true });
    this.emitMutation({ action: "revoke", docId: existing.id, kind: existing.kind, version: existing.version, contentHash: existing.contentHash, sourceRefs: existing.sourceRefs, reason });
    return { revoked: true, tombstone };
  }

  /**
   * Unified surgical source-stripping helper shared identically by:
   * - `purgeSourceAndRewritePages` (#07)
   * - `enforceRevocationsOnDisk` during T6 manifest restore (#08)
   * - `invalidateSupersededSources` on user message edit (A09)
   */
  private stripSourcesFromDocument(
    doc: VaultDocument,
    revokedRefs: ReadonlySet<string>,
    attempt = 0,
  ): { action: "untouched" | "deleted" | "rewritten"; purgedSnapshots: number } {
    const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const textContainsRef = (text: string, ref: string): boolean => {
      const clean = ref.trim();
      if (!clean) return false;
      return new RegExp(`(?<![a-zA-Z0-9_-])${escapeRegExp(clean)}(?![a-zA-Z0-9_-])`).test(text);
    };

    // Always verify scanned `doc` against live disk BEFORE deciding delete vs rewrite!
    // If an external edit landed after scanning, re-parse the latest disk version and recompute matches from scratch.
    const liveRawBefore = readRawIfPresent(doc.filePath);
    if (liveRawBefore === null) return { action: "untouched", purgedSnapshots: 0 };
    const liveHashBefore = sha256(liveRawBefore);
    if (liveHashBefore !== doc.contentHash) {
      if (attempt >= 2) return { action: "untouched", purgedSnapshots: 0 };
      return this.stripSourcesFromDocument(parseVaultMarkdown(liveRawBefore, doc.filePath), revokedRefs, attempt + 1);
    }

    const matchingRefs = Array.from(revokedRefs).filter(
      (ref) => doc.sourceRefs.includes(ref) || textContainsRef(doc.body, ref),
    );
    if (matchingRefs.length === 0) return { action: "untouched", purgedSnapshots: 0 };

    const remainingRefs = doc.sourceRefs.filter((r) => !revokedRefs.has(r));
    const snapDir = path.join(this.historyDir, sanitizeSegment(doc.id));
    let purgedSnapshots = 0;

    const keepLine = (line: string) => !matchingRefs.some((ref) => textContainsRef(line, ref));
    const purgeMatchingSnapshots = () => {
      if (!fs.existsSync(snapDir)) return;
      for (const f of fs.readdirSync(snapDir)) {
        const p = path.join(snapDir, f);
        try {
          const rawSnap = fs.readFileSync(p, "utf8");
          if (matchingRefs.some((ref) => textContainsRef(rawSnap, ref))) {
            fs.unlinkSync(p);
            purgedSnapshots += 1;
          }
        } catch { /* ignore */ }
      }
    };

    const deleteWithVerify = (): { action: "untouched" | "deleted" | "rewritten"; purgedSnapshots: number } => {
      const latestRaw = readRawIfPresent(doc.filePath);
      if (latestRaw === null) {
        this.recordDeletedFile(doc.filePath, doc.id);
        return { action: "deleted", purgedSnapshots };
      }
      if (sha256(latestRaw) !== doc.contentHash) {
        if (attempt < 2) {
          return this.stripSourcesFromDocument(parseVaultMarkdown(latestRaw, doc.filePath), revokedRefs, attempt + 1);
        }
        return { action: "untouched", purgedSnapshots };
      }
      try {
        fs.unlinkSync(doc.filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          // Do NOT claim deletion or purge snapshots if unlinkSync failed (e.g. EPERM) and file remains on disk!
          return { action: "untouched", purgedSnapshots: 0 };
        }
      }
      this.recordDeletedFile(doc.filePath, doc.id);
      if (fs.existsSync(snapDir)) {
        purgedSnapshots += fs.readdirSync(snapDir).length;
        fs.rmSync(snapDir, { recursive: true, force: true });
      }
      return { action: "deleted", purgedSnapshots };
    };

    const writeWithVerify = (
      expectedHash: string,
      serialized: string,
      writtenMeta: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic">,
    ): { ok: true } | { ok: false; latestRaw: string | null } => {
      const conflict = atomicWriteFile(doc.filePath, serialized, () => checkVaultVersion(doc.filePath, expectedHash));
      if (conflict && !conflict.ok) return conflict;
      this.recordWrittenFile(doc.filePath, { ...writtenMeta, filePath: doc.filePath, contentHash: sha256(serialized), diagnostic: null });
      return { ok: true };
    };

    // Extract any custom external sections/lines outside standard `# Title` / `## 当前` / `## 历史` / `## 关联`
    // so external user notes (e.g. Obsidian edits) are NEVER discarded or duplicated during Wiki source stripping!
    const extractSurvivingExternalLines = (body: string): string[] => {
      const extra: string[] = [];
      let section: "top" | "current" | "history" | "links" | "custom" = "top";
      for (const rawLine of body.split(/\r?\n/)) {
        const t = rawLine.trim();
        if (t === "## 当前") { section = "current"; continue; }
        if (t === "## 历史") { section = "history"; continue; }
        if (t === "## 关联") { section = "links"; continue; }
        if (/^##\s+/.test(t)) {
          section = "custom";
          if (keepLine(rawLine)) extra.push(rawLine);
          continue;
        }
        if (section === "top" && /^#\s+/.test(t)) continue;
        if (section === "custom" || (section === "top" && t.length > 0)) {
          if (keepLine(rawLine)) extra.push(rawLine);
        }
      }
      return extra.join("\n").trim() ? extra : [];
    };

    if (doc.kind !== "episode") {
      return deleteWithVerify();
    }

    const sections = this.parseWikiSections(doc.body);
    let nextCurrent = sections.currentLines.filter(keepLine);
    let nextHistory = sections.historyLines.filter(keepLine);
    const nextLinks = sections.linkLines.filter(keepLine).map((l) => l.replace(/^- /, ""));
    const survivingExtra = extractSurvivingExternalLines(doc.body);
    let nextStatus = doc.currentStatus;
    let nextValidFrom = doc.validFrom;
    let nextLastEventAt = doc.lastEventAt ?? null;

    // Only delete an episode when NO surviving content remains in ANY section (`current`, `history`, `links`, or custom external sections).
    // Even if frontmatter `sourceRefs` has no remaining IDs, body-only user additions MUST be preserved!
    if (nextCurrent.length === 0 && nextHistory.length === 0 && nextLinks.length === 0 && survivingExtra.length === 0) {
      return deleteWithVerify();
    }

    if (nextCurrent.length === 0 && nextHistory.length > 0) {
      // Promote the most recent surviving history entry back to `## 当前` and restore its status AND date/lastEventAt (R07)!
      const promoted = nextHistory.shift()!;
      const dateMatch = /^-\s*(\d{4}-\d{2}-\d{2})/.exec(promoted);
      const promotedDate = dateMatch?.[1] ?? null;
      const cleanedPromoted = promoted.replace(/^-\s*(?:(?:\d{4}-\d{2}-\d{2}\s*[–-]\s*\d{4}-\d{2}-\d{2})|(?:截至\s*\d{4}-\d{2}-\d{2})|\d{4}-\d{2}-\d{2})[：:]\s*/, "");
      nextCurrent = [`- ${cleanedPromoted}`];
      const statusMatch = /\[status=([a-zA-Z0-9_-]+)\]/.exec(cleanedPromoted);
      nextStatus = statusMatch?.[1] ?? "known";
      nextValidFrom = promotedDate;
      nextLastEventAt = promotedDate;
    } else if (nextCurrent.length > 0) {
      const statusMatch = /\[status=([a-zA-Z0-9_-]+)\]/.exec(nextCurrent[0]!);
      if (statusMatch?.[1]) nextStatus = statusMatch[1];
    }

    const baseRebuilt = (nextCurrent.length > 0 || nextHistory.length > 0 || nextLinks.length > 0)
      ? this.renderWikiBody(doc.title || doc.id, nextCurrent.join("\n"), nextHistory, nextLinks)
      : `# ${doc.title || doc.id}`;
    const extraBlock = survivingExtra.join("\n").trim();
    const rebuiltBody = extraBlock ? `${baseRebuilt.trimEnd()}\n\n${extraBlock}` : baseRebuilt;

    const nextDoc = this.stampSyncMeta<Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic">>({
      ...doc,
      version: doc.version + 1,
      currentStatus: nextStatus,
      validFrom: nextValidFrom,
      lastEventAt: nextLastEventAt,
      body: rebuiltBody,
      sourceRefs: remainingRefs,
      supersedes: `${doc.id}@${doc.version}`,
      updatedAt: new Date().toISOString(),
    }, doc.contentHash);
    const serializedRewritten = serializeVaultMarkdown(nextDoc);
    const writeOut = writeWithVerify(doc.contentHash, serializedRewritten, nextDoc);
    if (!writeOut.ok) {
      if (writeOut.latestRaw !== null && attempt < 2) {
        return this.stripSourcesFromDocument(parseVaultMarkdown(writeOut.latestRaw, doc.filePath), revokedRefs, attempt + 1);
      }
      if (writeOut.latestRaw !== null) {
        const conflictPath = doc.filePath.replace(/\.md$/, `.conflict.${Date.now()}.md`);
        atomicWriteFile(conflictPath, serializedRewritten);
      }
      return { action: "untouched", purgedSnapshots };
    }

    purgeMatchingSnapshots();
    return { action: "rewritten", purgedSnapshots };
  }

  /**
   * T5 Surgical Forget by sourceRef (covers single-item files AND aggregate Wiki pages + snapshots, Red-Team P0-8 / #07):
   */
  public purgeSourceAndRewritePages(sourceRef: string, reason = "user_source_revoked"): {
    tombstone: RevocationTombstone; deletedIds: string[]; rewrittenIds: string[]; purgedSnapshots: number;
  } {
    const ref = sourceRef.trim();
    const originDeviceId = this.syncOptions.localDeviceId?.();
    const syncClock = this.syncOptions.nextSyncClock?.();
    const tombstone: RevocationTombstone = {
      revokedAt: new Date().toISOString(),
      scopeKind: "source",
      itemId: `source:${ref}`,
      sourceRefs: [ref],
      contentHash: sha256(ref),
      reason,
      ...(originDeviceId ? { originDeviceId } : {}),
      ...(syncClock ? { syncClock } : {}),
    };
    this.appendRevocation(tombstone);

    const deletedIds: string[] = [], rewrittenIds: string[] = [];
    let purgedSnapshots = 0;
    const refSet = new Set([ref]);

    for (const doc of this.scanAll()) {
      const res = this.stripSourcesFromDocument(doc, refSet);
      purgedSnapshots += res.purgedSnapshots;
      if (res.action === "deleted") deletedIds.push(doc.id);
      else if (res.action === "rewritten") rewrittenIds.push(doc.id);
    }

    this.emitMutation({ action: "purge_source", docId: `source:${ref}`, sourceRefs: [ref], reason });
    return { tombstone, deletedIds, rewrittenIds, purgedSnapshots };
  }

  /**
   * A09: Invalidates derived Wiki/candidate/note statements backed by edited/superseded user messages
   * without writing a permanent revocation tombstone (allows re-learning from the edited replacement!).
   */
  public invalidateSupersededSources(sourceRefs: readonly string[]): { deletedIds: string[]; rewrittenIds: string[]; purgedSnapshots: number } {
    const refSet = new Set(sourceRefs.map((r) => r.trim()).filter((r) => Boolean(r) && !r.startsWith("session:")));
    if (refSet.size === 0) return { deletedIds: [], rewrittenIds: [], purgedSnapshots: 0 };
    const deletedIds: string[] = [], rewrittenIds: string[] = [];
    let purgedSnapshots = 0;
    for (const doc of this.scanAll()) {
      // Never auto-delete explicit user rules solely because a message was regenerated; only derived/inferred docs or exact message-backed episodes/candidates!
      if (doc.kind === "rule" && doc.authority === "user_explicit") continue;
      const res = this.stripSourcesFromDocument(doc, refSet);
      purgedSnapshots += res.purgedSnapshots;
      if (res.action === "deleted") deletedIds.push(doc.id);
      else if (res.action === "rewritten") rewrittenIds.push(doc.id);
    }
    return { deletedIds, rewrittenIds, purgedSnapshots };
  }

  /**
   * Applies external revocations.jsonl after restoring an older backup so forgotten items NEVER resurrect (R11 / #08).
   * Shares the exact surgical rewrite logic with `purgeSourceAndRewritePages`:
   * - Item-scoped tombstone (`scopeKind: "item"`) deletes the target document completely.
   * - Source-scoped tombstone (`scopeKind: "source"`) surgically strips ONLY revoked sources, preserving surviving sources on multi-source Wiki pages!
   */
  public enforceRevocationsOnDisk(): { scrubbedFiles: number; scrubbedSnapshots: number } {
    const tombstones = this.readRevocations();
    if (!tombstones.length) return { scrubbedFiles: 0, scrubbedSnapshots: 0 };

    const revokedItemIds = new Set<string>();
    const revokedSourceRefs = new Set<string>();
    for (const t of tombstones) {
      const kind: "item" | "source" = t.scopeKind ?? (t.itemId.startsWith("source:") ? "source" : "item");
      if (kind === "source") {
        for (const r of t.sourceRefs) if (r && !r.startsWith("session:")) revokedSourceRefs.add(r);
      } else {
        revokedItemIds.add(t.itemId);
      }
    }

    let scrubbedFiles = 0, scrubbedSnapshots = 0;
    for (const doc of this.scanAll()) {
      if (revokedItemIds.has(doc.id)) {
        try { if (fs.existsSync(doc.filePath)) { fs.unlinkSync(doc.filePath); scrubbedFiles += 1; } } catch { /* ignore */ }
        this.recordDeletedFile(doc.filePath, doc.id);
        const snapDir = path.join(this.historyDir, sanitizeSegment(doc.id));
        if (fs.existsSync(snapDir)) {
          scrubbedSnapshots += fs.readdirSync(snapDir).length;
          fs.rmSync(snapDir, { recursive: true, force: true });
        }
        continue;
      }
      if (revokedSourceRefs.size > 0) {
        const res = this.stripSourcesFromDocument(doc, revokedSourceRefs);
        scrubbedSnapshots += res.purgedSnapshots;
        if (res.action === "deleted" || res.action === "rewritten") scrubbedFiles += 1;
      }
    }
    return { scrubbedFiles, scrubbedSnapshots };
  }

  /**
   * Grow-Only Set (G-Set) union of remote tombstones for multi-device offline bidirectional sync.
   * Always runs BEFORE remote `.md` merges so a forget on Device A wins over an un-synced copy on Device B (R11).
   */
  public mergeRemoteTombstones(remote: readonly RevocationTombstone[]): { merged: number; scrubbedFiles: number; scrubbedSnapshots: number } {
    if (!remote.length) return { merged: 0, scrubbedFiles: 0, scrubbedSnapshots: 0 };
    const existing = this.readRevocations();
    const seen = new Set(existing.map((t) => `${t.itemId}|${t.contentHash}`));
    let merged = 0;
    for (const item of remote) {
      if (!item?.itemId || !item?.contentHash) continue;
      const key = `${item.itemId}|${item.contentHash}`;
      if (seen.has(key)) continue;
      this.appendRevocation({
        revokedAt: item.revokedAt || new Date().toISOString(),
        itemId: item.itemId,
        sourceRefs: Array.isArray(item.sourceRefs) ? item.sourceRefs.map(String) : [],
        contentHash: item.contentHash,
        reason: item.reason || "remote_sync_revocation",
        ...(item.originDeviceId ? { originDeviceId: item.originDeviceId } : {}),
        ...(item.syncClock ? { syncClock: item.syncClock } : {}),
      });
      seen.add(key);
      merged += 1;
    }
    const scrubbed = this.enforceRevocationsOnDisk();
    return { merged, ...scrubbed };
  }

  /**
   * Conflict-safe bidirectional merge of a single remote 1C `.md` document:
   * - Enforces memoryDir path containment, schema validity, secret/injection guards & tombstones
   * - Fast-forwards cleanly when `remote.baseHash === local.contentHash`
   * - Preserves local when `local.baseHash === remote.contentHash`
   * - On true concurrent offline edits, NEVER overwrites local; writes `<name>.conflict.<deviceId>.<hash8>.md`
   */
  public mergeRemoteDocument(payload: SyncMarkdownDocumentPayload): RemoteMergeOutcome {
    const cleanRel = payload.relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanRel || cleanRel.includes("..") || !cleanRel.endsWith(".md") || /\.conflict\.[^/]+\.md$/.test(cleanRel)) {
      return { status: "rejected", reason: `Unsafe or non-canonical sync relative path: ${payload.relPath}` };
    }
    const targetPath = path.resolve(this.memoryDir, cleanRel);
    if (!targetPath.startsWith(`${this.memoryDir}${path.sep}`)) {
      return { status: "rejected", reason: `Sync path escapes memory directory: ${payload.relPath}` };
    }

    const remoteRaw = payload.rawMarkdown;
    const remoteHash = sha256(remoteRaw);
    const parsed = parseVaultMarkdown(remoteRaw, targetPath);
    if (parsed.state === "malformed") {
      return { status: "rejected", reason: `Malformed remote Markdown document (${payload.relPath}): ${parsed.diagnostic ?? "invalid"}` };
    }
    if (detectInlineSecretPattern([parsed.body]) || classifyLocalSensitivity(parsed.body).level === "secret") {
      return { status: "rejected", reason: "Remote document contains inline secret; refused." };
    }
    if (parsed.authority !== "external_untrusted" && INJECTION_PATTERNS.some((re) => re.test(parsed.body))) {
      return { status: "rejected", reason: "Remote document contains potential prompt injection; refused." };
    }

    const revoked = this.isRevoked({ itemId: parsed.id, sourceRefs: parsed.sourceRefs, contentHash: remoteHash });
    if (revoked) {
      return { status: "skipped_revoked", reason: `Document ${parsed.id} is revoked (${revoked.itemId}).` };
    }

    const local = this.readDocumentById(parsed.id) ?? (fs.existsSync(targetPath) ? parseVaultMarkdown(fs.readFileSync(targetPath, "utf8"), targetPath) : null);
    if (!local) {
      atomicWriteFile(targetPath, remoteRaw);
      this.recordWrittenFile(targetPath, parsed);
      return { status: "imported", filePath: targetPath };
    }
    if (local.contentHash === remoteHash) {
      return { status: "unchanged", filePath: local.filePath };
    }
    // R09: If both nodes independently produced semantically identical content (e.g. applying the same partial-forget tombstone),
    // converge cleanly as `unchanged` instead of emitting a false `.conflict.*.md` file!
    const semanticSig = (d: VaultDocument) => JSON.stringify({
      id: d.id,
      kind: d.kind,
      key: d.key,
      entityKey: d.entityKey,
      scope: normalizeScope(d.scope),
      visibility: normalizeVisibility(d.visibility),
      authority: d.authority,
      state: d.state,
      currentStatus: d.currentStatus,
      validFrom: d.validFrom,
      validTo: d.validTo,
      title: d.title,
      body: d.body,
      sourceRefs: [...d.sourceRefs].sort(),
    });
    if (semanticSig(local) === semanticSig(parsed)) {
      return { status: "unchanged", filePath: local.filePath };
    }

    const remoteBase = payload.baseHash ?? parsed.baseHash ?? null;
    if (remoteBase && remoteBase === local.contentHash) {
      const diskRaw = fs.existsSync(local.filePath) ? fs.readFileSync(local.filePath, "utf8") : null;
      const beforeHash = diskRaw !== null ? sha256(diskRaw) : "";
      // Verify disk still matches the remote's declared baseline (`remoteBase`) BEFORE snapshot too,
      // catching concurrent edits between scanning `local` and reading `diskRaw`.
      if (diskRaw === null || beforeHash !== remoteBase) {
        const remoteDeviceId = sanitizeSegment(payload.originDeviceId ?? parsed.originDeviceId ?? "peer");
        const conflictPath = local.filePath.replace(/\.md$/, `.conflict.${remoteDeviceId}.${remoteHash.slice(0, 8)}.md`);
        atomicWriteFile(conflictPath, remoteRaw);
        return {
          status: "conflict_fork",
          filePath: local.filePath,
          conflictPath,
          localHash: beforeHash,
          remoteHash,
          remoteDeviceId,
          reason: `Concurrent local edit on ${parsed.id} before sync fast-forward; preserved local copy and saved peer copy at ${path.basename(conflictPath)}.`,
        };
      }
      this.saveItemSnapshot(local.id, local.version, diskRaw);
      const conflict = atomicWriteFile(local.filePath, remoteRaw, () => checkVaultVersion(local.filePath, remoteBase));
      if (conflict && !conflict.ok) {
        const { latestHash } = conflict;
        const remoteDeviceId = sanitizeSegment(payload.originDeviceId ?? parsed.originDeviceId ?? "peer");
        const conflictPath = local.filePath.replace(/\.md$/, `.conflict.${remoteDeviceId}.${remoteHash.slice(0, 8)}.md`);
        atomicWriteFile(conflictPath, remoteRaw);
        return {
          status: "conflict_fork",
          filePath: local.filePath,
          conflictPath,
          localHash: latestHash,
          remoteHash,
          remoteDeviceId,
          reason: `Concurrent local edit on ${parsed.id} during sync fast-forward; preserved local copy and saved peer copy at ${path.basename(conflictPath)}.`,
        };
      }
      this.recordWrittenFile(local.filePath, { ...parsed, filePath: local.filePath });
      return { status: "fast_forward", filePath: local.filePath };
    }

    if (local.baseHash && local.baseHash === remoteHash) {
      return { status: "local_ahead", filePath: local.filePath };
    }

    const remoteDeviceId = sanitizeSegment(payload.originDeviceId ?? parsed.originDeviceId ?? "peer");
    const conflictPath = local.filePath.replace(/\.md$/, `.conflict.${remoteDeviceId}.${remoteHash.slice(0, 8)}.md`);
    atomicWriteFile(conflictPath, remoteRaw);
    return {
      status: "conflict_fork",
      filePath: local.filePath,
      conflictPath,
      localHash: local.contentHash,
      remoteHash,
      remoteDeviceId,
      reason: `Concurrent offline edit on ${parsed.id}; preserved local copy and saved peer copy at ${path.basename(conflictPath)}.`,
    };
  }

  /** Lists non-destructive `.conflict.*.md` files inside `memory/` for Phase 1.5 Conflict Diff UI. */
  public listConflictFiles(): Array<{
    conflictPath: string;
    relPath: string;
    baseRelPath: string;
    itemId: string | null;
    title: string;
    body: string;
    rawMarkdown: string;
    contentHash: string;
    updatedAt: string;
  }> {
    const roots = [this.rulesDir, this.sideChatsDir, this.wikiDir, this.notesDir, this.candidatesDir, this.skillsDir];
    const results: Array<{
      conflictPath: string; relPath: string; baseRelPath: string; itemId: string | null;
      title: string; body: string; rawMarkdown: string; contentHash: string; updatedAt: string;
    }> = [];
    const walkConflicts = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkConflicts(full);
        else if (entry.isFile() && /\.conflict\.[^/]+\.md$/.test(entry.name)) {
          const raw = fs.readFileSync(full, "utf8");
          const parsed = parseVaultMarkdown(raw, full);
          const relPath = path.relative(this.memoryDir, full).split(path.sep).join("/");
          const baseRelPath = relPath.replace(/\.conflict\.[^/]+\.md$/, ".md");
          results.push({
            conflictPath: full,
            relPath,
            baseRelPath,
            itemId: parsed.state === "malformed" ? null : parsed.id,
            title: parsed.title || path.basename(baseRelPath, ".md"),
            body: parsed.body,
            rawMarkdown: raw,
            contentHash: sha256(raw),
            updatedAt: fs.statSync(full).mtime.toISOString(),
          });
        }
      }
    };
    for (const r of roots) walkConflicts(r);
    return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Phase 1.5 UI in-place edit for any 1C Markdown Vault document (`rule`, `episode`, `note`, `candidate`, `skill`),
   * enforcing `If-Match` / `expectedHash` unless `force: true` is explicitly passed after user conflict review.
   */
  public updateDocumentBody(params: {
    id: string;
    title?: string;
    body: string;
    expectedHash?: string;
    force?: boolean;
  }): VaultWriteResult {
    const existing = this.readDocumentById(params.id);
    if (!existing) return { ok: false, reason: `Cognitive document not found: ${params.id}` };
    const nextBody = params.body.trim();
    if (!nextBody) return { ok: false, reason: "Document body cannot be empty." };
    const now = new Date().toISOString();
    const nextDoc: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> = {
      id: existing.id,
      version: existing.version + 1,
      kind: existing.kind,
      key: existing.key,
      entityKey: existing.entityKey,
      scope: existing.scope,
      visibility: existing.visibility,
      authority: existing.authority === "external_untrusted" ? "user_explicit" : existing.authority,
      state: existing.state === "paused_external_edit" ? "active" : existing.state,
      currentStatus: existing.currentStatus,
      classification: existing.classification,
      validFrom: existing.validFrom,
      validTo: existing.validTo,
      title: params.title !== undefined ? params.title.trim() : existing.title,
      body: nextBody,
      sourceRefs: existing.sourceRefs,
      ...(existing.evidence ? { evidence: existing.evidence } : {}),
      ...(existing.triggerScope ? { triggerScope: existing.triggerScope } : {}),
      ...(existing.forbidWhen ? { forbidWhen: existing.forbidWhen } : {}),
      supersedes: `${existing.id}@${existing.version}`,
      promotedTo: existing.promotedTo,
      lastEventKey: null,
      createdAt: existing.createdAt,
      updatedAt: now,
    };
    return this.writeGenericDocument(existing.filePath, existing, nextDoc, params.force ? undefined : params.expectedHash);
  }

  /** Resolves a `.conflict.*.md` copy after side-by-side comparison with optimistic hash checks (never blind force overwrite). */
  public resolveConflictFile(params: {
    conflictRelPath: string;
    action: "keep_local" | "use_conflict" | "save_merged";
    mergedBody?: string;
    expectedLocalHash?: string;
    expectedConflictHash?: string;
  }): {
    ok: boolean;
    conflict?: boolean;
    diskHash?: string;
    diskContent?: string;
    conflictHash?: string;
    conflictBody?: string;
    reason?: string;
    resolvedDoc?: VaultDocument | null;
  } {
    const cleanRel = params.conflictRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanRel || cleanRel.includes("..") || !/\.conflict\.[^/]+\.md$/.test(cleanRel)) {
      return { ok: false, reason: "Invalid conflict relative path." };
    }
    const conflictFull = path.resolve(this.memoryDir, cleanRel);
    if (!conflictFull.startsWith(`${this.memoryDir}${path.sep}`) || !fs.existsSync(conflictFull)) {
      return { ok: false, reason: "Conflict file not found." };
    }
    const baseRel = cleanRel.replace(/\.conflict\.[^/]+\.md$/, ".md");
    const baseFull = path.resolve(this.memoryDir, baseRel);
    if (!baseFull.startsWith(`${this.memoryDir}${path.sep}`)) {
      return { ok: false, reason: "Resolved base path escapes memory directory." };
    }

    const conflictRaw = fs.readFileSync(conflictFull, "utf8");
    const currentConflictHash = sha256(conflictRaw);
    const conflictDoc = parseVaultMarkdown(conflictRaw, conflictFull);
    const baseExists = fs.existsSync(baseFull);
    const baseRaw = baseExists ? fs.readFileSync(baseFull, "utf8") : null;
    const baseDoc = baseRaw !== null ? parseVaultMarkdown(baseRaw, baseFull) : null;
    const currentLocalHash = baseDoc?.contentHash ?? "";

    if (params.expectedLocalHash === undefined || params.expectedConflictHash === undefined || !params.expectedConflictHash.trim()) {
      return { ok: false, reason: "expectedLocalHash and expectedConflictHash are required." };
    }
    const expectedLocal = params.expectedLocalHash.trim();
    const expectedConflict = params.expectedConflictHash.trim();
    if (expectedLocal !== currentLocalHash || expectedConflict !== currentConflictHash) {
      return {
        ok: false,
        conflict: true,
        diskHash: currentLocalHash,
        diskContent: baseDoc?.body ?? "",
        conflictHash: currentConflictHash,
        conflictBody: conflictDoc.body,
        reason: "Document or conflict file changed externally during review; please inspect the latest version.",
      };
    }

    const recheckBoth = () => {
      const latestConflictRaw = fs.existsSync(conflictFull) ? fs.readFileSync(conflictFull, "utf8") : null;
      const latestConflictHash = latestConflictRaw !== null ? sha256(latestConflictRaw) : "";
      const latestBaseRaw = fs.existsSync(baseFull) ? fs.readFileSync(baseFull, "utf8") : null;
      const latestBaseDoc = latestBaseRaw !== null ? parseVaultMarkdown(latestBaseRaw, baseFull) : null;
      const latestLocalHash = latestBaseDoc?.contentHash ?? "";
      if (latestConflictRaw === null || latestLocalHash !== expectedLocal || latestConflictHash !== expectedConflict) {
        const latestConflictDoc = latestConflictRaw !== null ? parseVaultMarkdown(latestConflictRaw, conflictFull) : null;
        return {
          ok: false as const,
          conflict: true,
          diskHash: latestLocalHash,
          diskContent: latestBaseDoc?.body ?? "",
          conflictHash: latestConflictHash,
          conflictBody: latestConflictDoc?.body ?? "",
          reason: "Document or conflict file changed externally during resolution; preserved latest external changes.",
        };
      }
      return { ok: true as const };
    };

    const unlinkConflictIfUnchanged = () => {
      if (!fs.existsSync(conflictFull)) return;
      const latestConflictHash = sha256(fs.readFileSync(conflictFull, "utf8"));
      if (latestConflictHash === expectedConflict) {
        fs.unlinkSync(conflictFull);
      }
    };

    const buildUpdatedDoc = (existing: VaultDocument, nextTitle: string, nextBody: string): { ok: true; serialized: string; stamped: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> } | { ok: false; reason: string } => {
      const cleanBody = nextBody.trim();
      if (!cleanBody) return { ok: false, reason: "Document body cannot be empty." };
      if (detectInlineSecretPattern([cleanBody]) || classifyLocalSensitivity(cleanBody).level === "secret") {
        return { ok: false, reason: "Inline secret detected; refused to persist document." };
      }
      const nextAuthority = existing.authority === "external_untrusted" ? "user_explicit" : existing.authority;
      if (INJECTION_PATTERNS.some((re) => re.test(cleanBody))) {
        return { ok: false, reason: "Potential prompt injection detected; refused to persist document." };
      }
      const revoked = this.isRevoked({ itemId: existing.id, sourceRefs: existing.sourceRefs });
      if (revoked) return { ok: false, reason: `Refused to resurrect revoked item/source (${revoked.itemId}).` };
      const now = new Date().toISOString();
      const candidate: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic"> = {
        id: existing.id,
        version: existing.version + 1,
        kind: existing.kind,
        key: existing.key,
        entityKey: existing.entityKey,
        scope: existing.scope,
        visibility: existing.visibility,
        authority: nextAuthority,
        state: existing.state === "paused_external_edit" ? "active" : existing.state,
        currentStatus: existing.currentStatus,
        classification: existing.classification,
        validFrom: existing.validFrom,
        validTo: existing.validTo,
        title: nextTitle.trim() || existing.title,
        body: cleanBody,
        sourceRefs: existing.sourceRefs,
        ...(existing.evidence ? { evidence: existing.evidence } : {}),
        ...(existing.triggerScope ? { triggerScope: existing.triggerScope } : {}),
        ...(existing.forbidWhen ? { forbidWhen: existing.forbidWhen } : {}),
        supersedes: `${existing.id}@${existing.version}`,
        promotedTo: existing.promotedTo,
        lastEventKey: null,
        createdAt: existing.createdAt,
        updatedAt: now,
      };
      const stamped = this.stampSyncMeta(candidate, currentLocalHash || existing.contentHash);
      return { ok: true, serialized: serializeVaultMarkdown(stamped), stamped };
    };

    const commitBaseAndCleanup = (serialized: string, stampedMeta?: Omit<VaultDocument, "filePath" | "contentHash" | "diagnostic">) => {
      // Save pre-edit snapshot ONCE before writing tmp & running the final snapshot-free dual-hash check.
      if (baseDoc && baseRaw !== null) this.saveItemSnapshot(baseDoc.id, baseDoc.version, baseRaw);
      const conflict = atomicWriteFile(baseFull, serialized, recheckBoth);
      if (conflict && !conflict.ok) return conflict;
      unlinkConflictIfUnchanged();
      const written: VaultDocument = stampedMeta
        ? { ...stampedMeta, filePath: baseFull, contentHash: sha256(serialized), diagnostic: null }
        : parseVaultMarkdown(serialized, baseFull);
      this.recordWrittenFile(baseFull, written);
      this.emitMutation({
        action: "upsert",
        docId: written.id,
        kind: written.kind,
        version: written.version,
        state: written.state,
        contentHash: written.contentHash,
        unchanged: false,
        sourceRefs: written.sourceRefs,
      });
      return { ok: true as const, resolvedDoc: written };
    };

    if (params.action === "keep_local") {
      if (!baseExists) {
        return {
          ok: false,
          conflict: true,
          diskHash: "",
          diskContent: "",
          conflictHash: currentConflictHash,
          conflictBody: conflictDoc.body,
          reason: "Base document no longer exists on disk; choose use_conflict or save_merged to avoid losing the last copy.",
        };
      }
      const finalCheck = recheckBoth();
      if (!finalCheck.ok) return finalCheck;
      fs.unlinkSync(conflictFull);
      return { ok: true, resolvedDoc: baseDoc };
    }

    if (params.action === "use_conflict") {
      if (baseDoc && baseDoc.state !== "malformed") {
        const built = buildUpdatedDoc(baseDoc, conflictDoc.title || baseDoc.title, conflictDoc.body);
        if (!built.ok) return { ok: false, reason: built.reason };
        return commitBaseAndCleanup(built.serialized, built.stamped);
      }
      return commitBaseAndCleanup(conflictRaw);
    }

    // save_merged
    const merged = (params.mergedBody ?? "").trim();
    if (!merged) return { ok: false, reason: "Merged body cannot be empty." };
    if (baseDoc && baseDoc.state !== "malformed") {
      const built = buildUpdatedDoc(baseDoc, baseDoc.title, merged);
      if (!built.ok) return { ok: false, reason: built.reason };
      return commitBaseAndCleanup(built.serialized, built.stamped);
    }
    return { ok: false, reason: "Base document could not be parsed for merge." };
  }
}
