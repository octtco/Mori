import { validSideId } from "../../cognition/side_chat_policy.ts";
import { PersonaStagePreconditionError, PersonaStageValidationError } from "../../execution/persona_stage_store.ts";
import { isPersonaMemoryDomain, PersonaMemoryPreconditionError, PersonaMemoryUnavailableError } from "../../execution/persona_memory_store.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { hasPersonaMemoryCapability, hasV2, type RequestContext } from "../http/context.ts";
import { readModelBody, readJsonObject, parseIfMatch, parseStrictIfMatch } from "../http/body.ts";
import { json, err } from "../http/response.ts";

const keys = ["personaMemory", "sideChats", "lorebook"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

async function stageRoute({ req, url, method }: RequestContext, deps: Deps, params: { personaId: string }) {
  const domain = url.searchParams.get("privacyMode");
  if (url.searchParams.getAll("privacyMode").length !== 1 || !isPersonaMemoryDomain(domain)) return err("Valid privacyMode required.");
  if (domain === "local_only" && !hasV2(req)) return err("Upgrade required.", 426);
  const service = deps.lorebook;
  if (!service) return err("Stage service unavailable.", 503);
  const id = decodeURIComponent(params.personaId);
  if (!validSideId(id)) return err("Invalid persona id.");
  let patch: Record<string, unknown> = {};
  if (method === "PATCH") {
    try { patch = await readModelBody(req); }
    catch { throw new PersonaStageValidationError(); }
  }
  try { deps.sideChats.personas.get(id); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return err("Persona not found.", 404);
    throw error;
  }
  const token = parseStrictIfMatch(req);
  try {
    let stage;
    if (method === "PATCH") stage = service.patchStage(domain, id, patch, token);
    else if (method === "DELETE") stage = service.resetStage(domain, id, token);
    else stage = service.getStage(domain, id);
    return json({ stage }, 200, { ETag: '"' + stage.versionToken + '"' });
  } catch (error) {
    if (!(error instanceof PersonaStagePreconditionError)) throw error;
    const stage = service.getStage(domain, id);
    return json({ error: "Stage version changed.", stage }, 412, { ETag: '"' + stage.versionToken + '"' });
  }
}

export const personasRoutes = [
  route("GET", "/api/personas/:personaId/stage", stageRoute),
  route("PATCH", "/api/personas/:personaId/stage", stageRoute),
  route("DELETE", "/api/personas/:personaId/stage", stageRoute),

  route("*", "/api/personas/:personaId/memory/:entryId?", async ({ req, url, method: m }, deps, params) => {
    if (!hasPersonaMemoryCapability(req)) return err("Upgrade required.", 426);
    if (!deps.personaMemory) return err("Persona memory unavailable.", 503);
    const personaId = decodeURIComponent(params.personaId);
    const privacyMode = url.searchParams.get("privacyMode");
    if (url.searchParams.getAll("privacyMode").length !== 1 || !isPersonaMemoryDomain(privacyMode)) return err("Valid privacyMode ('standard' or 'local_only') is required.");
    try { deps.sideChats.personas.get(personaId); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return err("Persona not found.", 404);
      throw error;
    }
    const entryId = params.entryId;
    if (entryId) {
      if (m !== "PATCH" && m !== "DELETE") return err("Method not allowed.", 405);
      const header = req.headers.get("If-Match")?.trim();
      if (!header) return err("If-Match required.", 428);
      const patch = m === "PATCH" ? await readJsonObject(req) : null;
      if (patch && (Object.keys(patch).some((k) => k !== "text" && k !== "excludeFromGroups")
        || (patch.text === undefined && patch.excludeFromGroups === undefined)
        || (patch.text !== undefined && typeof patch.text !== "string")
        || (patch.excludeFromGroups !== undefined && typeof patch.excludeFromGroups !== "boolean"))) {
        return err("Invalid memory patch.");
      }
      try {
        const token = header.replace(/^"([^"]+)"$/, "$1");
        const memory = deps.personaMemory.changeEntry(privacyMode, personaId, entryId, patch, token);
        if (!memory) return err("Entry not found.", 404);
        return json({ memory }, 200, { ETag: '"' + memory.versionToken + '"' });
      } catch (error) {
        if (error instanceof PersonaMemoryPreconditionError) {
          const view = deps.personaMemory.getView(privacyMode, personaId);
          return json({ error: error.message, view }, 412, { ETag: '"' + view.versionToken + '"' });
        }
        if (error instanceof RangeError) return err("Invalid memory correction.");
        throw new PersonaMemoryUnavailableError();
      }
    }
    if (m === "GET") {
      const memory = deps.personaMemory.getView(privacyMode, personaId);
      return json({ memory }, 200, { "Cache-Control": "no-store", ETag: `"${memory.versionToken}"` });
    }
    if (m === "DELETE") {
      const rawIfMatch = req.headers.get("If-Match");
      const expectedVersion = rawIfMatch === null ? undefined : (parseIfMatch(req) ?? "");
      const cleared = await deps.personaMemory.clearPersonaMemory(privacyMode, personaId, expectedVersion);
      deps.lorebook?.onPersonaMemoryClearedSync(privacyMode, personaId);
      return json(cleared, 200, { "Cache-Control": "no-store" });
    }
    return null;
  }),

  route("*", "/api/personas/:id?", async ({ req, url, method: m }, deps, params) => {
    const store = deps.sideChats.personas, id = params.id;
    if (m === "GET") return json(id ? { persona: store.get(id) } : { personas: store.list() });
    if ((!id && m === "POST") || (id && ["PATCH", "PUT"].includes(m))) {
      return json({ persona: store.save(await readJsonObject(req), id) }, id ? 200 : 201);
    }
    if (id && m === "DELETE") {
      store.delete(id, url.searchParams.get("force") === "true");
      return json({ deleted: true });
    }
    return null;
  }),
];
