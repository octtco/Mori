import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { AnthropicMessagesProvider } from "../src/agent/providers/anthropic.ts";
import { OpenAIChatCompletionsProvider } from "../src/agent/providers/chat_completions.ts";
import { OpenAIResponsesProvider } from "../src/agent/providers/openai.ts";
import {
  formatLocalTimestamp, formatUserMessageEnvelope, splitTurnContextEnvelope, stripTurnContext, withTurnContext,
} from "../src/agent/core/rolling_context.ts";
import { collectWikiUnavailableAcpWarnings } from "../src/agent/orchestration/acp_capability_store.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";

process.env.ASSISTANT_DISABLE_KEYCHAIN = "1";
const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const apps: Array<BootstrappedAssistant<any>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCaptureProvider(captured: ModelProviderRequest[], reply = "收到。"): ModelProvider {
  return {
    name: "capture",
    model: "gpt-6.3-astra",
    isMock: true,
    async *stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
      captured.push({
        ...request,
        signal: undefined,
        onRetry: undefined,
        messages: structuredClone(request.messages),
        items: request.items ? structuredClone(request.items) : undefined,
      });
      yield { type: "delta", text: reply };
      yield {
        type: "completed",
        text: reply,
        usage: { inputTokens: 100, cachedTokens: 60, outputTokens: 16, estimatedCostUsd: 0.001 },
        finishReason: "stop",
      };
    },
  };
}

function makeBootstrappedApp(captured: ModelProviderRequest[]): BootstrappedAssistant<any> {
  const dataDir = makeTempDir("alcor-chronology-");
  const config = {
    ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}),
    migrationsDir: MIGRATIONS_DIR,
  };
  const app = bootstrapAssistant(config, {
    disableBackgroundTimers: true,
    disableHttpServer: true,
    env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" },
    pimBackend: new InMemoryPimBackend(),
    secretStore: new LocalFileSecretStore(dataDir),
    provider: makeCaptureProvider(captured),
  });
  apps.push(app);
  return app;
}

