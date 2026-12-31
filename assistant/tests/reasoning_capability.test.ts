import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chatOptions } from "../src/agent/core/chat_controls.ts";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { AnthropicMessagesProvider } from "../src/agent/providers/anthropic.ts";
import { OpenAIChatCompletionsProvider } from "../src/agent/providers/chat_completions.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { ModelSettingsManager } from "../src/agent/providers/model_settings.ts";
import { OpenAIResponsesProvider } from "../src/agent/providers/openai.ts";
import {
  ALL_REASONING_EFFORTS,
  clampReasoningEffort,
  inferReasoningCapability,
  isValidReasoningEffort,
  normalizeSupportedEfforts,
  resolveReasoningCapability,
  stepDownReasoningEffort,
} from "../src/agent/providers/reasoning_capability.ts";
import { CredentialBroker } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk, ReasoningEffort } from "../src/types.ts";

const migrationsDir = path.resolve(import.meta.dir, "../migrations");
const dirs: string[] = [];
const dbs: KernelDatabase[] = [];

afterEach(() => {
  while (dbs.length) dbs.pop()!.close();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeFixture(provider: ModelProvider) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-reasoning-cap-"));
  dirs.push(dir);
  const db = new KernelDatabase({ dataDir: dir, migrationsDir });
  dbs.push(db);
  const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1 });
  const gateway = new KernelGateway({ db, budget, provider, maxOutputTokensCap: 8192 });
  const runtime = new AssistantRuntime({ db, gateway, workspaceDir: path.join(dir, "workspace") });
  const broker = new CredentialBroker(
    {
      OPENAI_API_KEY: "sk-test-openai-key",
      ANTHROPIC_API_KEY: "sk-ant-test-key",
      GEMINI_API_KEY: "AIzaTestGeminiKey1234567890123456",
      CUSTOM_RELAY_API_KEY: "sk-relay-test-key",
    },
    { store: { kind: "local_file", get: () => null, set: () => {}, delete: () => {} } },
  );
  const settings = new ModelSettingsManager(db, gateway, broker, budget);
  return { dir, db, budget, gateway, runtime, broker, settings };
}

const sse = (...events: Array<object | string>) =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("")));
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );

const responsesDone = {
  type: "response.completed",
  response: { id: "resp_cap_1", output: [], usage: { input_tokens: 10, output_tokens: 5 } },
};

