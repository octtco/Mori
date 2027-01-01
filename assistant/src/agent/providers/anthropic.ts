import type { ModelProvider, ModelProviderRequest, ModelStreamChunk, ModelToolCall, ModelUsage, ReasoningEffort, SupportedImageMime } from "../../types.ts";
import { createToolCallIdMap, parseToolArguments } from "../model_wire/tool_calls.ts";
import { splitTurnContextEnvelope } from "../model_wire/turn_envelope.ts";
import { extractProviderDiagnosticHeaders, providerStreamError, readProviderHttpError, retryOptions, StreamInterruptedError, streamWithRetry, type ProviderRetryOptions } from "./http_retry.ts";
import { parseSseStream } from "./sse.ts";

export interface AnthropicMessagesOptions extends ProviderRetryOptions {
  apiKey: string; model: string; baseUrl?: string; fetchImpl?: typeof fetch;
  pricing?: { inputPerMillion: number; cachedInputPerMillion: number; outputPerMillion: number };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const EPHEMERAL = { type: "ephemeral" } as const;
type ThinkingBlock = NonNullable<NonNullable<ModelToolCall["providerContext"]>["anthropicThinking"]>[number];
type Block = (
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: SupportedImageMime; data: string } }
  | ThinkingBlock
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string }
) & { cache_control?: typeof EPHEMERAL };

const ANTHROPIC_FIXED_BUDGETS: Record<Exclude<ReasoningEffort, "off">, number> = {
  minimal: 1024,
  low: 2048,
  medium: 6144,
  high: 12288,
  xhigh: 20480,
  max: 32768,
};

const sendable = (b: Block) => (b.type === "text" ? b.text.length > 0 : b.type === "thinking" ? Boolean(b.signature) : true);

export class AnthropicMessagesProvider implements ModelProvider {
  public readonly name = "anthropic";
  public readonly model: string;
  public readonly isMock = false;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pricing: NonNullable<AnthropicMessagesOptions["pricing"]>;

  constructor(private readonly options: AnthropicMessagesOptions) {
    this.model = options.model;
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pricing = options.pricing ?? { inputPerMillion: 3, cachedInputPerMillion: 0.75, outputPerMillion: 15 };
  }

