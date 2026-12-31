import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { PassThrough, Readable } from "node:stream";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { SYNC_DOMAIN_POLICY, type ModelProvider, type ModelProviderRequest } from "../src/types.ts";
import { resolveSideChatCapabilities } from "../src/agent/cognition/side_chat_policy.ts";
import { LiveSlotDescriptorRegistry, referencedPersonas } from "../src/agent/execution/side_chat_model.ts";
import type { ImageFetch } from "../src/agent/execution/local_image_service.ts";
import { stateSource } from "../src/agent/execution/side_chat_state_prompt.ts";
import { emptyScene, SideChatStateCorruptError, SideChatStateStore, SideChatStateUnavailableError,
  type SideChatStateEvent } from "../src/agent/execution/side_chat_state_store.ts";
import { handleApiRequest, type ApiRouterDeps } from "../src/agent/server/routes.ts";
import { isSensitiveLocalPath } from "../src/agent/tools/local_paths.ts";
import { retryOptions } from "../src/agent/providers/http_retry.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
const secret = "sk-" + "z".repeat(32);
const location = "湖心亭";
const scene = { location, timeAtmosphere: "午后雨声", ongoingActivity: "共读", characterStates: { 甲: "穿白衬衣，手持书卷" } };
const output = (text: string, refs = ["u1", "a1"]) => JSON.stringify({ scene, newEvents: [{ text, refs }] });
const lanReply = (body: string) => Response.json({ choices: [{ message: { content: body } }] });

function fixture(fetch?: ImageFetch, mock = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-state-"));
  const requests: ModelProviderRequest[] = [];
  const model = { text: output("约好明天见") };
  const provider: ModelProvider = {
    name: "openai", model: "gpt-4.1", isMock: mock,
    async *stream(req) {
      requests.push(req);
      const text = req.promptCacheKey?.endsWith(":side_chat_state") ? model.text : "说好了。";
      yield { type: "completed", text, usage: { inputTokens: 4, cachedTokens: 0, outputTokens: 4, estimatedCostUsd: 0 }, finishReason: "stop" };
    },
  };
  const app = bootstrapAssistant(loadConfig(["--provider", "mock", "--data-dir", dir]), {
    disableHttpServer: true, disableBackgroundTimers: true, provider, localImageFetch: fetch,
  });
  cleanup.push(() => { app.shutdown(); fs.rmSync(dir, { force: true, recursive: true }); });
  LiveSlotDescriptorRegistry.register(app.gateway, "companion", { protocol: "openai_responses", baseUrl: "https://api.openai.com/v1" });
  const { sideChatState: service, db, sideChats } = app;
  const { store } = service;
  const person = (name: string) => sideChats.personas.save({ name, content: "扮演" + name }).id;
  const a = person("甲"), b = person("乙"), c = person("丙");
  const preset = sideChats.presets.save({ label: "9B", baseUrl: "http://localhost:1234", model: "9B", runtime: "mlx" });
  const chat = (ids: string[], local = false) => sideChats.createSideChat({
    ...(ids.length === 1 ? { mode: "chat_only", personaId: ids[0] } : {
      mode: "group_chat", participantPersonaIds: ids, directorMode: "deterministic", maxAutoReplies: 2,
    }),
    ...(local && { privacyMode: "local_only", presetId: preset.presetId }),
  }).sessionId;
  const source = (id: string) => stateSource(db.getSession(id))!;
  const turn = (sessionId: string, content: string, reply = "好", restricted = false) => {
    const src = source(sessionId);
    const user = db.insertMessage({ sessionId, role: "user", status: "committed", content,
      dataClass: restricted || src.privacyMode === "local_only" ? "restricted" : "personal" });
    const assistant = db.insertMessage({ sessionId, role: "assistant", status: "committed", content: reply,
      metadata: { speakerPersonaId: src.participantPersonaIds[0] } });
    return [user.id, assistant.id] as [string, string];
  };
  function seed(id: string, text: string, secret = false) {
    const src = source(id);
    const doc = store.registerSession(src);
    const refs = turn(id, text);
    const event = { id: crypto.randomUUID(), refs, batchRange: refs, text, secret };
    const input = { sessionId: id, domain: src.privacyMode, expectedGeneration: doc.generation,
      expectedCursorId: doc.cursorMessageId, expectedBindingScope: doc.bindingScope, nextCursorId: refs[1],
      scene, newEvents: [event], validateBeforeCommit: () => true };
    expect(store.commitUpdate(input).committed).toBe(true);
    return input;
  }
  function prompt(id: string, personaId: string, windowTokens = 8192) {
    const session = db.getSession(id)!;
    const spec = resolveSideChatCapabilities(session).spec!;
    return service.readStateForPrompt({ session, spec, personaId, windowTokens, baseInstructionTokens: 100,
      maxOutputTokens: 1024, reservedHistoryTokens: 512 });
  }
  function api(id: string, method = "GET", etag?: string, v2 = true) {
    const url = new URL("http://localhost/api/side-chats/" + id + "/state");
    const headers = new Headers();
    if (etag) headers.set("If-Match", etag);
    if (v2) headers.set("X-Alcor-Capabilities", "side_chat_v2");
    return handleApiRequest(new Request(url, { method, headers }), url, app as unknown as ApiRouterDeps);
  }
  const file = (id: string) => path.join(fs.realpathSync(dir), "side_chat_states", resolveSideChatCapabilities(db.getSession(id)).spec!.privacyMode, id + ".md");
  return { app, dir, requests, model, chat, a, b, c, source, turn, seed, prompt, api, file, service, store };
}

