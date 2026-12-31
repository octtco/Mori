import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import { Readable, Writable } from "node:stream";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { projectPersonaMemoryForPrompt } from "../src/agent/execution/persona_memory_prompt.ts";
import { LiveSlotDescriptorRegistry } from "../src/agent/execution/side_chat_model.ts";
import type { ModelProvider } from "../src/types.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture(provider?: ModelProvider) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-phase5-"));
  const app = bootstrapAssistant(
    { ...loadConfig(["--data-dir", dir]), providerMode: "mock" },
    { provider, disableBackgroundTimers: true, disableHttpServer: true,
      personaMemoryOptions: { disableBackgroundTimers: true, allowMockCloudDistill: true } },
  );
  LiveSlotDescriptorRegistry.register(app.gateway, "companion", { protocol: "openai_responses", baseUrl: "https://api.openai.com/v1" });
  cleanup.push(() => { app.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const personaId = app.sideChats.personas.save({ name: "雨", content: "温柔" }).id;
  const { sessionId } = app.sideChats.createSideChat({ mode: "chat_only", personaId });
  const store = app.personaMemory.store;
  const bindingScope = "a".repeat(32);
  store.registerSource("standard", personaId, { sessionId, kind: "direct", firstEligibleId: "u1", bindingScope });
  function learn(ref: string, text: string) {
    const live = store.read("standard", personaId)!;
    return store.commitDistillation({ domain: "standard", personaId, sessionId, expectedGeneration: live.generation,
      expectedBindingScope: bindingScope, expectedCursorId: live.sources[0]!.cursorId, nextCursorId: ref,
      newEntries: [{ source: sessionId, refs: [ref], batchRange: [ref, ref], kind: "preference", sensitivity: "discreet_ok", text }] });
  }
  const request = (route: string, method: string, token?: string, body?: object) => {
    const url = new URL(route, "http://127.0.0.1");
    const headers = new Headers({ "X-Alcor-Capabilities": "side_chat_v2 persona_memory" });
    if (token) headers.set("If-Match", '"' + token + '"');
    return handleApiRequest(new Request(url, { method, headers, body: JSON.stringify(body) }), url, {
      ...app, getConnectedDevices: () => [], startedAt: new Date().toISOString(),
      getConnectionSettings: () => { throw new Error("unused"); },
      updateConnectionSettings: () => { throw new Error("unused"); },
      clearConnectionSecret: () => { throw new Error("unused"); },
    });
  };
  return { app, dir, store, personaId, sessionId, bindingScope, learn, request };
}

test("legacy identity, domain isolation, conditional entry mutations and anti-resurrection", async () => {
  const { store, personaId, bindingScope, learn, dir, request } = fixture();
  learn("u1", "喜欢红茶");
  const file = path.join(dir, "persona_memory", "standard", personaId + ".md");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/"entryId":"[^"]+",/, ""));
  const view = () => store.getView("standard", personaId);
  const { entryId } = view().direct[0]!;
  expect(entryId).toMatch(/^pme_[0-9a-f]+$/);
  expect(view().direct[0]!.entryId).toBe(entryId);
  const route = "/api/personas/" + personaId + "/memory/" + entryId + "?privacyMode=";
  const token = view().versionToken;
  for (const method of ["PATCH", "DELETE"]) {
    const missing = await request(route + "standard", method);
    expect(missing.status).toBe(428);
    expect(missing.headers.get("Cache-Control")).toBe("no-store");
    const stale = await request(route + "standard", method, "old", { text: "喜欢花茶" });
    expect(stale.status).toBe(412);
    expect((await stale.json()).view).toEqual(view());
    expect((await request(route + "local_only", method, token, { text: "不能写" })).status).toBe(404);
  }
  expect((await request(route + "standard", "PATCH", token, { excludeFromGroups: true, text: "喜欢花茶" })).status).toBe(200);
  const doc = store.read("standard", personaId)!;
  expect(doc.entries[0]).toMatchObject({ entryId, text: "喜欢花茶", userEdited: true, excludeFromGroups: true });
  const project = () => projectPersonaMemoryForPrompt({ doc, currentSessionId: "g", mode: "group_chat",
    currentBindingScope: bindingScope, maxTokens: 600, isEntryLive: () => true });
  expect(project()).toBe("");
  doc.entries[0]!.excludeFromGroups = false;
  expect(project()).toContain("喜欢花茶");
  doc.entries[0]!.sensitivity = "secret_only";
  expect(project()).toBe("");
  learn("u1", "改写后的旧说法");
  expect(view().direct.length).toBe(1);
  expect((await request(route + "standard", "DELETE", view().versionToken)).status).toBe(200);
  learn("u3", "喜欢花茶");
  learn("u4", "喜欢红茶");
  expect(view().direct).toEqual([]);
  expect(store.read("standard", personaId)!.revokedSourceRefs?.length).toBeGreaterThan(0);
});

