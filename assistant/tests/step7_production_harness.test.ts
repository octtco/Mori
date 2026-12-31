import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { COMPACTION_SYSTEM_PROMPT, estimateTokens, isContextOverflowError, prepareSafeCompaction } from "../src/agent/core/rolling_context.ts";
import { currentTurnToolOutputs } from "../src/agent/core/rolling_context.ts";
import { AnthropicMessagesProvider } from "../src/agent/providers/anthropic.ts";
import { OpenAIChatCompletionsProvider } from "../src/agent/providers/chat_completions.ts";
import { parseRetryAfterMs, ProviderHttpError, StreamIdleTimeoutError, StreamInterruptedError } from "../src/agent/providers/http_retry.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { OpenAIResponsesProvider, parseSseStream } from "../src/agent/providers/openai.ts";
import { AssistantRuntime, DEFAULT_MAX_TOOL_STEPS, DEFAULT_MAX_WORKER_TOOL_STEPS, type RuntimeOptions } from "../src/agent/core/turn_loop.ts";
import { canRunToolInParallel, ToolRwLock } from "../src/agent/core/tool_executor.ts";
import { BudgetLedger } from "../src/kernel/gateway.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { KernelGateway } from "../src/kernel/gateway.ts";
import { PermissionPolicyStore } from "../src/kernel/tool_gateway.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { KernelToolGateway } from "../src/kernel/tool_gateway.ts";
import type { ModelConversationItem, ModelProvider, ModelProviderRequest, ModelStreamChunk, ModelToolCall, StoredDataClass, ToolDescriptor } from "../src/types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const usage = { inputTokens: 25, cachedTokens: 15, outputTokens: 5, estimatedCostUsd: 0 };
const baseRequest = {
  sessionId: "sess_harness", instructions: "Stable system",
  messages: [{ role: "user" as const, content: "Test message" }], maxOutputTokens: 256,
};

function fixture(provider: ModelProvider, options: Partial<RuntimeOptions> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-stage7-"));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const db = new KernelDatabase({ dataDir, migrationsDir: path.resolve(import.meta.dir, "../migrations") });
  cleanups.push(() => db.close());
  const gateway = new KernelGateway({ db, provider, maxOutputTokensCap: 2048,
    budget: new BudgetLedger(db, { dailyLimitUsd: 20, turnLimitUsd: 1 }) });
  const tools = new KernelToolGateway(db, new PermissionPolicyStore(db), new SideEffectLedger(db));
  const runtime = new AssistantRuntime({ db, gateway, toolGateway: tools, ...options });
  return { db, gateway, runtime, tools };
}

function descriptor(name: string, options: Partial<ToolDescriptor> = {}): ToolDescriptor {
  return { name, description: name, parameters: { type: "object", properties: {}, additionalProperties: false },
    defaultPermission: "auto_allow", sideEffect: false, egressTarget: "local", resultDataClass: "public", ...options };
}

function providerWith(stream: ModelProvider["stream"], model = "test-model"): ModelProvider {
  return { name: "test-provider", model, isMock: true, stream };
}

function completed(text: string, toolCalls?: ModelToolCall[]): ModelStreamChunk {
  return { type: "completed", text, toolCalls, usage };
}

function call(name: string): ModelToolCall {
  return { name, callId: name, argumentsJson: "{}" };
}