test("atomic 0600 state, compaction, concurrency fences and credential rejection", () => {
  const { chat, a, store, seed, file } = fixture();
  const id = chat([a]);
  const input = seed(id, "开场");
  const target = file(id);
  const folder = path.dirname(target);
  expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.dirname(folder)).mode & 0o777).toBe(0o700);
  expect(fs.readFileSync(path.join(folder, "../.gitignore"), "utf8").trim()).toBe("*");
  expect(fs.readFileSync(target, "utf8")).toContain("```json");
  expect(store.commitUpdate(input).committed).toBe(false);
  const next = { ...input, expectedCursorId: input.nextCursorId, nextCursorId: "new" };
  expect(store.commitUpdate({ ...next, expectedGeneration: "stale" }).committed).toBe(false);
  expect(store.commitUpdate({ ...next, expectedBindingScope: "wrong" }).committed).toBe(false);
  expect(store.commitUpdate({ ...next, validateBeforeCommit: () => false }).committed).toBe(false);
  expect(() => store.commitUpdate({ ...next, scene: { ...scene, location: secret } })).toThrow(SideChatStateCorruptError);
  expect(fs.readFileSync(target, "utf8")).not.toContain(secret);
  const events: SideChatStateEvent[] = Array.from({ length: 26 }, (_, i) => ({ ...input.newEvents[0]!, id: "event" + i, text: "事件" + i }));
  const inode = fs.statSync(target).ino;
  expect(store.commitUpdate({ ...next, newEvents: events }).committed).toBe(true);
  expect(fs.statSync(target).ino).not.toBe(inode);
  expect(fs.readdirSync(folder)).toEqual([id + ".md"]);
  const doc = store.read("standard", id)!;
  expect(doc.events.length).toBe(24);
  expect(doc.summary).toContain("开场；事件0；事件1");
});

test("unsafe paths, linked documents, domain swaps, oversized and corrupt files fail closed per session", () => {
  const { chat, a, store, seed, file } = fixture();
  const id = chat([a]), other = chat([a]);
  seed(id, "甲的剧情");
  seed(other, "另一场");
  const target = file(id);
  const raw = fs.readFileSync(target, "utf8");
  expect(() => store.read("standard", "../evil")).toThrow();
  expect(() => store.listForPersona("standard", "../evil")).toThrow();
  fs.unlinkSync(target);
  fs.symlinkSync(file(other), target);
  expect(() => store.read("standard", id)).toThrow(SideChatStateCorruptError);
  expect(store.listForPersona("standard", a).map(d => d.sessionId)).toEqual([other]);
  fs.unlinkSync(target);
  fs.linkSync(file(other), target);
  expect(() => store.read("standard", id)).toThrow();
  fs.unlinkSync(target);
  for (const bad of ["malformed", raw.replace("standard", "local_only"), raw.replace(location, secret), "x".repeat(65537)]) {
    fs.writeFileSync(target, bad);
    expect(() => store.read("standard", id)).toThrow(SideChatStateCorruptError);
  }
  expect(store.read("standard", other)?.events[0]?.text).toBe("另一场");
});

