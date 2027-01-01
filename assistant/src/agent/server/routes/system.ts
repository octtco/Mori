import { resolveSideChatCapabilities } from "../../cognition/side_chat_policy.ts";
import type { ApiRouterDeps, ConnectionSettingsUpdate } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { sanitizeConnectedDevices } from "../http/context.ts";
import { readJson } from "../http/body.ts";
import { json, err, CAPABILITY_HEADERS } from "../http/response.ts";

const keys = [
  "clearConnectionSecret", "credBroker", "db", "gateway", "getConnectedDevices",
  "getConnectionSettings", "notifications", "recoveryReport", "runtime", "startedAt", "toolGateway",
  "traceStore", "updateConnectionSettings", "workSessions",
] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

export const systemRoutes = [
  route("GET", "/api/status", ({ req }, deps) => {
    const cred = deps.credBroker.getOpenAIStatus();
    const traceHealth = deps.traceStore?.getHealth();
    return json({
      online: true, features: { trustedPresetSwitch: true }, chatControls: true, slice: "core", startedAt: deps.startedAt, provider: deps.gateway.getProviderInfo(),
      credentialSource: cred.source, credentialPresent: cred.present, budget: deps.gateway.getBudgetSummary(),
      concurrency: deps.runtime.getConcurrencyStats(), recovery: deps.recoveryReport,
      restorePaused: deps.db.getState("restore_paused") === "true", restorePausedReason: deps.db.getState("restore_paused_reason") || null,
      pauseAllBackground: deps.db.getState("pause_all_background") === "true",
      pendingInboxCount: deps.toolGateway.ledger.listApprovals("pending").length,
      lastBackupAt: deps.db.getState("last_backup_at"), migrations: deps.db.getAppliedMigrations(),
      device: deps.db.getLocalDeviceIdentity(),
      latestEventSeq: deps.runtime.getLatestEventSeq(),
      eventEpoch: deps.runtime.getEventEpoch(),
      connectedDevices: sanitizeConnectedDevices(req, deps),
      ...(traceHealth ? { traceDegraded: traceHealth.degraded, traceHealth } : {}),
    }, 200, CAPABILITY_HEADERS);
  }),

  route("GET", "/api/settings/notifications", (_ctx, deps) => {
    if (!deps.notifications) return null;
    return json({ bark: deps.notifications.getSnapshot() });
  }),

  route("PUT", "/api/settings/notifications", async ({ req }, deps) => {
    if (!deps.notifications) return null;
    return json({ bark: deps.notifications.updateSettings(await readJson(req)) });
  }),

  route("POST", "/api/settings/notifications/test", async (_ctx, deps) => {
    if (!deps.notifications) return null;
    return json({ ok: true, ...await deps.notifications.sendTestPush() });
  }),

  route("GET", "/api/settings/connections", (_ctx, deps) => {
    return json({ connections: deps.getConnectionSettings() });
  }),

  route("PUT", "/api/settings/connections", async ({ req }, deps) => {
    const b = await readJson<ConnectionSettingsUpdate>(req);
    return json({ connections: deps.updateConnectionSettings({
      openaiApiKey: typeof b.openaiApiKey === "string" ? b.openaiApiKey : undefined,
      openaiModel: typeof b.openaiModel === "string" ? b.openaiModel : undefined,
      openaiBaseUrl: typeof b.openaiBaseUrl === "string" ? b.openaiBaseUrl : undefined,
    }) });
  }),

  route("DELETE", "/api/settings/connections/secret/:id", (_ctx, deps, params) => {
    const key = decodeURIComponent(params.id);
    return key === "OPENAI_API_KEY" ? json({ connections: deps.clearConnectionSecret(key) }) : err(`Unsupported secret key: ${key}`);
  }),

  route("POST", "/api/system/clear-restore-pause", (_ctx, deps) => {
    deps.db.clearRestorePause();
    deps.workSessions.recoverPendingDeliveries();
    deps.runtime.emit({ type: "system.status", status: { restorePaused: false } });
    return json({ ok: true, restorePaused: false });
  }),

  route("POST", "/api/system/background-pause", async ({ req }, deps) => {
    const paused = Boolean((await readJson<{ paused?: boolean }>(req)).paused);
    deps.db.setState("pause_all_background", String(paused));
    if (paused) for (const s of deps.db.listSessions("work")) if (s.status === "active") deps.workSessions.controlWorkSession(s.id, "pause", "全局后台暂停");
    return json({ ok: true, pauseAllBackground: paused });
  }),

  route("GET", "/api/budget", (_ctx, deps) => {
    return json({ budget: deps.gateway.getBudgetSummary() });
  }),

  route("GET", "/api/audit", ({ url }, deps) => {
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const events = deps.db.listAuditEvents(Number.isFinite(limit) ? limit : 50)
      .filter(e => !e.sessionId || resolveSideChatCapabilities(deps.db.getSession(e.sessionId)).allowGlobalDiagnostics);
    return json({ events });
  }),
];
