import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SideChatStatePreconditionError } from "../src/agent/execution/side_chat_state_store.ts";
import { PersonaMemoryPreconditionError } from "../src/agent/execution/persona_memory_store.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import { PairingError } from "../src/agent/server/mobile_pairing.ts";
import { createRouter, defineRoute } from "../src/agent/server/http/router.ts";
import { pairingRoutes } from "../src/agent/server/routes/pairing.ts";
import { apiTables, handleApiRequest, handleMuseRoutes, type ApiRouterDeps } from "../src/agent/server/routes.ts";

const capabilities = { "X-Alcor-Capabilities": "side_chat_v2,persona_memory" };
const localSession = {
  id: "local", channel: "web_sidechat", lockedProvider: "local_preset",
  taskSpecJson: JSON.stringify({ sideChat: {
    version: 2, mode: "chat_only", privacyMode: "local_only", personaId: "alice",
    modelBinding: {
      kind: "local_preset", presetId: "p", label: "Local", model: "m", runtime: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1", resolvedHost: "127.0.0.1", port: 11434, contextWindowTokens: 2048,
    },
  } }),
};

function fixture(traceStore?: TraceStore) {
  const deps = {
    traceStore,
    db: { getSession: (id: string) => {
      if (id === "local") return localSession;
      if (id === "corrupt") return { ...localSession, taskSpecJson: "{" };
      return null;
    } },
    gateway: { getBudgetSummary: () => ({ remaining: 42 }) },
    mobilePairing: {
      createPairing: () => ({ created: true }),
      redeemPairing: () => { throw new PairingError(429, "rate_limited"); },
    },
    modelSettings: { getSettings: () => ({}), saveCloudModelsBatch: () => ({ created: [] }) },
    identity: { read: () => "current", listVersions: () => [] },
    sideChats: { personas: { get: () => ({}) }, listRecentPersonaIds: () => ["alice"] },
    sideChatState: {
      getViewForSession: () => ({ state: { versionToken: "v2" } }),
      clearStateForSession: (_: string, token: string) => {
        if (token === "stale") throw new SideChatStatePreconditionError("private details");
        throw new Error("private details");
      },
    },
    personaMemory: {
      getView: () => ({ versionToken: "v2" }),
      changeEntry: () => { throw new PersonaMemoryPreconditionError(); },
    },
  } as unknown as ApiRouterDeps;
  function request(resource: string, method = "GET", body?: string, headers?: HeadersInit) {
    const url = new URL(resource, "http://localhost");
    return handleApiRequest(new Request(url, { method, body, headers }), url, deps);
  }
  return { deps, request };
}

test("pairing caps declared and streamed bytes at 8192 and keeps private errors out of normal tracing", async () => {
  const { request } = fixture();
  const create = "/api/pairing/mobile/create";
  const accepted = await request(create, "POST", "{}".padEnd(8192));
  expect(accepted.status).toBe(200);
  expect(accepted.headers.get("Cache-Control")).toBe("no-store");
  for (const res of [
    await request(create, "POST", "{}", { "Content-Length": "8193" }),
    await request(create, "POST", "界".repeat(2731)),
  ]) {
    expect(res.status).toBe(413);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "Pairing request too large." });
  }
  const denied = await request("/api/pairing/mobile/redeem", "POST");
  expect(denied.status).toBe(429);
  expect(denied.headers.get("Cache-Control")).toBe("no-store");
  expect(await denied.json()).toEqual({ code: "rate_limited", error: "rate_limited" });
});