test("incremental private chat, secrecy, invalid refs, restricted/credential/control filtering and retry lane", async () => {
  const { app, chat, a, model, requests, turn, store, service } = fixture();
  const id = chat([a]);
  await app.runtime.sendMessage({ sessionId: id, content: "帮我保密，周末去看海" }).completion;
  turn(id, "RESTRICTED", "POISONED_REPLY", true);
  turn(id, secret, "CREDENTIAL_REPLY");
  turn(id, "[系统通知：CONTROL]");
  const last = turn(id, "喝茶吗");
  model.text = "<think>推理</think>\n```json\n" + JSON.stringify({ scene, newEvents: [
    { text: "看海", refs: ["a1"] }, { text: "喝茶", refs: ["u2", "a2"] }, { text: "不存在", refs: ["u55"] }, { text: secret, refs: ["a1"] },
  ] }) + "\n```";
  expect(await service.tick()).toBe(false);
  expect(await service.tick(Date.now() + 4000)).toBe(true);
  const request = requests.at(-1)!;
  expect(request.promptCacheKey).toEndWith(":side_chat_state");
  const body = request.messages[0]!.content;
  expect(body).toContain("去看海");
  expect(body).toContain("u2 用户：喝茶吗");
  for (const text of ["RESTRICTED", "POISONED_REPLY", secret, "CREDENTIAL_REPLY", "CONTROL"]) expect(body).not.toContain(text);
  const doc = store.read("standard", id)!;
  expect(doc.scene).toEqual(scene);
  expect(doc.events.map(e => [e.text, e.secret])).toEqual([["看海", true], ["喝茶", undefined]]);
  expect(doc.events[1]?.refs).toEqual(last);
  expect(doc.cursorMessageId).toBe(last[1]);
  const count = requests.length;
  expect(await service.flushSession(id)).toBe(false);
  expect(requests).toHaveLength(count);
  turn(id, "新的一天");
  model.text = "bad json";
  expect(await service.flushSession(id)).toBe(false);
  expect(store.read("standard", id)?.cursorMessageId).toBe(last[1]);
  model.text = output("见面");
  expect(await service.flushSession(id)).toBe(true);
  expect(requests.at(-1)!.messages[0]!.content).toContain(location);
  expect(requests.at(-1)!.messages[0]!.content).not.toContain("喝茶吗");
  expect(retryOptions({ maxRetries: 3 }, request).maxRetries).toBe(0);
});

test("relay completion schedules one extraction with named m aliases, isolated baton injection and disabled cross-session reads", async () => {
  const { app, a, b, chat, seed, service, requests, model, store } = fixture();
  const id = chat([a, b]), direct = chat([a]);
  seed(direct, "只有甲知道", true);
  const relay = app.runtime.groups.submitUserTurn({ sessionId: id, content: "一起读书" });
  if ("completion" in relay) await relay.completion;
  model.text = output("一起读书", ["u1", "m1", "m2"]);
  expect(await service.tick(Date.now() + 5000)).toBe(true);
  const last = requests.at(-1)!.messages[0]!.content;
  expect(last).toContain("m1 甲");
  expect(last).toContain("m2 乙");
  expect(last).not.toContain("只有甲知道");
  expect(store.read("standard", id)?.events[0]?.refs).toHaveLength(3);
  const session = app.db.getSession(id)!;
  const spec = resolveSideChatCapabilities(session).spec!;
  const stage = { session, spec, history: app.db.listMessages(id), members: referencedPersonas(app.db, spec) };
  const baton = (speakerPersonaId: string) => ({ relayId: "r", speakerPersonaId, batonIndex: 0, maxBatons: 2, isBudgetLastBaton: false });
  const signal = new AbortController().signal;
  expect(app.runtime.batonRequest(stage, signal, "t", baton(a)).instructions).toContain("只有甲知道");
  expect(app.runtime.batonRequest(stage, signal, "t", baton(b)).instructions).not.toContain("只有甲知道");
  expect(app.runtime.batonRequest(stage, signal, "t", "director").instructions).not.toContain(location);
  app.sideChats.patchSideChat(id, { allowCrossSessionPersonaMemory: false, expectedAllowCrossSessionPersonaMemory: true });
  expect(app.runtime.batonRequest(stage, signal, "t", baton(a)).instructions).not.toContain("只有甲知道");
});

