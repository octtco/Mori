import type { DocKey } from "../../identity/identity_store.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { readJson, parseIfMatch } from "../http/body.ts";
import { json, sha256Text } from "../http/response.ts";

const keys = ["identity", "runtime"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

export const identityRoutes = [
  route("GET", "/api/identity", (_ctx, deps) => {
    const documents = deps.identity.listDocuments().map((d) => ({ ...d, contentHash: sha256Text(d.content) }));
    return json({ documents });
  }),

  route("POST", "/api/identity/proposals/:id/:action(approve|reject)", (_ctx, deps, params) => {
    const revision = deps.identity.resolveProposal(params.id, params.action === "approve" ? "approved" : "rejected");
    deps.runtime.emit({ type: "identity.updated", docKey: revision.docKey, revision });
    if (revision.approvalId) deps.runtime.emit({ type: "inbox.updated", approvalId: revision.approvalId });
    return json({ revision });
  }),

  route("POST", "/api/identity/:id/rollback", async ({ req }, deps, params) => {
    const body = await readJson<{ targetVersion?: number; version?: number }>(req);
    const revision = deps.identity.rollback(params.id as DocKey, Number(body.targetVersion ?? body.version));
    deps.runtime.emit({ type: "identity.updated", docKey: revision.docKey, revision });
    return json({ revision });
  }),

  route("GET", "/api/identity/:id", (_ctx, deps, params) => {
    const content = deps.identity.read(params.id as DocKey);
    const contentHash = sha256Text(content);
    return json({ docKey: params.id, content, contentHash, versions: deps.identity.listVersions(params.id as DocKey) }, 200, { ETag: `"${contentHash}"` });
  }),

  route("PUT", "/api/identity/:id", async ({ req }, deps, params) => {
    const body = await readJson<{ content?: string; rationale?: string; expectedHash?: string; force?: boolean }>(req);
    const expectedHash = body.force === true ? undefined : parseIfMatch(req, body.expectedHash);
    const currentContent = deps.identity.read(params.id as DocKey);
    const diskHash = sha256Text(currentContent);
    if (expectedHash && expectedHash !== diskHash) {
      return json({
        conflict: true,
        error: "Identity document changed externally on disk.",
        expectedHash,
        diskHash,
        diskContent: currentContent,
      }, 409);
    }
    const revision = deps.identity.update(params.id as DocKey, String(body.content ?? ""), "user_ui", body.rationale, []);
    deps.runtime.emit({ type: "identity.updated", docKey: revision.docKey, revision });
    return json({ revision, contentHash: sha256Text(String(body.content ?? "")) });
  }),
];