test("fast GET, private errors and deduplicated batches leave SQLite untouched, ordinary 404 writes a trace", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-trace-"));
  const store = new TraceStore({ dataDir, flushIntervalMs: 60_000 });
  try {
    const { request } = fixture(store);
    const changes = () => store.getReadableDb()!.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
    const before = changes();
    const budget = await request("/api/budget");
    expect(budget.status).toBe(200);
    expect(budget.headers.has("X-Trace-Id")).toBe(false);
    expect(budget.headers.has("X-Alcor-Trace-Id")).toBe(false);
    expect(changes()).toBe(before);
    expect((await request("/api/settings/cloud-models/batch", "POST", "{}")).status).toBe(200);
    expect((await request("/api/settings/models/unknown")).status).toBe(404);
    expect((await request("/api/side-chats", "PUT")).status).toBe(404);
    expect((await request("/api/side-chats/local")).status).toBe(426);
    for (const resource of ["/api/personas/alice/memory", "/api/side-chats/persona-recents", "/api/side-chats/missing/state"]) {
      const res = await request(resource);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.has("X-Trace-Id")).toBe(false);
    }
    expect(changes()).toBe(before);
    const missing = await request("/api/budget", "POST");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Unknown API route: POST /api/budget" });
    expect(missing.headers.get("X-Trace-Id")).toBeTruthy();
    expect(changes()).toBeGreaterThan(before);
  } finally {
    store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("bound session: 426 goes through finalization, corrupt or disabled mutations bypass it", async () => {
  const { request } = fixture();
  const res = await request("/api/side-chats/local/state");
  expect(res.status).toBe(426);
  expect(await res.json()).toEqual({ error: "Upgrade required." });
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Vary")).toBe("X-Alcor-Capabilities, X-Mori-Capabilities");
  const corrupt = await request("/api/side-chats/corrupt/state", "POST", "{}", capabilities);
  expect(corrupt.status).toBe(403);
  expect(await corrupt.json()).toEqual({ error: "Invalid side chat configuration." });
  expect(corrupt.headers.has("Cache-Control")).toBe(false);
  const disabled = await request("/api/sessions/local/context/compress", "POST", "{}", capabilities);
  expect(disabled.status).toBe(403);
  expect(await disabled.json()).toEqual({ error: "Operation disabled." });
  expect((await request("/api/sessions/%ZZ/messages")).status).toBe(400);
});

test("state If-Match and persona entry conflicts preserve 412, privacy and version headers", async () => {
  const { request } = fixture();
  const state = "/api/side-chats/local/state";
  const view = await request(state, "GET", undefined, capabilities);
  expect(view.headers.get("ETag")).toBe('"v2"');
  expect(view.headers.get("Cache-Control")).toBe("no-store");
  const headers = { ...capabilities, "If-Match": '"stale"' };
  const stale = await request(state, "DELETE", undefined, headers);
  expect(stale.status).toBe(412);
  expect(stale.headers.get("Cache-Control")).toBe("no-store");
  expect(await stale.json()).toEqual({ error: "State version changed." });
  const failed = await request(state, "DELETE", undefined, capabilities);
  expect(failed.status).toBe(500);
  expect(await failed.json()).toEqual({ error: "Side chat state request failed." });
  const memory = await request("/api/personas/alice/memory/entry?privacyMode=standard", "DELETE", undefined, headers);
  expect(memory.status).toBe(412);
  expect(memory.headers.get("Cache-Control")).toBe("no-store");
  expect(memory.headers.get("ETag")).toBe('"v2"');
  expect(await memory.json()).toMatchObject({ view: { versionToken: "v2" } });
  expect((await request(state, "PUT", "{}", capabilities)).status).toBe(405);
});

test("identity weak If-Match returns 409 and the current disk hash", async () => {
  const { request } = fixture();
  const read = await request("/api/identity/soul");
  const res = await request("/api/identity/soul", "PUT", "{}", { "If-Match": 'W/"stale"' });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    conflict: true, expectedHash: "stale", diskContent: "current", diskHash: read.headers.get("ETag")!.slice(1, -1),
  });
});

test("direct Muse callers get only Muse routes, without the outer error or trace policy", async () => {
  const { deps } = fixture();
  function muse(resource: string, init?: RequestInit) {
    const url = new URL(resource, "http://localhost");
    return handleMuseRoutes(new Request(url, init), url, deps);
  }
  expect(await muse("/api/budget")).toBeNull();
  expect(await muse("/api/side-chats/local/continue", { method: "POST" })).toBeNull();
  expect(await muse("/api/not-found")).toBeNull();
  expect(await (await muse("/api/settings/models"))!.json()).toEqual({ settings: {} });
  expect(await (await muse("/api/identity/soul"))!.json()).toMatchObject({ content: "current" });
  const recent = await muse("/api/side-chats/persona-recents?privacyMode=standard", { headers: capabilities });
  expect(await recent!.json()).toEqual({ personaIds: ["alice"] });
  await expect(muse("/api/settings/models", { method: "PUT", body: '{"a":1,"a":2}' })).rejects.toThrow("Duplicate JSON field.");
});

test("all domain tables register deterministically with static routes before dynamic IDs", () => {
  // Pairing has its own request type and lifecycle. Validate its patterns alongside ordinary routes.
  const tables = [pairingRoutes, ...apiTables].map(table =>
    table.map(({ method, pattern }) => ({ method, pattern, handle: () => null })));
  const { registrations } = createRouter(tables);
  expect(createRouter(tables).registrations).toEqual(registrations);
  expect(new Set(registrations).size).toBe(registrations.length);
  expect(registrations).toHaveLength(191);
  for (const [specific, generic] of [
    ["GET /api/evolution/proposals/:/diff", "GET /api/evolution/proposals/:"],
    ["GET /api/sessions/:/messages/search", "GET /api/sessions/:/messages/:"],
    ["POST /api/settings/cloud-models/batch", "* /api/settings/cloud-models/:"],
    ["POST /api/settings/local-models/discover", "* /api/settings/local-models/:"],
    ["GET /api/side-chats/persona-recents", "GET /api/side-chats/:"],
  ] as const) {
    expect(registrations.indexOf(specific)).toBeGreaterThanOrEqual(0);
    expect(registrations.indexOf(generic)).toBeGreaterThan(registrations.indexOf(specific));
  }
});

