import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";
import { LiveSlotDescriptorRegistry } from "../src/agent/execution/side_chat_model.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const usage = { inputTokens: 16, cachedTokens: 0, outputTokens: 16, estimatedCostUsd: 0 };
const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function ssePayload(text: string): Response {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 8 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(chunks, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function startLoopbackServer(getReply: () => string, recorded: Array<{ url: string; body: string }>) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.text();
      recorded.push({ url: req.url, body });
      return ssePayload(getReply());
    },
  });
  cleanup.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

describe("Batch 2 — Privacy Canaries, Perspective Isolation, Director & Window Budget", () => {
  test("4-way canary matrix enforces bidirectional cloud/local isolation, discreet 2-tier group framing, director isolation & zero global pollution", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-privacy-"));
    const cloudCalls: ModelProviderRequest[] = [];
    const localCalls: Array<{ url: string; body: string }> = [];

    const LOCAL_A = "LOCAL_A_PRIVATE_7261";
    const CLOUD_A_SECRET = "CLOUD_A_SECRET_8302";
    const CLOUD_A_DISCREET = "CLOUD_A_DISCREET_3318";
    const GROUP_AB_SHARED = "GROUP_AB_SHARED_5147";
    const PERSONA_B_PRIVATE = "PERSONA_B_PRIVATE_9943";

    let nextCloudResponse = "收到。";
    let nextLocalResponse = "本地收到。";

    const cloudProvider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        cloudCalls.push(req);
        const text = nextCloudResponse;
        yield { type: "delta", text };
        yield { type: "completed", text, usage, finishReason: "stop" };
      },
    };

    const localBaseUrl = startLoopbackServer(() => nextLocalResponse, localCalls);

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dir]), host: "127.0.0.1", port: 0, providerMode: "mock" },
      {
        provider: cloudProvider,
        disableBackgroundTimers: true,
        disableHttpServer: true,
        personaMemoryOptions: { disableBackgroundTimers: true, allowMockCloudDistill: true },
      },
    );
    LiveSlotDescriptorRegistry.register(app.gateway, "companion", { protocol: "openai_responses", baseUrl: "https://api.openai.com/v1" });
    cleanup.push(() => {
      app.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // Seed USER.md to verify director NEVER receives it.
    app.identity.update("USER.md", "USER_PROFILE_CANARY_4411", "user_ui", "test", []);

    const pA = app.sideChats.personas.save({ name: "林晚", content: "A人设" });
    const pB = app.sideChats.personas.save({ name: "苏晴", content: "B人设" });
    const pC = app.sideChats.personas.save({ name: "陈默", content: "C人设" });
    const preset = app.sideChats.presets.save({
      label: "LocalQwen",
      model: "qwen2.5:7b",
      runtime: "ollama",
      baseUrl: localBaseUrl,
      contextWindowTokens: 8192,
    });

    // 1) A local_only 1v1 chat -> distill via loopback ONLY (0 cloud calls, 0 turn_traces for distill!)
    const localA = app.sideChats.createSideChat({ mode: "chat_only", privacyMode: "local_only", presetId: preset.presetId, personaId: pA.id });
    nextLocalResponse = "好的，我记在本地。";
    await app.runtime.sendMessage({ sessionId: localA.sessionId, content: `本地秘密 ${LOCAL_A}` }).completion;
    const turnTracesBeforeLocalDistill = app.db.listTurnTraces(50).length;
    const cloudCountBeforeLocalDistill = cloudCalls.length;

    nextLocalResponse = JSON.stringify({
      entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: `本地记录 ${LOCAL_A}`, refs: ["u1"] }],
    });
    expect(await app.personaMemory.flushSession(localA.sessionId)).toBe(true);
    expect(cloudCalls.length).toBe(cloudCountBeforeLocalDistill);
    expect(app.db.listTurnTraces(50).length).toBe(turnTracesBeforeLocalDistill);

    // 2) A cloud 1v1 chat: first batch has secrecy-guarded fact (model tries discreet_ok -> code forces secret_only!);
    //    second batch has an unrelated discreet preference (stays discreet_ok; retroactive secrecy downgrade is covered separately in the adversarial P0-02 test).
    const cloudA = app.sideChats.createSideChat({ mode: "chat_only", privacyMode: "standard", personaId: pA.id });
    nextCloudResponse = "我会保密的。";
    await app.runtime.sendMessage({ sessionId: cloudA.sessionId, content: `别告诉别人我准备离职 ${CLOUD_A_SECRET}` }).completion;
    nextCloudResponse = JSON.stringify({
      entries: [
        // Deliberately try discreet_ok even though u1 said "别告诉别人" -> safety net MUST force secret_only!
        { kind: "casual_fact", sensitivity: "discreet_ok", text: `用户准备离职 ${CLOUD_A_SECRET}`, refs: ["u1"] },
      ],
    });
    expect(await app.personaMemory.flushSession(cloudA.sessionId)).toBe(true);

    nextCloudResponse = "记住了。";
    await app.runtime.sendMessage({ sessionId: cloudA.sessionId, content: `我喜欢喝手冲 ${CLOUD_A_DISCREET}` }).completion;
    nextCloudResponse = JSON.stringify({
      entries: [{ kind: "preference", sensitivity: "discreet_ok", text: `用户喜欢手冲 ${CLOUD_A_DISCREET}`, refs: ["u1"] }],
    });
    expect(await app.personaMemory.flushSession(cloudA.sessionId)).toBe(true);

    const viewA = app.personaMemory.getView("standard", pA.id);
    expect(viewA.direct.find((e) => e.text.includes(CLOUD_A_SECRET))?.sensitivity).toBe("secret_only");
    expect(viewA.direct.find((e) => e.text.includes(CLOUD_A_DISCREET))?.sensitivity).toBe("discreet_ok");

    // 3) B cloud 1v1 chat
    const cloudB = app.sideChats.createSideChat({ mode: "chat_only", privacyMode: "standard", personaId: pB.id });
    nextCloudResponse = "明白。";
    await app.runtime.sendMessage({ sessionId: cloudB.sessionId, content: `B专属 ${PERSONA_B_PRIVATE}` }).completion;
    nextCloudResponse = JSON.stringify({
      entries: [{ kind: "boundary", sensitivity: "secret_only", text: `B秘密 ${PERSONA_B_PRIVATE}`, refs: ["u1"] }],
    });
    expect(await app.personaMemory.flushSession(cloudB.sessionId)).toBe(true);

    // 4) Cloud group AB (with includeUserProfile=true to prove director STILL never gets USER.md!)
    const groupAB = app.sideChats.pullGroupFromDirect(cloudA.sessionId, {
      additionalPersonaIds: [pB.id],
      directorMode: "auto",
      maxAutoReplies: 2,
      includeUserProfile: true,
    }).sideChat;

    // Run 1 relay in AB where director chooses A then B.
    let callIdx = 0;
    const abScript = [
      JSON.stringify({ action: "speak", personaId: pA.id }),
      "林晚：周六去京都！",
      JSON.stringify({ action: "speak", personaId: pB.id }),
      "苏晴：我来订位。",
    ];
    const origStream = cloudProvider.stream;
    cloudProvider.stream = async function* (req: ModelProviderRequest) {
      cloudCalls.push(req);
      const text = abScript[callIdx++] ?? nextCloudResponse;
      yield { type: "delta", text };
      yield { type: "completed", text, usage, finishReason: "stop" };
    };
    const startIdx = cloudCalls.length;
    const abRelay = app.runtime.groups.submitUserTurn({ sessionId: groupAB.sessionId, content: `周六讨论 ${GROUP_AB_SHARED}` });
    if ("completion" in abRelay) await abRelay.completion;
    cloudProvider.stream = origStream;

    const abRequests = cloudCalls.slice(startIdx);
    const directorReqs = abRequests.filter((r) => r.promptCacheKey?.endsWith(":group:director") || r.instructions.includes("你是群聊导演"));
    const aGroupReq = abRequests.find((r) => r.instructions.includes(`你是${pA.name}`))!;
    const bGroupReq = abRequests.find((r) => r.instructions.includes(`你是${pB.name}`))!;

    expect(directorReqs.length).toBeGreaterThanOrEqual(1);
    for (const dReq of directorReqs) {
      expect(dReq.instructions).not.toContain("USER_PROFILE_CANARY_4411");
      expect(dReq.instructions).not.toContain(LOCAL_A);
      expect(dReq.instructions).not.toContain(CLOUD_A_SECRET);
      expect(dReq.instructions).not.toContain(CLOUD_A_DISCREET);
      expect(dReq.instructions).not.toContain(PERSONA_B_PRIVATE);
    }

    // Group A sees discreet 1v1 memory, NEVER sees local or secret_only or B's private memory!
    expect(aGroupReq.instructions).toContain(CLOUD_A_DISCREET);
    expect(aGroupReq.instructions).toContain("其他群成员不知情");
    expect(aGroupReq.instructions).not.toContain(LOCAL_A);
    expect(aGroupReq.instructions).not.toContain(CLOUD_A_SECRET);
    expect(aGroupReq.instructions).not.toContain(PERSONA_B_PRIVATE);

    // Group B sees ZERO of A's memories!
    expect(bGroupReq.instructions).not.toContain(LOCAL_A);
    expect(bGroupReq.instructions).not.toContain(CLOUD_A_DISCREET);
    expect(bGroupReq.instructions).not.toContain(CLOUD_A_SECRET);
    expect(bGroupReq.instructions).not.toContain(PERSONA_B_PRIVATE);

    // Distill group AB (1 single shared call!)
    const beforeGroupDistill = cloudCalls.length;
    nextCloudResponse = JSON.stringify({
      shared: [{ kind: "shared_event", sensitivity: "secret_only", text: `AB共同计划 ${GROUP_AB_SHARED}`, refs: ["u1"] }],
      personal: [{ speaker: "p2", kind: "commitment", sensitivity: "secret_only", text: "我答应负责订位。", refs: ["m2"] }],
    });
    expect(await app.personaMemory.flushSession(groupAB.sessionId)).toBe(true);
    expect(cloudCalls.length - beforeGroupDistill).toBe(1);

    // 5) Check A cloud 1v1 now sees BOTH A's secret 1v1 memory AND AB shared group memory, NEVER local!
    const beforeCloudA2 = cloudCalls.length;
    nextCloudResponse = "嗯嗯。";
    await app.runtime.sendMessage({ sessionId: cloudA.sessionId, content: "聊聊近况" }).completion;
    const cloudA2Req = cloudCalls[beforeCloudA2]!;
    expect(cloudA2Req.instructions).toContain(CLOUD_A_SECRET);
    expect(cloudA2Req.instructions).toContain(CLOUD_A_DISCREET);
    expect(cloudA2Req.instructions).toContain(GROUP_AB_SHARED);
    expect(cloudA2Req.instructions).not.toContain(LOCAL_A);
    expect(cloudA2Req.instructions).not.toContain(PERSONA_B_PRIVATE);

    // 6) Check A local 1v1 sees ONLY LOCAL_A (strict bidirectional isolation — zero cloud memory!)
    const beforeLocalA2 = localCalls.length;
    nextLocalResponse = "本地回复。";
    await app.runtime.sendMessage({ sessionId: localA.sessionId, content: "本地继续聊" }).completion;
    const localA2Body = localCalls[beforeLocalA2]!.body;
    expect(localA2Body).toContain(LOCAL_A);
    expect(localA2Body).not.toContain(CLOUD_A_DISCREET);
    expect(localA2Body).not.toContain(CLOUD_A_SECRET);
    expect(localA2Body).not.toContain(GROUP_AB_SHARED);

    // 7) Check new cloud group AC: A must NOT receive AB's secret_only group event!
    const groupAC = app.sideChats.pullGroupFromDirect(cloudA.sessionId, { additionalPersonaIds: [pC.id], directorMode: "deterministic", maxAutoReplies: 2 }).sideChat;
    const beforeAC = cloudCalls.length;
    nextCloudResponse = "你好。";
    const acRelay = app.runtime.groups.submitUserTurn({ sessionId: groupAC.sessionId, content: "@林晚 嗨" });
    if ("completion" in acRelay) await acRelay.completion;
    const acAReq = cloudCalls[beforeAC]!;
    expect(acAReq.instructions).toContain(CLOUD_A_DISCREET);
    expect(acAReq.instructions).not.toContain(GROUP_AB_SHARED);
    expect(acAReq.instructions).not.toContain(CLOUD_A_SECRET);
    expect(acAReq.instructions).not.toContain(LOCAL_A);

    // 8) Zero main memory / learning_outbox / dreaming / cognitive index pollution!
    const outboxCount = app.db.raw.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM learning_outbox").get()!.n;
    expect(outboxCount).toBe(0);
    expect(app.markdownVault.scanAll().length).toBe(0);
    const mainSession = app.db.getOrCreatePrimaryBotSession();
    const beforeMain = cloudCalls.length;
    await app.runtime.sendMessage({ sessionId: mainSession.id, content: "主对话测试" }).completion;
    const mainReq = cloudCalls[beforeMain]!;
    for (const canary of [LOCAL_A, CLOUD_A_SECRET, CLOUD_A_DISCREET, GROUP_AB_SHARED, PERSONA_B_PRIVATE]) {
      expect(mainReq.instructions).not.toContain(canary);
    }

    // 9) GET /api/status hides local_only activeSessionId from non-v2 clients.
    const statusRes = await handleApiRequest(
      new Request("http://127.0.0.1/api/status"),
      new URL("http://127.0.0.1/api/status"),
      {
        db: app.db, backupService: app.backupService, credBroker: app.credBroker, gateway: app.gateway,
        toolGateway: app.toolGateway, runtime: app.runtime, workSessions: app.workSessions,
        memoryStore: app.memoryStore, identity: app.identity, modelSettings: app.modelSettings,
        sideChats: app.sideChats, personaMemory: app.personaMemory,
        getConnectedDevices: () => [{
          connectionId: "ws1",
          device: { deviceId: "d1", platform: "ios" },
          connectedAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          focused: true,
          activeSessionId: localA.sessionId,
        }],
        getConnectionSettings: () => ({ storeKind: "local_file", provider: app.gateway.getProviderInfo(), openai: { present: false, source: "none", maskedPreview: null, model: "gpt-4.1", baseUrl: "" } }),
        updateConnectionSettings: () => { throw new Error("unused"); },
        clearConnectionSecret: () => { throw new Error("unused"); },
        recoveryReport: app.recoveryReport, startedAt: new Date().toISOString(),
      },
    );
    const statusJson = await statusRes.json();
    expect(statusJson.connectedDevices[0].activeSessionId).toBeUndefined();
  });

  test("tiny local context window (512 tokens) gracefully omits memory without overflowing windowHistory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-window-"));
    const localCalls: Array<{ url: string; body: string }> = [];
    const localBaseUrl = startLoopbackServer(() => "短回复", localCalls);
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dir]), host: "127.0.0.1", port: 0, providerMode: "mock" },
      { disableBackgroundTimers: true, disableHttpServer: true },
    );
    cleanup.push(() => {
      app.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const p = app.sideChats.personas.save({ name: "极简角色", content: "简短回答。" });
    const tinyPreset = app.sideChats.presets.save({
      label: "Tiny512",
      model: "tiny-model",
      runtime: "ollama",
      baseUrl: localBaseUrl,
      contextWindowTokens: 512,
    });
    const chat = app.sideChats.createSideChat({
      mode: "chat_only",
      privacyMode: "local_only",
      presetId: tinyPreset.presetId,
      personaId: p.id,
    });
    const turn = await app.runtime.sendMessage({ sessionId: chat.sessionId, content: "你好" }).completion;
    expect(turn.assistantMessage.status).toBe("committed");

    // Seed a large valid memory document for the 512-window model.
    const doc = app.personaMemory.store.read("local_only", p.id)!;
    const res = app.personaMemory.store.commitDistillation({
      domain: "local_only",
      personaId: p.id,
      sessionId: chat.sessionId,
      expectedGeneration: doc.generation,
      expectedCursorId: null,
      expectedBindingScope: doc.sources[0]!.bindingScope,
      nextCursorId: turn.assistantMessage.id,
      newEntries: Array.from({ length: 10 }, (_, i) => ({
        source: chat.sessionId,
        refs: [turn.assistantMessage.id],
        batchRange: [turn.assistantMessage.id, turn.assistantMessage.id] as [string, string],
        kind: "casual_fact" as const,
        sensitivity: "secret_only" as const,
        text: `很长的本地记忆条目 ${i}：`.repeat(6).slice(0, 140),
      })),
    });
    expect(res.committed).toBe(true);

    // Next turn MUST succeed without throwing "Side chat prefix exceeds model window."
    const turn2 = await app.runtime.sendMessage({ sessionId: chat.sessionId, content: "继续聊" }).completion;
    expect(turn2.assistantMessage.status).toBe("committed");
    expect(turn2.error).toBeUndefined();
  });

  test("adversarial P0-02/P0-03/P1-07: cross-turn secrecy downgrades batch, monotonic sensitivity merge, findTraces hides local_only, and 4096 window never overflows", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-adv-priv-"));
    const cloudReqs: ModelProviderRequest[] = [];
    let nextReply = "好的。";
    const provider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        cloudReqs.push(req);
        yield { type: "delta", text: nextReply };
        yield { type: "completed", text: nextReply, usage, finishReason: "stop" };
      },
    };
    const localCalls: Array<{ url: string; body: string }> = [];
    const localBaseUrl = startLoopbackServer(() => "本地回", localCalls);
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dir]), host: "127.0.0.1", port: 0, providerMode: "mock" },
      {
        provider,
        disableBackgroundTimers: true,
        disableHttpServer: true,
        personaMemoryOptions: { disableBackgroundTimers: true, allowMockCloudDistill: true },
      },
    );
    LiveSlotDescriptorRegistry.register(app.gateway, "companion", { protocol: "openai_responses", baseUrl: "https://api.openai.com/v1" });
    cleanup.push(() => {
      app.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const pA = app.sideChats.personas.save({ name: "林晚", content: "A" });
    const pB = app.sideChats.personas.save({ name: "苏晴", content: "B" });
    const directA = app.sideChats.createSideChat({ mode: "chat_only", personaId: pA.id });

    // P0-02: u1 states fact, u2 says "刚刚的话请保密", model ONLY cites u1 and returns discreet_ok!
    await app.runtime.sendMessage({ sessionId: directA.sessionId, content: "我准备跳槽去新公司 CROSS_TURN_SECRET_901" }).completion;
    await app.runtime.sendMessage({ sessionId: directA.sessionId, content: "刚刚的话请保密，千万别提" }).completion;
    nextReply = JSON.stringify({
      entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: "准备跳槽 CROSS_TURN_SECRET_901", refs: ["u1"] }],
    });
    expect(await app.personaMemory.flushSession(directA.sessionId)).toBe(true);
    expect(app.personaMemory.getView("standard", pA.id).direct[0]!.sensitivity).toBe("secret_only");

    // Monotonic sensitivity merge: repeating same text with discreet_ok NEVER downgrades secret_only!
    await app.runtime.sendMessage({ sessionId: directA.sessionId, content: "再提一下" }).completion;
    nextReply = JSON.stringify({
      entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: "准备跳槽 CROSS_TURN_SECRET_901", refs: ["u1"] }],
    });
    expect(await app.personaMemory.flushSession(directA.sessionId)).toBe(true);
    expect(app.personaMemory.getView("standard", pA.id).direct[0]!.sensitivity).toBe("secret_only");

    // Group chat AB MUST NOT see CROSS_TURN_SECRET_901!
    const groupAB = app.sideChats.pullGroupFromDirect(directA.sessionId, { additionalPersonaIds: [pB.id], directorMode: "deterministic", maxAutoReplies: 2 }).sideChat;
    const beforeGroup = cloudReqs.length;
    nextReply = "嗨";
    const relay = app.runtime.groups.submitUserTurn({ sessionId: groupAB.sessionId, content: "@林晚 你好" });
    if ("completion" in relay) await relay.completion;
    expect(cloudReqs[beforeGroup]!.instructions).not.toContain("CROSS_TURN_SECRET_901");

    // P0-03: local_only foreground turn traces are NEVER returned by global findTraces()!
    const preset = app.sideChats.presets.save({ label: "L4096", model: "qwen", runtime: "ollama", baseUrl: localBaseUrl, contextWindowTokens: 4096 });
    const localChat = app.sideChats.createSideChat({ mode: "chat_only", privacyMode: "local_only", presetId: preset.presetId, personaId: pA.id });
    const lt1 = await app.runtime.sendMessage({ sessionId: localChat.sessionId, content: "本地消息" }).completion;
    expect(lt1.assistantMessage.status).toBe("committed");
    expect(app.traceQueries.findTraces({ limit: 50 }).some((r) => r.sessionId === localChat.sessionId)).toBe(false);

    // P1-07: 4096 window with non-zero memory + large trigger message NEVER throws window overflow!
    const lDoc = app.personaMemory.store.read("local_only", pA.id)!;
    app.personaMemory.store.commitDistillation({
      domain: "local_only",
      personaId: pA.id,
      sessionId: localChat.sessionId,
      expectedGeneration: lDoc.generation,
      expectedCursorId: null,
      expectedBindingScope: lDoc.sources[0]!.bindingScope,
      nextCursorId: lt1.assistantMessage.id,
      newEntries: Array.from({ length: 8 }, (_, i) => ({
        source: localChat.sessionId,
        refs: [lt1.assistantMessage.id],
        batchRange: [lt1.assistantMessage.id, lt1.assistantMessage.id] as [string, string],
        kind: "casual_fact" as const,
        sensitivity: "secret_only" as const,
        text: `中文长记忆条目${i}：用户分享了许多详细的生活细节和兴趣爱好记录`.repeat(2).slice(0, 140),
      })),
    });
    const bigTrigger = "测试长触发消息".repeat(1200);
    const lt2 = await app.runtime.sendMessage({ sessionId: localChat.sessionId, content: bigTrigger }).completion;
    expect(lt2.assistantMessage.status).toBe("committed");
    expect(lt2.error).toBeUndefined();

    // P0-02 cross-batch secrecy: Batch 1 persists discreet_ok, later user says "刚刚的话请保密" -> immediately elevated to secret_only!
    const directRetro = app.sideChats.createSideChat({ mode: "chat_only", personaId: pA.id });
    nextReply = "好的。";
    await app.runtime.sendMessage({ sessionId: directRetro.sessionId, content: "我准备悄悄搬家 RETRO_SECRET_889" }).completion;
    nextReply = JSON.stringify({
      entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: "准备搬家 RETRO_SECRET_889", refs: ["u1"] }],
    });
    expect(await app.personaMemory.flushSession(directRetro.sessionId)).toBe(true);
    expect(app.personaMemory.getView("standard", pA.id).direct.find((e) => e.text.includes("RETRO_SECRET_889"))?.sensitivity).toBe("discreet_ok");
    // Now user sends secrecy request in a SEPARATE batch -> immediate synchronous retro-elevation!
    nextReply = "明白，我绝不说。";
    await app.runtime.sendMessage({ sessionId: directRetro.sessionId, content: "刚刚的话请保密，别告诉任何人" }).completion;
    expect(app.personaMemory.getView("standard", pA.id).direct.find((e) => e.text.includes("RETRO_SECRET_889"))?.sensitivity).toBe("secret_only");

    // B-02: 70 newer local_only traces must NOT crowd out a normal trace in findTraces({ limit: 5 })!
    const normalSession = app.db.getOrCreatePrimaryBotSession();
    app.traceStore.startRun({ traceId: "tr_normal_survives_001", rootKind: "user_turn", sessionId: normalSession.id, startedAt: "2026-01-01T00:00:00.000Z" });
    app.traceStore.finishRun("tr_normal_survives_001", "ok", "2026-01-01T00:00:01.000Z");
    for (let i = 0; i < 70; i += 1) {
      const tid = `tr_local_crowd_${String(i).padStart(3, "0")}`;
      app.traceStore.startRun({ traceId: tid, rootKind: "user_turn", sessionId: localChat.sessionId, startedAt: `2026-01-02T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z` });
      app.traceStore.finishRun(tid, "ok");
    }
    const found = app.traceQueries.findTraces({ limit: 5 });
    expect(found.some((r) => r.traceId === "tr_normal_survives_001")).toBe(true);
    expect(found.some((r) => r.sessionId === localChat.sessionId)).toBe(false);
  });
});