async function collect(stream: AsyncIterable<ModelStreamChunk>) {
  const out: ModelStreamChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

const baseReq: ModelProviderRequest = {
  instructions: "Test",
  messages: [{ role: "user", content: "Hello" }],
  maxOutputTokens: 256,
};

describe("ReasoningCapability — Pure Inference, Normalization, Clamping & Step-Down", () => {
  test("validates and normalizes all 7 canonical reasoning efforts", () => {
    expect(ALL_REASONING_EFFORTS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    for (const effort of ALL_REASONING_EFFORTS) expect(isValidReasoningEffort(effort)).toBe(true);
    expect(isValidReasoningEffort("ultra")).toBe(false);
    expect(isValidReasoningEffort("")).toBe(false);
    expect(isValidReasoningEffort(null)).toBe(false);

    expect(normalizeSupportedEfforts(["max", "low", "low", "invalid", "off", "xhigh"])).toEqual([
      "off", "low", "xhigh", "max",
    ]);
  });

  test("infers capabilities accurately across all model families", () => {
    // Mock & non-reasoning classics
    expect(inferReasoningCapability({ protocol: "mock", model: "mock-local-v1" })).toEqual({
      mode: "none", supported: [], source: "inferred",
    });
    for (const m of ["gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4-turbo", "gpt-4", "gpt-3.5-turbo", "claude-3-5-sonnet-20241022", "claude-3-haiku", "claude-3-opus", "claude-3-sonnet"]) {
      expect({ m, cap: inferReasoningCapability({ model: m }) }).toEqual({
        m,
        cap: { mode: "none", supported: [], source: "inferred" },
      });
    }

    // OpenAI o1 / o3 / o4 (NO off!)
    for (const m of ["o1", "o3", "o3-mini", "o4-mini", "openai/o3"]) {
      expect(inferReasoningCapability({ protocol: "openai_responses", model: m })).toEqual({
        mode: "levels", supported: ["low", "medium", "high"], defaultEffort: "medium", source: "inferred",
      });
    }

    // OpenAI gpt-5 / codex vs gpt-6 vs pro
    for (const m of ["gpt-5", "gpt-5-mini", "gpt-5.2", "gpt-5.3-codex", "codex-mini"]) {
      expect(inferReasoningCapability({ protocol: "openai_responses", model: m })).toEqual({
        mode: "levels", supported: ["off", "minimal", "low", "medium", "high", "xhigh"], defaultEffort: "medium", source: "inferred",
      });
    }
    for (const m of ["gpt-6", "gpt-6.1-terra"]) {
      expect(inferReasoningCapability({ protocol: "chat_completions", vendor: "custom_relay", model: m })).toEqual({
        mode: "levels", supported: ["off", "low", "medium", "high", "xhigh", "max"], defaultEffort: "medium", source: "inferred",
      });
    }
    for (const m of ["gpt-5-pro", "gpt-5.2-pro", "gpt-6-pro"]) {
      expect(inferReasoningCapability({ protocol: "openai_responses", model: m })).toEqual({
        mode: "levels", supported: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", source: "inferred",
      });
    }

    // Anthropic fixed-budget vs modern adaptive
    for (const m of ["claude-3-7-sonnet-20250219", "claude-opus-4-0", "claude-opus-4-1", "claude-opus-4-5", "claude-sonnet-4-0", "claude-sonnet-4-5", "claude-haiku-4-5"]) {
      expect(inferReasoningCapability({ protocol: "anthropic", model: m })).toEqual({
        mode: "levels", supported: ["off", "low", "medium", "high"], defaultEffort: "off", source: "inferred",
      });
    }
    for (const m of ["claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-4-7", "anthropic/claude-opus-4-6"]) {
      expect(inferReasoningCapability({ protocol: "anthropic", model: m })).toEqual({
        mode: "levels", supported: ["off", "low", "medium", "high", "xhigh", "max"], defaultEffort: "medium", source: "inferred",
      });
    }

    // Gemini 2.5 / 3 / 4
    expect(inferReasoningCapability({ vendor: "gemini", model: "gemini-2.5-flash" })).toEqual({
      mode: "levels", supported: ["off", "low", "medium", "high"], defaultEffort: "low", source: "inferred",
    });
    expect(inferReasoningCapability({ vendor: "gemini", model: "gemini-2.5-pro" })).toEqual({
      mode: "levels", supported: ["low", "medium", "high"], defaultEffort: "medium", source: "inferred",
    });
    expect(inferReasoningCapability({ vendor: "gemini", model: "gemini-3-pro" })).toEqual({
      mode: "levels", supported: ["minimal", "low", "medium", "high"], defaultEffort: "medium", source: "inferred",
    });
    expect(inferReasoningCapability({ vendor: "gemini", model: "gemini-4-pro" })).toEqual({
      mode: "levels", supported: ["minimal", "low", "medium", "high", "xhigh"], defaultEffort: "medium", source: "inferred",
    });

    // DeepSeek
    expect(inferReasoningCapability({ vendor: "deepseek", model: "deepseek-v4" })).toEqual({
      mode: "levels", supported: ["off", "low", "medium", "high"], defaultEffort: "off", source: "inferred",
    });
    expect(inferReasoningCapability({ vendor: "deepseek", model: "deepseek-flash" })).toEqual({
      mode: "levels", supported: ["off", "low", "medium", "high"], defaultEffort: "off", source: "inferred",
    });
    expect(inferReasoningCapability({ vendor: "deepseek", model: "deepseek-r1" })).toEqual({
      mode: "none", supported: [], source: "inferred",
    });
    expect(inferReasoningCapability({ vendor: "deepseek", model: "deepseek-reasoner" })).toEqual({
      mode: "none", supported: [], source: "inferred",
    });
    expect(inferReasoningCapability({ vendor: "deepseek", model: "deepseek-chat" })).toEqual({
      mode: "toggle", supported: ["off", "medium"], defaultEffort: "off", source: "inferred",
    });
    expect(inferReasoningCapability({ vendor: "deepseek", model: "deepseek-v3.2" })).toEqual({
      mode: "toggle", supported: ["off", "medium"], defaultEffort: "off", source: "inferred",
    });

    // Unknown custom relay fallback
    expect(inferReasoningCapability({ protocol: "chat_completions", vendor: "custom_relay", model: "my-relay-model" })).toEqual({
      mode: "levels", supported: ["off", "low", "medium", "high"], defaultEffort: "off", source: "inferred",
    });
  });

  test("resolveReasoningCapability supports custom overrides (levels, toggle, empty) and null clearing", () => {
    expect(resolveReasoningCapability({
      protocol: "chat_completions", model: "my-relay-model", reasoningSupportedEfforts: ["xhigh", "low", "off", "low"],
    })).toEqual({
      mode: "levels", supported: ["off", "low", "xhigh"], defaultEffort: "off", source: "custom",
    });

    expect(resolveReasoningCapability({
      protocol: "chat_completions", model: "my-relay-model", reasoningSupportedEfforts: ["high", "off"],
    })).toEqual({
      mode: "toggle", supported: ["off", "high"], defaultEffort: "off", source: "custom",
    });

    expect(resolveReasoningCapability({
      protocol: "chat_completions", model: "my-relay-model", reasoningSupportedEfforts: [],
    })).toEqual({
      mode: "none", supported: [], source: "custom",
    });

    expect(resolveReasoningCapability({
      protocol: "openai_responses", model: "o3", reasoningSupportedEfforts: null,
    })).toEqual({
      mode: "levels", supported: ["low", "medium", "high"], defaultEffort: "medium", source: "inferred",
    });
  });

  test("clampReasoningEffort picks nearest canonical effort and tie-breaks lower", () => {
    const o3Cap = inferReasoningCapability({ model: "o3" }); // low(2), medium(3), high(4)
    expect(clampReasoningEffort("off", o3Cap)).toBe("low");
    expect(clampReasoningEffort("minimal", o3Cap)).toBe("low");
    expect(clampReasoningEffort("max", o3Cap)).toBe("high");
    expect(clampReasoningEffort("medium", o3Cap)).toBe("medium");

    // Tie-break lower: minimal(1) is distance 1 from off(0) and low(2) -> picks off(0)
    const fourLevel = resolveReasoningCapability({ model: "custom", reasoningSupportedEfforts: ["off", "low", "medium", "high"] });
    expect(clampReasoningEffort("minimal", fourLevel)).toBe("off");

    // Tie-break lower: medium(3) is distance 1 from low(2) and high(4) -> picks low(2)
    const gap = resolveReasoningCapability({ model: "custom", reasoningSupportedEfforts: ["low", "high"] });
    expect(clampReasoningEffort("medium", gap)).toBe("low");

    // Empty supported returns effort unchanged
    const none = inferReasoningCapability({ protocol: "mock", model: "mock-local-v1" });
    expect(clampReasoningEffort("high", none)).toBe("high");
  });

  test("stepDownReasoningEffort produces the progressive fallback chain", () => {
    expect(stepDownReasoningEffort("max")).toBe("xhigh");
    expect(stepDownReasoningEffort("xhigh")).toBe("high");
    expect(stepDownReasoningEffort("minimal")).toBe("low");
    expect(stepDownReasoningEffort("high")).toBe("omit");
    expect(stepDownReasoningEffort("medium")).toBe("omit");
    expect(stepDownReasoningEffort("low")).toBe("omit");
    expect(stepDownReasoningEffort("off")).toBe("omit");
  });
});

describe("ModelSettingsManager — Dynamic Capability, Auto-Clamping & Custom Relay Override", () => {
  test("returns reasoningCapability on all slots, auto-clamps incompatible effort, and clears custom override with null", () => {
    const { settings } = makeFixture(new MockModelProvider({ chunkDelayMs: 0 }));

    // 1. Default mock slot reports mode: "none", supported: []
    const initial = settings.getSettings();
    expect(initial.slots.companion?.reasoningCapability).toEqual({ mode: "none", supported: [], source: "inferred" });
    expect(initial.slots.worker?.reasoningCapability).toEqual({ mode: "none", supported: [], source: "inferred" });

    // 2. Switch companion to o3 with effort "off" -> auto-clamps to "low" (and inherited worker also gets o3 capability + clamped effort!)
    const o3Snap = settings.updateSettings({
      companion: { protocol: "openai_responses", model: "o3", reasoningEffort: "off", reasoningSummary: false },
    });
    expect(o3Snap.slots.companion?.reasoningCapability).toEqual({
      mode: "levels", supported: ["low", "medium", "high"], defaultEffort: "medium", source: "inferred",
    });
    expect(o3Snap.slots.companion?.reasoningEffort).toBe("low");
    expect(o3Snap.slots.companion?.reasoningSummary).toBe(true);
    expect(o3Snap.slots.worker?.reasoningCapability).toEqual({
      mode: "levels", supported: ["low", "medium", "high"], defaultEffort: "medium", source: "inferred",
    });
    expect(o3Snap.slots.worker?.reasoningEffort).toBe("low");

    // 3. Apply custom relay override `["off", "low", "xhigh", "max"]` -> returned on slot & clamps "medium" -> "low" (tie-break lower)
    const customSnap = settings.updateSettings({
      companion: {
        protocol: "chat_completions",
        vendor: "custom_relay",
        model: "relay-pro-v1",
        reasoningEffort: "medium",
        reasoningSupportedEfforts: ["max", "low", "off", "xhigh"],
      },
    });
    expect(customSnap.slots.companion?.reasoningCapability).toEqual({
      mode: "levels", supported: ["off", "low", "xhigh", "max"], defaultEffort: "off", source: "custom",
    });
    expect(customSnap.slots.companion?.reasoningSupportedEfforts).toEqual(["off", "low", "xhigh", "max"]);
    expect(customSnap.slots.companion?.reasoningEffort).toBe("low");

    // 4. Clear custom override via `reasoningSupportedEfforts: null` -> reverts to "inferred"
    const clearedSnap = settings.updateSettings({
      companion: {
        protocol: "chat_completions",
        vendor: "custom_relay",
        model: "relay-pro-v1",
        reasoningEffort: "max",
        reasoningSupportedEfforts: null,
      },
    });
    expect(clearedSnap.slots.companion?.reasoningCapability).toEqual({
      mode: "levels", supported: ["off", "low", "medium", "high"], defaultEffort: "off", source: "inferred",
    });
    expect(clearedSnap.slots.companion?.reasoningSupportedEfforts).toBeUndefined();
    expect(clearedSnap.slots.companion?.reasoningEffort).toBe("high");

    // 5. Validation rejects invalid effort / invalid supported list
    expect(() => settings.updateSettings({
      slotReasoning: { companion: { reasoningEffort: "ultra" as ReasoningEffort } },
    })).toThrow("Invalid reasoning effort.");
    expect(() => settings.updateSettings({
      companion: {
        protocol: "chat_completions",
        vendor: "custom_relay",
        model: "relay-pro-v1",
        reasoningSupportedEfforts: ["low", "bogus" as ReasoningEffort],
      },
    })).toThrow("Invalid reasoning supported efforts.");
  });
});

describe("Provider Adapters — All 7 Reasoning Efforts Wire Mapping", () => {
  test("OpenAIResponsesProvider maps off->none on gpt-5/6, max->xhigh, omits off on o3/pro and omitReasoningParameters", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return sse(responsesDone);
    }) as typeof fetch;

    const gpt5 = new OpenAIResponsesProvider({ apiKey: "k", model: "gpt-5.2", fetchImpl });
    for (const effort of ALL_REASONING_EFFORTS) {
      await collect(gpt5.stream({ ...baseReq, reasoningEffort: effort }));
    }
    expect(payloads.map((p) => p.reasoning)).toEqual([
      { effort: "none" },
      { effort: "minimal", summary: "auto" },
      { effort: "low", summary: "auto" },
      { effort: "medium", summary: "auto" },
      { effort: "high", summary: "auto" },
      { effort: "xhigh", summary: "auto" },
      { effort: "xhigh", summary: "auto" }, // max -> xhigh
    ]);

    await collect(gpt5.stream({ ...baseReq, reasoningEffort: "off", omitReasoningParameters: true }));
    expect(payloads.at(-1)?.reasoning).toBeUndefined();

    const o3 = new OpenAIResponsesProvider({ apiKey: "k", model: "o3", fetchImpl });
    await collect(o3.stream({ ...baseReq, reasoningEffort: "off" }));
    expect(payloads.at(-1)?.reasoning).toBeUndefined();

    const gpt5Pro = new OpenAIResponsesProvider({ apiKey: "k", model: "gpt-5-pro", fetchImpl });
    await collect(gpt5Pro.stream({ ...baseReq, reasoningEffort: "off" }));
    expect(payloads.at(-1)?.reasoning).toBeUndefined();
  });

  test("AnthropicMessagesProvider maps all 7 efforts for both fixed-budget and modern adaptive models", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return sse({ type: "message_stop" });
    }) as typeof fetch;

    const fixed = new AnthropicMessagesProvider({ apiKey: "k", model: "claude-sonnet-4-5", fetchImpl });
    for (const effort of ALL_REASONING_EFFORTS) {
      await collect(fixed.stream({ ...baseReq, reasoningEffort: effort }));
    }
    expect(payloads.map((p) => p.thinking)).toEqual([
      undefined,
      { type: "enabled", budget_tokens: 1024 },
      { type: "enabled", budget_tokens: 2048 },
      { type: "enabled", budget_tokens: 6144 },
      { type: "enabled", budget_tokens: 12288 },
      { type: "enabled", budget_tokens: 20480 },
      { type: "enabled", budget_tokens: 32768 },
    ]);

    payloads.length = 0;
    const adaptive = new AnthropicMessagesProvider({ apiKey: "k", model: "claude-opus-4-6", fetchImpl });
    for (const effort of ALL_REASONING_EFFORTS) {
      await collect(adaptive.stream({ ...baseReq, reasoningEffort: effort }));
    }
    expect(payloads[0]).toMatchObject({ thinking: { type: "disabled" } });
    expect(payloads[0]?.output_config).toBeUndefined();
    expect(payloads.slice(1).map((p) => p.output_config)).toEqual([
      { effort: "low" }, // minimal -> low
      { effort: "low" },
      { effort: "medium" },
      { effort: "high" },
      { effort: "xhigh" },
      { effort: "max" },
    ]);
  });

  test("OpenAIChatCompletionsProvider maps OpenRouter, DeepSeek, Gemini 3/4, o3, and standard relays", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return sse({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]");
    }) as typeof fetch;

    // OpenRouter sends reasoning.effort for all 7 levels
    const or = new OpenAIChatCompletionsProvider({ apiKey: "k", vendor: "openrouter", model: "anthropic/claude-opus-4-6", fetchImpl });
    await collect(or.stream({ ...baseReq, reasoningEffort: "off" }));
    await collect(or.stream({ ...baseReq, reasoningEffort: "max" }));
    expect(payloads[0]?.reasoning).toEqual({ effort: "none" });
    expect(payloads[1]?.reasoning).toEqual({ effort: "max" });

    // DeepSeek v4 clamps minimal->low, xhigh/max->high
    payloads.length = 0;
    const dsV4 = new OpenAIChatCompletionsProvider({ apiKey: "k", vendor: "deepseek", model: "deepseek-v4", fetchImpl });
    await collect(dsV4.stream({ ...baseReq, reasoningEffort: "off" }));
    await collect(dsV4.stream({ ...baseReq, reasoningEffort: "minimal" }));
    await collect(dsV4.stream({ ...baseReq, reasoningEffort: "max" }));
    expect(payloads[0]).toMatchObject({ thinking: { type: "disabled" } });
    expect(payloads[0]?.reasoning_effort).toBeUndefined();
    expect(payloads[1]).toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: "low" });
    expect(payloads[2]).toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: "high" });

    // Gemini 3/4 omits reasoning_effort on "off" and passes "max" through directly
    payloads.length = 0;
    const g4 = new OpenAIChatCompletionsProvider({ apiKey: "k", vendor: "gemini", model: "gemini-4-pro", fetchImpl });
    await collect(g4.stream({ ...baseReq, reasoningEffort: "off" }));
    await collect(g4.stream({ ...baseReq, reasoningEffort: "minimal" }));
    await collect(g4.stream({ ...baseReq, reasoningEffort: "max" }));
    expect(payloads[0]?.reasoning_effort).toBeUndefined();
    expect(payloads[1]?.reasoning_effort).toBe("minimal");
    expect(payloads[2]?.reasoning_effort).toBe("max");

    // Standard relay sends "none" on "off" and passes "max" through directly
    payloads.length = 0;
    const relay = new OpenAIChatCompletionsProvider({ apiKey: "k", vendor: "custom_relay", model: "gpt-6.1-terra", fetchImpl });
    await collect(relay.stream({ ...baseReq, reasoningEffort: "off" }));
    await collect(relay.stream({ ...baseReq, reasoningEffort: "max" }));
    expect(payloads[0]?.reasoning_effort).toBe("none");
    expect(payloads[1]?.reasoning_effort).toBe("max");
  });
});