test("DB authorization precedes file open for each speaker, membership, domain, binding, live refs and budgets", () => {
  const { app, a, b, c, chat, seed, prompt, store, file } = fixture();
  const aa = chat([a]), bb = chat([b]), ab = chat([a, b]), bc = chat([b, c]), local = chat([a], true);
  seed(aa, "A_PRIVATE", true);
  seed(bb, "B_PRIVATE");
  const group = seed(ab, "AB_SHARED");
  seed(bc, "BC_SHARED");
  seed(local, "LOCAL_PRIVATE");
  const opened = spyOn(fs, "openSync");
  cleanup.push(() => opened.mockRestore());
  const paths = () => opened.mock.calls.map(call => String(call[0])).filter(p => p.endsWith(".md"));
  const direct = prompt(aa, a);
  expect(direct).toContain("【当前对话场景与剧情状态】");
  expect(direct).toContain("【你参与过的群聊经历】");
  expect(direct).toContain("AB_SHARED");
  expect(direct).toContain("A_PRIVATE");
  for (const id of [bb, bc, local]) expect(paths()).not.toContain(file(id));
  expect(paths()).toContain(file(aa));
  expect(paths()).toContain(file(ab));
  app.sideChats.patchSideChat(aa, { allowCrossSessionPersonaMemory: false, expectedAllowCrossSessionPersonaMemory: true });
  opened.mockClear();
  expect(prompt(aa, a)).toContain("A_PRIVATE");
  expect(paths()).toEqual([file(aa)]);
  app.sideChats.patchSideChat(aa, { allowCrossSessionPersonaMemory: true, expectedAllowCrossSessionPersonaMemory: false });
  const groupA = prompt(ab, a);
  expect(groupA).toContain("【本群当前场景与已发生的事（在场成员都知道）】");
  expect(groupA).toContain("A_PRIVATE（用户曾嘱咐保密）");
  expect(groupA).toContain("以上私下经历本群其他成员并不知情；是否隐瞒、装傻、暗中默契还是主动提及，完全按你的性格和当下处境自然决定，不要误以为其他人当时也在现场。");
  expect(groupA).not.toMatch(/不得透露|B_PRIVATE|BC_SHARED|LOCAL_PRIVATE/);
  opened.mockClear();
  const groupB = prompt(ab, b);
  expect(groupB).toContain("B_PRIVATE");
  expect(groupB).toContain("AB_SHARED");
  expect(groupB).toContain("BC_SHARED");
  expect(groupB).not.toContain("A_PRIVATE");
  expect(paths()).not.toContain(file(aa));
  expect(prompt(aa, b)).toBe("");
  expect(prompt(local, a)).not.toContain("A_PRIVATE");
  expect(prompt(ab, a, 1300)).toBe("");
  app.sideChats.patchSideChat(ab, { allowCrossSessionPersonaMemory: false, expectedAllowCrossSessionPersonaMemory: true });
  opened.mockClear();
  expect(prompt(ab, a)).not.toContain("A_PRIVATE");
  expect(paths()).toEqual([file(ab)]);
  app.db.updateSessionStatus(ab, "paused");
  opened.mockClear();
  expect(prompt(aa, a)).not.toContain("AB_SHARED");
  expect(paths()).not.toContain(file(ab));
  app.db.updateSessionStatus(ab, "active");
  app.db.updateMessage(group.newEvents[0]!.refs[0]!, { metadata: { superseded: true } });
  expect(prompt(aa, a)).not.toContain("AB_SHARED");
  expect(store.listForPersona("standard", a)).toHaveLength(2);
  const session = app.db.getSession(aa)!;
  const payload = JSON.parse(session.taskSpecJson!);
  payload.sideChat.modelBinding.normalizedBaseUrl = "https://other.example/v1";
  app.db.updateSessionTaskSpec(aa, JSON.stringify(payload));
  app.sideChats.patchSideChat(ab, { allowCrossSessionPersonaMemory: true, expectedAllowCrossSessionPersonaMemory: false });
  opened.mockClear();
  expect(prompt(ab, a)).not.toContain("A_PRIVATE");
  expect(paths()).not.toContain(file(aa));
});

