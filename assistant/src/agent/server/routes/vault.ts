import path from "node:path";
import type { RegisteredObjectKind } from "../../../types.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { hasV2 } from "../http/context.ts";
import { readJson, parseIfMatch } from "../http/body.ts";
import { json, err, CAPABILITY_HEADERS } from "../http/response.ts";

const keys = ["cognitiveIndex", "objectRegistry"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

export const vaultRoutes = [
  route("GET", "/api/cognitive/docs", ({ url }, deps) => {
    if (!deps.cognitiveIndex) return null;
    const { docs: scannedDocs } = deps.cognitiveIndex.syncFromVaultAndListDocs();
    const kindFilter = url.searchParams.get("kind")?.trim();
    const vault = deps.cognitiveIndex.vault;
    const docs = scannedDocs
      .filter((d) => !kindFilter || d.kind === kindFilter)
      .map((d) => ({
        id: d.id, version: d.version, dataClass: d.classification ?? "personal", kind: d.kind, key: d.key, entityKey: d.entityKey,
        title: d.title || d.key || d.id, body: d.body, state: d.state, currentStatus: d.currentStatus,
        scope: d.scope, visibility: d.visibility, authority: d.authority, sourceRefs: d.sourceRefs,
        contentHash: d.contentHash,
        relPath: path.relative(vault.memoryDir, d.filePath).split(path.sep).join("/"),
        originDeviceId: d.originDeviceId ?? null, syncClock: d.syncClock ?? null,
        createdAt: d.createdAt, updatedAt: d.updatedAt, diagnostic: d.diagnostic,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const conflicts = vault.listConflictFiles().map((c) => {
      const base = docs.find((d) => d.relPath === c.baseRelPath || (c.itemId && d.id === c.itemId));
      return {
        relPath: c.relPath, baseRelPath: c.baseRelPath, itemId: c.itemId, title: c.title,
        conflictBody: c.body, localBody: base?.body ?? "", localHash: base?.contentHash ?? "",
        conflictHash: c.contentHash, updatedAt: c.updatedAt,
      };
    });
    return json({ docs, conflicts });
  }),

  route("PUT", "/api/cognitive/docs/:id", async ({ req }, deps, params) => {
    if (!deps.cognitiveIndex) return null;
    const id = decodeURIComponent(params.id);
    const b = await readJson<{ title?: string; body?: string; expectedHash?: string; force?: boolean }>(req);
    if (typeof b?.body !== "string" || !b.body.trim()) return err("`body` is required.");
    const expectedHash = b.force === true ? undefined : parseIfMatch(req, b.expectedHash);
    const res = deps.cognitiveIndex.vault.updateDocumentBody({
      id, title: typeof b.title === "string" ? b.title : undefined, body: b.body, expectedHash, force: b.force === true,
    });
    if (!res.ok) {
      if (res.conflict) {
        return json({
          conflict: true, error: res.reason, expectedHash: res.expectedHash, diskHash: res.diskHash,
          diskContent: res.externalDocument?.body ?? "",
          conflictPath: path.relative(deps.cognitiveIndex.vault.memoryDir, res.conflictPath).split(path.sep).join("/"),
        }, 409);
      }
      return err(res.reason, 400);
    }
    deps.cognitiveIndex.upsertDocument(res.document, { internalWrite: true });
    return json({
      document: {
        ...res.document,
        relPath: path.relative(deps.cognitiveIndex.vault.memoryDir, res.document.filePath).split(path.sep).join("/"),
      },
    });
  }),

  route("POST", "/api/cognitive/conflicts/resolve", async ({ req }, deps) => {
    if (!deps.cognitiveIndex) return null;
    const b = await readJson<{
      conflictRelPath?: string;
      action?: "keep_local" | "use_conflict" | "save_merged";
      mergedBody?: string;
      expectedLocalHash?: string;
      expectedConflictHash?: string;
    }>(req);
    if (!b?.conflictRelPath || !b.action || !["keep_local", "use_conflict", "save_merged"].includes(b.action)) {
      return err("`conflictRelPath` and valid `action` ('keep_local' | 'use_conflict' | 'save_merged') are required.");
    }
    if (typeof b.expectedLocalHash !== "string" || typeof b.expectedConflictHash !== "string" || !b.expectedConflictHash.trim()) {
      return json({
        error: "处理认知文档冲突必须携带双端版本哈希（expectedLocalHash 与 expectedConflictHash）。",
        code: "PRECONDITION_REQUIRED",
      }, 428);
    }
    const res = deps.cognitiveIndex.vault.resolveConflictFile({
      conflictRelPath: b.conflictRelPath,
      action: b.action,
      mergedBody: b.mergedBody,
      expectedLocalHash: b.expectedLocalHash,
      expectedConflictHash: b.expectedConflictHash,
    });
    if (!res.ok) {
      if (res.conflict) {
        return json({
          conflict: true,
          code: "COGNITIVE_CONFLICT_STALE",
          error: res.reason ?? "Conflict file or base document changed externally.",
          diskHash: res.diskHash ?? "",
          diskContent: res.diskContent ?? "",
          conflictHash: res.conflictHash ?? "",
          conflictBody: res.conflictBody ?? "",
        }, 409);
      }
      return err(res.reason ?? "Conflict resolution failed.", 400);
    }
    deps.cognitiveIndex.syncFromVault();
    return json({ ok: true, resolvedDoc: res.resolvedDoc ?? null });
  }),

  route("GET", "/api/rail/prefs", ({ req }, deps) => {
    if (!deps.objectRegistry) return null;
    return json(deps.objectRegistry.listRailPrefs(hasV2(req)), 200, CAPABILITY_HEADERS);
  }),

  route("PUT", "/api/rail/prefs", async ({ req }, deps) => {
    if (!deps.objectRegistry) return null;
    const b = await readJson<{
      objectId?: string; kind?: RegisteredObjectKind; stableKey?: string; currentPath?: string | null; title?: string;
      pinned?: boolean; hidden?: boolean; markVisited?: boolean;
    }>(req);
    if (!deps.objectRegistry.canAccessRail(b, hasV2(req))) return err("Upgrade required.", 426);
    const saved = deps.objectRegistry.upsertRailPref(b, hasV2(req));
    return json({ ...saved, ...deps.objectRegistry.listRailPrefs(hasV2(req)) }, 200, CAPABILITY_HEADERS);
  }),
];
