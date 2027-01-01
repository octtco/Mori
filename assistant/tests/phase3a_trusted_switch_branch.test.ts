import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { EgressBlockedError } from "../src/kernel/gateway.ts";
import { handleApiRequest, type ApiRouterDeps } from "../src/agent/server/routes.ts";
import { buildConversationItems, collectDynamicTurnContext, sameProjection } from "../src/agent/core/context_builder.ts";
import { writeToolReplay } from "../src/agent/replay/tool_replay_store.ts";
import { chatOptions } from "../src/agent/core/chat_controls.ts";
import type { ModelProjection, ModelStreamRequest } from "../src/types.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

function fixture(onStream?: (signal: AbortSignal) => Promise<Response>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "phase3a-"));
  const requests: string[] = [];
  const bodies: string[] = [];
  const fetchImpl = (async (url: URL | string | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    const endpoint = String(url);
    requests.push(endpoint);
    bodies.push(String(init?.body));
    if (onStream) return onStream(init!.signal!);
    const events = endpoint.endsWith("/messages")
      ? [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }, { type: "message_stop" }]
      : endpoint.endsWith("/responses")
        ? [{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: { status: "completed" } }]
        : [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }];
    return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;
  const app = bootstrapAssistant(loadConfig(["--data-dir", root, "--provider", "mock"], {}), {
    disableHttpServer: true, disableBackgroundTimers: true, secretStore: new LocalFileSecretStore(root), fetchImpl, env: {},
  });
  cleanups.push(async () => { await app.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
  const { db, modelSettings: settings, runtime, gateway, sideChats } = app;
  const main = db.getOrCreatePrimaryBotSession();
  const request = (route: string, body?: unknown, method = body ? "POST" : "GET") => {
    const url = new URL("http://localhost/api/" + route);
    return handleApiRequest(new Request(url, { method, body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "X-Alcor-Capabilities": "side_chat_v2,persona_memory,trusted_preset_switch" } }), url, app as unknown as ApiRouterDeps);
  };
  function add(providerId = "anthropic", model = "claude-test") {
    settings.saveCloudProvider({ apiKey: "dummy-key-" + providerId }, providerId);
    const { preset } = settings.saveCloudModel({ providerId, model });
    expect(() => settings.resolveTrustedConversationPreset(preset.presetId)).toThrow();
    settings.saveCloudProvider({ trustedForConversation: true }, providerId);
    return preset.presetId;
  }
  return { db, main, settings, runtime, sideChats, request, requests, bodies, add, gateway, root, toolGateway: app.toolGateway };
}

test("status and capabilities advertise trusted presets without disclosing credentials", async () => {
  const { request, add } = fixture();
  const id = add();
  for (const route of ["status", "side-chats/capabilities"]) {
    const res = await request(route);
    expect(res.status).toBe(200);
    const data = await res.json() as { features: { trustedPresetSwitch: boolean }; cloud?: { trustedModels: { presetId: string }[] } };
    expect(data.features.trustedPresetSwitch).toBeTrue();
    if (route !== "status") expect(data.cloud?.trustedModels[0]?.presetId).toBe(id);
    expect(JSON.stringify(data)).not.toContain("dummy-key");
  }
});

test("three protocols stream through independent credentials and leave global slots unchanged", async () => {
  const { gateway, runtime, main, requests, add, settings } = fixture();
  const slots = () => (["companion", "worker", "utility"] as const).map(slot => gateway.getSlotInfo(slot));
  const initial = slots();
  for (const presetId of [add("openai", "gpt-5"), add(), add("gemini", "gemini-2.5-flash")]) {
    const { snapshot } = settings.resolveTrustedConversationPreset(presetId);
    expect(Object.isFrozen(snapshot)).toBeTrue();
    const turn = runtime.sendMessage({ sessionId: main.id, content: "Hi", chat: { presetId } });
    const result = await turn.completion;
    expect(result.error).toBeUndefined();
    expect(result.assistantMessage.content).toContain("ok");
    expect(sameProjection(result.assistantMessage.metadata.modelProjection, snapshot)).toBeTrue();
    expect(slots()).toEqual(initial);
  }
  expect(requests.join(" ")).toContain("/responses");
  expect(requests.join(" ")).toContain("/messages");
  expect(requests.join(" ")).toContain("/chat/completions");
});

