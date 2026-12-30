import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { isAuthorized } from "../src/agent/server/server.ts";
import { MobilePairingManager } from "../src/agent/server/mobile_pairing.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-phase2-"));
  const env = { ASSISTANT_API_TOKEN: "phase2-isolated-token" };
  const app = bootstrapAssistant(loadConfig(["--data-dir", dir, "--port", "0", "--provider", "mock"], env),
    { env, disableHttpServer: true, secretStore: new LocalFileSecretStore(dir), disableBackgroundTimers: true });
  cleanup.push(() => { app.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const unused = (): never => { throw new Error("Unexpected settings call"); };
  const deps = { ...app, startedAt: new Date().toISOString(), getConnectionSettings: unused,
    updateConnectionSettings: unused, clearConnectionSecret: unused,
    mobilePairing: new MobilePairingManager(() => app.db.getLocalDeviceIdentity(), env.ASSISTANT_API_TOKEN) };
  const call = async (route: string, body?: object, key?: string, auth = true) => {
    const url = new URL("http://localhost:8000/api/" + route);
    const req = new Request(url, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...(auth && { Authorization: "Bearer " + env.ASSISTANT_API_TOKEN }),
        ...(key && { "Idempotency-Key": key }) },
    });
    if (!isAuthorized(req, url, env.ASSISTANT_API_TOKEN)) return new Response(null, { status: 401 });
    return handleApiRequest(req, url, deps, "192.0.2.1");
  };
  return { app, call, env };
}

test("pairing: deterministic expiry, revocation, capacity and rolling IP limit", () => {
  let now = 0;
  const manager = new MobilePairingManager(() => ({ deviceId: "mac", label: "Mac", platform: "macos", createdAt: "" }), "test", () => now);
  const first = manager.createPairing();
  expect(Date.parse(first.expiresAt)).toBe(60000);
  now = 60000;
  expect(() => manager.redeemPairing(first)).toThrow("PAIRING_CODE_EXPIRED");
  const second = manager.createPairing();
  manager.revokePairing(second.pairingId);
  expect(() => manager.redeemPairing(second)).toThrow("PAIRING_CODE_INVALID");
  const codes = Array.from({ length: 6 }, () => manager.createPairing());
  expect(() => manager.redeemPairing(codes[0]!)).toThrow("PAIRING_CODE_INVALID");
  for (let i = 0; i < 9; i++) expect(() => manager.redeemPairing({ code: "x" })).toThrow("PAIRING_CODE_INVALID");
  expect(() => manager.redeemPairing(codes[1]!)).toThrow("PAIRING_RATE_LIMITED");
  expect(manager.redeemPairing({ ...codes[1]!, clientIp: "other" }).ok).toBe(true);
});

test("mobile pairing HTTP: private creation, single-use exchange, no-store, mismatch and revoke", async () => {
  const { call, env } = fixture();
  const pair = (action: string, body = {}, auth = false) => call("pairing/mobile/" + action, body, undefined, auth);
  for (const action of ["create", "revoke"]) expect((await pair(action)).status).toBe(401);
  const created = await pair("create", {}, true);
  const qr = await created.json() as { code: string; ttlSeconds: number; serverInstanceId: string };
  expect(JSON.stringify(qr)).not.toContain(env.ASSISTANT_API_TOKEN);
  expect(qr.ttlSeconds).toBe(60);
  expect(qr.code).toHaveLength(64);
  expect((await pair("redeem", { code: qr.code, expectedInstanceId: "wrong" })).status).toBe(409);
  const response = await pair("redeem", { code: qr.code, expectedInstanceId: qr.serverInstanceId });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toMatchObject({ ok: true, apiToken: env.ASSISTANT_API_TOKEN });
  expect((await pair("redeem", qr)).status).toBe(410);
  const other = await (await pair("create", {}, true)).json() as object;
  await pair("revoke", other, true);
  expect((await pair("redeem", other)).status).toBe(401);
  for (let i = 0; i < 8; i++) await pair("redeem");
  expect((await pair("redeem")).status).toBe(429);
});