test("registration rejects cross-table duplicate shapes, hidden literals and optional/alternative collisions", () => {
  const route = defineRoute<{}>([]);
  const anyId = route("GET", "/api/items/:id", () => null);
  const alias = route("GET", "/api/items/:name", () => null);
  const search = route("GET", "/api/items/search", () => null);
  const optional = route("*", "/api/items/:id?", () => null);
  const alternatives = route("POST", "/api/items/:action(save|publish)", () => null);
  expect(() => createRouter([[anyId], [alias]])).toThrow("Duplicate route");
  expect(() => createRouter([[anyId], [search]])).toThrow("Shadowed route");
  expect(() => createRouter([[optional], [alternatives]])).toThrow("Shadowed route");
  expect(() => createRouter([[optional], [route("GET", "/api/items", () => null)]])).toThrow("Shadowed route");
  expect(() => createRouter([[alternatives], [route("POST", "/api/items/save", () => null)]])).toThrow("Duplicate route");
  expect(() => createRouter([[search], [anyId], [alternatives]])).not.toThrow();
});

test("dispatch exposes just the declared dependency slice and preserves raw path segments", async () => {
  const route = defineRoute<{ allowed: number }>(["allowed"]);
  const router = createRouter([[route("GET", "/api/items/:id", (_ctx, deps, params) => {
    return Response.json({ deps, id: params.id });
  })]]);
  const url = new URL("http://localhost/api/items/a%2Fb");
  const deps = { allowed: 1, private: 2 };
  const res = await router.dispatch({ req: new Request(url), url, method: "GET" }, deps);
  expect(await res!.json()).toEqual({ deps: { allowed: 1 }, id: "a%2Fb" });
});

test("apply_blocked keeps the D004 retry path and does not re-dispatch implementation", async () => {
  const { deps, request } = fixture();
  const proposal = { status: "apply_blocked", applyBlock: { retryable: true, code: "dirty" } };
  Object.assign(deps, {
    autoEvolutionRunner: {},
    selfEvolution: {
      getProposal: () => proposal,
      applyApprovedProposal: () => { throw new Error("dirty"); },
    },
  });
  const applyPath = "/api/evolution/proposals/one%2Ftwo/apply";
  for (const action of ["apply", "retry"]) {
    const res = await request("/api/evolution/proposals/one%2Ftwo/" + action, "POST");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      proposal, applyBlock: proposal.applyBlock, retryable: true, applyPath,
      ...(action === "apply" ? { applied: false } : { started: false, skippedReason: "invalid_proposal_state" }),
    });
  }
});

test("context checks availability before method and still rejects cross-session edits", async () => {
  const { deps, request } = fixture();
  const endpoint = "/api/sessions/bot/context/working-state";
  expect((await request(endpoint, "DELETE")).status).toBe(503);
  Object.assign(deps, {
    db: { getSession: () => ({ id: "bot", kind: "bot", channel: "native" }) },
    segmentedContext: { getWorkingState: () => ({ goal: "current" }) },
  });
  expect((await request(endpoint, "DELETE")).status).toBe(404);
  expect(await (await request(endpoint)).json()).toEqual({ workingState: { goal: "current" } });
  const edit = await request(endpoint, "PUT", '{"sessionId":"other"}');
  expect(edit.status).toBe(403);
  expect(await edit.json()).toMatchObject({ code: "A06_CROSS_SESSION_DENIED" });
});

test("restore waits for all five services and releases a newly acquired pause on timeout", async () => {
  const { deps, request } = fixture();
  const events: string[] = [];
  const quiesce = (name: string) => async (ms: number) => {
    events.push(name + "/" + ms);
    return name !== "state";
  };
  Object.assign(deps, {
    db: { getState: () => "false", setState: (key: string, value: string) => events.push(key + "=" + value) },
    runtime: { quiesce: quiesce("runtime"), resumeAccepting: () => events.push("resume") },
    workSessions: { quiesce: quiesce("work"), recoverPendingDeliveries: () => events.push("recover") },
    personaMemory: { quiesce: quiesce("persona") },
    lorebook: { quiesce: quiesce("lorebook") },
    sideChatState: { quiesce: quiesce("state") },
    forgetAndBackup: { resolveManagedManifestBackup: () => "snapshot" },
  });
  const res = await request("/api/backups/manifest/restore", "POST", '{"name":"snapshot"}');
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: "Active tasks did not stop in time; restore aborted." });
  expect(events).toEqual([
    "restore_paused=true", "runtime/5000", "work/5000", "persona/5000", "state/5000", "lorebook/5000",
    "resume", "restore_paused=false", "recover",
  ]);
});
