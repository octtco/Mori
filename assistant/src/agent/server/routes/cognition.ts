import { parseVaultMarkdown } from "../../cognition/markdown_vault.ts";
import fs from "node:fs";
import type { KernelDatabase } from "../../../kernel/db.ts";
import type { CognitiveAudience, CognitiveIndexRecord, CognitiveScope, CognitiveVisibility } from "../../../types.ts";
import { resolveConstraints } from "../../cognition/constraint_resolver.ts";
import type { MemoryKind } from "../../extensions/types.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { readJson, readOptionalJsonObject, parseClass } from "../http/body.ts";
import { json, err } from "../http/response.ts";

const keys = [
  "cognitiveIndex", "db", "feedbackLedger", "forgetAndBackup", "learningWorker", "memoryStore",
  "segmentedContext",
] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

function collectMessageIdsFromRefs(
  db: KernelDatabase,
  refs: ReadonlyArray<string | null | undefined>,
  options: { expandSessionRefs?: boolean } = {},
): string[] {
  const ids = new Set<string>();
  const expandSessionRefs = options.expandSessionRefs === true;
  for (const raw of refs) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("source:message:")) {
      const id = trimmed.slice("source:message:".length).trim();
      if (id) ids.add(id);
    } else if (trimmed.startsWith("message:")) {
      const id = trimmed.slice("message:".length).trim();
      if (id) ids.add(id);
    } else if (trimmed.startsWith("msg_")) {
      ids.add(trimmed);
    } else if (expandSessionRefs && (trimmed.startsWith("source:session:") || trimmed.startsWith("session:"))) {
      const sid = trimmed.replace(/^source:/, "").slice("session:".length).trim();
      if (sid) {
        for (const msg of db.listMessages(sid)) ids.add(msg.id);
      }
    }
  }
  return Array.from(ids);
}

function collectSessionIdsFromRefs(refs: ReadonlyArray<string | null | undefined>): string[] {
  const sessionIds = new Set<string>();
  for (const raw of refs) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("source:session:")) {
      const sid = trimmed.slice("source:session:".length).trim();
      if (sid) sessionIds.add(sid);
    } else if (trimmed.startsWith("session:")) {
      const sid = trimmed.slice("session:".length).trim();
      if (sid) sessionIds.add(sid);
    }
  }
  return Array.from(sessionIds);
}

function invalidateSegmentedContextForRefs(
  deps: Deps,
  refs: ReadonlyArray<string | null | undefined>,
  reason: string,
  options: { sessionId?: string | null; expandSessionRefs?: boolean } = {},
): number {
  if (!deps.segmentedContext) return 0;
  let total = 0;
  if (options.expandSessionRefs === true) {
    for (const sid of collectSessionIdsFromRefs(refs)) {
      const cleared = deps.segmentedContext.clearSessionState(sid, reason);
      total += cleared.removedBlocks + (cleared.clearedWorkingState ? 1 : 0);
    }
  }
  const messageIds = collectMessageIdsFromRefs(deps.db, refs, { expandSessionRefs: options.expandSessionRefs });
  if (messageIds.length > 0) {
    total += deps.segmentedContext.invalidateBlocksForMessages(options.sessionId ?? null, messageIds, reason);
    total += deps.segmentedContext.invalidateWorkingStateForMessages(options.sessionId ?? null, messageIds, reason);
  }
  return total;
}

function scrubWorkingStateForMatchTokens(
  deps: Deps,
  rawTokens: ReadonlyArray<string | null | undefined>,
  reason: string,
): number {
  if (!deps.segmentedContext) return 0;
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTokens) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length < 3) continue;
    if (trimmed.startsWith("session:") || trimmed.startsWith("source:session:")) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    tokens.push(trimmed);
  }
  if (tokens.length === 0) return 0;
  return deps.segmentedContext.scrubWorkingStateByMatchText(null, tokens, reason);
}