test("local-only prefers LAN, falls back on bad JSON, disabled and offline to the bound loopback preset without cloud calls", async () => {
  const lan: RequestInit[] = [];
  let mode = "success";
  const { app, chat, a, turn, service, store, requests } = fixture(async (url, init) => {
    expect(url).toBe("http://192.168.1.2:8081/v1/chat/completions");
    lan.push(init);
    if (mode === "offline") throw new Error("offline");
    if (mode === "bad") return lanReply("sorry");
    return lanReply(output("LAN_EVENT"));
  });
  const id = chat([a], true);
  app.localImageService.updateSettings({ enabled: true, promptLlmUrl: "http://192.168.1.2:8081/v1/chat/completions" });
  expect(() => app.localImageService.updateSettings({ promptLlmUrl: "http://external.example/v1/chat/completions" })).toThrow();
  const calls: http.RequestOptions[] = [];
  const spy = spyOn(http, "request").mockImplementation(((opts: http.RequestOptions, cb: (res: Readable) => void) => {
    calls.push(opts);
    const req = new PassThrough();
    req.resume();
    req.on("finish", () => {
      const packet = { choices: [{ delta: { content: output("MAC_EVENT") }, finish_reason: "stop" }] };
      cb(Object.assign(Readable.from([Buffer.from("data: " + JSON.stringify(packet) + "\n\ndata: [DONE]\n\n")]),
        { statusCode: 200, headers: {} }));
    });
    return Object.assign(req, { setTimeout: () => req });
  }) as unknown as typeof http.request);
  cleanup.push(() => spy.mockRestore());
  turn(id, "LAN_PRIVATE");
  expect(await service.flushSession(id)).toBe(true);
  expect(lan).toHaveLength(1);
  expect(lan[0]).toMatchObject({ credentials: "omit", redirect: "manual", method: "POST" });
  expect(JSON.parse(String(lan[0]!.body)).temperature).toBe(0.1);
  expect(calls).toHaveLength(0);
  expect(store.read("local_only", id)?.events[0]?.text).toBe("LAN_EVENT");
  for (mode of ["bad", "offline", "disabled"]) {
    if (mode === "disabled") app.localImageService.updateSettings({ enabled: false });
    turn(id, "MAC_PRIVATE_" + mode);
    expect(await service.flushSession(id)).toBe(true);
    expect(store.read("local_only", id)?.events.at(-1)?.text).toBe("MAC_EVENT");
  }
  expect(lan).toHaveLength(3);
  expect(calls).toHaveLength(3);
  for (const opts of calls) expect(opts.host ?? opts.hostname).toBe("127.0.0.1");
  expect(requests).toHaveLength(0);
  expect(store.read("standard", id)).toBeNull();
});

test("illustration translation receives only the current scene and recent events", async () => {
  const bodies: string[] = [];
  const { app, a, chat, seed, service } = fixture(async (_, init) => {
    bodies.push(String(init.body));
    return new Response(null, { status: 503 });
  });
  const id = chat([a], true);
  seed(chat([a], true), "OTHER_CHAT");
  const input = seed(id, "抬头看月亮");
  app.localImageService.updateSettings({ enabled: true });
  const context = service.readSceneContextForImage(id)!;
  for (const text of [location, "午后雨声", "穿白衬衣", "抬头看月亮"]) expect(context).toContain(text);
  app.localImageService.scheduleIllustration({ sessionId: id, messageId: input.nextCursorId, sceneZh: "月色", personas: [] });
  await app.localImageService.whenIdle();
  expect(bodies[0]).toContain("CurrentState");
  expect(bodies[0]).toContain("抬头看月亮");
  expect(bodies[0]).not.toContain("OTHER_CHAT");
});