test("scope and wire boundaries reject mixed or client-provided trust", () => {
  const { main, gateway, sideChats, db } = fixture();
  for (const key of ["model", "provider", "slot", "baseUrl", "trusted", "apiKey", "channelDataScope"]) {
    expect(() => chatOptions({ presetId: "p", [key]: "bad" }, main, gateway)).toThrow();
  }
  const side = sideChats.createSideChat({ mode: "chat_only" });
  for (const session of [db.getSession(side.sessionId)!, { ...main, channel: "eval_1" }, { ...main, kind: "work" as const }]) {
    expect(() => chatOptions({ presetId: "p" }, session, gateway)).toThrow();
  }
});

test("restricted cross-provider egress requires both grants even on companion", async () => {
  const { settings, gateway, main, requests, add } = fixture();
  const resolvedModel = settings.resolveTrustedConversationPreset(add());
  const run = async (allowRestrictedModelEgress: boolean, allowCrossProviderRestricted: boolean) => {
    const req: ModelStreamRequest = { sessionId: main.id, roleSlot: "companion", resolvedModel, maxOutputTokens: 20,
      instructions: "test", messages: [{ role: "user", content: "hello", dataClass: "restricted" }],
      allowRestrictedModelEgress, allowCrossProviderRestricted };
    for await (const chunk of gateway.streamModel(req)) if (chunk.type === "completed") return chunk.text;
  };
  await expect(run(true, false)).rejects.toBeInstanceOf(EgressBlockedError);
  await expect(run(false, true)).rejects.toBeInstanceOf(EgressBlockedError);
  expect(requests).toHaveLength(0);
  expect(await run(true, true)).toBe("ok");
});

test("side rebind is atomic, versioned, and stays read-only after revocation", async () => {
  const { add, db, settings, runtime, sideChats, request } = fixture();
  const presetId = add();
  const { sessionId } = sideChats.createSideChat({ mode: "standard", privacyMode: "standard" });
  const original = db.getSession(sessionId)!.taskSpecJson;
  const chat = { presetId, expectedBindingRevision: 0 };
  for (const content of [" ", "sk-" + "A".repeat(64)]) {
    expect(() => runtime.sendMessage({ sessionId, content, chat })).toThrow();
    expect(db.getSession(sessionId)!.taskSpecJson).toBe(original);
  }
  const turn = runtime.sendMessage({ sessionId, content: "first", chat });
  expect((await turn.completion).error).toBeUndefined();
  expect(sideChats.getSideChat(sessionId)?.modelBinding).toMatchObject({ kind: "cloud_preset", bindingRevision: 1 });
  const count = db.listMessages(sessionId).length;
  const stale = await request("sessions/" + sessionId + "/messages", { content: "stale", chat });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "MODEL_BINDING_CHANGED" });
  settings.saveCloudProvider({ trustedForConversation: false }, "anthropic");
  expect(() => runtime.sendMessage({ sessionId, content: "blocked" })).toThrow();
  settings.saveCloudProvider({ trustedForConversation: true }, "anthropic");
  expect(() => runtime.sendMessage({ sessionId, content: "still blocked" })).toThrow();
  expect(db.listMessages(sessionId)).toHaveLength(count);
});

test("revoking a provider interrupts its in-flight stream with an explicit reason", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const { add, settings, runtime, main } = fixture(signal => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    started.resolve(signal);
  }));
  const turn = runtime.sendMessage({ sessionId: main.id, content: "wait", chat: { presetId: add() } });
  const signal = await started.promise;
  settings.saveCloudProvider({ trustedForConversation: false }, "anthropic");
  expect(signal.aborted).toBeTrue();
  const result = await turn.completion;
  expect(result.aborted).toBeTrue();
  expect(result.assistantMessage.metadata.interruptedReason).toBe("model_authorization_revoked");
});

test("rotating key or endpoint invalidates old bindings", () => {
  const { add, settings, runtime, sideChats } = fixture();
  const presetId = add();
  for (const change of [{ apiKey: "test-key-two" }, { baseUrl: "https://updated.example.org" }]) {
    const { sessionId } = sideChats.createSideChat({ mode: "standard", presetId });
    settings.saveCloudProvider(change, "anthropic");
    expect(() => runtime.sendMessage({ sessionId, content: "no" })).toThrow();
    settings.saveCloudProvider({ trustedForConversation: true }, "anthropic");
  }
});