describe("chatOptions & AssistantRuntime — 7-Level Acceptance and Progressive 400 Step-Down", () => {
  test("chatOptions accepts all 7 efforts and rejects unknown efforts", () => {
    const { db, gateway } = makeFixture(new MockModelProvider({ chunkDelayMs: 0 }));
    const session = db.createSession({ kind: "bot" });
    for (const effort of ALL_REASONING_EFFORTS) {
      expect(chatOptions({ effort }, session, gateway)).toEqual({ effort });
    }
    expect(() => chatOptions({ effort: "ultra" }, session, gateway)).toThrow("Invalid reasoning effort.");
  });

  test("turn_loop progressively steps down max -> xhigh -> high -> omit on HTTP 400 reasoning rejections", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      attempt += 1;
      if (attempt <= 3) {
        return new Response(JSON.stringify({ error: `unsupported effort on attempt ${attempt}` }), { status: 400 });
      }
      return sse({ choices: [{ delta: { content: "recovered after progressive fallback" }, finish_reason: "stop" }] }, "[DONE]");
    }) as typeof fetch;

    const provider = new OpenAIChatCompletionsProvider({ apiKey: "k", vendor: "openrouter", model: "custom/model", fetchImpl });
    const { db, gateway, runtime } = makeFixture(provider);
    gateway.setSlotConfig("companion", { provider, reasoningEffort: "max" });
    const session = db.createSession({ kind: "bot" });

    const res = await runtime.sendMessage({ sessionId: session.id, content: "hello" }).completion;
    expect(res.assistantMessage.content).toBe("recovered after progressive fallback");
    expect(payloads.map((p) => (p.reasoning as { effort?: string } | undefined)?.effort)).toEqual([
      "max",
      "xhigh",
      "high",
      undefined,
    ]);

    const fallbacks = db.listAuditEvents(20)
      .filter((e) => e.eventType === "runtime.reasoning_effort_fallback")
      .reverse()
      .map((e) => ({ from: e.payload.from, to: e.payload.to }));
    expect(fallbacks).toEqual([
      { from: "max", to: "xhigh" },
      { from: "xhigh", to: "high" },
      { from: "high", to: "omit" },
    ]);
  });

  test("turn_loop steps down off -> omit immediately when a relay rejects effort=none", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: "invalid reasoning_effort value: none" }), { status: 400 });
      }
      return sse({ choices: [{ delta: { content: "ok without reasoning_effort" }, finish_reason: "stop" }] }, "[DONE]");
    }) as typeof fetch;

    const provider = new OpenAIChatCompletionsProvider({ apiKey: "k", vendor: "custom_relay", model: "relay-model", fetchImpl });
    const { db, gateway, runtime } = makeFixture(provider);
    gateway.setSlotConfig("companion", { provider, reasoningEffort: "off" });
    const session = db.createSession({ kind: "bot" });

    const res = await runtime.sendMessage({ sessionId: session.id, content: "ping" }).completion;
    expect(res.assistantMessage.content).toBe("ok without reasoning_effort");
    expect(payloads.map((p) => p.reasoning_effort)).toEqual(["none", undefined]);

    const fallbacks = db.listAuditEvents(15).filter((e) => e.eventType === "runtime.reasoning_effort_fallback");
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]?.payload).toMatchObject({ from: "off", to: "omit" });
  });

  test("turn_loop catches relay HTTP 400 'level \"minimal\" not supported, valid levels: ...' and steps down minimal -> low", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      attempt += 1;
      if (attempt === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'level "minimal" not supported, valid levels: low, medium, high, xhigh, max',
              type: "invalid_request_error",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return sse({ choices: [{ delta: { content: "recovered at low" }, finish_reason: "stop" }] }, "[DONE]");
    }) as typeof fetch;

    const provider = new OpenAIChatCompletionsProvider({ apiKey: "k", vendor: "custom_relay", model: "gpt-6.1-terra", fetchImpl });
    const { db, gateway, runtime } = makeFixture(provider);
    gateway.setSlotConfig("companion", { provider, reasoningEffort: "minimal" });
    const session = db.createSession({ kind: "bot" });

    const res = await runtime.sendMessage({ sessionId: session.id, content: "hello" }).completion;
    expect(res.assistantMessage.content).toBe("recovered at low");
    expect(payloads.map((p) => p.reasoning_effort)).toEqual(["minimal", "low"]);

    const fallbacks = db.listAuditEvents(15).filter((e) => e.eventType === "runtime.reasoning_effort_fallback");
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]?.payload).toMatchObject({ from: "minimal", to: "low" });
  });
});