test("supersede rewinds, forget scrubs text and source, session and persona deletion clean both domains", async () => {
  const { app, chat, a, b, seed, store, service, file } = fixture();
  const id = chat([a]);
  const first = seed(id, "第一场");
  const second = seed(id, "第二场");
  const old = store.read("standard", id)!;
  app.runtime.notifyMessagesSupersededSync(id, [second.nextCursorId]);
  const rewound = store.read("standard", id)!;
  expect(rewound.events.map(e => e.text)).toEqual(["第一场"]);
  expect(rewound.cursorMessageId).toBe(first.nextCursorId);
  expect(rewound.generation).not.toBe(old.generation);
  expect(rewound.revision).toBe(old.revision + 1);
  app.runtime.emit({ type: "messages.superseded", sessionId: id, messageIds: [first.newEvents[0]!.refs[0]!] });
  expect(store.read("standard", id)).toMatchObject({ scene: emptyScene(), cursorMessageId: null, summary: "", events: [] });
  seed(id, "FORGET_CANARY");
  app.forgetAndBackup.forget({ matchText: "FORGET_CANARY" });
  expect(fs.readFileSync(file(id), "utf8")).not.toContain("FORGET_CANARY");
  expect(await service.flushSession(id)).toBe(false);
  const last = seed(id, "保留这句");
  service.scrubForForgetSync({ sessionIds: new Set(), messageIds: new Set(), matchTokens: ["湖心亭", "白衬衣"] });
  expect(store.read("standard", id)?.scene).toEqual({ ...scene, location: "", characterStates: {} });
  app.forgetAndBackup.forget({ sourceRef: "message:" + last.nextCursorId });
  expect(store.read("standard", id)?.events).toHaveLength(0);
  app.forgetAndBackup.forget({ sourceRef: "session:" + id });
  expect(store.read("standard", id)).toBeNull();
  const local = chat([a], true), group = chat([a, b]);
  seed(local, "私下");
  seed(group, "群聊");
  await app.sideChats.deleteSideChat(id);
  expect(store.readAcrossDomains(id)).toHaveLength(0);
  const drop = chat([b]);
  seed(drop, "删除");
  await app.sideChats.deleteSideChat(drop);
  expect(store.readAcrossDomains(drop)).toHaveLength(0);
  app.sideChats.personas.delete(a, true);
  expect(store.readAcrossDomains(local)).toHaveLength(0);
  expect(store.read("standard", group)?.participantPersonaIds).toEqual([b]);
  app.sideChats.personas.delete(b, true);
  expect(store.readAcrossDomains(group)).toHaveLength(0);
});

test("restore marker survives post-swap failure, startup clears stale documents and temporary files", () => {
  const { app, a, chat, seed, store, file, service } = fixture();
  const id = chat([a]);
  seed(id, "old");
  service.beginRestore();
  expect(() => store.read("standard", id)).toThrow(SideChatStateUnavailableError);
  service.finishRestore(false);
  expect(store.read("standard", id)?.events).toHaveLength(1);
  service.beginRestore();
  service.markRestoreSwapped();
  service.finishRestore(false);
  service.beginRestore();
  service.finishRestore(false);
  expect(store.isRestoring()).toBe(true);
  const tmp = path.join(path.dirname(file(id)), ".scs-tmp-crash");
  fs.writeFileSync(tmp, "stale");
  const fresh = new SideChatStateStore(app.db);
  expect(fresh.isRestoring()).toBe(false);
  expect(fresh.read("standard", id)).toBeNull();
  expect(fs.existsSync(tmp)).toBe(false);
});

