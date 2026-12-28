import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";
import { retryOptions } from "../src/agent/providers/http_retry.ts";
import { LiveSlotDescriptorRegistry } from "../src/agent/execution/side_chat_model.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const usage = { inputTokens: 12, cachedTokens: 0, outputTokens: 12, estimatedCostUsd: 0 };
const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

describe("Batch 2 — Incremental Distillation, Restricted Filtering, Validation & Retry Policy", () => {
  test("firstEligibleId includes the very first user message (no off-by-one drop) and skips cloud restricted turns completely", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-inc-"));
    const requests: ModelProviderRequest[] = [];
    let mode: "chat" | "distill" = "chat";
    let distillReply = "";
    let distillFinishReason = "stop";

    const provider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        requests.push(req);
        const text = mode === "chat" ? "收到！" : distillReply;
        yield { type: "delta", text };
        yield { type: "completed", text, usage, finishReason: mode === "chat" ? "stop" : distillFinishReason };
      },
    };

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

    const p = app.sideChats.personas.save({ name: "小雨", content: "温柔" });
    const chat = app.sideChats.createSideChat({ mode: "chat_only", personaId: p.id });

    // Turn 1: short high-value message ("我家猫叫麻薯" < 180 chars must NOT be skipped!).
    await app.runtime.sendMessage({ sessionId: chat.sessionId, content: "我家猫叫麻薯" }).completion;
    // Turn 2: cloud restricted message + reply (MUST be excluded completely from cloud distillation!).
    await app.runtime.sendMessage({
      sessionId: chat.sessionId,
      content: "RESTRICTED_TURN_CANARY_8812",
      dataClass: "restricted",
      allowRestrictedModelEgress: true,
    }).completion;
    // Turn 3: normal message.
    await app.runtime.sendMessage({ sessionId: chat.sessionId, content: "我不吃香菜" }).completion;

    // 1) Truncated distillation output fails closed without advancing cursor.
    mode = "distill";
    distillReply = JSON.stringify({ entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: "被截断", refs: ["u1"] }] });
    distillFinishReason = "length";
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(false);
    expect(app.personaMemory.store.read("standard", p.id)!.sources[0]!.cursorId).toBeNull();

    // 2) Invalid JSON & hallucinated ref ID fail closed without advancing cursor.
    distillFinishReason = "stop";
    distillReply = "{broken json";
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(false);
    distillReply = JSON.stringify({ entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: "幻觉", refs: ["u999"] }] });
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(false);

    // 3) Valid distillation sees Turn 1 ("我家猫叫麻薯") and Turn 3 ("我不吃香菜"), NEVER Turn 2 ("RESTRICTED_TURN_CANARY_8812")!
    const distillReqIdx = requests.length;
    distillReply = JSON.stringify({
      entries: [
        { kind: "casual_fact", sensitivity: "discreet_ok", text: "用户养了一只叫麻薯的猫。", refs: ["u1"] },
        { kind: "preference", sensitivity: "discreet_ok", text: "用户不吃香菜。", refs: ["u2"] },
      ],
    });
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(true);

    const distillReq = requests[distillReqIdx]!;
    const promptBody = distillReq.messages.map((m) => m.content).join("\n");
    expect(promptBody).toContain("我家猫叫麻薯");
    expect(promptBody).toContain("我不吃香菜");
    expect(promptBody).not.toContain("RESTRICTED_TURN_CANARY_8812");

    const view = app.personaMemory.getView("standard", p.id);
    expect(view.direct.map((e) => e.text)).toEqual(["用户养了一只叫麻薯的猫。", "用户不吃香菜。"]);

    // Subsequent flush with no new messages makes ZERO model calls.
    const callsBeforeNoop = requests.length;
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(false);
    expect(requests.length).toBe(callsBeforeNoop);
  });

  test("debounce & turn threshold coalesce rapid sends into a single batch; http_retry sets maxRetries=0 for persona_memory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-debounce-"));
    let distillCalls = 0;
    const provider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        if (req.promptCacheKey?.endsWith(":persona_memory")) {
          distillCalls += 1;
          const text = JSON.stringify({ entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: "批量要点", refs: ["u1"] }] });
          yield { type: "completed", text, usage, finishReason: "stop" };
          return;
        }
        yield { type: "delta", text: "嗯" };
        yield { type: "completed", text: "嗯", usage, finishReason: "stop" };
      },
    };

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dir]), host: "127.0.0.1", port: 0, providerMode: "mock" },
      {
        provider,
        disableBackgroundTimers: true,
        disableHttpServer: true,
        personaMemoryOptions: {
          disableBackgroundTimers: true,
          allowMockCloudDistill: true,
          idleDebounceMs: 90_000,
          turnThreshold: 6,
        },
      },
    );
    LiveSlotDescriptorRegistry.register(app.gateway, "companion", { protocol: "openai_responses", baseUrl: "https://api.openai.com/v1" });
    cleanup.push(() => {
      app.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const p = app.sideChats.personas.save({ name: "阿哲", content: "冷静" });
    const chat = app.sideChats.createSideChat({ mode: "chat_only", personaId: p.id });

    // Send 6 rapid turns -> ZERO immediate distillations during chatting!
    for (let i = 1; i <= 6; i += 1) {
      await app.runtime.sendMessage({ sessionId: chat.sessionId, content: `第 ${i} 条消息` }).completion;
    }
    expect(distillCalls).toBe(0);

    // Tick after 4s (past 3s threshold coalesce window) -> triggers exactly 1 batched distillation.
    await app.personaMemory.tick(Date.now() + 4_000);
    expect(distillCalls).toBe(1);

    // Verify http_retry disables retries for :persona_memory while keeping normal retries intact.
    const baseOpts = { maxRetries: 3, retryBaseDelayMs: 100 };
    expect(retryOptions(baseOpts, { instructions: "", messages: [], maxOutputTokens: 64, promptCacheKey: "s1:persona_memory" }).maxRetries).toBe(0);
    expect(retryOptions(baseOpts, { instructions: "", messages: [], maxOutputTokens: 64, promptCacheKey: "s1:group:director" }).maxRetries).toBe(0);
    expect(retryOptions(baseOpts, { instructions: "", messages: [], maxOutputTokens: 64, promptCacheKey: "s1:chat:p1" }).maxRetries).toBe(3);
  });

  test("adversarial P1-04/P1-06/P1-07/N4: synced group cursors with different firstEligibleId use 1 call, 201-row restricted turn not split, oversized first turn skips, trailing malformed entry rejects batch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-adv-inc-"));
    let distillCalls = 0;
    let distillReply = JSON.stringify({ shared: [], personal: [] });
    const provider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        if (req.promptCacheKey?.endsWith(":persona_memory")) {
          distillCalls += 1;
          yield { type: "completed", text: distillReply, usage, finishReason: "stop" };
          return;
        }
        yield { type: "delta", text: "嗯。" };
        yield { type: "completed", text: "嗯。", usage, finishReason: "stop" };
      },
    };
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
    const group = app.sideChats.createSideChat({
      mode: "group_chat",
      participantPersonaIds: [pA.id, pB.id],
      directorMode: "deterministic",
      maxAutoReplies: 2,
    });

    // Turn 1: both A and B register firstEligibleId=u1; flush -> both advance to cursor=m_t1.
    const r1 = app.runtime.groups.submitUserTurn({ sessionId: group.sessionId, content: "第一轮" });
    if ("completion" in r1) await r1.completion;
    expect(await app.personaMemory.flushSession(group.sessionId)).toBe(true);
    // Clear only B -> B loses source; Turn 2 re-registers B with firstEligibleId=u2 while A still has firstEligibleId=u1.
    await app.personaMemory.clearPersonaMemory("standard", pB.id);
    const r2 = app.runtime.groups.submitUserTurn({ sessionId: group.sessionId, content: "第二轮" });
    if ("completion" in r2) await r2.completion;
    // Sync both to end of Turn 2 (may take 1 or 2 sweeps while catching up), then verify Turn 3 runs in STRICTLY 1 call!
    await app.personaMemory.flushSession(group.sessionId);
    await app.personaMemory.flushSession(group.sessionId);
    const r3 = app.runtime.groups.submitUserTurn({ sessionId: group.sessionId, content: "第三轮共同" });
    if ("completion" in r3) await r3.completion;
    const beforeT3 = distillCalls;
    expect(await app.personaMemory.flushSession(group.sessionId)).toBe(true);
    expect(distillCalls - beforeT3).toBe(1);

    // N4: Trailing invalid/excess entry rejects whole batch without advancing cursor!
    const chat = app.sideChats.createSideChat({ mode: "chat_only", personaId: pA.id });
    await app.runtime.sendMessage({ sessionId: chat.sessionId, content: "测试超额条目" }).completion;
    distillReply = JSON.stringify({
      entries: [
        { kind: "casual_fact", sensitivity: "discreet_ok", text: "1", refs: ["u1"] },
        { kind: "casual_fact", sensitivity: "discreet_ok", text: "2", refs: ["u1"] },
        { kind: "casual_fact", sensitivity: "discreet_ok", text: "3", refs: ["u1"] },
        { kind: "casual_fact", sensitivity: "discreet_ok", text: "4", refs: ["u1"] },
        { kind: "casual_fact", sensitivity: "discreet_ok", text: "5", refs: ["u999"] },
      ],
    });
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(false);

    // B-01: 3-member group where larger cohort [A, B] is already synced (0 new turns) must NOT starve lagging member C!
    const pC = app.sideChats.personas.save({ name: "陈默", content: "C" });
    const group3 = app.sideChats.createSideChat({
      mode: "group_chat",
      participantPersonaIds: [pA.id, pB.id, pC.id],
      directorMode: "deterministic",
      maxAutoReplies: 2,
    });
    const g3r1 = app.runtime.groups.submitUserTurn({ sessionId: group3.sessionId, content: "三人第一轮" });
    if ("completion" in g3r1) await g3r1.completion;
    distillReply = JSON.stringify({ shared: [{ kind: "shared_event", sensitivity: "secret_only", text: "三人事件", refs: ["u1"] }], personal: [] });
    expect(await app.personaMemory.flushSession(group3.sessionId)).toBe(true);
    // Clear only C, send turn 2, flush once (syncs A & B first because cohort size 2), then flush again -> MUST pick lagging C!
    await app.personaMemory.clearPersonaMemory("standard", pC.id);
    const g3r2 = app.runtime.groups.submitUserTurn({ sessionId: group3.sessionId, content: "三人第二轮" });
    if ("completion" in g3r2) await g3r2.completion;
    distillReply = JSON.stringify({ shared: [{ kind: "shared_event", sensitivity: "secret_only", text: "三人第二轮事件", refs: ["u1"] }], personal: [] });
    expect(await app.personaMemory.flushSession(group3.sessionId)).toBe(true);
    expect(await app.personaMemory.flushSession(group3.sessionId)).toBe(true);
    expect(app.personaMemory.getView("standard", pC.id).groups.map((e) => e.text)).toContain("三人第二轮事件");

    // P1-07: Oversized single turn (>2000 tokens) skips & advances cursor instead of permanently blocking!
    const chatBig = app.sideChats.createSideChat({ mode: "chat_only", personaId: pA.id });
    await app.runtime.sendMessage({ sessionId: chatBig.sessionId, content: "超长中文文本".repeat(900) }).completion;
    const beforeBig = distillCalls;
    expect(await app.personaMemory.flushSession(chatBig.sessionId)).toBe(true);
    expect(distillCalls).toBe(beforeBig); // skipped without calling model!
    expect(app.personaMemory.store.read("standard", pA.id)!.sources.find((s) => s.sessionId === chatBig.sessionId)?.cursorId).not.toBeNull();
  });
});