test("pairing enforces the byte limit without a Content-Length header before consuming a code", async () => {
  const { call } = fixture();
  const created = await call("pairing/mobile/create", {}, undefined, true);
  const { code } = await created.json();
  const route = "pairing/mobile/redeem";
  const oversized = await call(route, { code, label: "配".repeat(2800) }, undefined, false);
  expect(oversized.status).toBe(413);
  expect(oversized.headers.get("Cache-Control")).toBe("no-store");
  expect((await call(route, { code }, undefined, false)).status).toBe(200);
});

test("messages: canonical digest, steer conflict and lookup", async () => {
  const { app, call } = fixture();
  const root = "sessions/" + app.db.getOrCreatePrimaryBotSession().id;
  const route = root + "/messages";
  const body = { content: "hello phase two" };
  expect((await call(route + "?sync=true", body, "intent")).status).toBe(200);
  expect((await call(route + "/by-mutation/intent", undefined, undefined, false)).status).toBe(401);
  expect((await call(route + "/by-mutation/%")).status).toBe(400);
  expect((await call(route, { ...body, allowRestrictedModelEgress: true }, "intent")).status).toBe(409);
  expect((await call(route, { ...body, images: [{ workspacePath: "other.png" }] }, "intent")).status).toBe(409);
  expect((await call(route, body, "intent")).status).toBe(200);
  for (const [action, content] of [["messages", "changed"], ["steer", body.content]] as const) {
    const res = await call(root + "/" + action, { content }, "intent");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "IDEMPOTENCY_PAYLOAD_CONFLICT" });
  }
  expect(await (await call(route + "/by-mutation/intent")).json()).toMatchObject({ found: true, message: body });
  expect(await (await call(route + "/by-mutation/missing")).json()).toEqual({ found: false, message: null });
});

test("side chat: same intent replays the live session and conflicting topic fails", async () => {
  const { app, call } = fixture();
  const create = (topic: string) => call("side-chats", { topic }, "same");
  const first = await create("topic");
  expect(first.status).toBe(201);
  const replay = await create(" topic ");
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
  expect(app.db.getState("side_chat_create_idempotency_v1")).toContain("same");
  const conflict = await create("different");
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ code: "SIDE_CHAT_IDEMPOTENCY_CONFLICT" });
});

test("pairing: outstanding codes cannot outlive an instance change", () => {
  let deviceId = "a";
  const manager = new MobilePairingManager(() => ({ deviceId, label: "Mac", platform: "macos", createdAt: "" }));
  const pending = manager.createPairing();
  deviceId = "b";
  expect(() => manager.redeemPairing({ code: pending.code })).toThrow("PAIRING_INSTANCE_MISMATCH");
});

test("messages: old mutations without digests remain replayable", async () => {
  const { app, call } = fixture();
  const sessionId = app.db.getOrCreatePrimaryBotSession().id;
  const message = app.db.insertMessage({ sessionId, role: "user", status: "committed", content: "legacy",
    dataClass: "personal", metadata: { clientMutationId: "before-phase-two" } });
  const res = await call("sessions/" + sessionId + "/messages", { content: "legacy", clientMutationId: "before-phase-two" });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ deduplicated: true, userMessage: { id: message.id } });
});

test("side chat: failure to persist intent rolls back the SQLite creation", async () => {
  const { app, call } = fixture();
  const before = app.sideChats.listSideChats().length;
  const original = app.db.setStateBatch;
  app.db.setStateBatch = function (changes) {
    if ("side_chat_create_idempotency_v1" in changes) throw new Error("Injected storage failure");
    original.call(this, changes);
  };
  try {
    const result = await call("side-chats", { topic: "test" }, "interrupted");
    expect(result.ok).toBe(false);
    expect(app.sideChats.listSideChats()).toHaveLength(before);
  } finally { app.db.setStateBatch = original; }
  expect((await call("side-chats", { topic: "test" }, "interrupted")).status).toBe(201);
});
