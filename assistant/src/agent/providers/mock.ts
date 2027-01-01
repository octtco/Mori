import type { ModelProvider, ModelProviderRequest, ModelStreamChunk, ModelToolCall, ToolDescriptor } from "../../types.ts";
import { currentTurnToolOutputs } from "../model_wire/conversation.ts";
import { mockScenario } from "./mock_scenarios.ts";
import { stripTurnContext } from "../model_wire/turn_envelope.ts";

export interface MockModelOptions {
  model?: string; chunkDelayMs?: number;
  responseBuilder?: (input: { instructions: string; messages: Array<{ role: "user" | "assistant"; content: string }> }) => string;
}

function parseExplicitTool(lastUser: string, tools?: ToolDescriptor[]): ModelToolCall | null {
  if (!tools?.length) return null;
  const m = /^\/tool\s+([a-zA-Z0-9_:-]+)\s*(\{[\s\S]*\})?$/.exec(stripTurnContext(lastUser).trim());
  if (!m || !tools.some((t) => t.name === m[1] || t.name === "tool_search")) return null;
  return { callId: `call_${crypto.randomUUID().slice(0, 10)}`, name: m[1]!, argumentsJson: m[2]?.trim() || "{}" };
}

function defaultMockReply(instructions: string, messages: Array<{ role: "user" | "assistant"; content: string }>, lastToolOutput?: string): string {
  const persona = /Name:\s*(.+)/i.exec(instructions)?.[1]?.trim() || "Alcor";
  if (lastToolOutput) return `[${persona} · Mock 模式] 已完成本步工具执行，真实结构化状态已展示在上方卡片中。需要继续处理什么可以随时说。`;
  const lastUser = stripTurnContext(messages.findLast((m) => m.role === "user")?.content ?? "").trim();
  if (!lastUser) return `[Mock 模式 · ${persona}] 我已就绪。当前未配置真实 OpenAI API Key，因此以本地 Mock 适配器响应。`;
  return `[${persona} · Mock 模式] 收到你的消息：「${lastUser.slice(0, 120)}${lastUser.length > 120 ? "…" : ""}」。\n\n当前运行在完整本地内核之上，仅语言生成由本地 MockAdapter 模拟。可用 \`/tool workspace_list {}\` 离线体验工具链路，或配置 OPENAI_API_KEY 接入真实模型。`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException("Aborted", "AbortError")); return; }
    const onAbort = () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class MockModelProvider implements ModelProvider {
  public readonly name = "mock";
  public readonly model: string;
  public readonly isMock = true;
  private readonly chunkDelayMs: number;
  private readonly responseBuilder?: MockModelOptions["responseBuilder"];

  constructor(options: MockModelOptions = {}) {
    this.model = options.model ?? "mock-local-v1";
    this.chunkDelayMs = options.chunkDelayMs ?? 15;
    this.responseBuilder = options.responseBuilder;
  }

  public async *stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
    const toolOutputs = currentTurnToolOutputs(request.items, request.currentTurnItemStart);
    const latestItem = request.items?.findLast((i) => i.type === "message" && i.role === "user");
    const latestUser = latestItem?.type === "message" ? latestItem : request.messages.findLast((m) => m.role === "user");
    const lastUser = latestUser?.content ?? "";

    const scenario = mockScenario(stripTurnContext(lastUser), request.tools, toolOutputs.length);
    const explicit = !scenario && !toolOutputs.length ? parseExplicitTool(lastUser, request.tools) : null;
    const calls = explicit ? [explicit] : scenario?.calls;
    if (calls) {
      for (const call of calls) yield { type: "tool_call", call };
      yield { type: "completed", text: "", toolCalls: calls,
        usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 12 * calls.length, estimatedCostUsd: 0 },
        responseId: `mock_tc_${crypto.randomUUID().slice(0, 8)}` };
      return;
    }

    const reply = scenario?.text ?? (this.responseBuilder
      ? this.responseBuilder({ instructions: request.instructions, messages: request.messages })
      : defaultMockReply(request.instructions, request.messages, toolOutputs.at(-1)?.output));
    const fullText = latestUser?.images?.length ? `${reply}\n已收到 ${latestUser.images.length} 张图片。` : reply;
    const chars = Array.from(fullText);
    let emitted = "";
    for (let i = 0; i < Math.max(1, chars.length); i += 8) {
      if (request.signal?.aborted) throw new DOMException("Mock stream aborted", "AbortError");
      await sleep(this.chunkDelayMs, request.signal);
      const piece = chars.slice(i, i + 8).join("");
      emitted += piece;
      yield { type: "delta", text: piece };
    }
    const inputChars = request.instructions.length + request.messages.reduce((s, m) => s + m.content.length, 0);
    yield {
      type: "completed", text: emitted,
      ...(scenario?.finishReason && { finishReason: scenario.finishReason }),
      usage: { inputTokens: Math.max(1, Math.ceil(inputChars / 4)), cachedTokens: 0, outputTokens: Math.max(1, Math.ceil(emitted.length / 4)), estimatedCostUsd: 0 },
      responseId: `mock_${crypto.randomUUID().slice(0, 12)}`,
    };
  }
}