async function drain(stream: AsyncIterable<ModelStreamChunk>) {
  const chunks: ModelStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function sse(...frames: unknown[]): Response {
  return new Response(frames.map((frame) => "data: " + (frame === "[DONE]" ? frame : JSON.stringify(frame)) + "\n\n").join(""));
}

const openAICompleted = { type: "response.completed", response: { id: "resp_test" } };
const readPayload = (init: RequestInit | undefined) => JSON.parse(String(init?.body));

function addMessage(db: KernelDatabase, sessionId: string, role: "user" | "assistant", content: string,
  dataClass: StoredDataClass = "personal") {
  return db.insertMessage({ sessionId, role, content, dataClass, status: "committed" });
}

test("kernel has no imports that point into agent or eval", () => {
  const kernel = path.resolve(import.meta.dir, "../src/kernel");
  for (const file of new Bun.Glob("**/*.ts").scanSync({ cwd: kernel })) {
    const source = fs.readFileSync(path.join(kernel, file), "utf8");
    expect(source).not.toMatch(/(?:from\s*|import\s*(?:\(\s*)?)["'][^"']*\.\.\/(?:agent|eval)\//);
  }
});

describe("Harness prompt cache and provider protocol", () => {
  test("recall and work map change only the current user item and never enter stored content", async () => {
    const requests: ModelProviderRequest[] = [];
    let revision = 0;
    const provider = providerWith(async function* (request) { requests.push(request); yield completed("ok"); });
    const { db, runtime } = fixture(provider, {
      buildLiveWorkMap: () => "[LIVE WORK MAP]\nrevision " + revision + "\n[/LIVE WORK MAP]",
      contextAugmenter: () => ({ text: "[RELEVANT SKILLS]\nrecall " + revision, recalledMemoryIds: ["mem_" + revision], dataClass: "personal" }),
    });
    const session = db.createSession({ kind: "bot" });
    for (const content of ["first request", "second request"]) {
      revision += 1;
      const result = await runtime.sendMessage({ sessionId: session.id, content }).completion;
      expect(result.error).toBeUndefined();
    }
    expect(requests.map(({ instructions }) => instructions)).toEqual([requests[0]!.instructions, requests[0]!.instructions]);
    expect(requests[0]?.instructions).not.toMatch(/LIVE WORK MAP|RELEVANT SKILLS/);
    expect(requests[1]?.messages).toEqual([
      requests[0]!.messages[0]!,
      { role: "assistant", content: "ok" },
      { role: "user", content: expect.stringContaining("[TURN CONTEXT — dynamic per-turn recall, not system policy]") },
    ]);
    const secondUserContent = requests[1]!.messages[2]!.content;
    expect(secondUserContent).toContain("<harness_turn_context");
    expect(secondUserContent).toContain("[LIVE WORK MAP]\nrevision 2\n[/LIVE WORK MAP]");
    expect(secondUserContent).toContain("[RELEVANT SKILLS]\nrecall 2");
    expect(secondUserContent).toMatch(/\[\/TURN CONTEXT\]\n\n\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} \| id=msg_[^\]]+\]\nsecond request$/);
    expect(requests[1]?.items).toMatchObject(requests[1]!.messages);
    expect(db.listMessages(session.id).filter(({ role }) => role === "user").map(({ content }) => content))
      .toEqual(["first request", "second request"]);
    expect(db.listTurnTraces(10, session.id).map((trace) => trace.metadata.cachePrefixDrift)).toEqual([null, null]);
  });

  test("mock /tool syntax survives dynamic context", async () => {
    const { db, runtime, tools } = fixture(new MockModelProvider({ chunkDelayMs: 0 }), { buildLiveWorkMap: () => "work map" });
    tools.registerTool({ descriptor: descriptor("workspace_read"), execute: async () => ({ output: "content" }) });
    const session = db.createSession({ kind: "bot" });
    const result = await runtime.sendMessage({ sessionId: session.id, content: "/tool workspace_read {}" }).completion;
    expect(result.toolExecutions.map(({ toolName, status }) => [toolName, status])).toEqual([["workspace_read", "completed"]]);
  });

  test("gateway identifies ordered cache prefix drift and forwards parallel mode", async () => {
    const requests: ModelProviderRequest[] = [];
    const mock = (model: string) => providerWith(async function* (request) { requests.push(request); yield completed("ok"); }, model);
    const { db, gateway } = fixture(mock("first"));
    const session = db.createSession({ kind: "bot" });
    const request = { ...baseRequest, sessionId: session.id, messages: [{ role: "user" as const, content: "Hi", dataClass: "public" as const }] };
    await drain(gateway.streamModel(request));
    await drain(gateway.streamModel(request));
    const withTools = { ...request, tools: [descriptor("workspace_read")] };
    await drain(gateway.streamModel(withTools));
    gateway.setProvider(mock("another"));
    await drain(gateway.streamModel(withTools));
    await drain(gateway.streamModel({ ...withTools, parallelToolCalls: false }));
    expect(requests.at(-1)).toMatchObject({ parallelToolCalls: false, sessionId: session.id });
    const expected = ["parallel_tool_calls_changed", "model_changed", "tools_changed", null, null];
    expect(db.listTurnTraces(10, session.id).map((trace) => trace.metadata.cachePrefixDrift)).toEqual(expected);
    expect(db.listAuditEvents().filter(({ eventType }) => eventType === "gateway.model_completed").map(({ payload }) => payload.cachePrefixDrift))
      .toEqual(expected);
  });

  test("Responses sends session routing and store:false never includes IDs", async () => {
    const requests: Array<{ body: any; headers: Headers }> = [];
    const provider = new OpenAIResponsesProvider({ apiKey: "test", model: "gpt-5", fetchImpl: (async (_url, init) => {
      requests.push({ body: readPayload(init), headers: new Headers(init?.headers) }); return sse(openAICompleted);
    }) as typeof fetch });
    const items: ModelProviderRequest["items"] = [
      { type: "message", role: "user", content: "hi" },
      { type: "function_call", callId: "c", name: "workspace_read", argumentsJson: "{}" },
      { type: "function_call_output", callId: "c", output: "done" },
    ];
    await drain(provider.stream({ ...baseRequest, items }));
    await drain(provider.stream({ ...baseRequest, items, parallelToolCalls: false }));
    expect(requests[0]?.headers.get("session_id")).toBe(baseRequest.sessionId);
    expect(requests[0]?.body).toMatchObject({ store: false, prompt_cache_key: baseRequest.sessionId, parallel_tool_calls: true });
    expect(requests[0]?.body.input.every((item: object) => !Object.hasOwn(item, "id"))).toBe(true);
    expect(requests[1]?.body.parallel_tool_calls).toBe(false);
  });

  test("Anthropic uses exactly four eligible cache breakpoints and disables parallel tools on demand", async () => {
    const payloads: any[] = [];
    const provider = new AnthropicMessagesProvider({ apiKey: "test", model: "claude-test", fetchImpl: (async (_url, init) => {
      payloads.push(readPayload(init)); return sse({ type: "message_stop" });
    }) as typeof fetch });
    await drain(provider.stream({ ...baseRequest, tools: [descriptor("first"), descriptor("second")], parallelToolCalls: false, items: [
      { type: "message", role: "user", content: "old" }, { type: "message", role: "assistant", content: "" },
      { type: "function_call", name: "first", callId: "c", argumentsJson: "{}" },
      { type: "function_call_output", callId: "c", output: "tool result" },
      { type: "message", role: "user", content: "recent" }, { type: "message", role: "assistant", content: "" },
    ] }));
    const body = payloads[0];
    const ephemeral = { type: "ephemeral" };
    expect(body.system).toEqual([{ type: "text", text: baseRequest.instructions, cache_control: ephemeral }]);
    expect(body.tools.map((tool: any) => tool.cache_control)).toEqual([undefined, ephemeral]);
    expect(body.messages).toHaveLength(3);
    const blocks = body.messages.flatMap((msg: any) => msg.content);
    expect(blocks.map((block: any) => block.cache_control)).toEqual([undefined, ephemeral, undefined, ephemeral]);
    expect(blocks.some((block: any) => block.type === "text" && block.text === "")).toBe(false);
    expect(body.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
  });

  test("Chat Completions handles OpenRouter routing, compatibility retry, cache usage and vendor-field replay", async () => {
    const sent: Array<{ body: any; headers: Headers }> = [];
    const provider = new OpenAIChatCompletionsProvider({
      apiKey: "test", vendor: "openrouter", model: "gpt-6.2-sol",
      fetchImpl: (async (_url, init) => {
        sent.push({ body: readPayload(init), headers: new Headers(init?.headers) });
        if (sent.length === 1) return new Response('{"error":{"message":"unsupported stream_options"}}', { status: 400 });
        return sse(
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "abc", type: "function", function: { name: "workspace_read", arguments: "{" },
            extra_content: { google: { thought_signature: "opaque-google-value" } } }] } }] },
          { choices: [{ finish_reason: "tool_calls", delta: { tool_calls: [{ index: 0, function: { arguments: "}" },
            extra_content: { google: { trace: "continued" }, relay: true } }] } }] },
          { usage: { prompt_tokens: 20, prompt_cache_hit_tokens: 12, completion_tokens: 4 } }, "[DONE]",
        );
      }) as typeof fetch,
    });
    let retries = 0;
    const chunks = await drain(provider.stream({ ...baseRequest, tools: [descriptor("workspace_read")], parallelToolCalls: false,
      onRetry: () => { retries += 1; } }));
    expect(retries).toBe(1);
    expect(sent[0]?.headers.get("x-session-id")).toBe(baseRequest.sessionId);
    expect(sent[0]?.body).toMatchObject({ max_completion_tokens: 256, parallel_tool_calls: false, stream_options: { include_usage: true } });
    expect(sent[0]?.body.max_tokens).toBeUndefined();
    expect(sent[1]?.body.stream_options).toBeUndefined();
    expect(chunks.at(-1)).toMatchObject({ usage: { cachedTokens: 12 } });
    const toolCall = chunks.find((chunk) => chunk.type === "tool_call")!.call;
    const extra = { extra_content: { google: { thought_signature: "opaque-google-value", trace: "continued" }, relay: true } };
    expect(toolCall.vendorExtra).toEqual(extra);
    await drain(provider.stream({ ...baseRequest, items: [{ type: "function_call", ...toolCall },
      { type: "function_call_output", callId: toolCall.callId, output: "done" }] }));
    expect(sent[2]?.body.messages[1]).toMatchObject({ content: "", tool_calls: [{ id: "abc", ...extra }] });

    const openAI = new OpenAIChatCompletionsProvider({ model: "gpt-4.1", vendor: "openai", apiKey: "test",
      fetchImpl: (async (_url, init) => {
        expect(readPayload(init)).toMatchObject({ prompt_cache_key: baseRequest.sessionId, max_tokens: 256 });
        return sse("[DONE]");
      }) as typeof fetch });
    await drain(openAI.stream(baseRequest));
  });
});

