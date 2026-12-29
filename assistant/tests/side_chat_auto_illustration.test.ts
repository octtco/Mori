import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { PassThrough, Readable } from "node:stream";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { SYNC_DOMAIN_POLICY, type RuntimeEvent } from "../src/types.ts";
import { createLocalPaths } from "../src/agent/tools/local_paths.ts";
import { handleApiRequest, type ApiRouterDeps } from "../src/agent/server/routes.ts";
import { resolveSideChatCapabilities } from "../src/agent/cognition/side_chat_policy.ts";
import { createInlineImageTagFilter } from "../src/agent/execution/inline_image_tag.ts";
import { validateLanEndpointUrl, type ImageFetch } from "../src/agent/execution/local_image_service.ts";
import { buildImageWorkflow, planImage, sanitizeTags } from "../src/agent/execution/local_image_workflow.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const secret = "sk-" + "z".repeat(28);
const translation = {
  char_count: 3, framing: "landscape", tags: "3girls, solo, ALONE, **smile**, 微笑, SMILE, masterpiece",
  zones: ["1girl, red hair", "1girl, blue hair", "1girl, black hair"],
};
const scene = "三人在窗前挥手";
const directive = "[[IMG: " + scene + " | style=night]]";
const success: ImageFetch = async raw => {
  const url = new URL(raw);
  switch (url.pathname) {
    case "/v1/chat/completions":
      return Response.json({ choices: [{ message: { content: "<think>{}</think>```json\n" + JSON.stringify(translation) + "\n```" } }] });
    case "/api/prompt": return Response.json({ prompt_id: "job" });
    case "/api/history/job": return Response.json({ job: { outputs: { "9": { images: [{ filename: "test.png" }] } } } });
    case "/api/view": return new Response(png);
    case "/api/system_stats":
    case "/health": return Response.json({ status: "ok" });
    default: throw new Error("Unexpected image request.");
  }
};

