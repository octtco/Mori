import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectImageMime, materializeWireImages, MAX_IMAGE_UPLOAD_BYTES, resolveSafeWorkspaceImagePath, saveUploadedImage,
} from "../src/agent/core/context_builder.ts";
import { ModelSettingsManager } from "../src/agent/providers/model_settings.ts";
import { AnthropicMessagesProvider } from "../src/agent/providers/anthropic.ts";
import { OpenAIChatCompletionsProvider } from "../src/agent/providers/chat_completions.ts";
import { ProviderHttpError, StreamInterruptedError } from "../src/agent/providers/http_retry.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { OpenAIResponsesProvider } from "../src/agent/providers/openai.ts";
import { AssistantRuntime, type RuntimeOptions } from "../src/agent/core/turn_loop.ts";
import { handleApiRequest, type ApiRouterDeps } from "../src/agent/server/routes.ts";
import { ReversibleWorkspace } from "../src/agent/tools/workspace.ts";
import { BudgetLedger } from "../src/kernel/gateway.ts";
import { CredentialBroker } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { KernelGateway } from "../src/kernel/gateway.ts";
import { PermissionPolicyStore } from "../src/kernel/tool_gateway.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { KernelToolGateway } from "../src/kernel/tool_gateway.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk, ModelToolCall, RuntimeEvent } from "../src/types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==", "base64");
const dataBase64 = png.toString("base64");
const wireImage = { mimeType: "image/png" as const, dataBase64 };
const dataUrl = "data:image/png;base64," + dataBase64;
const usage = { inputTokens: 4, cachedTokens: 0, outputTokens: 2, estimatedCostUsd: 0 };
const baseRequest: ModelProviderRequest = { instructions: "system", messages: [], maxOutputTokens: 256 };
const responsesDone = { type: "response.completed", response: { id: "resp" } };
const done = (text: string, toolCalls?: ModelToolCall[]): ModelStreamChunk => ({ type: "completed", text, toolCalls, usage });

function model(stream: ModelProvider["stream"], name = "test"): ModelProvider {
  return { name, model: "test-model", isMock: true, stream };
}

function fixture(provider: ModelProvider, options: Partial<RuntimeOptions> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-stage8-"));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const db = new KernelDatabase({ dataDir, migrationsDir: path.resolve(import.meta.dir, "../migrations") });
  cleanups.push(() => db.close());
  const budget = new BudgetLedger(db, { dailyLimitUsd: 20, turnLimitUsd: 1 });
  const gateway = new KernelGateway({ db, budget, provider, maxOutputTokensCap: 2048 });
  const toolGateway = new KernelToolGateway(db, new PermissionPolicyStore(db), new SideEffectLedger(db));
  const workspace = new ReversibleWorkspace({ workspaceDir: path.join(dataDir, "workspace"), snapshotsDir: path.join(dataDir, "snapshots") });
  const runtime = new AssistantRuntime({ db, gateway, toolGateway, workspaceDir: workspace.workspaceDir, ...options });
  const events: RuntimeEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  const request = (resource: string, body?: unknown) => {
    const req = new Request("http://stage8.test" + resource, body === undefined ? undefined
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return handleApiRequest(req, new URL(req.url), { db, workspace, runtime } as ApiRouterDeps);
  };
  const upload = (filename: string) => saveUploadedImage(workspace.workspaceDir, { filename, dataBase64 });
  return { db, budget, workspace, gateway, toolGateway, runtime, events, request, upload };
}

async function collect(stream: AsyncIterable<ModelStreamChunk>) {
  const chunks: ModelStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function sse(...frames: unknown[]) {
  return new Response(frames.map((frame) => "data: " + (frame === "[DONE]" ? frame : JSON.stringify(frame)) + "\n\n").join(""));
}

function capture(makeResponse: () => Response) {
  const payloads: Record<string, any>[] = [];
  const fetchImpl = (async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body)));
    return makeResponse();
  }) as typeof fetch;
  return { payloads, fetchImpl, apiKey: "test-key" };
}