describe("Harness retries and stream timeouts", () => {
  test("429 Retry-After and 503 retry before output and record both retries", async () => {
    const attempts: number[] = [];
    const provider = new OpenAIResponsesProvider({ model: "gpt-5", apiKey: "test", retryBaseDelayMs: 1,
      fetchImpl: (async () => {
        attempts.push(performance.now());
        if (attempts.length === 1) return new Response("temporary limit", { status: 429, headers: { "Retry-After": "0.02" } });
        if (attempts.length === 2) return new Response("unavailable", { status: 503 });
        return sse({ type: "response.output_text.delta", delta: "answer" }, openAICompleted);
      }) as unknown as typeof fetch });
    const { db, gateway } = fixture(provider);
    const session = db.createSession({ kind: "bot" });
    const chunks = await drain(gateway.streamModel({ ...baseRequest, sessionId: session.id,
      messages: [{ role: "user", content: "hi", dataClass: "public" }] }));
    expect(attempts).toHaveLength(3);
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(18);
    expect(chunks.filter(({ type }) => type === "delta")).toEqual([{ type: "delta", text: "answer" }]);
    expect(db.listTurnTraces()[0]?.metadata.retryCount).toBe(2);
    expect(db.listAuditEvents().find(({ eventType }) => eventType === "gateway.model_completed")?.payload.retryCount).toBe(2);
    expect(parseRetryAfterMs(new Headers({ "Retry-After": new Date(Date.now() + 120_000).toUTCString() }))).toBe(60_000);
  });

  test("authentication, quota and context errors stop at one attempt", async () => {
    for (const [status, code] of [[401, "invalid_api_key"], [429, "insufficient_quota"], [400, "context_length_exceeded"]] as const) {
      let attempts = 0;
      const provider = new OpenAIResponsesProvider({ model: "gpt-5", apiKey: "test", retryBaseDelayMs: 0,
        fetchImpl: (async () => { attempts += 1; return Response.json({ error: { code } }, { status }); }) as unknown as typeof fetch });
      await expect(drain(provider.stream(baseRequest))).rejects.toMatchObject({ status, code, provider: "openai" });
      expect(attempts).toBe(1);
    }
  });

  test("an incomplete stream never retries after output has been yielded", async () => {
    let attempts = 0;
    const provider = new OpenAIResponsesProvider({ model: "gpt-5", apiKey: "test", retryBaseDelayMs: 0,
      fetchImpl: (async () => { attempts += 1; return sse({ type: "response.output_text.delta", delta: "partial" }); }) as unknown as typeof fetch });
    const stream = provider.stream(baseRequest);
    expect((await stream.next()).value).toEqual({ type: "delta", text: "partial" });
    await expect(stream.next()).rejects.toBeInstanceOf(StreamInterruptedError);
    expect(attempts).toBe(1);
  });

  test("SSE idle cancels the reader, retries pre-output and observes cancellation during backoff", async () => {
    let cancellations = 0;
    const stall = () => new ReadableStream<Uint8Array>({ cancel() { cancellations += 1; } });
    await expect(parseSseStream(stall(), undefined, 8).next()).rejects.toBeInstanceOf(StreamIdleTimeoutError);
    let attempts = 0;
    const provider = new AnthropicMessagesProvider({ model: "claude-test", apiKey: "test", streamIdleTimeoutMs: 8,
      maxRetries: 1, retryBaseDelayMs: 0, fetchImpl: (async () => {
        return ++attempts === 1 ? new Response(stall()) : sse({ type: "message_stop" });
      }) as unknown as typeof fetch });
    expect((await drain(provider.stream(baseRequest))).at(-1)?.type).toBe("completed");
    expect(attempts).toBe(2);
    expect(cancellations).toBe(2);
    const controller = new AbortController();
    let sent = 0;
    const waiting = new OpenAIResponsesProvider({ model: "gpt-5", apiKey: "test",
      fetchImpl: (async () => { sent += 1; return new Response("busy", { status: 503, headers: { "Retry-After": "60" } }); }) as unknown as typeof fetch });
    const pending = drain(waiting.stream({ ...baseRequest, signal: controller.signal }));
    await Bun.sleep(10);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(sent).toBe(1);
  });
});

