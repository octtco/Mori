import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CognitiveIndex } from "../src/agent/cognition/cognitive_index.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import {
  buildConversationItems,
  createAcpRosterContextContributor,
  saveUploadedImage,
} from "../src/agent/core/context_builder.ts";
import { SegmentedContextStore } from "../src/agent/core/segmented_context.ts";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { IdentityStore } from "../src/agent/identity/identity_store.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import { ForgetAndBackupService } from "../src/agent/orchestration/forget_and_backup.ts";
import { LearningWorker, type LearningContextPacket } from "../src/agent/orchestration/learning_worker.ts";
import { AnthropicMessagesProvider } from "../src/agent/providers/anthropic.ts";
import { OpenAIChatCompletionsProvider } from "../src/agent/providers/chat_completions.ts";
import { OpenAIResponsesProvider } from "../src/agent/providers/openai.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import { KernelToolGateway, PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk, ToolDescriptor } from "../src/types.ts";

process.env.ASSISTANT_DISABLE_KEYCHAIN = "1";
const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sse(events: unknown[]): Response {
  const body = events
    .map((ev) => (typeof ev === "string" ? `data: ${ev}\n\n` : `data: ${JSON.stringify(ev)}\n\n`))
    .join("");
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function drain(gen: AsyncGenerator<ModelStreamChunk>): Promise<ModelStreamChunk[]> {
  const out: ModelStreamChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Prompt Cache Stability, Prefix Monotonicity & Performance", () => {
  test("1. chat_completions sends prompt_cache_key on custom_relay for GPT/OpenAI-compat models with 400 retry fallback", async () => {
    const sent: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
    const relay = new OpenAIChatCompletionsProvider({
      apiKey: "test-key",
      vendor: "custom_relay",
      model: "gpt-6.3-astra",
      fetchImpl: (async (_url, init) => {
        sent.push({ body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
        return sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]);
      }) as typeof fetch,
    });
    await drain(relay.stream({
      sessionId: "sess_relay_1",
      promptCacheKey: "sess_relay_1",
      instructions: "System",
      messages: [{ role: "user", content: "hello" }],
      maxOutputTokens: 128,
    }));
    expect(sent[0]?.body.prompt_cache_key).toBe("sess_relay_1");
    expect(sent[0]?.headers.get("session_id")).toBe("sess_relay_1");

    // Non-OpenAI model on custom_relay does NOT blindly send prompt_cache_key
    const nonGptSent: Array<Record<string, unknown>> = [];
    const nonGptRelay = new OpenAIChatCompletionsProvider({
      apiKey: "test-key",
      vendor: "custom_relay",
      model: "qwen-2.5-72b",
      fetchImpl: (async (_url, init) => {
        nonGptSent.push(JSON.parse(String(init?.body)));
        return sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]);
      }) as typeof fetch,
    });
    await drain(nonGptRelay.stream({
      sessionId: "sess_qwen",
      promptCacheKey: "sess_qwen",
      instructions: "System",
      messages: [{ role: "user", content: "hello" }],
      maxOutputTokens: 128,
    }));
    expect(nonGptSent[0]?.prompt_cache_key).toBeUndefined();

    // Strict relay rejecting BOTH prompt_cache_key and stream_options recovers automatically & latches off prompt_cache_key
    const strictSent: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
    const retryCodes: string[] = [];
    const strictRelay = new OpenAIChatCompletionsProvider({
      apiKey: "test-key",
      vendor: "custom_relay",
      model: "openai/gpt-5",
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        strictSent.push({ body, headers: new Headers(init?.headers) });
        if (Object.hasOwn(body, "prompt_cache_key")) {
          return new Response('{"error":{"message":"Unknown parameter: prompt_cache_key"}}', { status: 400 });
        }
        if (Object.hasOwn(body, "stream_options")) {
          return new Response('{"error":{"message":"Unknown parameter: stream_options"}}', { status: 400 });
        }
        return sse([{ choices: [{ delta: { content: "recovered" }, finish_reason: "stop" }] }, "[DONE]"]);
      }) as typeof fetch,
    });
    const chunks = await drain(strictRelay.stream({
      sessionId: "sess_strict",
      promptCacheKey: "sess_strict",
      instructions: "System",
      messages: [{ role: "user", content: "hi" }],
      maxOutputTokens: 128,
      onRetry: (d) => { if (d?.code) retryCodes.push(d.code); },
    }));
    expect(strictSent).toHaveLength(3);
    expect(strictSent[0]?.body.prompt_cache_key).toBe("sess_strict");
    expect(strictSent[1]?.body.prompt_cache_key).toBeUndefined();
    expect(strictSent[1]?.headers.get("session_id")).toBeNull();
    expect(strictSent[2]?.body.stream_options).toBeUndefined();
    expect(chunks.at(-1)).toMatchObject({ type: "completed", text: "recovered" });

    // Second call on the same provider instance skips prompt_cache_key immediately (0 extra 400 round-trip)
    await drain(strictRelay.stream({
      sessionId: "sess_strict",
      promptCacheKey: "sess_strict",
      instructions: "System",
      messages: [{ role: "user", content: "second" }],
      maxOutputTokens: 128,
    }));
    expect(strictSent[3]?.body.prompt_cache_key).toBeUndefined();
  });

  test("2. anthropic.ts places Breakpoint #3 on last stable history message and Breakpoint #4 on tail", async () => {
    const payloads: Array<{ messages: Array<{ role: string; content: Array<Record<string, unknown>> }> }> = [];
    const provider = new AnthropicMessagesProvider({
      apiKey: "test-key",
      model: "claude-sonnet-4-6",
      fetchImpl: (async (_url, init) => {
        payloads.push(JSON.parse(String(init?.body)));
        return sse([{ type: "message_stop" }]);
      }) as typeof fetch,
    });

    const wrappedTurn2 = [
      "[TURN CONTEXT — dynamic per-turn recall, not system policy]",
      '<harness_turn_context snapshot_time="2026-12-21 10:00 +08:00" source="system_runtime">',
      "[LONG-TERM MEMORY]\n- user prefers oolong tea",
      "</harness_turn_context>",
      "[/TURN CONTEXT]",
      "",
      "[2026-12-21 10:00 +08:00 | id=msg_u2]\n推荐一杯下午茶",
    ].join("\n");

    await drain(provider.stream({
      instructions: "Static system prompt",
      messages: [],
      items: [
        { type: "message", role: "user", content: "[2026-12-21 09:55 +08:00 | id=msg_u1]\n你好" },
        { type: "message", role: "assistant", content: "你好，有什么可以帮你的？" },
        { type: "message", role: "user", content: wrappedTurn2 },
      ],
      currentTurnItemStart: 2,
      maxOutputTokens: 256,
    }));

    const msgs = payloads[0]!.messages;
    expect(msgs).toHaveLength(3);
    // msg[1] is the last stable historical assistant message -> gets Breakpoint #3!
    expect(msgs[1]!.content[0]!.cache_control).toEqual({ type: "ephemeral" });
    // msg[2] has 2 blocks: <system-reminder> (NO breakpoint!) and user text (Breakpoint #4!)
    expect(msgs[2]!.content).toHaveLength(2);
    expect(msgs[2]!.content[0]!.cache_control).toBeUndefined();
    expect(msgs[2]!.content[1]!.cache_control).toEqual({ type: "ephemeral" });
  });

  test("3. Append-only cross-turn wire prefix monotonicity, block deduplication, PrefixCacheTracker, and revocation safety", async () => {
    const dataDir = makeTempDir("pa-cache-mono-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const traceStore = new TraceStore({ dataDir });
    cleanups.push(() => { traceStore.close(); db.close(); });

    const vault = new MarkdownVault(dataDir);
    const cognitiveIndex = new CognitiveIndex(db, vault);
    const forgetSvc = new ForgetAndBackupService(db, cognitiveIndex, undefined, traceStore);
    const budget = new BudgetLedger(db, { dailyLimitUsd: 10, turnLimitUsd: 2 });
    const capturedRequests: ModelProviderRequest[] = [];
    const wireInputs: Array<Array<Record<string, unknown>>> = [];

    const openAiAdapter = new OpenAIResponsesProvider({
      apiKey: "test",
      model: "gpt-6.3-astra",
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { input: Array<Record<string, unknown>> };
        wireInputs.push(body.input);
        return sse([
          {
            type: "response.completed",
            response: {
              id: `resp_${wireInputs.length}`,
              status: "completed",
              output: [],
              usage: { input_tokens: 2000, output_tokens: 30, input_tokens_details: { cached_tokens: wireInputs.length > 1 ? 1500 : 0 } },
            },
          },
        ]);
      }) as typeof fetch,
    });

    const recordingProvider: ModelProvider = {
      name: "openai",
      model: "gpt-6.3-astra",
      isMock: false,
      async *stream(req) {
        capturedRequests.push(structuredClone({ ...req, signal: undefined, onRetry: undefined }));
        for await (const c of openAiAdapter.stream(req)) yield c;
      },
    };

    const gateway = new KernelGateway({ db, budget, provider: recordingProvider, maxOutputTokensCap: 2048, traceSink: traceStore.createKernelTraceSink() });
    let rosterText = "[AVAILABLE ACP ROSTER]\n- agy [ready, role=general_coding]\n[/AVAILABLE ACP ROSTER]";
    let activeMemoId: string | null = null;
    const runtime = new AssistantRuntime({
      db,
      gateway,
      traceStore,
      contextContributors: [
        createAcpRosterContextContributor(() => rosterText),
        {
          name: "test_memory",
          contribute: () => {
            if (!activeMemoId) return null;
            return {
              text: "[LONG-TERM MEMORY]\n- 喜欢喝热乌龙茶\n[/LONG-TERM MEMORY]",
              dataClass: "personal",
              recalledMemoryIds: [activeMemoId],
            };
          },
        },
      ],
    });

    const session = db.getOrCreatePrimaryBotSession();
    const note = cognitiveIndex.upsertNoteAndSync({
      slug: "tea-preference",
      title: "茶饮偏好",
      body: "喜欢喝热乌龙茶",
      visibility: { kind: "global" },
      scope: { domain: "饮食" },
      sourceRefs: ["message:seed_tea"],
    });
    expect(note.ok).toBe(true);
    activeMemoId = note.ok ? note.document.id : null;

    // Turn 1: emits acp_roster + test_memory -> persisted in userMessage.metadata.turnContextSnapshot
    const t1 = await runtime.sendMessage({ sessionId: session.id, content: "第一轮你好" }).completion;
    expect(t1.error).toBeUndefined();
    expect(wireInputs[0]!.length).toBe(2); // developer + user
    expect(wireInputs[0]![0]!.role).toBe("developer");

    // Turn 2: SAME roster + SAME memory -> Turn 1 prefix is 100% byte-identical, AND Turn 2 deduplicates unchanged blocks!
    const t2 = await runtime.sendMessage({ sessionId: session.id, content: "第二轮继续聊" }).completion;
    expect(t2.error).toBeUndefined();
    expect(wireInputs[1]!.slice(0, wireInputs[0]!.length)).toEqual(wireInputs[0]!);
    // Turn 2 has NO redundant duplicate [AVAILABLE ACP ROSTER] or [LONG-TERM MEMORY] at tail!
    expect(capturedRequests[1]!.messages.at(-1)!.content).not.toContain("[AVAILABLE ACP ROSTER]");
    expect(capturedRequests[1]!.messages.at(-1)!.content).not.toContain("[LONG-TERM MEMORY]");
    // Agent-layer PrefixCacheTracker confirms strict append-only monotonicity!
    const checkT2 = runtime.getLastPrefixCacheCheck(session.id);
    expect(checkT2?.driftReason).toBe("none");
    expect(checkT2?.firstDivergentItemIndex).toBeNull();
    expect(checkT2?.commonPrefixRatio).toBe(1);

    // Turn 3: Roster mutates -> Turn 2's entire wire input is STILL a 100% byte-identical prefix of Turn 3!
    rosterText = "[AVAILABLE ACP ROSTER]\n- agy [ready, role=general_coding]\n- codex [ready, role=strict_review]\n[/AVAILABLE ACP ROSTER]";
    const t3 = await runtime.sendMessage({ sessionId: session.id, content: "第三轮看下代理" }).completion;
    expect(t3.error).toBeUndefined();
    expect(wireInputs[2]!.slice(0, wireInputs[1]!.length)).toEqual(wireInputs[1]!);
    expect(capturedRequests[2]!.messages.at(-1)!.content).toContain("codex");
    expect(runtime.getLastPrefixCacheCheck(session.id)?.driftReason).toBe("none");

    // Stored SQLite message content remains clean user utterances
    expect(db.listMessages(session.id).filter((m) => m.role === "user").map((m) => m.content))
      .toEqual(["第一轮你好", "第二轮继续聊", "第三轮看下代理"]);

    // Verify `cache_prefix` trace spans were recorded cleanly
    traceStore.flush();
    const cacheSpans = db.listTurnTraces(10, session.id).map((tr) => tr.metadata.prefixCache);
    expect(cacheSpans.length).toBe(3);
    expect((cacheSpans[0] as { driftReason: string }).driftReason).toBe("none");

    // T5 Forget safety: forgetting the tea note suppresses replaying Turn 1's snapshot containing that note!
    forgetSvc.forget({ itemId: activeMemoId!, reason: "user_forgot_tea" });
    activeMemoId = null;
    await runtime.sendMessage({ sessionId: session.id, content: "第四轮确认遗忘" }).completion;
    expect(JSON.stringify(wireInputs[3])).not.toContain("喜欢喝热乌龙茶");
  });

  test("4. Preserves canonical tool callId on replay (only disambiguating collisions) and avoids mutating outputPreview", () => {
    const dataDir = makeTempDir("pa-callid-replay-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const session = db.getOrCreatePrimaryBotSession();

    const u1 = db.insertMessage({ sessionId: session.id, role: "user", content: "step 1", dataClass: "personal" });
    const a1 = db.insertMessage({
      sessionId: session.id,
      role: "assistant",
      content: "done 1",
      dataClass: "personal",
      metadata: {
        toolTrace: [
          { callId: "call_orig_99", toolName: "workspace_read", argsPreview: "{}", status: "completed", outputPreview: "exact output 1" },
        ],
      },
    });
    const u2 = db.insertMessage({ sessionId: session.id, role: "user", content: "step 2", dataClass: "personal" });
    const a2 = db.insertMessage({
      sessionId: session.id,
      role: "assistant",
      content: "done 2",
      dataClass: "personal",
      metadata: {
        toolTrace: [
          { callId: "call_orig_99", toolName: "workspace_read", argsPreview: "{}", status: "completed", outputPreview: "exact output 2" },
        ],
      },
    });

    const items = buildConversationItems({
      db,
      session,
      history: [u1, a1, u2, a2] as any,
      scope: "full_trust",
      availableTools: new Set(["workspace_read"]),
      itemMessageIds: new Map(),
    });
    const calls = items.filter((i) => i.type === "function_call");
    const outputs = items.filter((i) => i.type === "function_call_output");
    expect(calls.map((c) => c.callId)).toEqual(["call_orig_99", "call_orig_99_1"]);
    expect(outputs.map((o) => o.output)).toEqual(["exact output 1", "exact output 2"]);
  });

  test("5. LearningWorker orders static visibleItems before volatile nearbyDialogue and mandates habit-switch counterexamples", async () => {
    const packet1: LearningContextPacket = {
      sessionId: "sess_learn",
      visibility: { kind: "global" },
      projectId: null,
      taskKind: null,
      targetMessageIds: ["msg_1"],
      nearbyDialogue: [{ id: "msg_1", role: "user", content: "我每天喝冰美式", createdAt: "2026-12-21T01:00:00Z", target: true }],
      visibleItems: [
        { itemId: "wiki_z", version: 1, kind: "episode", entityKey: "e:z", title: "Z", currentStatus: "owned", domain: "d", summary: "s z" },
        { itemId: "cand_a", version: 1, kind: "candidate", entityKey: null, title: "A", currentStatus: null, domain: "饮食", summary: "只喝冰美式" },
      ],
    };
    const packet2: LearningContextPacket = {
      ...packet1,
      targetMessageIds: ["msg_2"],
      nearbyDialogue: [{ id: "msg_2", role: "user", content: "以后改喝热乌龙茶了", createdAt: "2026-12-21T02:00:00Z", target: true }],
      // Reversed order in input -> must sort deterministically by itemId!
      visibleItems: [...packet1.visibleItems].reverse(),
    };
    const prompt1 = LearningWorker.formatCacheStablePacketPrompt(packet1);
    const prompt2 = LearningWorker.formatCacheStablePacketPrompt(packet2);

    // visibleItems appears BEFORE volatile sessionId, targetMessageIds, and nearbyDialogue
    expect(prompt1.indexOf('"visibleItems"')).toBeLessThan(prompt1.indexOf('"sessionId"'));
    expect(prompt1.indexOf('"visibleItems"')).toBeLessThan(prompt1.indexOf('"targetMessageIds"'));
    expect(prompt1.indexOf('"visibleItems"')).toBeLessThan(prompt1.indexOf('"nearbyDialogue"'));
    // Prefix up through `"targetMessageIds"` is 100% byte-identical across turns in the same session!
    const splitIdx = prompt1.indexOf('"targetMessageIds"');
    expect(prompt1.slice(0, splitIdx)).toBe(prompt2.slice(0, splitIdx));
    expect(prompt1.indexOf('"cand_a"')).toBeLessThan(prompt1.indexOf('"wiki_z"'));

    // Cross-session prefix up through `"sessionId"` is 100% byte-identical even for DIFFERENT sessions!
    const packetOtherSession: LearningContextPacket = { ...packet2, sessionId: "sess_other_chat" };
    const promptOther = LearningWorker.formatCacheStablePacketPrompt(packetOtherSession);
    const sessSplitIdx = prompt1.indexOf('"sessionId"');
    expect(prompt1.slice(0, sessSplitIdx)).toBe(promptOther.slice(0, sessSplitIdx));

    // Live LearningWorker invocation shares ONE cacheLane="learning_extract" key across different bot sessions
    // and keeps static system prompt comfortably above the 1,024-token prompt cache threshold.
    const dataDir = makeTempDir("pa-learn-prompt-");
    const captured: ModelProviderRequest[] = [];
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      {
        disableBackgroundTimers: true,
        disableHttpServer: true,
        env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" },
        pimBackend: new InMemoryPimBackend(),
        secretStore: new LocalFileSecretStore(dataDir),
        provider: {
          name: "custom_relay",
          model: "gpt-6.3-astra",
          isMock: false,
          async *stream(req) {
            captured.push(req);
            yield {
              type: "completed",
              text: JSON.stringify({ decisions: [] }),
              usage: { inputTokens: 1400, cachedTokens: 1280, outputTokens: 10, estimatedCostUsd: 0.0001 },
              finishReason: "stop",
            };
          },
        },
      },
    );
    cleanups.push(() => app.shutdownGracefully(1000));
    const session = app.db.getOrCreatePrimaryBotSession();
    const freshSession = app.db.createSession({ kind: "bot", channel: "web", title: "日常闲聊B" });
    const msg = app.db.insertMessage({
      sessionId: session.id,
      role: "user",
      content: "以后不再喝冰美式，改喝热乌龙茶了",
      dataClass: "personal",
      metadata: { learningEligible: true },
    });
    const msg2 = app.db.insertMessage({
      sessionId: freshSession.id,
      role: "user",
      content: "最近换成了 MacBook 自带键盘",
      dataClass: "personal",
      metadata: { learningEligible: true },
    });
    app.db.enqueueLearningEvent({
      eventType: "turn_learning_extract",
      idempotencyKey: `turn_learn:${msg.id}`,
      sessionId: session.id,
      visibility: { kind: "global" },
      sourceRefs: [`message:${msg.id}`],
      payload: { userMessageId: msg.id, requiresModel: true },
      pinnedProvider: "custom_relay",
      pinnedModel: "gpt-6.3-astra",
      pinnedSlot: "companion",
    });
    app.db.enqueueLearningEvent({
      eventType: "turn_learning_extract",
      idempotencyKey: `turn_learn:${msg2.id}`,
      sessionId: freshSession.id,
      visibility: { kind: "global" },
      sourceRefs: [`message:${msg2.id}`],
      payload: { userMessageId: msg2.id, requiresModel: true },
      pinnedProvider: "custom_relay",
      pinnedModel: "gpt-6.3-astra",
      pinnedSlot: "companion",
    });
    await app.learningWorker.processDueEvents();
    expect(captured).toHaveLength(2);
    // Both distinct sessions share the SAME warm `${primarySession.id}:learning_extract` cache key!
    expect(captured[0]!.promptCacheKey).toBe(`${session.id}:learning_extract`);
    expect(captured[1]!.promptCacheKey).toBe(`${session.id}:learning_extract`);
    expect(captured[0]!.instructions).toBe(captured[1]!.instructions);
    expect(captured[0]!.instructions.length).toBeGreaterThanOrEqual(4_500);
    expect(captured[0]!.instructions).toContain("PREFERENCE REPLACEMENT & HABIT SWITCHES");
    expect(captured[0]!.instructions).toContain("counterexample");
    const sentContent0 = captured[0]!.messages[0]!.content;
    const sentContent1 = captured[1]!.messages[0]!.content;
    expect(sentContent0.indexOf('"visibleItems"')).toBeLessThan(sentContent0.indexOf('"sessionId"'));
    expect(sentContent0.indexOf('"visibleItems"')).toBeLessThan(sentContent0.indexOf('"nearbyDialogue"'));
    const liveSplitIdx = sentContent0.indexOf('"sessionId"');
    expect(sentContent0.slice(0, liveSplitIdx)).toBe(sentContent1.slice(0, liveSplitIdx));
  });

  test("6. IdentityStore mtime cache, SegmentedContextStore window fast-path, warm image pruning, and turn_loop trace spans", async () => {
    const dataDir = makeTempDir("pa-perf-hotpath-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const traceStore = new TraceStore({ dataDir });
    cleanups.push(() => { traceStore.close(); db.close(); });

    // A. IdentityStore mtime cache: serves unchanged reads without disk re-reads, and detects real edits immediately
    const ledger = new SideEffectLedger(db);
    const identity = new IdentityStore(db, ledger);
    const h1 = identity.getHashes();
    const h2 = identity.getHashes();
    expect(h2).toEqual(h1);
    const userPath = path.join(identity.directory, "USER.md");
    fs.writeFileSync(userPath, "# 用户画像\n- 偏好简洁直接的结论\n", "utf8");
    const h3 = identity.getHashes();
    expect(h3["USER.md"]).not.toBe(h1["USER.md"]);
    expect(identity.read("USER.md")).toContain("偏好简洁直接的结论");

    // B. SegmentedContextStore.projectMessages fast path avoids db.listMessages when active blocks stay within window
    const segStore = new SegmentedContextStore({ db });
    const sess = db.getOrCreatePrimaryBotSession();
    const msgs = [];
    for (let i = 1; i <= 6; i += 1) {
      msgs.push(db.insertMessage({
        sessionId: sess.id,
        role: i % 2 === 1 ? "user" : "assistant",
        content: `message ${i}`,
        dataClass: "personal",
      }));
    }
    segStore.compressRanges(sess.id, [{ startRef: "m00001", endRef: "m00002", topic: "Intro", state: ["Done intro"] }]);
    let fullListCalls = 0;
    const origListMessages = db.listMessages.bind(db);
    db.listMessages = ((sid: string) => {
      fullListCalls += 1;
      return origListMessages(sid);
    }) as typeof db.listMessages;

    // Window containing all covered messages -> 0 full DB scans!
    const projInWindow = segStore.projectMessages(sess.id, msgs, { windowMessages: msgs });
    expect(projInWindow.activeBlocks).toHaveLength(1);
    expect(fullListCalls).toBe(0);

    // Window completely after block -> 0 full DB scans!
    const projAfter = segStore.projectMessages(sess.id, msgs.slice(2), { windowMessages: msgs.slice(2) });
    expect(projAfter.activeBlocks).toHaveLength(0);
    expect(fullListCalls).toBe(0);

    // Window slicing mid-block -> falls back safely to full DB scan!
    const projPartial = segStore.projectMessages(sess.id, msgs.slice(1), { windowMessages: msgs.slice(1) });
    expect(projPartial.activeBlocks).toHaveLength(1);
    expect(fullListCalls).toBe(1);
    db.listMessages = origListMessages;

    // C. Warm image pruning keeps 4 images materialized while cache is warm, and prunes to 3 once cold (>5m)
    const workspaceDir = path.join(dataDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const warmRequests: ModelProviderRequest[] = [];
    const budget = new BudgetLedger(db, { dailyLimitUsd: 10, turnLimitUsd: 2 });
    const gw = new KernelGateway({
      db,
      budget,
      provider: {
        name: "img-test",
        model: "gpt-5",
        isMock: true,
        async *stream(req) {
          warmRequests.push(structuredClone({ ...req, signal: undefined, onRetry: undefined }));
          yield { type: "completed", text: "ok", usage: { inputTokens: 100, cachedTokens: 50, outputTokens: 5, estimatedCostUsd: 0 } };
        },
      },
      maxOutputTokensCap: 512,
    });
    const rt = new AssistantRuntime({ db, gateway: gw, workspaceDir, traceStore });
    const imgSess = db.createSession({ kind: "bot" });
    for (let i = 1; i <= 4; i += 1) {
      const att = saveUploadedImage(workspaceDir, { filename: `pic-${i}.png`, dataBase64: PNG_1X1_BASE64 });
      await rt.sendMessage({ sessionId: imgSess.id, content: `img ${i}`, images: [att] }).completion;
    }
    // 4th warm turn preserves all 4 images (zero retroactive prefix mutation while warm!)
    const warmImgs = warmRequests[3]!.messages.flatMap((m) => m.images?.map((im) => im.basename) ?? []);
    expect(warmImgs).toEqual(["pic-1.png", "pic-2.png", "pic-3.png", "pic-4.png"]);

    // Once cache goes cold (>5m idle), 5th turn prunes back to latest 3 images
    db.updateSessionToolClearState(imgSess.id, { lastModelCallAt: new Date(Date.now() - 6 * 60_000).toISOString() });
    const att5 = saveUploadedImage(workspaceDir, { filename: "pic-5.png", dataBase64: PNG_1X1_BASE64 });
    await rt.sendMessage({ sessionId: imgSess.id, content: "img 5", images: [att5] }).completion;
    const coldImgs = warmRequests[4]!.messages.flatMap((m) => m.images?.map((im) => im.basename) ?? []);
    expect(coldImgs).toEqual(["pic-3.png", "pic-4.png", "pic-5.png"]);
  });
});
