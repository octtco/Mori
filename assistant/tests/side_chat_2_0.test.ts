import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { PassThrough, Readable } from "node:stream";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk, RuntimeEvent } from "../src/types.ts";
import { handleApiRequest, type ApiRouterDeps } from "../src/agent/server/routes.ts";
import { createAssistantServer, isAuthorized } from "../src/agent/server/server.ts";
import { parseSideChatSpec, resolveSideChatCapabilities } from "../src/agent/cognition/side_chat_policy.ts";
import { buildRecentActiveSideChatHint } from "../src/agent/core/context_builder.ts";
import { mentionedSpeakers, projectHistory, windowHistory } from "../src/agent/execution/group_chat_orchestrator.ts";
import { matchSnippet } from "../src/agent/cognition/cognitive_index.ts";
import { formatCard, parseCard } from "../src/agent/execution/persona_store.ts";
import { LiveSlotDescriptorRegistry, streamBoundModel } from "../src/agent/execution/side_chat_model.ts";
import { discoverLocalModels, loopbackFetch, normalizeLoopbackBaseUrl } from "../src/agent/execution/local_models.ts";
import { OpenAIChatCompletionsProvider } from "../src/agent/providers/chat_completions.ts";
import { OpenAIResponsesProvider } from "../src/agent/providers/openai.ts";
import { AnthropicMessagesProvider } from "../src/agent/providers/anthropic.ts";

const usage = { inputTokens: 2, cachedTokens: 0, outputTokens: 3, estimatedCostUsd: 0 };
const canary = "PRIVATE_ZEBRA_77189";
const frame = 'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const v2 = { "X-Alcor-Capabilities": "side_chat_v2" };
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