describe("Harness rolling compaction", () => {
  test("safe cuts never split a parallel tool batch and do not count opaque signatures", () => {
    const items: ModelConversationItem[] = [
      { type: "message", role: "user", content: "old", dataClass: "public" },
      { type: "function_call", ...call("first"), dataClass: "public" },
      { type: "function_call", ...call("second"), dataClass: "public" },
      { type: "function_call_output", callId: "first", output: "a".repeat(1400), dataClass: "public" },
      { type: "function_call_output", callId: "second", output: "b", dataClass: "public" },
      { type: "message", role: "assistant", content: "done", dataClass: "public" },
      { type: "message", role: "user", content: "latest", dataClass: "public" },
    ];
    const plan = prepareSafeCompaction(items, 70)!;
    expect(plan.cutIndex).toBe(1);
    expect(plan.keptItems.slice(0, 4)).toEqual(items.slice(1, 5));
    expect(prepareSafeCompaction(items.slice(0, 4), 0)).toBeNull();
    expect(estimateTokens({ type: "input_image", url: "opaque" })).toBe(1200);
    expect(estimateTokens({ signature: "opaque".repeat(5000), encrypted_content: "encrypted", thought_signature: "ignored" })).toBe(0);
  });

  test("session compaction checkpoints persist on sessions and disappear when a session is deleted", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pa-migrate-stage7-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const db = new KernelDatabase({ dataDir: path.join(root, "db"), migrationsDir: path.resolve(import.meta.dir, "../migrations") });
    cleanups.push(() => db.close());
    const session = db.createSession({ kind: "bot", title: "Compaction test" });
    const message = addMessage(db, session.id, "user", "Before compaction");
    db.upsertSessionCompaction({ sessionId: session.id, cutoffMessageId: message.id,
      summaryText: "Checkpoint", dataClass: "public", tokensBefore: 25, tokensAfter: 3 });
    expect(db.getSessionCompaction(session.id)?.summaryText).toBe("Checkpoint");
    db.raw.query("DELETE FROM sessions WHERE id = ?").run(session.id);
    expect(db.getSessionCompaction(session.id)).toBeNull();
  });

  test("threshold persists a shorter summary, keeps recent native pairs, and replays its cutoff", async () => {
    const requests: ModelProviderRequest[] = [];
    const { db, runtime, tools } = fixture(providerWith(async function* (request) {
      requests.push(request);
      yield completed(request.instructions === COMPACTION_SYSTEM_PROMPT ? "Goal\nPrevious findings retained." : "new answer");
    }), { contextWindowTokens: 12_000, compactionReserveTokens: 128, compactionKeepRecentTokens: 240 });
    tools.registerTool({ descriptor: descriptor("workspace_read"), execute: async () => ({ output: "file" }) });
    const session = db.createSession({ kind: "bot" });
    addMessage(db, session.id, "user", "old request " + "x".repeat(48_000));
    const oldAssistant = addMessage(db, session.id, "assistant", "old result");
    addMessage(db, session.id, "user", "keep recent user");
    db.insertMessage({ sessionId: session.id, role: "assistant", content: "keep recent reply", status: "committed", dataClass: "personal",
      metadata: { toolTrace: [{ callId: "recent", toolName: "workspace_read", argsPreview: "{}", status: "completed",
        outputPreview: "recent document", vendorExtra: { extra_content: { google: { thought_signature: "opaque" } } } }] } });
    expect((await runtime.sendMessage({ sessionId: session.id, content: "first live request" }).completion).error).toBeUndefined();
    expect(requests[0]).toMatchObject({ instructions: COMPACTION_SYSTEM_PROMPT, maxOutputTokens: 1500 });
    expect(requests[0]?.tools).toBeUndefined();
    const checkpoint = db.getSessionCompaction(session.id)!;
    expect(checkpoint).toMatchObject({ cutoffMessageId: oldAssistant.id, dataClass: "personal", summaryText: "Goal\nPrevious findings retained." });
    expect(checkpoint.tokensAfter).toBeLessThan(checkpoint.tokensBefore);
    expect(requests[1]?.items?.map(({ type }) => type)).toEqual(["message", "message", "function_call", "function_call_output", "message", "message"]);
    expect(requests[1]?.items?.[2]).toMatchObject({ vendorExtra: { extra_content: { google: { thought_signature: "opaque" } } } });
    const next = await runtime.sendMessage({ sessionId: session.id, content: "second live request" }).completion;
    expect(next.error).toBeUndefined();
    expect(requests).toHaveLength(3);
    expect(requests[2]?.messages[0]?.content).toStartWith("<summary>");
    expect(requests[2]?.messages.some(({ content }) => content.includes("old request"))).toBe(false);
    expect(db.listAuditEvents().find(({ eventType }) => eventType === "context.compacted")?.payload.trigger).toBe("threshold");
    expect(db.listTurnTraces(10, session.id).find((trace) => trace.metadata.compaction)?.metadata.compaction)
      .toMatchObject({ trigger: "threshold", persisted: true });
  });

  test("413 and context_length_exceeded force compaction and retry once; 429 does not compact", async () => {
    for (const [status, code] of [[413, null], [400, "context_length_exceeded"], [429, "rate_limit_exceeded"]] as const) {
      const requests: ModelProviderRequest[] = [];
      const { db, runtime } = fixture(providerWith(async function* (request) {
        requests.push(request);
        if (requests.length === 1) throw new ProviderHttpError("test", status, code, "maximum context length");
        if (request.instructions === COMPACTION_SYSTEM_PROMPT) throw new Error("summarizer unavailable");
        yield completed("recovered");
      }));
      const session = db.createSession({ kind: "bot" });
      addMessage(db, session.id, "user", "original request " + "x".repeat(10_000));
      addMessage(db, session.id, "assistant", "prior result");
      const result = await runtime.sendMessage({ sessionId: session.id, content: "continue" }).completion;
      if (status === 429) {
        expect(isContextOverflowError(new ProviderHttpError("test", status, code, "maximum context length"))).toBe(false);
        expect(requests).toHaveLength(1);
        expect(result.error).toContain("429");
        expect(db.getSessionCompaction(session.id)).toBeNull();
      } else {
        expect(result.error).toBeUndefined();
        expect(result.assistantMessage.content).toBe("recovered");
        expect(requests).toHaveLength(3);
        expect(requests[2]?.messages[0]?.content).toStartWith("<summary>");
        expect(db.listAuditEvents().find(({ eventType }) => eventType === "context.compacted")?.payload)
          .toMatchObject({ source: "fallback", trigger: "overflow" });
      }
    }
  });

  test("scope filters persisted checkpoints and overflow after output performs no recovery", async () => {
    const requests: ModelProviderRequest[] = [];
    let overflow = false;
    const { db, runtime, gateway } = fixture(providerWith(async function* (request) {
      requests.push(request);
      if (overflow) {
        yield { type: "delta", text: "partial" };
        throw new ProviderHttpError("test", 413, null, "request too large");
      }
      yield completed("ok");
    }));
    const scopedSession = db.createSession({ kind: "bot", channel: "native" });
    const cutoff = addMessage(db, scopedSession.id, "user", "private history", "restricted");
    db.upsertSessionCompaction({ sessionId: scopedSession.id, summaryText: "private checkpoint", cutoffMessageId: cutoff.id,
      dataClass: "restricted", tokensBefore: 10, tokensAfter: 1 });
    gateway.setSlotScope("companion", "public_only");
    expect((await runtime.sendMessage({ sessionId: scopedSession.id, content: "public request", dataClass: "public" }).completion).error).toBeUndefined();
    expect(requests.at(-1)?.messages).toEqual([{ role: "user", content: "public request" }]);
    gateway.setSlotScope("companion", "full_trust");
    overflow = true;
    const session = db.createSession({ kind: "bot" });
    addMessage(db, session.id, "user", "old " + "x".repeat(5_000));
    const result = await runtime.sendMessage({ sessionId: session.id, content: "new request" }).completion;
    expect(result.error).toContain("413");
    expect(requests).toHaveLength(2);
    expect(db.getSessionCompaction(session.id)).toBeNull();
  });
});

