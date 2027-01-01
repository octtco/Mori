import { LorebookValidationError } from "../../execution/lorebook_store.ts";
import { isPersonaMemoryDomain } from "../../execution/persona_memory_store.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { hasV2, type RequestContext } from "../http/context.ts";
import { parseStrictIfMatch, readModelBody } from "../http/body.ts";
import { json, err } from "../http/response.ts";
import { defineRoute } from "../http/router.ts";

const keys = ["lorebook", "sideChats"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

async function handle({ req, url, method }: RequestContext, { lorebook }: Deps, params: { id?: string }) {
  const query = url.searchParams.getAll("privacyMode");
  if (query.length > 1) return err("Duplicate privacyMode.");
  let input: Record<string, unknown> = {};
  if (method === "POST" || method === "PUT") {
    try { input = await readModelBody(req); }
    catch { throw new LorebookValidationError(); }
    if (method === "POST" && input.privacyMode === undefined) return err("Missing privacyMode.");
    if (input.privacyMode !== undefined && query.length && input.privacyMode !== query[0]) return err("Conflicting privacyMode.");
  }
  const domain = input.privacyMode === undefined ? query[0] : input.privacyMode;
  if (!isPersonaMemoryDomain(domain)) return err("Valid privacyMode required.");
  if (domain === "local_only" && !hasV2(req)) return err("Upgrade required.", 426);
  if (!lorebook) return err("Lorebook unavailable.", 503);
  const id = params.id && decodeURIComponent(params.id);
  if (!id && method === "GET") return json({ lorebooks: lorebook.listLorebooks(domain) });
  const token = parseStrictIfMatch(req);
  if (id && method === "DELETE") {
    lorebook.deleteLorebook(domain, id, token);
    return json({ deleted: true });
  }
  let book;
  if (!id) book = lorebook.createLorebook(input);
  else if (method === "PUT") book = lorebook.updateLorebook(domain, id, input, token);
  else book = lorebook.getLorebook(domain, id);
  const ETag = '"' + lorebook.lorebookStore.versionToken(book) + '"';
  return json({ lorebook: book }, method === "POST" ? 201 : 200, { ETag });
}

export const lorebooksRoutes = [
  route("GET", "/api/lorebooks", (ctx, deps) => handle(ctx, deps, {})),
  route("POST", "/api/lorebooks", (ctx, deps) => handle(ctx, deps, {})),
  route("GET", "/api/lorebooks/:id", handle),
  route("PUT", "/api/lorebooks/:id", handle),
  route("DELETE", "/api/lorebooks/:id", handle),
];
