import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { currentTurnToolOutputs } from "../src/agent/core/rolling_context.ts";
import { createWebTools } from "../src/agent/tools/web_tools.ts";
import { loadConfig } from "../src/main.ts";
import { bootstrapAssistant } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest, ModelToolCall, RuntimeEvent } from "../src/types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pa-step6-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const requests: ModelProviderRequest[] = [];
  let respond: (request: ModelProviderRequest) => ModelToolCall[] | Promise<ModelToolCall[]> = () => [];
  const provider: ModelProvider = {
    name: "step6-capture", model: "test", isMock: true,
    async *stream(request) {
      const snapshot = { ...request, items: request.items?.slice() };
      requests.push(snapshot);
      const toolCalls = await respond(snapshot);
      yield { type: "completed", text: toolCalls.length ? "" : "已处理", toolCalls,
        usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 4, estimatedCostUsd: 0 } };
    },
  };
  const app = bootstrapAssistant({ ...loadConfig([], {}), dataDir: path.join(root, "data"),
    migrationsDir: path.resolve(import.meta.dir, "../migrations"),
    host: "127.0.0.1", port: 0, providerMode: "mock" }, {
    provider, disableBackgroundTimers: true,
    env: { ASSISTANT_PIM_BACKEND: "memory" },
    secretStore: { kind: "local_file", get: () => null, set: () => {}, delete: () => {} },
  });
  const session = app.db.getOrCreatePrimaryBotSession();
  cleanups.push(app.shutdown);
  return { app, root, requests, session,
    setResponse: (handler: typeof respond) => { respond = handler; },
    send: (dataClass?: "public") => app.runtime.sendMessage({ sessionId: session.id, content: "请检查文件", dataClass }),
    async request<T>(url: string, body: object | null, status: number, method = "POST"): Promise<T> {
      const response = await fetch(app.server.url + url, {
        method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
      });
      const payload = await response.json();
      expect({ status: response.status, payload }).toMatchObject({ status });
      return payload as T;
    },
  };
}

function call(name: string, args: object = {}, callId = name): ModelToolCall {
  return { name, callId, argumentsJson: JSON.stringify(args) };
}
const hasToolOutput = (request: ModelProviderRequest) => currentTurnToolOutputs(request.items).length > 0;
const started = "tool.started", completed = "tool.completed";
const isActivity = (event: RuntimeEvent) => event.type === started || event.type === completed;

test("streams asynchronous tool execution in order to subscribers and WebSocket clients", async () => {
  const { app, session, send, setResponse } = setup();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const events: RuntimeEvent[] = [];
  app.runtime.subscribe((event) => events.push(event));
  app.toolGateway.registerTool({
    descriptor: {
      name: "step6_delayed", description: "Test tool", parameters: { type: "object", properties: {} },
      defaultPermission: "auto_allow", sideEffect: false, egressTarget: "local", resultDataClass: "public",
    },
    async execute() {
      entered.resolve();
      await release.promise;
      return { output: "Done" };
    },
  });
  const ws = new WebSocket(app.server.url.replace(/^http/, "ws") + "/ws");
  cleanups.push(() => ws.close());
  const open = Promise.withResolvers<void>(), completeOverWs = Promise.withResolvers<void>();
  const received: RuntimeEvent[] = [];
  ws.onopen = () => open.resolve();
  ws.onerror = () => open.reject(new Error("WebSocket did not open"));
  ws.onmessage = ({ data }) => {
    const event = JSON.parse(String(data)) as RuntimeEvent;
    if (isActivity(event)) received.push(event);
    if (event.type === completed && event.callId === "run") completeOverWs.resolve();
  };
  await open.promise;
  setResponse((request) => hasToolOutput(request) ? [] : [call("step6_delayed", {}, "run")]);
  const turn = send();
  try {
    await entered.promise;
    expect(events.filter(isActivity)).toEqual([
      expect.objectContaining({ type: started, callId: "run", toolName: "step6_delayed" }),
    ]);
  } finally {
    release.resolve();
  }
  const result = await turn.completion;
  await completeOverWs.promise;
  expect(result.error).toBeUndefined();
  const activity = events.filter(isActivity);
  expect(activity).toHaveLength(2);
  expect(activity[1]).toMatchObject({ type: completed, callId: "run", status: "completed" });
  for (const event of activity) {
    expect(event).toMatchObject({ sessionId: session.id, messageId: result.assistantMessage.id });
  }
  expect(received.map(({ eventSeq: _s, emittedAt: _t, originDeviceId: _d, ...rest }) => rest)).toEqual(JSON.parse(JSON.stringify(activity)));
  expect(received.every((event) => typeof event.eventSeq === "number" && event.eventSeq > 0)).toBe(true);
  expect(events.findIndex((event) => event.type === "message.completed")).toBeGreaterThan(events.indexOf(activity[1]!));
});