test("foreign projections keep sidecars intact, remove private fields and sanitize pairs", () => {
  const { main, db, root } = fixture();
  const origin = { endpointFingerprint: "a", model: "m", protocol: "anthropic", trustRevision: 3 };
  const msg = db.insertMessage({ sessionId: main.id, role: "assistant", content: "done" });
  const trace = { toolName: "read", callId: "call1", argsPreview: "sk-" + "x".repeat(64), argumentsJson: "{}",
    status: "completed", outputPreview: "unsafe preview", vendorExtra: { signature: "PRIVATE" } };
  const replayId = writeToolReplay(root, { ...trace, messageId: msg.id, sessionId: main.id, dataClass: msg.dataClass }, "exact original");
  expect(replayId).toBeDefined();
  const replay = (projectionIdentity: ModelProjection, source: ModelProjection | null = origin) => buildConversationItems({
    db, session: main, history: [{ ...msg, role: "assistant", metadata: { modelProjection: source, toolTrace: [{ ...trace, replayId, outputChars: "exact original".length }] } }],
    scope: "full_trust", availableTools: new Set(["read"]), itemMessageIds: new Map(), projectionIdentity,
  });
  expect(JSON.stringify(replay(origin))).toContain("exact original");
  for (const items of [replay({ ...origin, protocol: "openai_responses" }), replay({ ...origin, model: "other" }), replay(origin, null)]) {
    expect(items.map(i => i.type)).toEqual(["function_call", "function_call_output", "message"]);
    expect(JSON.stringify(items)).not.toMatch(/PRIVATE|exact original|unsafe preview|sk-xxx/);
  }
  expect(JSON.stringify(replay(origin))).toContain("exact original");
});

test("a restricted source overrides a lower tool preview classification across projections", () => {
  const { main, db } = fixture();
  const msg = db.insertMessage({ sessionId: main.id, role: "assistant", content: "", dataClass: "restricted" });
  const items = buildConversationItems({ db, session: main, history: [{ ...msg, role: "assistant", metadata: {
    toolTrace: [{ callId: "private", toolName: "read", status: "completed", dataClass: "personal",
      argsPreview: "private argument", outputPreview: "private result" }],
  } }], availableTools: new Set(["read"]), scope: "full_trust", itemMessageIds: new Map(),
    projectionIdentity: { endpointFingerprint: "target", model: "m", protocol: "anthropic", trustRevision: 1 } });
  expect(items.map(item => item.type)).toEqual(["function_call", "function_call_output"]);
  expect(JSON.stringify(items)).not.toContain("private");
});

test("anchors respect opt-in, selection, invalidation and legacy upgrade", async () => {
  const { main, db, sideChats, request } = fixture();
  const [before, anchor, after] = ["BEFORE", "ANCHOR quoted", "AFTER"].map(content => db.insertMessage({ sessionId: main.id, role: "user", content }));
  const side = sideChats.createSideChat({ parentSessionId: main.id, anchorMessageId: anchor!.id });
  const context = (id: string) => collectDynamicTurnContext({ db, session: db.getSession(id)!, userMessage: anchor!,
    scope: "full_trust", contextContributors: [] }).blocks.join("\n");
  expect(context(side.sessionId)).toContain("ANCHOR");
  expect(context(side.sessionId)).not.toContain(before!.content);
  expect(context(side.sessionId)).not.toContain(after!.content);
  expect(sideChats.patchSideChat(side.sessionId, { scenePrompt: "test-scene", includeAnchorNeighbors: true }).mode).toBe("standard");
  expect(context(side.sessionId)).toContain("[SIDE CHAT SCENE]");
  expect(context(side.sessionId)).toContain("BEFORE");
  expect(context(side.sessionId)).toContain("AFTER");
  const precise = sideChats.createSideChat({ anchorMessageId: anchor!.id, anchorExcerpt: "quoted" });
  expect(context(precise.sessionId)).not.toContain("ANCHOR quoted");
  for (let i = 0; i < 55; i++) db.insertMessage({ sessionId: main.id, role: "user", content: "older" });
  expect((await request("sessions/" + main.id + "/messages/" + anchor!.id)).status).toBe(200);
  db.updateMessage(anchor!.id, { dataClass: "restricted" });
  expect(context(precise.sessionId)).not.toContain("quoted");
  db.updateMessage(anchor!.id, { dataClass: "personal", metadata: { superseded: true } });
  expect(context(side.sessionId)).toContain("锚定原消息已变更");
  db.raw.query("DELETE FROM messages WHERE id=?").run(anchor!.id);
  expect(context(side.sessionId)).not.toContain("quoted");
});

