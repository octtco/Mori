import type {
  CognitiveAuthority, CognitiveEvidenceEntry, CognitiveKind, CognitiveScope, CognitiveState,
  CognitiveVisibility, SensitivityClassificationReserved,
} from "../../types.ts";
import { sha256, vaultFileId } from "./vault_identity.ts";

export { sha256 };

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

const NUMERIC_SCALAR = /^-?\d+(?:\.\d+)?$/;

function formatScalar(value: string | number | null): string {
  if (value === null) return "null";
  if (typeof value === "number") return String(value);
  if (NUMERIC_SCALAR.test(value) || ["~", "null", "true", "false"].includes(value)) return JSON.stringify(value);
  return /^[a-zA-Z0-9._:@/-]+$/.test(value) ? value : JSON.stringify(value);
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (NUMERIC_SCALAR.test(trimmed)) return Number(trimmed);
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
  const fallbackId = vaultFileId(filePath);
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
