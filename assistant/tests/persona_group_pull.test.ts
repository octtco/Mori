import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";
import { LiveSlotDescriptorRegistry } from "../src/agent/execution/side_chat_model.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const usage = { inputTokens: 8, cachedTokens: 0, outputTokens: 8, estimatedCostUsd: 0 };
const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function createFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-group-pull-"));
  const provider: ModelProvider & { nextReply: string } = {
    name: "openai",
    model: "gpt-4.1",
    isMock: false,
    nextReply: "收到。",
    async *stream(_req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
      yield { type: "delta", text: provider.nextReply };
      yield { type: "completed", text: provider.nextReply, usage, finishReason: "stop" };
    },
  };
  const app = bootstrapAssistant(
    { ...loadConfig(["--data-dir", dir]), host: "127.0.0.1", port: 0, providerMode: "mock" },
    { provider, disableBackgroundTimers: true, disableHttpServer: true },
  );
  LiveSlotDescriptorRegistry.register(app.gateway, "companion", { protocol: "openai_responses", baseUrl: "https://api.openai.com/v1" });
  cleanup.push(() => {
    app.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const api = (
    route: string,
    options: { method?: string; body?: unknown; caps?: string; idempotencyKey?: string } = {},
  ) => {
    const method = options.method ?? (options.body !== undefined ? "POST" : "GET");
    const headers: Record<string, string> = {};
    if (options.caps !== undefined) {
      if (options.caps) headers["X-Alcor-Capabilities"] = options.caps;
    } else {
      headers["X-Alcor-Capabilities"] = "side_chat_v2, persona_memory";
    }
    if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const url = new URL(`http://127.0.0.1/api/${route}`);
    const req = new Request(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    return handleApiRequest(req, url, {
      db: app.db,
      backupService: app.backupService,
      credBroker: app.credBroker,
      gateway: app.gateway,
      toolGateway: app.toolGateway,
      runtime: app.runtime,
      workSessions: app.workSessions,
      orchestrator: app.orchestrator,
      memoryStore: app.memoryStore,
      identity: app.identity,
      modelSettings: app.modelSettings,
      sideChats: app.sideChats,
      personaMemory: app.personaMemory,
      cognitiveIndex: app.cognitiveIndex,
      feedbackLedger: app.feedbackLedger,
      learningWorker: app.learningWorker,
      recoveryWatchdog: app.recoveryWatchdog,
      forgetAndBackup: app.forgetAndBackup,
      multiDeviceSync: app.multiDeviceSync,
      objectRegistry: app.objectRegistry,
      traceStore: app.traceStore,
      traceQueries: app.traceQueries,
      getConnectionSettings: () => ({
        storeKind: "local_file",
        provider: app.gateway.getProviderInfo(),
        openai: { present: false, source: "none", maskedPreview: null, model: "gpt-4.1", baseUrl: "" },
      }),
      updateConnectionSettings: () => { throw new Error("unused"); },
      clearConnectionSecret: () => { throw new Error("unused"); },
      recoveryReport: app.recoveryReport,
      startedAt: new Date().toISOString(),
    });
  };

  return { app, dir, provider, api };
}

describe("Batch 2 — Persona 1v1-to-Group Pull, Recents & Capabilities", () => {
  test("capability negotiation preserves legacy response shape and exposes features only with persona_memory", async () => {
    const { api } = createFixture();
    const legacyRes = await api("side-chats/capabilities", { caps: "side_chat_v2" });
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.headers.get("Vary")).toBe("X-Alcor-Capabilities, X-Mori-Capabilities");
    const legacyJson = await legacyRes.json();
    expect(legacyJson.features).toBeUndefined();

    const batch2Res = await api("side-chats/capabilities", { caps: "side_chat_v2, persona_memory" });
    expect(batch2Res.status).toBe(200);
    const batch2Json = await batch2Res.json();
    expect(batch2Json.features).toEqual({
      pullGroup: true,
      personaMemory: true,
      personaRecents: true,
    });

    // Missing persona_memory capability gets 426 on Batch 2 endpoints.
    expect((await api("side-chats/persona-recents?privacyMode=standard", { caps: "side_chat_v2" })).status).toBe(426);
  });

  test("pulls 2-4 personas from an active 1v1 persona chat while preserving original 1v1 and inheriting parent/binding", async () => {
    const { app, api } = createFixture();
    const a = app.sideChats.personas.save({ name: "小雨", content: "温柔体贴" });
    const b = app.sideChats.personas.save({ name: "阿哲", content: "理性幽默" });
    const c = app.sideChats.personas.save({ name: "安娜", content: "直接干练" });
    const d = app.sideChats.personas.save({ name: "小鹿", content: "活泼好奇" });
    const e = app.sideChats.personas.save({ name: "老陈", content: "沉稳" });

    const direct = app.sideChats.createSideChat({
      mode: "chat_only",
      privacyMode: "standard",
      personaId: a.id,
      scenePrompt: "私聊专属场景",
      topic: "和小雨私聊",
      includeUserProfile: true,
    });

    const pullRes = await api(`side-chats/${direct.sessionId}/pull-group`, {
      body: { additionalPersonaIds: [b.id, c.id, d.id], topic: "周末小聚" },
      idempotencyKey: "pull-key-1",
    });
    expect(pullRes.status).toBe(201);
    expect(pullRes.headers.get("Cache-Control")).toBe("no-store");
    const { sideChat: group } = await pullRes.json();
    expect(group.sessionId).not.toBe(direct.sessionId);
    expect(group.parentSessionId).toBe(direct.parentSessionId);
    expect(group.anchorMessageId).toBeNull();
    expect(group.mode).toBe("group_chat");
    expect(group.privacyMode).toBe("standard");
    expect(group.participantPersonaIds).toEqual([a.id, b.id, c.id, d.id]);
    expect(group.topic).toBe("周末小聚");
    // Must not inherit 1v1 scenePrompt or includeUserProfile by default.
    expect(group.scenePrompt).toBeUndefined();
    expect(group.includeUserProfile).toBe(false);

    // Original 1v1 stays untouched.
    const directAfter = app.sideChats.getSideChat(direct.sessionId)!;
    expect(directAfter.mode).toBe("chat_only");
    expect(directAfter.personaId).toBe(a.id);
    expect(directAfter.scenePrompt).toBe("私聊专属场景");

    // Idempotent replay returns 200 with exact same sessionId; mismatched payload returns 409.
    const replay = await api(`side-chats/${direct.sessionId}/pull-group`, {
      body: { additionalPersonaIds: [b.id, c.id, d.id], topic: "周末小聚" },
      idempotencyKey: "pull-key-1",
    });
    expect(replay.status).toBe(200);
    expect((await replay.json()).sideChat.sessionId).toBe(group.sessionId);

    const conflict = await api(`side-chats/${direct.sessionId}/pull-group`, {
      body: { additionalPersonaIds: [b.id], topic: "另一个群" },
      idempotencyKey: "pull-key-1",
    });
    expect(conflict.status).toBe(409);

    // Validation rejections: >4 total, duplicate, self, forbidden fields, invalid source kinds.
    expect((await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id, c.id, d.id, e.id] } })).status).toBe(400);
    expect((await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id, b.id] } })).status).toBe(400);
    expect((await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [a.id] } })).status).toBe(400);
    expect((await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id], privacyMode: "local_only" } })).status).toBe(400);
    expect((await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id], modelSlot: "companion" } })).status).toBe(400);

    // Reject pulling from standard side chat, Alcor chat_only, and existing group_chat.
    const std = app.sideChats.createSideChat({ mode: "standard" });
    const alcorChat = app.sideChats.createSideChat({ mode: "chat_only", personaId: null });
    expect((await api(`side-chats/${std.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id] } })).status).toBe(400);
    expect((await api(`side-chats/${alcorChat.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id] } })).status).toBe(400);
    expect((await api(`side-chats/${group.sessionId}/pull-group`, { body: { additionalPersonaIds: [e.id] } })).status).toBe(400);
    expect((await api("side-chats/missing-session/pull-group", { body: { additionalPersonaIds: [b.id] } })).status).toBe(404);
  });

  test("local_only pull preserves local preset binding and detects binding drift without switching slots", async () => {
    const { app, api } = createFixture();
    const a = app.sideChats.personas.save({ name: "小雨", content: "本地人设" });
    const b = app.sideChats.personas.save({ name: "阿哲", content: "本地好友" });
    const preset = app.sideChats.presets.save({
      label: "Qwen Local",
      model: "qwen2.5:7b",
      runtime: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      contextWindowTokens: 8192,
    });
    const localDirect = app.sideChats.createSideChat({
      mode: "chat_only",
      privacyMode: "local_only",
      presetId: preset.presetId,
      personaId: a.id,
    });

    // Legacy client without side_chat_v2 gets 426.
    expect((await api(`side-chats/${localDirect.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id] }, caps: "" })).status).toBe(426);

    const ok = await api(`side-chats/${localDirect.sessionId}/pull-group`, {
      body: { additionalPersonaIds: [b.id] },
    });
    expect(ok.status).toBe(201);
    const { sideChat } = await ok.json();
    expect(sideChat.privacyMode).toBe("local_only");
    expect(sideChat.modelBinding.kind).toBe("local_preset");
    expect(sideChat.modelBinding.presetId).toBe(preset.presetId);

    // Mutate local preset model -> drift must fail with 409, never silently switch.
    app.sideChats.presets.save({ model: "qwen2.5:14b" }, preset.presetId);
    const drifted = await api(`side-chats/${localDirect.sessionId}/pull-group`, {
      body: { additionalPersonaIds: [b.id] },
    });
    expect(drifted.status).toBe(409);
  });

  test("persona-recents ranks strictly by actual committed speaker replies and isolates local_only from standard", async () => {
    const { app, api } = createFixture();
    const a = app.sideChats.personas.save({ name: "小雨", content: "A" });
    const b = app.sideChats.personas.save({ name: "阿哲", content: "B" });
    const c = app.sideChats.personas.save({ name: "安娜", content: "C" });
    const localOnly = app.sideChats.personas.save({ name: "本地秘友", content: "L" });

    // Create cloud 1v1 with A & B, empty chat with C, local chat with localOnly.
    const chatA = app.sideChats.createSideChat({ mode: "chat_only", personaId: a.id });
    const chatB = app.sideChats.createSideChat({ mode: "chat_only", personaId: b.id });
    app.sideChats.createSideChat({ mode: "chat_only", personaId: c.id }); // empty — never replied!
    const preset = app.sideChats.presets.save({
      label: "Local",
      model: "llama3",
      runtime: "ollama",
      baseUrl: "http://127.0.0.1:11434",
    });
    const chatL = app.sideChats.createSideChat({
      mode: "chat_only",
      privacyMode: "local_only",
      presetId: preset.presetId,
      personaId: localOnly.id,
    });

    // Committed reply for A, then newer committed reply for B, plus committed local reply for localOnly.
    app.db.insertMessage({ sessionId: chatA.sessionId, role: "user", content: "hi", status: "committed", dataClass: "personal", metadata: {} });
    app.db.insertMessage({
      sessionId: chatA.sessionId, role: "assistant", content: "hello A", status: "committed", dataClass: "personal",
      metadata: { speakerPersonaId: a.id },
    });
    await Bun.sleep(10);
    app.db.insertMessage({ sessionId: chatB.sessionId, role: "user", content: "hi", status: "committed", dataClass: "personal", metadata: {} });
    app.db.insertMessage({
      sessionId: chatB.sessionId, role: "assistant", content: "hello B", status: "committed", dataClass: "personal",
      metadata: { speakerPersonaId: b.id },
    });
    app.db.insertMessage({ sessionId: chatL.sessionId, role: "user", content: "secret", status: "committed", dataClass: "restricted", metadata: {} });
    app.db.insertMessage({
      sessionId: chatL.sessionId, role: "assistant", content: "local reply", status: "committed", dataClass: "restricted",
      metadata: { speakerPersonaId: localOnly.id },
    });

    const cloudRes = await api("side-chats/persona-recents?privacyMode=standard");
    expect(cloudRes.status).toBe(200);
    expect(cloudRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await cloudRes.json()).toEqual({ personaIds: [b.id, a.id] });

    const localRes = await api("side-chats/persona-recents?privacyMode=local_only");
    expect(localRes.status).toBe(200);
    expect(await localRes.json()).toEqual({ personaIds: [localOnly.id] });

    // Local recents must not enter global HTTP traces (even on error) and always carry Cache-Control: no-store!
    const badRes = await api("side-chats/persona-recents?privacyMode=invalid");
    expect(badRes.status).toBe(400);
    expect(badRes.headers.get("Cache-Control")).toBe("no-store");
    expect(badRes.headers.has("X-Trace-Id")).toBe(false);
    const early426 = await api(`personas/${a.id}/memory?privacyMode=local_only`, { caps: "side_chat_v2" });
    expect(early426.status).toBe(426);
    expect(early426.headers.get("Cache-Control")).toBe("no-store");
    const traces = app.traceQueries.findTraces({ rootKind: "http_request", limit: 50 });
    expect(Array.isArray(traces) ? traces : (traces as { traces?: unknown[] }).traces ?? []).toEqual([]);

    // P1-11: >200 trailing superseded replies must NOT hide earlier committed speaker!
    for (let i = 0; i < 205; i += 1) {
      app.db.insertMessage({
        sessionId: chatA.sessionId,
        role: "assistant",
        content: `superseded ${i}`,
        status: "committed",
        dataClass: "personal",
        metadata: { speakerPersonaId: a.id, superseded: true },
      });
    }
    const afterSupRes = await api("side-chats/persona-recents?privacyMode=standard");
    expect(afterSupRes.status).toBe(200);
    expect(await afterSupRes.json()).toEqual({ personaIds: [b.id, a.id] });
  });

  test("adversarial P1-10: strict pull-group type/key validation and deleted-target replay safety", async () => {
    const { app, api } = createFixture();
    const a = app.sideChats.personas.save({ name: "小雨", content: "A" });
    const b = app.sideChats.personas.save({ name: "阿哲", content: "B" });
    const direct = app.sideChats.createSideChat({ mode: "chat_only", personaId: a.id });

    expect((await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id], maxAutoReplies: "3" } })).status).toBe(400);
    expect((await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id], includeUserProfile: "true" } })).status).toBe(400);
    expect((await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id], topic: 123 } })).status).toBe(400);
    expect((await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id] }, idempotencyKey: "k".repeat(121) })).status).toBe(400);

    const created = await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id] }, idempotencyKey: "del-replay" });
    expect(created.status).toBe(201);
    const { sideChat: g1 } = await created.json();
    await app.sideChats.deleteSideChat(g1.sessionId);

    // Replaying after deletion MUST NOT return the deleted session!
    const recreated = await api(`side-chats/${direct.sessionId}/pull-group`, { body: { additionalPersonaIds: [b.id] }, idempotencyKey: "del-replay" });
    expect(recreated.status).toBe(201);
    expect((await recreated.json()).sideChat.sessionId).not.toBe(g1.sessionId);
  });
});