function fixture(fetchImpl: ImageFetch = success) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-auto-image-"));
  const calls: { path: string; body: string; redirect?: string }[] = [];
  const app = bootstrapAssistant(loadConfig(["--data-dir", dir, "--provider", "mock"]), {
    disableHttpServer: true, disableBackgroundTimers: true,
    localImageFetch: (url, init) => {
      calls.push({ path: new URL(url).pathname, body: String(init.body ?? ""), redirect: init.redirect });
      return fetchImpl(url, init);
    },
  });
  cleanups.push(() => { app.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const events: RuntimeEvent[] = [];
  app.runtime.subscribeEnveloped((event, visibility) => { if (visibility === "local_only") events.push(event); });
  const preset = app.sideChats.presets.save({ label: "9B", baseUrl: "http://localhost:1234", model: "9B", runtime: "mlx" });
  const member = app.sideChats.personas.save({ name: "星", content: "PERSONA_BODY", appearance: "银发蓝眼" });
  const direct = { presetId: preset.presetId, privacyMode: "local_only", mode: "chat_only", personaId: member.id, illustrationMode: "model" } as const;
  const api = (route: string, body?: unknown, method = body === undefined ? "GET" : "POST", modern = true) => {
    const url = new URL(route, "http://localhost");
    const headers = modern ? { "X-Mori-Capabilities": "side_chat_v2" } : undefined;
    return handleApiRequest(new Request(url, { method, headers, body: JSON.stringify(body) }), url, app as unknown as ApiRouterDeps);
  };
  const create = () => {
    app.localImageService.updateSettings({ enabled: true });
    return app.sideChats.createSideChat(direct).sessionId;
  };
  return { app, dir, calls, events, direct, member, api, create };
}

// Stub the existing loopback-only 9B transport without binding any ports.
function model(chunks = ["星：你好[", "[IMG: " + scene, " | style=night]]"]) {
  const calls: string[] = [];
  const spy = spyOn(http, "request").mockImplementation(((options: http.RequestOptions, cb: (res: Readable) => void) => {
    const req = new PassThrough();
    let data = "";
    req.on("data", b => { data += b.toString(); });
    req.on("finish", () => {
      calls.push(data);
      const frames = chunks.map(content => "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n");
      frames.push('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      cb(Object.assign(Readable.from(frames.map(s => Buffer.from(s))), { statusCode: 200, headers: {} }));
    });
    return Object.assign(req, { setTimeout: () => req });
  }) as unknown as typeof http.request);
  cleanups.push(() => spy.mockRestore());
  return calls;
}

describe("inline image protocol", () => {
  test("immediate text, split markers and verbatim brackets", () => {
    const filter = createInlineImageTagFilter();
    expect(["你好[", "[IMG: 画面", " | style=night]]"].map(filter.push)).toEqual(["你好", "", ""]);
    expect(filter.finish()).toEqual({ cleanContent: "你好", directives: [{ sceneZh: "画面", styleHint: "night" }] });
    const fullPreset = createInlineImageTagFilter();
    fullPreset.push("[[IMG: 丝绒长裙 | style=wai_glossy]][[IMG: 素描 | style=raw]]");
    expect(fullPreset.finish()).toEqual({
      cleanContent: "",
      directives: [{ sceneZh: "丝绒长裙", styleHint: "wai_glossy" }, { sceneZh: "素描", styleHint: "raw" }],
    });
    for (const text of ["[微笑]", "[链接](url)", "[[IMX:", "[[[普通]]", "尾部[", "[[IM"]) {
      const literal = createInlineImageTagFilter();
      for (const c of text) literal.push(c);
      expect(literal.finish()).toEqual({ cleanContent: text, directives: [] });
    }
  });

  test("every split, overlap, multiple directives and incomplete tails", () => {
    const raw = "甲[" + directive + "[微笑]" + directive + "乙[[IMG: 私密未闭合";
    for (let i = 0; i <= raw.length; i++) {
      const filter = createInlineImageTagFilter();
      expect(filter.push(raw.slice(0, i)) + filter.push(raw.slice(i))).toBe("甲[[微笑]乙");
      expect(filter.finish().directives).toHaveLength(2);
      expect(filter.finish().cleanContent).toBe("甲[[微笑]乙");
    }
  });
});

describe("local image boundaries", () => {
  test("appearance frontmatter, old sessions, patch and pull-group validation", () => {
    const { app, member, direct } = fixture();
    const store = app.sideChats.personas;
    expect(store.get(member.id).appearance).toBe("银发蓝眼");
    expect(store.save({ appearance: "蓝".repeat(400) }, member.id).appearance).toHaveLength(400);
    for (const appearance of ["a".repeat(401), "a\nb", "a\tb", "\r", secret]) {
      expect(() => store.save({ appearance }, member.id)).toThrow();
    }
    expect(store.save({ appearance: null }, member.id).appearance).toBeUndefined();
    const old = app.sideChats.createSideChat({});
    expect(old.illustrationMode).toBeUndefined();
    const { sessionId } = app.sideChats.createSideChat({ ...direct, illustrationMode: undefined });
    expect(app.sideChats.getSideChat(sessionId)?.illustrationMode).toBeUndefined();
    for (const mode of ["invalid", null, 1]) expect(() => app.sideChats.patchSideChat(sessionId, { illustrationMode: mode })).toThrow();
    expect(app.sideChats.patchSideChat(sessionId, { illustrationMode: "model" }).illustrationMode).toBe("model");
    const addition = { additionalPersonaIds: [store.save({ name: "月", content: "X" }).id] };
    const pull = (illustrationMode: string) => app.sideChats.pullGroupFromDirect(sessionId, { ...addition, illustrationMode }, "pull");
    expect(() => pull("bad")).toThrow();
    expect(pull("model").sideChat.illustrationMode).toBe("model");
    expect(() => pull("off")).toThrow();
  });

  test("strict LAN whitelist and persisted, validated settings + health", async () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]", "DESKTOP-0NL6UE8.local", "10.1.2.3", "192.168.0.1", "172.16.1.2", "172.31.0.2"]) {
      expect(validateLanEndpointUrl("http://" + host + ":65535/v1").port).toBe("65535");
    }
    for (const host of ["evil.com", "8.8.8.8", "foo.local.evil", "172.32.0.1", "172.15.0.1", "127.1", "0x7f000001",
      "127.0.0.2", "192.168.0.999", "user:x@localhost", "@localhost", "localhost:0", "localhost:65536", "localhost?", "localhost#",
      "localhost\\@evil.com", "localhost/" + secret, "[::ffff:127.0.0.1]"]) {
      expect(() => validateLanEndpointUrl("http://" + host)).toThrow();
    }
    const { api, app, calls } = fixture();
    const route = "/api/settings/local-image";
    expect(await (await api(route)).json()).toMatchObject({ enabled: false, defaultStyle: "auto", maxPerTurn: 1 });
    for (const patch of [{ enabled: "1" }, { maxPerTurn: 3 }, { comfyUrl: "https://evil.com" }, { promptLlmUrl: "http://8.8.8.8" },
      { defaultStyle: "night" }, { promptModel: secret }, { other: 1 }]) {
      expect((await api(route, patch, "PUT")).status).toBe(400);
    }
    expect((await api(route, { enabled: true, maxPerTurn: 2 }, "PUT")).status).toBe(200);
    expect(JSON.parse(app.db.getState("local_image_settings_v1")!).maxPerTurn).toBe(2);
    expect(await (await api(route + "/status")).json()).toEqual({ enabled: true, comfy: { ok: true }, promptLlm: { ok: true } });
    expect(calls.map(c => c.path)).toEqual(["/api/system_stats", "/health"]);
  });

  test("manual redirects and unsafe scene/translation credentials never propagate", async () => {
    let unsafe = false;
    const { app, api, calls, create } = fixture(async () => unsafe
      ? Response.json({ choices: [{ message: { content: JSON.stringify({ ...translation, tags: secret }) } }] })
      : Response.redirect("https://evil.com", 302));
    const sessionId = create();
    const msg = app.db.insertMessage({ sessionId, content: "保留正文", role: "assistant", status: "committed" });
    const route = `/api/side-chats/${sessionId}/messages/${msg.id}/illustrate`;
    expect((await api(route, { sceneZh: secret })).status).toBe(400);
    expect(calls).toHaveLength(0);
    for (unsafe of [false, true]) {
      expect((await api(route, {})).status).toBe(202);
      await app.localImageService.whenIdle();
      const updated = app.db.getMessage(msg.id)!;
      expect(updated.metadata.generatedImages?.at(-1)?.status).toBe("error");
      expect(updated).toMatchObject({ status: "committed", content: "保留正文" });
      expect(JSON.stringify(updated)).not.toContain(secret);
    }
    expect(calls.map(c => c.redirect)).toEqual(["manual", "manual"]);
    expect(calls.every(c => c.path === "/v1/chat/completions")).toBe(true);
  });

  test("all WAI styles, portrait face detail and hires sizing", () => {
    expect(sanitizeTags("1girl, 1boy, solo, ALONE, blue, BLUE", 1)).toBe("1girl, 1boy, blue");
    expect(sanitizeTags("2girls, solo, alone", 1)).toBe("2girls");
    for (const [count, sceneZh, style, width, height, loras] of [
      [1, "近景", "wai", 832, 1216, 3], [1, "白天", "wai_day", 768, 1152, 2],
      [2, "雨夜", "wai_night", 1024, 704, 3], [1, "丝绒", "wai_glossy", 832, 1216, 2],
      [1, "烛火", "wai_dramatic", 832, 1216, 2], [4, "四人", "wai_raw", 1344, 704, 0],
      [1, "全身", "wai", 768, 1152, 3], [1, "横构图", "wai", 1024, 704, 3],
    ] as const) {
      const plan = planImage(JSON.stringify({ char_count: count, tags: "smile", framing: sceneZh === "横构图" ? "landscape" : "portrait" }),
        sceneZh, style === "wai_raw" ? style : "auto");
      expect(plan).toMatchObject({ width, height, style });
      const graph = buildImageWorkflow(plan, 42);
      expect(Object.values(graph).filter(n => n.class_type === "LoraLoader")).toHaveLength(loras);
      if (width === 832) {
        expect(graph["21"]?.inputs).toMatchObject({ guide_size: 384, max_size: 768, steps: 10, denoise: 0.42, bbox_crop_factor: 2 });
        expect(graph["32"]).toBeUndefined();
      } else {
        expect(graph["32"]?.inputs).toMatchObject({ positive: ["6", 0], steps: 12, seed: 49, denoise: count >= 3 ? 0.42 : 0.45 });
        expect(graph["21"]).toBeUndefined();
      }
    }
  });
});

