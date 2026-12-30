import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import { LiveSlotDescriptorRegistry } from "../src/agent/execution/side_chat_model.ts";
import { handleApiRequest, type ApiRouterDeps } from "../src/agent/server/routes.ts";
import type { RunningAssistantServer } from "../src/agent/server/server.ts";
import type { CloudModelPresetView, CloudProviderView } from "../src/agent/providers/model_settings.ts";
import { CredentialBroker, CUSTOM_PROVIDER_SECRET_RE, isManagedSecretName, isProviderSecretName, LocalFileSecretStore, type ProviderSecretName } from "../src/kernel/cred_broker.ts";

const tempDirs: string[] = [];
const runningApps: Array<BootstrappedAssistant<RunningAssistantServer | null>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (runningApps.length) runningApps.pop()?.shutdown();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function startServer() {
  const dataDir = makeTempDir("pa-cloud-models-");
  const secretStore = new LocalFileSecretStore(dataDir);
  const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {
    ASSISTANT_API_TOKEN: "test-token",
  });
  const app = bootstrapAssistant(config, {
    secretStore,
    disableBackgroundTimers: true,
  });
  runningApps.push(app);
  const baseUrl = app.server!.url;
  const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
  return { app, secretStore, baseUrl, headers };
}

describe("Unified Cloud Model Library & Slot Assignment", () => {
  test("GET /api/settings/models synthesizes presets from legacy slots without writing to SQLite", async () => {
    const { app, baseUrl, headers } = startServer();
    app.modelSettings.setSecret("OPENAI_API_KEY", "sk-legacy-123456");
    app.db.setState("model_slots_v02", JSON.stringify({
      companion: { protocol: "openai_responses", vendor: "openai", model: "gpt-5.2", secretName: "OPENAI_API_KEY" },
    }));
    app.modelSettings.reload();

    expect(app.db.getState("cloud_model_presets_v1")).toBeNull();
    const res = await fetch(`${baseUrl}/api/settings/models`, { headers });
    expect(res.status).toBe(200);
    const payload = await res.json() as { settings: any };
    expect(app.db.getState("cloud_model_presets_v1")).toBeNull();
    expect(payload.settings.cloudModels).toHaveLength(1);
    expect(payload.settings.cloudModels[0]).toMatchObject({
      presetId: "legacy-companion",
      label: "gpt-5.2",
      model: "gpt-5.2",
      secretName: "OPENAI_API_KEY",
      secretPresent: true,
      assignedSlots: ["companion"],
    });
    expect(payload.settings.slots.companion.presetId).toBe("legacy-companion");
  });

  test("CRUD cloud models, inline Keychain secret storage, presetId slot assignment, cascade updates, and conflict-guarded delete", async () => {
    const { app, secretStore, baseUrl, headers } = startServer();

    // 1. Create first cloud model with inline API key (never stored in SQLite JSON)
    const create1 = await fetch(`${baseUrl}/api/settings/cloud-models`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "GPT-6.3 主力",
        protocol: "openai_responses",
        vendor: "openai",
        model: "gpt-6.3-astra",
        secretName: "OPENAI_API_KEY",
        apiKey: "sk-inline-openai-secret",
      }),
    });
    expect(create1.status).toBe(201);
    const created1 = await create1.json() as { preset: any; settings: any };
    expect(created1.preset.secretPresent).toBe(true);
    expect(created1.preset.apiKey).toBeUndefined();
    const rawSaved = app.db.getState("cloud_model_presets_v1") ?? "";
    expect(rawSaved.includes("sk-inline-openai-secret")).toBe(false);
    expect(secretStore.get("OPENAI_API_KEY")).toBe("sk-inline-openai-secret");

    // 2. Create second cloud model (Anthropic)
    const create2 = await fetch(`${baseUrl}/api/settings/cloud-models`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "Claude Sonnet",
        protocol: "anthropic",
        model: "claude-sonnet-4-6",
        secretName: "ANTHROPIC_API_KEY",
        apiKey: "sk-ant-inline-secret",
        reasoningSupportedEfforts: ["off", "low", "high"],
      }),
    });
    expect(create2.status).toBe(201);
    const created2 = await create2.json() as { preset: any };
    const id1 = created1.preset.presetId as string;
    const id2 = created2.preset.presetId as string;

    // 3. Assign companion and worker purely by presetId
    const assign = await fetch(`${baseUrl}/api/settings/models`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        companion: { presetId: id1 },
        worker: { presetId: id2 },
      }),
    });
    expect(assign.status).toBe(200);
    const assigned = await assign.json() as { settings: any };
    expect(assigned.settings.slots.companion.presetId).toBe(id1);
    expect(assigned.settings.slots.companion.model).toBe("gpt-6.3-astra");
    expect(assigned.settings.slots.worker.presetId).toBe(id2);
    expect(assigned.settings.slots.worker.model).toBe("claude-sonnet-4-6");
    expect(assigned.settings.slots.worker.reasoningCapability.supported).toEqual(["off", "low", "high"]);

    // 4. Editing a bound preset cascades live to the bound slot & gateway
    const update1 = await fetch(`${baseUrl}/api/settings/cloud-models/${encodeURIComponent(id1)}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        label: "GPT-6.3 Upgraded",
        protocol: "openai_responses",
        vendor: "openai",
        model: "gpt-6.3-turbo",
        secretName: "OPENAI_API_KEY",
      }),
    });
    expect(update1.status).toBe(200);
    const updated1 = await update1.json() as { preset: any; settings: any };
    expect(updated1.preset.label).toBe("GPT-6.3 Upgraded");
    expect(updated1.settings.slots.companion.model).toBe("gpt-6.3-turbo");
    expect(app.gateway.getSlotInfo("companion").model).toBe("gpt-6.3-turbo");

    // 5. Deleting companion-bound preset is always blocked with 409
    const delCompanion = await fetch(`${baseUrl}/api/settings/cloud-models/${encodeURIComponent(id1)}?force=true`, {
      method: "DELETE",
      headers,
    });
    expect(delCompanion.status).toBe(409);

    // 6. Deleting worker-bound preset returns 409 without force, succeeds with force and resets worker to inherit
    const delWorkerNoForce = await fetch(`${baseUrl}/api/settings/cloud-models/${encodeURIComponent(id2)}`, {
      method: "DELETE",
      headers,
    });
    expect(delWorkerNoForce.status).toBe(409);

    const delWorkerForce = await fetch(`${baseUrl}/api/settings/cloud-models/${encodeURIComponent(id2)}?force=true`, {
      method: "DELETE",
      headers,
    });
    expect(delWorkerForce.status).toBe(200);
    const afterDel = await delWorkerForce.json() as { deleted: boolean; settings: any };
    expect(afterDel.deleted).toBe(true);
    expect(afterDel.settings.slots.worker.inherited).toBe(true);
    expect(afterDel.settings.cloudModels.map((p: any) => p.presetId)).toEqual([id1]);
  });
});

function fixture(fetchImpl?: typeof fetch) {
  const dataDir = makeTempDir("pa-cloud-routes-");
  const secretStore = new LocalFileSecretStore(dataDir);
  const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--provider", "mock"], {}), {
    secretStore, env: {}, fetchImpl, disableHttpServer: true, disableBackgroundTimers: true,
  });
  runningApps.push(app);
  const request = async (method: string, route: string, body?: unknown) => {
    const url = new URL("http://localhost/api/settings/" + route);
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const req = new Request(url, { method, body: raw, headers: { "Content-Type": "application/json" } });
    return handleApiRequest(req, url, app as unknown as ApiRouterDeps);
  };
  return { app, secretStore, request };
}

const basePreset = { protocol: "openai_responses", model: "gpt-5" } as const;

describe("Cloud model security, migration and live bindings", () => {
  test("both polling routes leave state.json, main and trace SQLite untouched before and after migration", async () => {
    const { app, request } = fixture();
    app.modelSettings.setSecret("OPENAI_API_KEY", "legacy-credential");
    app.db.setState("model_slots_v02", JSON.stringify({ companion: basePreset, worker: basePreset }));
    app.modelSettings.reload();
    const snapshot = () => {
      app.traceStore.flush();
      return [
        app.db.raw.query("SELECT total_changes() AS n").get(),
        app.traceStore.getReadableDb()!.query("SELECT total_changes() AS n").get(),
        fs.readFileSync(app.db.statePath, "utf8"),
      ];
    };
    for (const migrated of [false, true]) {
      if (migrated) app.modelSettings.updateSettings({ utility: { presetId: "legacy-companion" } });
      const before = snapshot();
      for (const route of ["models", "cloud-models"]) {
        const res = await request("GET", route);
        expect(res.status).toBe(200);
        expect(res.headers.has("X-Trace-Id")).toBe(false);
        expect(await res.text()).toContain("legacy-companion");
      }
      expect(snapshot()).toEqual(before);
      expect(app.modelSettings.listCloudModels()).toHaveLength(1);
      expect(app.modelSettings.listCloudModels()[0]?.assignedSlots).toEqual(migrated
        ? ["companion", "worker", "utility"] : ["companion", "worker"]);
    }
  });

  for (const slot of ["companion", "worker", "utility"] as const) {
    test("legacy " + slot + " survives edit, reassignment, force guards and reload", async () => {
      const { app, request } = fixture();
      app.modelSettings.setSecret("OPENAI_API_KEY", "legacy-credential");
      app.db.setState("model_slots_v02", JSON.stringify({
        companion: basePreset, worker: { ...basePreset, model: "w" }, utility: { ...basePreset, model: "u" },
      }));
      app.modelSettings.reload();
      const presetId = "legacy-" + slot;
      const route = "cloud-models/" + presetId;
      expect((await request("DELETE", route + "?force=false")).status).toBe(409);
      expect(app.db.getState("cloud_model_presets_v1")).toBeNull();
      expect((await request("PATCH", route, { model: "o3" })).status).toBe(200);
      expect(app.gateway.getSlotInfo(slot).model).toBe("o3");
      const assignment = { presetId, reasoningEffort: "max", channelDataScope: "full_trust", allowCrossProviderRestricted: true };
      expect((await request("PUT", "models", { [slot]: assignment })).status).toBe(200);
      app.modelSettings.reload();
      expect(app.gateway.getSlotInfo(slot)).toMatchObject({
        model: "o3", reasoningEffort: "high", channelDataScope: "full_trust", allowCrossProviderRestricted: true,
      });
      expect((await request("DELETE", route + "?force=false")).status).toBe(409);
      if (slot === "companion") {
        expect((await request("DELETE", route + "?force=true")).status).toBe(409);
        expect((await request("PUT", "models", { companion: { presetId: "legacy-worker" } })).status).toBe(200);
        expect((await request("DELETE", route + "?force=false")).status).toBe(200);
      } else {
        expect((await request("DELETE", route + "?force=true")).status).toBe(200);
        expect(app.gateway.getSlotInfo(slot).inherited).toBe(true);
        expect(() => LiveSlotDescriptorRegistry.snapshot(app.gateway, "snapshot", slot)).toThrow();
      }
      app.modelSettings.reload();
      expect((await request("GET", route)).status).toBe(404);
      expect((await request("DELETE", route + "?force=true")).status).toBe(404);
      expect((await request("PUT", "models", { [slot]: { presetId } })).status).toBe(404);
    });
  }

  test("first mixed assignment freezes legacy IDs and preserves old slots as reusable presets", async () => {
    const { app, request } = fixture();
    app.modelSettings.setSecret("OPENAI_API_KEY", "legacy-credential");
    app.db.setState("model_slots_v02", JSON.stringify({ companion: basePreset, worker: { ...basePreset, model: "o3" } }));
    app.modelSettings.reload();
    const res = await request("PUT", "models", {
      companion: { ...basePreset, model: "new-model" }, utility: { presetId: "legacy-worker" },
    });
    expect(res.status).toBe(200);
    expect(app.modelSettings.listCloudModels()).toHaveLength(3);
    expect(app.modelSettings.getSettings().slots.companion?.presetId).not.toBe("legacy-companion");
    expect((await request("PUT", "models", { companion: { presetId: "legacy-companion" } })).status).toBe(200);
    expect(app.gateway.getSlotInfo("companion").model).toBe("gpt-5");
  });

  test("PATCH cascades and clears fields on all bound slots and live side-chat descriptors", async () => {
    const { app, request } = fixture();
    const { preset } = app.modelSettings.saveCloudModel({
      protocol: "chat_completions", model: "relay", vendor: "custom_relay", baseUrl: "https://relay.example/v1/",
      apiKey: "relay-original-key", reasoningSupportedEfforts: ["off", "max"], label: "relay label",
    });
    const presetId = preset.presetId;
    const route = "cloud-models/" + presetId;
    const opts = { presetId, channelDataScope: "full_trust", reasoningEffort: "max", allowCrossProviderRestricted: true };
    expect((await request("PUT", "models", { companion: opts, worker: opts })).status).toBe(200);
    expect((await request("PATCH", route, { label: "renamed" })).status).toBe(200);
    expect(app.modelSettings.listCloudModels()[0]).toMatchObject({
      label: "renamed", model: "relay", vendor: "custom_relay", secretName: "CUSTOM_RELAY_API_KEY",
      baseUrl: "https://relay.example/v1", reasoningSupportedEfforts: ["off", "max"],
    });
    expect(LiveSlotDescriptorRegistry.snapshot(app.gateway, "snapshot", "worker").normalizedBaseUrl).toBe("https://relay.example/v1");
    expect((await request("PATCH", route, { baseUrl: "", vendor: null, reasoningSupportedEfforts: null,
      protocol: "openai_responses", model: "o3", secretName: "OPENAI_API_KEY", apiKey: "updated-provider-key" })).status).toBe(200);
    for (const slot of ["companion", "worker"] as const) {
      const info = app.modelSettings.getSettings().slots[slot]!;
      expect(info).toMatchObject({ model: "o3", presetId, secretName: "OPENAI_API_KEY",
        reasoningEffort: "high", channelDataScope: "full_trust", allowCrossProviderRestricted: true });
      expect(info.reasoningCapability.source).toBe("inferred");
      for (const key of ["baseUrl", "vendor", "reasoningSupportedEfforts"] as const) expect(info[key]).toBeUndefined();
      expect(LiveSlotDescriptorRegistry.snapshot(app.gateway, "snapshot", slot)).toMatchObject({
        protocol: "openai_responses", model: "o3", normalizedBaseUrl: "", provider: "openai",
      });
    }
    expect((await request("PUT", "models", {
      slotScopes: { worker: "public_only" }, slotReasoning: { worker: { reasoningSummary: false } },
    })).status).toBe(200);
    expect((await request("PATCH", route, { baseUrl: "https://second.example", reasoningSupportedEfforts: ["low"] })).status).toBe(200);
    expect(app.gateway.getSlotInfo("worker")).toMatchObject({ channelDataScope: "public_only", reasoningEffort: "low", reasoningSummary: false });
    expect((await request("PATCH", route, { baseUrl: null, reasoningSupportedEfforts: null })).status).toBe(200);
    app.modelSettings.reload();
    expect(app.modelSettings.getSettings().slots.worker?.baseUrl).toBeUndefined();
    expect(app.modelSettings.getSettings().slots.worker?.reasoningCapability.source).toBe("inferred");
    expect(app.gateway.getSlotInfo("worker").channelDataScope).toBe("public_only");
    expect(LiveSlotDescriptorRegistry.snapshot(app.gateway, "snapshot", "companion").normalizedBaseUrl).toBe("");
  });

  test("shared credential rotation rebuilds both providers and failed multi-slot writes publish nothing", async () => {
    const { app, request } = fixture();
    const first = app.modelSettings.saveCloudModel({ ...basePreset, apiKey: "original-key" }).preset;
    const second = app.modelSettings.saveCloudModel({ ...basePreset, model: "o3" }).preset;
    app.modelSettings.updateSettings({ companion: { presetId: first.presetId }, worker: { presetId: second.presetId } });
    const installs = spyOn(app.gateway, "setSlotConfig");
    try {
      const before = fs.readFileSync(app.db.statePath, "utf8");
      const invalid = await request("PUT", "models", {
        companion: { presetId: second.presetId }, worker: { presetId: "missing" },
      });
      expect(invalid.status).toBe(404);
      expect(installs).not.toHaveBeenCalled();
      expect(fs.readFileSync(app.db.statePath, "utf8")).toBe(before);

      const rotation = await request("PATCH", "cloud-models/" + first.presetId, { apiKey: "rotated-key" });
      expect(rotation.status).toBe(200);
      expect(installs.mock.calls.map(([slot]) => slot)).toEqual(["companion", "worker"]);
      expect(app.credBroker.getProviderApiKey("OPENAI_API_KEY")).toBe("rotated-key");
      expect(app.gateway.getSlotInfo("worker").model).toBe("o3");
      expect(app.modelSettings.getSettings().slots.worker?.presetId).toBe(second.presetId);
    } finally {
      installs.mockRestore();
    }
  });

  test("a first forced delete of a shared legacy secondary clears both bindings and reclamps inherited slots", async () => {
    const { app, request } = fixture();
    app.modelSettings.setSecret("OPENAI_API_KEY", "legacy-key");
    const secondary = { ...basePreset, reasoningEffort: "off", reasoningSummary: false };
    app.db.setState("model_slots_v02", JSON.stringify({
      companion: { ...basePreset, model: "o3" }, worker: secondary, utility: secondary,
    }));
    app.modelSettings.reload();
    const route = "cloud-models/legacy-worker";
    expect((await request("DELETE", route + "?force=false")).status).toBe(409);
    expect((await request("DELETE", route + "?force=true")).status).toBe(200);
    expect(app.modelSettings.listCloudModels().map((p) => p.presetId)).toEqual(["legacy-companion"]);
    for (const slot of ["worker", "utility"] as const) {
      expect(app.gateway.getSlotInfo(slot)).toMatchObject({ inherited: true, model: "o3", reasoningEffort: "low", reasoningSummary: true });
      expect(app.modelSettings.getSettings().slots[slot]?.presetId).toBeUndefined();
    }
  });

  test("strict bodies, duplicate keys, unknown IDs and fields cannot smuggle secrets or override presets", async () => {
    const { app, request, secretStore } = fixture();
    const apiKey = "opaque-secret-canary";
    const { preset: { presetId } } = app.modelSettings.saveCloudModel(basePreset);
    const before = fs.readFileSync(app.db.statePath, "utf8");
    for (const body of [
      "null", "[]", '{"apiKey":"opaque-secret-canary",', '{"model":"a","\\u006dodel":"b","protocol":"anthropic"}',
      {}, { model: "a" }, { protocol: "anthropic" }, { ...basePreset, label: 3 }, { ...basePreset, model: "m\n" },
      { ...basePreset, label: "\u0000a" }, { ...basePreset, apiKey: "x\r\nabc" }, { ...basePreset, apiKey: 123 },
      { ...basePreset, extra: apiKey }, { ...basePreset, baseUrl: "https://user:pass@relay.example/v1" },
      { ...basePreset, baseUrl: "https://relay.example/?token=" + apiKey }, { ...basePreset, baseUrl: "https://169.254.169.254" },
      { ...basePreset, baseUrl: "https://re\tlay.example" }, { ...basePreset, model: apiKey, apiKey },
      { ...basePreset, model: "new", label: apiKey, apiKey }, { ...basePreset, reasoningSupportedEfforts: ["invalid"] },
    ]) {
      const res = await request("POST", "cloud-models", body);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(apiKey);
    }
    for (const body of [
      "null", "[]", "{}", '{"worker":{"presetId":"a","presetId":"b"}}',
      { companion: { presetId, ...basePreset } }, { worker: { presetId, secretName: "OPENAI_API_KEY" } },
      { worker: { presetId, channelDataScope: "" } }, { worker: { presetId, allowCrossProviderRestricted: "true" } },
      { worker: { presetId: "" } }, { utility: { presetId: "abc\n" } }, { worker: { ...basePreset, apiKey } },
      { slotReasoning: { companion: { apiKey } } }, { slotReasoning: { bogus: {} } }, { slotScopes: { bogus: "full_trust" } },
      { slotScopes: { worker: null } }, { proactiveOutreachEnabled: apiKey }, { apiKey },
    ]) {
      const res = await request("PUT", "models", body);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(apiKey);
    }
    for (const method of ["GET", "DELETE", "PATCH", "PUT"]) {
      const body = ["PATCH", "PUT"].includes(method) ? { ...basePreset, apiKey } : undefined;
      expect((await request(method, "cloud-models/missing", body)).status).toBe(404);
    }
    for (const force of ["yes", "true&force=false"]) {
      expect((await request("DELETE", "cloud-models/" + presetId + "?force=" + force)).status).toBe(400);
    }
    expect((await request("POST", "cloud-models", { ...basePreset, apiKey })).status).toBe(409);
    expect(secretStore.get("OPENAI_API_KEY")).toBeNull();
    expect(fs.readFileSync(app.db.statePath, "utf8")).toBe(before);
  });

  test("failed cascade never calls the broker, failed persistence restores it, and backend errors never echo keys", async () => {
    const { app, request, secretStore } = fixture();
    const apiKey = 'sensitive"opaque\\key';
    const old = "original-credential";
    app.modelSettings.setSecret("OPENAI_API_KEY", old);
    app.db.setState("model_slots_v02", JSON.stringify({ companion: basePreset, slotScopes: { companion: "bad" } }));
    const store = spyOn(secretStore, "set");
    const edit = () => request("PATCH", "cloud-models/legacy-companion", { model: "o3", apiKey });
    expect((await edit()).status).toBe(400);
    expect(store).not.toHaveBeenCalled();
    expect(app.db.getState("cloud_model_presets_v1")).toBeNull();
    app.db.setState("model_slots_v02", JSON.stringify({ companion: basePreset }));
    app.modelSettings.reload();
    const original = fs.readFileSync(app.db.statePath, "utf8");
    const fail = spyOn(app.db, "setStateBatch").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect((await edit()).status).toBe(500);
    fail.mockRestore();
    expect(app.credBroker.getProviderApiKey("OPENAI_API_KEY")).toBe(old);
    expect(secretStore.get("OPENAI_API_KEY")).toBe(old);
    store.mockImplementationOnce(() => { throw new Error("stderr " + JSON.stringify(apiKey)); });
    const error = await edit();
    expect(error.status).toBe(500);
    expect(await error.text()).not.toContain("sensitive");
    expect(fs.readFileSync(app.db.statePath, "utf8")).toBe(original);
    expect(app.gateway.getSlotInfo("companion").model).toBe(basePreset.model);
    store.mockRestore();
    expect((await request("PATCH", "cloud-models/legacy-companion", { protocol: "anthropic" })).status).toBe(400);
    expect(fs.readFileSync(app.db.statePath, "utf8")).toBe(original);
  });

  test("inline credentials stay out of responses, settings, audit, runtime DB and traces including WAL", async () => {
    const { app, request, secretStore } = fixture();
    const apiKey = "nonstandard-credential-493052";
    const created = await request("POST", "cloud-models", { ...basePreset, apiKey });
    expect(created.status).toBe(201);
    expect(await created.text()).not.toContain(apiKey);
    const presetId = app.modelSettings.listCloudModels()[0]!.presetId;
    const assigned = await request("PUT", "models", { companion: { presetId } });
    expect(assigned.status).toBe(200);
    expect(await assigned.text()).not.toContain(apiKey);
    for (const route of ["models", "cloud-models", "cloud-models/" + presetId]) {
      expect(await (await request("GET", route)).text()).not.toContain(apiKey);
    }
    expect(secretStore.get("OPENAI_API_KEY")).toBe(apiKey);
    app.traceStore.flush();
    for (const file of [app.db.statePath, app.db.auditPath, app.db.dbPath, app.traceStore.dbPath,
      app.db.dbPath + "-wal", app.traceStore.dbPath + "-wal"]) {
      if (fs.existsSync(file)) expect(fs.readFileSync(file).includes(apiKey)).toBe(false);
    }
  });

  test("discovery binds saved credentials to origins, excludes unbound drafts and rejects upstream key echoes", async () => {
    const auth: Array<string | null> = [];
    const apiKey = "unusual-inline-canary";
    const { app, request } = fixture((async (_input, init) => {
      const header = new Headers(init?.headers).get("authorization");
      auth.push(header);
      return Response.json({ data: [{ id: header === "Bearer " + apiKey ? apiKey : "gpt-5" }] });
    }) as typeof fetch);
    const baseUrl = "https://relay.example/v1";
    const secretName = "OPENAI_API_KEY";
    app.modelSettings.setSecret(secretName, "saved-openai-key");
    app.modelSettings.setSecret("CUSTOM_RELAY_API_KEY", "saved-relay-key");
    const { preset } = app.modelSettings.saveCloudModel({ ...basePreset, baseUrl, secretName });
    const discover = (data: unknown) => request("POST", "models/discover", data);
    for (const input of [
      { baseUrl, secretName }, { baseUrl }, { protocol: "anthropic", secretName }, { vendor: "gemini", secretName },
      { baseUrl, apiKey: "a\nb" }, { baseUrl, extra: true },
    ]) expect((await discover(input)).status).toBe(400);
    expect(auth).toHaveLength(0);
    app.modelSettings.updateSettings({ worker: { presetId: preset.presetId } });
    expect((await discover({ baseUrl, secretName })).status).toBe(200);
    expect(auth).toEqual(["Bearer saved-openai-key"]);
    expect((await discover({ baseUrl: "https://relay.example:8443", secretName })).status).toBe(400);
    expect((await discover({ baseUrl, secretName: "CUSTOM_RELAY_API_KEY" })).status).toBe(400);
    app.modelSettings.deleteCloudModel(preset.presetId, true);
    expect((await discover({ baseUrl, secretName })).status).toBe(400);
    expect(auth).toHaveLength(1);
    const echo = await discover({ baseUrl, apiKey });
    expect(echo.status).toBe(502);
    expect(await echo.text()).not.toContain(apiKey);
    expect(app.credBroker.getProviderApiKey(secretName)).toBe("saved-openai-key");
  });
});

const relay = {
  name: "Relay A", vendor: "custom_relay", protocol: "chat_completions",
  baseUrl: "https://a.example/v1", apiKey: "opaque-secret-alpha-29348",
} as const;

describe("Cloud model batch creation", () => {
  const route = "cloud-models/batch";

  test("publishes custom-provider models once and skips existing and normalized in-batch duplicates", async () => {
    const { app, request } = fixture();
    const { provider: { providerId, secretName } } = app.modelSettings.saveCloudProvider(relay);
    app.modelSettings.saveCloudModel({ providerId, model: "existing" });
    const write = spyOn(app.db, "setStateBatch");
    const audit = spyOn(app.db, "appendAuditEvent");
    const res = await request("POST", route, { providerId, models: [
      { model: " existing ", label: "Ignored" },
      { model: " alpha ", label: " First ", reasoningSupportedEfforts: ["high", "low", "high"] },
      { model: "alpha", label: "Ignored", reasoningSupportedEfforts: ["low", "high"] },
      { model: "alpha", label: " ", reasoningSupportedEfforts: null },
      { model: "beta" },
    ] });
    expect(res.status).toBe(201);
    const raw = await res.text();
    expect(raw).not.toContain(relay.apiKey);
    const { created, skipped, settings } = JSON.parse(raw) as {
      created: CloudModelPresetView[]; skipped: string[];
      settings: { cloudModels: CloudModelPresetView[]; cloudProviders: CloudProviderView[] };
    };
    expect(skipped).toEqual(["existing", "alpha"]);
    expect(created.map(p => [p.model, p.label])).toEqual([["alpha", "First"], ["alpha", "alpha"], ["beta", "beta"]]);
    expect(created[0]).toMatchObject({
      providerId, secretName, secretPresent: true, assignedSlots: [], baseUrl: relay.baseUrl,
      protocol: relay.protocol, vendor: relay.vendor, reasoningSupportedEfforts: ["low", "high"],
      reasoningCapability: { source: "custom", supported: ["low", "high"] },
    });
    expect(new Set(created.map(p => p.presetId)).size).toBe(3);
    expect(settings.cloudModels.slice(1)).toEqual(created);
    expect(settings.cloudProviders.find(p => p.providerId === providerId)?.modelCount).toBe(4);
    expect(settings.cloudModels).toEqual(JSON.parse(JSON.stringify(app.modelSettings.listCloudModels())));
    expect(write).toHaveBeenCalledTimes(1);
    expect(Object.keys(write.mock.calls[0]![0])).toEqual(["cloud_model_presets_v1"]);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0]![0]).toMatchObject({
      eventType: "settings.cloud_models_batch_saved", payload: { providerId, createdCount: 3, skippedCount: 2 },
    });
  });

  test("all duplicates leave both SQLite databases, state and audit untouched even before migration", async () => {
    const { app, request } = fixture();
    const providerId = "openai";
    app.db.setState("model_slots_v02", JSON.stringify({ worker: { ...basePreset, vendor: "openai" } }));
    const snapshot = () => {
      app.traceStore.flush();
      return [
        app.db.raw.query("SELECT total_changes() AS n").get(),
        app.traceStore.getReadableDb()!.query("SELECT total_changes() AS n").get(),
        fs.statSync(app.db.statePath).ino, fs.readFileSync(app.db.statePath, "utf8"),
        app.db.listAuditEvents(),
      ];
    };
    const write = spyOn(app.db, "setStateBatch");
    const models = Array.from({ length: 100 }, () => ({ model: " gpt-5 " }));
    const before = snapshot();
    const res = await request("POST", route, { providerId, models });
    expect(res.status).toBe(200);
    expect(res.headers.has("X-Trace-Id")).toBe(false);
    expect(await res.json()).toEqual({
      created: [], skipped: Array(100).fill("gpt-5"), settings: JSON.parse(JSON.stringify(app.modelSettings.getSettings())),
    });
    expect(snapshot()).toEqual(before);
    expect(write).not.toHaveBeenCalled();
    expect(app.db.getState("cloud_providers_v1")).toBeNull();
    const body = { providerId, models: [{ model: "fresh" }] };
    expect((await request("POST", route, body)).status).toBe(201);
    expect(write).toHaveBeenCalledTimes(1);
    expect(Object.keys(write.mock.calls[0]![0]).sort()).toEqual(["cloud_model_presets_v1", "cloud_providers_v1"]);
    expect(app.modelSettings.listCloudModels().map(p => p.model)).toEqual(["gpt-5", "fresh"]);
    const migrated = snapshot();
    expect((await request("POST", route, body)).status).toBe(200);
    expect(snapshot()).toEqual(migrated);
    expect(write).toHaveBeenCalledTimes(1);
  });

  test("rejects invalid batches and credential leaks even in skipped items without partial publication", async () => {
    const { app, request, secretStore } = fixture();
    const providerId = crypto.randomUUID();
    const secretName = ("PROVIDER_" + providerId.replaceAll("-", "") + "_API_KEY") as ProviderSecretName;
    const { apiKey, ...config } = relay;
    secretStore.set(secretName, apiKey);
    app.db.setState("cloud_providers_v1", JSON.stringify([{ ...config, providerId, secretName }]));
    const write = spyOn(app.db, "setStateBatch");
    const audit = spyOn(app.db, "appendAuditEvent");
    const first = { model: "valid" };
    const before = fs.readFileSync(app.db.statePath, "utf8");
    for (const item of [
      { ...first, label: apiKey }, { model: apiKey }, { model: "sk-proj-credential123456789" },
      null, [], 1, {}, { model: 7 }, { model: " " }, { model: "m\n" }, { model: "m".repeat(121) },
      { ...first, label: null }, { ...first, label: "x".repeat(81) }, { ...first, reasoningSupportedEfforts: "low" },
      { ...first, reasoningSupportedEfforts: ["low", "bad"] },
      ...["apiKey", "secretName", "baseUrl", "protocol", "vendor", "providerId"].map(key => ({ ...first, [key]: "override" })),
    ]) {
      const res = await request("POST", route, { providerId, models: [first, item] });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(apiKey);
    }
    for (const models of [null, {}, [], Array(101).fill(first)]) {
      const res = await request("POST", route, { providerId, models });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Provide between 1 and 100 models." });
    }
    for (const body of [
      { providerId: "bad/id", models: [first] }, { models: [first] }, { providerId, models: [first], apiKey },
      '{"providerId":"openai","models":[{"model":"a","\\u006dodel":"b"}]}',
      '{"providerId":"openai","models":[],"models":[{"model":"b"}]}',
    ]) expect((await request("POST", route, body)).status).toBe(400);
    expect((await request("POST", route, { providerId: "missing", models: [first] })).status).toBe(404);
    expect(write).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(fs.readFileSync(app.db.statePath, "utf8")).toBe(before);
    expect(app.modelSettings.listCloudModels()).toEqual([]);
  });

  test("disk failure leaves no models, provider snapshot or success audit", async () => {
    const { app, request } = fixture();
    spyOn(app.db, "setStateBatch").mockImplementationOnce(() => { throw new Error("disk full"); });
    const audit = spyOn(app.db, "appendAuditEvent");
    const res = await request("POST", route, { providerId: "openai", models: [{ model: "one" }, { model: "two" }] });
    expect(res.status).toBe(500);
    expect(app.db.getState("cloud_model_presets_v1")).toBeNull();
    expect(app.db.getState("cloud_providers_v1")).toBeNull();
    expect(audit).not.toHaveBeenCalled();
  });

  test("keeps batch as a valid preset ID for non-POST methods", async () => {
    const { app, request } = fixture();
    app.db.setState("cloud_model_presets_v1", JSON.stringify([
      { ...basePreset, presetId: "batch", label: "Original", secretName: "OPENAI_API_KEY" },
    ]));
    expect((await request("GET", route)).status).toBe(200);
    expect((await request("PUT", route, { ...basePreset, label: "Updated" })).status).toBe(200);
    expect((await request("PATCH", route, { label: "Edited" })).status).toBe(200);
    expect((await request("DELETE", route)).status).toBe(200);
    expect((await request("GET", route)).status).toBe(404);
  });
});

describe("Cloud providers and linked models", () => {
  test("isolates independent accounts, even for identical models, across the REST and secret APIs", async () => {
    const { app, request, secretStore } = fixture();
    const providers: CloudProviderView[] = [];
    const keys = [relay.apiKey, "opaque-secret-bravo-79281", "opaque-secret-local-46289"];
    const endpoints = [relay.baseUrl, "https://b.example/v1", "http://127.0.0.1:8181/v1"];
    for (const [i, baseUrl] of endpoints.entries()) {
      const res = await request("POST", "cloud-providers", { ...relay, name: "Relay " + i, apiKey: keys[i], baseUrl: baseUrl + "/" });
      expect(res.status).toBe(201);
      const body = await res.text();
      for (const key of keys) expect(body).not.toContain(key);
      const provider: CloudProviderView = JSON.parse(body).provider;
      providers.push(provider);
      expect(provider).toMatchObject({
        baseUrl, secretName: "PROVIDER_" + provider.providerId.replaceAll("-", "") + "_API_KEY",
        secretSource: "local_file", secretPresent: true, modelCount: 0,
      });
      expect(provider.secretName).toMatch(CUSTOM_PROVIDER_SECRET_RE);
      expect(secretStore.get(provider.secretName)).toBe(keys[i]!);
      const model = await request("POST", "cloud-models", { providerId: provider.providerId, model: "same-id", label: "Linked" });
      expect(model.status).toBe(201);
      expect((await model.json() as { preset: CloudModelPresetView }).preset).toMatchObject({
        providerId: provider.providerId, model: "same-id", baseUrl, label: "Linked", vendor: relay.vendor,
        protocol: relay.protocol, secretName: provider.secretName, secretPresent: true,
      });
    }
    expect(new Set(providers.map(p => p.secretName)).size).toBe(3);
    expect(app.modelSettings.listCloudProviders().map(p => p.modelCount)).toEqual([0, 0, 0, 1, 1, 1]);
    const first = providers[0]!;
    const changed = "different-opaque-secret-1234";
    expect((await request("POST", "secrets", { key: first.secretName, value: changed })).status).toBe(200);
    expect(app.credBroker.getProviderApiKey(first.secretName)).toBe(changed);
    expect((await request("DELETE", "secrets/" + first.secretName)).status).toBe(200);
    expect(secretStore.get(first.secretName)).toBeNull();
    for (const i of [1, 2]) expect(app.credBroker.getProviderApiKey(providers[i]!.secretName)).toBe(keys[i]!);
    expect(secretStore.get("CUSTOM_RELAY_API_KEY")).toBeNull();
    app.traceStore.flush();
    for (const file of [app.db.statePath, app.db.auditPath, app.db.dbPath, app.traceStore.dbPath,
      app.db.dbPath + "-wal", app.traceStore.dbPath + "-wal"]) {
      if (fs.existsSync(file)) for (const key of [...keys, changed]) expect(fs.readFileSync(file).includes(key)).toBe(false);
    }
  });

  test("enforces strict credential, public-field, provider and linked-model boundaries before writing", async () => {
    const { app, request, secretStore } = fixture();
    for (const name of ["PROVIDER__API_KEY", "PROVIDER_a/b_API_KEY", "PROVIDER_abc_API_KEY\n", 'PROVIDER_"_API_KEY',
      "PROVIDER_" + "a".repeat(65) + "_API_KEY", "BARK_DEVICE_KEY", "__proto__", null, 2]) {
      expect(isProviderSecretName(name)).toBe(false);
      expect(isManagedSecretName(name)).toBe(name === "BARK_DEVICE_KEY");
      expect(() => app.credBroker.getProviderApiKey(name as ProviderSecretName)).toThrow();
      expect((await request("POST", "secrets", { key: name, value: "test" })).status).toBe(400);
    }
    expect(isProviderSecretName("PROVIDER_" + "a".repeat(64) + "_API_KEY")).toBe(true);
    const { provider: { providerId, secretName } } = app.modelSettings.saveCloudProvider(relay);
    const before = fs.readFileSync(app.db.statePath, "utf8");
    for (const body of [
      "null", "[]", '{"name":"a","\\u006eame":"b","protocol":"anthropic"}', {}, { ...relay, name: " " },
      { ...relay, builtIn: true }, { ...relay, secretName }, { ...relay, providerId }, { ...relay, name: "a".repeat(81) },
      { ...relay, name: "line\nbreak" }, { ...relay, protocol: "mock" }, { ...relay, vendor: "invalid" },
      { ...relay, clearApiKey: true }, { ...relay, clearApiKey: 1 }, { ...relay, apiKey: "a\nb" },
      { ...relay, name: relay.apiKey }, { ...relay, name: "sk-proj-credential123456789" },
      { ...relay, baseUrl: null }, { ...relay, baseUrl: "http://remote.example" },
      { ...relay, baseUrl: relay.baseUrl + "/" + relay.apiKey }, { ...relay, baseUrl: relay.baseUrl + "?token=x" },
      { ...relay, baseUrl: "https://u:p@a.example" }, { ...relay, baseUrl: "https://169.254.169.254" },
    ]) {
      const res = await request("POST", "cloud-providers", body);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(relay.apiKey);
    }
    for (const conflict of [{ baseUrl: "https://b.example" }, { apiKey: relay.apiKey }, { secretName }, { protocol: "anthropic" }, { vendor: null }]) {
      expect((await request("POST", "cloud-models", { providerId, model: "m", ...conflict })).status).toBe(400);
    }
    const cross = { ...basePreset, secretName, baseUrl: "https://b.example" };
    expect((await request("POST", "cloud-models", cross)).status).toBe(400);
    expect((await request("PUT", "models", { worker: cross })).status).toBe(400);
    expect((await request("PATCH", "cloud-providers/" + providerId, { name: relay.apiKey })).status).toBe(400);
    expect((await request("POST", "cloud-models", { providerId: "unknown", model: "m" })).status).toBe(404);
    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      expect((await request(method, "cloud-providers/unknown", ["PATCH", "PUT"].includes(method) ? relay : undefined)).status).toBe(404);
    }
    expect((await request("DELETE", "cloud-providers/" + providerId + "?force=true&force=false")).status).toBe(400);
    expect(secretStore.get(secretName)).toBe(relay.apiKey);
    expect(fs.readFileSync(app.db.statePath, "utf8")).toBe(before);
  });

  test("edits cascade to every linked preset, live gateway, side chat and restored slots in one publication", async () => {
    const { app, request, secretStore } = fixture();
    const { provider } = app.modelSettings.saveCloudProvider(relay);
    const { providerId, secretName } = provider;
    const slots = ["companion", "worker", "utility"] as const;
    const bindings = slots.map(slot => {
      const { preset } = app.modelSettings.saveCloudModel({ providerId, model: slot, reasoningSupportedEfforts: ["off", "high"] });
      return [slot, { presetId: preset.presetId, channelDataScope: "full_trust", reasoningEffort: "max" }];
    });
    app.modelSettings.updateSettings(Object.fromEntries(bindings));
    app.modelSettings.saveCloudModel({ providerId, model: "unbound" });
    const batch = spyOn(app.db, "setStates");
    const next = { baseUrl: "https://new.example", protocol: "anthropic", vendor: null, apiKey: "rotated-secret-38495" };
    const res = await request("PUT", "cloud-providers/" + providerId, next);
    expect(res.status).toBe(200);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(Object.keys(batch.mock.calls[0]![0]).sort()).toEqual(["cloud_model_presets_v1", "cloud_providers_v1", "model_slots_v02"]);
    batch.mockRestore();
    expect(secretStore.get(secretName)).toBe(next.apiKey);
    expect(app.modelSettings.listCloudProviders().at(-1)).toMatchObject({ providerId, modelCount: 4, secretName });
    for (const model of app.modelSettings.listCloudModels()) {
      expect(model).toMatchObject({ protocol: next.protocol, baseUrl: next.baseUrl, secretName, providerId });
      expect(model.vendor).toBeUndefined();
    }
    for (const reload of [false, true]) {
      if (reload) app.modelSettings.reload();
      for (const slot of slots) {
        expect(app.gateway.getSlotInfo(slot)).toMatchObject({ name: "anthropic", model: slot, reasoningEffort: "high" });
        expect(LiveSlotDescriptorRegistry.snapshot(app.gateway, "session", slot)).toMatchObject({
          protocol: "anthropic", model: slot, normalizedBaseUrl: next.baseUrl,
        });
      }
    }
    const del = spyOn(secretStore, "delete");
    expect((await request("PATCH", "cloud-providers/" + providerId, { clearApiKey: true })).status).toBe(409);
    expect((await request("DELETE", "secrets/" + secretName)).status).toBe(409);
    expect((await request("DELETE", "cloud-providers/" + providerId + "?force=true")).status).toBe(409);
    expect(del).not.toHaveBeenCalled();
    del.mockRestore();
    expect(secretStore.get(secretName)).toBe(next.apiKey);
  });

  test("rolls back failed key creation, rotation, clearing and forced deletion without live changes", async () => {
    const { app, request, secretStore } = fixture();
    const diskFailure = () => spyOn(app.db, "setStates").mockImplementationOnce(() => { throw new Error("disk full"); });
    const set = spyOn(secretStore, "set");
    let fail = diskFailure();
    expect((await request("POST", "cloud-providers", relay)).status).toBe(500);
    fail.mockRestore();
    expect(secretStore.get(set.mock.calls[0]![0])).toBeNull();
    set.mockRestore();
    const { provider: { providerId, secretName } } = app.modelSettings.saveCloudProvider(relay);
    const route = "cloud-providers/" + providerId;
    const { preset } = app.modelSettings.saveCloudModel({ providerId, model: "a" });
    fail = diskFailure();
    expect((await request("PATCH", route, { clearApiKey: true })).status).toBe(500);
    fail.mockRestore();
    expect(secretStore.get(secretName)).toBe(relay.apiKey);
    app.modelSettings.updateSettings({ worker: { presetId: preset.presetId } });
    const before = fs.readFileSync(app.db.statePath, "utf8");
    const installs = spyOn(app.gateway, "setSlotConfig");
    for (const method of ["PATCH", "DELETE"]) {
      fail = diskFailure();
      const res = method === "PATCH" ? await request(method, route, { apiKey: "new-opaque-secret", baseUrl: "https://new.example" })
        : await request(method, route + "?force=true");
      fail.mockRestore();
      expect(res.status).toBe(500);
      expect(app.credBroker.getProviderApiKey(secretName)).toBe(relay.apiKey);
      expect(secretStore.get(secretName)).toBe(relay.apiKey);
      expect(fs.readFileSync(app.db.statePath, "utf8")).toBe(before);
      expect(installs).not.toHaveBeenCalled();
    }
    installs.mockRestore();
    app.modelSettings.updateSettings({ worker: null });
    expect((await request("PATCH", route, { clearApiKey: true })).status).toBe(200);
    expect(secretStore.get(secretName)).toBeNull();
    expect(app.modelSettings.listCloudModels()[0]?.secretPresent).toBe(false);
  });

  test("protects official providers, requires force for children, unbinds both secondary slots and cleans only the dedicated key", async () => {
    const { app, request, secretStore } = fixture();
    for (const id of ["openai", "anthropic", "gemini"]) {
      expect((await request("DELETE", "cloud-providers/" + id + "?force=true")).status).toBe(409);
    }
    const { provider: { providerId, secretName } } = app.modelSettings.saveCloudProvider(relay);
    const other = app.modelSettings.saveCloudProvider({ ...relay, apiKey: "other-secret-49302" }).provider;
    const route = "cloud-providers/" + providerId;
    const worker = app.modelSettings.saveCloudModel({ providerId, model: "w" }).preset;
    expect((await request("DELETE", route)).status).toBe(409);
    const utility = app.modelSettings.saveCloudModel({ providerId, model: "u" }).preset;
    app.modelSettings.updateSettings({ worker: { presetId: worker.presetId }, utility: { presetId: utility.presetId } });
    expect((await request("DELETE", route + "?force=true")).status).toBe(200);
    expect((await request("GET", route)).status).toBe(404);
    expect(app.modelSettings.listCloudModels()).toHaveLength(0);
    for (const slot of ["worker", "utility"] as const) {
      expect(app.gateway.getSlotInfo(slot).inherited).toBe(true);
      expect(JSON.parse(app.db.getState("model_slots_v02")!)[slot]).toBeNull();
      expect(() => LiveSlotDescriptorRegistry.snapshot(app.gateway, "session", slot)).toThrow();
    }
    expect(secretStore.get(secretName)).toBeNull();
    expect(secretStore.get(other.secretName)).toBe("other-secret-49302");
    expect((await request("DELETE", "cloud-providers/" + other.providerId)).status).toBe(200);
    expect(secretStore.get(other.secretName)).toBeNull();
  });

  test("discovery authenticates only against the selected saved origin and allows transient form edits", async () => {
    const calls: [string, string | null][] = [];
    const { app, request } = fixture((async (url, init) => {
      calls.push([String(url), new Headers(init?.headers).get("authorization")]);
      return Response.json({ data: [{ id: "discovered" }] });
    }) as typeof fetch);
    const a = app.modelSettings.saveCloudProvider(relay).provider;
    const b = app.modelSettings.saveCloudProvider({ ...relay, baseUrl: "https://b.example", apiKey: "opaque-secret-b" }).provider;
    const c = app.modelSettings.saveCloudProvider({ name: "DeepSeek", protocol: "chat_completions", vendor: "deepseek", apiKey: "deep-key" }).provider;
    const discover = (body: unknown) => request("POST", "models/discover", body);
    expect((await discover({ providerId: "missing" })).status).toBe(404);
    for (const body of [
      { providerId: a.providerId, baseUrl: b.baseUrl }, { providerId: b.providerId, secretName: a.secretName },
      { providerId: a.providerId, baseUrl: "https://a.example:8443" }, { secretName: b.secretName, baseUrl: a.baseUrl },
      { providerId: c.providerId, vendor: "gemini" }, { secretName: a.secretName, vendor: "openai" },
    ]) expect((await discover(body)).status).toBe(400);
    expect(calls).toHaveLength(0);
    for (const p of [a, b, c]) expect((await discover({ providerId: p.providerId })).status).toBe(200);
    expect((await discover({ providerId: a.providerId, baseUrl: b.baseUrl, apiKey: "transient-key" })).status).toBe(200);
    expect(calls).toEqual([
      ["https://a.example/v1/models", "Bearer " + relay.apiKey], ["https://b.example/models", "Bearer opaque-secret-b"],
      ["https://api.deepseek.com/models", "Bearer deep-key"], ["https://b.example/models", "Bearer transient-key"],
    ]);
    expect(app.credBroker.getProviderApiKey(a.secretName)).toBe(relay.apiKey);
  });

  test("legacy projection is stable and zero-write, including slow reads, detail and error paths", async () => {
    const { app, request, secretStore } = fixture();
    app.modelSettings.setSecret("CUSTOM_RELAY_API_KEY", "shared-relay-credential");
    const legacy = { protocol: relay.protocol, vendor: relay.vendor, secretName: "CUSTOM_RELAY_API_KEY", baseUrl: relay.baseUrl };
    app.db.setState("model_slots_v02", JSON.stringify({
      companion: { ...legacy, model: "one" }, worker: { ...legacy, model: "two" },
      utility: { ...legacy, model: "three", baseUrl: "https://b.example" },
    }));
    app.modelSettings.reload();
    app.traceStore.flush();
    const snapshot = () => [
      app.db.raw.query("SELECT total_changes() AS n").get(), app.traceStore.getReadableDb()!.query("SELECT total_changes() AS n").get(),
      ...[app.db.statePath, app.db.dbPath + "-wal", app.traceStore.dbPath + "-wal"].map(file =>
        fs.existsSync(file) ? [fs.statSync(file).mtimeMs, Bun.hash(fs.readFileSync(file))] : null),
    ];
    const before = snapshot();
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now += 600);
    try {
      for (const route of ["models", "cloud-models", "cloud-models/legacy-worker", "cloud-providers", "cloud-providers/legacy-custom",
        "cloud-providers/unknown", "cloud-models/unknown"]) {
        const res = await request("GET", route);
        expect(res.status).toBe(route.endsWith("unknown") ? 404 : 200);
        expect(res.headers.has("X-Trace-Id")).toBe(false);
      }
    } finally { clock.mockRestore(); }
    app.traceStore.flush();
    expect(snapshot()).toEqual(before);
    expect(app.db.getState("cloud_providers_v1")).toBeNull();
    expect(app.db.getState("cloud_model_presets_v1")).toBeNull();
    const settings = app.modelSettings.getSettings();
    expect(settings.cloudProviders.map(p => p.providerId)).toEqual(["openai", "anthropic", "gemini", "legacy-custom", "legacy-custom-2"]);
    expect(settings.cloudModels.map(m => m.providerId)).toEqual(["legacy-custom", "legacy-custom", "legacy-custom-2"]);
    expect((await request("DELETE", "cloud-providers/legacy-custom-2?force=true")).status).toBe(200);
    expect(secretStore.get("CUSTOM_RELAY_API_KEY")).toBe("shared-relay-credential");
    expect(app.modelSettings.listCloudProviders().at(-1)).toMatchObject({ providerId: "legacy-custom", modelCount: 2 });
  });
});

describe("Official cloud providers and startup connections", () => {
  test("protects the startup companion before assignment and keeps official account identities fixed", async () => {
    const dataDir = makeTempDir("pa-cloud-startup-");
    const secretStore = new LocalFileSecretStore(dataDir);
    secretStore.set("OPENAI_API_KEY", "startup-credential-123");
    const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--provider", "openai"], {}), {
      secretStore, env: {}, disableHttpServer: true, disableBackgroundTimers: true,
    });
    runningApps.push(app);
    const settings = app.modelSettings;
    expect(app.gateway.getSlotInfo("companion").name).toBe("openai");
    expect(() => settings.saveCloudProvider({ clearApiKey: true }, "openai")).toThrow();
    expect(secretStore.get("OPENAI_API_KEY")).toBe("startup-credential-123");
    const installs = spyOn(app.gateway, "setSlotConfig");
    const result = settings.saveCloudProvider({ apiKey: "new-startup-credential-456" }, "openai");
    expect(installs.mock.calls.map(([slot]) => slot)).toEqual(["companion"]);
    installs.mockRestore();
    expect(result.provider).toMatchObject({ name: "OpenAI", builtIn: true, secretName: "OPENAI_API_KEY" });
    expect(secretStore.get("OPENAI_API_KEY")).toBe("new-startup-credential-456");
    const { preset } = settings.saveCloudModel({ providerId: "openai", model: "gpt-5" });
    settings.updateSettings({ companion: { presetId: preset.presetId } });
    const edit = settings.saveCloudProvider({ protocol: "chat_completions", baseUrl: "https://proxy.example/v1" }, "openai");
    expect(edit.settings.slots.companion).toMatchObject({ protocol: "chat_completions", baseUrl: "https://proxy.example/v1" });
    expect(settings.listCloudProviders()[0]).toMatchObject({ builtIn: true, secretName: "OPENAI_API_KEY", modelCount: 1 });
  });

  test("migrates old preset libraries alongside unrepresented slots without reusing a non-official origin", async () => {
    const { app, request } = fixture();
    app.modelSettings.setSecret("OPENAI_API_KEY", "saved-official-credential");
    app.db.setState("cloud_model_presets_v1", JSON.stringify([
      { ...basePreset, presetId: "legacy-draft", label: "Proxy", secretName: "OPENAI_API_KEY", baseUrl: relay.baseUrl },
    ]));
    app.db.setState("model_slots_v02", JSON.stringify({ companion: basePreset }));
    const settings = app.modelSettings.getSettings();
    expect(settings.cloudModels.map(model => model.providerId)).toEqual(["legacy-custom", "openai"]);
    expect(settings.cloudProviders[0]?.baseUrl).toBeUndefined();
    expect(app.db.getState("cloud_providers_v1")).toBeNull();
    expect((await request("POST", "models/discover", { secretName: "OPENAI_API_KEY", baseUrl: relay.baseUrl })).status).toBe(400);
    app.modelSettings.saveCloudProvider({ name: "Official" }, "openai");
    expect(app.modelSettings.listCloudModels().map(model => model.providerId)).toEqual(["legacy-custom", "openai"]);
  });
});

test("custom inference sends only the assigned credential and forbids automatic redirects after rotation", async () => {
  const calls: Array<[string, string | null, string | null, RequestRedirect | undefined]> = [];
  const { app } = fixture((async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push([String(url), headers.get("authorization"), headers.get("x-api-key"), init?.redirect]);
    return new Response("test request stopped", { status: 403 });
  }) as typeof fetch);
  const a = app.modelSettings.saveCloudProvider(relay).provider;
  const b = app.modelSettings.saveCloudProvider({
    ...relay, baseUrl: "https://b.example", protocol: "anthropic", apiKey: "independent-secret-123",
  }).provider;
  const first = app.modelSettings.saveCloudModel({ providerId: a.providerId, model: "one" }).preset;
  const second = app.modelSettings.saveCloudModel({ providerId: b.providerId, model: "two" }).preset;
  app.modelSettings.updateSettings({ companion: { presetId: first.presetId }, worker: { presetId: second.presetId } });
  const infer = async (slot: "companion" | "worker") => {
    const provider = app.modelSettings.createTransientProvider(slot)!;
    const stream = provider.stream({ instructions: "", messages: [{ role: "user", content: "hello" }], maxOutputTokens: 8 });
    await expect(stream.next()).rejects.toThrow();
  };
  await infer("companion");
  await infer("worker");
  app.modelSettings.saveCloudProvider({ apiKey: "rotated-secret-123" }, a.providerId);
  await infer("companion");
  expect(calls).toEqual([
    [relay.baseUrl + "/chat/completions", "Bearer " + relay.apiKey, null, "error"],
    ["https://b.example/v1/messages", null, "independent-secret-123", "error"],
    [relay.baseUrl + "/chat/completions", "Bearer rotated-secret-123", null, "error"],
  ]);
});

test("review hardening: malformed percent labels, encoded secret bypasses, cold-broker custom keys, and locked store redaction", async () => {
  const dataDir = makeTempDir("pa-cloud-review-");
  const secretStore = new LocalFileSecretStore(dataDir);
  const app1 = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--provider", "mock"], {}), {
    secretStore, env: {}, disableHttpServer: true, disableBackgroundTimers: true,
  });
  runningApps.push(app1);

  const customKey = "custom-cold-secret-998877";
  const prov = app1.modelSettings.saveCloudProvider({
    name: "Relay 50%FF Edition",
    protocol: "chat_completions",
    vendor: "custom_relay",
    baseUrl: "https://relay-review.example/v1",
    apiKey: customKey,
  }).provider;
  expect(prov.name).toBe("Relay 50%FF Edition");

  // Reopen with a brand-new cold broker (storeCache empty) to verify custom provider keys are still checked on public fields.
  app1.shutdown();
  const app2 = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--provider", "mock"], {}), {
    secretStore: new LocalFileSecretStore(dataDir), env: {}, disableHttpServer: true, disableBackgroundTimers: true,
  });
  runningApps.push(app2);

  expect(() => app2.modelSettings.saveCloudModel({ providerId: prov.providerId, model: "m1", label: `leak ${customKey}` })).toThrow("Credential in public fields.");
  // Malformed `%FF` suffix must NOT bypass percent-encoded secret scanning.
  const encodedBypass = `%63%75%73%74%6f%6d%2d%63%6f%6c%64%2d%73%65%63%72%65%74%2d%39%39%38%38%37%37%FF`;
  expect(() => app2.modelSettings.saveCloudModel({ providerId: prov.providerId, model: "m2", label: encodedBypass })).toThrow("Credential in public fields.");
  // Benign malformed percent text in label succeeds cleanly without URIError.
  const okPreset = app2.modelSettings.saveCloudModel({ providerId: prov.providerId, model: "m3", label: "Model %FF 100%AA" }).preset;
  expect(okPreset.label).toBe("Model %FF 100%AA");

  // Redaction stays fail-open when the underlying secret store throws (e.g. locked macOS Keychain).
  const lockedStore = {
    kind: "keychain" as const,
    get() { throw new Error("Failed to read macOS Keychain credential."); },
    set() {},
    delete() {},
  };
  const broker = new CredentialBroker({ OPENAI_API_KEY: "env-fallback-key-123" }, { store: lockedStore });
  expect(broker.getSecretsForRedaction()).toEqual(["env-fallback-key-123"]);
});
