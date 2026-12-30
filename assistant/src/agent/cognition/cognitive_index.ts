import { resolveSideChatCapabilities } from "./side_chat_policy.ts";
import type { KernelDatabase } from "../../kernel/db.ts";
import type {
  CognitiveAuthority, CognitiveIndexRecord, CognitiveKind, CognitiveScope, CognitiveState, CognitiveVisibility,
  ContextManifestMemoryCandidate, MessageRecord, StoredDataClass, TopicBoostSlot,
} from "../../types.ts";
import {
  type CandidatePromotionResult, type MarkdownVault, type TransitionEntityStateInput, type UpsertCandidateInput,
  type UpsertNoteInput, type UpsertRuleInput, type UpsertSkillInput, type UpsertWikiPageInput, type VaultDocument,
  type VaultWriteResult, normalizeScope, normalizeVisibility,
} from "./markdown_vault.ts";

function formatLocalTimestamp(isoOrDate: string | Date | null | undefined): string {
  const date = isoOrDate instanceof Date
    ? isoOrDate
    : typeof isoOrDate === "string" && isoOrDate.trim()
      ? new Date(isoOrDate)
      : null;
  if (!date || !Number.isFinite(date.getTime())) return "unknown-time";
  const pad = (n: number) => String(n).padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const tz = `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} ${tz}`;
}

export function extractLexicalTerms(text: string): string[] {
  const lower = text.toLowerCase();
  const terms = new Set<string>();
  for (const m of lower.matchAll(/[a-z0-9_]{2,32}/g)) terms.add(m[0]!);
  for (const run of lower.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const s = run[0]!;
    // #09: Always decompose CJK runs into pure overlapping 2-grams so short queries ("星轨拨盘")
    // match inside longer unspaced sentences ("讨论星轨拨盘阻尼细节") identically before and after backfill!
    for (let i = 0; i <= s.length - 2; i += 1) terms.add(s.slice(i, i + 2));
  }
  return Array.from(terms);
}

const GENERIC_CANDIDATE_TERMS = new Set<string>([
  "喜欢", "比较", "用户", "偏好", "候选", "观察", "什么", "这个", "那个", "可以", "不要", "没有", "一个", "一下", "方面", "元素", "设计", "内容",
  "之前", "现在", "就是", "还是", "不是", "应该", "问题", "怎么", "为什么", "我们", "你们", "自己", "刚才",
]);

const RETROSPECTIVE_OR_DRAFT_CUE_RE = /(?:之前|早先|刚才|上面|前面|上次|旧版|原文|草稿|短稿|改一下|第一句|其他不变|保留原文|earlier|previous|draft|original|before)/i;

type RowObj = Record<string, unknown>;
const str = (v: unknown, fb = "") => (v == null ? fb : String(v));
const opt = (v: unknown) => (v == null ? null : String(v));

function visibilityRank(kind: CognitiveVisibility["kind"]): number {
  return kind === "global" ? 2 : kind === "project" ? 1 : 0;
}

function isDocumentUnchangedInIndex(
  prev: CognitiveIndexRecord,
  doc: VaultDocument,
  effectiveState: CognitiveState,
  diagnostic: string | null,
  scope: CognitiveScope,
  vis: CognitiveVisibility,
): boolean {
  // Malformed documents synthesize `createdAt`/`updatedAt` as `now` on every parse (`parseVaultMarkdown`),
  // while `contentHash` already covers the exact raw bytes on disk.
  const timestampsUnchanged = effectiveState === "malformed"
    ? true
    : prev.createdAt === doc.createdAt && prev.updatedAt === doc.updatedAt;
  return prev.itemId === doc.id
    && prev.contentHash === doc.contentHash
    && prev.version === doc.version
    && prev.kind === doc.kind
    && prev.ruleKey === doc.key
    && prev.entityKey === doc.entityKey
    && prev.filePath === doc.filePath
    && prev.authority === doc.authority
    && prev.state === effectiveState
    && prev.currentStatus === doc.currentStatus
    && prev.classification === doc.classification
    && prev.validFrom === doc.validFrom
    && prev.validTo === doc.validTo
    && prev.title === doc.title
    && prev.body === doc.body
    && prev.supersedes === doc.supersedes
    && prev.promotedTo === doc.promotedTo
    && prev.diagnostic === diagnostic
    && timestampsUnchanged
    && JSON.stringify(prev.scope) === JSON.stringify(scope)
    && prev.visibility.kind === vis.kind
    && (prev.visibility.id ?? "") === (vis.id ?? "")
    && JSON.stringify(prev.sourceRefs) === JSON.stringify(doc.sourceRefs);
}

/**
 * One-way rebuildable derived index (SQLite `cognitive_index` + `lexical_terms` + `cognitive_fts`).
 * Strictly synchronized FROM `MarkdownVault` (sole writable SoT) — NEVER writes back to `.md`.
 */
export function allowedSessionIds(db: KernelDatabase, id: string, includeSideChats: boolean) {
  if (!includeSideChats || !resolveSideChatCapabilities(db.getSession(id)).allowGlobalIndexAndSearch) return [id];
  const sides = db.raw.query<{ session_id: string }, [string]>("SELECT session_id FROM side_chats WHERE parent_session_id = ?").all(id);
  return [id, ...sides.map(r => r.session_id).filter(sid => resolveSideChatCapabilities(db.getSession(sid)).allowGlobalIndexAndSearch)];
}

export function matchSnippet(content: string, query: string) {
  const text = content.replace(/\s+/gu, " ").trim();
  const lower = text.toLowerCase();
  const offsets = query.toLowerCase().split(/\s+/u).filter(Boolean)
    .map(term => lower.indexOf(term)).filter(offset => offset >= 0);
  const minOffset = offsets.length ? Math.min(...offsets) : 0;
  const chars = Array.from(text);
  const center = Array.from(text.slice(0, minOffset)).length;
  const start = Math.max(0, Math.min(center - 60, chars.length - 120));
  return (start ? "…" : "") + chars.slice(start, start + 120).join("") + (start + 120 < chars.length ? "…" : "");
}

