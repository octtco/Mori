import type { ModelProvider, ModelProviderRequest, ModelStreamChunk, ModelToolCall, ModelUsage } from "../../types.ts";
import { createToolCallIdMap, parseToolArguments } from "../model_wire/tool_calls.ts";
import { splitTurnContextEnvelope } from "../model_wire/turn_envelope.ts";
import { isDirector, extractProviderDiagnosticHeaders, providerStreamError, readProviderHttpError, retryOptions, StreamInterruptedError, streamWithRetry, type ProviderRetryOptions } from "./http_retry.ts";
import { parseSseStream } from "./sse.ts";

export interface ChatCompletionsOptions extends ProviderRetryOptions {
  apiKey?: string; model: string; baseUrl?: string;
  vendor?: "openai" | "gemini" | "deepseek" | "openrouter" | "custom_relay";
  fetchImpl?: typeof fetch;
  pricing?: { inputPerMillion: number; cachedInputPerMillion: number; outputPerMillion: number };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const TOOL_CALL_FIELDS = new Set(["index", "id", "type", "function"]);
const OPENAI_COMPAT_CACHE_MODEL_RE = /^(?:gpt-|o[134](?:[._-]|$)|chatgpt-)/i;

function extractBaseModelName(model: string): string {
  return model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
}

function mergeVendorFields(prev: Record<string, unknown>, inc: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...prev };
  for (const [k, v] of Object.entries(inc)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    const oldVal = Object.hasOwn(merged, k) ? merged[k] : undefined;
    merged[k] = v && typeof v === "object" && !Array.isArray(v) ? mergeVendorFields(obj(oldVal), obj(v)) : v;
  }
  return merged;
}

function messageContent({ content, images }: ModelProviderRequest["messages"][number]) {
  if (!images?.length) return content;
  return [
    ...(content ? [{ type: "text", text: content }] : []),
    ...images.map(({ mimeType, dataBase64 }) => ({ type: "image_url", image_url: { url: `data:${mimeType};base64,${dataBase64}` } })),
  ];
}

export class OpenAIChatCompletionsProvider implements ModelProvider {
  public readonly name: NonNullable<ChatCompletionsOptions["vendor"]>;
  public readonly model: string;
  public readonly isMock = false;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pricing: NonNullable<ChatCompletionsOptions["pricing"]>;
  private promptCacheKeySupported = true;