describe("Stage 2 images", () => {
  test("validates magic bytes, canonical size, traversal, symlinks and deleted files", () => {
    const { workspace, upload } = fixture(new MockModelProvider());
    const dir = workspace.workspaceDir;
    expect(detectImageMime(png)).toBe("image/png");
    expect(detectImageMime(Uint8Array.of(255, 216, 255, 224))).toBe("image/jpeg");
    expect(detectImageMime(Buffer.from("GIF87a"))).toBe("image/gif");
    expect(detectImageMime(Buffer.from("GIF89a"))).toBe("image/gif");
    expect(detectImageMime(Buffer.from([82, 73, 70, 70, 0, 10, 13, 255, 87, 69, 66, 80]))).toBe("image/webp");
    expect(detectImageMime(Uint8Array.of(210, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80))).toBeNull();
    expect(() => saveUploadedImage(dir, { filename: "fake.png", dataBase64: "dGV4dA==" })).toThrow("signature");
    expect(() => saveUploadedImage(dir, { filename: "invalid.png", dataBase64: dataBase64 + "@" })).toThrow();
    const oversized = Buffer.alloc(MAX_IMAGE_UPLOAD_BYTES + 1);
    png.copy(oversized);
    expect(() => saveUploadedImage(dir, { filename: "large.png", dataBase64: oversized.toString("base64") })).toThrow("8 MB");

    const image = upload("../图.jpeg");
    expect(image).toMatchObject({ basename: "图.png", mimeType: "image/png", sizeBytes: png.length });
    const saved = resolveSafeWorkspaceImagePath(dir, image.workspacePath);
    expect(fs.readFileSync(saved)).toEqual(png);
    const inbox = path.dirname(saved);
    fs.symlinkSync(saved, path.join(inbox, "linked.png"));
    fs.symlinkSync(inbox, path.join(inbox, "linked-dir"));
    fs.linkSync(saved, path.join(inbox, "hardlink.png"));
    expect(() => resolveSafeWorkspaceImagePath(dir, "inbox_images/hardlink.png")).toThrow();
    fs.unlinkSync(path.join(inbox, "hardlink.png"));
    for (const invalid of ["inbox_images/../image.png", "inbox_images/linked.png", "inbox_images/linked-dir/" + path.basename(saved),
      "inbox_images/a\0.png", "inbox_images/./" + path.basename(saved), saved]) {
      expect(() => resolveSafeWorkspaceImagePath(dir, invalid)).toThrow();
    }
    fs.renameSync(inbox, path.join(dir, "moved"));
    fs.symlinkSync(path.join(dir, "moved"), inbox);
    expect(() => resolveSafeWorkspaceImagePath(dir, image.workspacePath)).toThrow();
    expect(() => upload("symlink.png")).toThrow();
    expect(materializeWireImages(dir, [image])).toEqual([]);
  });

  test("uploads and serves images, normalizes untrusted metadata, and accepts image-only posts", async () => {
    const { db, request, workspace } = fixture(new MockModelProvider({ chunkDelayMs: 0 }));
    const session = db.createSession({ kind: "bot" });
    const messages = "/api/sessions/" + session.id + "/messages";
    const response = await request("/api/workspace/import-image", { filename: "test.png", dataBase64: dataUrl });
    expect(response.status).toBe(201);
    const { image, url } = await response.json();
    const raw = await request(url);
    expect(raw.headers.get("content-type")).toBe("image/png");
    expect(raw.headers.get("cache-control")).toBe("private, no-store");
    expect(raw.headers.get("vary")).toBe("Authorization");
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(png);
    expect((await request("/api/workspace/image?path=inbox_images%2F..%2Fsecret")).status).toBe(400);
    expect((await request(messages, { images: [{ workspacePath: "inbox_images/../secret" }] })).status).toBe(400);
    const posted = await request(messages + "?sync=true", { images: [{ ...image, mimeType: "image/gif", dataBase64 }] });
    expect(posted.status).toBe(200);
    const { userMessage, assistantMessage } = await posted.json();
    expect(userMessage.metadata.images).toEqual([image]);
    expect(assistantMessage.content).toContain("已收到 1 张图片");
    expect(JSON.stringify(db.listMessages(session.id))).not.toContain(dataBase64);
    expect(JSON.stringify(db.listAuditEvents(20))).not.toContain(dataBase64);
    fs.rmSync(path.join(workspace.workspaceDir, image.workspacePath));
    expect((await request(url)).status).toBe(404);
  });

  test("materializes only the three latest image messages and retries vision rejection once", async () => {
    const requests: ModelProviderRequest[] = [];
    const { db, runtime, upload } = fixture(model(async function* (request) {
      requests.push(request);
      if (requests.length === 1) throw new ProviderHttpError("test", 422, null, "This model does not accept input_image");
      yield done("text only");
    }));
    const session = db.createSession({ kind: "bot" });
    for (let i = 1; i <= 4; i++) {
      db.insertMessage({ sessionId: session.id, role: "user", content: "old " + i, status: "committed", dataClass: "personal",
        metadata: { images: [upload("old-" + i + ".png")] } });
    }
    const result = await runtime.sendMessage({ sessionId: session.id, content: "new", images: [upload("new.png")] }).completion;
    expect(result.error).toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests[0]?.messages.flatMap((message) => message.images?.map(({ basename }) => basename) ?? []))
      .toEqual(["old-3.png", "old-4.png", "new.png"]);
    expect(requests[0]?.messages[0]?.content).toContain("[历史图片已省略: old-1.png]");
    expect(requests[1]?.messages.at(-1)?.content).toContain("[当前模型不支持图片输入，已移除附带图片: new.png]");
    expect(JSON.stringify(requests[1])).not.toContain(dataBase64);
    expect(JSON.stringify(db.listTurnTraces(20))).not.toContain(dataBase64);
    expect(db.listAuditEvents(25).filter((event) => event.eventType === "runtime.images_stripped_fallback")).toHaveLength(1);
  });

  test("gateway filters image bytes with their data classes in both input representations", async () => {
    const requests: ModelProviderRequest[] = [];
    const { db, gateway } = fixture(model(async function* (request) { requests.push(request); yield done("ok"); }));
    const session = db.createSession({ kind: "bot" });
    gateway.setSlotScope("companion", "public_only");
    const messages = [
      { role: "user" as const, content: "private", dataClass: "personal" as const, images: [wireImage] },
      { role: "user" as const, content: "public", dataClass: "public" as const },
    ];
    await collect(gateway.streamModel({ ...baseRequest, sessionId: session.id, messages,
      items: messages.map((message) => ({ ...message, type: "message" })) }));
    expect(requests[0]?.messages).toEqual([{ role: "user", content: "public" }]);
    expect(requests[0]?.items).toEqual([{ type: "message", role: "user", content: "public" }]);
  });
});