test("approval continuation follows its own original turn, never the latest user or companion trust", async () => {
  const { add, main, toolGateway, request, db, runtime, settings } = fixture();
  const presetId = add();
  toolGateway.registerTool({
    descriptor: { name: "phase3a_confirm", description: "test", defaultPermission: "single_approval",
      sideEffect: true, egressTarget: "local", resultDataClass: "personal", parameters: { type: "object", properties: {} } },
    execute: async () => ({ output: { confirmed: true }, dataClass: "personal" }),
  });
  const chat = { presetId, effort: "low" as const, allowCrossProviderRestricted: false };
  const first = await runtime.sendMessage({ sessionId: main.id, content: "first", chat }).completion;
  const invocation = await toolGateway.invoke("phase3a_confirm", {}, { sessionId: main.id, channel: main.channel,
    messageId: first.assistantMessage.id, contextDataClasses: ["personal"] });
  db.insertMessage({ sessionId: main.id, role: "user", content: "second", metadata: { allowRestrictedModelEgress: true } });
  const response = await request("inbox/" + invocation.approval!.id + "/approve", { continueInChat: true });
  expect(response.status).toBe(200);
  const continuation = db.listMessages(main.id).find(m => m.metadata.systemContinuation);
  expect(continuation?.metadata).toMatchObject({ chat, allowRestrictedModelEgress: false });
  const pending = await toolGateway.invoke("phase3a_confirm", { retry: true }, { sessionId: main.id, channel: main.channel,
    messageId: first.assistantMessage.id, contextDataClasses: ["personal"] });
  settings.saveCloudProvider({ apiKey: "replacement-key" }, "anthropic");
  settings.saveCloudProvider({ trustedForConversation: true }, "anthropic");
  const changed = await request("inbox/" + pending.approval!.id + "/approve", { continueInChat: true });
  expect(await changed.json()).toMatchObject({ continuationError: expect.stringContaining("Model binding changed") });
  expect(db.listMessages(main.id).filter(m => m.metadata.systemContinuation)).toHaveLength(1);
  await runtime.quiesce();
});

test("compaction with unknown or different provenance is never sent to a new provider", async () => {
  const { db, add, runtime, main, settings, bodies } = fixture();
  const presetId = add();
  const anchor = db.insertMessage({ sessionId: main.id, role: "user", content: "before" });
  for (const projectionIdentity of [undefined, settings.projectionForSlot("companion")]) {
    db.upsertSessionCompaction({ sessionId: main.id, cutoffMessageId: anchor.id, dataClass: "personal",
      summaryText: "UNVERIFIED_SUMMARY", projectionIdentity, tokensBefore: 50, tokensAfter: 8 });
    const turn = await runtime.sendMessage({ sessionId: main.id, content: "test", chat: { presetId } }).completion;
    expect(turn.error).toBeUndefined();
    expect(bodies.at(-1)).not.toContain("UNVERIFIED_SUMMARY");
  }
});

test("mode conversion cleanup requires unchanged and empty source", async () => {
  const { sideChats, db, request } = fixture();
  const original = sideChats.createSideChat({ mode: "standard" });
  const replacement = await request("side-chats", { mode: "chat_only" });
  expect(replacement.status).toBe(201);
  db.insertMessage({ sessionId: original.sessionId, role: "user", content: "arrived on another device" });
  const res = await request("side-chats/" + original.sessionId + "?emptySince=" + encodeURIComponent(original.updatedAt!), undefined, "DELETE");
  expect(res.status).toBe(409);
  expect(sideChats.getSideChat(original.sessionId)).toBeDefined();
});