  public stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
    return streamWithRetry(() => this.streamAttempt(request), retryOptions(this.options, request));
  }

  private async *streamAttempt(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
    const messages: Array<{ role: "user" | "assistant"; content: Block[] }> = [];
    const taggedBlocks: Array<{ block: Block; msgIndex: number; itemIndex?: number }> = [];
    const callId = createToolCallIdMap();
    const append = (role: "user" | "assistant", block: Block, itemIndex?: number) => {
      if (!sendable(block)) return;
      const prev = messages.at(-1);
      let msgIndex: number;
      if (prev?.role === role) {
        prev.content.push(block);
        msgIndex = messages.length - 1;
      } else {
        messages.push({ role, content: [block] });
        msgIndex = messages.length - 1;
      }
      taggedBlocks.push({ block, msgIndex, itemIndex });
    };
    const appendMsg = ({ role, content, images }: ModelProviderRequest["messages"][number], itemIndex?: number) => {
      if (role === "user") {
        const { harnessContext, userContent } = splitTurnContextEnvelope(content);
        if (harnessContext) {
          append(role, { type: "text", text: `<system-reminder>\n${harnessContext}\n</system-reminder>` }, itemIndex);
          append(role, { type: "text", text: userContent }, itemIndex);
          for (const { mimeType, dataBase64 } of images ?? []) append(role, { type: "image", source: { type: "base64", media_type: mimeType, data: dataBase64 } }, itemIndex);
          return;
        }
      }
      append(role, { type: "text", text: content }, itemIndex);
      for (const { mimeType, dataBase64 } of images ?? []) append(role, { type: "image", source: { type: "base64", media_type: mimeType, data: dataBase64 } }, itemIndex);
    };
    const appendThinking = (block: Block, itemIndex?: number) => {
      if (!sendable(block)) return;
      const prev = messages.at(-1);
      let msgIndex: number;
      if (prev?.role === "assistant") {
        const firstNonThinkingIdx = prev.content.findIndex((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
        if (firstNonThinkingIdx >= 0) prev.content.splice(firstNonThinkingIdx, 0, block);
        else prev.content.push(block);
        msgIndex = messages.length - 1;
      } else {
        messages.push({ role: "assistant", content: [block] });
        msgIndex = messages.length - 1;
      }
      taggedBlocks.push({ block, msgIndex, itemIndex });
    };
    if (request.items?.length) {
      for (let itemIndex = 0; itemIndex < request.items.length; itemIndex += 1) {
        const item = request.items[itemIndex]!;
        if (item.type === "message") appendMsg(item, itemIndex);
        else if (item.type === "function_call") {
          if (request.reasoningEffort !== "off" && !request.omitReasoningParameters) {
            for (const block of item.providerContext?.anthropicThinking ?? []) appendThinking(block, itemIndex);
          }
          append("assistant", { type: "tool_use", id: callId(item.callId), name: item.name, input: parseToolArguments(item.argumentsJson) ?? {} }, itemIndex);
        } else append("user", { type: "tool_result", tool_use_id: callId(item.callId), content: item.output }, itemIndex);
      }
    } else {
      for (let idx = 0; idx < request.messages.length; idx += 1) appendMsg(request.messages[idx]!, idx);
    }

    // Place Breakpoint #3 on the last stable history message (before the volatile current turn)
    // and Breakpoint #4 on the final eligible block so cross-turn AND in-turn prefixes both hit cache.
    const eligible = taggedBlocks.filter((e) => e.block.type !== "thinking" && e.block.type !== "redacted_thinking");
    const tailEntry = eligible.at(-1);
    if (tailEntry) {
      tailEntry.block.cache_control = EPHEMERAL;
      const turnStart = typeof request.currentTurnItemStart === "number" && request.currentTurnItemStart > 0
        ? request.currentTurnItemStart
        : undefined;
      const historyEntry = (turnStart !== undefined
        ? eligible.findLast((e) => e.itemIndex !== undefined && e.itemIndex < turnStart)
        : undefined)
        ?? eligible.findLast((e) => e.msgIndex < tailEntry.msgIndex)
        ?? (eligible.length >= 2 ? eligible[eligible.length - 2] : undefined);
      if (historyEntry && historyEntry !== tailEntry) {
        historyEntry.block.cache_control = EPHEMERAL;
      }
    }

    const payload: Record<string, unknown> = { model: this.model, messages, max_tokens: request.maxOutputTokens, stream: true };
    const effort = request.reasoningEffort;
    if (effort && !request.omitReasoningParameters) {
      const fixedBudget = /^claude-(?:3|opus-4[-.][015]|sonnet-4[-.][05]|haiku-4[-.]5)/i.test(this.model);
      if (effort === "off") { if (!fixedBudget) payload.thinking = { type: "disabled" }; }
      else if (fixedBudget) {
        const budget = ANTHROPIC_FIXED_BUDGETS[effort];
        payload.max_tokens = Math.max(request.maxOutputTokens, budget + 1024);
        payload.thinking = { type: "enabled", budget_tokens: budget };
      } else {
        payload.thinking = { type: "adaptive", ...(request.reasoningSummary !== false ? { display: "summarized" } : {}) };
        payload.output_config = { effort: effort === "minimal" ? "low" : effort };
      }
    }
    if (request.instructions) payload.system = [{ type: "text", text: request.instructions, cache_control: EPHEMERAL }];
    if (request.tools?.length) {
      payload.tools = request.tools.map((t, i) => ({ name: t.name, description: t.description, input_schema: t.parameters, ...(i === request.tools!.length - 1 ? { cache_control: EPHEMERAL } : {}) }));
      if (request.parallelToolCalls === false) payload.tool_choice = { type: "auto", disable_parallel_tool_use: true };
    }

    const res = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
      method: "POST", body: JSON.stringify(payload), signal: request.signal, redirect: "error",
      headers: { "x-api-key": this.options.apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
    });
    if (!res.ok) throw await readProviderHttpError(this.name, res);
    if (!res.body) throw new StreamInterruptedError("Anthropic Messages returned an empty stream.");
    const { providerRequestId, responseHeaders } = extractProviderDiagnosticHeaders(res.headers);

    const toolBlocks = new Map<number, ModelToolCall>(), initialToolInput = new Map<number, string>();
    const thinkingBlocks = new Map<number, ThinkingBlock>(), pendingThinking: ThinkingBlock[] = [], calls: ModelToolCall[] = [];
    let text = "", responseId: string | undefined, finishReason: string | undefined, inputTokens = 0, cachedTokens = 0, outputTokens = 0, sawMessageStop = false;

    for await (const frame of parseSseStream(res.body, request.signal, this.options.streamIdleTimeoutMs)) {
      let event: Record<string, unknown>;
      try { event = obj(JSON.parse(frame.data)); } catch { continue; }
      const kind = typeof event.type === "string" ? event.type : frame.event;
      if (kind === "error") throw providerStreamError(this.name, event.error, { providerRequestId, responseHeaders });
      if (kind === "message_start") {
        const msg = obj(event.message), u = obj(msg.usage);
        if (typeof msg.id === "string") responseId = msg.id;
        cachedTokens = Number(u.cache_read_input_tokens ?? 0);
        inputTokens = Number(u.input_tokens ?? 0) + cachedTokens + Number(u.cache_creation_input_tokens ?? 0);
        outputTokens = Number(u.output_tokens ?? 0);
      } else if (kind === "content_block_start") {
        const block = obj(event.content_block), idx = Number(event.index);
        if (block.type === "thinking" && Number.isInteger(idx)) thinkingBlocks.set(idx, { type: "thinking", thinking: String(block.thinking ?? ""), signature: "" });
        else if (block.type === "redacted_thinking" && typeof block.data === "string" && Number.isInteger(idx)) thinkingBlocks.set(idx, { type: "redacted_thinking", data: block.data });
        if (block.type === "tool_use" && Number.isInteger(idx)) {
          toolBlocks.set(idx, { callId: String(block.id ?? ""), name: String(block.name ?? ""), argumentsJson: "" });
          initialToolInput.set(idx, JSON.stringify(obj(block.input)));
        }
        if (block.type === "text" && typeof block.text === "string" && block.text) { text += block.text; yield { type: "delta", text: block.text }; }
      } else if (kind === "content_block_delta") {
        const d = obj(event.delta), idx = Number(event.index);
        if (d.type === "text_delta" && typeof d.text === "string") { text += d.text; yield { type: "delta", text: d.text }; }
        else if (d.type === "thinking_delta" && typeof d.thinking === "string") {
          const b = thinkingBlocks.get(idx); if (b?.type === "thinking") b.thinking += d.thinking;
          if (request.reasoningSummary !== false) yield { type: "reasoning_delta", text: d.thinking };
        } else if (d.type === "signature_delta" && typeof d.signature === "string") {
          const b = thinkingBlocks.get(idx); if (b?.type === "thinking") b.signature = d.signature;
        } else if (d.type === "input_json_delta") {
          const c = toolBlocks.get(idx); if (c && typeof d.partial_json === "string") c.argumentsJson += d.partial_json;
        }
      } else if (kind === "content_block_stop") {
        const idx = Number(event.index), thinking = thinkingBlocks.get(idx);
        if (thinking) { if (sendable(thinking)) pendingThinking.push(thinking); thinkingBlocks.delete(idx); }
        const call = toolBlocks.get(idx);
        if (call) {
          call.argumentsJson ||= initialToolInput.get(idx) ?? "{}";
          if (pendingThinking.length) call.providerContext = { anthropicThinking: pendingThinking.splice(0) };
          calls.push(call); yield { type: "tool_call", call };
          toolBlocks.delete(idx); initialToolInput.delete(idx);
        }
      } else if (kind === "message_delta") {
        const d = obj(event.delta);
        if (typeof d.stop_reason === "string" && d.stop_reason) finishReason = d.stop_reason;
        const u = obj(event.usage); if (u.output_tokens !== undefined) outputTokens = Number(u.output_tokens);
      } else if (kind === "message_stop") { sawMessageStop = true; break; }
    }
    if (request.signal?.aborted) throw new DOMException("Stream aborted", "AbortError");
    if (!sawMessageStop) throw new StreamInterruptedError("Anthropic stream ended prematurely before message_stop.");
    const usage: ModelUsage = {
      inputTokens, cachedTokens, outputTokens,
      estimatedCostUsd: Number((((inputTokens - cachedTokens) * this.pricing.inputPerMillion + cachedTokens * this.pricing.cachedInputPerMillion + outputTokens * this.pricing.outputPerMillion) / 1_000_000).toFixed(6)),
    };
    yield { type: "completed", text, toolCalls: calls.length ? calls : undefined, usage, responseId, finishReason, ...(providerRequestId ? { providerRequestId } : {}), responseHeaders };
  }
}