describe("Stage 2 reasoning", () => {
  const message = { role: "user" as const, content: "inspect", images: [wireImage] };

  test("Responses uses native image parts and streams one separator per nonempty summary part", async () => {
    const http = capture(() => sse(
      { type: "response.reasoning_summary_text.delta", item_id: "rs", summary_index: 0, delta: "Inspecting" },
      { type: "response.reasoning_summary_part.done", item_id: "rs", summary_index: 0 },
      { type: "response.reasoning_summary_part.done", item_id: "rs", summary_index: 1 },
      { type: "response.reasoning_summary_text.delta", item_id: "rs", summary_index: 2, delta: "Finished\n" },
      { type: "response.reasoning_summary_part.done", item_id: "rs", summary_index: 2 }, responsesDone));
    const provider = new OpenAIResponsesProvider({ ...http, model: "gpt-5" });
    const chunks = await collect(provider.stream({ ...baseRequest, reasoningEffort: "high", items: [{ ...message, type: "message" }] }));
    expect(http.payloads[0]?.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(http.payloads[0]?.input[0].content).toEqual([
      { type: "input_text", text: "inspect" }, { type: "input_image", image_url: dataUrl },
    ]);
    expect(chunks.filter((c): c is Extract<ModelStreamChunk, { type: "reasoning_delta" }> => c.type === "reasoning_delta").map(({ text }) => text)).toEqual(["Inspecting", "\n", "Finished\n"]);
    await collect(provider.stream({ ...baseRequest, reasoningEffort: "off", messages: [{ ...message, content: "" }] }));
    expect(http.payloads[1]?.reasoning).toEqual({ effort: "none" });
    expect(http.payloads[1]?.input[0].content).toEqual([{ type: "input_image", image_url: dataUrl }]);
    await collect(provider.stream({ ...baseRequest, reasoningEffort: "off", omitReasoningParameters: true, messages: [{ ...message, content: "" }] }));
    expect(http.payloads[2]?.reasoning).toBeUndefined();
  });

  test("Anthropic emits base64 image blocks and fixed-budget or adaptive thinking", async () => {
    const http = capture(() => sse(
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Checking" } },
      { type: "message_stop" }));
    const adaptive = new AnthropicMessagesProvider({ ...http, model: "claude-opus-4-6" });
    const older = new AnthropicMessagesProvider({ ...http, model: "claude-sonnet-4-5" });
    const chunks = await collect(adaptive.stream({ ...baseRequest, messages: [message], reasoningEffort: "medium" }));
    expect(chunks[0]).toEqual({ type: "reasoning_delta", text: "Checking" });
    expect(http.payloads[0]).toMatchObject({ thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "medium" } });
    expect(http.payloads[0]?.messages[0].content).toEqual([
      { type: "text", text: "inspect", cache_control: { type: "ephemeral" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: dataBase64 }, cache_control: { type: "ephemeral" } },
    ]);
    const hidden = await collect(older.stream({ ...baseRequest, messages: [message], reasoningEffort: "high", reasoningSummary: false }));
    expect(hidden.some(({ type }) => type === "reasoning_delta")).toBe(false);
    expect(http.payloads[1]).toMatchObject({ max_tokens: 13312, thinking: { type: "enabled", budget_tokens: 12288 } });
  });

  test("Chat Completions serializes image-only items and maps each vendor's reasoning controls", async () => {
    const http = capture(() => sse(
      { choices: [{ delta: { reasoning_content: "One" } }, { delta: { reasoning: "Two" } }] }, "[DONE]"));
    const cases = [
      { vendor: "openrouter", model: "x", effort: "off", expected: { reasoning: { effort: "none" } } },
      { vendor: "deepseek", model: "deepseek-v4", effort: "medium", expected: { thinking: { type: "enabled" }, reasoning_effort: "medium" } },
      { vendor: "deepseek", model: "deepseek-v3.2", effort: "off", expected: { thinking: { type: "disabled" } } },
      { vendor: "gemini", model: "gemini-2.5", effort: "high", expected: { reasoning_effort: "high" } },
      { vendor: "openai", model: "o3", effort: "off", expected: {} },
    ] as const;
    for (const { vendor, model, effort, expected } of cases) {
      const provider = new OpenAIChatCompletionsProvider({ ...http, vendor, model });
      const chunks = await collect(provider.stream({ ...baseRequest, reasoningEffort: effort,
        items: [{ ...message, content: "", type: "message" }] }));
      const payload = http.payloads.at(-1)!;
      expect(payload).toMatchObject(expected);
      if (!("reasoning_effort" in expected)) expect(payload.reasoning_effort).toBeUndefined();
      expect(payload.messages[1].content).toEqual([{ type: "image_url", image_url: { url: dataUrl } }]);
      expect(chunks.slice(0, 2)).toEqual([{ type: "reasoning_delta", text: "One" }, { type: "reasoning_delta", text: "Two" }]);
    }
  });

  test("persists slot settings across reload and detects reasoning cache drift", async () => {
    const provider = new MockModelProvider({ chunkDelayMs: 0 });
    const { db, gateway, budget } = fixture(provider);
    const broker = new CredentialBroker({}, { store: { kind: "local_file", get: () => null, set: () => {}, delete: () => {} } });
    const manager = new ModelSettingsManager(db, gateway, broker, budget);
    const companion = { protocol: "mock" as const, model: "mock-local-v1", reasoningEffort: "high" as const, reasoningSummary: false };
    expect(manager.updateSettings({ companion, worker: { ...companion, reasoningEffort: "low", reasoningSummary: true } }).slots.companion)
      .toMatchObject({ reasoningEffort: "high", reasoningSummary: false });
    expect(JSON.parse(db.getState("model_slots_v02")!).worker).toMatchObject({ reasoningEffort: "low", reasoningSummary: true });
    manager.reload();
    expect(gateway.getSlotInfo("companion")).toMatchObject({ reasoningEffort: "high", reasoningSummary: false });
    expect(manager.getSettings().slots.worker).toMatchObject({ reasoningEffort: "low", reasoningSummary: true });
    const session = db.createSession({ kind: "bot" });
    const request = {
      sessionId: session.id,
      instructions: baseRequest.instructions,
      maxOutputTokens: baseRequest.maxOutputTokens,
      messages: [{ role: "user" as const, content: "hello", dataClass: "public" as const }],
    };
    await collect(gateway.streamModel(request));
    await collect(gateway.streamModel({ ...request, reasoningEffort: "off" }));
    expect(db.listTurnTraces(5).some((trace) => trace.metadata.cachePrefixDrift === "reasoning_changed")).toBe(true);
  });

  test("unsupported compatible endpoints retry without reasoning parameters", async () => {
    let attempt = 0;
    const http = capture(() => ++attempt === 1 ? new Response('{"error":"unknown parameter reasoning_effort"}', { status: 400 })
      : sse({ choices: [{ delta: { content: "compatible" } }] }, "[DONE]"));
    const provider = new OpenAIChatCompletionsProvider({ ...http, model: "legacy" });
    const { db, gateway, runtime } = fixture(provider);
    gateway.setSlotConfig("companion", { provider, reasoningEffort: "medium" });
    const session = db.createSession({ kind: "bot" });
    const result = await runtime.sendMessage({ sessionId: session.id, content: "hello" }).completion;
    expect(result.assistantMessage.content).toBe("compatible");
    expect(http.payloads.map((payload) => payload.reasoning_effort)).toEqual(["medium", undefined]);
    expect(db.listAuditEvents(15).filter((event) => event.eventType === "runtime.reasoning_effort_fallback")).toHaveLength(1);
  });

  test("retains signed Anthropic thinking across tool results and excludes signatures from SQLite", async () => {
    const signature = "signed-thinking-must-not-be-stored";
    let calls = 0;
    const http = capture(() => ++calls === 1 ? sse(
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Checking" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "read_1", name: "workspace_read", input: {} } },
      { type: "content_block_stop", index: 1 },
      { type: "message_stop" }) : sse(
      { type: "content_block_delta", delta: { type: "text_delta", text: "Finished" } }, { type: "message_stop" }));
    const provider = new AnthropicMessagesProvider({ ...http, model: "claude-opus-4-6" });
    const { db, gateway, runtime, toolGateway } = fixture(provider);
    gateway.setSlotConfig("companion", { provider, reasoningEffort: "medium" });
    const session = db.createSession({ kind: "bot" });
    toolGateway.registerTool({
      descriptor: { name: "workspace_read", description: "Test read", parameters: { type: "object", properties: {} },
        defaultPermission: "auto_allow", sideEffect: false, egressTarget: "local", resultDataClass: "public" },
      execute: async () => {
        runtime.steerSession({ sessionId: session.id, content: "Adjust" });
        return { output: "Tool result" };
      },
    });
    const result = await runtime.sendMessage({ sessionId: session.id, content: "Check" }).completion;
    expect(result.assistantMessage.content).toBe("Finished");
    expect(http.payloads[1]?.messages[1].content[0]).toEqual({ type: "thinking", thinking: "Checking", signature });
    expect(http.payloads[1]?.messages[2].content).toMatchObject([
      { type: "tool_result", tool_use_id: "read_1" },
      { type: "text", text: expect.stringMatching(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} \| id=msg_[^\]]+\]\nAdjust$/) },
    ]);
    expect(JSON.stringify(db.listMessages(session.id))).not.toContain(signature);
  });

  test("partial reasoning prevents provider retries and is persisted on errors and aborts", async () => {
    const http = capture(() => sse({ type: "response.reasoning_summary_text.delta", delta: "Already streamed" }));
    const external = new OpenAIResponsesProvider({ ...http, model: "gpt-5", retryBaseDelayMs: 0 });
    await expect(collect(external.stream(baseRequest))).rejects.toBeInstanceOf(StreamInterruptedError);
    expect(http.payloads).toHaveLength(1);
    const secret = "sk-" + "Abcd".repeat(8);
    for (const abort of [false, true]) {
      const provider = model(async function* () {
        yield { type: "reasoning_delta", text: "Thinking " };
        yield { type: "reasoning_delta", text: secret };
        throw new ProviderHttpError("test", 400, null, "image and reasoning unsupported");
      });
      const { db, gateway, runtime, events, upload } = fixture(provider);
      gateway.setSlotConfig("companion", { provider, reasoningEffort: "high" });
      const session = db.createSession({ kind: "bot" });
      if (abort) runtime.subscribe((event) => {
        if (event.type === "message.reasoning_delta" && event.delta === "[redacted secret]") runtime.abortSession(session.id);
      });
      const result = await runtime.sendMessage({ sessionId: session.id, content: "hello", images: [upload("test.png")] }).completion;
      expect(result.assistantMessage.status).toBe(abort ? "interrupted" : "error");
      expect(result.assistantMessage.metadata.reasoningSummary).toBe("[redacted secret]");
      expect(JSON.stringify(events)).not.toContain(secret);
      expect(db.listAuditEvents(25).some((event) => /fallback/.test(event.eventType))).toBe(false);
      expect(runtime.getActiveTurnSnapshot(session.id)).toBeNull();
    }
  });
});