test("a delayed model cannot write after a single-entry deletion", async () => {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let delay = false;
  const { app, sessionId, personaId, store } = fixture({
    name: "openai", model: "gpt-4.1", isMock: false,
    async *stream(req) {
      const distilling = req.promptCacheKey?.endsWith(":persona_memory");
      if (distilling && delay) { started.resolve(); await reply.promise; }
      const text = distilling ? JSON.stringify({ entries: [{ kind: "preference", sensitivity: "discreet_ok", text: "喜欢茶", refs: ["u1"] }] }) : "好的";
      yield { type: "completed", text, usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 }, finishReason: "stop" };
    },
  });
  await app.runtime.sendMessage({ sessionId, content: "我喜欢茶" }).completion;
  await app.personaMemory.flushSession(sessionId);
  const view = store.getView("standard", personaId);
  expect(view.direct).toHaveLength(1);
  delay = true;
  await app.runtime.sendMessage({ sessionId, content: "周五再喝茶" }).completion;
  const job = app.personaMemory.flushSession(sessionId);
  await started.promise;
  app.personaMemory.changeEntry("standard", personaId, view.direct[0]!.entryId, null, view.versionToken);
  reply.resolve();
  await job;
  expect(store.getView("standard", personaId).direct).toEqual([]);
});

test("only public-to-the-user IDs reach main receipts, no outbox updates or side chat receipts", async () => {
  const { app, sessionId, request } = fixture();
  const add = (content: string, dataClass: "personal" | "restricted") =>
    app.memoryStore.add({ content, kind: "preference", dataClass }).memory!;
  const plain = add("乌龙茶偏好清淡", "personal");
  const hidden = add("乌龙茶隐藏记录", "restricted");
  const main = app.db.getOrCreatePrimaryBotSession();
  const result = await app.runtime.sendMessage({ sessionId: main.id, content: "乌龙茶偏好" }).completion;
  const meta = result.assistantMessage.metadata;
  expect(meta.memoryRefs).toEqual([{ itemId: plain.id, kind: "memory", version: "1" }]);
  expect(JSON.stringify(meta.memoryRefs)).not.toContain(hidden.id);
  expect(meta.memoryUpdates).toBeUndefined();
  const side = await app.runtime.sendMessage({ sessionId, content: "乌龙茶偏好" }).completion;
  expect(side.assistantMessage.metadata.memoryRefs).toBeUndefined();
  expect((await request("/api/memories/" + plain.id + "/correct", "POST", "2", {})).status).toBe(412);
});

test("synchronous rule writes return versioned references and undo is conditional", async () => {
  let turn = 0;
  const { app, request } = fixture({
    name: "openai", model: "gpt-4.1", isMock: false,
    async *stream() {
      const usage = { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 };
      if (turn++ % 2 === 0) {
        const call = { name: "rule_write", callId: "write" + turn,
          argumentsJson: JSON.stringify({ key: "style.format", body: turn === 1 ? "偏好短句" : "偏好长句" }) };
        yield { type: "tool_call", call };
        yield { type: "completed", text: "", toolCalls: [call], usage };
      } else yield { type: "completed", text: "已记住", usage };
    },
  });
  const sessionId = app.db.getOrCreatePrimaryBotSession().id;
  const send = (content: string) => app.runtime.sendMessage({ sessionId, content }).completion;
  const first = await send("请记住偏好短句");
  const id = app.markdownVault.listRules()[0]!.id;
  expect(first.assistantMessage.metadata.memoryUpdates).toMatchObject([{ itemId: id, kind: "memory", version: "1", operation: "created" }]);
  const second = await send("现在改成偏好长句");
  expect(second.assistantMessage.metadata.memoryUpdates).toMatchObject([{ itemId: id, version: "2", previousVersion: "1", operation: "updated" }]);
  const route = "/api/memories/" + id + "/correct";
  expect((await request(route, "POST", "1", { action: "undo" })).status).toBe(412);
  expect((await request(route, "POST", "2", { action: "undo", previousVersion: "1" })).status).toBe(200);
  expect(app.markdownVault.listRules()[0]!.body).toContain("偏好短句");
});