function sseResponse(events: unknown[]): Response {
  const body = events
    .map((ev) => (typeof ev === "string" ? `data: ${ev}\n\n` : `data: ${JSON.stringify(ev)}\n\n`))
    .join("");
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

afterEach(async () => {
  while (apps.length) await apps.pop()!.shutdownGracefully(1000);
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Context orchestration: chronology, channel isolation, freshness & ACP conflict reconciliation", () => {
  test("envelope helpers round-trip local timestamps, split harness context, and strip cleanly for /tool", () => {
    const userMsg = formatUserMessageEnvelope({
      id: "msg_12345678",
      createdAt: "2026-12-21T13:18:11.000Z",
      content: "/tool workspace_read {}",
    });
    expect(userMsg).toContain("id=msg_12345678");
    expect(userMsg).toContain(formatLocalTimestamp("2026-12-21T13:18:11.000Z"));

    const wrapped = withTurnContext(userMsg, "[AVAILABLE ACP ROSTER]\n- agy\n[/AVAILABLE ACP ROSTER]", {
      snapshotAt: "2026-12-21T13:27:45.000Z",
      messageId: "msg_12345678",
    });
    expect(wrapped).toContain("<harness_turn_context");
    expect(wrapped).toContain("NOT written or pasted by user");

    const split = splitTurnContextEnvelope(wrapped);
    expect(split.harnessContext).toContain("<harness_turn_context");
    expect(split.harnessContext).toContain("[AVAILABLE ACP ROSTER]");
    expect(split.userContent).toBe(userMsg);
    expect(stripTurnContext(wrapped)).toBe("/tool workspace_read {}");
  });

  test("wire providers isolate harness context from user utterance (developer role on OpenAI, system-reminder on Anthropic & third-party)", async () => {
    const wrapped = withTurnContext(
      formatUserMessageEnvelope({ id: "msg_u2", createdAt: "2026-12-21T13:27:45.000Z", content: "为什么刚才选了 claude？" }),
      "[ACTIVE WIKI DIRECTORY]\n- claude_code (status=unavailable)\n[/ACTIVE WIKI DIRECTORY]",
      { snapshotAt: "2026-12-21T13:27:45.000Z", messageId: "msg_u2" },
    );
    const items = [
      { type: "message" as const, role: "user" as const, content: "[2026-12-21 21:18 +08:00 | id=msg_u1]\n看看这个项目" },
      { type: "message" as const, role: "assistant" as const, content: "好的，已派给 claude_code。" },
      { type: "message" as const, role: "user" as const, content: wrapped },
    ];
    const baseReq: ModelProviderRequest = {
      sessionId: "sess_wire",
      instructions: "Base system prompt",
      messages: items.map(({ role, content }) => ({ role, content })),
      items,
      maxOutputTokens: 256,
    };

    // 1. OpenAI Responses API: splits harness context into native `developer` item before clean `user` item
    const openAiPayloads: any[] = [];
    const openAi = new OpenAIResponsesProvider({
      apiKey: "test",
      model: "gpt-6.3-astra",
      fetchImpl: (async (_url, init) => {
        openAiPayloads.push(JSON.parse(String(init?.body)));
        return sseResponse([{ type: "response.completed", response: { id: "r1", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 2 } } }]);
      }) as typeof fetch,
    });
    for await (const _chunk of openAi.stream(baseReq)) { /* drain */ }
    expect(openAiPayloads[0].input).toHaveLength(4);
    expect(openAiPayloads[0].input[0]).toEqual({ role: "user", content: "[2026-12-21 21:18 +08:00 | id=msg_u1]\n看看这个项目" });
    expect(openAiPayloads[0].input[1]).toEqual({ role: "assistant", content: "好的，已派给 claude_code。" });
    expect(openAiPayloads[0].input[2].role).toBe("developer");
    expect(openAiPayloads[0].input[2].content).toContain("<harness_turn_context");
    expect(openAiPayloads[0].input[3].role).toBe("user");
    expect(openAiPayloads[0].input[3].content).not.toContain("<harness_turn_context");
    expect(openAiPayloads[0].input[3].content).toContain("为什么刚才选了 claude？");

    // 2. Anthropic Messages API: separates `<system-reminder>` and user utterance into distinct text blocks
    const anthropicPayloads: any[] = [];
    const anthropic = new AnthropicMessagesProvider({
      apiKey: "test",
      model: "claude-sonnet-4-6",
      fetchImpl: (async (_url, init) => {
        anthropicPayloads.push(JSON.parse(String(init?.body)));
        return sseResponse([{ type: "message_stop" }]);
      }) as typeof fetch,
    });
    for await (const _chunk of anthropic.stream(baseReq)) { /* drain */ }
    const lastAnthropicMsg = anthropicPayloads[0].messages.at(-1);
    expect(lastAnthropicMsg.role).toBe("user");
    expect(lastAnthropicMsg.content).toHaveLength(2);
    expect(lastAnthropicMsg.content[0].text).toContain("<system-reminder>");
    expect(lastAnthropicMsg.content[0].text).toContain("<harness_turn_context");
    expect(lastAnthropicMsg.content[1].text).not.toContain("<system-reminder>");
    expect(lastAnthropicMsg.content[1].text).toContain("为什么刚才选了 claude？");

    // 3. Chat Completions: native OpenAI gpt-6 uses `developer`; DeepSeek keeps `<system-reminder>` inside `user`
    const ccPayloads: any[] = [];
    const openaiCc = new OpenAIChatCompletionsProvider({
      apiKey: "test",
      vendor: "openai",
      model: "gpt-6.3-astra",
      fetchImpl: (async (_url, init) => {
        ccPayloads.push(JSON.parse(String(init?.body)));
        return sseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]);
      }) as typeof fetch,
    });
    for await (const _chunk of openaiCc.stream(baseReq)) { /* drain */ }
    expect(ccPayloads[0].messages.at(-2).role).toBe("developer");
    expect(ccPayloads[0].messages.at(-1).role).toBe("user");
    expect(ccPayloads[0].messages.at(-1).content).not.toContain("<harness_turn_context");

    const deepseekCc = new OpenAIChatCompletionsProvider({
      apiKey: "test",
      vendor: "deepseek",
      model: "deepseek-v4",
      fetchImpl: (async (_url, init) => {
        ccPayloads.push(JSON.parse(String(init?.body)));
        return sseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]);
      }) as typeof fetch,
    });
    for await (const _chunk of deepseekCc.stream(baseReq)) { /* drain */ }
    expect(ccPayloads[1].messages.at(-1).role).toBe("user");
    expect(ccPayloads[1].messages.at(-1).content).toContain("<system-reminder>");
    expect(ccPayloads[1].messages.at(-1).content).toContain("为什么刚才选了 claude？");
  });

  test("replays the 21:18 -> 21:19 -> 21:20 -> 21:27 scenario: immutable history timestamps, wiki timestamps, ACP conflict reconciliation, acp_agent_manage & historical trace summary", async () => {
    const captured: ModelProviderRequest[] = [];
    const app = makeBootstrappedApp(captured);
    const session = app.db.getOrCreatePrimaryBotSession();

    // Seed probed ACP capability cards: agy, codex, claude_code, opencode all detected on local host
    const nowIso = new Date().toISOString();
    app.db.setState("acp_capability_cards_v1", JSON.stringify({
      schemaVersion: 1,
      cards: {
        "local:agy": { nodeId: "local", agentId: "agy", available: true, authenticated: true, version: "1.5.32", previousVersion: null, binaryPath: "/usr/local/bin/agy", commandPreview: "agy acp", detail: "ok", needsResearch: false, versionChangedAt: null, lastProbedAt: nowIso },
        "local:codex": { nodeId: "local", agentId: "codex", available: true, authenticated: true, version: "2.16.1", previousVersion: null, binaryPath: "/usr/local/bin/codex", commandPreview: "codex acp", detail: "ok", needsResearch: false, versionChangedAt: null, lastProbedAt: nowIso },
        "local:claude_code": { nodeId: "local", agentId: "claude_code", available: true, authenticated: true, version: "0.118.1", previousVersion: null, binaryPath: "/usr/local/bin/claude", commandPreview: "claude acp", detail: "ok", needsResearch: false, versionChangedAt: null, lastProbedAt: nowIso },
        "local:opencode": { nodeId: "local", agentId: "opencode", available: true, authenticated: true, version: "1.3.0", previousVersion: null, binaryPath: "/usr/local/bin/opencode", commandPreview: "opencode acp", detail: "ok", needsResearch: false, versionChangedAt: null, lastProbedAt: nowIso },
      },
      outcomes: [],
    }));
    app.executorRouter.updateProfile("claude_code", { enabled: true, roleTag: "architecture_plan" });
    app.executorRouter.updateProfile("opencode", { enabled: true, roleTag: "general_coding" });
    app.executorRouter.updateProfile("codex", { enabled: true, roleTag: "strict_review" });
    app.executorRouter.updateProfile("agy", { enabled: true, roleTag: "general_coding" });

    // Turn 1 (21:18 equivalent): NO unavailable wiki exists yet; claude_code is in roster
    const turn1 = app.runtime.sendMessage({ sessionId: session.id, content: "我想把 simple-intelligent-ui 加给你" });
    await turn1.completion;
    const req1 = captured.at(-1)!;
    expect(req1.messages.at(-1)!.content).toContain("[AVAILABLE ACP ROSTER]");
    expect(req1.messages.at(-1)!.content).toContain("claude_code");
    expect(req1.messages.at(-1)!.content).not.toContain("user_reported_unavailable");

    // Turn 2 (21:19 equivalent): user states claude_code and opencode are unavailable
    const turn2 = app.runtime.sendMessage({ sessionId: session.id, content: "现在可用的应该只有 codex 和 agy，claude_code 和 opencode 不可用" });
    await turn2.completion;

    // LearningWorker writes Wiki pages at 21:20 referencing turn2.userMessage.id
    app.cognitiveIndex.upsertWikiPageAndSync({
      slug: "service-claude-code",
      category: "entities",
      entityKey: "service:claude-code",
      title: "claude_code 执行器",
      currentSection: "- [status=unavailable] 用户确认 claude_code 当前不可用。",
      currentStatus: "unavailable",
      scope: { domain: "工具与执行器" },
      visibility: { kind: "global" },
      sourceRefs: [`message:${turn2.userMessage.id}`],
    });
    app.cognitiveIndex.upsertWikiPageAndSync({
      slug: "service-opencode",
      category: "entities",
      entityKey: "service:opencode",
      title: "opencode 执行器",
      currentSection: "- [status=unavailable] 用户确认 opencode 当前不可用。",
      currentStatus: "unavailable",
      scope: { domain: "工具与执行器" },
      visibility: { kind: "global" },
      sourceRefs: [`message:${turn2.userMessage.id}`],
    });
    // Hyphenated compound entity containing "pi" must NOT falsely mark `pi` ACP as unavailable
    app.cognitiveIndex.upsertWikiPageAndSync({
      slug: "service-my-pi-server",
      category: "entities",
      entityKey: "service:my-pi-server",
      title: "my-pi-server",
      currentSection: "- [status=unavailable] 测试树莓派离线。",
      currentStatus: "unavailable",
      scope: { domain: "设备" },
      visibility: { kind: "global" },
      sourceRefs: [`message:${turn2.userMessage.id}`],
    });

    // Alcor syncs single-source enabled state for claude_code via acp_agent_manage (leaving opencode enabled to also test wiki conflict warning!)
    const disableRes = await app.toolGateway.invoke(
      "acp_agent_manage",
      { action: "set_enabled", agentId: "claude_code", enabled: false, reason: "用户确认当前不可用" },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(disableRes.execution.status).toBe("completed");
    expect((disableRes.execution.result as { enabled: boolean; ready: boolean }).enabled).toBe(false);
    expect((disableRes.execution.result as { ready: boolean }).ready).toBe(false);

    // Turn 3 (21:27 equivalent): user asks why claude_code was picked earlier
    const turn3 = app.runtime.sendMessage({ sessionId: session.id, content: "你刚刚为什么选择 claude_code 去做评估？" });
    await turn3.completion;
    const req3 = captured.at(-1)!;

    // 1. Historical user messages carry immutable [localTime | id=msg_...] headers, and Turn 1..2 prefix matches Turn 2's Turn 1 prefix!
    expect(req3.messages[0]!.content).toContain(`id=${turn1.userMessage.id}`);
    expect(req3.messages[2]!.content).toContain(`id=${turn2.userMessage.id}`);
    expect(captured[1]!.messages[0]!.content).toBe(req3.messages[0]!.content);

    // 2. Single source of truth: disabled claude_code is GONE from AVAILABLE ACP ROSTER!
    const turn3Tail = req3.messages.at(-1)!.content;
    const rosterSlice = turn3Tail.slice(
      turn3Tail.indexOf("[AVAILABLE ACP ROSTER]"),
      turn3Tail.indexOf("[/AVAILABLE ACP ROSTER]") + "[/AVAILABLE ACP ROSTER]".length,
    );
    expect(rosterSlice).not.toContain("- claude_code [");
    expect(rosterSlice).toContain("- agy [");
    expect(rosterSlice).toContain("- codex [");
    // Conflict reconciliation safety net: still-enabled opencode with wiki unavailable status gets explicit WARNING!
    expect(rosterSlice).toContain("- opencode [");
    expect(rosterSlice).toContain("WARNING=user_reported_unavailable@");
    // Compound entity "my-pi-server" must NOT falsely trigger unavailable warning for `pi`
    expect(collectWikiUnavailableAcpWarnings(app.cognitiveIndex).has("pi")).toBe(false);

    // 3. Recalled Wiki & Active Wiki Directory carry explicit updatedAt / updated local timestamps AND source message IDs
    expect(turn3Tail).toContain("updatedAt=");
    expect(turn3Tail).toContain(`sources=message:${turn2.userMessage.id}`);
    expect(turn3Tail).toContain("updated=");
    // Dynamic order: AVAILABLE ACP ROSTER appears BEFORE RECALLED WIKI & EPISODES (no longer sitting at bottom shouting dispatch!)
    expect(turn3Tail.indexOf("[AVAILABLE ACP ROSTER]")).toBeLessThan(turn3Tail.indexOf("[RECALLED WIKI & EPISODES"));

    // 4. Historical trace post-mortem tool returns crisp `historicalContextSummary` proving claude_code wiki did NOT exist in Turn 1!
    const inspectOut = await app.toolGateway.invoke(
      "runtime_audit_inspect",
      { section: "trace", traceId: turn1.traceId },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(inspectOut.execution.status).toBe("completed");
    const inspectPayload = inspectOut.execution.result as {
      historicalContextSummary?: {
        traceId: string;
        capturedAtLocal: string;
        includedDynamicBlocks: Array<{ name: string; publicPreview?: string }>;
        includedMemoryIds: string[];
        temporalBoundaryNote: string;
      };
    };
    expect(inspectPayload.historicalContextSummary?.traceId).toBe(turn1.traceId);
    expect(inspectPayload.historicalContextSummary?.capturedAtLocal).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    const turn1RosterBlock = inspectPayload.historicalContextSummary?.includedDynamicBlocks.find((b) => b.name === "acp_roster");
    expect(turn1RosterBlock?.publicPreview).toContain("claude_code");
    expect(turn1RosterBlock?.publicPreview).toContain("architecture_plan");
    expect(inspectPayload.historicalContextSummary?.includedMemoryIds.some((id) => id.includes("claude-code"))).toBe(false);
    expect(inspectPayload.historicalContextSummary?.temporalBoundaryNote).toContain("严禁与当前回合的 <harness_turn_context> 混淆");

    // 5. Prompt cache drift remains null across all 3 turns!
    expect(app.db.listTurnTraces(10, session.id).map((t) => t.metadata.cachePrefixDrift)).toEqual([null, null, null]);
  });

  test("retired_session_history stays quiet on unrelated turns and only surfaces earlier drafts with local timestamps when relevant", async () => {
    const captured: ModelProviderRequest[] = [];
    const app = makeBootstrappedApp(captured);
    const session = app.db.getOrCreatePrimaryBotSession();

    // Seed earlier messages + advance window anchor manually
    const oldUser = app.db.insertMessage({
      sessionId: session.id,
      role: "user",
      content: "帮我写一份关于量子咖啡机的短稿",
      status: "committed",
      dataClass: "personal",
    });
    const oldDraft = app.db.insertMessage({
      sessionId: session.id,
      role: "assistant",
      content: "清晨的实验室里有一台量子咖啡机，它能同时萃取出浓缩和冷萃两种风味。",
      status: "committed",
      dataClass: "personal",
    });
    app.cognitiveIndex.indexMessage(oldUser);
    app.cognitiveIndex.indexMessage(oldDraft);
    app.db.updateSessionWindowAnchor(session.id, oldDraft.id);

    // Unrelated normal turn -> must NOT pump unrelated retired drafts into tail!
    await app.runtime.sendMessage({ sessionId: session.id, content: "别管 claude_code 了，跟编排没关系" }).completion;
    expect(captured.at(-1)!.messages.at(-1)!.content).not.toContain("[EARLIER SESSION HISTORY");

    // Explicit draft-edit / retrospective cue -> recalls earlier draft with local timestamp & clear "earlier than above" header!
    await app.runtime.sendMessage({ sessionId: session.id, content: "把你之前写的短稿第一句改成第一人称，其他不变" }).completion;
    const retroTail = captured.at(-1)!.messages.at(-1)!.content;
    expect(retroTail).toContain("[EARLIER SESSION HISTORY & DRAFTS");
    expect(retroTail).toContain("早于上方所有历史消息");
    expect(retroTail).toContain("量子咖啡机");
  });
});