  constructor(private readonly options: ChatCompletionsOptions) {
    this.name = options.vendor ?? "openai";
    this.model = options.model;
    this.baseUrl = (options.baseUrl ?? (this.name === "gemini" ? "https://generativelanguage.googleapis.com/v1beta/openai"
      : this.name === "deepseek" ? "https://api.deepseek.com" : this.name === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.openai.com/v1")).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pricing = options.pricing ?? { inputPerMillion: 3, cachedInputPerMillion: 0.75, outputPerMillion: 12 };
  }

  public stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
    const compat = { includeUsage: true, promptCacheKey: this.promptCacheKeySupported };
    return streamWithRetry(() => this.streamAttempt(request, compat), retryOptions(this.options, request));
  }

  private async *streamAttempt(request: ModelProviderRequest, compat: { includeUsage: boolean; promptCacheKey: boolean }): AsyncGenerator<ModelStreamChunk, void, unknown> {
    const messages: Array<Record<string, unknown>> = [{ role: "system", content: request.instructions }];
    const baseModel = extractBaseModelName(this.model);
    const openRouter = this.name === "openrouter" || this.baseUrl.includes("openrouter.ai");
    const deepSeek = !openRouter && (this.name === "deepseek" || /deepseek-(?:reasoner|v3\.2|v4)/i.test(this.model));
    const supportsDeveloperRole = this.name === "openai" && /^(?:o[134]|gpt-[56])(?:[._-]|$)/i.test(baseModel);
    const pushMessage = (msg: { role: "user" | "assistant"; content: string; images?: ModelProviderRequest["messages"][number]["images"] }) => {
      if (msg.role === "user") {
        const { harnessContext, userContent } = splitTurnContextEnvelope(msg.content);
        if (harnessContext) {
          if (supportsDeveloperRole) {
            messages.push({ role: "developer", content: harnessContext });
            messages.push({ role: "user", content: messageContent({ ...msg, content: userContent }) });
          } else {
            messages.push({
              role: "user",
              content: messageContent({ ...msg, content: `<system-reminder>\n${harnessContext}\n</system-reminder>\n\n${userContent}` }),
            });
          }
          return;
        }
      }
      messages.push({ role: msg.role, content: messageContent(msg) });
    };
    if (request.items?.length) {
      const callId = createToolCallIdMap();
      let batch: Array<Record<string, unknown>> | undefined;
      for (const item of request.items) {
        if (item.type === "function_call") {
          if (!batch) {
            batch = [];
            const reasoning = deepSeek && request.reasoningEffort !== "off" && !request.omitReasoningParameters ? item.providerContext?.deepseekReasoning : undefined;
            const prev = messages.at(-1);
            if (prev && prev.role === "assistant" && !prev.tool_calls) {
              prev.tool_calls = batch;
              if (reasoning && !prev.reasoning_content) prev.reasoning_content = reasoning;
            } else {
              messages.push({ role: "assistant", content: "", tool_calls: batch, ...(reasoning ? { reasoning_content: reasoning } : {}) });
            }
          }
          batch.push({ ...item.vendorExtra, id: callId(item.callId), type: "function", function: { name: item.name, arguments: parseToolArguments(item.argumentsJson) ? item.argumentsJson : "{}" } });
        } else {
          if (item.type === "message" && !item.content && !item.images?.length) continue;
          batch = undefined;
          if (item.type === "message") pushMessage(item);
          else messages.push({ role: "tool", tool_call_id: callId(item.callId), content: item.output });
        }
      }
    } else {
      for (const m of request.messages) pushMessage(m);
    }

    const cacheKey = request.promptCacheKey ?? request.sessionId;
    const isOpenAiCompatCacheTarget = this.name === "openai"
      || (this.name === "custom_relay" && OPENAI_COMPAT_CACHE_MODEL_RE.test(baseModel));
    const sendPromptCacheKey = Boolean(cacheKey && isOpenAiCompatCacheTarget && compat.promptCacheKey);
    const payload: Record<string, unknown> = {
      model: this.model, messages, stream: true,
      [/^(?:o[134]|gpt-[56])(?:[._-]|$)/i.test(baseModel) ? "max_completion_tokens" : "max_tokens"]: request.maxOutputTokens,
      ...(sendPromptCacheKey ? { prompt_cache_key: cacheKey } : {}),
    };
    const effort = request.reasoningEffort;
    if (effort && !request.omitReasoningParameters) {
      if (openRouter) {
        payload.reasoning = { effort: effort === "off" ? "none" : effort };
      } else if (deepSeek) {
        payload.thinking = { type: effort === "off" ? "disabled" : "enabled" };
        if (effort !== "off" && /deepseek-(?:v4|flash)/i.test(baseModel)) {
          const dsEffort = effort === "minimal" ? "low" : (effort === "xhigh" || effort === "max") ? "high" : effort;
          payload.reasoning_effort = dsEffort;
        }
      } else if (effort === "off") {
        const cannotDisable = /^(?:o[134]|gemini-[34]|gemini-2\.5-pro)(?:[._-]|$)/i.test(baseModel)
          || (/^gpt-[56](?:[._-]|$)/i.test(baseModel) && /(?:^|[-_.])pro(?:$|[-_.])/i.test(baseModel));
        if (!cannotDisable) {
          payload.reasoning_effort = "none";
        }
      } else {
        payload.reasoning_effort = effort;
      }
    }
    if (request.tools?.length) {
      payload.tools = request.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
      if (request.parallelToolCalls === false) payload.parallel_tool_calls = false;
    }
    if (compat.includeUsage) payload.stream_options = { include_usage: true };

    const send = () => this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST", body: JSON.stringify(payload), signal: request.signal, redirect: "error",
      headers: {
        ...(this.options.apiKey?.trim() && { Authorization: `Bearer ${this.options.apiKey}` }),
        "Content-Type": "application/json",
        ...(cacheKey && openRouter
          ? { "x-session-id": cacheKey }
          : (cacheKey && Object.hasOwn(payload, "prompt_cache_key") ? { session_id: cacheKey } : {})),
      },
    });
    let res = await send();
    for (let compatRetry = 0; !res.ok && !isDirector(request) && compatRetry < 2; compatRetry += 1) {
      const error = await readProviderHttpError(this.name, res);
      if (res.status !== 400) throw error;
      const rejectedCacheKey = compat.promptCacheKey
        && Object.hasOwn(payload, "prompt_cache_key")
        && (/prompt_cache_key/i.test(error.body)
          || (this.name === "custom_relay"
            && !/stream_options/i.test(error.body)
            && /unknown[_ ]?param|unrecognized|extra[_ ]?forbidden|additional.?properties|unsupported[_ ]?param/i.test(error.body)));
      if (rejectedCacheKey) {
        request.signal?.throwIfAborted();
        compat.promptCacheKey = false;
        this.promptCacheKeySupported = false;
        delete payload.prompt_cache_key;
        request.onRetry?.({ attempt: compatRetry + 1, delayMs: 0, status: error.status, code: error.code ?? "prompt_cache_key_compat", errorName: error.name, providerRequestId: error.providerRequestId });
        res = await send();
        continue;
      }
      if (compat.includeUsage && /stream_options/i.test(error.body)) {
        request.signal?.throwIfAborted();
        compat.includeUsage = false;
        delete payload.stream_options;
        request.onRetry?.({ attempt: compatRetry + 1, delayMs: 0, status: error.status, code: error.code ?? "stream_options_compat", errorName: error.name, providerRequestId: error.providerRequestId });
        res = await send();
        continue;
      }
      throw error;
    }
    if (!res.ok) throw await readProviderHttpError(this.name, res);
    if (!res.body) throw new StreamInterruptedError("Chat Completions returned an empty stream.");
    const { providerRequestId, responseHeaders } = extractProviderDiagnosticHeaders(res.headers);

