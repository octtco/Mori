import { afterEach, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, loadConfig } from "../../src/main.ts";
import type { ModelProvider, ModelProviderRequest, SideChatPrivacyMode } from "../../src/types.ts";
import { resolveSideChatCapabilities } from "../../src/agent/cognition/side_chat_policy.ts";
import type { LorebookEntry } from "../../src/agent/execution/lorebook_store.ts";
import type { evaluatePersonaStageAdvance } from "../../src/agent/execution/persona_stage_model.ts";
import { LiveSlotDescriptorRegistry, referencedPersonas } from "../../src/agent/execution/side_chat_model.ts";
import { handleApiRequest, type ApiRouterDeps } from "../../src/agent/server/routes.ts";

export const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });
export const secret = "sk-" + "z".repeat(34);
export const accepted = { advance: true, reason: "用户明确接受", refs: ["u1", "a1"] };
export function entry(id: string, content: string, extra: Partial<LorebookEntry> = {}): LorebookEntry {
  return { id, content, title: "管理标签" + id, priority: 0, enabled: true, kind: "always", ...extra };
}
export const entries = [
  entry("permanent", "S1 S2 S3 stage=2 stage:3 [阶段2] 【月港】#"),
  entry("initial", "初识礼节", { kind: "stage", stageRange: { min: 1, max: 1 } }),
  entry("middle", "同游密约", { kind: "stage", stageRange: { min: 2, max: 2 } }),
  entry("finale", "终章誓约", { kind: "stage", stageRange: { min: 3 } }),
  entry("magic", "水晶灯塔", { kind: "keyword", keywords: ["码头", "Harbor"] }),
];
export function book(privacyMode: SideChatPrivacyMode = "standard", id = "book_private") {
  return { id, name: "管理书名", privacyMode, scope: "global", enabled: true, personaIds: [], entries };
}

export function fixture(evaluator?: typeof evaluatePersonaStageAdvance) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-lorebook-"));
  const requests: ModelProviderRequest[] = [];
  const model = { output: JSON.stringify(accepted) };
  const provider: ModelProvider = {
    name: "openai", model: "gpt-4.1", isMock: false,
    async *stream(req) {
      requests.push(req);
      const text = req.promptCacheKey?.endsWith(":persona_stage") ? model.output : "一起走吧。";
      yield { type: "completed", text, usage: { inputTokens: 4, cachedTokens: 0, outputTokens: 4, estimatedCostUsd: 0 }, finishReason: "stop" };
    },
  };
  const app = bootstrapAssistant(loadConfig(["--provider", "mock", "--data-dir", dir], {}), {
    disableHttpServer: true, disableBackgroundTimers: true, provider, lorebookOptions: { evaluator },
  });
  cleanups.push(() => { app.shutdown(); fs.rmSync(dir, { force: true, recursive: true }); });
  LiveSlotDescriptorRegistry.register(app.gateway, "companion", { protocol: "openai_responses", baseUrl: "https://api.openai.com/v1" });
  const { sideChats, lorebook: service, db } = app;
  const { stageStore: stages, lorebookStore: books } = service;
  const person = (name: string) => sideChats.personas.save({ name, content: "扮演" + name }).id;
  const a = person("甲"), b = person("乙");
  const preset = sideChats.presets.save({ label: "9B", baseUrl: "http://localhost:1234", model: "9B", runtime: "mlx" });
  function chat(ids = [a], local = false) {
    return sideChats.createSideChat({
      ...(ids.length === 1 ? { mode: "chat_only", personaId: ids[0] } : {
        mode: "group_chat", participantPersonaIds: ids, directorMode: "deterministic", maxAutoReplies: 2,
      }),
      ...(local && { privacyMode: "local_only", presetId: preset.presetId }),
    }).sessionId;
  }
  function turn(sessionId: string, content = "我们在一起吧", speakerPersonaId = a) {
    const user = db.insertMessage({ sessionId, content, role: "user", metadata: { userAuthored: true } });
    const reply = db.insertMessage({ sessionId, content: "好", role: "assistant", metadata: { speakerPersonaId } });
    return [user.id, reply.id] as const;
  }
  function prompt(id: string, speakerPersonaId = a) {
    const session = db.getSession(id)!;
    const spec = resolveSideChatCapabilities(session).spec!;
    const scene = { session, spec, history: db.listMessages(id), members: referencedPersonas(db, spec) };
    const baton = { relayId: "r", speakerPersonaId, batonIndex: 0, maxBatons: 2, isBudgetLastBaton: false };
    return app.runtime.batonRequest(scene, new AbortController().signal, "t", spec.mode === "group_chat" ? baton : undefined).instructions;
  }
  async function api(resource: string, method = "GET", body?: object, tag?: string, v2 = true) {
    const url = new URL(resource, "http://localhost");
    const headers = new Headers();
    if (v2) headers.set("X-Alcor-Capabilities", "side_chat_v2,persona_memory");
    if (tag) headers.set("If-Match", tag);
    const req = new Request(url, { method, headers, body: JSON.stringify(body) });
    const res = await handleApiRequest(req, url, app as unknown as ApiRouterDeps);
    if (!resource.endsWith("/capabilities") && !resource.includes("/memory?")) {
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Vary")).toContain("X-Alcor-Capabilities");
      expect(res.headers.has("X-Trace-Id")).toBe(false);
    }
    return res;
  }
  return { dir, app, db, service, stages, books, a, b, chat, turn, api, requests, model, prompt };
}