describe("local_only image pipeline", () => {
  test("9B streaming → pending → zoned 4B/Comfy → ready → protected PNG → text-only memory → redraw → delete", async () => {
    const { app, events, calls, dir, api, create } = fixture();
    const llm = model();
    const sessionId = create();
    expect(resolveSideChatCapabilities(app.db.getSession(sessionId))).toMatchObject({
      allowTools: false, allowCloudEgress: false, allowAttachments: false, eventVisibility: "local_only",
    });
    const send = (content: string) => app.runtime.sendMessage({ sessionId, content }).completion;
    const { assistantMessage } = await send("请画一张");
    expect(assistantMessage).toMatchObject({ status: "committed", content: "你好" });
    expect(assistantMessage.metadata.generatedImages?.[0]?.status).toBe("pending");
    await app.localImageService.whenIdle();
    expect(events.filter(e => e.type === "message.delta").map(e => e.delta).join("")).toBe("你好");
    expect(events.filter(e => e.type === "message.updated").map(e => e.message.metadata.generatedImages?.[0]?.status)).toEqual(["pending", "ready"]);
    expect(JSON.stringify(events)).not.toContain("[[IMG:");
    const message = app.db.getMessage(assistantMessage.id)!;
    const image = message.metadata.generatedImages![0]!;
    expect(message.metadata.images).toBeUndefined();
    expect(image).toMatchObject({ status: "ready", style: "wai_night", sceneZh: scene, tags: "3girls, smile",
      zones: translation.zones, sizeBytes: png.length, mimeType: "image/png", width: 1, height: 1 });
    expect(calls.map(c => c.path)).toEqual(["/v1/chat/completions", "/api/prompt", "/api/history/job", "/api/view"]);
    expect(calls[0]!.body).toContain("银发蓝眼");
    expect(calls[0]!.body).not.toContain("PERSONA_BODY");
    const graph = JSON.parse(calls[1]!.body).prompt;
    expect(graph["5"].inputs).toMatchObject({ width: 1280, height: 704 });
    expect(graph["100"].inputs.strength).toBe(0.95);
    expect(graph["102"].inputs).toMatchObject({ strength: 0.8, x: 0 });
    expect(graph["102"].inputs.width).toBeGreaterThan(graph["105"].inputs.x);
    expect(graph["109"].class_type).toBe("ConditioningCombine");
    expect(graph["3"].inputs).toMatchObject({ positive: ["109", 0], steps: 18 });
    expect(graph["32"].inputs).toMatchObject({ positive: ["6", 0], denoise: 0.42, steps: 12 });
    expect(graph["30"].inputs).toMatchObject({ width: 1792, height: 984 });
    const folder = path.join(dir, "side_chat_images", sessionId);
    const file = path.join(folder, image.id + ".png");
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect((await api(image.imageUrl!, undefined, "GET", false)).status).toBe(426);
    const res = await api(image.imageUrl!);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=3600");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(png);
    expect(() => app.localImageService.readSessionImage(sessionId, "../escape")).toThrow();
    fs.symlinkSync(file, path.join(folder, "link.png"));
    expect(() => app.localImageService.readSessionImage(sessionId, "link")).toThrow();
    app.sideChats.patchSideChat(sessionId, { illustrationMode: "off" });
    await send("换个角度");
    expect(llm[0]).toContain("[[IMG:");
    expect(llm[1]).not.toContain("[[IMG:");
    expect(llm[1]).toContain("[已配插图：" + scene + "]");
    expect(llm[1]).not.toContain("base64");
    expect(llm[1]).not.toContain("image_url");
    expect(calls).toHaveLength(4);
    const redraw = `/api/side-chats/${sessionId}/messages/${message.id}/illustrate`;
    expect((await api(redraw, { seed: 99, style: "day" })).status).toBe(202);
    await app.localImageService.whenIdle();
    expect(app.db.getMessage(message.id)?.metadata.generatedImages?.[1]).toMatchObject({ status: "ready", seed: 99, style: "wai_day", sceneZh: scene });
    await app.sideChats.deleteSideChat(sessionId);
    expect(fs.existsSync(folder)).toBe(false);
  });

  test("only last baton or explicit intent enables a relay, hard budget survives unsolicited tags", async () => {
    const { app, direct, member, calls } = fixture();
    const llm = model(["正文", directive]);
    const peer = app.sideChats.personas.save({ name: "辰", content: "Y" });
    const { sessionId } = app.sideChats.createSideChat({
      privacyMode: direct.privacyMode, presetId: direct.presetId, mode: "group_chat", illustrationMode: "model",
      participantPersonaIds: [member.id, peer.id], directorMode: "deterministic", maxAutoReplies: 3,
    });
    for (const [text, limit, permitted] of [
      ["聊聊天", 1, [false, false, true]], ["请画一张", 1, [true, false, false]], ["换衣服", 2, [true, true, false]],
    ] as const) {
      app.localImageService.updateSettings({ enabled: true, maxPerTurn: limit });
      const relay = app.runtime.groups.submitUserTurn({ sessionId, content: text });
      if ("deduplicated" in relay) throw new Error("Unexpected replay.");
      const result = await relay.completion;
      await app.localImageService.whenIdle();
      expect(result.relayStatus).toBe("completed");
      expect(llm.splice(0).map(body => body.includes("[[IMG:"))).toEqual([...permitted]);
      expect(result.assistantMessages.map(m => !!m.metadata.generatedImages)).toEqual([...permitted]);
      expect(result.assistantMessages.every(m => m.content === "正文")).toBe(true);
      expect(calls.splice(0).filter(c => c.path === "/api/prompt")).toHaveLength(limit);
    }
  });

  test("disabled by default, then enforces the per-message cap even with repeated directives", async () => {
    const { app, direct, calls } = fixture();
    const llm = model(["[微笑]正文\n", directive.repeat(3)]);
    const { sessionId } = app.sideChats.createSideChat(direct);
    const send = () => app.runtime.sendMessage({ sessionId, content: "画" }).completion;
    const first = await send();
    expect(first.assistantMessage.content).toBe("[微笑]正文");
    expect(llm[0]).not.toContain("[[IMG:");
    expect(calls).toHaveLength(0);
    app.localImageService.updateSettings({ enabled: true, maxPerTurn: 2 });
    const second = await send();
    await app.localImageService.whenIdle();
    expect(app.db.getMessage(second.assistantMessage.id)?.metadata.generatedImages?.map(i => i.status)).toEqual(["ready", "ready"]);
    const pipeline = ["/v1/chat/completions", "/api/prompt", "/api/history/job", "/api/view"];
    expect(calls.map(c => c.path)).toEqual([...pipeline, ...pipeline]);
  });

  test("rejects cross-session redraw, non-assistant targets and malformed PNG without poisoning the queue", async () => {
    let bad = true;
    const { app, api, calls, create } = fixture(async (url, init) => {
      if (bad && url.includes("/api/view?")) return new Response("not a PNG");
      return success(url, init);
    });
    const sessionId = create();
    const other = create();
    const insert = (role: "user" | "assistant") => app.db.insertMessage({ sessionId, role, status: "committed", content: "正文" });
    const msg = insert("assistant");
    const redraw = (sid: string, id: string, body: unknown) => api(`/api/side-chats/${sid}/messages/${id}/illustrate`, body);
    expect((await redraw(other, msg.id, {})).status).toBe(404);
    expect((await redraw(sessionId, insert("user").id, {})).status).toBe(400);
    expect((await redraw(sessionId, msg.id, { seed: -1 })).status).toBe(400);
    expect(calls).toHaveLength(0);
    for (bad of [true, false]) {
      expect((await redraw(sessionId, msg.id, { sceneZh: "人工重绘" })).status).toBe(202);
      await app.localImageService.whenIdle();
    }
    expect(app.db.getMessage(msg.id)?.metadata.generatedImages?.map(i => i.status)).toEqual(["error", "ready"]);
    app.forgetAndBackup.forget({ matchText: "人工重绘" });
    expect(app.db.getMessage(msg.id)?.metadata.generatedImages).toBeUndefined();
  });

  test("deletion cancels a pending download before a late PNG can be written", async () => {
    const held = Promise.withResolvers<Response>();
    const entered = Promise.withResolvers<AbortSignal>();
    const { app, dir, create } = fixture(async (url, init) => {
      if (!url.includes("/api/view?")) return success(url, init);
      entered.resolve(init.signal!);
      return held.promise;
    });
    model();
    const sessionId = create();
    await app.runtime.sendMessage({ sessionId, content: "请画" }).completion;
    const signal = await entered.promise;
    await app.sideChats.deleteSideChat(sessionId);
    expect(signal.aborted).toBe(true);
    held.resolve(new Response(png));
    await app.localImageService.whenIdle();
    expect(fs.existsSync(path.join(dir, "side_chat_images", sessionId))).toBe(false);
    expect(app.db.getSession(sessionId)).toBeNull();
  });

  test("user refusal suppresses image budget and strips unsolicited tags without blank-line gaps", async () => {
    const { app, calls, create } = fixture();
    const llm = model(["第一段\n\n", directive, "\n\n第二段"]);
    const sessionId = create();
    const { assistantMessage } = await app.runtime.sendMessage({ sessionId, content: "先别画图了，继续聊" }).completion;
    await app.localImageService.whenIdle();
    expect(llm[0]).not.toContain("[[IMG:");
    expect(assistantMessage.content).toBe("第一段\n\n第二段");
    expect(assistantMessage.metadata.generatedImages).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  test("forget clears image metadata and files, aborts running and queued work, late responses cannot recreate files", async () => {
    const held = Promise.withResolvers<Response>();
    const entered = Promise.withResolvers<AbortSignal>();
    let block = false;
    const { app, calls, dir, create } = fixture(async (url, init) => {
      if (block) { entered.resolve(init.signal!); return held.promise; }
      return success(url, init);
    });
    const sessionId = create();
    const msg = app.db.insertMessage({ sessionId, role: "assistant", status: "committed", content: "X" });
    const schedule = () => app.localImageService.scheduleIllustration({ sessionId, messageId: msg.id, sceneZh: scene, personas: [] });
    schedule();
    await app.localImageService.whenIdle();
    const folder = path.join(dir, "side_chat_images", sessionId);
    expect(fs.existsSync(folder)).toBe(true);
    block = true;
    schedule();
    schedule();
    const signal = await entered.promise;
    app.forgetAndBackup.forget({ sourceRef: "message:" + msg.id });
    expect(signal.aborted).toBe(true);
    held.resolve(new Response("late"));
    await app.localImageService.whenIdle();
    expect(calls).toHaveLength(5);
    expect(fs.existsSync(folder)).toBe(false);
    expect(app.db.getMessage(msg.id)?.metadata.generatedImages).toBeUndefined();
  });

  test("review hardening: local_paths/backup/sync guards, zero local_only HTTP traces, supersede cleanup, and speaker tail filter", async () => {
    const { app, api, dir, events, create } = fixture();
    // 1. Storage isolation guards
    expect(SYNC_DOMAIN_POLICY.side_chat_images).toBe("device_local_only");
    const { resolveReadablePath } = createLocalPaths({ homeDir: dir });
    expect(() => resolveReadablePath("side_chat_images/s1/img.png")).toThrow("Access denied");
    const backup = fs.readFileSync(path.resolve(import.meta.dir, "../../pipeline/store/backup.py"), "utf8");
    for (const section of ["DATA_GITIGNORE", "PRIVATE_DATA_EXCLUDES", "PRIVATE_PATH_PREFIXES"]) {
      expect(backup.split(section + " = ")[1]!.split(/\n(?:"""|\))/)[0]).toContain("assistant/side_chat_images/");
    }

    // 2. Zero global HTTP traces on local_only image routes + supersede deletes only targeted message PNG
    const sessionId = create();
    const keepMsg = app.db.insertMessage({ sessionId, role: "assistant", status: "committed", content: "保留图" });
    const dropMsg = app.db.insertMessage({ sessionId, role: "assistant", status: "committed", content: "重生成图" });
    const countTraceRuns = () => {
      app.traceStore.flush();
      const traceDb = new Database(app.traceStore.getHealth().sidecarPath, { readonly: true });
      try { return (traceDb.query("SELECT COUNT(*) AS c FROM trace_runs").get() as { c: number }).c; }
      finally { traceDb.close(); }
    };
    const tracesBefore = countTraceRuns();
    expect((await api(`/api/side-chats/${sessionId}/messages/${keepMsg.id}/illustrate`, { sceneZh: "保留画面" })).status).toBe(202);
    expect((await api(`/api/side-chats/${sessionId}/messages/${dropMsg.id}/illustrate`, { sceneZh: "待删画面" })).status).toBe(202);
    await app.localImageService.whenIdle();
    const keepImg = app.db.getMessage(keepMsg.id)!.metadata.generatedImages![0]!;
    const dropImg = app.db.getMessage(dropMsg.id)!.metadata.generatedImages![0]!;
    expect((await api(keepImg.imageUrl!)).status).toBe(200);
    expect((await api(`/api/side-chats/${sessionId}/images/missing_id`)).status).toBe(404);
    expect(countTraceRuns()).toBe(tracesBefore);

    const folder = path.join(dir, "side_chat_images", sessionId);
    expect(fs.existsSync(path.join(folder, keepImg.id + ".png"))).toBe(true);
    expect(fs.existsSync(path.join(folder, dropImg.id + ".png"))).toBe(true);
    app.runtime.notifyMessagesSupersededSync(sessionId, [dropMsg.id]);
    expect(fs.existsSync(path.join(folder, keepImg.id + ".png"))).toBe(true);
    expect(fs.existsSync(path.join(folder, dropImg.id + ".png"))).toBe(false);
    expect(app.db.getMessage(dropMsg.id)?.metadata.generatedImages).toBeUndefined();

    // 3. Short reply ending with partial '[' never flashes self speaker prefix in tail delta
    model(["星：["]);
    events.length = 0;
    const { assistantMessage } = await app.runtime.sendMessage({ sessionId, content: "简短回我" }).completion;
    expect(assistantMessage.content).toBe("[");
    expect(events.filter(e => e.type === "message.delta").map(e => e.delta).join("")).toBe("[");
  });
});