export const cognitionRoutes = [
  route("GET", "/api/memories", ({ url }, deps) => {
    const q = url.searchParams.get("q"), kind = url.searchParams.get("kind") as MemoryKind | null;
    const baseMemories = q
      ? deps.memoryStore.search(q, { kinds: kind ? [kind] : undefined, maxDataClass: "restricted", limit: 30, includeSideChats: false })
      : deps.memoryStore.list({ kind: kind ?? undefined, status: "active", includeSideChats: false });
    // 2A zero-breakage client bridge: project active non-side-chat Markdown rules into MemoryDTO for untouched Swift Mac/iOS UI.
    const projectedRules = deps.cognitiveIndex && (!kind || kind === "preference")
      ? (q ? deps.cognitiveIndex.searchByLexicalTerms(q, 20) : deps.cognitiveIndex.listItems({ kind: "rule", state: "active" }))
          .filter((r) => r.kind === "rule" && r.visibility.kind !== "side_chat")
          .map((r: CognitiveIndexRecord) => ({
            id: r.itemId,
            kind: "preference" as const,
            content: r.body,
            scope: Object.values(r.scope).filter(Boolean).join(" / ") || null,
            status: "active" as const,
            dataClass: r.classification === "restricted" ? "restricted" : "personal",
            sourceRefs: r.sourceRefs,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          }))
      : [];
    const seen = new Set(projectedRules.map((r) => r.id));
    const memories = [...projectedRules, ...baseMemories.filter((m) => !seen.has(m.id))];
    return json({ memories, corrections: deps.memoryStore.listCorrections() });
  }),

  route("POST", "/api/memories", async ({ req }, deps) => {
    const b = await readJson<{ kind?: MemoryKind; content?: string; scope?: string; dataClass?: string }>(req);
    const res = deps.memoryStore.add({ kind: b.kind ?? "preference", content: String(b.content ?? ""), scope: b.scope ?? null, dataClass: parseClass(b.dataClass) ?? "personal" });
    return json(res, res.memory ? 201 : 200);
  }),

  route("POST", "/api/memories/:id/correct", async ({ req }, deps, params) => {
    const id = decodeURIComponent(params.id);
    const b = await readOptionalJsonObject(req) as {
      correctedTruth?: string; expectedVersion?: string; previousVersion?: string; action?: string;
    };
    if (b.correctedTruth !== undefined && typeof b.correctedTruth !== "string") return err("Invalid correction.");
    const reviewing = b.action === "confirm" || b.action === "ignore";
    if (b.action !== undefined && !reviewing && b.action !== "undo") return err("Invalid review action.");
    const rule = deps.cognitiveIndex?.getItem(id);
    const header = req.headers.get("If-Match")?.trim().replace(/^"([^"]+)"$/, "$1");
    if (header !== undefined || b.expectedVersion !== undefined || b.previousVersion !== undefined || b.action !== undefined) {
      const live = deps.cognitiveIndex?.vault.readDocumentById(id);
      if (!live || !rule || live.contentHash !== rule.contentHash || live.version !== rule.version
        || live.classification === "restricted" || live.visibility.kind !== "global" || live.state !== (reviewing ? "candidate" : "active")
        || (header ?? b.expectedVersion) !== String(live.version)
        || (b.expectedVersion !== undefined && b.expectedVersion !== String(live.version))) {
        return err("Memory version changed.", 412);
      }
      if (reviewing && deps.cognitiveIndex) {
        if (live.kind !== "candidate") return err("Invalid candidate.", 412);
        if (b.action === "confirm") {
          const result = deps.cognitiveIndex.promoteCandidateAndSync(id, { force: true });
          if (!result.promoted) return err("Candidate cannot be promoted.", 409);
        } else {
          deps.cognitiveIndex.revokeAndForget(id, "user_dismissed_candidate");
        }
        invalidateSegmentedContextForRefs(deps, [id], "candidate_reviewed");
        return json({ reviewed: true });
      }
      if (b.action === "undo" && live.version !== 1 && !b.previousVersion) return err("Previous version required.", 412);
      if (b.previousVersion !== undefined) {
        const snap = deps.cognitiveIndex?.vault.listSnapshots(id).find((v) => v.version === live.version - 1);
        if (!snap || String(snap.version) !== b.previousVersion || live.kind !== "rule") return err("Snapshot unavailable.", 412);
        const previous = parseVaultMarkdown(fs.readFileSync(snap.path, "utf8"), snap.path);
        if (previous.id !== live.id || previous.version !== snap.version || previous.state !== "active" || previous.classification === "restricted"
          || previous.visibility.kind !== "global" || previous.kind !== "rule" || !previous.body.trim()) return err("Invalid snapshot.", 412);
        b.correctedTruth = previous.body;
      }
    }
    if (rule && rule.kind === "rule" && deps.cognitiveIndex) {
      // 2A bridge (Red-Team P1-2): edit rule in-place preserving stable itemId (no ID swap, no full-text blacklisting).
      const nextBody = b.correctedTruth?.trim();
      if (!nextBody) {
        if (deps.forgetAndBackup) {
          const report = deps.forgetAndBackup.forget({ itemId: id, reason: "user_ui_removed" });
          invalidateSegmentedContextForRefs(deps, [...rule.sourceRefs, id], "user_ui_removed");
          scrubWorkingStateForMatchTokens(deps, [id, rule.title, rule.body], "user_ui_removed");
          return json({ corrected: { id, status: "retired" }, replacement: null, revoked: report.deletedCognitiveIds.includes(id), report });
        }
        const res = deps.cognitiveIndex.revokeAndForget(id, "user_ui_removed");
        invalidateSegmentedContextForRefs(deps, [...rule.sourceRefs, id], "user_ui_removed");
        scrubWorkingStateForMatchTokens(deps, [id, rule.title, rule.body], "user_ui_removed");
        return json({ corrected: { id, status: "retired" }, replacement: null, revoked: res.revoked });
      }
      const updated = deps.cognitiveIndex.upsertRuleAndSync({
        id: rule.itemId, key: rule.ruleKey ?? rule.itemId, scope: rule.scope, visibility: rule.visibility,
        authority: "user_explicit", body: nextBody, sourceRefs: rule.sourceRefs,
      });
      if (!updated.ok) return json({ error: updated.reason, conflict: updated.conflict === true }, updated.conflict ? 409 : 400);
      const projected = {
        id: updated.document.id, kind: "preference", content: updated.document.body,
        scope: Object.values(updated.document.scope).filter(Boolean).join(" / ") || null,
        status: "active", dataClass: "personal", sourceRefs: updated.document.sourceRefs,
        createdAt: updated.document.createdAt, updatedAt: updated.document.updatedAt,
      };
      return json({ corrected: projected, replacement: projected });
    }
    const res = deps.memoryStore.correct(id, { correctedTruth: b.correctedTruth });
    if (!b.correctedTruth?.trim() && deps.forgetAndBackup && rule) {
      deps.forgetAndBackup.forget({ itemId: id, extraMatchTokens: rule.sourceRefs, reason: "memory_corrected" });
      invalidateSegmentedContextForRefs(deps, [...rule.sourceRefs, id], "memory_corrected");
      scrubWorkingStateForMatchTokens(deps, [id, rule.title, rule.body], "memory_corrected");
    }
    return json(res);
  }),

  route("DELETE", "/api/memories/:id/privacy-purge", (_ctx, deps, params) => {
    const id = decodeURIComponent(params.id);
    const cogItem = deps.cognitiveIndex?.getItem(id);
    const vaultDoc = deps.cognitiveIndex?.vault.readDocumentById(id) ?? null;
    const vaultDocRefs = vaultDoc?.sourceRefs ?? [];
    const purgeRefs = [...(cogItem?.sourceRefs ?? []), ...vaultDocRefs, id];
    const purgeMatchTokens = [id, cogItem?.title, cogItem?.body, vaultDoc?.title, vaultDoc?.body];
    const isVaultMemoryNote = cogItem?.kind === "note" && Boolean(cogItem.scope.domain?.startsWith("memory:"));
    if (cogItem && !isVaultMemoryNote && deps.cognitiveIndex) {
      if (deps.forgetAndBackup) {
        const report = deps.forgetAndBackup.forget({ itemId: id, reason: "user_privacy_purge" });
        invalidateSegmentedContextForRefs(deps, purgeRefs, "user_privacy_purge");
        scrubWorkingStateForMatchTokens(deps, purgeMatchTokens, "user_privacy_purge");
        return json({ purged: report.deletedCognitiveIds.includes(id), report });
      }
      const res = deps.cognitiveIndex.revokeAndForget(id, "user_privacy_purge");
      invalidateSegmentedContextForRefs(deps, purgeRefs, "user_privacy_purge");
      scrubWorkingStateForMatchTokens(deps, purgeMatchTokens, "user_privacy_purge");
      return json({ purged: res.revoked });
    }
    const vaultRes = deps.memoryStore.purge(id);
    if (deps.forgetAndBackup && (vaultRes.purged || cogItem)) {
      const report = deps.forgetAndBackup.forget({
        itemId: id,
        matchText: cogItem?.body,
        extraMatchTokens: cogItem?.sourceRefs,
        reason: "user_privacy_purge",
      });
      invalidateSegmentedContextForRefs(deps, purgeRefs, "user_privacy_purge");
      scrubWorkingStateForMatchTokens(deps, purgeMatchTokens, "user_privacy_purge");
      return json({ purged: vaultRes.purged || report.deletedCognitiveIds.includes(id), report });
    }
    if (vaultRes.purged) {
      invalidateSegmentedContextForRefs(deps, purgeRefs, "user_privacy_purge");
      scrubWorkingStateForMatchTokens(deps, purgeMatchTokens, "user_privacy_purge");
    }
    return json(vaultRes);
  }),

  route("GET", "/api/rules", ({ url }, deps) => {
    if (!deps.cognitiveIndex) return null;
    const projectId = url.searchParams.get("projectId");
    const taskKind = url.searchParams.get("taskKind");
    const sideChatId = url.searchParams.get("sideChatId");
    const audience = (url.searchParams.get("audience") as CognitiveAudience | null) ?? (sideChatId ? "side_chat" : "companion");
    if (projectId || taskKind || sideChatId) {
      const resolution = resolveConstraints(deps.cognitiveIndex, {
        conversationId: sideChatId ?? "primary",
        sideChatId, projectId, taskKind,
      }, audience);
      return json({ rules: deps.cognitiveIndex.listItems({ kind: "rule" }), resolution });
    }
    return json({ rules: deps.cognitiveIndex.listItems({ kind: "rule" }) });
  }),

  route("POST", "/api/rules", async ({ req }, deps) => {
    if (!deps.cognitiveIndex) return null;
    const b = await readJson<{
      id?: string; key?: string; body?: string; scope?: CognitiveScope; visibility?: CognitiveVisibility;
      idempotencyKey?: string; expectedHash?: string;
    }>(req);
    const normalizedExpectedHash = typeof b.expectedHash === "string" && b.expectedHash.trim() ? b.expectedHash.trim() : undefined;
    const res = deps.cognitiveIndex.upsertRuleAndSync({
      id: b.id, key: String(b.key ?? ""), body: String(b.body ?? ""),
      scope: b.scope ?? {}, visibility: b.visibility ?? { kind: "global" },
      authority: "user_explicit", idempotencyKey: b.idempotencyKey, expectedHash: normalizedExpectedHash,
    });
    if (!res.ok) return json(res, res.conflict ? 409 : 400);
    return json(res, res.created ? 201 : 200);
  }),

  route("DELETE", "/api/rules/:id", (_ctx, deps, params) => {
    if (!deps.cognitiveIndex) return null;
    const itemId = decodeURIComponent(params.id);
    const existingRule = deps.cognitiveIndex.getItem(itemId);
    const existingDoc = deps.cognitiveIndex.vault.readDocumentById(itemId);
    const ruleRefs = [
      ...(existingRule?.sourceRefs ?? []),
      ...(existingDoc?.sourceRefs ?? []),
      itemId,
    ];
    const ruleMatchTokens = [itemId, existingRule?.title, existingRule?.body, existingDoc?.title, existingDoc?.body];
    if (deps.forgetAndBackup) {
      // R12: Delegate rule deletion to full T5 forget pipeline (scrubs compaction_json, work_attempts briefs, outbox & spills).
      const report = deps.forgetAndBackup.forget({ itemId, reason: "user_api_revoke" });
      invalidateSegmentedContextForRefs(deps, ruleRefs, "user_api_revoke");
      scrubWorkingStateForMatchTokens(deps, ruleMatchTokens, "user_api_revoke");
      return json({ revoked: report.deletedCognitiveIds.includes(itemId), report });
    }
    const res = deps.cognitiveIndex.revokeAndForget(itemId, "user_api_revoke");
    invalidateSegmentedContextForRefs(deps, ruleRefs, "user_api_revoke");
    scrubWorkingStateForMatchTokens(deps, ruleMatchTokens, "user_api_revoke");
    return json(res);
  }),

  route("POST", "/api/feedback/artifacts", async ({ req }, deps) => {
    if (!deps.feedbackLedger) return null;
    const b = await readJson<{
      taskId?: string; taskRevision?: number; artifactId?: string; artifactVersion?: number;
      userFeedback?: "unknown" | "accepted" | "edited" | "corrected" | "rejected"; feedbackNote?: string; feedbackAt?: string;
    }>(req);
    if (!b.taskId || !b.artifactId || typeof b.artifactVersion !== "number") return err("`taskId`, `artifactId`, and `artifactVersion` are required.");
    const rows = deps.feedbackLedger.appendArtifactFeedback({
      taskId: b.taskId, taskRevision: b.taskRevision, artifactId: b.artifactId, artifactVersion: b.artifactVersion,
      userFeedback: b.userFeedback ?? "corrected", feedbackNote: String(b.feedbackNote ?? ""), feedbackAt: b.feedbackAt,
    });
    return json({ feedback: rows }, 201);
  }),

  route("GET", "/api/learning/settings", (_ctx, deps) => {
    if (!deps.learningWorker) return null;
    return json({ autoLearningEnabled: deps.learningWorker.isAutoLearningEnabled(), outboxPending: deps.db.listLearningOutbox("pending").length });
  }),

  route("PUT", "/api/learning/settings", async ({ req }, deps) => {
    if (!deps.learningWorker) return null;
    const b = await readJson<{ autoLearningEnabled?: boolean }>(req);
    if (typeof b.autoLearningEnabled !== "boolean") return err("`autoLearningEnabled` boolean is required.");
    deps.learningWorker.setAutoLearningEnabled(b.autoLearningEnabled);
    return json({ autoLearningEnabled: deps.learningWorker.isAutoLearningEnabled() });
  }),

  route("POST", "/api/forget", async ({ req }, deps) => {
    if (!deps.forgetAndBackup) return null;
    const b = await readJson<{ itemId?: string; sourceRef?: string; matchText?: string; reason?: string }>(req);
    if (!b.itemId && !b.sourceRef && !b.matchText?.trim()) {
      return err("`itemId`, `sourceRef`, or `matchText` is required.");
    }
    const existingItem = b.itemId ? deps.cognitiveIndex?.getItem(b.itemId) : null;
    const existingDoc = b.itemId ? deps.cognitiveIndex?.vault.readDocumentById(b.itemId) : null;
    const itemRefs = [
      b.itemId,
      ...(existingItem?.sourceRefs ?? []),
      ...(existingDoc?.sourceRefs ?? []),
    ];
    const matchTokens = [
      b.matchText,
      b.itemId,
      existingItem?.title,
      existingItem?.body,
      existingDoc?.title,
      existingDoc?.body,
    ];
    const report = deps.forgetAndBackup.forget(b);
    const reason = b.reason ?? "user_forgotten";
    // Only expand `session:<sid>` on an explicit source-level `b.sourceRef`, NEVER from item-level `sourceRefs`.
    if (b.sourceRef) {
      invalidateSegmentedContextForRefs(deps, [b.sourceRef], reason, { expandSessionRefs: true });
    }
    invalidateSegmentedContextForRefs(deps, itemRefs, reason, { expandSessionRefs: false });
    scrubWorkingStateForMatchTokens(deps, matchTokens, reason);
    return json({ report });
  }),
];