describe("Harness FIFO tool dispatch", () => {
  test("lock admits a waiting writer before later readers and releases after rejection", async () => {
    const lock = new ToolRwLock();
    const first = Promise.withResolvers<void>();
    const timeline: string[] = [];
    const jobs = [
      lock.runShared(async () => { timeline.push("read-first"); await first.promise; }),
      lock.runExclusive(async () => { timeline.push("write"); throw new Error("stop writer"); }),
      lock.runShared(async () => { timeline.push("read-last"); }),
    ];
    await Promise.resolve();
    expect(timeline).toEqual(["read-first"]);
    first.resolve();
    const results = await Promise.allSettled(jobs);
    expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(timeline).toEqual(["read-first", "write", "read-last"]);
    expect(canRunToolInParallel("host_read_file", descriptor("host_read_file"))).toBe(false);
    expect(canRunToolInParallel("read", descriptor("read"), "single_approval")).toBe(false);
  });

  test("tool batch overlaps readers, commits in call order, and blocks cognition after untrusted output", async () => {
    const requests: ModelProviderRequest[] = [];
    const { db, runtime, tools } = fixture(providerWith(async function* (request) {
      requests.push(request);
      yield currentTurnToolOutputs(request.items).length ? completed("done")
        : completed("", [call("web_fetch"), call("memory_search"), call("identity_write"), call("workspace_write")]);
    }));
    const secondStarted = Promise.withResolvers<void>();
    const timeline: string[] = [];
    tools.registerTool({ descriptor: descriptor("web_fetch", { untrustedOutput: true }), execute: async () => {
      timeline.push("fetch started"); await secondStarted.promise; await Bun.sleep(5);
      timeline.push("fetch done"); return { output: "untrusted" };
    } });
    tools.registerTool({ descriptor: descriptor("memory_search"), execute: async () => {
      timeline.push("memory done"); secondStarted.resolve(); return { output: "memory" };
    } });
    tools.registerTool({ descriptor: descriptor("identity_write", { cognitionWrite: true }), execute: async () => {
      timeline.push("identity write"); return { output: "must not run" };
    } });
    tools.registerTool({ descriptor: descriptor("workspace_write", { sideEffect: true }), execute: async () => {
      timeline.push("workspace write"); return { output: "written" };
    } });
    const session = db.createSession({ kind: "bot" });
    const result = await runtime.sendMessage({ sessionId: session.id, content: "Run test tools" }).completion;
    expect(result.error).toBeUndefined();
    expect(timeline).toEqual(["fetch started", "memory done", "fetch done", "workspace write"]);
    expect(result.toolExecutions.map(({ toolName, status }) => [toolName, status])).toEqual([
      ["web_fetch", "completed"], ["memory_search", "completed"], ["identity_write", "failed"], ["workspace_write", "completed"],
    ]);
    expect(currentTurnToolOutputs(requests[1]?.items).map(({ callId }) => callId))
      .toEqual(["web_fetch", "memory_search", "identity_write", "workspace_write"]);
    expect(result.assistantMessage.metadata.toolTrace?.map(({ admission }) => admission)).toEqual(["parallel", "parallel", "exclusive", "exclusive"]);
    expect(db.listAuditEvents().some(({ eventType }) => eventType === "identity.untrusted_turn_blocked")).toBe(true);
  });

  test("Companion and Worker report their default step limits through final synthesis", async () => {
    const sent: ModelProviderRequest[] = [];
    const { db, runtime, tools } = fixture(providerWith(async function* (request) {
      sent.push(request); yield completed("", [call("repeat_read")]);
    }));
    let readSeq = 0;
    tools.registerTool({ descriptor: descriptor("repeat_read"), execute: async () => ({ output: `read_${++readSeq}` }) });
    for (const [kind, limit] of [["bot", DEFAULT_MAX_TOOL_STEPS], ["work", DEFAULT_MAX_WORKER_TOOL_STEPS]] as const) {
      const session = db.createSession({ kind });
      const result = await runtime.sendMessage({ sessionId: session.id, content: "Keep reading" }).completion;
      expect(result.error).toBeUndefined();
      expect(result.toolExecutions).toHaveLength(limit);
      expect(currentTurnToolOutputs(sent.at(-2)?.items).at(-1)?.output).toContain("step " + (limit - 1) + "/" + limit);
      expect(sent.at(-1)?.tools).toBeUndefined();
      expect(sent.at(-1)?.items?.filter((i) => i.type === "function_call_output").at(-1)?.output).toContain("step " + limit + "/" + limit);
    }
  });
});