test("only local bindings can move to the selected local replacement", async () => {
  const { app, request, personaId } = fixture();
  const store = app.sideChats.presets;
  const preset = (model: string) => store.save({ model, label: model, runtime: "ollama", baseUrl: "http://127.0.0.1:11434" });
  const first = preset("first"), second = preset("second");
  app.sideChats.createSideChat({ mode: "chat_only", privacyMode: "local_only", personaId, presetId: first.presetId });
  const route = "/api/local-models/" + first.presetId;
  const before = app.personaMemory.getView("local_only", personaId);
  expect((await request(route + "/rebind", "POST", undefined, {
    targetId: second.presetId, model: second.model, baseUrl: second.baseUrl, expectedCount: 0,
  })).status).toBe(409);
  expect(app.personaMemory.getView("local_only", personaId)).toEqual(before);
  expect((await (await request(route + "/dependents", "GET")).json()).dependentSideChatCount).toBe(1);
  expect((await request(route, "DELETE")).status).toBe(409);
  const body = { targetId: second.presetId, model: second.model, baseUrl: second.baseUrl, expectedCount: 1 };
  expect((await request(route + "/rebind", "POST", undefined, body)).status).toBe(200);
  expect(store.dependentSessions(first.presetId)).toHaveLength(0);
  expect(store.dependentSessions(second.presetId)).toHaveLength(1);
});

test("a populated local domain cannot be read or changed using a standard entry identity", async () => {
  const { app, request, store, personaId, learn, bindingScope } = fixture();
  const preset = app.sideChats.presets.save({ label: "test", model: "test", runtime: "ollama", baseUrl: "http://127.0.0.1:11434" });
  const { sessionId } = app.sideChats.createSideChat({ mode: "chat_only", privacyMode: "local_only", personaId, presetId: preset.presetId });
  const local = store.registerSource("local_only", personaId, { sessionId, kind: "direct", firstEligibleId: "u1", bindingScope })!;
  store.commitDistillation({ domain: "local_only", personaId, sessionId, expectedGeneration: local.generation,
    expectedBindingScope: bindingScope, expectedCursorId: null, nextCursorId: "u1",
    newEntries: [{ source: sessionId, refs: ["u1"], batchRange: ["u1", "u1"], kind: "preference", sensitivity: "secret_only", text: "LOCAL_CANARY" }] });
  learn("u1", "CLOUD_CANARY");
  const cloud = store.getView("standard", personaId);
  const privateView = store.getView("local_only", personaId);
  for (const [target, other] of [[cloud, privateView], [privateView, cloud]] as const) {
    const path = "/api/personas/" + personaId + "/memory/" + other.direct[0]!.entryId + "?privacyMode=" + target.privacyMode;
    const stale = await request(path, "DELETE", other.versionToken);
    expect(stale.status).toBe(412);
    expect((await stale.json()).view).toEqual(target);
    expect((await request(path, "PATCH", target.versionToken, { text: "invalid" })).status).toBe(404);
    expect(store.getView(target.privacyMode, personaId)).toEqual(target);
  }
});

test("smoke test sends one loopback probe and leaves no message, memory or learning record", async () => {
  const { app, request } = fixture();
  const preset = app.sideChats.presets.save({ label: "test", model: "small", runtime: "ollama", baseUrl: "http://localhost:11434" });
  const count = () => ["messages", "learning_outbox", "cognitive_index", "turn_traces"].map((table) =>
    app.db.raw.query("SELECT COUNT(*) AS n FROM " + table).get());
  const before = count();
  const probes: string[] = [];
  const send = (options: http.RequestOptions, receive: (response: http.IncomingMessage) => void) => {
    expect(options.host).toBe("127.0.0.1");
    expect(options.path).toBe("/v1/chat/completions");
    return Object.assign(new Writable({
      write(chunk, _encoding, done) {
        probes.push(chunk.toString());
        const body = JSON.stringify({ choices: [{ message: { content: "OK" } }] });
        const stream = Readable.from([Buffer.from(body)], { objectMode: false });
        receive(Object.assign(stream, { statusCode: 200, headers: {} }) as http.IncomingMessage);
        done();
      },
    }), { setTimeout: () => undefined });
  };
  const transport = spyOn(http, "request").mockImplementation(send as unknown as typeof http.request);
  try {
    const result = await request("/api/local-models/" + preset.presetId + "/smoke-test", "POST");
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ ok: true, replyPreview: "OK", capabilities: { text: true } });
    expect(probes).toHaveLength(1);
    expect(JSON.parse(probes[0]!).messages).toEqual([{ role: "user", content: "Reply OK." }]);
    expect(count()).toEqual(before);
  } finally {
    transport.mockRestore();
  }
});