test("main-tool block, sync policy, Python exclusions, T6 manifest exclusion and post-swap purge", () => {
  const { app, chat, a, seed, file, store } = fixture();
  const id = chat([a], true);
  seed(id, "PRIVATE_STATE");
  expect(isSensitiveLocalPath(file(id))).toBe(true);
  expect(SYNC_DOMAIN_POLICY.side_chat_states).toBe("device_local_only");
  const backup = fs.readFileSync(path.resolve(import.meta.dir, "../../pipeline/store/backup.py"), "utf8");
  for (const section of ["DATA_GITIGNORE", "PRIVATE_DATA_EXCLUDES", "PRIVATE_PATH_PREFIXES"]) {
    expect(backup.split(section + " = ")[1]!.split(/\n(?:"""|\))/)[0]).toContain("assistant/side_chat_states/");
  }
  const snap = app.forgetAndBackup.createManifestBackup("rp_state");
  expect(fs.existsSync(path.join(snap.snapshotDir, "side_chat_states"))).toBe(false);
  expect(fs.readFileSync(snap.manifestPath, "utf8")).not.toContain("side_chat_states");
  expect(app.forgetAndBackup.restoreFromManifestBackup(snap.snapshotDir).ok).toBe(true);
  expect(store.read("local_only", id)).toBeNull();
});

test("state HTTP GET/DELETE, optimistic ETag, safe errors, capability and no trace or audit writes", async () => {
  const { app, chat, a, api, seed, file, service } = fixture();
  const id = chat([a], true);
  seed(id, "HTTP_PRIVATE");
  const url = new URL("http://localhost/api/side-chats/capabilities");
  const headers = { "X-Alcor-Capabilities": "side_chat_v2" };
  const caps = await handleApiRequest(new Request(url, { headers }), url, app as unknown as ApiRouterDeps);
  expect(await caps.json()).toMatchObject({ features: { sideChatState: true } });
  const nonPersona = app.sideChats.createSideChat({ mode: "chat_only" }).sessionId;
  const count = () => {
    app.traceStore.flush();
    const db = new Database(app.traceStore.getHealth().sidecarPath, { readonly: true });
    try { return db.query("SELECT count(*) AS count FROM trace_runs").get(); }
    finally { db.close(); }
  };
  const before = count();
  const audit = fs.readFileSync(app.db.auditPath, "utf8");
  expect((await api("not_found")).status).toBe(404);
  expect((await api(nonPersona)).status).toBe(404);
  for (const method of ["GET", "DELETE"]) {
    const denied = await api(id, method, undefined, false);
    expect(denied.status).toBe(426);
    expect(denied.headers.get("Cache-Control")).toBe("no-store");
    expect(denied.headers.get("Vary")).toContain("X-Alcor-Capabilities");
  }
  const response = await api(id);
  expect(response.status).toBe(200);
  const { state } = await response.json() as { state: { versionToken: string; events: SideChatStateEvent[] } };
  const etag = response.headers.get("ETag")!;
  expect(etag).toBe('"' + state.versionToken + '"');
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Vary")).toContain("X-Alcor-Capabilities");
  expect(response.headers.has("X-Trace-Id")).toBe(false);
  expect(response.headers.has("X-Alcor-Trace-Id")).toBe(false);
  expect(state.events[0]?.text).toBe("HTTP_PRIVATE");
  expect((await api(id, "DELETE", '"stale"')).status).toBe(412);
  const cleared = await api(id, "DELETE", etag);
  expect(cleared.status).toBe(200);
  expect(cleared.headers.get("Cache-Control")).toBe("no-store");
  expect(cleared.headers.get("Vary")).toBe(response.headers.get("Vary"));
  const result = await cleared.json() as { cleared: boolean; versionToken: string };
  expect(result.cleared).toBe(true);
  expect(result.versionToken).not.toBe(state.versionToken);
  expect(service.getViewForSession(id)?.state.events).toEqual([]);
  expect((await api(id, "DELETE", etag)).status).toBe(412);
  service.beginRestore();
  expect((await api(id)).status).toBe(503);
  expect((await api(id, "DELETE")).status).toBe(503);
  service.finishRestore(false);
  fs.writeFileSync(file(id), "HTTP_PRIVATE_BAD");
  const bad = await api(id);
  expect(bad.status).toBe(409);
  expect(await bad.text()).not.toContain("HTTP_PRIVATE");
  expect(count()).toEqual(before);
  expect(fs.readFileSync(app.db.auditPath, "utf8")).toBe(audit);
});

test("stale If-Match keeps LAN job alive, valid clear cancels it and prevents late results or replay", async () => {
  const start = Promise.withResolvers<AbortSignal>(), end = Promise.withResolvers<Response>();
  const { app, chat, a, turn, api, service, store } = fixture(async (_, init) => {
    start.resolve(init.signal!);
    return end.promise;
  });
  app.localImageService.updateSettings({ enabled: true });
  const id = chat([a], true);
  turn(id, "尚未提交");
  const job = service.flushSession(id);
  const signal = await start.promise;
  const token = (await api(id)).headers.get("ETag")!;
  expect((await api(id, "DELETE", '"stale"')).status).toBe(412);
  expect(signal.aborted).toBe(false);
  expect((await api(id, "DELETE", token)).status).toBe(200);
  expect(signal.aborted).toBe(true);
  end.resolve(lanReply(output("LATE_RESULT")));
  expect(await job).toBe(false);
  expect(await service.flushSession(id)).toBe(false);
  expect(store.read("local_only", id)?.events).toEqual([]);
});

test("mock cloud providers are skipped by default", async () => {
  const { a, chat, turn, requests, service } = fixture(undefined, true);
  const id = chat([a]);
  turn(id, "跳过");
  expect(await service.flushSession(id)).toBe(false);
  expect(requests).toHaveLength(0);
});

test("a restricted 201st message invalidates its whole turn without starving subsequent turns", async () => {
  const { app, chat, a, service, requests, turn } = fixture();
  const sessionId = chat([a]);
  app.db.raw.transaction(() => {
    turn(sessionId, "POISONED_FIRST");
    for (let i = 3; i <= 201; i++) {
      app.db.insertMessage({ sessionId, role: "assistant", status: "committed", content: "POISONED_" + i,
        dataClass: i === 201 ? "restricted" : "personal" });
    }
    turn(sessionId, "SAFE_FOLLOWUP");
  })();
  expect(await service.flushSession(sessionId)).toBe(true);
  expect(requests[0]!.messages[0]!.content).toContain("SAFE_FOLLOWUP");
  expect(requests[0]!.messages[0]!.content).not.toContain("POISONED");
});

test("forget revokes paraphrases with interior batch evidence and does not replay forgotten sessions", async () => {
  const { app, chat, a, service, turn, store, requests } = fixture();
  const id = chat([a]);
  turn(id, "第一轮");
  const [interior] = turn(id, "未直接引用的原文");
  turn(id, "最后一轮");
  expect(await service.flushSession(id)).toBe(true);
  const event = store.read("standard", id)!.events[0]!;
  expect([...event.refs, ...event.batchRange]).not.toContain(interior);
  app.forgetAndBackup.forget({ sourceRef: "message:" + interior });
  expect(store.read("standard", id)?.events).toEqual([]);
  expect(await service.flushSession(id)).toBe(false);
  app.forgetAndBackup.forget({ sourceRef: "session:" + id });
  expect(await service.flushSession(id)).toBe(false);
  await app.runtime.sendMessage({ sessionId: id, content: "重新开始" }).completion;
  expect(await service.flushSession(id)).toBe(true);
  expect(requests.at(-1)!.messages[0]!.content).toContain("重新开始");
  expect(requests.at(-1)!.messages[0]!.content).not.toContain("未直接引用的原文");
});

test("a local foreground relay aborts an unrelated background Mac extraction", async () => {
  const { app, chat, a, b, service, store, turn, requests } = fixture();
  const id = chat([a], true), foreground = chat([a, b], true);
  const started = Promise.withResolvers<AbortSignal>();
  const spy = spyOn(http, "request").mockImplementation(((opts: http.RequestOptions) => {
    const request = new PassThrough();
    request.resume();
    const signal = opts.signal!;
    signal.addEventListener("abort", () => request.destroy(new Error("preempted")), { once: true });
    started.resolve(signal);
    return Object.assign(request, { setTimeout: () => request });
  }) as unknown as typeof http.request);
  cleanup.push(() => spy.mockRestore());
  turn(id, "后台提取");
  const job = service.flushSession(id);
  const signal = await started.promise;
  expect(signal.aborted).toBe(false);
  app.runtime.emit({ type: "side_chat.relay_started", sessionId: foreground, relayId: "fg", maxBatons: 2 });
  expect(signal.aborted).toBe(true);
  expect(await job).toBe(false);
  expect(store.read("local_only", id)?.cursorMessageId).toBeNull();
  expect(requests).toHaveLength(0);
});

test("4k window fits state, drops it under pressure and preserves the trigger and every later baton", () => {
  const { app, chat, a, b, seed } = fixture();
  const id = chat([a, b], true);
  seed(id, "已发生的事");
  const session = app.db.getSession(id)!;
  const spec = resolveSideChatCapabilities(session).spec!;
  if (spec.modelBinding.kind !== "local_preset") throw new Error("expected local");
  const limited = { ...spec, modelBinding: { ...spec.modelBinding, contextWindowTokens: 4096 } };
  const members = referencedPersonas(app.db, spec);
  const baton = { relayId: "r", speakerPersonaId: a, batonIndex: 1, maxBatons: 2, isBudgetLastBaton: true };
  const history = app.db.listMessages(id);
  const stage = { session, spec: limited, members, history, triggerId: history[0]!.id };
  const build = () => app.runtime.batonRequest(stage, new AbortController().signal, "trace", baton);
  expect(build().instructions).toContain(location);
  history[0]!.content = "x".repeat(10250) + "TRIGGER";
  history[1]!.content = "LAST_BATON";
  const request = build();
  expect(request.instructions).not.toContain(location);
  expect(request.messages.map(m => m.content).join("")).toContain("TRIGGER");
  expect(request.messages.map(m => m.content).join("")).toContain("LAST_BATON");
});

test("reclassified evidence cannot enter a prompt, illustration or later cloud extraction", async () => {
  const { app, chat, a, seed, prompt, turn, requests, service } = fixture();
  const id = chat([a]);
  const initial = seed(id, "NOW_RESTRICTED");
  app.db.updateMessage(initial.nextCursorId, { dataClass: "restricted" });
  turn(id, "下一轮");
  expect(prompt(id, a)).toBe("");
  expect(service.readSceneContextForImage(id)).toBeUndefined();
  expect(await service.flushSession(id)).toBe(false);
  expect(requests).toHaveLength(0);
});
