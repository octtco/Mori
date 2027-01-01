import { expect, test } from "bun:test";
import type { ModelProviderRequest, ModelStreamChunk, ToolDescriptor } from "../src/types.ts";
import { withTurnContext } from "../src/agent/model_wire/turn_envelope.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { replyCards } from "../src/agent/cards/siu/inline-cards.ts";

function descriptor(name: string, sideEffect = false): ToolDescriptor {
  return {
    name, description: "", parameters: { type: "object", properties: {} },
    defaultPermission: "auto_allow", sideEffect, egressTarget: "local", resultDataClass: "personal",
  };
}

async function run(content: string, tools: ToolDescriptor[] = [], outputs = 0) {
  const provider = new MockModelProvider({ chunkDelayMs: 0 });
  const user = { type: "message", role: "user", content } as const;
  const items: ModelProviderRequest["items"] = [user];
  for (let i = 0; i < outputs; i++) items.push({ type: "function_call_output", callId: String(i), output: "ok" });
  const chunks: ModelStreamChunk[] = [];
  for await (const chunk of provider.stream({ instructions: "", messages: [user], items, tools, maxOutputTokens: 4096 })) {
    chunks.push(chunk);
  }
  const end = chunks.at(-1);
  if (end?.type !== "completed") throw new Error("Missing completion");
  const deltas = chunks.filter(c => c.type === "delta");
  expect(deltas.map(c => c.text).join("")).toBe(end.text);
  const calls = chunks.filter(c => c.type === "tool_call").map(c => c.call);
  expect(calls).toEqual(end.toolCalls ?? []);
  return { ...end, calls, count: deltas.length };
}

test("demo menu strips the live context and lists every command", async () => {
  const { text } = await run(withTurnContext("/demo", "context"));
  expect((await run("/demo help")).text).toBe(text);
  for (const command of ["long-stream", "cards", "truncation", "tool-burst", "reminder", "markdown-edge"]) {
    expect(text).toContain("/demo " + command);
  }
});

test("long-stream exercises scrolling, code, lists, tables and Mermaid", async () => {
  const { text, count } = await run("/demo long-stream");
  expect(count).toBeGreaterThan(200);
  for (const marker of ["## ", "  - ", "```typescript", "```swift", "| ---", "```mermaid"]) {
    expect(text).toContain(marker);
  }
});

test("cards are parsed as interactive SIU", async () => {
  const { text } = await run("/demo cards");
  for (const tag of ["stat", "bars", "trend", "choice", "checklist"]) expect(text).toContain("<" + tag);
  expect(replyCards(text)[0]?.interactive).toBe(true);
});

test("truncation is a real partial completion", async () => {
  const result = await run("/demo truncation");
  expect(result.text.length).toBeGreaterThan(0);
  expect(result.finishReason).toBe("length");
});

test("edge cases survive delta assembly", async () => {
  const { text } = await run("/demo markdown-edge");
  for (const marker of ["\r\n", "````markdown", "👩🏽‍💻", "<svg", "<em>", "abcdefghij".repeat(10)]) {
    expect(text).toContain(marker);
  }
});

test("tool burst is read-only, distinct and ends after results", async () => {
  for (const name of ["workspace_list", "workspace_read"]) {
    const tools = [descriptor(name)];
    const { calls } = await run("/demo tool-burst", tools);
    expect(calls.map(c => c.name)).toEqual([name, name]);
    expect(calls[0]!.callId).not.toBe(calls[1]!.callId);
    const summary = await run("/demo tool-burst", tools, 2);
    expect(summary.calls).toHaveLength(0);
    expect(summary.text).toContain("2");
  }
  expect((await run("/demo tool-burst", [descriptor("workspace_list", true)])).calls).toHaveLength(0);
});

test("reminder only proposes when advertised", async () => {
  expect((await run("/demo reminder")).text).toContain("不可用");
  const tools = [descriptor("reminder_propose")];
  const { calls } = await run("/demo reminder", tools);
  expect(calls[0]?.name).toBe("reminder_propose");
  const args = JSON.parse(calls[0]!.argumentsJson);
  expect(Date.parse(args.dueIso)).toBeGreaterThan(Date.now());
  expect(args.title).toBeTruthy();
  expect((await run("/demo reminder", tools, 1)).calls).toHaveLength(0);
});

test("ordinary chat and explicit tool calls retain existing behavior", async () => {
  expect((await run("hello /demo")).text).toContain("收到你的消息：「hello /demo」");
  const tools = [descriptor("workspace_list")];
  const { calls } = await run('/tool workspace_list {"dir":"."}', tools);
  expect(calls[0]?.argumentsJson).toBe('{"dir":"."}');
  expect((await run("/tool workspace_list {}", tools, 1)).text).toContain("已完成本步工具执行");
});