test("replays native tool pairs and clears older outputs after Prompt Cache cooldown", async () => {
  const { app, requests, send, setResponse, session } = setup();
  const blockedUrl = `https://example.com/blocked/${"x".repeat(450)}`;
  const firstUrl = "https://example.com/first";
  const nextUrl = "https://example.com/next";
  const firstOutput = "first-result-marker";
  const nextOutput = "recent-result-marker";
  const fetchImpl = (async (input: string | URL | Request) => {
    if (input === blockedUrl) return new Response("Forbidden", { status: 403 });
    return new Response(`${input === firstUrl ? firstOutput : nextOutput} ${"a".repeat(2_000)}`);
  }) as unknown as typeof fetch;
  const [webFetch] = createWebTools({ fetchImpl, ssrfOptions: { skipDnsLookup: true } });
  app.toolGateway.registerTool(webFetch!);

  setResponse((request) => {
    const outputs = currentTurnToolOutputs(request.items);
    if (outputs.length === 0) return [
      call("web_fetch", { url: blockedUrl }, "fc|bad:id"),
      call("web_fetch", { url: firstUrl }, "first"),
    ];
    return [];
  });
  const first = await send("public").completion;
  expect(first.assistantMessage.status).toBe("committed");
  const saved = app.db.getMessage(first.assistantMessage.id)!;
  const trace = saved.metadata.toolTrace!;
  expect(trace.map(({ callId, toolName, status }) => [callId, toolName, status])).toEqual([
    ["fc|bad:id", "web_fetch", "failed"], ["first", "web_fetch", "completed"],
  ]);
  expect(trace[0]!.argsPreview).toHaveLength(240);
  expect(trace[0]!.errorText).toHaveLength(400);
  const outputPreview = trace[1]!.outputPreview!;
  expect(outputPreview.length).toBeLessThanOrEqual(1_500);
  expect(outputPreview).toContain("仅历史预览截断");
  const wire = requests.at(-1)!.items!.filter(item => item.type === "function_call_output");
  const replayPath = path.join(app.db.dataDir, "tool_replay", trace[1]!.replayId + ".txt");
  expect(fs.readFileSync(replayPath, "utf8")).toBe(wire[1]!.output);
  expect(outputPreview).toContain(firstOutput);

  setResponse(() => []);
  await send("public").completion;
  const secondRequest = requests.at(-1)!;
  const calls = secondRequest.items!.filter((item) => item.type === "function_call");
  const outputs = secondRequest.items!.filter((item) => item.type === "function_call_output");
  expect(calls.map(({ name }) => name)).toEqual(["web_fetch", "web_fetch"]);
  expect(calls[0]!.callId).toBe("fc_bad_id");
  expect(calls[1]!.callId).toBe("first");
  expect(outputs.map(item => item.output)).toEqual(wire.map(item => item.output));
  expect(app.runtime.getLastPrefixCacheCheck(session.id)).toMatchObject({ driftReason: "none", commonPrefixRatio: 1 });

  setResponse((request) => hasToolOutput(request) ? [] : [call("web_fetch", { url: nextUrl }, calls[0]!.callId)]);
  for (let i = 0; i < 6; i += 1) {
    expect((await send("public").completion).assistantMessage.status).toBe("committed");
  }
  setResponse(() => []);
  await send("public").completion;
  const hotOutputs = requests.at(-1)!.items!.filter((item) => item.type === "function_call_output");
  expect(hotOutputs[1]!.output).toContain(firstOutput);

  // Within 15m warm window, older tool outputs stay intact for Prompt Cache prefix stability.
  app.db.updateSessionToolClearState(session.id, { lastModelCallAt: new Date(Date.now() - 6 * 60_000).toISOString() });
  await send("public").completion;
  const warmOutputs = requests.at(-1)!.items!.filter((item) => item.type === "function_call_output");
  expect(warmOutputs[1]!.output).toContain(firstOutput);

  // Past 15m cooldown with >= 4,000 clearable chars, older tool outputs clear while latest 4 trace turns remain intact.
  app.db.updateSessionToolClearState(session.id, { lastModelCallAt: new Date(Date.now() - 16 * 60_000).toISOString() });
  await send("public").completion;
  const replay = requests.at(-1)!.items!;
  const replayOutputs = replay.filter((item) => item.type === "function_call_output");
  expect(replayOutputs[1]!.output).toContain("tool output cleared from history");
  expect(replayOutputs[1]!.output).toContain(`status=completed; originalOutputChars=${wire[1]!.output.length}`);
  expect(fs.existsSync(replayPath)).toBeFalse();
  for (const { output } of replayOutputs.slice(-4)) expect(output).toContain(nextOutput);
});