class Probe implements ModelProvider {
  readonly name = "probe";
  readonly model = "test";
  readonly isMock = false;
  requests: ModelProviderRequest[] = [];
  reply = "OK";
  directors: string[] = [];
  fail = false;
  tools = false;
  truncate = false;
  wait = false;
  async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
    this.requests.push(req);
    if (this.wait) await new Promise<void>(resolve => req.signal!.addEventListener("abort", () => resolve(), { once: true }));
    req.signal?.throwIfAborted();
    if (this.fail) throw new Error(canary);
    if (this.tools) yield { type: "tool_call", call: { name: "browser_act", callId: "x", argumentsJson: "{}" } };
    const text = req.promptCacheKey?.endsWith(":group:director") ? this.directors.shift() ?? "{}" : this.reply;
    yield { type: "completed", text, usage, finishReason: this.truncate ? "length" : "stop" };
  }
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-side-"));
  const provider = new Probe();
  const app = bootstrapAssistant(loadConfig(["--data-dir", dir, "--provider", "mock"]), {
    provider, disableBackgroundTimers: true, disableHttpServer: true,
  });
  cleanups.push(() => { app.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const main = app.db.getOrCreatePrimaryBotSession();
  const members = ["安", "安娜", "语", "雨"].map(name => app.sideChats.personas.save({ name, content: "扮演" + name }));
  const group = { mode: "group_chat" as const, participantPersonaIds: members.slice(0, 2).map(m => m.id), directorMode: "deterministic" as const };
  const preset = app.sideChats.presets.save({ label: "Local", baseUrl: "http://localhost:11434", model: "test", runtime: "ollama" });
  const local = { privacyMode: "local_only" as const, presetId: preset.presetId };
  const api = async (route: string, body?: unknown, method = body === undefined ? "GET" : "POST", modern = true, key?: string) => {
    const url = new URL("/api/" + route, "http://localhost");
    const req = new Request(url, { method, body: JSON.stringify(body), headers: {
      ...(modern && v2), ...(key && { "Idempotency-Key": key }),
    } });
    return handleApiRequest(req, url, app as unknown as ApiRouterDeps);
  };
  const events: RuntimeEvent[] = [];
  app.runtime.subscribeEnveloped(e => events.push(e));
  return { app, provider, dir, members, group, local, main, api, events };
}

function stubLoopback(responseBody = frame) {
  const calls: string[] = [];
  const spy = spyOn(http, "request").mockImplementation(((_options: http.RequestOptions, cb: (res: Readable) => void) => {
    const req = new PassThrough();
    let data = "";
    req.on("data", b => { data += b.toString(); });
    req.on("finish", () => {
      calls.push(data);
      const response = Readable.from([Buffer.from(responseBody)]);
      cb(Object.assign(response, { statusCode: 200, headers: {} }));
    });
    return Object.assign(req, { setTimeout: () => req });
  }) as unknown as typeof http.request);
  cleanups.push(() => spy.mockRestore());
  return calls;
}

describe("Side Chat 2.0 — policy, storage and execution boundaries", () => {
  test("legacy requires both absent spec and no lock; invalid combinations fail closed", async () => {
    const { app, api, group, local, main } = fixture();
    const side = app.sideChats.createSideChat({});
    const session = app.db.getSession(side.sessionId)!;
    expect(parseSideChatSpec(session).legacyStandard).toBe(true);
    for (const taskSpecJson of ["{", "", "{}", '{"sideChat":{"version":3}}']) {
      expect(resolveSideChatCapabilities({ ...session, taskSpecJson })).toMatchObject({
        corrupt: true, allowCloudEgress: false, allowLearning: false, allowTools: false, allowOfflineSync: false,
      });
    }
    for (const bad of [{ ...local, modelSlot: "worker" }, { presetId: local.presetId }, { mode: "standard", ...{ personaId: "x" } },
      { ...group, participantPersonaIds: ["x", "x"] }, { parentSessionId: session.id }, { modelBinding: {} }, { mode: "chat_only", directorMode: "auto" }]) {
      expect((await api("side-chats", bad)).status).toBe(400);
    }
    expect((await api("sessions", { channel: "web_sidechat" })).status).toBe(400);
    expect(app.sideChats.listSideChats(main.id)).toHaveLength(1);
    app.db.updateSessionTaskSpec(session.id, "{");
    expect(app.sideChats.getSideChat(session.id)?.corrupt).toBe(true);
    expect((await api(`sessions/${session.id}/messages`, { content: "x" })).status).toBe(403);
  });

  test("persona permissions, hardlinks, symlinks, secret scans and forced deletion", async () => {
    const { app, dir, api, group, members } = fixture();
    const { id } = members[0]!;
    const file = path.join(dir, "personas", id + ".md");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const groupId = app.sideChats.createSideChat(group).sessionId;
    expect((await api("personas/" + id, undefined, "DELETE")).status).toBe(409);
    expect((await api("side-chats/" + groupId, { mode: "standard" }, "PATCH")).status).toBe(400);
    expect((await api("side-chats/" + groupId, { scenePrompt: "雨天", maxAutoReplies: 3 }, "PATCH")).status).toBe(200);
    fs.linkSync(file, file + ".copy");
    expect(() => app.sideChats.personas.get(id)).toThrow();
    fs.unlinkSync(file + ".copy");
    fs.symlinkSync(file, path.join(dir, "personas/fake.md"));
    expect(() => app.sideChats.personas.get("fake")).toThrow();
    const secret = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";
    expect(() => app.sideChats.personas.save({ name: "X", content: secret })).toThrow();
    fs.writeFileSync(file, "---\nname: X\n---\n" + secret);
    expect(() => app.sideChats.personas.get(id)).toThrow();
    fs.writeFileSync(file, "---\nname: X\n---\nhello");
    expect((await api("personas/" + id + "?force=true", undefined, "DELETE")).status).toBe(200);
    expect(app.sideChats.getSideChat(groupId)?.corrupt).toBe(true);
    expect((await api(`side-chats/${groupId}/continue`, {})).status).toBe(400);
  });

  test("restricted persona frontmatter round-trips display fields and rejects malformed or unsafe values", () => {
    const { app } = fixture();
    const store = app.sideChats.personas;
    const card = store.save({ name: "小鹿", avatar: "🦌", color: "#112233", tagline: "来自: 林间", content: "one\n---\ntwo" });
    expect(parseCard(card.id, formatCard(card))).toEqual(card);
    expect(store.save({ content: "changed" }, card.id)).toEqual({ ...card, content: "changed" });
    for (const [key, max] of Object.entries({ name: 80, avatar: 32, color: 32, tagline: 160 })) {
      for (const value of ["", " ", "a".repeat(max + 1), "a\ncolor: x", "a\0", 5, null]) {
        if (key !== "name" && (value === null || value === "" || value === " ")) {
          expect(store.save({ [key]: value }, card.id)).not.toHaveProperty(key);
        } else {
          expect(() => store.save({ [key]: value }, card.id)).toThrow();
        }
      }
      expect(store.save({ [key]: "x".repeat(max) }, card.id)[key as keyof typeof card]).toHaveLength(max);
    }
    for (const line of ["unknown: x", "name: again", "avatar: x\n  multiline", "color: x\0", "tagline: password=secret123"]) {
      expect(() => parseCard(card.id, "---\nname: x\n" + line + "\n---\nbody")).toThrow();
    }
  });

  test("single and group replies preserve speaker snapshots after forced deletion and remove only self prefixes", async () => {
    const { app, members, provider, group, events } = fixture();
    const display = { name: "A.+(星)", avatar: "🌟", color: "#fedcba", tagline: "你好" };
    const { id } = app.sideChats.personas.save(display, members[0]!.id);
    const single = app.sideChats.createSideChat({ mode: "chat_only", personaId: id });
    const chat = app.sideChats.createSideChat(group);
    expect(chat.participants?.[0]).toEqual({ id, ...display });
    expect(single.participants).toEqual([{ id, ...display }]);
    const snapshot = { speakerPersonaId: id, speakerName: display.name, speakerColor: display.color, speakerAvatar: display.avatar };
    provider.reply = "[A.+(星)]：  单聊";
    const send = () => app.runtime.sendMessage({ sessionId: single.sessionId, content: "hi" }).completion;
    const first = (await send()).assistantMessage;
    expect(first.content).toBe("单聊");
    provider.reply = "A.+(星):";
    expect((await send()).assistantMessage.content).toBe(provider.reply);
    provider.reply = "A.+(星): hello";
    const second = (await app.runtime.groups.continue(chat.sessionId, 1).completion).assistantMessage!;
    expect(second.content).toBe("hello");
    app.sideChats.personas.delete(id, true);
    for (const message of [first, second]) {
      expect(app.db.getMessage(message.id)?.metadata).toMatchObject(snapshot);
      const created = events.find(e => e.type === "message.created" && e.message.id === message.id);
      expect(created).toMatchObject({ message: { metadata: snapshot } });
    }
    expect(app.db.getMessage(second.id)?.metadata.groupRelay).toMatchObject(snapshot);
  });

  test("split speaker labels never flash in streamed deltas and ordinary name-leading replies remain intact", async () => {
    const { app, provider, members, events } = fixture();
    const { sessionId } = app.sideChats.createSideChat({ mode: "chat_only", personaId: members[1]!.id });
    for (const [parts, expected] of [
      [["[安", "娜]", "：", " ", "你好", "！"], "你好！"],
      [["安", "娜", "喜欢雨天"], "安娜喜欢雨天"],
      [["安娜", ":", " "], "安娜: "],
    ] as const) {
      provider.stream = async function* () {
        for (const text of parts) yield { type: "delta", text };
        yield { type: "completed", text: parts.join(""), usage };
      };
      const { assistantMessage } = await app.runtime.sendMessage({ sessionId, content: "hi" }).completion;
      expect(assistantMessage.content).toBe(expected);
      const deltas = events.filter(e => e.type === "message.delta").filter(e => e.messageId === assistantMessage.id);
      if (expected !== "安娜: ") expect(deltas.map(e => e.delta).join("")).toBe(expected);
    }
  });

  test("canonical settings routes support local model discovery and preset CRUD", async () => {
    const { api } = fixture();
    const calls = stubLoopback(JSON.stringify({ data: [{ id: "test" }] }));
    const route = "settings/local-models";
    const input = { label: "New", baseUrl: "http://localhost:11435", runtime: "mlx", model: "test" };
    const discovered = await api(route + "/discover", input);
    expect(await discovered.json()).toEqual({ models: ["test"] });
    expect(discovered.headers.has("X-Trace-Id")).toBe(false);
    expect(calls).toHaveLength(1);
    const created = await api(route, input);
    expect(created.status).toBe(201);
    const { preset } = await created.json();
    const item = route + "/" + preset.presetId;
    expect((await (await api(route)).json()).presets).toContainEqual(preset);
    expect((await (await api(item)).json()).preset).toEqual(preset);
    expect((await (await api(item, { label: "changed" }, "PATCH")).json()).preset.label).toBe("changed");
    expect((await api(item, undefined, "DELETE")).status).toBe(200);
    expect((await (await api(route)).json()).presets).not.toContainEqual(preset);
  });

  test("scene credentials are rejected atomically and local outbound scans cover both prompt and history", async () => {
    const { app, local, api } = fixture();
    const calls = stubLoopback();
    const { sessionId } = app.sideChats.createSideChat({ ...local, scenePrompt: "safe" });
    const secret = "sk-" + "a".repeat(30);
    for (const scenePrompt of [secret, "ghp_" + "a".repeat(30)]) {
      expect((await api("side-chats", { mode: "chat_only", scenePrompt })).status).toBe(400);
      expect((await api("side-chats/" + sessionId, { scenePrompt, topic: "unsafe" }, "PATCH")).status).toBe(400);
    }
    expect(app.sideChats.listSideChats()).toHaveLength(1);
    expect(app.sideChats.getSideChat(sessionId)).toMatchObject({ scenePrompt: "safe", topic: "新旁聊" });
    for (const instructions of ["safe", secret]) {
      const stream = streamBoundModel(app.db, app.gateway, {
        sessionId, instructions, maxOutputTokens: 128,
        messages: [{ role: "user", content: instructions === secret ? "safe" : secret, dataClass: "restricted" }],
      });
      await expect(stream.next()).rejects.toThrow("Credentials blocked");
    }
    expect(calls).toHaveLength(0);
  });

  test("snippets ignore missing terms and start at zero for empty or unmatched queries", () => {
    const text = "开始" + "🌲".repeat(175) + "目标" + "末".repeat(180);
    expect(matchSnippet(text, "缺词  目标")).toContain("目标");
    for (const query of ["", "  ", "缺词"]) expect(matchSnippet(text, query)).toStartWith("开始");
  });

  test("live scope, vendor, history and endpoint lock; inherited slots rejected", () => {
    const { app, provider } = fixture();
    const { gateway, runtime, sideChats } = app;
    const sessionId = sideChats.createSideChat({ mode: "standard" }).sessionId;
    const send = () => runtime.sendMessage({ sessionId, content: canary });
    expect(() => sideChats.createSideChat({ modelSlot: "worker" })).toThrow();
    gateway.setSlotScope("companion", "public_only");
    expect(send).toThrow();
    gateway.setSlotScope("companion", "full_trust");
    LiveSlotDescriptorRegistry.register(gateway, "companion", { protocol: "openai_responses", baseUrl: "https://new.invalid/v1" });
    expect(send).toThrow();
    gateway.setSlotConfig("worker", { provider, channelDataScope: "full_trust" });
    LiveSlotDescriptorRegistry.register(gateway, "worker", { protocol: "chat_completions" });
    const spy = spyOn(gateway, "retainsModelHistory").mockReturnValue(false);
    expect(() => sideChats.createSideChat({ modelSlot: "worker" })).toThrow();
    spy.mockRestore();
    const worker = sideChats.createSideChat({ modelSlot: "worker" });
    gateway.setProvider({ name: "other", model: "test", isMock: true, stream: provider.stream.bind(provider) });
    expect(() => runtime.sendMessage({ sessionId: worker.sessionId, content: "hello" })).toThrow();
    expect(provider.requests).toHaveLength(0);
  });

  test("real route denials precede workspace reads, work dispatch, cards, compaction and bring-back", async () => {
    const { app, api, local } = fixture();
    const id = app.sideChats.createSideChat(local).sessionId;
    for (const [route, method] of [["workspace/import-upload"], ["workspace/import-image"], ["work/spawn"],
      [`sessions/${id}/messages/x/cards/d/values`, "PATCH"], [`sessions/${id}/messages/x/cards/d/action`],
      [`sessions/${id}/context/compress`], [`sessions/${id}/context/working-state`, "PUT"],
      [`side-chats/${id}/preview`], [`side-chats/${id}/bring-back`], [`side-chats/${id}/distill`],
      [`sessions/${id}/messages`], [`sessions/${id}/steer`]]) {
      const response = await api(route!, { sessionId: id, parentSessionId: id, images: [{}], filename: "bad.md", content: "x" }, method);
      expect([route, response.status]).toEqual([route, 403]);
    }
    expect(app.db.listMessages(id)).toHaveLength(0);
    expect(app.db.listSessions("work")).toHaveLength(0);
    expect(() => app.workSessions.spawnWorkSession({ title: "x", goal: "x", parentSessionId: id })).toThrow();
  });

  test("legacy clients cannot enumerate local rail, read, send, remove, replay or sync", async () => {
    const { app, api, local } = fixture();
    expect((await api("side-chats", local, "POST", false)).status).toBe(426);
    const result = await (await api("side-chats", local)).json();
    const id = result.sideChat.sessionId;
    expect(id).toBeTruthy();
    const rail = { kind: "side_chat", stableKey: id, objectId: "side:" + id, pinned: true };
    expect((await api("rail/prefs", rail, "PUT")).status).toBe(200);
    expect((await api("rail/prefs", rail, "PUT", false)).status).toBe(426);
    for (const route of ["side-chats", "rail/prefs", "sync/events"]) expect(await (await api(route, undefined, "GET", false)).text()).not.toContain(id);
    for (const method of ["GET", "POST"]) expect((await api(`sessions/${id}/messages`, undefined, method, false)).status).toBe(426);
    expect((await api("side-chats/" + id, undefined, "DELETE", false)).status).toBe(426);
    await app.sideChats.deleteSideChat(id);
    const replay = (filter: { includeLocalOnly?: boolean; normalOnly?: boolean }) =>
      app.runtime.getEventsSince(0, null, filter).events.filter(e => e.type === "side_chat.deleted");
    expect(replay({ includeLocalOnly: false })).toEqual([]);
    expect(replay({ normalOnly: true })).toEqual([]);
    expect(replay({ includeLocalOnly: true })).toEqual([expect.objectContaining({ sessionId: id })]);
    expect(await (await api("sync/events")).text()).not.toContain(id);
    expect(await (await api("rail/prefs")).text()).not.toContain(id);
  });
});

describe("Side Chat 2.0 — isolation canary", () => {
  test("Alcor uses SOUL, STYLE, USER and read-only memory without tools or AGENTS, including local standard", async () => {
    const { app, local, provider } = fixture();
    const calls = stubLoopback();
    const identity = spyOn(app.identity, "read").mockImplementation(key => "identity:" + key);
    const recall = spyOn(app.memoryStore, "recall").mockReturnValue({ text: "readonly-memory", dataClass: "personal", recalledMemoryIds: [] });
    const work = spyOn(app.workSessions, "buildLiveWorkMap");
    for (const input of [{ mode: "chat_only" as const }, local]) {
      const { sessionId } = app.sideChats.createSideChat(input);
      await app.runtime.sendMessage({ sessionId, content: "hello" }).completion;
    }
    const request = provider.requests[0]!;
    const body = JSON.parse(calls[0]!);
    for (const instructions of [request.instructions, body.messages[0].content]) {
      for (const doc of ["SOUL.md", "STYLE.md", "USER.md"]) expect(instructions).toContain("identity:" + doc);
      expect(instructions).toContain("readonly-memory");
      expect(instructions).not.toContain("identity:AGENTS.md");
      expect(instructions).not.toContain("你是 Alcor，只进行对话。");
    }
    expect(request.tools ?? []).toHaveLength(0);
    expect(body.tools ?? []).toHaveLength(0);
    expect(work).not.toHaveBeenCalled();
    expect(recall).toHaveBeenCalledTimes(2);
    for (const [params] of recall.mock.calls) expect(params.allowRestricted).toBe(false);
    identity.mockReturnValue(" ");
    const { sessionId } = app.sideChats.createSideChat({ mode: "chat_only" });
    await app.runtime.sendMessage({ sessionId, content: "hello" }).completion;
    expect(provider.requests.at(-1)?.instructions).toContain("你是 Alcor，只进行对话。");
  });

  test("isolated auto-titles are local and restricted titles hide the prompt, even with a cloud slot", async () => {
    const { app, local, group, provider, api } = fixture();
    const calls = stubLoopback();
    for (const input of [local, { mode: "chat_only" as const }, { ...group, maxAutoReplies: 2 }]) {
      const { sessionId } = app.sideChats.createSideChat(input);
      await api(`sessions/${sessionId}/messages?sync=true`, { content: canary + "\nprivate detail" });
      const side = await app.sideChats.waitForPendingTitle(sessionId);
      const expected = input === local ? "受限会话 #" + sessionId.slice(-4) : canary;
      expect(side?.topic).toBe(expected);
      expect(app.db.getSession(sessionId)?.title).toBe(expected);
    }
    expect(calls).toHaveLength(1);
    expect(provider.requests).toHaveLength(3);
    app.gateway.setProvider({ name: provider.name, model: provider.model, isMock: true, stream: provider.stream.bind(provider) });
    LiveSlotDescriptorRegistry.register(app.gateway, "companion");
    const { sessionId } = app.sideChats.createSideChat({ mode: "standard" });
    await app.runtime.sendMessage({ sessionId, content: "不要调用模拟标题" }).completion;
    await app.sideChats.waitForPendingTitle(sessionId);
    expect(provider.requests.some(req => req.promptCacheKey?.endsWith(":side_title"))).toBe(false);
    expect(app.sideChats.getSideChat(sessionId)?.topic).toBe("不要调用模拟标题");
  });

  test("three local modes stay restricted across sends, steers, edits, retries and cloud scope changes", async () => {
    const { app, api, local, group, provider } = fixture();
    const calls = stubLoopback();
    app.gateway.setSlotScope("companion", "public_only");
    const spy = spyOn(app.gateway, "streamModel");
    for (const intent of [local, { ...local, mode: "chat_only" as const }, { ...local, ...group, maxAutoReplies: 2 }]) {
      const id = app.sideChats.createSideChat(intent).sessionId;
      const base = `sessions/${id}/`;
      const opts = { dataClass: "public", allowRestrictedModelEgress: true };
      const first = await (await api(base + "messages?sync=true", { ...opts, content: canary })).json();
      expect(first.assistantMessage).toMatchObject({ status: "committed", content: "hello", dataClass: "restricted" });
      await api(base + "steer?sync=true", { ...opts, content: "全部停止" });
      await app.runtime.waitForSessionIdle(id);
      const last = app.db.listMessages(id).findLast(m => m.role === "user")!;
      expect((await api(base + "messages/" + last.id + "/revise?sync=true", { ...opts, action: "edit", content: "改" })).status).toBe(200);
      const assistant = app.db.listMessages(id).at(-1)!;
      expect((await api(base + "messages/" + assistant.id + "/revise?sync=true", { ...opts, action: "retry" })).status).toBe(200);
      for (const m of app.db.listMessages(id, { includeSuperseded: true })) expect(m.dataClass).toBe("restricted");
      expect(app.db.listTurnTraces(50, id).length).toBeGreaterThan(2);
      for (const t of app.db.listTurnTraces(50, id)) expect(t).toMatchObject({ dataClass: "restricted", queryPreview: null, costUsd: 0 });
      expect(await (await api(base + "messages/search?q=" + canary)).text()).toContain(canary);
    }
    expect(calls.at(-1)).toContain(canary);
    expect(spy).not.toHaveBeenCalled();
    expect(provider.requests).toHaveLength(0);
    expect(JSON.stringify(app.multiDeviceSync.exportDelta())).not.toContain(canary);
  });

  test("cloud private turns, truncation and failure never enter diagnostics, search, dreams, learning or sync", async () => {
    const { app, provider, main, group, api } = fixture();
    const { db, traceStore, cognitiveIndex, dreamingAuditor } = app;
    const ids = [app.sideChats.createSideChat({ mode: "chat_only" }).sessionId,
      app.sideChats.createSideChat({ ...group, maxAutoReplies: 2 }).sessionId];
    for (const id of ids) {
      for (const mode of ["off", "24h", "errors_only"] as const) {
        traceStore.setDebugWireCaptureMode(mode);
        provider.truncate = mode === "24h";
        provider.fail = mode === "errors_only";
        const result = await (await api(`sessions/${id}/messages?sync=true`, { content: canary })).json();
        expect(result.userMessage.metadata.learningEligible).toBe(false);
        expect(provider.fail ? result.error : result.assistantMessage.content).toBeTruthy();
        traceStore.flush();
        expect((await api(`traces/${result.traceId}/timeline?includePayloads=true`)).status).toBe(403);
      }
      expect(db.listTurnTraces(20, id).length).toBeGreaterThan(2);
      for (const trace of db.listTurnTraces(20, id)) expect(trace.queryPreview).toBe("");
      for (const m of db.listMessages(id)) expect(m.metadata.turnContextSnapshot).toBeUndefined();
      expect(dreamingAuditor.readSessionMessages(id)).toHaveProperty("error");
      expect((await api(`sessions/${id}/messages/search?q=${canary}`)).status).toBe(200);
    }
    const traceDb = traceStore.getReadableDb()!;
    expect(JSON.stringify(traceDb.query("SELECT * FROM trace_spans").all())).not.toContain(canary);
    expect(traceDb.query("SELECT * FROM trace_blobs").all()).toHaveLength(0);
    expect(JSON.stringify(buildRecentActiveSideChatHint(db, main))).not.toContain(canary);
    for (const suffix of ["", "&scope=side"]) {
      const route = `sessions/${main.id}/messages/search?q=${canary}${suffix}`;
      const response = await (await api(route)).json();
      expect(response.results).toHaveLength(0);
      cognitiveIndex.backfillMessages({ reset: true });
      expect((await (await api(route)).json()).results).toHaveLength(0);
    }
    expect(db.raw.query("SELECT * FROM lexical_terms WHERE source_kind='message'").all()).toHaveLength(0);
    expect(db.listLearningOutbox()).toHaveLength(0);
    const event = db.enqueueLearningEvent({ eventType: "turn_learning_extract", idempotencyKey: "private-event", sessionId: ids[0]! }).event;
    const before = provider.requests.length;
    await app.learningWorker.processDueEvents();
    expect(db.getLearningEvent(event.eventId)?.lastError).toContain("Isolated");
    expect(provider.requests.length).toBe(before);
    expect(await (await api("sync/events")).text()).not.toContain(canary);
    expect(JSON.stringify(app.multiDeviceSync.exportDelta())).not.toContain(canary);
    provider.fail = false;
    provider.truncate = false;
    provider.reply = '审计结果\n<audit_json>{"summary":"OK","healthScore":100,"findings":[]}</audit_json>';
    const audit = await dreamingAuditor.runAudit({ windowHours: 24, nowDate: new Date(), headSha: null });
    expect(audit.stepsUsed).toBeGreaterThan(0);
    expect(JSON.stringify(app.dreamingService.collectUxFrictionEpisodes())).not.toContain(canary);
    expect(JSON.stringify(dreamingAuditor.listAuditableTurns("2000", "2099"))).not.toContain(canary);
    await app.runtime.sendMessage({ sessionId: main.id, content: "看看最近系统情况" }).completion;
    expect(JSON.stringify(provider.requests.slice(before))).not.toContain(canary);
  });

  test("offline deltas never fall through to unmapped or locked local IDs", () => {
    const { app, main } = fixture();
    const legacy = app.sideChats.createSideChat({});
    const locked = app.sideChats.createSideChat({ mode: "standard" });
    const delta = app.multiDeviceSync.exportDelta();
    expect(delta.sessions.map(s => s.id)).toContain(legacy.sessionId);
    expect(delta.sessions.map(s => s.id)).not.toContain(locked.sessionId);
    delta.originDevice = { ...delta.originDevice, deviceId: "foreign" };
    delta.sessions = [{ ...delta.sessions.find(s => s.id === legacy.sessionId)!, id: locked.sessionId }];
    delta.messages = [locked.sessionId, main.id].map(sessionId => ({
      id: crypto.randomUUID(), sessionId, role: "user", content: canary, status: "committed", metadata: {},
      dataClass: "personal", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }));
    expect(app.multiDeviceSync.applyRemoteDelta(delta).messagesImported).toBe(0);
  });

  test("tool hallucinations never execute and custom persona cannot receive another card or global context", async () => {
    const { app, members, provider } = fixture();
    const sessionId = app.sideChats.createSideChat({ mode: "chat_only", personaId: members[2]!.id, scenePrompt: "背景" }).sessionId;
    provider.tools = true;
    const invoke = spyOn(app.toolGateway, "invoke");
    const result = await app.runtime.sendMessage({ sessionId, content: "继续浏览器" }).completion;
    expect(result.assistantMessage.status).toBe("error");
    expect(invoke).not.toHaveBeenCalled();
    const req = provider.requests[0]!;
    expect(req.tools ?? []).toHaveLength(0);
    expect(req.instructions).toContain("背景");
    expect(req.instructions).toContain("扮演语");
    expect(req.instructions).not.toContain("USER.md");
    expect(req.promptCacheKey).toEndWith(":chat:" + members[2]!.id);
  });
});

describe("Side Chat 2.0 — relay", () => {
  test("longest mention first, deterministic budget, legal projected history and role cache lanes", async () => {
    const { app, members, provider, group, api } = fixture();
    const ids = members.map(m => m.id);
    expect(mentionedSpeakers("@安娜@安@安娜", members)).toEqual([ids[1]!, ids[0]!]);
    const id = app.sideChats.createSideChat({ ...group, participantPersonaIds: ids, maxAutoReplies: 3 }).sessionId;
    const result = await (await api(`sessions/${id}/steer?sync=true`, { content: "@安娜 @安" })).json();
    expect(result.relayStatus).toBe("completed");
    expect(result.assistantMessages).toHaveLength(3);
    expect(result.assistantMessages[0].metadata.groupRelay.speakerPersonaId).toBe(ids[1]);
    expect(result.assistantMessage.metadata.groupRelay.isBudgetLastBaton).toBe(true);
    expect(provider.requests.at(-1)?.instructions).toContain("自然收尾");
    expect(provider.requests[1]?.promptCacheKey).toEndWith(":group:" + ids[0]);
    expect(provider.requests[1]?.messages.at(-1)?.content).toContain("[安娜]: OK");
    const projected = projectHistory(app.db.listMessages(id), members, ids[3], "", false);
    expect(projected[0]?.sourceMessageIds).toHaveLength(4);
    expect(() => windowHistory(projected, "x".repeat(1000), 100, 20)).toThrow();
    expect(() => windowHistory(projected, "", 48, 16)).toThrow();
    expect(windowHistory(projected, "", 200, 16).at(-1)?.role).toBe("user");
  });

  test("continue validates targetPersonaId against current members and targets only the first baton", async () => {
    const { api, app, group, members, provider } = fixture();
    const { sessionId } = app.sideChats.createSideChat(group);
    const route = `side-chats/${sessionId}/continue?sync=true`;
    for (const targetPersonaId of [members[2]!.id, null, "", 42]) {
      expect((await api(route, { targetPersonaId })).status).toBe(400);
    }
    expect(provider.requests).toHaveLength(0);
    const result = await (await api(route, { targetPersonaId: members[1]!.id, count: 2 })).json();
    expect(result.assistantMessages.map((m: { metadata: { speakerPersonaId: string } }) => m.metadata.speakerPersonaId))
      .toEqual([members[1]!.id, members[0]!.id]);
  });

  test("regenerating B1 supersedes B1 and C1 before the replacement relay starts", async () => {
    const { app, group, members, events, api } = fixture();
    const ids = members.slice(0, 3).map(m => m.id);
    const { sessionId } = app.sideChats.createSideChat({ ...group, participantPersonaIds: ids, maxAutoReplies: 3 });
    const route = `sessions/${sessionId}/messages`;
    const first = await (await api(route + "?sync=true", { content: "@安 @安娜 @语" })).json();
    const [a, b, c] = first.assistantMessages;
    const start = events.length;
    const result = await (await api(route + "/" + b.id + "/revise?sync=true", { action: "regenerate" })).json();
    expect(result.supersededIds).toEqual([b.id, c.id]);
    expect(result.assistantMessages).toHaveLength(1);
    expect(result.assistantMessage.metadata.speakerPersonaId).toBe(ids[1]);
    expect(events[start]).toMatchObject({ type: "messages.superseded", messageIds: [b.id, c.id] });
    expect(events[start + 1]).toMatchObject({ type: "side_chat.relay_started", relayId: result.relayId });
    for (const m of [b, c]) expect(app.db.getMessage(m.id)?.metadata).toMatchObject({ superseded: true, supersededReason: "regenerate" });
    expect(app.db.listMessages(sessionId).map(m => m.id)).toEqual([first.userMessage.id, a.id, result.assistantMessage.id]);
  });

  test("preemption projects the settled interrupted text and the new user with accurate labels and source ids", async () => {
    const { app, group, members, provider } = fixture();
    const { sessionId } = app.sideChats.createSideChat({ ...group, maxAutoReplies: 2 });
    const partial = Promise.withResolvers<void>();
    const original = provider.stream.bind(provider);
    let first = true;
    provider.stream = async function* (req) {
      if (first) {
        first = false;
        yield { type: "delta", text: "没说完" };
        partial.resolve();
        if (!req.signal!.aborted) await new Promise<void>(resolve => req.signal!.addEventListener("abort", () => resolve(), { once: true }));
        req.signal!.throwIfAborted();
      }
      yield* original(req);
    };
    const send = (content: string) => {
      const handle = app.runtime.groups.submitUserTurn({ sessionId, content });
      if ("deduplicated" in handle) throw new Error("unexpected deduplication");
      return handle.completion;
    };
    const old = send("@安");
    await partial.promise;
    const next = send("@安娜 继续");
    expect((await old).relayStatus).toBe("preempted");
    expect((await next).relayStatus).toBe("completed");
    const history = app.db.listMessages(sessionId).slice(0, 3);
    expect(history[1]).toMatchObject({ status: "interrupted", content: "没说完" });
    const expected = "[用户]: @安\n\n[安]: 没说完\n\n[用户]: @安娜 继续";
    expect(provider.requests[0]?.messages[0]?.content).toBe(expected);
    const projected = projectHistory(history, members.slice(0, 2), members[1]!.id, "", false);
    expect(projected[0]).toMatchObject({ content: expected, sourceMessageIds: history.map(m => m.id) });
    history[1]!.content = " ";
    expect(projectHistory(history, members, members[1]!.id, "", false)[0]?.sourceMessageIds).toHaveLength(2);
  });

  test("director accepts fenced JSON and natural mentions outrank LRU without repeating the speaker", async () => {
    const { app, group, provider, members, api } = fixture();
    const ids = members.slice(0, 3).map(m => m.id);
    for (const directorMode of ["deterministic", "auto"] as const) {
      provider.directors = ["bad json", "invalid"];
      const { sessionId } = app.sideChats.createSideChat({ ...group, participantPersonaIds: ids, directorMode, maxAutoReplies: 2 });
      const reply = await (await api(`sessions/${sessionId}/messages?sync=true`, { content: "想听安娜和语的看法" })).json();
      expect(reply.assistantMessages[0].metadata.speakerPersonaId).toBe(ids[1]);
      expect(reply.assistantMessages[1].metadata.speakerPersonaId).toBe(ids[2]);
    }
    const { sessionId } = app.sideChats.createSideChat({ ...group, directorMode: "auto" });
    provider.directors = ["```json\n" + JSON.stringify({ action: "speak", personaId: ids[1] }) + "\n```", '```\n{"action":"stop"}\n```'];
    const result = await app.runtime.groups.continue(sessionId).completion;
    expect(result.relayStatus).toBe("director_stop");
    expect(result.assistantMessage?.metadata.speakerPersonaId).toBe(ids[1]);
  });

  test("queued abort, preemption, idempotency and expectedRelayId preserve exactly one terminal event", async () => {
    const { app, events, group } = fixture();
    const id = app.sideChats.createSideChat(group).sessionId;
    const relays = app.runtime.groups;
    const a = relays.continue(id, 10, "same");
    expect(relays.active(id)).toMatchObject({ phase: "queued", maxBatons: 6 });
    expect(relays.continue(id, 1, "same").relayId).toBe(a.relayId);
    expect(() => relays.continue(id)).toThrow();
    const input = { sessionId: id, content: "new", clientMutationId: "v1" };
    const b = relays.submitUserTurn(input);
    if ("deduplicated" in b) throw new Error("unexpected deduplication");
    expect(relays.submitUserTurn(input)).toHaveProperty("deduplicated");
    expect(relays.active(id)?.relayId).toBe(b.relayId);
    const c = relays.submitUserTurn({ ...input, clientMutationId: "v2" });
    if ("deduplicated" in c) throw new Error("unexpected deduplication");
    expect(app.runtime.abortSession(id, b.relayId)).toBe(false);
    expect(app.runtime.abortSession(id, c.relayId)).toBe(true);
    await Promise.all([a.completion, b.completion, c.completion]);
    const finished = events.filter(e => e.type === "side_chat.relay_finished");
    expect(finished.map(e => e.reason)).toEqual(["preempted", "preempted", "aborted"]);
    expect(finished.map(e => e.relayId)).toEqual([a.relayId, b.relayId, c.relayId]);
    expect(relays.active(id)).toBeUndefined();
  });

  test("director speak, stop, invalid JSON fallback, explicit failure and no-user regeneration", async () => {
    const { app, provider, api, group, members } = fixture();
    const id = app.sideChats.createSideChat({ ...group, directorMode: "auto" }).sessionId;
    const base = `sessions/${id}/`;
    provider.directors = [JSON.stringify({ action: "speak", personaId: members[1]!.id }), '{"action":"stop"}'];
    const result = await (await api(`side-chats/${id}/continue?sync=true`, {})).json();
    expect(result.relayStatus).toBe("director_stop");
    expect(result.assistantMessage.metadata.groupRelay.speakerPersonaId).toBe(members[1]!.id);
    const revised = await (await api(base + "messages/" + result.assistantMessage.id + "/revise?sync=true", { action: "regenerate" })).json();
    expect(revised.assistantMessages).toHaveLength(1);
    expect(app.db.listMessages(id)).toHaveLength(1);
    provider.directors = ["bad JSON", '{"action":"stop"}'];
    const next = await app.runtime.groups.continue(id).completion;
    expect(next.assistantMessage?.metadata.groupRelay?.speakerPersonaId).toBe(members[0]!.id);
    provider.fail = true;
    expect((await app.runtime.groups.continue(id).completion).relayStatus).toBe("error");
    const pending = app.runtime.groups.continue(id);
    const removed = app.sideChats.deleteSideChat(id);
    expect(() => app.runtime.groups.continue(id)).toThrow();
    await removed;
    expect((await pending.completion).relayStatus).toBe("aborted");
    expect(app.db.getSession(id)).toBeNull();
  });

  test("active director and generator can be interrupted via real routes", async () => {
    const { api, app, group, provider, events } = fixture();
    const id = app.sideChats.createSideChat({ ...group, directorMode: "auto" }).sessionId;
    const base = `sessions/${id}/`;
    provider.wait = true;
    const first = await (await api(base + "messages", { content: "hi" }, "POST", true, "m1")).json();
    const repeat = await (await api(base + "messages", { content: "hi" }, "POST", true, "m1")).json();
    expect(repeat.deduplicated).toBe(true);
    const snapshot = await (await api(base + "messages")).json();
    expect(snapshot.activeRelay).toMatchObject({ phase: "directing", relayId: first.relayId });
    expect(snapshot.eventEpoch).toBe(app.runtime.getEventEpoch());
    const second = await (await api(base + "steer", { content: "@安" })).json();
    await Bun.sleep(5);
    expect(app.runtime.groups.active(id)?.phase).toBe("generating");
    expect((await (await api(base + "abort", { expectedRelayId: first.relayId })).json()).aborted).toBe(false);
    await api(base + "abort", { expectedRelayId: second.relayId });
    await app.runtime.waitForSessionIdle(id);
    expect(events.filter(e => e.type === "side_chat.relay_finished").map(e => e.reason)).toEqual(["preempted", "aborted"]);
  });
});

describe("Side Chat 2.0 — HTTP transport and restore", () => {
  test("authority validation happens before URL parsing and enforces literal numeric addresses", () => {
    expect(normalizeLoopbackBaseUrl("http://localhost:11434/v1/").baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(normalizeLoopbackBaseUrl("http://[::1]:80").resolvedHost).toBe("::1");
    for (const host of ["127.1", "127.0.0.2", "127.00.00.1", "0177.0.0.1", "0x7f000001", "2130706433",
      "[::1%25zone]", "[::ffff:127.0.0.1]", "x@localhost", "127.0.0.1@localhost", "localhost.", "localhost\\@localhost"]) {
      expect(() => normalizeLoopbackBaseUrl(`http://${host}:80`)).toThrow();
    }
    for (const suffix of ["", ":0", ":65536", ":80?query", ":80/#x", ":80/../v1"]) {
      expect(() => normalizeLoopbackBaseUrl("http://localhost" + suffix)).toThrow();
    }
  });

  test("UI HTTP and WS authentication uses the actual peer and rejects proxy headers", () => {
    for (const endpoint of ["/api/side-chats", "/api/rail/prefs", "/ws?capabilities=side_chat_v2"]) {
      const url = new URL(endpoint, "http://localhost");
      const req = new Request(url, { headers: { ...v2, Origin: "http://localhost" } });
      expect(isAuthorized(req, url, undefined, "10.0.0.1")).toBe(false);
      expect(isAuthorized(req, url, undefined, undefined)).toBe(false);
      expect(isAuthorized(req, url, undefined, "::ffff:127.0.0.1")).toBe(true);
      req.headers.set("X-Forwarded-For", "127.0.0.1");
      expect(isAuthorized(req, url, undefined, "::1")).toBe(false);
      req.headers.set("Authorization", "Bearer valid");
      expect(isAuthorized(req, url, "valid", "10.0.0.1")).toBe(true);
    }
  });

  test("director has one attempt across providers including compatibility downgrade, other requests still retry", async () => {
    for (const Provider of [OpenAIChatCompletionsProvider, OpenAIResponsesProvider, AnthropicMessagesProvider]) {
      let calls = 0, status = 503;
      const fetchImpl = (async (_input: string | URL | Request) => { calls++; return new Response("unsupported prompt_cache_key stream_options", { status }); }) as typeof fetch;
      const provider = new Provider({ apiKey: "test", model: "gpt-5", fetchImpl, maxRetries: 1, retryBaseDelayMs: 1 });
      const invoke = (lane: string) => provider.stream({ promptCacheKey: "s:" + lane, instructions: "", messages: [], maxOutputTokens: 128 }).next();
      await Promise.allSettled([invoke("group:director"), invoke("turn")]);
      expect(calls).toBe(3);
      status = 400;
      await expect(invoke("group:director")).rejects.toThrow();
      expect(calls).toBe(4);
    }
    let authorization: string | null = "unexpected";
    const provider = new OpenAIChatCompletionsProvider({ model: "test", fetchImpl: (async (_url, init) => {
      authorization = new Headers(init?.headers).get("Authorization");
      return new Response(frame);
    }) as typeof fetch });
    for await (const chunk of provider.stream({ instructions: "", messages: [], maxOutputTokens: 32 })) expect(chunk.type).not.toBe("tool_call");
    expect(authorization).toBeNull();
  });

  test("8s directing deadline falls back exactly once without retry", async () => {
    const { app, group, provider } = fixture();
    const id = app.sideChats.createSideChat({ ...group, directorMode: "auto" }).sessionId;
    const original = provider.stream.bind(provider);
    let attempts = 0;
    provider.stream = async function* (req) {
      if (req.promptCacheKey?.endsWith(":group:director")) {
        attempts++;
        await new Promise<void>(resolve => req.signal!.addEventListener("abort", () => resolve(), { once: true }));
        req.signal!.throwIfAborted();
      }
      yield* original(req);
    };
    app.db.insertMessage({ sessionId: id, role: "user", status: "committed", content: "请安娜说说" });
    const t = Date.now();
    const result = await app.runtime.groups.continue(id, 1).completion;
    expect(result.assistantMessage?.metadata.speakerPersonaId).toBe(group.participantPersonaIds[1]);
    expect(Date.now() - t).toBeGreaterThanOrEqual(7900);
    expect(attempts).toBe(1);
    expect(result.relayStatus).toBe("completed");
    expect(result.assistantMessages).toHaveLength(1);
  }, 12_000);

  test("manifest/SQLite-only restore drain relays and reset epoch, old manifests preserve cards", async () => {
    const { app, group, dir, members, api } = fixture();
    const id = app.sideChats.createSideChat(group).sessionId;
    const updated = app.sideChats.personas.save({ avatar: "🌲", color: "#123456", tagline: "你好" }, members[0]!.id);
    const snapshot = app.forgetAndBackup.createManifestBackup("side");
    const sqlite = app.backupService.createBackup("side");
    const manifest = JSON.parse(fs.readFileSync(snapshot.manifestPath, "utf8"));
    expect(manifest.hasPersonasDir).toBe(true);
    const src = path.join(snapshot.snapshotDir, "personas");
    fs.writeFileSync(path.join(src, "unlisted.md"), "unlisted");
    app.sideChats.personas.save({ content: "changed" }, members[0]!.id);
    const restore = async (manifest: boolean) => {
      const epoch = app.runtime.getEventEpoch();
      app.runtime.groups.continue(id, 2);
      const response = manifest
        ? await api("backups/manifest/restore", { snapshotDir: snapshot.snapshotDir })
        : await api("backups/restore", { filename: sqlite.filename });
      expect(response.status).toBe(200);
      expect(app.runtime.groups.active(id)).toBeUndefined();
      expect(app.runtime.getEventEpoch()).not.toBe(epoch);
      expect(app.runtime.getEventsSince(0, epoch).gapReason).toBe("process_restarted");
      expect(app.runtime.getEventsSince(0).events.every(e => e.type === "system.status")).toBe(true);
    };
    await restore(true);
    expect(app.sideChats.personas.get(updated.id)).toEqual(updated);
    expect(fs.existsSync(path.join(dir, "personas/unlisted.md"))).toBe(false);
    delete manifest.hasPersonasDir;
    manifest.files = manifest.files.filter((f: { relPath: string }) => !f.relPath.startsWith("personas/"));
    fs.writeFileSync(snapshot.manifestPath, JSON.stringify(manifest));
    const extra = app.sideChats.personas.save({ name: "Extra", content: "hello" });
    await restore(true);
    expect(app.sideChats.personas.get(extra.id)).toEqual(extra);
    await restore(false);
    app.sideChats.personas.delete(members[0]!.id, true);
    expect(app.sideChats.getSideChat(id)?.corrupt).toBe(true);
  });

  test("TCP: hostile proxies receive no requests, local HTTP discovery, inference and redirects", async () => {
    const { app } = fixture();
    let proxied = 0;
    const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { proxied++; return new Response("unexpected", { status: 500 }); } });
    cleanups.push(() => proxy.stop(true));
    const keys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap(k => [k, k.toLowerCase()]);
    const previous = new Map(keys.map(k => [k, process.env[k]]));
    cleanups.push(() => { for (const [k, v] of previous) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
    for (const key of keys) process.env[key] = key.toLowerCase() === "no_proxy" ? "" : `http://127.0.0.1:${proxy.port}`;
    const credentials = spyOn(app.credBroker, "getProviderApiKey");
    let redirect = false;
    for (const host of ["127.0.0.1", "::1"]) {
      const local = Bun.serve({ hostname: host, port: 0, fetch(req) {
        if (redirect) return Response.redirect(proxy.url, 302);
        if (req.headers.has("Authorization")) return new Response(null, { status: 401 });
        if (req.method === "POST") return new Response(frame);
        return Response.json({ data: [{ id: "model" }], models: [{ name: "ollama" }] });
      } });
      cleanups.push(() => local.stop(true));
      const url = `http://${host === "::1" ? "[::1]" : "localhost"}:${local.port}`;
      redirect = false;
      expect(await discoverLocalModels(url, "ollama")).toEqual(["ollama"]);
      expect(await discoverLocalModels(url, "mlx")).toEqual(["model"]);
      expect(credentials).not.toHaveBeenCalled();
      const preset = app.sideChats.presets.save({ baseUrl: url, label: "model", model: "model", runtime: "mlx" });
      const side = app.sideChats.createSideChat({ privacyMode: "local_only", presetId: preset.presetId });
      const result = await app.runtime.sendMessage({ sessionId: side.sessionId, content: canary }).completion;
      expect(result.assistantMessage.content).toBe("hello");
      redirect = true;
      await expect(loopbackFetch(url + "/v1/models")).rejects.toThrow("redirect");
      expect(proxied).toBe(0);
    }
  });
});


test("real UI routing checks requestIP and filters socket replay, broadcast and deletion", async () => {
  const { app, local } = fixture();
  type Socket = { data: unknown; send: (s: string) => void; close: () => void };
  type Server = { requestIP: () => { address: string }; upgrade: (req: Request, options: { data: unknown }) => boolean };
  type Callbacks = { fetch: (req: Request, server: Server) => Promise<Response | undefined>; websocket: { open: (ws: Socket) => void } };
  let callbacks!: Callbacks;
  const listen = spyOn(Bun, "serve").mockImplementation(((config: Callbacks) => {
    callbacks = config;
    return { hostname: "127.0.0.1", port: 1, stop() {} };
  }) as unknown as typeof Bun.serve);
  const server = createAssistantServer({ host: "127.0.0.1", port: 0, deps: app as unknown as ApiRouterDeps });
  listen.mockRestore();
  cleanups.push(() => server.stop());
  const connect = async (route: string, address: string, messages: string[]) => {
    return callbacks.fetch(new Request("http://localhost/" + route), {
      requestIP: () => ({ address }),
      upgrade(_, { data }) {
        callbacks.websocket.open({ data, send: s => messages.push(s), close() {} });
        return true;
      },
    });
  };
  for (const url of ["api/rail/prefs", "api/side-chats", "ws?capabilities=side_chat_v2"]) {
    expect((await connect(url, "192.168.1.9", []))?.status).toBe(401);
  }
  const old: string[] = [], modern: string[] = [];
  const id = app.sideChats.createSideChat(local).sessionId;
  await connect("ws?afterEventSeq=0", "127.0.0.1", old);
  await connect("ws?afterEventSeq=0&capabilities=side_chat_v2", "127.0.0.1", modern);
  expect(modern.join()).toContain(id);
  app.sideChats.patchSideChat(id, { topic: canary });
  await app.sideChats.deleteSideChat(id);
  expect(old.join()).not.toContain(id);
  expect(old.join()).not.toContain(canary);
  expect(modern.join()).toContain(canary);
  expect(modern.join()).toContain("side_chat.deleted");
  for (const capable of [false, true]) {
    const replay: string[] = [];
    await connect("ws?afterEventSeq=0" + (capable ? "&capabilities=side_chat_v2" : ""), "127.0.0.1", replay);
    expect(replay.join().includes(id)).toBe(capable);
    expect(replay.join().includes("side_chat.deleted")).toBe(capable);
  }

  const activity: RuntimeEvent[] = [];
  app.runtime.subscribe(event => activity.push(event));
  const start = modern.length;
  const tool = { sessionId: app.db.getOrCreatePrimaryBotSession().id, messageId: "msg", callId: "call", toolName: "demo", summary: "demo" };
  app.runtime.emit({ type: "tool.started", ...tool });
  app.runtime.emit({ type: "tool.completed", ...tool, status: "completed" });
  const wire = modern.slice(start).map(s => JSON.parse(s) as RuntimeEvent);
  expect(wire).toHaveLength(2);
  expect(wire.map(({ eventSeq, emittedAt, originDeviceId, ...raw }) => raw)).toEqual(activity);
  expect(app.runtime.getEventsSince(wire[0]!.eventSeq! - 1, null, { normalOnly: true }).events).toEqual(wire);
});

test("offline local director terminates without cloud calls, LRU or retry", async () => {
  const { app, api, group, local, provider } = fixture();
  const id = app.sideChats.createSideChat({ ...group, ...local, directorMode: "auto" }).sessionId;
  const spy = spyOn(http, "request").mockImplementation(() => { throw Object.assign(new Error(canary), { code: "ECONNREFUSED" }); });
  cleanups.push(() => spy.mockRestore());
  const secrets = spyOn(app.credBroker, "getManagedSecret");
  const result = await (await api("side-chats/" + id + "/continue?sync=true", {})).json();
  expect(result.relayStatus).toBe("error");
  expect(result.assistantMessages).toHaveLength(0);
  expect(provider.requests).toHaveLength(0);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(secrets).not.toHaveBeenCalled();
  expect(app.db.listTurnTraces(1, id)[0]).toMatchObject({ queryPreview: null, outcomeSignal: "error", costUsd: 0 });
  expect(JSON.stringify(result)).not.toContain(canary);
});

test("startup interrupts an orphaned streaming baton and never replays a previous epoch", () => {
  const { app, dir, group } = fixture();
  const id = app.sideChats.createSideChat(group).sessionId;
  const epoch = app.runtime.getEventEpoch();
  const message = app.db.insertMessage({ sessionId: id, role: "assistant", status: "streaming", content: "partial",
    metadata: { groupRelay: { relayId: "orphan", speakerPersonaId: group.participantPersonaIds[0], batonIndex: 0, maxBatons: 2, isBudgetLastBaton: false } } });
  app.shutdown();
  const next = bootstrapAssistant(loadConfig(["--data-dir", dir, "--provider", "mock"]), {
    disableBackgroundTimers: true, disableHttpServer: true,
  });
  cleanups.push(() => next.shutdown());
  expect(next.db.getMessage(message.id)?.status).toBe("interrupted");
  expect(next.runtime.getEventsSince(0, epoch)).toMatchObject({ gapReason: "process_restarted", events: [] });
  expect(next.runtime.groups.active(id)).toBeUndefined();
});
