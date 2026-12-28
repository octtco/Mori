import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";
import { LiveSlotDescriptorRegistry } from "../src/agent/execution/side_chat_model.ts";
import { PersonaConflict } from "../src/agent/execution/persona_store.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const usage = { inputTokens: 12, cachedTokens: 0, outputTokens: 12, estimatedCostUsd: 0 };
const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

describe("Batch 2 — Anti-Resurrection, Supersede, Deletion, T5 Forget & Backup/Restore", () => {
  test("in-flight distillation released AFTER clear is rejected via generation mismatch and old history never resurrects", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-race-"));
    let distillGate: { resolve: (text: string) => void } | null = null;
    let distillStarted: (() => void) | null = null;
    const distillStartedPromise = new Promise<void>((r) => { distillStarted = r; });

    const provider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        if (req.promptCacheKey?.endsWith(":persona_memory")) {
          distillStarted?.();
          const text = await new Promise<string>((resolve) => { distillGate = { resolve }; });
          yield { type: "completed", text, usage, finishReason: "stop" };
          return;
        }
        yield { type: "delta", text: "好的。" };
        yield { type: "completed", text: "好的。", usage, finishReason: "stop" };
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

    const p = app.sideChats.personas.save({ name: "林晚", content: "温柔" });
    const chat = app.sideChats.createSideChat({ mode: "chat_only", personaId: p.id });
    await app.runtime.sendMessage({ sessionId: chat.sessionId, content: "OLD_SECRET_BEFORE_CLEAR_5512" }).completion;

    // Start in-flight distillation and pause inside fake provider.
    const flushPromise = app.personaMemory.flushSession(chat.sessionId);
    await distillStartedPromise;

    // User clears memory while distillation is in-flight.
    const clearPromise = app.personaMemory.clearPersonaMemory("standard", p.id);
    // Release stale model response right as clear runs.
    distillGate!.resolve(JSON.stringify({
      entries: [{ kind: "casual_fact", sensitivity: "secret_only", text: "OLD_SECRET_BEFORE_CLEAR_5512", refs: ["u1"] }],
    }));
    await Promise.all([flushPromise, clearPromise]);

    // Memory MUST remain empty; flushing again must NOT re-scan old pre-clear messages!
    expect(app.personaMemory.getView("standard", p.id).direct).toEqual([]);
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(false);
    expect(app.personaMemory.getView("standard", p.id).direct).toEqual([]);
  });

  test("supersede (edit/regenerate) revokes affected batchRange entries, session delete removes only that session, persona delete cleans files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-lifecycle-"));
    let distillReply = "";
    const provider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        if (req.promptCacheKey?.endsWith(":persona_memory")) {
          yield { type: "completed", text: distillReply, usage, finishReason: "stop" };
          return;
        }
        yield { type: "delta", text: "收到。" };
        yield { type: "completed", text: "收到。", usage, finishReason: "stop" };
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
    const direct1 = app.sideChats.createSideChat({ mode: "chat_only", personaId: pA.id });
    const direct2 = app.sideChats.createSideChat({ mode: "chat_only", personaId: pA.id });

    const t1 = app.runtime.sendMessage({ sessionId: direct1.sessionId, content: "第一句" });
    await t1.completion;
    const t2 = app.runtime.sendMessage({ sessionId: direct1.sessionId, content: "第二句会被编辑" });
    await t2.completion;

    // Even if model only cites u1, batchRange covers [t1.userMessage .. t2.assistant]!
    distillReply = JSON.stringify({
      entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: "来自两轮合并批次", refs: ["u1"] }],
    });
    expect(await app.personaMemory.flushSession(direct1.sessionId)).toBe(true);
    expect(app.personaMemory.getView("standard", pA.id).direct).toHaveLength(1);

    // Supersede starting from t2 -> batchRange intersects superseded IDs -> entry MUST be revoked!
    const supIds = app.db.supersedeMessagesFrom(direct1.sessionId, t2.userMessage.id, "edit");
    await app.personaMemory.onMessagesSuperseded(direct1.sessionId, supIds);
    expect(app.personaMemory.getView("standard", pA.id).direct).toEqual([]);

    // Populate memories in BOTH direct2 and a group chat, then delete direct2 -> only direct2 memory disappears.
    await app.runtime.sendMessage({ sessionId: direct2.sessionId, content: "私聊2事实" }).completion;
    distillReply = JSON.stringify({
      entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: "来自私聊2", refs: ["u1"] }],
    });
    expect(await app.personaMemory.flushSession(direct2.sessionId)).toBe(true);

    const group = app.sideChats.pullGroupFromDirect(direct1.sessionId, { additionalPersonaIds: [pB.id], directorMode: "deterministic", maxAutoReplies: 2 }).sideChat;
    const relay = app.runtime.groups.submitUserTurn({ sessionId: group.sessionId, content: "群聊计划" });
    if ("completion" in relay) await relay.completion;
    distillReply = JSON.stringify({
      shared: [{ kind: "shared_event", sensitivity: "secret_only", text: "来自群聊", refs: ["u1"] }],
      personal: [],
    });
    expect(await app.personaMemory.flushSession(group.sessionId)).toBe(true);
    expect(app.personaMemory.getView("standard", pA.id).direct).toHaveLength(1);
    expect(app.personaMemory.getView("standard", pA.id).groups).toHaveLength(1);

    await app.sideChats.deleteSideChat(direct2.sessionId);
    expect(app.personaMemory.getView("standard", pA.id).direct).toEqual([]);
    expect(app.personaMemory.getView("standard", pA.id).groups).toHaveLength(1);

    // Non-forced persona delete throws 409 conflict and preserves memory; force=true cleans memory file.
    expect(() => app.sideChats.personas.delete(pA.id, false)).toThrow(PersonaConflict);
    expect(app.personaMemory.getView("standard", pA.id).groups).toHaveLength(1);

    app.sideChats.personas.delete(pA.id, true);
    expect(fs.existsSync(path.join(dir, "persona_memory", "standard", `${pA.id}.md`))).toBe(false);
  });

  test("T5 forget scrubs matching persona memory silently and T6 manifest backup/restore excludes and clears derived memory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-backup-"));
    let distillReply = "";
    const provider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        if (req.promptCacheKey?.endsWith(":persona_memory")) {
          yield { type: "completed", text: distillReply, usage, finishReason: "stop" };
          return;
        }
        yield { type: "delta", text: "明白。" };
        yield { type: "completed", text: "明白。", usage, finishReason: "stop" };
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

    const p = app.sideChats.personas.save({ name: "林晚", content: "温柔" });
    const chat = app.sideChats.createSideChat({ mode: "chat_only", personaId: p.id });
    // Batch 1: unrelated preference (must survive T5 forget of Turn 2's token).
    await app.runtime.sendMessage({ sessionId: chat.sessionId, content: "平时回复请尽量简洁" }).completion;
    distillReply = JSON.stringify({
      entries: [
        { kind: "preference", sensitivity: "discreet_ok", text: "喜欢简洁回复", refs: ["u1"] },
      ],
    });
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(true);

    // Batch 2: contains the forget target token (entire Turn 2 batch must be revoked on T5 forget).
    await app.runtime.sendMessage({ sessionId: chat.sessionId, content: "我最喜欢紫阳花 FORGET_TOKEN_7721" }).completion;
    distillReply = JSON.stringify({
      entries: [
        { kind: "casual_fact", sensitivity: "discreet_ok", text: "喜欢紫阳花 FORGET_TOKEN_7721", refs: ["u1"] },
      ],
    });
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(true);

    // T5 forget by matchText removes matching entry without exposing persona memory counts in ForgetReport.
    const report = app.forgetAndBackup.forget({ matchText: "FORGET_TOKEN_7721" });
    expect((report as unknown as Record<string, unknown>).scrubbedPersonaMemoryFiles).toBeUndefined();
    expect(app.personaMemory.getView("standard", p.id).direct.map((e) => e.text)).toEqual(["喜欢简洁回复"]);

    // T6 manifest backup MUST NOT bundle persona_memory/.
    const snap = app.forgetAndBackup.createManifestBackup("batch2_test");
    const manifest = JSON.parse(fs.readFileSync(snap.manifestPath, "utf8")) as { files: Array<{ relPath: string }> };
    expect(manifest.files.some((f) => f.relPath.includes("persona_memory"))).toBe(false);

    // Manifest restore clears derived persona memory cleanly so nothing resurrects.
    const restored = app.forgetAndBackup.restoreFromManifestBackup(snap.snapshotDir);
    expect(restored.ok).toBe(true);
    expect(app.personaMemory.getView("standard", p.id).direct).toEqual([]);

    // Paused background (restore_paused=true) prevents new distillations.
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(false);
    await app.shutdownGracefully(500);
  });

  test("adversarial P0/P1: interior-batch forget, 2-char Chinese forget, pending-turn forget, post-swap failure fail-closed, and regenerate rewind", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-adv-"));
    let distillReply = "";
    const provider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        if (req.promptCacheKey?.endsWith(":persona_memory")) {
          yield { type: "completed", text: distillReply, usage, finishReason: "stop" };
          return;
        }
        yield { type: "delta", text: "好的。" };
        yield { type: "completed", text: "好的。", usage, finishReason: "stop" };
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

    const p = app.sideChats.personas.save({ name: "林晚", content: "温柔" });
    const chat = app.sideChats.createSideChat({ mode: "chat_only", personaId: p.id });
    const t1 = app.runtime.sendMessage({ sessionId: chat.sessionId, content: "第一句喜欢咖啡" });
    await t1.completion;
    const t2 = app.runtime.sendMessage({ sessionId: chat.sessionId, content: "中间秘密消息" });
    await t2.completion;
    const t3 = app.runtime.sendMessage({ sessionId: chat.sessionId, content: "第三句准备离职" });
    await t3.completion;

    // Model cites only u1 & u3 (omits interior u2), batchRange spans t1..t3.
    distillReply = JSON.stringify({
      entries: [
        { kind: "casual_fact", sensitivity: "discreet_ok", text: "三轮综合摘要", refs: ["u1"] },
        { kind: "boundary", sensitivity: "secret_only", text: "用户准备离职", refs: ["u3"] },
      ],
    });
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(true);
    expect(app.personaMemory.getView("standard", p.id).direct).toHaveLength(2);

    // P0-01a: Forgetting interior message t2 MUST revoke batchRange [t1..t3] even though refs didn't cite t2!
    app.forgetAndBackup.forget({ sourceRef: `message:${t2.userMessage.id}` });
    expect(app.personaMemory.getView("standard", p.id).direct).toEqual([]);
    // Must not re-distill forgotten history!
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(false);

    // P0-01b: 2-char Chinese matchText ("离职") scrubs BOTH distilled entries AND pending un-distilled turns!
    await app.runtime.sendMessage({ sessionId: chat.sessionId, content: "我打算离职了" }).completion;
    app.forgetAndBackup.forget({ matchText: "离职" });
    expect(await app.personaMemory.flushSession(chat.sessionId)).toBe(false);
    expect(app.personaMemory.getView("standard", p.id).direct).toEqual([]);

    // P1-01: Regenerating first assistant reply rewinds cursor to null so firstEligibleId is re-included!
    const chat2 = app.sideChats.createSideChat({ mode: "chat_only", personaId: p.id });
    const r1 = app.runtime.sendMessage({ sessionId: chat2.sessionId, content: "首轮事实麻薯" });
    const r1Res = await r1.completion;
    distillReply = JSON.stringify({
      entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: "麻薯旧回复", refs: ["u1"] }],
    });
    expect(await app.personaMemory.flushSession(chat2.sessionId)).toBe(true);
    const sup = app.db.supersedeMessagesFrom(chat2.sessionId, r1Res.assistantMessage.id, "regenerate");
    app.personaMemory.onMessagesSupersededSync(chat2.sessionId, sup);
    expect(app.personaMemory.store.read("standard", p.id)!.sources.find((s) => s.sessionId === chat2.sessionId)?.cursorId).toBeNull();
    await app.runtime.retryUserMessage({ sessionId: chat2.sessionId, userMessageId: r1.userMessage.id }).completion;
    distillReply = JSON.stringify({
      entries: [{ kind: "casual_fact", sensitivity: "discreet_ok", text: "麻薯新回复", refs: ["u1"] }],
    });
    expect(await app.personaMemory.flushSession(chat2.sessionId)).toBe(true);
    expect(app.personaMemory.getView("standard", p.id).direct.map((e) => e.text)).toContain("麻薯新回复");

    // P0-04: Post-swap failure followed by a second pre-swap failure MUST stay fail-closed!
    app.personaMemory.beginRestore();
    app.personaMemory.markRestoreSwapped();
    app.personaMemory.finishRestore(false);
    expect(app.personaMemory.store.isRestoring()).toBe(true);
    // Second restore fails BEFORE database swap -> must NOT unlock the swapped freeze!
    app.personaMemory.beginRestore();
    app.personaMemory.finishRestore(false);
    expect(app.personaMemory.store.isRestoring()).toBe(true);
    // Clean recovery clears derived memory and releases lock.
    app.personaMemory.finishRestore(true);
    expect(app.personaMemory.store.isRestoring()).toBe(false);
    expect(app.personaMemory.getView("standard", p.id).direct).toEqual([]);

    // P0-01: Paraphrased entry revoked by raw matchText AND regenerate cannot rewind past forgetFloorId!
    const chat3 = app.sideChats.createSideChat({ mode: "chat_only", personaId: p.id });
    const f1 = app.runtime.sendMessage({ sessionId: chat3.sessionId, content: "我爱吃抹茶" });
    await f1.completion;
    distillReply = JSON.stringify({ entries: [{ kind: "preference", sensitivity: "discreet_ok", text: "爱吃抹茶", refs: ["u1"] }] });
    expect(await app.personaMemory.flushSession(chat3.sessionId)).toBe(true);
    const f2 = app.runtime.sendMessage({ sessionId: chat3.sessionId, content: "我打算离职了" });
    const f2Res = await f2.completion;
    distillReply = JSON.stringify({ entries: [{ kind: "boundary", sensitivity: "secret_only", text: "用户准备辞职", refs: ["u1"] }] });
    expect(await app.personaMemory.flushSession(chat3.sessionId)).toBe(true);
    // Forget by original word "离职" -> revokes paraphrased "用户准备辞职" while keeping "爱吃抹茶" + sets forgetFloorId!
    app.forgetAndBackup.forget({ matchText: "离职" });
    expect(app.personaMemory.getView("standard", p.id).direct.map((e) => e.text)).toEqual(["爱吃抹茶"]);
    // Regenerating f2 assistant reply MUST NOT rewind cursor past forgetFloorId to re-distill "我打算离职了"!
    const f2Sup = app.db.supersedeMessagesFrom(chat3.sessionId, f2Res.assistantMessage.id, "regenerate");
    app.personaMemory.onMessagesSupersededSync(chat3.sessionId, f2Sup);
    await app.runtime.retryUserMessage({ sessionId: chat3.sessionId, userMessageId: f2.userMessage.id }).completion;
    expect(await app.personaMemory.flushSession(chat3.sessionId)).toBe(false);
    expect(app.personaMemory.getView("standard", p.id).direct.map((e) => e.text)).toEqual(["爱吃抹茶"]);
  });
});