export function searchAllowedMessages(db: KernelDatabase, id: string, query: string, includeSideChats: boolean, limit: number, sidesOnly = false) {
  const ids = allowedSessionIds(db, id, includeSideChats).slice(sidesOnly ? 1 : 0);
  const tokens = query.toLowerCase().trim().split(/\s+/u).filter(Boolean);
  if (!ids.length || !tokens.length) return { results: [], totalMatches: 0 };
  const rows = db.raw.query<{ id: string; title: string; channel: string; total: number }, (string | number)[]>(
    `SELECT m.id, s.title, s.channel, COUNT(*) OVER() AS total FROM messages m JOIN sessions s ON s.id=m.session_id
     WHERE m.session_id IN (SELECT value FROM json_each(?))
       AND m.status IN ('committed','interrupted')
       AND (m.session_id = ? OR m.data_class != 'restricted')
       AND CASE WHEN json_valid(m.metadata_json) THEN json_type(m.metadata_json, '$.superseded') END IS NOT 'true'
       AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE INSTR(LOWER(m.content), value) = 0)
     ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
  ).all(JSON.stringify(ids), id, JSON.stringify(tokens), Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 30);
  const results = rows.map(row => {
    const message = db.getMessage(row.id)!;
    return { message, sessionId: message.sessionId, sessionTitle: row.title, isSideChat: row.channel === "web_sidechat",
      snippet: matchSnippet(message.content, query) };
  });
  return { results, totalMatches: rows[0]?.total ?? 0 };
}

export class CognitiveIndex {
  private failNextUpsertError: string | null = null;
  private verifiedCompleteRowId = 0;
  private verifiedCursorState: string | null = null;

  constructor(
    private readonly db: KernelDatabase,
    public readonly vault: MarkdownVault,
  ) {
    // Composite covering index for fast kind+state+recency scans (e.g. episodes, memory notes, rules); exact 14 tables untouched.
    this.db.raw.exec("CREATE INDEX IF NOT EXISTS idx_cognitive_index_kind_state ON cognitive_index(kind, state, updated_at DESC)");
  }

  /** Test fault-injection hook for R08 (MD atomic write succeeds, SQLite index update fails). */
  public injectNextIndexFailure(message: string): void {
    this.failNextUpsertError = message;
  }

  public upsertRuleAndSync(input: UpsertRuleInput): VaultWriteResult & { syncPending?: boolean; syncError?: string } {
    const res = this.vault.upsertRule(input);
    if (!res.ok) return res;
    try {
      this.upsertDocument(res.document, { internalWrite: true });
      return res;
    } catch (err) {
      // T3 / R08: file is durably saved on disk; report "saved, sync pending" without duplicating on restart.
      return {
        ...res,
        syncPending: true,
        syncError: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public upsertWikiPageAndSync(input: UpsertWikiPageInput): VaultWriteResult & { syncPending?: boolean; syncError?: string } {
    const res = this.vault.upsertWikiPage(input);
    if (!res.ok) return res;
    try { this.upsertDocument(res.document, { internalWrite: true }); return res; }
    catch (err) { return { ...res, syncPending: true, syncError: err instanceof Error ? err.message : String(err) }; }
  }

  public transitionEntityStateAndSync(input: TransitionEntityStateInput): VaultWriteResult & { syncPending?: boolean; syncError?: string } {
    const res = this.vault.transitionEntityState(input);
    if (!res.ok) return res;
    try { this.upsertDocument(res.document, { internalWrite: true }); return res; }
    catch (err) { return { ...res, syncPending: true, syncError: err instanceof Error ? err.message : String(err) }; }
  }

  public upsertCandidateAndSync(input: UpsertCandidateInput): VaultWriteResult & { syncPending?: boolean; syncError?: string } {
    const res = this.vault.upsertCandidate(input);
    if (!res.ok) return res;
    try { this.upsertDocument(res.document, { internalWrite: true }); return res; }
    catch (err) { return { ...res, syncPending: true, syncError: err instanceof Error ? err.message : String(err) }; }
  }

  /**
   * Promotes an eligible repeatedly-observed user candidate to an active Preference Wiki page
   * and synchronizes both the new Wiki page and the superseded candidate into the derived index.
   */
  public promoteCandidateAndSync(
    candidateId: string,
    options: { minSupport?: number; force?: boolean } = {},
  ): CandidatePromotionResult & { syncPending?: boolean; syncError?: string } {
    const res = this.vault.promoteCandidateToPreferenceWiki(candidateId, options);
    if (!res.promoted) return res;
    let syncError: string | undefined;
    for (const doc of [res.wiki, res.candidate]) {
      if (!doc) continue;
      try {
        this.upsertDocument(doc, { internalWrite: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        syncError = syncError ? `${syncError}; ${msg}` : msg;
      }
    }
    return syncError ? { ...res, syncPending: true, syncError } : res;
  }

  /**
   * Consolidates duplicate active candidates with matching `(visibility, scope, authority, normalizedTitle)`
   * and promotes any eligible active candidates that have reached `minSupport` independent user observations.
   */
  public consolidateCandidatesAndPromote(options: { minSupport?: number } = {}): {
    mergedGroups: number;
    supersededIds: string[];
    promoted: Array<{ candidateId: string; wikiId: string; title: string; supportCount: number }>;
    syncPending?: boolean;
  } {
    const merged = this.vault.consolidateDuplicateCandidates();
    let syncPending = false;
    for (const id of [...merged.primaryIds, ...merged.supersededIds]) {
      const fresh = this.vault.readDocumentById(id);
      if (!fresh) continue;
      try { this.upsertDocument(fresh, { internalWrite: true }); }
      catch { syncPending = true; }
    }
    const promoted: Array<{ candidateId: string; wikiId: string; title: string; supportCount: number }> = [];
    const activeCandidates = this.vault.scanAll().filter(
      (d) => d.kind === "candidate" && d.state === "candidate" && !d.promotedTo,
    );
    for (const cand of activeCandidates) {
      const promo = this.promoteCandidateAndSync(cand.id, options);
      if (promo.syncPending) syncPending = true;
      if (promo.promoted && promo.wiki) {
        promoted.push({
          candidateId: cand.id,
          wikiId: promo.wiki.id,
          title: promo.wiki.title,
          supportCount: promo.supportCount,
        });
      }
    }
    return {
      mergedGroups: merged.mergedGroups,
      supersededIds: merged.supersededIds,
      promoted,
      ...(syncPending ? { syncPending: true } : {}),
    };
  }

  public upsertNoteAndSync(input: UpsertNoteInput): VaultWriteResult & { syncPending?: boolean; syncError?: string } {
    const res = this.vault.upsertNote(input);
    if (!res.ok) return res;
    try { this.upsertDocument(res.document, { internalWrite: true }); return res; }
    catch (err) { return { ...res, syncPending: true, syncError: err instanceof Error ? err.message : String(err) }; }
  }

  public upsertSkillAndSync(input: UpsertSkillInput): VaultWriteResult & { syncPending?: boolean; syncError?: string } {
    const res = this.vault.upsertSkill(input);
    if (!res.ok) return res;
    try { this.upsertDocument(res.document, { internalWrite: true }); return res; }
    catch (err) { return { ...res, syncPending: true, syncError: err instanceof Error ? err.message : String(err) }; }
  }

  public shareSideChatRuleAndSync(sideChatId: string, sideRuleId: string, targetVisibility: CognitiveVisibility): VaultWriteResult {
    const res = this.vault.shareSideChatRule(sideChatId, sideRuleId, targetVisibility);
    if (res.ok) this.upsertDocument(res.document, { internalWrite: true });
    return res;
  }

  public revokeAndForget(itemId: string, reason = "user_revoked"): { revoked: boolean } {
    const res = this.vault.revokeAndForget(itemId, reason);
    this.removeItem(itemId);
    return { revoked: res.revoked };
  }

  public purgeSourceAndSync(sourceRef: string, reason = "user_source_revoked") {
    const res = this.vault.purgeSourceAndRewritePages(sourceRef, reason);
    for (const id of res.deletedIds) this.removeItem(id);
    for (const id of res.rewrittenIds) {
      const fresh = this.vault.readDocumentById(id);
      if (fresh) this.upsertDocument(fresh, { internalWrite: true });
    }
    return res;
  }

  private resolveIndexState(
    doc: VaultDocument,
    prev: CognitiveIndexRecord | null,
    internalWrite: boolean,
  ): { effectiveState: CognitiveState; diagnostic: string | null; scope: CognitiveScope; vis: CognitiveVisibility } {
    let effectiveState: CognitiveState = doc.state;
    let diagnostic = doc.diagnostic;

    // Preserve `paused_external_edit` tamper lock across subsequent `syncFromVault()` scans while
    // disk bytes remain unchanged (prevents silent unpausing AND guarantees 0 SQLite writes on idle sweeps).
    if (!internalWrite && prev && prev.state === "paused_external_edit" && prev.contentHash === doc.contentHash && effectiveState !== "malformed") {
      effectiveState = "paused_external_edit";
      diagnostic = prev.diagnostic;
    }

    // External tamper / privilege-escalation guard (§6.1): external edits cannot silently escalate
    // authority to user_explicit or broaden visibility (e.g. side_chat -> global/project).
    if (!internalWrite && prev && prev.contentHash !== doc.contentHash && effectiveState !== "malformed") {
      const escalatedAuthority = prev.authority !== "user_explicit" && doc.authority === "user_explicit";
      const broadenedVisibility = visibilityRank(doc.visibility.kind) > visibilityRank(prev.visibility.kind)
        || (doc.visibility.kind === prev.visibility.kind && (doc.visibility.id ?? "") !== (prev.visibility.id ?? ""));
      if (escalatedAuthority || broadenedVisibility) {
        effectiveState = "paused_external_edit";
        diagnostic = escalatedAuthority
          ? "External edit attempted to escalate authority to user_explicit; paused pending in-app confirmation."
          : "External edit attempted to broaden visibility boundary; paused pending in-app confirmation.";
      }
    }

    const scope = normalizeScope(doc.scope);
    const vis = normalizeVisibility(doc.visibility);
    return { effectiveState, diagnostic, scope, vis };
  }

  public upsertDocument(
    doc: VaultDocument,
    opts: { internalWrite?: boolean; force?: boolean; existingItem?: CognitiveIndexRecord | null; inTransaction?: boolean } = {},
  ): CognitiveIndexRecord {
    if (this.failNextUpsertError) {
      const msg = this.failNextUpsertError;
      this.failNextUpsertError = null;
      throw new Error(msg);
    }

    const prev = opts.existingItem !== undefined ? opts.existingItem : this.getItem(doc.id);
    const { effectiveState, diagnostic, scope, vis } = this.resolveIndexState(doc, prev, Boolean(opts.internalWrite));

    if (!opts.force && prev && isDocumentUnchangedInIndex(prev, doc, effectiveState, diagnostic, scope, vis)) {
      return prev;
    }

    const scopeText = Object.entries(scope).map(([k, v]) => `${k}:${v}`).join(" ");
    // A10: Do NOT pollute candidate lexical_terms with internal English scope slugs (e.g. `domain:hardware/keyboard`)
    // so unrelated English technical queries ("keyboard event 监听函数") never falsely match Chinese preference candidates!
    const lexicalSource = doc.kind === "candidate"
      ? `${doc.title} ${doc.body}`
      : `${doc.title} ${doc.key ?? ""} ${doc.entityKey ?? ""} ${scopeText} ${doc.body}`;
    const terms = effectiveState === "active" || effectiveState === "candidate"
      ? extractLexicalTerms(lexicalSource)
      : [];

    const writeStatements = () => {
      this.db.raw.query(
        `INSERT INTO cognitive_index (
          item_id, version, kind, rule_key, entity_key, scope_json, visibility_kind, visibility_id,
          authority, state, current_status, classification, valid_from, valid_to, title, body,
          file_path, content_hash, source_refs_json, supersedes, promoted_to, diagnostic, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
          version=excluded.version, kind=excluded.kind, rule_key=excluded.rule_key, entity_key=excluded.entity_key,
          scope_json=excluded.scope_json, visibility_kind=excluded.visibility_kind, visibility_id=excluded.visibility_id,
          authority=excluded.authority, state=excluded.state, current_status=excluded.current_status,
          classification=excluded.classification, valid_from=excluded.valid_from, valid_to=excluded.valid_to,
          title=excluded.title, body=excluded.body, file_path=excluded.file_path, content_hash=excluded.content_hash,
          source_refs_json=excluded.source_refs_json, supersedes=excluded.supersedes, promoted_to=excluded.promoted_to,
          diagnostic=excluded.diagnostic, created_at=excluded.created_at, updated_at=excluded.updated_at`
      ).run(
        doc.id, doc.version, doc.kind, doc.key, doc.entityKey, JSON.stringify(scope), vis.kind, vis.id ?? "",
        doc.authority, effectiveState, doc.currentStatus, doc.classification, doc.validFrom, doc.validTo,
        doc.title, doc.body, doc.filePath, doc.contentHash, JSON.stringify(doc.sourceRefs), doc.supersedes,
        doc.promotedTo, diagnostic, doc.createdAt, doc.updatedAt,
      );

      this.db.raw.query("DELETE FROM lexical_terms WHERE source_kind = 'cognitive' AND source_id = ?").run(doc.id);
      const insTerm = this.db.raw.query(
        "INSERT OR IGNORE INTO lexical_terms (term, source_kind, source_id, session_id, visibility_kind, visibility_id, created_at) VALUES (?, 'cognitive', ?, '', ?, ?, ?)"
      );
      for (const term of terms) insTerm.run(term, doc.id, vis.kind, vis.id ?? "", doc.updatedAt);

      this.db.raw.query("DELETE FROM cognitive_fts WHERE item_id = ?").run(doc.id);
      if (effectiveState === "active" || effectiveState === "candidate") {
        this.db.raw.query("INSERT INTO cognitive_fts (item_id, title, body, scope_text) VALUES (?, ?, ?, ?)")
          .run(doc.id, doc.title || doc.key || "", doc.body, scopeText);
      }
    };

    if (opts.inTransaction) {
      writeStatements();
    } else {
      this.db.raw.transaction(writeStatements)();
    }

    return this.getItem(doc.id)!;
  }

  private deleteItemRows(itemId: string): void {
    this.db.raw.query("DELETE FROM cognitive_index WHERE item_id = ?").run(itemId);
    this.db.raw.query("DELETE FROM lexical_terms WHERE source_kind = 'cognitive' AND source_id = ?").run(itemId);
    this.db.raw.query("DELETE FROM cognitive_fts WHERE item_id = ?").run(itemId);
  }

  public removeItem(itemId: string): void {
    this.db.raw.transaction(() => {
      this.deleteItemRows(itemId);
    })();
  }

  /**
   * One-way reconciliation from `memory/**\/*.md` into SQLite derived tables.
   * - Heals any prior index write failure on restart without creating duplicates (R08).
   * - Detects external file deletion and pauses delivery WITHOUT writing permanent revocations (§6.1).
   * - Detects malformed external edits and pauses delivery with diagnostics (R07).
   * - Performs ZERO SQLite write transactions when all vault documents already match the derived index.
   */
  public syncFromVault(): { synced: number; pausedDeleted: number; malformed: number; written: number } {
    return this.syncFromVaultAndListDocs().sync;
  }

  /**
   * Reconciles `memory/**\/*.md` into SQLite derived tables in ONE vault scan and returns both the scanned
   * documents and sync stats (avoids duplicate `vault.scanAll()` on `GET /api/cognitive/docs`).
   */
  public syncFromVaultAndListDocs(): {
    docs: VaultDocument[];
    sync: { synced: number; pausedDeleted: number; malformed: number; written: number };
  } {
    const docs = this.vault.scanAll();
    const existingById = new Map(this.listItems().map((item) => [item.itemId, item]));
    const seenIds = new Set<string>();
    const toRemoveIds = new Set<string>();
    const docsToWrite: Array<{ doc: VaultDocument; prev: CognitiveIndexRecord | null }> = [];
    const toPauseDeletedIds: string[] = [];
    let synced = 0;
    let malformed = 0;

    for (const doc of docs) {
      // Never index an item whose id/source is explicitly revoked in revocations.jsonl.
      if (this.vault.isRevoked({ itemId: doc.id, sourceRefs: doc.sourceRefs, contentHash: doc.contentHash })) {
        if (existingById.has(doc.id) && !seenIds.has(doc.id)) {
          toRemoveIds.add(doc.id);
        }
        continue;
      }
      seenIds.add(doc.id);
      toRemoveIds.delete(doc.id);
      const prev = existingById.get(doc.id) ?? null;
      const { effectiveState, diagnostic, scope, vis } = this.resolveIndexState(doc, prev, false);
      synced += 1;
      if (effectiveState === "malformed") malformed += 1;
      if (prev && isDocumentUnchangedInIndex(prev, doc, effectiveState, diagnostic, scope, vis)) {
        continue;
      }
      docsToWrite.push({ doc, prev });
    }

    // External deletion != permanent forget (§6.1): pause delivery and clear search terms, NEVER write revocations.jsonl.
    for (const existing of existingById.values()) {
      if (seenIds.has(existing.itemId)) continue;
      if (this.vault.isRevoked({ itemId: existing.itemId })) {
        toRemoveIds.add(existing.itemId);
        continue;
      }
      if (existing.state !== "paused_external_delete") {
        toPauseDeletedIds.push(existing.itemId);
      }
    }

    const written = toRemoveIds.size + docsToWrite.length + toPauseDeletedIds.length;
    if (written === 0) {
      return { docs, sync: { synced, pausedDeleted: 0, malformed, written: 0 } };
    }

    const now = new Date().toISOString();
    this.db.raw.transaction(() => {
      for (const itemId of toRemoveIds) {
        this.deleteItemRows(itemId);
      }
      for (const { doc, prev } of docsToWrite) {
        this.upsertDocument(doc, { internalWrite: false, existingItem: prev, inTransaction: true });
      }
      if (toPauseDeletedIds.length > 0) {
        const pauseStmt = this.db.raw.query(
          "UPDATE cognitive_index SET state = 'paused_external_delete', diagnostic = 'Source Markdown file deleted externally; paused without permanent revocation.', updated_at = ? WHERE item_id = ?"
        );
        const delTermsStmt = this.db.raw.query("DELETE FROM lexical_terms WHERE source_kind = 'cognitive' AND source_id = ?");
        const delFtsStmt = this.db.raw.query("DELETE FROM cognitive_fts WHERE item_id = ?");
        for (const itemId of toPauseDeletedIds) {
          pauseStmt.run(now, itemId);
          delTermsStmt.run(itemId);
          delFtsStmt.run(itemId);
        }
      }
    })();

    return { docs, sync: { synced, pausedDeleted: toPauseDeletedIds.length, malformed, written } };
  }

  /** Drops and rebuilds all derived cognitive index rows solely from disk Markdown files. */
  public rebuildFromScratch(): { synced: number; malformed: number } {
    this.db.raw.transaction(() => {
      this.db.raw.query("DELETE FROM cognitive_index").run();
      this.db.raw.query("DELETE FROM lexical_terms WHERE source_kind = 'cognitive'").run();
      this.db.raw.query("DELETE FROM cognitive_fts").run();
    })();
    const res = this.syncFromVault();
    return { synced: res.synced, malformed: res.malformed };
  }

  public getItem(itemId: string): CognitiveIndexRecord | null {
    const r = this.db.raw.query<RowObj, [string]>("SELECT * FROM cognitive_index WHERE item_id = ?").get(itemId);
    return r ? this.mapRow(r) : null;
  }

  public listItems(filter?: { kind?: CognitiveKind; state?: CognitiveState; visibilityKind?: CognitiveVisibility["kind"] }): CognitiveIndexRecord[] {
    const clauses: string[] = [], args: string[] = [];
    if (filter?.kind) { clauses.push("kind = ?"); args.push(filter.kind); }
    if (filter?.state) { clauses.push("state = ?"); args.push(filter.state); }
    if (filter?.visibilityKind) { clauses.push("visibility_kind = ?"); args.push(filter.visibilityKind); }
    return this.db.raw.query<RowObj, string[]>(
      `SELECT * FROM cognitive_index ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY updated_at DESC, item_id ASC`
    ).all(...args).map((r) => this.mapRow(r));
  }

  public searchByLexicalTerms(query: string, limit = 12): CognitiveIndexRecord[] {
    const terms = extractLexicalTerms(query);
    if (!terms.length) return [];
    const placeholders = terms.map(() => "?").join(", ");
    const rows = this.db.raw.query<RowObj, [...string[], number]>(
      `SELECT ci.*, COUNT(DISTINCT lt.term) AS match_count
       FROM lexical_terms lt
       JOIN cognitive_index ci ON ci.item_id = lt.source_id
       WHERE lt.source_kind = 'cognitive' AND lt.term IN (${placeholders}) AND ci.state = 'active'
       GROUP BY ci.item_id
       ORDER BY match_count DESC, ci.updated_at DESC
       LIMIT ?`
    ).all(...terms, Math.min(Math.max(1, limit), 50));
    return rows.map((r) => this.mapRow(r));
  }

  // --- Dual-Source Message Lexical Index (`lexical_terms` source_kind='message', D01 100k short-token search) ---

  public indexMessage(msg: Pick<MessageRecord, "id" | "sessionId" | "content" | "createdAt" | "dataClass">): void {
    // V05: never index legacy restricted messages into general search index.
    if (msg.dataClass === "restricted" || !resolveSideChatCapabilities(this.db.getSession(msg.sessionId)).allowGlobalIndexAndSearch) return;
    const terms = extractLexicalTerms(msg.content);
    if (!terms.length) return;
    this.db.raw.transaction(() => {
      this.db.raw.query("DELETE FROM lexical_terms WHERE source_kind = 'message' AND source_id = ?").run(msg.id);
      const ins = this.db.raw.query(
        "INSERT OR IGNORE INTO lexical_terms (term, source_kind, source_id, session_id, visibility_kind, visibility_id, created_at) VALUES (?, 'message', ?, ?, 'global', '', ?)"
      );
      for (const t of terms) ins.run(t, msg.id, msg.sessionId, msg.createdAt);
    })();
  }

  public indexMessagesBatch(messages: ReadonlyArray<Pick<MessageRecord, "id" | "sessionId" | "content" | "createdAt" | "dataClass">>): number {
    let indexed = 0;
    const ins = this.db.raw.query(
      "INSERT OR IGNORE INTO lexical_terms (term, source_kind, source_id, session_id, visibility_kind, visibility_id, created_at) VALUES (?, 'message', ?, ?, 'global', '', ?)"
    );
    this.db.raw.transaction(() => {
      for (const msg of messages) {
        if (msg.dataClass === "restricted" || !resolveSideChatCapabilities(this.db.getSession(msg.sessionId)).allowGlobalIndexAndSearch) continue;
        const terms = extractLexicalTerms(msg.content);
        for (const t of terms) ins.run(t, msg.id, msg.sessionId, msg.createdAt);
        indexed += 1;
      }
    })();
    return indexed;
  }

  /**
   * Lists VaultMemory notes (`kind = 'note'` with `scope.domain LIKE 'memory:%'`) directly from SQLite
   * `cognitive_index` instead of rescanning the entire MarkdownVault on every turn.
   */
  public listMemoryNotes(options: { activeOnly?: boolean } = {}): CognitiveIndexRecord[] {
    const stateClause = options.activeOnly ? "AND state = 'active'" : "";
    const rows = this.db.raw.query<RowObj, []>(
      `SELECT * FROM cognitive_index
       WHERE kind = 'note'
         ${stateClause}
         AND COALESCE(json_extract(scope_json, '$.domain'), '') LIKE 'memory:%'
       ORDER BY updated_at DESC, item_id ASC`,
    ).all();
    const out: CognitiveIndexRecord[] = [];
    for (const r of rows) {
      const item = this.mapRow(r);
      if (this.vault.isRevoked({ itemId: item.itemId, sourceRefs: item.sourceRefs, contentHash: item.contentHash })) {
        continue;
      }
      out.push(item);
    }
    return out;
  }

  public removeMessageIndex(messageId: string): void {
    this.db.raw.query("DELETE FROM lexical_terms WHERE source_kind = 'message' AND source_id = ?").run(messageId);
    this.verifiedCompleteRowId = 0;
  }

  public removeSessionMessageIndexes(sessionId: string): void {
    this.db.raw.query("DELETE FROM lexical_terms WHERE source_kind = 'message' AND session_id = ?").run(sessionId);
    this.verifiedCompleteRowId = 0;
  }

  /**
   * Resumable incremental message lexical backfill (`state.json` cursor + completion marker).
   * Ensures upgraded databases index all historical committed messages without losing pre-upgrade records.
   */
  public backfillMessages(options: { batchSize?: number; reset?: boolean } = {}): { indexed: number; done: boolean; cursorRowId: number } {
    const batchSize = Math.min(Math.max(50, options.batchSize ?? 500), 5000);
    if (options.reset) {
      this.db.deleteState("message_lexical_backfill_cursor");
      this.db.deleteState("message_lexical_backfill_complete");
      this.verifiedCompleteRowId = 0;
      this.verifiedCursorState = null;
    }
    const excluded = this.db.listSessions("bot", { includeSideChats: true }).filter(s => !resolveSideChatCapabilities(s).allowGlobalIndexAndSearch);
    for (const session of excluded) this.removeSessionMessageIndexes(session.id);
    const rawCursor = Number(this.db.getState("message_lexical_backfill_cursor") ?? "0");
    const cursor = Number.isFinite(rawCursor) && rawCursor > 0 ? Math.floor(rawCursor) : 0;

    type BackfillRow = { rowid: number; id: string; session_id: string; content: string; data_class: string; metadata_json: string; created_at: string };
    const rows = this.db.raw.query<BackfillRow, [number, string, number]>(
      `SELECT rowid, id, session_id, content, data_class, metadata_json, created_at
       FROM messages
       WHERE rowid > ? AND session_id NOT IN (SELECT value FROM json_each(?))
         AND status IN ('committed', 'interrupted')
       ORDER BY rowid ASC
       LIMIT ?`
    ).all(cursor, JSON.stringify(excluded.map(s => s.id)), batchSize);

    if (rows.length === 0) {
      if (this.db.getState("message_lexical_backfill_complete") !== "true") {
        this.db.setState("message_lexical_backfill_complete", "true");
      }
      return { indexed: 0, done: true, cursorRowId: cursor };
    }

    const toIndex: Array<Pick<MessageRecord, "id" | "sessionId" | "content" | "dataClass" | "createdAt">> = [];
    let lastRowId = cursor;
    for (const r of rows) {
      lastRowId = r.rowid;
      if (r.data_class === "restricted") continue;
      let superseded = false;
      try { superseded = (JSON.parse(r.metadata_json || "{}") as { superseded?: boolean }).superseded === true; } catch { /* ignore */ }
      if (superseded) continue;
      if (r.content.trim()) {
        const dc = r.data_class === "public" ? "public" : "personal";
        toIndex.push({ id: r.id, sessionId: r.session_id, content: r.content, dataClass: dc, createdAt: r.created_at });
      }
    }

    const indexed = toIndex.length ? this.indexMessagesBatch(toIndex) : 0;
    this.db.setState("message_lexical_backfill_cursor", String(lastRowId));
    const done = rows.length < batchSize;
    this.db.setState("message_lexical_backfill_complete", done ? "true" : "false");
    if (done) {
      this.verifiedCompleteRowId = Math.max(this.verifiedCompleteRowId, lastRowId);
      this.verifiedCursorState = String(lastRowId);
    }
    return { indexed, done, cursorRowId: lastRowId };
  }

  /**
   * Verifies that historical message backfill completed AND no committed non-restricted messages
   * with extractable lexical terms are missing from `lexical_terms`.
   * Skips punctuation/emoji-only messages (e.g. `"……"`) that legitimately produce 0 lexical terms
   * and advances an in-memory rowid watermark so repeated checks stay O(1) with 0 disk writes.
   */
  public isMessageIndexComplete(): boolean {
    if (this.db.getState("message_lexical_backfill_complete") !== "true") return false;
    const rawCursor = this.db.getState("message_lexical_backfill_cursor") ?? "0";
    if (this.verifiedCursorState !== rawCursor) {
      this.verifiedCompleteRowId = 0;
      this.verifiedCursorState = rawCursor;
    }

    const maxRow = this.db.raw.query<{ max_id: number }, []>(
      "SELECT COALESCE(MAX(rowid), 0) AS max_id FROM messages",
    ).get();
    const maxMessageRowId = Number(maxRow?.max_id ?? 0);
    if (this.verifiedCompleteRowId >= maxMessageRowId) {
      return true;
    }

    let scanAfter = this.verifiedCompleteRowId;
    while (scanAfter < maxMessageRowId) {
      const missingBatch = this.db.raw.query<{ rowid: number; session_id: string; content: string }, [number]>(
        `SELECT m.rowid, m.session_id, m.content FROM messages m
         WHERE m.rowid > ?
           AND m.status IN ('committed', 'interrupted')
           AND m.data_class != 'restricted'
           AND LENGTH(TRIM(m.content)) >= 2
           AND (m.metadata_json IS NULL OR m.metadata_json NOT LIKE '%"superseded":true%')
           AND NOT EXISTS (SELECT 1 FROM lexical_terms lt WHERE lt.source_kind = 'message' AND lt.source_id = m.id)
         ORDER BY m.rowid ASC
         LIMIT 50`,
      ).all(scanAfter);

      if (missingBatch.length === 0) {
        this.verifiedCompleteRowId = maxMessageRowId;
        return true;
      }

      for (const row of missingBatch) {
        if (resolveSideChatCapabilities(this.db.getSession(row.session_id)).allowGlobalIndexAndSearch && extractLexicalTerms(row.content).length > 0) {
          return false;
        }
        scanAfter = row.rowid;
      }
      if (missingBatch.length < 50) {
        this.verifiedCompleteRowId = maxMessageRowId;
        return true;
      }
    }

    this.verifiedCompleteRowId = maxMessageRowId;
    return true;
  }

  private mapMessageRow(r: RowObj): MessageRecord {
    let metadata: Record<string, unknown> = {};
    if (typeof r.metadata_json === "string" && r.metadata_json) {
      try {
        const parsed = JSON.parse(r.metadata_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          metadata = parsed as Record<string, unknown>;
        }
      } catch {
        // Ignore malformed message metadata JSON.
      }
    }
    return {
      id: str(r.id),
      sessionId: str(r.session_id),
      role: str(r.role) as MessageRecord["role"],
      content: str(r.content),
      status: str(r.status) as MessageRecord["status"],
      dataClass: str(r.data_class, "personal") as StoredDataClass,
      metadata,
      createdAt: str(r.created_at),
      updatedAt: str(r.updated_at),
    };
  }

  /**
   * D01: Indexed short-token / 2-gram Chinese message search (`星轨` across 100k messages).
   * Uses `GROUP BY +lt.source_id` so SQLite drives via `idx_lexical_term_session` instead of scanning
   * `idx_lexical_source`, and computes exact totalMatches + hydrated messages in a single query (0 N+1).
   */
  public searchMessagesIndexed(params: {
    sessionId: string;
    query: string;
    includeSideChats?: boolean;
    limit?: number;
  }): { totalMatches: number; messages: MessageRecord[] } {
    const rawTokens = params.query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    const terms = extractLexicalTerms(params.query);
    if (!terms.length || !rawTokens.length) return { totalMatches: 0, messages: [] };
    const limit = Math.min(Math.max(1, params.limit ?? 30), 100);
    const sessionIds = allowedSessionIds(this.db, params.sessionId, params.includeSideChats !== false);
    if (!resolveSideChatCapabilities(this.db.getSession(params.sessionId)).allowGlobalIndexAndSearch) {
      const hits = searchAllowedMessages(this.db, params.sessionId, params.query, false, limit);
      return { messages: hits.results.map(r => r.message), totalMatches: hits.totalMatches };
    }

    const termPlaceholders = terms.map(() => "?").join(", ");
    const sessPlaceholders = sessionIds.map(() => "?").join(", ");
    // #09: Post-verify contiguous case-insensitive substring match via SQLite INSTR on the indexed candidate set,
    // ensuring exact parity between totalMatches, pagination, and unindexed fallback while keeping D01 indexed speed!
    const instrClauses = rawTokens.map(() => "INSTR(LOWER(m.content), ?) > 0").join(" AND ");
    const rows = this.db.raw.query<RowObj & { total_matches: number }, (string | number)[]>(
      `WITH candidates AS (
         SELECT lt.source_id
         FROM lexical_terms lt
         WHERE lt.source_kind = 'message'
           AND lt.session_id IN (${sessPlaceholders})
           AND lt.term IN (${termPlaceholders})
         GROUP BY +lt.source_id
         HAVING COUNT(DISTINCT lt.term) = ?
       )
       SELECT m.id, m.session_id, m.role, m.content, m.status, m.data_class, m.metadata_json, m.created_at, m.updated_at,
              COUNT(*) OVER() AS total_matches
       FROM candidates c
       JOIN messages m ON m.id = c.source_id
       WHERE m.status IN ('committed', 'interrupted')
         AND m.data_class != 'restricted'
         AND (m.metadata_json IS NULL OR m.metadata_json NOT LIKE '%"superseded":true%')
         AND ${instrClauses}
       ORDER BY m.created_at DESC, m.rowid DESC
       LIMIT ?`,
    ).all(...sessionIds, ...terms, terms.length, ...rawTokens, limit);

    if (rows.length === 0) return { totalMatches: 0, messages: [] };
    const totalMatches = Number(rows[0]!.total_matches ?? rows.length);
    const messages: MessageRecord[] = [];
    for (const row of rows) {
      const msg = this.mapMessageRow(row);
      if (msg.metadata.superseded !== true && msg.dataClass !== "restricted") {
        messages.push(msg);
      }
    }
    return { totalMatches, messages };
  }

  /**
   * Visibility- & Scope-aware cognitive recall for Wiki pages, notes, and strictly domain-gated candidates.
   * Reserves `topicBoost?: TopicBoostSlot` (Phase 3 3-arm offline replay; betaMax <= 0.20 + global diversity slot).
   */
  public invalidateSupersededSources(sourceRefs: readonly string[]): { deletedIds: string[]; rewrittenIds: string[]; purgedSnapshots: number } {
    const res = this.vault.invalidateSupersededSources(sourceRefs);
    if (res.deletedIds.length || res.rewrittenIds.length) {
      this.syncFromVault();
    }
    return res;
  }

  public recallCognitiveContext(params: {
    query: string;
    sessionId: string;
    sideChatId?: string | null;
    projectId?: string | null;
    domain?: string | null;
    limit?: number;
    allowRestricted?: boolean;
    topicBoost?: TopicBoostSlot;
  }): {
    episodes: CognitiveIndexRecord[];
    directoryRows: CognitiveIndexRecord[];
    candidates: CognitiveIndexRecord[];
    notes: CognitiveIndexRecord[];
    formattedText: string;
    dataClass: StoredDataClass;
    diagnostics: ContextManifestMemoryCandidate[];
  } {
    const terms = extractLexicalTerms(params.query);
    const limit = Math.min(Math.max(1, params.limit ?? 6), 20);
    const projectId = params.projectId?.trim().toLowerCase() || null;
    const domain = params.domain?.trim().toLowerCase() || null;
    const sideChatId = params.sideChatId?.trim() || null;
    const allowRestricted = params.allowRestricted === true;

    const toSource = (kind: CognitiveKind): ContextManifestMemoryCandidate["source"] =>
      kind === "episode" ? "cognitive_wiki" : kind === "candidate" ? "cognitive_candidate" : "cognitive_note";
    const toDataClass = (c: string | null | undefined): StoredDataClass =>
      c === "public" || c === "restricted" ? c : "personal";
    const diagnostics: ContextManifestMemoryCandidate[] = [];
    const seenDiagIds = new Set<string>();

    const scored: Array<{ item: CognitiveIndexRecord; score: number }> = [];
    if (terms.length > 0) {
      const placeholders = terms.map(() => "?").join(", ");
      // A11: Push visibility & restricted predicates directly into SQL BEFORE LIMIT 40 so invisible side-chat/project pages NEVER crowd out visible main-chat pages!
      const visSqlParams: (string | number)[] = [...terms, projectId ?? "__none__", sideChatId ?? "__none__", allowRestricted ? 1 : 0];
      const rawRows = this.db.raw.query<RowObj & { match_count: number }, (string | number)[]>(
        `SELECT ci.*, COUNT(DISTINCT lt.term) AS match_count
         FROM lexical_terms lt
         JOIN cognitive_index ci ON ci.item_id = lt.source_id
         WHERE lt.source_kind = 'cognitive'
           AND lt.term IN (${placeholders})
           AND ci.kind IN ('episode', 'note', 'candidate')
           AND ci.state IN ('active', 'candidate')
           AND (
             ci.visibility_kind = 'global'
             OR (ci.visibility_kind = 'project' AND LOWER(COALESCE(ci.visibility_id, '')) = ?)
             OR (ci.visibility_kind = 'side_chat' AND ci.visibility_id = ?)
           )
           AND (ci.classification IS NULL OR ci.classification != 'restricted' OR ? = 1)
         GROUP BY ci.item_id
         ORDER BY match_count DESC, ci.updated_at DESC
         LIMIT 40`
      ).all(...visSqlParams);

      for (const r of rawRows) {
        const item = this.mapRow(r);
        const baseScore = Number(r.match_count ?? 1);
        const pushSuppressed = (reason: string) => {
          if (seenDiagIds.has(item.itemId)) return;
          seenDiagIds.add(item.itemId);
          diagnostics.push({
            id: item.itemId,
            source: toSource(item.kind),
            kind: item.kind,
            version: item.version,
            contentHash: item.contentHash,
            score: baseScore,
            rank: null,
            decision: "suppressed",
            reason,
            dataClass: toDataClass(item.classification),
          });
        };
        if (this.vault.isRevoked({ itemId: item.itemId, sourceRefs: item.sourceRefs, contentHash: item.contentHash })) {
          pushSuppressed("revoked");
          continue;
        }

        // Hard visibility & V05 restricted isolation (V02 / V05 / D02)
        if (item.classification === "restricted" && !allowRestricted) { pushSuppressed("restricted_isolated"); continue; }
        if (item.kind === "note" && item.scope.domain?.startsWith("memory:")) continue;
        if (item.visibility.kind === "side_chat" && item.visibility.id !== sideChatId) { pushSuppressed("visibility_side_chat"); continue; }
        if (item.visibility.kind === "project" && (!projectId || item.visibility.id?.toLowerCase() !== projectId)) { pushSuppressed("visibility_project"); continue; }
        if (item.scope.projectId && (!projectId || item.scope.projectId.toLowerCase() !== projectId)) { pushSuppressed("scope_project_mismatch"); continue; }

        // R02 + A10 anti-overgeneralization guard for single-observation candidates:
        // Match strictly on substantive natural-language overlap (never requiring an English domain slug,
        // and never letting unrelated queries or English code terms falsely trigger a preference candidate!).
        if (item.kind === "candidate") {
          const candDomain = item.scope.domain?.toLowerCase() ?? null;
          const explicitDomainMatch = Boolean(
            domain && candDomain && (domain === candDomain || candDomain.includes(domain) || domain.includes(candDomain)),
          );
          if (domain && candDomain && !explicitDomainMatch) { pushSuppressed("candidate_domain_mismatch"); continue; }
          const contentTerms = new Set(extractLexicalTerms(`${item.title} ${item.body}`));
          const titleTerms = new Set(extractLexicalTerms(item.title));
          const domainTerms = new Set(extractLexicalTerms(item.scope.domain ?? ""));
          const substantiveMatches = terms.filter((t) => contentTerms.has(t) && !GENERIC_CANDIDATE_TERMS.has(t));
          const hasTitleOrDomainHit = substantiveMatches.some((t) => titleTerms.has(t) || domainTerms.has(t));
          const allowed = explicitDomainMatch
            ? substantiveMatches.length >= 1
            : substantiveMatches.length >= 2
              || (substantiveMatches.length === 1 && (terms.length <= 2 || hasTitleOrDomainHit));
          if (!allowed) { pushSuppressed("candidate_low_overlap"); continue; }
          // Skip candidates that have counterexamples on disk (O(1) path-hinted lookup)
          const fullDoc = this.vault.readDocumentById(item.itemId, item.filePath);
          if (fullDoc?.evidence?.some((e) => e.role === "counterexample")) { pushSuppressed("candidate_has_counterexample"); continue; }
        }

        // Reserved Phase 3 TopicBoostSlot (clamped strictly to betaMax <= 0.20 of base score).
        const rawBoost = params.topicBoost
          ? params.topicBoost.scoreBoost(item, { sessionId: params.sessionId, projectId, query: params.query })
          : 0;
        const clampedBeta = Math.min(0.20, Math.max(0, params.topicBoost?.betaMax ?? 0));
        const boost = Math.max(0, Math.min(baseScore * clampedBeta, rawBoost));
        scored.push({ item, score: baseScore + boost });
      }

      // Diagnostic-only metadata lookup for lexically matched items filtered at SQL visibility/restricted layer (never leaks body text).
      const hiddenRows = this.db.raw.query<{
        item_id: string; kind: string; version: number; content_hash: string;
        visibility_kind: string; visibility_id: string; classification: string | null; scope_json: string; match_count: number;
      }, (string | number)[]>(
        `SELECT ci.item_id, ci.kind, ci.version, ci.content_hash, ci.visibility_kind, ci.visibility_id, ci.classification, ci.scope_json, COUNT(DISTINCT lt.term) AS match_count
         FROM lexical_terms lt
         JOIN cognitive_index ci ON ci.item_id = lt.source_id
         WHERE lt.source_kind = 'cognitive'
           AND lt.term IN (${placeholders})
           AND ci.kind IN ('episode', 'note', 'candidate')
           AND ci.state IN ('active', 'candidate')
           AND NOT (
             (
               ci.visibility_kind = 'global'
               OR (ci.visibility_kind = 'project' AND LOWER(COALESCE(ci.visibility_id, '')) = ?)
               OR (ci.visibility_kind = 'side_chat' AND ci.visibility_id = ?)
             )
             AND (ci.classification IS NULL OR ci.classification != 'restricted' OR ? = 1)
           )
         GROUP BY ci.item_id
         ORDER BY match_count DESC
         LIMIT 20`,
      ).all(...visSqlParams);

      for (const hr of hiddenRows) {
        if (seenDiagIds.has(hr.item_id)) continue;
        let isVaultMemoryNote = false;
        if (hr.kind === "note") {
          try {
            const sc = JSON.parse(hr.scope_json || "{}") as { domain?: string };
            isVaultMemoryNote = Boolean(sc.domain?.startsWith("memory:"));
          } catch { /* ignore */ }
        }
        if (isVaultMemoryNote) continue;
        seenDiagIds.add(hr.item_id);
        const reason = hr.classification === "restricted" && !allowRestricted
          ? "restricted_isolated"
          : hr.visibility_kind === "side_chat"
            ? "visibility_side_chat"
            : hr.visibility_kind === "project"
              ? "visibility_project"
              : "visibility_filtered";
        diagnostics.push({
          id: hr.item_id,
          source: toSource(hr.kind as CognitiveKind),
          kind: hr.kind,
          version: Number(hr.version ?? 1),
          contentHash: hr.content_hash,
          score: Number(hr.match_count ?? 1),
          rank: null,
          decision: "suppressed",
          reason,
          dataClass: toDataClass(hr.classification),
        });
      }
    }

    // Reserve global diversity slots if TopicBoostSlot is active (Phase 3 §3.3 guardrail)
    scored.sort((a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt));
    for (let idx = 0; idx < scored.length; idx += 1) {
      const entry = scored[idx]!;
      const included = idx < limit;
      if (!seenDiagIds.has(entry.item.itemId)) {
        seenDiagIds.add(entry.item.itemId);
        diagnostics.push({
          id: entry.item.itemId,
          source: toSource(entry.item.kind),
          kind: entry.item.kind,
          version: entry.item.version,
          contentHash: entry.item.contentHash,
          score: Number(entry.score.toFixed(4)),
          rank: idx + 1,
          decision: included ? "included" : "suppressed",
          reason: included ? "lexical_match" : "rank_cutoff",
          dataClass: toDataClass(entry.item.classification),
        });
      }
    }
    const top = scored.slice(0, limit).map((s) => s.item);

    const episodes = top.filter((i) => i.kind === "episode");
    const candidates = top.filter((i) => i.kind === "candidate");
    const notes = top.filter((i) => i.kind === "note");

    // UX2: Compact Active Wiki Directory — surfaces currently visible, confirmed, non-revoked `episode` entities
    // even when a natural paraphrase query ("我是做什么工作的？") shares zero lexical n-grams with the stored page.
    // Candidates are NEVER included here (R02 / A10); strict visibility, project, side-chat & V05 rules apply.
    const matchedIds = new Set(episodes.map((e) => e.itemId));
    const directoryRows = this.listVisibleActiveEpisodes({
      projectId, sideChatId, allowRestricted, limit: 16,
    }).filter((e) => !matchedIds.has(e.itemId));

    for (const dirItem of directoryRows) {
      if (seenDiagIds.has(dirItem.itemId)) {
        const existingDiag = diagnostics.find((d) => d.id === dirItem.itemId);
        if (existingDiag) {
          existingDiag.source = "wiki_directory";
          existingDiag.decision = "included";
          existingDiag.reason = "active_wiki_directory";
          existingDiag.dataClass = toDataClass(dirItem.classification);
        }
        continue;
      }
      seenDiagIds.add(dirItem.itemId);
      diagnostics.push({
        id: dirItem.itemId,
        source: "wiki_directory",
        kind: dirItem.kind,
        version: dirItem.version,
        contentHash: dirItem.contentHash,
        score: null,
        rank: null,
        decision: "included",
        reason: "active_wiki_directory",
        dataClass: toDataClass(dirItem.classification),
      });
    }

    const sections: string[] = [];
    if (episodes.length > 0) {
      const blocks = episodes.map((e) => {
        const statusTag = e.currentStatus ? ` | currentStatus=${e.currentStatus}` : "";
        const updatedTag = e.updatedAt ? ` | updatedAt=${formatLocalTimestamp(e.updatedAt)}` : "";
        const refsTag = e.sourceRefs.length ? ` | sources=${e.sourceRefs.join(",")}` : "";
        return `### ${e.title || e.itemId} (${e.itemId}@v${e.version}${statusTag}${updatedTag}${refsTag})\n${e.body}`;
      });
      sections.push(`[RECALLED WIKI & EPISODES — 按 updatedAt/sources 对齐时间线，绝不把较晚记录的状态倒灌到更早回合]\n${blocks.join("\n\n")}\n[/RECALLED WIKI & EPISODES]`);
    }
    if (directoryRows.length > 0) {
      const dirLines = directoryRows.map((e) => {
        const dom = e.scope.domain ? `[${e.scope.domain}] ` : "";
        const status = e.currentStatus ? `status=${e.currentStatus}` : "";
        const updated = e.updatedAt ? `updated=${formatLocalTimestamp(e.updatedAt)}` : "";
        const src = e.sourceRefs.length ? `src=${e.sourceRefs.slice(0, 2).join(",")}` : "";
        const metaTag = [status, updated, src].filter(Boolean).join(" | ");
        const summary = this.extractCurrentSummaryLine(e.body);
        return `- ${dom}${e.title || e.itemId}${metaTag ? ` (${metaTag})` : ""}${summary ? `: ${summary}` : ""}`;
      });
      sections.push(`[ACTIVE WIKI DIRECTORY — 当前可见的已确认实体最新状态摘要（括号内为记录时间与来源，非历史快照；如需完整记录可调用 memory_search）]\n${dirLines.join("\n")}\n[/ACTIVE WIKI DIRECTORY]`);
    }
    if (notes.length > 0) {
      sections.push(`[USER NOTES]\n${notes.map((n) => `- [${formatLocalTimestamp(n.updatedAt)}] ${n.title || n.itemId}: ${n.body}`).join("\n")}\n[/USER NOTES]`);
    }
    if (candidates.length > 0) {
      sections.push(
        `[DOMAIN CANDIDATE OBSERVATIONS — 弱参考，绝不外推到无关领域]\n${candidates.map((c) => `- (${c.scope.domain ?? "domain"} | updated=${formatLocalTimestamp(c.updatedAt)}) ${c.body}`).join("\n")}\n[/DOMAIN CANDIDATE OBSERVATIONS]`,
      );
    }

    const renderedItems = [...episodes, ...directoryRows, ...notes, ...candidates];
    const formattedText = sections.join("\n\n");
    const dataClass: StoredDataClass = !formattedText
      ? "public"
      : renderedItems.some((i) => i.classification === "restricted")
        ? "restricted"
        : "personal";

    return { episodes, directoryRows, candidates, notes, formattedText, dataClass, diagnostics };
  }

  private extractCurrentSummaryLine(body: string): string {
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const currentIdx = lines.findIndex((l) => /^##\s*(?:Current|当前)/i.test(l));
    const slice = currentIdx >= 0 ? lines.slice(currentIdx + 1) : lines;
    for (const line of slice) {
      if (line.startsWith("## ")) break;
      const cleaned = line
        .replace(/^[-*]\s*/, "")
        .replace(/（来源\s*`[^`]+`(?:[,，]\s*`[^`]+`)*）/g, "")
        .replace(/\(来源\s*`[^`]+`\)/g, "")
        .trim();
      if (cleaned) return cleaned.slice(0, 140);
    }
    return "";
  }

  private buildSqlDomainClause(domain: string | null, colPrefix = ""): { sql: string; params: string[] } {
    if (!domain) return { sql: "", params: [] };
    const escaped = domain.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const col = `${colPrefix}scope_json`;
    const expr = `LOWER(COALESCE(json_extract(${col}, '$.domain'), ''))`;
    return {
      sql: `AND ${expr} != '' AND (${expr} LIKE ? ESCAPE '\\' OR INSTR(?, ${expr}) > 0)`,
      params: [`%${escaped}%`, domain],
    };
  }

  public listVisibleActiveEpisodes(params: {
    projectId?: string | null;
    sideChatId?: string | null;
    domain?: string | null;
    allowRestricted?: boolean;
    limit?: number;
  }): CognitiveIndexRecord[] {
    const projectId = params.projectId?.trim().toLowerCase() || null;
    const sideChatId = params.sideChatId?.trim() || null;
    const domain = params.domain?.trim().toLowerCase() || null;
    const allowRestricted = params.allowRestricted === true;
    const limit = Math.min(Math.max(1, params.limit ?? 16), 40);
    // F: Push `domain` filter into SQL BEFORE ORDER BY / LIMIT and paginate if JS revocation filters drop rows!
    const dom = this.buildSqlDomainClause(domain);
    const pageSize = Math.max(limit * 2, 24);
    const out: CognitiveIndexRecord[] = [];
    for (let offset = 0; out.length < limit; offset += pageSize) {
      const rows = this.db.raw.query<RowObj, (string | number)[]>(
        `SELECT * FROM cognitive_index
         WHERE kind = 'episode'
           AND state = 'active'
           AND (
             visibility_kind = 'global'
             OR (visibility_kind = 'project' AND LOWER(COALESCE(visibility_id, '')) = ?)
             OR (visibility_kind = 'side_chat' AND visibility_id = ?)
           )
           AND (classification IS NULL OR classification != 'restricted' OR ? = 1)
           ${dom.sql}
         ORDER BY updated_at DESC
         LIMIT ? OFFSET ?`
      ).all(projectId ?? "__none__", sideChatId ?? "__none__", allowRestricted ? 1 : 0, ...dom.params, pageSize, offset);
      if (rows.length === 0) break;
      for (const r of rows) {
        const item = this.mapRow(r);
        if (this.vault.isRevoked({ itemId: item.itemId, sourceRefs: item.sourceRefs, contentHash: item.contentHash })) continue;
        if (item.classification === "restricted" && !allowRestricted) continue;
        if (item.visibility.kind === "side_chat" && item.visibility.id !== sideChatId) continue;
        if (item.visibility.kind === "project" && (!projectId || item.visibility.id?.toLowerCase() !== projectId)) continue;
        if (item.scope.projectId && (!projectId || item.scope.projectId.toLowerCase() !== projectId)) continue;
        if (domain) {
          const itemDomain = item.scope.domain?.toLowerCase() ?? "";
          if (!itemDomain || (!itemDomain.includes(domain) && !domain.includes(itemDomain))) continue;
        }
        out.push(item);
        if (out.length >= limit) break;
      }
      if (rows.length < pageSize) break;
    }
    return out;
  }

  /**
   * UX2 + F: Unified visibility- & revocation-safe search across Wiki episodes, rules, notes, and labeled candidates.
   * Pushes `domain` & visibility predicates into SQL BEFORE ORDER BY / LIMIT and paginates past revoked rows
   * so older domain records are NEVER crowded out by unrelated newer entries!
   */
  public searchCognitiveItems(params: {
    query?: string;
    sessionId?: string | null;
    projectId?: string | null;
    sideChatId?: string | null;
    domain?: string | null;
    kinds?: CognitiveKind[];
    allowRestricted?: boolean;
    includeCandidates?: boolean;
    limit?: number;
  }): CognitiveIndexRecord[] {
    const query = (params.query ?? "").trim();
    const projectId = params.projectId?.trim().toLowerCase() || null;
    const sideChatId = params.sideChatId?.trim() || null;
    const domain = params.domain?.trim().toLowerCase() || null;
    const allowRestricted = params.allowRestricted === true;
    const includeCandidates = params.includeCandidates !== false;
    const limit = Math.min(Math.max(1, params.limit ?? 8), 30);
    const allowedKinds: CognitiveKind[] = params.kinds?.length
      ? params.kinds
      : includeCandidates
        ? ["episode", "rule", "note", "candidate"]
        : ["episode", "rule", "note"];

    const isVisible = (item: CognitiveIndexRecord): boolean => {
      if (!allowedKinds.includes(item.kind)) return false;
      if (item.state !== "active" && !(includeCandidates && item.state === "candidate")) return false;
      if (item.kind === "note" && item.scope.domain?.startsWith("memory:")) return false;
      if (item.classification === "restricted" && !allowRestricted) return false;
      if (this.vault.isRevoked({ itemId: item.itemId, sourceRefs: item.sourceRefs, contentHash: item.contentHash })) return false;
      if (item.visibility.kind === "side_chat" && item.visibility.id !== sideChatId) return false;
      if (item.visibility.kind === "project" && (!projectId || item.visibility.id?.toLowerCase() !== projectId)) return false;
      if (item.scope.projectId && (!projectId || item.scope.projectId.toLowerCase() !== projectId)) return false;
      if (item.kind === "candidate") {
        const fullDoc = this.vault.readDocumentById(item.itemId, item.filePath);
        if (fullDoc?.evidence?.some((e) => e.role === "counterexample")) return false;
      }
      if (domain) {
        const itemDomain = item.scope.domain?.toLowerCase() ?? "";
        if (!itemDomain || (!itemDomain.includes(domain) && !domain.includes(itemDomain))) return false;
      }
      return true;
    };

    const kindPlaceholders = allowedKinds.map(() => "?").join(", ");
    const terms = query ? extractLexicalTerms(query) : [];
    const qLower = query.toLowerCase();
    const domNoPrefix = this.buildSqlDomainClause(domain);
    const domCi = this.buildSqlDomainClause(domain, "ci.");

    if (!query) {
      const pageSize = Math.max(limit * 3, 24);
      const out: CognitiveIndexRecord[] = [];
      for (let offset = 0; out.length < limit; offset += pageSize) {
        const rows = this.db.raw.query<RowObj, (string | number)[]>(
          `SELECT * FROM cognitive_index
           WHERE kind IN (${kindPlaceholders})
             AND state IN ('active', 'candidate')
             AND (
               visibility_kind = 'global'
               OR (visibility_kind = 'project' AND LOWER(COALESCE(visibility_id, '')) = ?)
               OR (visibility_kind = 'side_chat' AND visibility_id = ?)
             )
             AND (classification IS NULL OR classification != 'restricted' OR ? = 1)
             ${domNoPrefix.sql}
           ORDER BY CASE kind WHEN 'episode' THEN 0 WHEN 'rule' THEN 1 WHEN 'note' THEN 2 ELSE 3 END, updated_at DESC
           LIMIT ? OFFSET ?`
        ).all(...allowedKinds, projectId ?? "__none__", sideChatId ?? "__none__", allowRestricted ? 1 : 0, ...domNoPrefix.params, pageSize, offset);
        if (rows.length === 0) break;
        for (const r of rows) {
          const item = this.mapRow(r);
          if (!isVisible(item)) continue;
          out.push(item);
          if (out.length >= limit) break;
        }
        if (rows.length < pageSize) break;
      }
      return out;
    }

    const candidates = new Map<string, { item: CognitiveIndexRecord; score: number }>();
    if (terms.length > 0) {
      const termPlaceholders = terms.map(() => "?").join(", ");
      const rows = this.db.raw.query<RowObj & { match_count: number }, (string | number)[]>(
        `SELECT ci.*, COUNT(DISTINCT lt.term) AS match_count
         FROM lexical_terms lt
         JOIN cognitive_index ci ON ci.item_id = lt.source_id
         WHERE lt.source_kind = 'cognitive'
           AND lt.term IN (${termPlaceholders})
           AND ci.kind IN (${kindPlaceholders})
           AND ci.state IN ('active', 'candidate')
           AND (
             ci.visibility_kind = 'global'
             OR (ci.visibility_kind = 'project' AND LOWER(COALESCE(ci.visibility_id, '')) = ?)
             OR (ci.visibility_kind = 'side_chat' AND ci.visibility_id = ?)
           )
           AND (ci.classification IS NULL OR ci.classification != 'restricted' OR ? = 1)
           ${domCi.sql}
         GROUP BY ci.item_id
         ORDER BY match_count DESC, ci.updated_at DESC
         LIMIT 40`
      ).all(...terms, ...allowedKinds, projectId ?? "__none__", sideChatId ?? "__none__", allowRestricted ? 1 : 0, ...domCi.params);
      for (const r of rows) {
        const item = this.mapRow(r);
        if (!isVisible(item)) continue;
        const hay = `${item.title} ${item.body} ${item.scope.domain ?? ""} ${item.entityKey ?? ""}`.toLowerCase();
        const exactBonus = hay.includes(qLower) ? 10 : 0;
        const kindBonus = item.kind === "episode" ? 2 : item.kind === "rule" ? 1.5 : item.kind === "note" ? 1 : 0;
        candidates.set(item.itemId, { item, score: Number(r.match_count ?? 1) + exactBonus + kindBonus });
      }
    }

    // Substring fallback for single-char or short exact tokens not indexed as 2-grams (e.g. "C", "R")
    if (candidates.size < limit && qLower.length >= 1) {
      const pageSize = 60;
      for (let offset = 0; candidates.size < limit && offset < 300; offset += pageSize) {
        const rows = this.db.raw.query<RowObj, (string | number)[]>(
          `SELECT * FROM cognitive_index
           WHERE kind IN (${kindPlaceholders})
             AND state IN ('active', 'candidate')
             AND (
               visibility_kind = 'global'
               OR (visibility_kind = 'project' AND LOWER(COALESCE(visibility_id, '')) = ?)
               OR (visibility_kind = 'side_chat' AND visibility_id = ?)
             )
             AND (classification IS NULL OR classification != 'restricted' OR ? = 1)
             ${domNoPrefix.sql}
           ORDER BY updated_at DESC
           LIMIT ? OFFSET ?`
        ).all(...allowedKinds, projectId ?? "__none__", sideChatId ?? "__none__", allowRestricted ? 1 : 0, ...domNoPrefix.params, pageSize, offset);
        if (rows.length === 0) break;
        for (const r of rows) {
          const item = this.mapRow(r);
          if (candidates.has(item.itemId) || !isVisible(item)) continue;
          const hay = `${item.title} ${item.body} ${item.scope.domain ?? ""} ${item.entityKey ?? ""}`.toLowerCase();
          if (hay.includes(qLower)) {
            candidates.set(item.itemId, { item, score: 8 });
            if (candidates.size >= limit) break;
          }
        }
        if (rows.length < pageSize) break;
      }
    }

    return Array.from(candidates.values())
      .sort((a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt))
      .slice(0, limit)
      .map((e) => e.item);
  }

  /**
   * UX1: Bounded O(log N) recall of same-session messages that rolled out past the 20/60 window anchor,
   * plus a compact index of recent retired drafts so Companion can fetch full verbatim text via `conversation_history`.
   */
  public recallRetiredSessionMessages(params: {
    sessionId: string;
    anchorMessageId: string;
    query: string;
    allowRestricted?: boolean;
    limit?: number;
  }): {
    matched: MessageRecord[];
    recentDrafts: MessageRecord[];
    formattedText: string;
  } {
    const anchor = this.db.raw.query<{ created_at: string; rowid: number }, [string, string]>(
      "SELECT created_at, rowid FROM messages WHERE id = ? AND session_id = ?",
    ).get(params.anchorMessageId, params.sessionId);
    if (!anchor) return { matched: [], recentDrafts: [], formattedText: "" };

    const allowRestricted = params.allowRestricted === true;
    const limit = Math.min(Math.max(1, params.limit ?? 3), 8);
    const isEligibleRetired = (msg: MessageRecord | null): msg is MessageRecord => {
      if (!msg || msg.sessionId !== params.sessionId) return false;
      if (msg.status !== "committed" && msg.status !== "interrupted") return false;
      if (msg.metadata.superseded === true) return false;
      if (msg.metadata.systemContinuation === true || msg.metadata.systemError === true) return false;
      if (msg.dataClass === "restricted" && !allowRestricted) return false;
      if (msg.content.trim().startsWith("[系统通知：")) return false;
      if (this.vault.isRevoked({ sourceRefs: [`message:${msg.id}`], matchItemDerivedSources: true })) return false;
      return true;
    };

    const matched: MessageRecord[] = [];
    const seenIds = new Set<string>();
    const rawTerms = extractLexicalTerms(params.query);
    const substantiveTerms = rawTerms.filter((t) => !GENERIC_CANDIDATE_TERMS.has(t));
    const queryTerms = substantiveTerms.length > 0 ? substantiveTerms : rawTerms;
    const minMatchCount = queryTerms.length >= 2 ? 2 : 1;
    if (queryTerms.length > 0) {
      const termPlaceholders = queryTerms.map(() => "?").join(", ");
      const hitRows = this.db.raw.query<RowObj & { match_count: number }, (string | number)[]>(
        `SELECT m.id, m.session_id, m.role, m.content, m.status, m.data_class, m.metadata_json, m.created_at, m.updated_at,
                COUNT(DISTINCT lt.term) AS match_count
         FROM lexical_terms lt
         JOIN messages m ON m.id = lt.source_id
         WHERE lt.source_kind = 'message'
           AND lt.session_id = ?
           AND lt.term IN (${termPlaceholders})
           AND (m.created_at < ? OR (m.created_at = ? AND m.rowid <= ?))
           AND m.status IN ('committed', 'interrupted')
           AND (m.metadata_json IS NULL OR m.metadata_json NOT LIKE '%"superseded":true%')
           AND (m.data_class != 'restricted' OR ? = 1)
         GROUP BY +lt.source_id
         HAVING COUNT(DISTINCT lt.term) >= ?
         ORDER BY match_count DESC, m.created_at DESC, m.rowid DESC
         LIMIT 12`
      ).all(params.sessionId, ...queryTerms, anchor.created_at, anchor.created_at, anchor.rowid, allowRestricted ? 1 : 0, minMatchCount);

      for (const row of hitRows) {
        const msg = this.mapMessageRow(row);
        if (!isEligibleRetired(msg)) continue;
        if (msg.content.trim().length < 8) continue;
        matched.push(msg);
        seenIds.add(msg.id);
        if (matched.length >= limit) break;
      }
    }

    // Only pull older retired drafts when the current query matched earlier history OR explicitly cues an earlier draft/reference.
    const includeRecentDrafts = matched.length > 0 || RETROSPECTIVE_OR_DRAFT_CUE_RE.test(params.query);
    const recentDrafts: MessageRecord[] = [];
    if (includeRecentDrafts) {
      const recentRows = this.db.raw.query<RowObj, (string | number)[]>(
        `SELECT id, session_id, role, content, status, data_class, metadata_json, created_at, updated_at
         FROM messages
         WHERE session_id = ?
           AND role = 'assistant'
           AND status = 'committed'
           AND (created_at < ? OR (created_at = ? AND rowid <= ?))
           AND (metadata_json IS NULL OR metadata_json NOT LIKE '%"superseded":true%')
           AND (data_class != 'restricted' OR ? = 1)
         ORDER BY created_at DESC, rowid DESC
         LIMIT 40`
      ).all(params.sessionId, anchor.created_at, anchor.created_at, anchor.rowid, allowRestricted ? 1 : 0);

      for (const row of recentRows) {
        const msg = this.mapMessageRow(row);
        if (seenIds.has(msg.id)) continue;
        if (!isEligibleRetired(msg)) continue;
        const trimmed = msg.content.trim();
        if (trimmed.length < 18) continue;
        recentDrafts.push(msg);
        seenIds.add(msg.id);
        if (recentDrafts.length >= 4) break;
      }
    }

    if (matched.length === 0 && recentDrafts.length === 0) {
      return { matched: [], recentDrafts: [], formattedText: "" };
    }

    const lines: string[] = [];
    if (matched.length > 0) {
      lines.push("与当前问题相关的较早历史消息（均早于上方对话窗口）：");
      for (const m of matched) {
        const trimmed = m.content.trim();
        const body = trimmed.length <= 600
          ? trimmed
          : `${trimmed.slice(0, 600)}… [共 ${trimmed.length} 字，请调用 conversation_history(action="read", messageId="${m.id}") 获取完整原文]`;
        lines.push(`- [${formatLocalTimestamp(m.createdAt)} | id=${m.id} | ${m.role}]: ${body}`);
      }
    }
    if (recentDrafts.length > 0) {
      lines.push("近期滑出窗口的助手产出/草稿索引（均早于上方对话窗口；如需逐字修改请调用 conversation_history(action=\"read\", messageId=...)）：");
      for (const d of recentDrafts) {
        const firstLine = d.content.trim().split(/\r?\n/)[0]?.slice(0, 100) ?? "";
        lines.push(`- [${formatLocalTimestamp(d.createdAt)} | id=${d.id} | ${d.content.length}字]: ${firstLine}`);
      }
    }

    return {
      matched,
      recentDrafts,
      formattedText: `[EARLIER SESSION HISTORY & DRAFTS — 以下内容均发生于当前对话窗口之前（早于上方所有历史消息），请按时间戳区分先后；若用户要求修改原文或“其他不变”，务必基于原文或调用 conversation_history 读取完整内容]\n${lines.join("\n")}\n[/EARLIER SESSION HISTORY & DRAFTS]`,
    };
  }

  private mapRow(r: RowObj): CognitiveIndexRecord {
    let scope: CognitiveScope = {};
    try { scope = JSON.parse(str(r.scope_json, "{}")) as CognitiveScope; } catch { scope = {}; }
    let sourceRefs: string[] = [];
    try { const arr = JSON.parse(str(r.source_refs_json, "[]")); if (Array.isArray(arr)) sourceRefs = arr.map(String); } catch { sourceRefs = []; }
    const visKind = str(r.visibility_kind, "global") as CognitiveVisibility["kind"];
    const visId = str(r.visibility_id, "");
    return {
      itemId: str(r.item_id),
      version: Number(r.version ?? 1),
      kind: str(r.kind, "rule") as CognitiveKind,
      ruleKey: opt(r.rule_key),
      entityKey: opt(r.entity_key),
      scope: normalizeScope(scope),
      visibility: visKind === "global" ? { kind: "global" } : { kind: visKind, id: visId },
      authority: str(r.authority, "user_explicit") as CognitiveAuthority,
      state: str(r.state, "active") as CognitiveState,
      currentStatus: opt(r.current_status),
      classification: opt(r.classification),
      validFrom: opt(r.valid_from),
      validTo: opt(r.valid_to),
      title: str(r.title, ""),
      body: str(r.body, ""),
      filePath: str(r.file_path, ""),
      contentHash: str(r.content_hash, ""),
      sourceRefs,
      supersedes: opt(r.supersedes),
      promotedTo: opt(r.promoted_to),
      diagnostic: opt(r.diagnostic),
      createdAt: str(r.created_at),
      updatedAt: str(r.updated_at),
    };
  }
}