describe("Stage 2 steering and reconnect", () => {
  test("queues a steer during an in-flight tool, restores the snapshot and sends results before the steer", async () => {
    const running = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requests: ModelProviderRequest[] = [];
    const { db, runtime, toolGateway, events, request, upload } = fixture(model(async function* (request) {
      requests.push(request);
      if (requests.length === 1) {
        yield { type: "reasoning_delta", text: "Checking the workspace" };
        yield done("", [{ name: "workspace_read", callId: "read", argumentsJson: "{}" }]);
      } else yield done("Adjusted direction");
    }));
    const session = db.getOrCreatePrimaryBotSession();
    toolGateway.registerTool({
      descriptor: { name: "workspace_read", description: "Test read", parameters: { type: "object", properties: {} },
        defaultPermission: "auto_allow", sideEffect: false, egressTarget: "local", resultDataClass: "public" },
      execute: async () => { running.resolve(); await release.promise; return { output: "tool result" }; },
    });
    const routes = "/api/sessions/" + session.id;
    const turn = runtime.sendMessage({ sessionId: session.id, content: "Read workspace" });
    try {
      await running.promise;
      const image = upload("steer.png");
      const steered = await request(routes + "/steer", { content: "Change direction", images: [image] });
      expect(steered.status).toBe(202);
      const { mode, userMessage } = await steered.json();
      expect(mode).toBe("steered");
      expect(userMessage.metadata).toMatchObject({ steered: true, images: [image] });
      const viaMessages = await request(routes + "/messages", { content: "Keep answers short", steerIfActive: true });
      expect((await viaMessages.json()).mode).toBe("steered");
      const before = db.listMessages(session.id).length;
      const secret = "sk-" + "test".repeat(8);
      expect(() => runtime.steerSession({ sessionId: session.id, content: secret })).toThrow("secret");
      const blocked = await request(routes + "/steer", { content: secret });
      expect((await blocked.json()).blockedSecret).toBe(true);
      expect(db.listMessages(session.id)).toHaveLength(before);
      for (const path of [routes + "/messages", "/api/chat/main"]) {
        const reconnect = await (await request(path)).json();
        expect(reconnect).toMatchObject({ active: true, activeTurn: { reasoningSummary: "Checking the workspace",
          pendingSteerCount: 2, tools: [{ callId: "read", toolName: "workspace_read", status: "running" }] } });
      }
    } finally {
      release.resolve();
    }
    const result = await turn.completion;
    expect(result).toMatchObject({ aborted: false, assistantMessage: { content: "Adjusted direction",
      metadata: { reasoningSummary: "Checking the workspace" } } });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.items?.slice(-3)).toMatchObject([
      { type: "function_call_output", callId: "read", output: expect.stringContaining("tool result") },
      { type: "message", role: "user", content: expect.stringMatching(/Change direction$/), images: [wireImage] },
      { type: "message", role: "user", content: expect.stringMatching(/Keep answers short$/) },
    ]);
    const queuedIds = events.flatMap((event) => event.type === "turn.steered" ? [event.message.id] : []);
    expect(events).toContainEqual(expect.objectContaining({ type: "turn.steer_applied", steerMessageIds: queuedIds }));
    expect(await (await request(routes + "/messages")).json()).toMatchObject({ active: false, activeTurn: null });
  });

  test("idle steering starts a turn and final-step steering follows up without duplicate messages", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requests: ModelProviderRequest[] = [];
    const { db, runtime, request } = fixture(model(async function* (request) {
      requests.push(request);
      if (requests.length === 1) { started.resolve(); await release.promise; }
      yield done("answer");
    }), { maxToolSteps: 1 });
    const session = db.createSession({ kind: "bot" });
    const routes = "/api/sessions/" + session.id;
    const idle = runtime.steerSession({ sessionId: session.id, content: "Start" });
    expect(idle.mode).toBe("started");
    await started.promise;
    try {
      const late = await request(routes + "/steer", { content: "Follow-up" });
      expect((await late.json()).mode).toBe("steered");
    } finally {
      release.resolve();
    }
    await idle.completion;
    await runtime.waitForSessionIdle(session.id);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages.at(-1)?.content).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} \| id=msg_[^\]]+\]\nFollow-up$/);
    expect(db.listMessages(session.id).filter(({ role }) => role === "user").map(({ content }) => content)).toEqual(["Start", "Follow-up"]);
    expect(runtime.getActiveTurnSnapshot(session.id)).toBeNull();
    expect((await (await request(routes + "/steer", { content: "Idle HTTP" })).json()).mode).toBe("started");
    await runtime.waitForSessionIdle(session.id);
  });

  test("work-only steering keeps current tool results and drops previous chat history", async () => {
    const requests: ModelProviderRequest[] = [];
    const { db, runtime, toolGateway } = fixture(model(async function* (request) {
      requests.push(request);
      if (requests.length === 1) yield done("", [{ name: "lookup", callId: "lookup_1", argumentsJson: "{}" }]);
      else yield done("Worker adapted");
    }));
    const session = db.createSession({ kind: "work" });
    db.insertMessage({ sessionId: session.id, role: "user", content: "Earlier unrelated task", status: "committed", dataClass: "personal" });
    toolGateway.registerTool({
      descriptor: { name: "lookup", description: "Test lookup", parameters: { type: "object", properties: {} },
        defaultPermission: "auto_allow", sideEffect: false, egressTarget: "local", resultDataClass: "public" },
      execute: async () => {
        runtime.steerSession({ sessionId: session.id, content: "Worker steer" });
        return { output: "Worker result" };
      },
    });
    const result = await runtime.sendMessage({ sessionId: session.id, content: "New task" }).completion;
    expect(result.assistantMessage.content).toBe("Worker adapted");
    expect(requests[1]?.items?.slice(-2)).toMatchObject([
      { type: "function_call_output", callId: "lookup_1", output: expect.stringContaining("Worker result") },
      { type: "message", role: "user", content: "Worker steer" },
    ]);
    expect(JSON.stringify(requests)).not.toContain("Earlier unrelated task");
  });

  test("steering a text-only step replays text before the next user, with restricted egress gated", async () => {
    for (const allowRestrictedModelEgress of [false, true]) {
      const requests: ModelProviderRequest[] = [];
      const { db, runtime } = fixture(model(async function* (request) {
        requests.push(request);
        if (requests.length === 1) yield { type: "delta", text: "First response" };
        yield done("Continue");
      }));
      const session = db.createSession({ kind: "bot", dataClass: "public" });
      runtime.subscribe((event) => {
        if (event.type === "message.delta") runtime.steerSession({ sessionId: session.id, content: "绝对私密",
          dataClass: "restricted", allowRestrictedModelEgress });
      });
      const result = await runtime.sendMessage({ sessionId: session.id, content: "begin" }).completion;
      expect(result.assistantMessage.dataClass).toBe("restricted");
      if (allowRestrictedModelEgress) {
        expect(result.error).toBeUndefined();
        expect(requests[1]?.messages.slice(-2)).toEqual([
          { role: "assistant", content: "First response" },
          { role: "user", content: expect.stringMatching(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} \| id=msg_[^\]]+\]\n绝对私密$/) },
        ]);
      } else {
        expect(result.assistantMessage.metadata.errorCode).toBe("EGRESS_BLOCKED");
        expect(requests).toHaveLength(1);
      }
    }
  });
});
