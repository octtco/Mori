import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern, EgressBlockedError, type KernelGateway } from "../../kernel/gateway.ts";
import type { ModelStreamRequest, ModelStreamChunk, SideChatModelBinding, SideChatSpec } from "../../types.ts";
import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import { OpenAIChatCompletionsProvider } from "../providers/chat_completions.ts";
import { LocalModelStore, loopbackFetch } from "./local_models.ts";
import { PersonaStore } from "./persona_store.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import { newSpanId } from "../observability/trace_context.ts";
import { BindingError, LiveSlotDescriptorRegistry } from "../providers/slot_registry.ts";

export { BindingError, LiveSlotDescriptorRegistry };

type Local = Extract<SideChatModelBinding, { kind: "local_preset" }>;

export function referencedPersonas(db: KernelDatabase, spec: SideChatSpec) {
  const store = new PersonaStore(db);
  return (spec.participantPersonaIds ?? (spec.personaId ? [spec.personaId] : [])).map(id => store.get(id));
}

export function checkBinding(db: KernelDatabase, gateway: KernelGateway, sessionId: string, spec: SideChatSpec) {
  const b = spec.modelBinding;
  if (b.kind === "local_preset") {
    const live = new LocalModelStore(db).get(b.presetId);
    if (
      live.runtime !== b.runtime
      || live.baseUrl !== b.baseUrl
      || live.resolvedHost !== b.resolvedHost
      || live.port !== b.port
      || live.model !== b.model
      || live.contextWindowTokens !== b.contextWindowTokens
    ) {
      throw new BindingError("Local model binding changed.");
    }
    return;
  }
  if (b.kind === "cloud_preset") {
    const resolved = LiveSlotDescriptorRegistry.resolve(gateway, b.presetId, b.bindingRevision);
    if (Object.entries(resolved.binding).some(([key, value]) => b[key as keyof typeof b] !== value)) {
      throw new BindingError("Trusted model binding changed.");
    }
    return resolved;
  }
  if (b.kind !== "cloud_slot") throw new BindingError("Missing side chat binding.");
  const live = LiveSlotDescriptorRegistry.snapshot(gateway, sessionId, b.slot);
  if (live.provider !== b.provider || live.model !== b.model || live.protocol !== b.protocol
    || live.normalizedBaseUrl !== b.normalizedBaseUrl || live.companionProvider !== b.companionProvider) {
    throw new BindingError("Side chat model binding changed.");
  }
}

function estimateHistoryTokens(messages: ModelStreamRequest["messages"]): number {
  let chars = 0;
  for (const m of messages) chars += m.content.length;
  return Math.ceil(chars * 0.8);
}

function localRpSamplingDefaults(
  binding: Local,
  messages: ModelStreamRequest["messages"],
  cacheLane?: string,
): Record<string, unknown> | null {
  if (!cacheLane || !/^(?:chat|group):/.test(cacheLane) || /:(?:director|alcor)$/.test(cacheLane)) return null;
  const hasPriorAssistant = messages.some(m => m.role === "assistant");
  const historyCtx = hasPriorAssistant ? Math.min(720, Math.max(64, estimateHistoryTokens(messages))) : 0;
  if (binding.runtime === "mlx" || (binding.runtime === "openai_compatible" && /(?:mlx|mxfp)/i.test(binding.model))) {
    return {
      temperature: 0.80,
      top_p: 0.90,
      min_p: 0.05,
      ...(historyCtx > 0 ? { presence_penalty: 0.42, presence_context_size: historyCtx } : {}),
    };
  }
  return { temperature: 0.80, top_p: 0.90, ...(hasPriorAssistant ? { presence_penalty: 0.42 } : {}) };
}

