import { VALID_ACP_AGENT_IDS } from "../../policy/acp_registry.ts";
import type { AcpAgentPresetId, AcpAgentProfile } from "../../contracts/acp.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { readJson, readJsonObject, readOptionalJsonObject } from "../http/body.ts";
import { json, err } from "../http/response.ts";

const keys = ["acpCapabilityStore", "decisionPointStore", "dreamingService", "executorRouter"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

export const executorsRoutes = [
  route("GET", "/api/settings/executors", async ({ url }, deps) => {
    if (!deps.executorRouter) return null;
    const forceRefresh = url.searchParams.get("refresh") === "true"
      || url.searchParams.get("refresh") === "1"
      || url.searchParams.get("force") === "1";
    const includeAllStatuses = url.searchParams.get("includeAllStatuses") === "true"
      || url.searchParams.get("includeAllStatuses") === "1";
    return json(await deps.executorRouter.getSnapshotAsync({ includeAllStatuses, forceRefresh }));
  }),

  route("PUT", "/api/settings/executors", async ({ req }, deps) => {
    if (!deps.executorRouter) return null;
    const patch = await readJson<Record<string, unknown>>(req);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      return err("Executor settings payload must be a JSON object.", 400);
    }
    return json(await deps.executorRouter.updateSettingsAsync(patch));
  }),

  route("PUT", "/api/settings/executors/profiles/:id", async ({ req }, deps, params) => {
    if (!deps.executorRouter) return null;
    const agentId = decodeURIComponent(params.id);
    if (!VALID_ACP_AGENT_IDS.has(agentId as AcpAgentPresetId)) {
      return err(`Unsupported acpAgentId: ${agentId}`, 400);
    }
    const patch = await readJson<Partial<AcpAgentProfile>>(req);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      return err("Profile update payload must be a JSON object.", 400);
    }
    return json(await deps.executorRouter.updateProfileAsync(agentId as AcpAgentPresetId, patch));
  }),

  route("POST", "/api/settings/executors/:adapter(acp|agy)/probe", async ({ req }, deps) => {
    if (!deps.executorRouter) return null;
    const body = await readJson<{ agentId?: string }>(req).catch(() => ({ agentId: undefined }));
    const agentId = body?.agentId && VALID_ACP_AGENT_IDS.has(body.agentId as AcpAgentPresetId)
      ? (body.agentId as AcpAgentPresetId)
      : undefined;
    const acpStatus = await deps.executorRouter.probeStatusAsync(agentId, { forceRefresh: true });
    return json({ acpStatus });
  }),

  route("GET", "/api/executors/roster", (_ctx, deps) => {
    if (!deps.acpCapabilityStore) return err("ACP capability store unavailable.", 503);
    return json(deps.acpCapabilityStore.getRosterSnapshot());
  }),

  route("POST", "/api/executors/capabilities/refresh", async ({ req }, deps) => {
    if (!deps.acpCapabilityStore) return err("ACP capability store unavailable.", 503);
    const body = req.headers.get("content-length") === "0"
      ? {}
      : await readJson<{ writeWiki?: boolean }>(req).catch(() => ({ writeWiki: false }));
    return json(await deps.acpCapabilityStore.refreshStatusesAsync({ writeWiki: body?.writeWiki === true, forceRefresh: true }));
  }),

  route("GET", "/api/dreaming/status", (_ctx, deps) => {
    if (!deps.dreamingService) return err("Dreaming service unavailable.", 503);
    return json(deps.dreamingService.getStatus());
  }),

  route("GET", "/api/dreaming/reports", ({ url }, deps) => {
    if (!deps.dreamingService) return err("Dreaming service unavailable.", 503);
    let limit = 20;
    if (url.searchParams.has("limit")) {
      const rawLimit = url.searchParams.get("limit")?.trim() ?? "";
      const parsedLimit = Number(rawLimit);
      if (!rawLimit || !Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
        return err("`limit` must be an integer between 1 and 200.", 400);
      }
      limit = parsedLimit;
    }
    return json({ reports: deps.dreamingService.listReports(limit) });
  }),

  route("GET", "/api/dreaming/reports/:id", (_ctx, deps, params) => {
    if (!deps.dreamingService) return err("Dreaming service unavailable.", 503);
    const runId = decodeURIComponent(params.id);
    const report = deps.dreamingService.getReport(runId);
    return report ? json({ report }) : err("Dreaming report not found.", 404);
  }),

  route("POST", "/api/dreaming/run", async ({ req }, deps) => {
    if (!deps.dreamingService) return err("Dreaming service unavailable.", 503);
    const b = await readOptionalJsonObject(req);
    if (b.force !== undefined && typeof b.force !== "boolean") {
      return err("`force` must be a boolean.", 400);
    }
    if (b.async !== undefined && typeof b.async !== "boolean") {
      return err("`async` must be a boolean.", 400);
    }
    if (
      b.windowHours !== undefined
      && (typeof b.windowHours !== "number" || !Number.isFinite(b.windowHours) || b.windowHours < 1 || b.windowHours > 168)
    ) {
      return err("`windowHours` must be a finite number between 1 and 168.", 400);
    }
    const options = { force: b.force, windowHours: b.windowHours };
    if (b.async === true) return json(deps.dreamingService.startDreamAsync(options), 202);
    return json(await deps.dreamingService.runDream(options));
  }),

  route("GET", "/api/eval/decision-points", ({ url }, deps) => {
    if (!deps.decisionPointStore) return err("Decision-point store unavailable.", 503);
    const rawStatus = url.searchParams.get("status");
    const status = rawStatus === "active" || rawStatus === "archived" || rawStatus === "all" ? rawStatus : "active";
    const behaviorId = url.searchParams.get("behavior")?.trim() || undefined;
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit ? Number(rawLimit) : 60;
    if (rawLimit && (!Number.isInteger(limit) || limit < 1 || limit > 300)) {
      return err("`limit` must be an integer between 1 and 300.", 400);
    }
    const cases = deps.decisionPointStore.list({ status, behaviorId, limit });
    return json({ total: cases.length, cases });
  }),

  route("POST", "/api/eval/decision-points/pin", async ({ req }, deps) => {
    if (!deps.decisionPointStore) return err("Decision-point store unavailable.", 503);
    const b = await readJsonObject(req);
    const sessionId = typeof b.sessionId === "string" ? b.sessionId.trim() : "";
    const assistantMessageId = typeof b.assistantMessageId === "string" ? b.assistantMessageId.trim() : "";
    const expectation = typeof b.expectation === "string" ? b.expectation.trim() : "";
    if (!sessionId || !assistantMessageId || !expectation) {
      return err("`sessionId`, `assistantMessageId`, and `expectation` are required.", 400);
    }
    const signals = Array.isArray(b.signals) ? b.signals.filter((s: unknown): s is string => typeof s === "string") : undefined;
    const mustDo = Array.isArray(b.mustDo) ? b.mustDo.filter((s: unknown): s is string => typeof s === "string") : undefined;
    const mustAvoid = Array.isArray(b.mustAvoid) ? b.mustAvoid.filter((s: unknown): s is string => typeof s === "string") : undefined;
    const res = deps.decisionPointStore.captureFromMessage({
      sessionId,
      assistantMessageId,
      source: "manual_pin",
      pinned: true,
      title: typeof b.title === "string" ? b.title : undefined,
      signals,
      reason: typeof b.reason === "string" ? b.reason : undefined,
      rubric: {
        ...(typeof b.behaviorId === "string" && b.behaviorId.trim() ? { behaviorId: b.behaviorId.trim() } : {}),
        expectation,
        ...(mustDo && mustDo.length > 0 ? { mustDo } : {}),
        ...(mustAvoid && mustAvoid.length > 0 ? { mustAvoid } : {}),
      },
    });
    if (!res.captured || !res.item) {
      return err(`Unable to pin decision point: ${res.skippedReason ?? "unknown"}`, 400);
    }
    return json(res, res.updated ? 200 : 201);
  }),

  route("DELETE", "/api/eval/decision-points/:id", (_ctx, deps, params) => {
    if (!deps.decisionPointStore) return err("Decision-point store unavailable.", 503);
    const id = decodeURIComponent(params.id);
    const removed = deps.decisionPointStore.remove(id);
    return removed ? json({ ok: true, id }) : err("Decision point not found.", 404);
  }),
];