test("replays an empty interrupted assistant turn without an empty text block or private outputs", async () => {
  const { app, requests, send, session } = setup();
  app.gateway.setSlotScope("companion", "public_only");
  app.db.insertMessage({ sessionId: session.id, role: "user", dataClass: "public", status: "committed", content: "Prior task" });
  app.db.insertMessage({ sessionId: session.id, role: "assistant", dataClass: "public", status: "interrupted", content: "",
    metadata: { toolTrace: [
      { callId: "public", toolName: "web_fetch", status: "completed", argsPreview: '{"url":"https://example.com"}',
        dataClass: "public", outputPreview: "Public output" },
      { callId: "private", toolName: "workspace_read", status: "completed", argsPreview: '{"path":"sensitive.txt"}',
        dataClass: "personal", outputPreview: "Private output" },
    ] } });

  expect((await send("public").completion).assistantMessage.status).toBe("committed");
  const items = requests[0]!.items!;
  expect(items.map(({ type }) => type)).toEqual(["message", "function_call", "function_call_output", "message"]);
  expect(items[1]).toMatchObject({ type: "function_call", name: "web_fetch", argumentsJson: '{"url":"https://example.com"}' });
  expect(items[2]).toMatchObject({ type: "function_call_output", output: "Public output" });
});

test("imports UTF-8 attachments with previews, safe names, and rejects invalid uploads", async () => {
  type Attachment = { workspacePath: string; basename: string; preview: string; content?: string };
  const { app, request } = setup();
  const upload = "/api/workspace/import-upload";
  const content = "笔记 café\n";
  const uploaded = await request<Attachment>(upload, { filename: "..//笔记\\清单!.md", content }, 201);
  expect(uploaded).toMatchObject({ basename: "笔记清单.md", sizeBytes: Buffer.byteLength(content),
    preview: content, content, fullIncluded: true });
  expect(uploaded.workspacePath).toMatch(/^inbox_files\/[^/]+-笔记清单\.md$/);
  expect(fs.readFileSync(path.join(app.workspace.workspaceDir, uploaded.workspacePath), "utf8")).toBe(content);
  await request(upload, { filename: "bad.bin", content: "a\0b" }, 400);
});
