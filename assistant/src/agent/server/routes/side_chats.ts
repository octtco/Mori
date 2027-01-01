import { resolveSideChatCapabilities } from "../../cognition/side_chat_policy.ts";
import { isPersonaMemoryDomain } from "../../execution/persona_memory_store.ts";
import { discoverLocalModels, smokeTestLocalModel } from "../../execution/local_models.ts";
import { referencedPersonas } from "../../execution/side_chat_model.ts";
import { SideChatConflictError } from "../../execution/side_chats.ts";
import { classifyLocalSensitivity } from "../../../kernel/tool_gateway.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { type RequestContext, parseCapabilities, hasV2, hasPersonaMemoryCapability } from "../http/context.ts";
import { readJson, readJsonObject, readOptionalJsonObject, parseIfMatch } from "../http/body.ts";
import { json, err, CAPABILITY_HEADERS } from "../http/response.ts";

const keys = ["db", "localImageService", "runtime", "lorebook", "sideChatState", "sideChats"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

async function localPreset({ req, url, method: m }: RequestContext, deps: Deps, { id }: { id?: string }) {
  const store = deps.sideChats.presets;
  if (m === "GET") return json(id ? { preset: store.get(id) } : { presets: store.list() });
  if ((!id && m === "POST") || (id && ["PATCH", "PUT"].includes(m))) {
    return json({ preset: store.save(await readJsonObject(req), id) }, id ? 200 : 201);
  }
  if (id && m === "DELETE") {
    const count = url.searchParams.get("expectedCount");
    store.delete(id, url.searchParams.get("force") === "true", count === null ? undefined : Number(count));
    return json({ deleted: true });
  }
  return null;
}

export const sideChatsRoutes = [
  route("GET", "/api/settings/local-image", (_ctx, deps) => {
    const images = deps.localImageService;
    if (!images) return null;
    return json(images.getSettings());
  }),

  route("PUT", "/api/settings/local-image", async ({ req }, deps) => {
    const images = deps.localImageService;
    if (!images) return null;
    return json(images.updateSettings(await readJsonObject(req)));
  }),

  route("GET", "/api/settings/local-image/status", async (_ctx, deps) => {
    const images = deps.localImageService;
    if (!images) return null;
    return json(await images.checkHealth());
  }),

  route("GET", "/api/side-chats/:id/images/:key", async ({ url }, deps, params) => {
    const images = deps.localImageService;
    if (!images) return null;
    if (!/^[\w-]+$/.test(params.id) || !/^[\w-]+$/.test(params.key)) return null;
    const side = deps.sideChats.getSideChat(params.id);
    if (!side || side.corrupt || !side.mode || side.mode === "standard") return err("Image not found.", 404);
    if (url.searchParams.get("preview") === "1") {
      const preview = await images.readSessionImagePreview(side.sessionId, params.key);
      if (!preview) return err("Image not found.", 404);
      return new Response(preview.bytes, { headers: {
        "Content-Type": preview.contentType, "Cache-Control": "private, max-age=3600", "Vary": "Authorization", "X-Content-Type-Options": "nosniff",
      } });
    }
    const bytes = images.readSessionImage(side.sessionId, params.key);
    if (!bytes) return err("Image not found.", 404);
    return new Response(bytes, { headers: {
      "Content-Type": "image/png", "Cache-Control": "private, max-age=3600", "Vary": "Authorization", "X-Content-Type-Options": "nosniff",
    } });
  }),

  route("POST", "/api/side-chats/:id/messages/:key/illustrate", async ({ req }, deps, params) => {
    const images = deps.localImageService;
    if (!images) return null;
    if (!/^[\w-]+$/.test(params.id) || !/^[\w-]+$/.test(params.key)) return null;
    const body = await readOptionalJsonObject(req);
    if (Object.keys(body).some(k => !["sceneZh", "style", "seed"].includes(k))
      || (body.sceneZh !== undefined && typeof body.sceneZh !== "string")
      || (body.style !== undefined && typeof body.style !== "string")
      || (body.seed !== undefined && typeof body.seed !== "number")) return err("Invalid illustration request.");
    const sessionId = params.id;
    deps.runtime.assertSessionAdmission(sessionId);
    const { spec } = resolveSideChatCapabilities(deps.db.getSession(sessionId));
    const message = deps.db.getMessage(params.key);
    if (!spec || spec.mode === "standard" || message?.sessionId !== sessionId) return err("Message not found.", 404);
    const previous = message.metadata.generatedImages?.at(-1);
    const useFreshMessage = body.sceneZh === undefined && message.content.trim().length >= 30;
    let userMessage: string | undefined;
    if (useFreshMessage) {
      const history = deps.db.listMessages(sessionId);
      const idx = history.findIndex(m => m.id === message.id);
      userMessage = idx > 0 ? history.slice(0, idx).findLast(m => m.role === "user" && m.status === "committed" && !m.metadata.superseded)?.content : undefined;
    }
    const defaultStyle = images.getSettings().defaultStyle;
    const inheritedStyle = previous?.style && !(defaultStyle.startsWith("anima_") && previous.style.startsWith("wai"))
      ? previous.style
      : undefined;
    const updated = images.scheduleIllustration({
      sessionId, messageId: message.id,
      sceneZh: body.sceneZh ?? (useFreshMessage ? message.content : (previous?.sceneZh ?? message.content)),
      ...(userMessage && { userMessage }),
      ...(useFreshMessage && { refreshSceneZh: true }),
      speakerPersonaId: message.metadata.speakerPersonaId ?? message.metadata.groupRelay?.speakerPersonaId ?? spec.personaId ?? undefined,
      styleHint: body.style ?? inheritedStyle, seed: body.seed, personas: referencedPersonas(deps.db, spec),
    });
    return json({ message: updated }, 202, { "Cache-Control": "no-store" });
  }),

  route("POST", "/api/settings/local-models/discover", async ({ req }, deps) => {
    const body = await readJson<Parameters<typeof deps.sideChats.presets.save>[0]>(req);
    if (!body.baseUrl || !body.runtime) return err("Local endpoint and runtime required.");
    return json({ models: await discoverLocalModels(body.baseUrl, body.runtime) });
  }),

  route("*", "/api/local-models/:id/:action(smoke-test|dependents|rebind)", async ({ req, method: m }, deps, params) => {
    const store = deps.sideChats.presets;
    const id = params.id;
    if (params.action === "rebind" && m === "POST") {
      if (!hasV2(req)) return err("Upgrade required.", 426);
      return json(deps.sideChats.rebindLocalModel(id, await readJsonObject(req)));
    }
    if (params.action === "dependents" && m === "GET") return json({ dependentSideChatCount: store.dependentSessions(id).length });
    if (params.action === "smoke-test" && m === "POST") return json(await smokeTestLocalModel(store.get(id)));
    return err("Method not allowed.", 405);
  }),

  route("*", "/api/local-models/:id?", localPreset),

  route("*", "/api/settings/local-models/:id?", localPreset),

  route("GET", "/api/side-chats/capabilities", ({ req, url }, deps) => {
    const caps = parseCapabilities(req);
    const v2 = caps.has("side_chat_v2");
    return json(
      deps.sideChats.capabilities(url.searchParams.get("parentSessionId") ?? undefined, {
        personaMemory: v2 && caps.has("persona_memory"),
        lorebook: v2 && Boolean(deps.lorebook),
        sideChatState: v2 && Boolean(deps.sideChatState),
        groupMemoryToggle: v2 && caps.has("group_memory_toggle"),
        trustedPresetSwitch: caps.has("trusted_preset_switch"),
      }),
      200,
      CAPABILITY_HEADERS,
    );
  }),

  route("GET", "/api/side-chats/persona-recents", ({ req, url }, deps) => {
    if (!hasPersonaMemoryCapability(req)) return err("Upgrade required.", 426);
    const privacyMode = url.searchParams.get("privacyMode");
    if (!isPersonaMemoryDomain(privacyMode)) return err("Valid privacyMode ('standard' or 'local_only') is required.");
    const personaIds = deps.sideChats.listRecentPersonaIds({
      privacyMode,
      parentSessionId: url.searchParams.get("parentSessionId") ?? undefined,
    });
    return json({ personaIds }, 200, { "Cache-Control": "no-store" });
  }),

  route("POST", "/api/side-chats/:id/pull-group", async ({ req }, deps, params) => {
    if (!hasPersonaMemoryCapability(req)) return err("Upgrade required.", 426);
    const sourceSessionId = decodeURIComponent(params.id);
    if (!deps.sideChats.getSideChat(sourceSessionId)) return err("Source side chat not found.", 404);
    const input = await readJsonObject(req);
    const idempotencyKey = req.headers.get("Idempotency-Key") ?? undefined;
    const { sideChat, replayed } = deps.sideChats.pullGroupFromDirect(sourceSessionId, input, idempotencyKey);
    return json({ sideChat }, replayed ? 200 : 201, { "Cache-Control": "no-store" });
  }),

  route("GET", "/api/side-chats", ({ req, url }, deps) => {
    const v2 = hasV2(req);
    const sideChats = deps.sideChats.listSideChats(url.searchParams.get("parentSessionId") ?? undefined)
      .filter(s => v2 || !resolveSideChatCapabilities(deps.db.getSession(s.sessionId)).isLocalOnly);
    return json({ sideChats }, 200, CAPABILITY_HEADERS);
  }),

  route("POST", "/api/side-chats", async ({ req }, deps) => {
    const input = await readJsonObject(req);
    if (input.privacyMode === "local_only" && !hasV2(req)) return err("Upgrade required.", 426);
    try {
      const { sideChat, replayed } = deps.sideChats.createOnce(input, req.headers.get("Idempotency-Key")?.trim());
      return json({ sideChat }, replayed ? 200 : 201);
    } catch (error) {
      if (error instanceof SideChatConflictError) return json({ error: error.message, code: "SIDE_CHAT_IDEMPOTENCY_CONFLICT" }, 409);
      throw error;
    }
  }),

  route("GET", "/api/side-chats/:id/lorebook-preview", ({ req }, deps, params) => {
    const id = decodeURIComponent(params.id);
    const { spec } = resolveSideChatCapabilities(deps.db.getSession(id));
    if (!spec || (spec.mode !== "group_chat" && !(spec.mode === "chat_only" && spec.personaId))) return err("Side chat not found.", 404);
    if (spec.privacyMode === "local_only" && !hasV2(req)) return err("Upgrade required.", 426);
    if (!deps.lorebook) return err("Lorebook unavailable.", 503);
    const preview = deps.lorebook.previewForSession(id);
    return preview ? json({ preview }) : err("Side chat not found.", 404);
  }),

  route("*", "/api/side-chats/:id/state", ({ req, method: m }, deps, params) => {
    const id = decodeURIComponent(params.id);
    const { spec } = resolveSideChatCapabilities(deps.db.getSession(id));
    if (!spec || (spec.mode !== "group_chat" && !spec.personaId)) return err("Side chat not found.", 404);
    if (spec.privacyMode === "local_only" && !hasV2(req)) return err("Upgrade required.", 426);
    if (!deps.sideChatState) return err("Side chat state unavailable.", 503);
    if (m === "GET") {
      const view = deps.sideChatState.getViewForSession(id);
      if (!view) return err("Side chat not found.", 404);
      return json({ state: view.state }, 200, { ETag: `"${view.state.versionToken}"` });
    }
    if (m === "DELETE") {
      const match = req.headers.get("If-Match");
      const token = match === null || match === "*" ? undefined : (parseIfMatch(req) ?? "");
      const result = deps.sideChatState.clearStateForSession(id, token);
      return result ? json(result) : err("Side chat not found.", 404);
    }
    return err("Method not allowed.", 405);
  }),

  route("PATCH", "/api/side-chats/:id", async ({ req }, deps, params) => {
    try {
      return json({ sideChat: deps.sideChats.patchSideChat(decodeURIComponent(params.id), await readJsonObject(req)) });
    } catch (error) {
      if (error instanceof SideChatConflictError) {
        return json({ error: error.message, code: "SIDE_CHAT_CONFLICT" }, 409);
      }
      throw error;
    }
  }),

  route("GET", "/api/side-chats/:id", (_ctx, deps, params) => {
    const sideChat = deps.sideChats.getSideChat(decodeURIComponent(params.id));
    return sideChat ? json({ sideChat }) : err("Side chat not found.", 404);
  }),

  route("DELETE", "/api/side-chats/:id", async ({ url }, deps, params) => {
    const id = decodeURIComponent(params.id);
    const side = deps.sideChats.getSideChat(id);
    if (!side) return err("Side chat not found", 404);
    const emptySince = url.searchParams.get("emptySince");
    if (emptySince !== null) {
      const binding = side.modelBinding;
      if (side.mode !== "standard" || side.privacyMode !== "standard" || !emptySince || side.updatedAt !== emptySince
        || side.createdAt !== side.updatedAt || (binding?.kind !== "cloud_slot" && binding?.kind !== "cloud_preset")
        || binding.bindingRevision || deps.runtime.isSessionActive(id)
        || deps.db.raw.query("SELECT 1 FROM messages WHERE session_id = ? LIMIT 1").get(id)) {
        return json({ code: "SIDE_CHAT_NOT_EMPTY", error: "The original side chat changed and was kept." }, 409);
      }
    }
    return json(await deps.sideChats.deleteSideChat(id));
  }),

  route("POST", "/api/side-chats/:id/:action(preview|bring-back)", async ({ req }, deps, params) => {
    const id = decodeURIComponent(params.id);
    if (params.action === "preview") return json(await deps.sideChats.previewSummary(id));
    const { summary } = await readJson<{ summary?: string }>(req);
    if (typeof summary !== "string" || !summary.trim() || classifyLocalSensitivity(summary).level === "secret") return err("请检查带回的内容。");
    return json({ sideChat: deps.sideChats.distillSideChat(id, { summary, parentMessageText: summary.trim(), toMemory: false }) });
  }),

  route("POST", "/api/side-chats/:id/distill", async ({ req }, deps, params) => {
    return json({ sideChat: await deps.sideChats.distillSideChatAuto(params.id, await readJson(req)) });
  }),
];