    const calls = new Map<number, ModelToolCall>();
    let text = "", toolReasoning = "", responseId: string | undefined, finishReason: string | undefined, sawDone = false, sawFinish = false;
    let usage: ModelUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };

    for await (const frame of parseSseStream(res.body, request.signal, this.options.streamIdleTimeoutMs)) {
      if (frame.data === "[DONE]") { sawDone = true; break; }
      let raw: unknown;
      try { raw = JSON.parse(frame.data); } catch { continue; }
      const chunk = obj(raw);
      if (chunk.error) throw providerStreamError(this.name, chunk.error, { providerRequestId, responseHeaders });
      if (typeof chunk.id === "string") responseId = chunk.id;
      if (chunk.usage) {
        const u = obj(chunk.usage);
        const inputTokens = Number(u.prompt_tokens ?? 0);
        const cachedTokens = Number(obj(u.prompt_tokens_details).cached_tokens ?? u.prompt_cache_hit_tokens ?? 0);
        const outputTokens = Number(u.completion_tokens ?? 0);
        usage = { inputTokens, cachedTokens, outputTokens, estimatedCostUsd: Number((((inputTokens - cachedTokens) * this.pricing.inputPerMillion + cachedTokens * this.pricing.cachedInputPerMillion + outputTokens * this.pricing.outputPerMillion) / 1_000_000).toFixed(6)) };
      }
      for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) {
        const rawFinish = obj(choice).finish_reason;
        if (rawFinish != null) { sawFinish = true; finishReason = String(rawFinish); }
        const delta = obj(obj(choice).delta);
        const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : delta.reasoning;
        if (typeof reasoning === "string") {
          if (deepSeek) toolReasoning += reasoning;
          if (request.reasoningSummary !== false) yield { type: "reasoning_delta", text: reasoning };
        }
        if (typeof delta.content === "string") { text += delta.content; yield { type: "delta", text: delta.content }; }
        for (const tRaw of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
          const t = obj(tRaw), idx = Number(t.index);
          if (!Number.isInteger(idx) || idx < 0) continue;
          const prev = calls.get(idx) ?? { callId: "", name: "", argumentsJson: "" }, fn = obj(t.function);
          const extra = Object.fromEntries(Object.entries(t).filter(([k]) => !TOOL_CALL_FIELDS.has(k)));
          const vendorExtra = mergeVendorFields(prev.vendorExtra ?? {}, extra);
          calls.set(idx, {
            callId: typeof t.id === "string" ? t.id : prev.callId,
            name: prev.name + (typeof fn.name === "string" ? fn.name : ""),
            vendorExtra: Object.keys(vendorExtra).length ? vendorExtra : undefined,
            argumentsJson: prev.argumentsJson + (typeof fn.arguments === "string" ? fn.arguments : ""),
          });
        }
      }
    }
    if (request.signal?.aborted) throw new DOMException("Stream aborted", "AbortError");
    if (!sawDone && !sawFinish) throw new StreamInterruptedError("Chat Completions stream ended prematurely before completion.");
    const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
    if (toolReasoning && toolCalls[0]) toolCalls[0].providerContext = { deepseekReasoning: toolReasoning };
    for (const call of toolCalls) yield { type: "tool_call", call };
    yield { type: "completed", text, toolCalls: toolCalls.length ? toolCalls : undefined, usage, responseId, finishReason, ...(providerRequestId ? { providerRequestId } : {}), responseHeaders };
  }
}