/** Pure loopback local inference without turn_traces / TraceStore writes (reused by foreground turns and private background distillation). */
export async function* streamLocalPresetInference(
  binding: Local,
  req: {
    sessionId: string;
    instructions: string;
    messages: ModelStreamRequest["messages"];
    maxOutputTokens: number;
    signal?: AbortSignal;
    cacheLane?: string;
  },
): AsyncGenerator<ModelStreamChunk> {
  if (detectInlineSecretPattern([req.instructions, ...req.messages.map(m => m.content)])) {
    throw new EgressBlockedError("Credentials blocked before local model inference.", "secret");
  }
  const sampling = localRpSamplingDefaults(binding, req.messages, req.cacheLane);
  const fetchImpl = (sampling
    ? (input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === "string") {
          try {
            const parsed = JSON.parse(init.body) as Record<string, unknown>;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              return loopbackFetch(input, { ...init, body: JSON.stringify({ ...sampling, ...parsed }) });
            }
          } catch {
            // Keep original body if non-JSON.
          }
        }
        return loopbackFetch(input, init);
      }
    : loopbackFetch) as typeof fetch;
  const provider = new OpenAIChatCompletionsProvider({
    model: binding.model, vendor: "custom_relay", baseUrl: binding.baseUrl, fetchImpl,
    pricing: { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 },
  });
  for await (const chunk of provider.stream({
    instructions: req.instructions, messages: req.messages, signal: req.signal, maxOutputTokens: req.maxOutputTokens,
    promptCacheKey: `${req.sessionId}:${req.cacheLane ?? "local"}`, omitReasoningParameters: true,
  })) {
    yield chunk;
  }
}

// The generator starts on next(). Do not suspend between checking the live slot and entering the gateway.
export async function* streamBoundModel(db: KernelDatabase, gateway: KernelGateway, req: ModelStreamRequest, trace?: TraceStore): AsyncGenerator<ModelStreamChunk> {
  const policy = resolveSideChatCapabilities(db.getSession(req.sessionId));
  if (policy.corrupt) throw new BindingError("Invalid session or side chat lock.");
  const spec = policy.spec;
  if (!spec) return yield* gateway.streamModel(req);
  const binding = spec.modelBinding;
  if (policy.isIsolated && (req.tools?.length || req.metadata?.contextCompaction)) throw new BindingError("Isolated model operation denied.");
  const live = checkBinding(db, gateway, req.sessionId, spec);
  if (binding.kind === "cloud_preset" && live) {
    if (req.resolvedModel && (req.resolvedModel.endpointFingerprint !== live.endpointFingerprint || req.resolvedModel.model !== live.model)) {
      throw new BindingError("Model changed during turn.");
    }
    return yield* gateway.streamModel({ ...req, resolvedModel: req.resolvedModel ?? live });
  }
  if (req.resolvedModel) throw new BindingError("Unexpected preset for slot binding.");
  if (binding.kind === "cloud_slot") {
    const stream = gateway.streamModel({ ...req, roleSlot: binding.slot, queryPreview: policy.isIsolated ? "" : req.queryPreview });
    const first = await stream.next();
    if (!first.done) {
      try { yield first.value; yield* stream; }
      finally { await stream.return(undefined); }
    }
    return;
  }
  if (binding.kind !== "local_preset") throw new BindingError("Missing local binding.");
  const started = performance.now(), spanId = newSpanId();
  let usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
  let completed = false;
  if (req.traceId) trace?.startSpan({ traceId: req.traceId, spanId, kind: "model", name: "model.local", status: "running",
    sessionId: req.sessionId, summary: { provider: binding.runtime, model: binding.model, taskKind: "side_chat" } });
  try {
    for await (const chunk of streamLocalPresetInference(binding, {
      sessionId: req.sessionId,
      instructions: req.instructions,
      messages: req.messages,
      maxOutputTokens: req.maxOutputTokens,
      signal: req.signal,
      cacheLane: typeof req.metadata?.cacheLane === "string" ? req.metadata.cacheLane : undefined,
    })) {
      if (chunk.type === "completed") {
        usage = { ...chunk.usage, estimatedCostUsd: 0 };
        completed = true;
      }
      yield chunk;
    }
  } finally {
    const status = req.signal?.aborted ? "aborted" : completed ? "ok" : "error";
    const latencyMs = Math.round(performance.now() - started);
    db.insertTurnTrace({
      sessionId: req.sessionId, messageId: req.messageId ?? null, roleSlot: "companion", provider: binding.runtime,
      model: binding.model, identityHashes: {}, recalledMemoryIds: [], queryPreview: null, dataClass: "restricted",
      inputTokens: usage.inputTokens, cachedTokens: usage.cachedTokens, outputTokens: usage.outputTokens,
      costUsd: 0, latencyMs, outcomeSignal: status === "ok" ? "normal" : status,
      metadata: { taskKind: "side_chat", traceId: req.traceId, spanId },
    });
    if (req.traceId) trace?.finishSpan({ traceId: req.traceId, spanId, status, summaryPatch: { usage, latencyMs } });
  }
}
