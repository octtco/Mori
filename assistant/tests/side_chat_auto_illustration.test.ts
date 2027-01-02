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
import { LocalImageService, validateLanEndpointUrl, type ImageFetch } from "../src/agent/execution/local_image_service.ts";
import {
  buildDirectorTranslationMessages, buildImageWorkflow, buildTranslationMessages, extractLocationHint, planDirectorImage, planImage, sanitizeTags,
} from "../src/agent/execution/local_image_workflow.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const jpeg = Buffer.from("ffd8ffe000104a4649460001ffd9", "hex");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const secret = "sk-" + "z".repeat(28);
const translation = {
  char_count: 3, framing: "landscape", tags: "3girls, solo, ALONE, **smile**, SMILE, masterpiece, window, waving, indoors, side light",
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

function fixture(fetchImpl: ImageFetch = success, transcode?: (source: string, output: string) => Promise<void>) {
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
  const deps = app as unknown as ApiRouterDeps;
  const router = transcode ? { ...deps, localImageService: new LocalImageService(app.db, () => {}, fetchImpl, transcode) } : deps;
  const api = (route: string, body?: unknown, method = body === undefined ? "GET" : "POST", modern = true) => {
    const url = new URL(route, "http://localhost");
    const headers = modern ? { "X-Alcor-Capabilities": "side_chat_v2" } : undefined;
    return handleApiRequest(new Request(url, { method, headers, body: JSON.stringify(body) }), url, url.searchParams.has("preview") ? router : deps);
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
  const spy = spyOn(http, "request").mockImplementation(((_options: http.RequestOptions, cb: (res: Readable) => void) => {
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

  test("recovers Markdown-mutated 9B tags, comma styles and echoed meta lines without touching ordinary links", () => {
    const leaked = "哥哥，你叫我来了？\n\n[![酒红色真丝睡裙在昏暗灯光下泛着光泽，她半跪在床边](style=night,dramatic)\n\n（系统会自动隐藏该标记并生成插图）";
    const filter = createInlineImageTagFilter();
    const streamed = [...leaked].map(c => filter.push(c)).join("");
    expect(streamed).not.toContain("style=night");
    expect(streamed).not.toContain("[![");
    expect(filter.finish(leaked)).toEqual({
      cleanContent: "哥哥，你叫我来了？",
      directives: [{ sceneZh: "酒红色真丝睡裙在昏暗灯光下泛着光泽，她半跪在床边", styleHint: "night" }],
    });

    const singleBracket = createInlineImageTagFilter();
    singleBracket.push("正文\n[IMG: 雨夜霓虹街角 | style=wai_dramatic,night]");
    expect(singleBracket.finish()).toEqual({
      cleanContent: "正文",
      directives: [{ sceneZh: "雨夜霓虹街角", styleHint: "wai_dramatic" }],
    });

    const fullWidth = createInlineImageTagFilter();
    fullWidth.push("正文\n【IMG：窗边晨光｜style=day】");
    expect(fullWidth.finish()).toEqual({
      cleanContent: "正文",
      directives: [{ sceneZh: "窗边晨光", styleHint: "day" }],
    });

    const normalMarkdown = createInlineImageTagFilter();
    normalMarkdown.push("看这张图 ![封面](https://example.com/a.png)、![网站标志](/assets/day)、![夜景图标](images/night) 和 [链接](url)");
    expect(normalMarkdown.finish()).toEqual({
      cleanContent: "看这张图 ![封面](https://example.com/a.png)、![网站标志](/assets/day)、![夜景图标](images/night) 和 [链接](url)",
      directives: [],
    });

    const explicitUnknownStyle = createInlineImageTagFilter();
    explicitUnknownStyle.push("正文\n![月色下靠窗站立的少女](style=cinematic)");
    expect(explicitUnknownStyle.finish()).toEqual({
      cleanContent: "正文",
      directives: [{ sceneZh: "月色下靠窗站立的少女" }],
    });

    const echoedCaption = "正文回复。\n[已配插图：浴室里赤足站立。]";
    const captionFilter = createInlineImageTagFilter();
    const captionStreamed = [...echoedCaption].map(c => captionFilter.push(c)).join("");
    expect(captionStreamed).not.toContain("已配插图");
    expect(captionFilter.finish(echoedCaption)).toEqual({
      cleanContent: "正文回复。",
      directives: [],
    });
  });
});

describe("local image boundaries", () => {
  test("only group casts of three or more get regional instructions", () => {
    const speaker = { name: "星", appearance: "银发蓝眼" };
    const others = [{ name: "辰", appearance: "短发" }, { name: "月", appearance: "长发" }];
    const messages = (mode: "chat_only" | "group_chat", otherPersonas = others) =>
      buildTranslationMessages({ mode, speaker, otherPersonas, sceneZh: scene });
    for (const small of [messages("chat_only"), messages("group_chat", others.slice(0, 1))]) {
      expect(small[0]!.content).not.toMatch(/zones|3 or 4|red dress|rain|handsome|masculine/i);
    }
    const group = messages("group_chat");
    expect(group[0]!.content).toContain('"zones": []');
    expect(group[1]!.content).toBe("Speaker: 星\nSpeakerAppearance: 银发蓝眼\nOtherCharacters: 辰(短发); 月(长发)\nScene: " + scene);
  });

  test("manual and director prompts avoid visual examples and reserve zones for large groups", () => {
    const speaker = { name: "星", appearance: "银发蓝眼" };
    const others = [{ name: "月" }, { name: "辰", appearance: "短发" }];
    for (const build of [buildTranslationMessages, buildDirectorTranslationMessages]) {
      for (const mode of ["group_chat", "chat_only"] as const) {
        for (const otherPersonas of [others, others.slice(0, 1)]) {
          const [system] = build({ mode, speaker, sceneZh: scene, otherPersonas, strictEnglishRetry: true });
          expect(system!.content).not.toMatch(/camera|wine-red hair|red dress|rain|handsome|hair color|eye color|paizuri|cowgirl position|doggystyle|missionary/i);
          expect(system!.content.includes('"zones": []')).toBe(mode === "group_chat" && otherPersonas.length === 2);
        }
      }
    }
    const [, user] = buildDirectorTranslationMessages({ mode: "group_chat", speaker, otherPersonas: others,
      sceneZh: scene, explicitDrawRequest: true, userMessage: "画出来" });
    expect(user!.content).toBe("Speaker: 星\nSpeakerAppearance: 银发蓝眼\nOtherCharacters: 月; 辰(短发)\nExplicitDrawRequest: true\nUserMessage: 画出来\nAssistantReply: " + scene);
  });

  test("removes live category prefixes, normalizes counts and filters unrequested equipment", () => {
    const raw = "1girl 1boy, hair color wine red, eye color amber, hairstyle loose low bun, fabric silk, pose kneeling, "
      + "expression smiling, setting indoor carpet, lighting warm, body proportions large bust, age mature adult, camera angle front-on, DSLR CAMERA";
    expect(sanitizeTags(raw, 2)).toBe("1girl, 1boy, wine red, amber, loose low bun, silk, kneeling, smiling, indoor carpet, warm, large bust, mature adult");
    expect(sanitizeTags("camera angle front-on, wine‑red hair", 1, "她拿着相机")).toBe("camera angle front-on, wine-red hair");
    expect(sanitizeTags("1girl, long legs, close up, floor, speech bubble, text", 1)).toBe("1girl, long legs, cowboy shot, floor");
    expect(sanitizeTags("1girl, amber eyes, close-up, smiling", 1)).toBe("1girl, amber eyes, close-up, smiling");
  });

  test("bathtub details survive bathroom hints in both regular and SnapRef prompts", () => {
    const previousLocation = extractLocationHint("她在浴缸里");
    expect(previousLocation).toBe("浴室浴缸");
    for (const [sceneZh, background, previous] of [
      ["她轻轻闭眼", "warm light", previousLocation],
      ["她轻轻闭眼", "dim bathroom", previousLocation],
      ["她在浴室的浴缸里轻轻闭眼", "dim bathroom", undefined],
    ] as const) {
      const plan = planImage(JSON.stringify({ people_count: 1, scene_zh: sceneZh, action: "eyes closed", background }),
        sceneZh, "auto", { previousLocation: previous });
      for (const prompt of [plan.tags, plan.snaprefPrompt]) {
        expect(prompt).toContain("bathtub");
        expect(prompt).toContain("warm bath water");
      }
    }
  });

  test("off-screen address stays portrait while visible interaction and male traits preserve two bodies", () => {
    const plan = (sceneZh: string, userMessage = "", tags = "1girl 1boy, dress") =>
      planImage(JSON.stringify({ people_count: 2, framing: "landscape", tags }), sceneZh, "auto", { expectedSolo: true, userMessage });
    expect(plan("哥哥，我坐在窗边。")).toMatchObject({ count: 1, tags: "1girl, dress", width: 832, height: 1216 });
    expect(plan("她跨坐在他腿上拥抱")).toMatchObject({ count: 2, tags: "1girl, 1boy, dress", width: 1024, height: 704 });
    expect(plan("窗边", "两人并肩")).toMatchObject({ count: 2 });
    expect(planImage(
      JSON.stringify({ people_count: 2, framing: "portrait", tags: "1girl, 1boy, pov, explicit, nsfw, fellatio, kneeling, long legs, close up" }),
      "她跪在浴缸边用嘴服侍", "auto", { expectedSolo: true },
    )).toMatchObject({ count: 2, width: 832, height: 1216 });
    expect(planImage(
      JSON.stringify({ people_count: 1, framing: "portrait", tags: ["1girl", "nude", "nipples", "bathroom"] }),
      "浴室里赤裸站立", "auto", { expectedSolo: true },
    ).tags).toBe("1girl, nude, nipples, bathroom, nsfw, explicit, uncensored");
    const explicitPlan = planDirectorImage(
      JSON.stringify({ should_draw: true, scene_zh: "她跪地仰头", style: "glossy", people_count: 1, framing: "portrait", tags: "1girl, kneeling, looking up" }),
      "我直接跪下来用嘴含住你的下身，湿漉漉的眼眸仰望着你", "auto", { expectedSolo: true, userMessage: "用嘴" },
    );
    expect(explicitPlan).toMatchObject({
      shouldDraw: true, width: 832, height: 1216, explicitSkinMode: true,
      tags: "1girl, 1boy, kneeling, looking up, fellatio, oral, deepthroat, penis in mouth, sucking, penis, pov, partial male presence, faceless male, nsfw, explicit, uncensored",
    });
    if (explicitPlan.shouldDraw) {
      const explicitGraph = buildImageWorkflow(explicitPlan, 7);
      const loraNames = Object.values(explicitGraph).filter(n => n.class_type === "LoraLoader").map(n => n.inputs.lora_name);
      expect(loraNames).toEqual(["illustrious_detailer.safetensors"]);
      expect(String(explicitGraph[7]!.inputs.text)).toContain("split screen, panel, multiple views, extra person, duplicate");
    }

    const slotPenetration = planDirectorImage(
      JSON.stringify({
        should_draw: true, scene_zh: "柳软软靠在浴缸边被按住进入，长发散开在水面", style: "glossy",
        people_count: 1, framing: "medium", male_presence: "partial_pov",
        clothing: "bathing suit, red dress, wet skin", action: "pressed against bathtub wall, fellatio, body curve, body angle, body shape, body detail",
        expression: "glowing, intense, blushing", background: "warm dim lighting",
      }),
      "我直接转过身，用身体顶住浴缸边缘，主动抬起腿陷进温热的水里，张开嘴，舌尖轻舔过下唇，眼神迷离而渴望，仰起头呻吟，狠狠地插进来", "auto",
      { expectedSolo: true, speakerAppearance: "成年成熟御姐，酒红松散低盘发、琥珀眼、眼下小痣，巨乳细腰细长腿", userMessage: "把你按在浴缸里，狠狠的插进去", stillNude: true },
    );
    expect(slotPenetration).toMatchObject({ shouldDraw: true, width: 832, height: 1216, explicitSkinMode: true, maturePortrait: true });
    if (slotPenetration.shouldDraw) {
      expect(slotPenetration.tags).toContain("mature female, tall adult woman, refined mature face, dark red hair, red hair, long hair, loose low bun, amber eyes, mole under eye, large breasts, narrow waist, long slender legs, blushing, half-closed eyes, hazy eyes, bedroom eyes, aroused, lustful, licking lips, tongue out");
      expect(slotPenetration.tags).toContain("sex, vaginal, vaginal penetration, penis inserted, thrusting");
      expect(slotPenetration.tags).toContain("bathtub, warm bath water, wet ceramic tiles, steam, bathroom");
      expect(slotPenetration.tags).toContain("partial male presence, faceless male");
      expect(slotPenetration.tags).not.toMatch(/\bfellatio\b|body shape|body detail|bathing suit|red dress|\bglowing\b|\bintense\b/);
      const slotGraph = buildImageWorkflow(slotPenetration, 99);
      expect(String(slotGraph[22]!.inputs.text)).toContain("refined mature face, dark red hair, red hair, long hair, loose low bun, amber eyes, mole under eye, blushing, half-closed eyes");
      expect(String(slotGraph[22]!.inputs.text)).not.toContain("bathtub");
      expect(slotGraph[21]!.inputs.positive).toEqual(["22", 0]);
    }
    expect(planDirectorImage(
      JSON.stringify({ should_draw: true, scene_zh: "咖啡馆窗边微笑", style: "day", people_count: 1, framing: "portrait", tags: "1girl, white sweater, latte, smiling" }),
      "午后阳光下我穿着白色毛衣在咖啡馆对你微笑", "auto", { expectedSolo: true, userMessage: "看看你在咖啡馆干嘛" },
    )).toMatchObject({ shouldDraw: true, explicitSkinMode: false, tags: "1girl, white sweater, latte, smiling" });
    for (const trait of ["short hair boy", "beard", "mustache", "suit man", "male focus"]) {
      expect(plan("窗边", "", "1girl, 1boy, " + trait).count).toBe(2);
    }
  });

  test("director parses decisions, normalizes styles and uses the bounded fallback scene", () => {
    expect(planDirectorImage('<think>{}</think>{"should_draw":false}', scene, "auto")).toEqual({ shouldDraw: false });
    for (const style of ["day", "night", "glossy", "dramatic", "raw", "auto", "invalid"]) {
      const raw = JSON.stringify({ should_draw: false, scene_zh: " ", style, people_count: 1, tags: "1girl" });
      expect(planDirectorImage(raw, "光".repeat(130), "wai", { explicitDrawRequest: true })).toMatchObject({
        shouldDraw: true, sceneZh: "光".repeat(120), style: ["auto", "invalid"].includes(style) ? "wai" : "wai_" + style,
      });
    }
  });

  test("count precedence, legacy counts, Han leakage and explicit maturity anchors", () => {
    const plan = (tags: string, speakerAppearance?: string) =>
      planImage(JSON.stringify({ people_count: 23, char_count: 4, tags }), "我在窗边", "auto", { expectedSolo: true, speakerAppearance });
    expect(plan("wine‑red hair, dress, 侧光")).toMatchObject({ count: 1, tags: "1girl, wine-red hair, dress", hadCjkLeakage: true });
    expect(plan("1girl, loli, child, smile", "成熟")).toMatchObject({
      tags: "1girl, mature female, tall adult woman, refined mature face, smile", hadCjkLeakage: false, maturePortrait: true,
    });
    expect(plan("smile", "御姐").tags).toBe("1girl, mature female, tall adult woman, refined mature face, smile");
    expect(plan("1girl, adult woman", "成年")).toMatchObject({ tags: "1girl, adult woman", maturePortrait: false });

    const hairAnchorPlan = plan(
      "1girl, adult, female, mature, long hair, low ponytail, small eye mole, large breasts, red, nude",
      "成年成熟御姐，酒红松散低盘发、琥珀眼、眼下小痣",
    );
    expect(hairAnchorPlan).toMatchObject({
      maturePortrait: true,
      tags: "1girl, amber eyes, mature female, tall adult woman, refined mature face, dark red hair, red hair, long hair, low ponytail, small eye mole, large breasts, nude, nsfw, explicit, uncensored",
    });
    const matureGraph = buildImageWorkflow(
      planImage(JSON.stringify({ people_count: 1, framing: "portrait", tags: "1girl, silk robe, wine-red hair, amber eyes" }), "室内丝绸家居服", "wai_glossy", {
        expectedSolo: true, speakerAppearance: "成年成熟御姐，酒红松散低盘发、琥珀眼",
      }),
      42,
    );
    expect(String(matureGraph[7]!.inputs.text)).toContain("childlike, loli, young girl, petite, baby face, chibi, oversized moe eyes");
    const matureLoras = Object.values(matureGraph).filter(n => n.class_type === "LoraLoader").map(n => [n.inputs.lora_name, n.inputs.strength_model]);
    expect(matureLoras).toEqual([
      ["moriimee_gothic_niji_il.safetensors", 0.2],
      ["s1_dramatic_lighting_il.safetensors", 0.34],
      ["illustrious_detailer.safetensors", 0.5],
    ]);

    const cutePlan = plan("1girl, twin tails, smile", "可爱少女，银发蓝眼");
    expect(cutePlan).toMatchObject({ maturePortrait: false, tags: "1girl, blue eyes, silver hair, twin tails, smile" });
    const cuteGraph = buildImageWorkflow(cutePlan, 42);
    expect(String(cuteGraph[7]!.inputs.text)).not.toContain("oversized moe eyes");
    expect(plan("male focus, skirt").tags).toBe("male focus, skirt");
    expect(plan("1girl, 1boy, solo")).toMatchObject({ count: 1, tags: "1girl" });
    expect(plan("3boys, alone").count).toBe(3);
    expect(plan("4girls").count).toBe(4);
    expect(planImage(JSON.stringify({ char_count: 1, tags: "1girl, smile" }), "她已成年", "auto"))
      .toMatchObject({ count: 1, tags: "1girl, mature female, smile" });
    expect(planImage(JSON.stringify({ ...translation, zones: ["1girl, 蓝眼", "1girl", "1girl"] }), scene, "auto"))
      .toMatchObject({ count: 3, hadCjkLeakage: true });
    for (const people_count of [-1, 1.5, "1"]) {
      expect(() => planImage(JSON.stringify({ people_count, tags: "1girl" }), scene, "auto")).toThrow();
    }
  });

  test("cold mDNS probes recover once while a failed IP probe is never repeated", async () => {
    const { app, calls } = fixture(async (url, init) => {
      if (calls.filter(c => c.path === new URL(url).pathname).length === 1) throw new Error("cold probe");
      return success(url, init);
    });
    app.localImageService.updateSettings({ comfyUrl: "http://studio.local:8188", promptLlmUrl: "http://127.0.0.1:8081" });
    expect(await app.localImageService.checkHealth()).toMatchObject({ comfy: { ok: true }, promptLlm: { ok: false } });
    expect(calls.map(c => c.path)).toEqual(["/api/system_stats", "/health", "/api/system_stats"]);
  });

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
      [1, "近景", "wai", 832, 1216, 3], [1, "白天", "wai_day", 768, 1344, 2],
      [2, "雨夜", "wai_night", 1024, 704, 3], [1, "丝绒", "wai_glossy", 832, 1216, 2],
      [1, "烛火", "wai_dramatic", 832, 1216, 2], [4, "四人", "wai_raw", 1344, 704, 0],
      [1, "全身", "wai", 768, 1344, 3], [1, "横构图", "wai", 1024, 704, 3],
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
        expect(graph["32"]?.inputs).toMatchObject({ positive: ["6", 0], steps: 10, seed: 49, denoise: count >= 3 ? 0.36 : 0.4 });
        if (count <= 2) {
          expect(graph["21"]?.inputs).toMatchObject({ image: ["33", 0], guide_size: 384, max_size: 768, steps: 10, denoise: 0.4 });
        } else {
          expect(graph["21"]).toBeUndefined();
        }
      }
    }

    const jiangYaoPlan = planDirectorImage(
      JSON.stringify({
        should_draw: true, scene_zh: "江瑶月夜靠落地窗持高跟远望", style: "day",
        people_count: 1, framing: "full_body", male_presence: "none",
        clothing: "black silk velvet lace high-slit dress, black high heel",
        action: "standing by window, holding high heel, gazing outside",
        expression: "calm, alluring smirk, half-lidded eyes",
        background: "moon bay mansion, large window, moonlight, night",
      }),
      "月夜落地窗边，江瑶穿着黑丝绒蕾丝高叉长裙看着窗外", "auto",
      { expectedSolo: true, speakerAppearance: "成年冻龄成熟高挑御姐，偏分及腰乌黑长卷发带暗紫挑光、狭长暗紫眼，巨乳细腰超长腿" },
    );
    expect(jiangYaoPlan).toMatchObject({ shouldDraw: true, style: "wai_night", maturePortrait: true });
    if (jiangYaoPlan.shouldDraw) {
      expect(jiangYaoPlan.tags).toContain("black hair, long hair, wavy hair, glossy wavy hair draped over one shoulder, swept bangs, hair between eyes, side-parted swept bangs, purple eyes, narrow alluring eyes, long dark eyelashes");
      expect(jiangYaoPlan.tags).toContain("modern luxury apartment interior");
      expect(jiangYaoPlan.tags).not.toContain("moon bay mansion");
      const graph = buildImageWorkflow(jiangYaoPlan, 77);
      expect(String(graph["6"]!.inputs.text)).toContain("refined Japanese anime art style");
      expect(String(graph["6"]!.inputs.text)).toContain("high-budget Japanese visual novel CG");
      expect(graph["32"]).toBeDefined();
      expect(graph["21"]?.inputs.image).toEqual(["33", 0]);
      expect(graph["9"]?.inputs.images).toEqual(["21", 0]);
    }

    const linShuPlan = planImage(
      JSON.stringify({ people_count: 1, framing: "medium", clothing: "ivory knit dress", action: "smiling", expression: "gentle smile", background: "living room" }),
      "林舒端茶微笑", "auto",
      { expectedSolo: true, speakerAppearance: "成年冻龄温润高挑御姐，偏分及腰深栗茶棕长直发、含水暖琥珀桃花眼，高挑丰腴巨乳细腰大长腿" },
    );
    expect(linShuPlan.tags).toContain("brown hair, long straight hair, swept bangs, hair between eyes, side-parted swept bangs, amber eyes");

    const wenNingPlan = planImage(
      JSON.stringify({ people_count: 1, framing: "medium", clothing: "black sleeveless turtleneck", action: "holding notebook", expression: "calm smirk", background: "corridor" }),
      "温宁推眼镜", "auto",
      { expectedSolo: true, speakerAppearance: "成年娇小纤细高智学霸美人，深午夜蓝低侧马尾、窄细金丝半框眼镜、锐利冰蓝眼与眼下小痣，小荷才露尖尖角的精致小巧微隆胸型与极细腰线" },
    );
    expect(wenNingPlan.tags).toContain("dark blue hair, blue hair, low ponytail, blue eyes, glasses, semi-rimless eyewear, mole under eye, small breasts");

    const jiangLiPlan = planImage(
      JSON.stringify({ people_count: 1, framing: "medium", clothing: "white satin mini dress", action: "holding champagne", expression: "smirk", background: "hallway" }),
      "江梨端着香槟", "auto",
      { expectedSolo: true, speakerAppearance: "成年娇小丰满甜辣千金，半扎香槟金长卷发配黑丝带、锐利绯红猫眼，娇小身型配极饱满爆乳细腰与丰腴肉感大腿" },
    );
    expect(jiangLiPlan.tags).toContain("blonde hair, long hair, wavy hair, glossy wavy hair draped over one shoulder, half updo, red eyes, black ribbon, large breasts, busty, deep cleavage, voluptuous hourglass, narrow waist, curvy hips, thick thighs, plump thighs");

    // 2-person group Shuraba: automatic 2-zone split, height-contrast Y-offset, outfit de-bleed, and eye-line guard
    const shurabaPlan = planDirectorImage(
      JSON.stringify({
        should_draw: true,
        scene_zh: "深夜门缝推开，江瑶冷眼看着门后惊慌的江梨",
        style: "night",
        people_count: 2,
        framing: "landscape",
        male_presence: "none",
        clothing: "black velvet dress, white lace mini dress",
        action: "pushing half-open wooden door, confronting across doorway",
        expression: "cold glare, startled gasping, looking at viewer",
        background: "dimly lit luxury apartment hallway, warm lamp light",
      }),
      "深夜推开门撞破江梨站在门后整理裙摆，江瑶居高临下冷笑审视", "auto",
      {
        expectedSolo: false,
        mode: "group_chat",
        speakerName: "江梨",
        speakerAppearance: "成年娇小丰满甜辣千金，半扎香槟金长卷发配黑丝带、锐利绯红猫眼，娇小身型配极饱满爆乳细腰与丰腴肉感大腿，白色露背丝绸蕾丝束腰短裙配黑蕾丝吊带过膝袜与黑细带高跟",
        otherPersonas: [
          { name: "江瑶", appearance: "成年冻龄成熟高挑御姐，偏分及腰乌黑长卷发带暗紫挑光、狭长暗紫眼，巨乳细腰超长腿，黑丝绒蕾丝高叉长裙与黑细带高跟最适合她" },
        ],
      },
    );
    expect(shurabaPlan).toMatchObject({ shouldDraw: true, width: 1280, height: 832, scale: 1.35, maturePortrait: true, avoidViewerGaze: true });
    if (shurabaPlan.shouldDraw) {
      expect(shurabaPlan.regionSpecs).toHaveLength(2);
      // Tall persona (江瑶) auto-placed on left at y=0, petite persona (江梨) shifted down on right at y=144
      expect(shurabaPlan.regionSpecs[0]).toMatchObject({ x: 0, y: 0, width: 688, height: 832, strength: 0.85 });
      expect(shurabaPlan.regionSpecs[1]).toMatchObject({ x: 592, y: 144, width: 688, height: 688, strength: 0.85 });
      expect(shurabaPlan.regionSpecs[0]!.prompt).toContain("(black hair:1.15)");
      expect(shurabaPlan.regionSpecs[0]!.prompt).toContain("(purple eyes:1.25)");
      expect(shurabaPlan.regionSpecs[0]!.prompt).toContain("(black velvet high-slit dress:1.15)");
      expect(shurabaPlan.regionSpecs[0]!.prompt).toContain("looking right");
      expect(shurabaPlan.regionSpecs[1]!.prompt).toContain("(blonde hair:1.15)");
      expect(shurabaPlan.regionSpecs[1]!.prompt).toContain("(red eyes:1.25)");
      expect(shurabaPlan.regionSpecs[1]!.prompt).toContain("(large breasts:1.12)");
      expect(shurabaPlan.regionSpecs[1]!.prompt).toContain("(white satin lace corset mini dress:1.2)");
      expect(shurabaPlan.regionSpecs[1]!.prompt).toContain("looking left");
      expect(shurabaPlan.tags).toContain("2girls");
      expect(shurabaPlan.tags).toContain("height difference");
      expect(shurabaPlan.tags).not.toContain("looking at viewer");
      expect(shurabaPlan.tags).not.toContain("black velvet dress");
      const shurabaGraph = buildImageWorkflow(shurabaPlan, 9941);
      expect(shurabaGraph["100"]?.inputs).toMatchObject({ x: 0, y: 0, width: 1280, height: 832, strength: 0.62 });
      expect(shurabaGraph["102"]?.inputs).toMatchObject({ x: 0, y: 0, width: 688, height: 832, strength: 0.85 });
      expect(shurabaGraph["105"]?.inputs).toMatchObject({ x: 592, y: 144, width: 688, height: 688, strength: 0.85 });
      expect(shurabaGraph["32"]?.inputs).toMatchObject({ denoise: 0.33 });
      expect(shurabaGraph["21"]?.inputs).toMatchObject({ denoise: 0.28 });
      expect(String(shurabaGraph["7"]!.inputs.text)).toContain("looking at viewer, eye contact with viewer");
      expect(String(shurabaGraph["7"]!.inputs.text)).toContain("1girl, solo, 3girls, crowd");
    }
  });
});

const prose = "我靠在窗边，抬起手，银色长发在灯光下微微晃动。";
const draw = { should_draw: true, scene_zh: "星倚窗抬手", style: "night", people_count: 1,
  framing: "portrait", tags: "1girl, silver hair, blue eyes, window, waving, indoors" };
const decision = (value: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
const directorFetch: ImageFetch = async (url, init) => url.endsWith("/v1/chat/completions") ? decision(draw) : success(url, init);

describe("post-turn visual director", () => {
  test("pure prose commits before the decision, then pending → ready → text projection", async () => {
    const { app, calls, create, events } = fixture(directorFetch);
    const llm = model([prose]);
    const sessionId = create();
    const send = (content: string) => app.runtime.sendMessage({ sessionId, content }).completion;
    const { assistantMessage } = await send("继续讲讲");
    expect(assistantMessage.content).toBe(prose);
    expect(assistantMessage.metadata.generatedImages).toBeUndefined();
    await app.localImageService.whenIdle();
    expect(llm[0]).not.toMatch(/自动配图格式|\[\[IMG:/);
    expect(calls.map(c => c.path)).toEqual(["/v1/chat/completions", "/api/prompt", "/api/history/job", "/api/view"]);
    const request = JSON.parse(calls[0]!.body);
    expect(request).toMatchObject({ temperature: 0.15, max_tokens: 480, stream: false });
    expect(request.messages[0].content).toContain("should_draw");
    expect(request.messages[1].content).toBe("Speaker: 星\nSpeakerAppearance: 银发蓝眼\nUserMessage: 继续讲讲\nAssistantReply: " + prose);
    expect(events.filter(e => e.type === "message.completed" || e.type === "message.updated")
      .map(e => e.message.metadata.generatedImages?.[0]?.status)).toEqual([undefined, "pending", "ready"]);
    const image = app.db.getMessage(assistantMessage.id)!.metadata.generatedImages![0]!;
    expect(image).toMatchObject({ status: "ready", sceneZh: draw.scene_zh, style: "wai_night" });
    expect(app.localImageService.readSessionImage(sessionId, image.id)).toEqual(png);
    app.sideChats.patchSideChat(sessionId, { illustrationMode: "off" });
    await send("然后呢");
    expect(llm[1]).not.toContain("[已配插图：");
    app.sideChats.patchSideChat(sessionId, { illustrationMode: "model" });
    await send("接着看看");
    await app.localImageService.whenIdle();
    const secondEval = calls.filter(c => c.path === "/v1/chat/completions").at(-1)!;
    expect(JSON.parse(secondEval.body).messages[1].content).not.toContain("PreviousScene:");
    expect(JSON.parse(secondEval.body).messages[1].content).not.toContain(draw.scene_zh);
  });

  test("a pending director render is not projected into the next turn", async () => {
    const rendering = Promise.withResolvers<void>();
    const held = Promise.withResolvers<Response>();
    const { app, create } = fixture(async (url, init) => {
      if (!url.endsWith("/api/prompt")) return directorFetch(url, init);
      rendering.resolve();
      return held.promise;
    });
    const sessionId = create();
    const llm = model([prose]);
    const send = (content: string) => app.runtime.sendMessage({ sessionId, content }).completion;
    const { assistantMessage } = await send("继续讲讲");
    await rendering.promise;
    expect(app.db.getMessage(assistantMessage.id)?.metadata.generatedImages?.[0]?.status).toBe("pending");
    await send("先别画图了");
    expect(llm[1]).not.toContain("[已配插图：");
    held.resolve(Response.json({ prompt_id: "job" }));
    await app.localImageService.whenIdle();
  });

  test.each([["你好", 0], [prose, 1]] as const)("no card or render on skipped reply %s", async (reply, expectedCalls) => {
    const { app, calls, events, create } = fixture(async () => decision({ should_draw: false }));
    model([reply]);
    const { assistantMessage } = await app.runtime.sendMessage({ sessionId: create(), content: "继续讲讲" }).completion;
    await app.localImageService.whenIdle();
    expect(calls.map(c => c.path)).toEqual(Array(expectedCalls).fill("/v1/chat/completions"));
    expect(app.db.getMessage(assistantMessage.id)?.metadata.generatedImages).toBeUndefined();
    expect(events.filter(e => e.type === "message.updated")).toHaveLength(0);
  });

  test("pause persists across neutral turns until the latest explicit request", async () => {
    const { app, create, calls } = fixture(directorFetch);
    model([prose]);
    const sessionId = create();
    for (const content of ["先别画图了", "继续讲讲", "画出来看看"]) {
      await app.runtime.sendMessage({ sessionId, content }).completion;
      await app.localImageService.whenIdle();
      if (content !== "画出来看看") expect(calls).toHaveLength(0);
    }
    expect(calls[0]!.body).toContain("ExplicitDrawRequest: true");
    expect(calls.filter(c => c.path === "/api/prompt")).toHaveLength(1);
  });

  test("offline director only reports an error for an explicit request", async () => {
    const { app, create, calls, events } = fixture(async () => { throw new Error("offline"); });
    model([prose]);
    const sessionId = create();
    for (const content of ["继续讲讲", "画出来看看"]) {
      const { assistantMessage } = await app.runtime.sendMessage({ sessionId, content }).completion;
      await app.localImageService.whenIdle();
      const msg = app.db.getMessage(assistantMessage.id)!;
      expect(msg.status).toBe("committed");
      if (content === "继续讲讲") expect(msg.metadata.generatedImages).toBeUndefined();
      else expect(msg.metadata.generatedImages?.[0]).toMatchObject({ status: "error", error: "配图评估失败" });
    }
    expect(events.filter(e => e.type === "message.updated")).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  test.each(["1girl, 侧光", "camera angle front-on"])("director retries a weak translation only once for %s", async tags => {
    const { app, create, calls } = fixture(async (url, init) => calls.length === 1
      ? decision({ ...draw, tags }) : directorFetch(url, init));
    model(["好"]);
    await app.runtime.sendMessage({ sessionId: create(), content: "画出来看看" }).completion;
    await app.localImageService.whenIdle();
    expect(calls.map(c => c.path)).toEqual(["/v1/chat/completions", "/v1/chat/completions", "/api/prompt", "/api/history/job", "/api/view"]);
    expect(JSON.parse(calls[1]!.body).temperature).toBe(0.1);
    expect(calls[1]!.body).toContain("previous output");
    expect(calls[2]!.body).toContain(draw.tags);
  });

  test("rejects sensitive director inputs and output without publishing metadata", async () => {
    const { app, calls, events, create, member } = fixture(async () => decision({ ...draw, scene_zh: secret }));
    const sessionId = create();
    const msg = app.db.insertMessage({ sessionId, role: "assistant", content: prose, status: "committed" });
    const input = { sessionId, messageId: msg.id, explicitDrawRequest: true, userMessage: "画出来", assistantReply: prose, personas: [member] };
    for (const patch of [{ userMessage: secret }, { assistantReply: secret }, { personas: [{ ...member, appearance: secret }] }]) {
      expect(() => app.localImageService.evaluateAndIllustrate({ ...input, ...patch })).toThrow();
    }
    expect(calls).toHaveLength(0);
    app.localImageService.evaluateAndIllustrate(input);
    await app.localImageService.whenIdle();
    expect(calls).toHaveLength(1);
    expect(events.filter(e => e.type === "message.updated")).toHaveLength(0);
    expect(app.db.getMessage(msg.id)?.metadata.generatedImages).toBeUndefined();
  });

  test.each(["cancel", "delete", "forget", "supersede"])("%s during evaluation cannot publish or write a late image", async action => {
    const held = Promise.withResolvers<Response>();
    const entered = Promise.withResolvers<AbortSignal>();
    const { app, dir, events, calls, create } = fixture(async (_, init) => { entered.resolve(init.signal!); return held.promise; });
    model([prose]);
    const sessionId = create();
    const { assistantMessage } = await app.runtime.sendMessage({ sessionId, content: "画出来" }).completion;
    const signal = await entered.promise;
    if (action === "cancel") app.localImageService.cancelSession(sessionId);
    if (action === "delete") await app.sideChats.deleteSideChat(sessionId);
    if (action === "forget") app.forgetAndBackup.forget({ sourceRef: "message:" + assistantMessage.id });
    if (action === "supersede") app.runtime.notifyMessagesSupersededSync(sessionId, [assistantMessage.id]);
    held.resolve(decision(draw));
    await app.localImageService.whenIdle();
    expect(signal.aborted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(events.filter(e => e.type === "message.updated")).toHaveLength(0);
    expect(app.db.getMessage(assistantMessage.id)?.metadata.generatedImages).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "side_chat_images", sessionId))).toBe(false);
  });

  test("group relay reserves the explicit draw budget while the director is still evaluating", async () => {
    const held = Promise.withResolvers<Response>();
    const { app, calls, direct, member } = fixture(async (url, init) => url.endsWith("/v1/chat/completions") ? held.promise : success(url, init));
    const llm = model([prose]);
    const peer = app.sideChats.personas.save({ name: "辰", content: "Y" });
    app.localImageService.updateSettings({ enabled: true, maxPerTurn: 1 });
    const { sessionId } = app.sideChats.createSideChat({ privacyMode: direct.privacyMode, presetId: direct.presetId,
      mode: "group_chat", illustrationMode: "model", participantPersonaIds: [member.id, peer.id],
      directorMode: "deterministic", maxAutoReplies: 3 });
    const relay = app.runtime.groups.submitUserTurn({ sessionId, content: "画出来看看" });
    if ("deduplicated" in relay) throw new Error("Unexpected replay.");
    const result = await relay.completion;
    expect(result.assistantMessages).toHaveLength(3);
    for (const body of llm) expect(body).not.toMatch(/自动配图格式|\[\[IMG:/);
    held.resolve(decision(draw));
    await app.localImageService.whenIdle();
    expect(calls.filter(c => c.path === "/v1/chat/completions")).toHaveLength(1);
    expect(calls.filter(c => c.path === "/api/prompt")).toHaveLength(1);
  });
});

describe("local_only image pipeline", () => {
  test("automatic and manual first-person scenes bind the speaker without leaking templates or persona body", async () => {
    const { app, api, create, calls } = fixture();
    const dialogue = "你终于来了，我正站在窗边。";
    const llm = model([dialogue, "\n[[IMG: 我站在窗边 | style=auto]]"]);
    const sessionId = create();
    const { assistantMessage } = await app.runtime.sendMessage({ sessionId, content: "画我看到的画面" }).completion;
    await app.localImageService.whenIdle();
    expect(llm[0]).not.toMatch(/在场人物外貌|自动配图格式|\[\[IMG:/);
    expect(llm[0]).toContain("仅输出文本，不调用工具。");
    expect(llm[0]).not.toMatch(/酒红|琥珀/);
    expect(JSON.parse(llm[0]!)).toMatchObject({
      temperature: 0.85, top_p: 0.90, min_p: 0.05,
    });
    expect(JSON.parse(llm[0]!).presence_penalty).toBeUndefined();
    expect(JSON.parse(llm[0]!).xtc_probability).toBeUndefined();
    const msg = app.db.insertMessage({ sessionId, role: "assistant", content: dialogue, status: "committed" });
    expect((await api(`/api/side-chats/${sessionId}/messages/${msg.id}/illustrate`, {})).status).toBe(202);
    await app.localImageService.whenIdle();
    expect(assistantMessage.metadata.generatedImages).toHaveLength(1);
    const requests = calls.filter(c => c.path === "/v1/chat/completions").map(c => JSON.parse(c.body));
    expect(requests).toHaveLength(2);
    for (const [i, request] of requests.entries()) {
      expect(request).toMatchObject({ temperature: 0.2, top_p: 0.9, frequency_penalty: 0.4, presence_penalty: 0.25, max_tokens: 440, stream: false });
      const [system, user] = request.messages;
      expect(system.content).toContain("people_count");
      expect(system.content).not.toMatch(/zones|3 or 4|char_count/);
      expect(user.content).toBe("Speaker: 星\nSpeakerAppearance: 银发蓝眼\nScene: " + (i ? dialogue : "我站在窗边"));
    }
  });

  test("manual group redraw uses the recorded relay speaker and only the other cards' appearances", async () => {
    const { app, api, member, direct, calls } = fixture();
    const peer = app.sideChats.personas.save({ name: "辰", content: "PRIVATE_BODY", appearance: "短发" });
    const third = app.sideChats.personas.save({ name: "月", content: "OTHER_BODY", appearance: "长发" });
    const { sessionId } = app.sideChats.createSideChat({
      privacyMode: direct.privacyMode, presetId: direct.presetId, mode: "group_chat",
      participantPersonaIds: [member.id, peer.id, third.id], directorMode: "deterministic",
    });
    app.localImageService.updateSettings({ enabled: true });
    const groupRelay = { relayId: "relay", speakerPersonaId: peer.id, batonIndex: 0, maxBatons: 1, isBudgetLastBaton: true };
    const msg = app.db.insertMessage({ sessionId, role: "assistant", content: scene, status: "committed", metadata: { groupRelay } });
    expect((await api(`/api/side-chats/${sessionId}/messages/${msg.id}/illustrate`, {})).status).toBe(202);
    await app.localImageService.whenIdle();
    const [system, user] = JSON.parse(calls[0]!.body).messages;
    expect(system.content).toContain('"zones": []');
    expect(user.content).toBe("Speaker: 辰\nSpeakerAppearance: 短发\nOtherCharacters: 星(银发蓝眼); 月(长发)\nScene: " + scene);
  });

  test.each([
    "1girl, longhair, red dress, silk, lace,跪, 地毯, 室内, 暖光, 侧光, 中景",
    "1girl, longhair, red dress, silk, lace",
    "1girl, longhair, red dress, silk, lace, indoors, 侧光",
    "室内，侧光",
  ])("retries exactly once and renders the corrected speaker traits for %s", async first => {
    const clean = "1girl, silver hair, blue eyes, kneeling, carpet, indoors, side light";
    let attempts = 0;
    const { app, calls, create } = fixture(async (url, init) => {
      if (!url.endsWith("/v1/chat/completions")) return success(url, init);
      const tags = ++attempts === 1 ? first : clean;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ people_count: 1, tags }) } }] });
    });
    model(["正文\n[[IMG: 我跪在地毯上 | style=auto]]"]);
    const sessionId = create();
    await app.runtime.sendMessage({ sessionId, content: "请画" }).completion;
    await app.localImageService.whenIdle();
    expect(attempts).toBe(2);
    const retry = JSON.parse(calls[1]!.body);
    expect(retry.temperature).toBe(0.1);
    expect(retry.messages[0].content).toContain("previous output");
    expect(retry.messages[1]).toEqual(JSON.parse(calls[0]!.body).messages[1]);
    expect(calls.filter(c => c.path === "/api/prompt")).toHaveLength(1);
    const positive = JSON.parse(calls[2]!.body).prompt["6"].inputs.text;
    expect(positive).toContain(clean);
    expect(positive).not.toMatch(/red dress|\p{Script=Han}/u);
  });

  test("failed or poorer refinements preserve the first valid translation", async () => {
    const original = "1girl, silver hair, blue eyes";
    const replies = [original, secret, original, "1girl", original, "1girl, silver hair, blue eyes, smile, 侧光", "室内", "侧光"];
    const { app, api, calls, create } = fixture(async (url, init) => {
      if (!url.endsWith("/v1/chat/completions")) return success(url, init);
      const content = JSON.stringify({ people_count: 1, tags: replies.shift() });
      return Response.json({ choices: [{ message: { content } }] });
    });
    const sessionId = create();
    const msg = app.db.insertMessage({ sessionId, role: "assistant", content: "我在窗边", status: "committed" });
    for (let i = 0; i < 4; i++) {
      expect((await api(`/api/side-chats/${sessionId}/messages/${msg.id}/illustrate`, {})).status).toBe(202);
      await app.localImageService.whenIdle();
    }
    expect(replies).toHaveLength(0);
    expect(app.db.getMessage(msg.id)?.metadata.generatedImages?.map(img => img.status)).toEqual(["ready", "ready", "ready", "error"]);
    const renders = calls.filter(c => c.path === "/api/prompt");
    expect(renders).toHaveLength(3);
    for (const render of renders) {
      expect(render.body).toContain(original);
      expect(render.body).not.toContain(secret);
    }
  });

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
    expect(image).toMatchObject({ status: "ready", style: "wai_night", sceneZh: scene, tags: "3girls, smile, window, waving, indoors, side light",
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
    expect(graph["3"].inputs).toMatchObject({ positive: ["109", 0], steps: 22 });
    expect(graph["32"].inputs).toMatchObject({ positive: ["6", 0], denoise: 0.36, steps: 10 });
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
    expect(llm[0]).not.toContain("[[IMG:");
    expect(llm[1]).not.toContain("[[IMG:");
    expect(llm[1]).not.toContain("[已配插图：");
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
    const peer = app.sideChats.personas.save({ name: "辰", content: "Y", appearance: "短发" });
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
      expect(llm).toHaveLength(3);
      for (const body of llm.splice(0)) expect(body).not.toMatch(/自动配图格式|\[\[IMG:/);
      expect(result.assistantMessages.map(m => !!m.metadata.generatedImages)).toEqual([...permitted]);
      expect(result.assistantMessages.every(m => m.content === "正文")).toBe(true);
      const speakers = result.assistantMessages.filter(m => m.metadata.generatedImages).map(m => m.metadata.speakerPersonaId);
      const prompts = calls.filter(c => c.path === "/v1/chat/completions").map(c => JSON.parse(c.body).messages[1].content);
      expect(prompts).toEqual(speakers.map(id => (id === member.id
        ? "Speaker: 星\nSpeakerAppearance: 银发蓝眼\nOtherCharacters: 辰(短发)"
        : "Speaker: 辰\nSpeakerAppearance: 短发\nOtherCharacters: 星(银发蓝眼)") + "\nScene: " + scene));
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

  test("preview generation is shared, rejects escapes, falls back safely and never revives a purged PNG", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let attempts = 0;
    const { app, api, create, dir } = fixture(success, async (_, tmp) => {
      attempts++;
      fs.writeFileSync(tmp, attempts === 1 ? png : jpeg);
      if (attempts === 1) throw new Error("unsupported");
      if (attempts === 3) {
        started.resolve();
        await release.promise;
      }
    });
    const sessionId = create();
    const folder = path.join(dir, "side_chat_images", sessionId);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const source = path.join(folder, "x.png");
    const target = path.join(folder, "x.preview.jpg");
    const route = "/api/side-chats/" + sessionId + "/images/x?preview=1";
    fs.writeFileSync(source, png);
    expect(await app.localImageService.readSessionImagePreview(sessionId, "../escape")).toBeNull();
    fs.symlinkSync(source, target);
    expect((await api(route)).status).toBe(404);
    fs.unlinkSync(target);
    const fallback = await api(route);
    expect(fallback.status).toBe(200);
    expect(fallback.headers.get("Content-Type")).toBe("image/png");
    expect(Buffer.from(await fallback.arrayBuffer())).toEqual(png);
    expect(fs.readdirSync(folder)).toEqual(["x.png"]);
    expect((await api(route)).status).toBe(200);
    fs.utimesSync(target, new Date(0), new Date(0));
    const first = api(route);
    await started.promise;
    const second = api(route);
    fs.unlinkSync(source);
    fs.unlinkSync(target);
    release.resolve();
    expect((await first).status).toBe(404);
    expect((await second).status).toBe(404);
    expect(attempts).toBe(3);
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  test("review hardening: local_paths/sync guards, zero local_only HTTP traces, supersede cleanup, and speaker tail filter", async () => {
    let conversions = 0;
    const { app, api, dir, events, create } = fixture(success, async (_, tmp) => {
      conversions++;
      fs.writeFileSync(tmp, jpeg);
    });
    // 1. Storage isolation guards
    expect(SYNC_DOMAIN_POLICY.side_chat_images).toBe("device_local_only");
    const { resolveReadablePath } = createLocalPaths({ homeDir: dir });
    expect(() => resolveReadablePath("side_chat_images/s1/img.png")).toThrow("Access denied");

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
    for (const img of [keepImg, dropImg, keepImg]) {
      const preview = await api(img.imageUrl + "?preview=1");
      expect(preview.status).toBe(200);
      expect(preview.headers.get("Content-Type")).toBe("image/jpeg");
      expect(preview.headers.get("Cache-Control")).toBe("private, max-age=3600");
      expect(preview.headers.get("Vary")).toBe("Authorization");
      expect(preview.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(Buffer.from(await preview.arrayBuffer())).toEqual(jpeg);
    }
    expect(conversions).toBe(2);
    expect(Buffer.from(await (await api(keepImg.imageUrl!)).arrayBuffer())).toEqual(png);
    expect((await api(keepImg.imageUrl + "_missing?preview=1")).status).toBe(404);
    expect(countTraceRuns()).toBe(tracesBefore);

    const folder = path.join(dir, "side_chat_images", sessionId);
    expect(fs.existsSync(path.join(folder, keepImg.id + ".png"))).toBe(true);
    expect(fs.existsSync(path.join(folder, dropImg.id + ".png"))).toBe(true);
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(folder, dropImg.id + ".preview.jpg")).mode & 0o777).toBe(0o600);
    app.runtime.notifyMessagesSupersededSync(sessionId, [dropMsg.id]);
    expect(fs.existsSync(path.join(folder, keepImg.id + ".png"))).toBe(true);
    expect(fs.existsSync(path.join(folder, dropImg.id + ".png"))).toBe(false);
    expect(fs.existsSync(path.join(folder, keepImg.id + ".preview.jpg"))).toBe(true);
    expect(fs.existsSync(path.join(folder, dropImg.id + ".preview.jpg"))).toBe(false);
    expect(app.db.getMessage(dropMsg.id)?.metadata.generatedImages).toBeUndefined();

    // 3. Short reply ending with partial '[' never flashes self speaker prefix in tail delta
    model(["星：["]);
    events.length = 0;
    const { assistantMessage } = await app.runtime.sendMessage({ sessionId, content: "简短回我" }).completion;
    expect(assistantMessage.content).toBe("[");
    expect(events.filter(e => e.type === "message.delta").map(e => e.delta).join("")).toBe("[");
    await app.sideChats.deleteSideChat(sessionId);
    expect(fs.existsSync(folder)).toBe(false);
  });

  test("Anima Uncle AI + SnapRef v3 upload/cache, LoRA presets, solo exhibition 1boy guard, empty-action retry, and WAI→Anima redraw upgrade", async () => {
    // 0. 4B Chinese curly quotes around scene_zh parse cleanly instead of throwing
    const curlyParsed = planDirectorImage(
      '{"should_draw": true, "style": "glossy", "people_count": 1, "framing": "full_body", "male_presence": "none", "clothing": "nude", "action": "spread legs", "expression": "smirk", "background": "sofa", "scene_en": "She lounges on the sofa.", "scene_zh": “她靠在沙发上微笑。”}',
      "她靠在沙发上微笑", "anima_uncle_ai", { expectedSolo: true },
    );
    expect(curlyParsed).toMatchObject({ shouldDraw: true, sceneZh: "她靠在沙发上微笑。", style: "anima_uncle_ai" });

    // 1. Solo self-display exhibition ("自己扒开给我看") never leaks bare 1boy and upgrades medium→full body
    const soloExhib = planDirectorImage(
      JSON.stringify({
        should_draw: true, style: "glossy", people_count: 2, framing: "medium", male_presence: "partial_pov",
        clothing: "nude", action: "sitting on sofa", expression: "aroused, flushed face",
        background: "luxury living room, velvet sofa, warm lamp light",
        scene_en: '"She leans back on the velvet sofa spreading her legs wide toward the viewer."',
        scene_zh: "柳软软坐在丝绒沙发上叉开双腿自己扒开给男主看",
      }),
      "我叉开双腿坐在沙发上，指尖将穴口撑开、拨开，银质戒尺半埋在里面，让你看个够",
      "anima_uncle_ai",
      { expectedSolo: true, userMessage: "自己扒开给我看", speakerAppearance: "成年成熟御姐，酒红松散低盘发、琥珀眼、眼下小痣，巨乳细腰细长腿", stillNude: true },
    );
    expect(soloExhib).toMatchObject({ shouldDraw: true, count: 1, style: "anima_uncle_ai", isPartialMale: false, explicitSkinMode: true, width: 832, height: 1216 });
    if (soloExhib.shouldDraw) {
      expect(soloExhib.sceneEn).toBe("She leans back on the velvet sofa spreading her legs wide toward the viewer.");
      expect(soloExhib.tags).not.toContain("1boy");
      expect(soloExhib.tags).not.toContain("cowboy shot");
      expect(soloExhib.tags).toContain("full body");
      expect(soloExhib.tags).toContain("spread legs");
      expect(soloExhib.tags).toContain("spread pussy");
      expect(soloExhib.tags).toContain("object insertion");
      expect(soloExhib.sceneEn).toContain("velvet sofa");

      // Base Uncle AI workflow (no SnapRef image)
      const baseGraph = buildImageWorkflow(soloExhib, 101);
      expect(baseGraph["1"]?.inputs).toMatchObject({ unet_name: "anima-base-v1.0.safetensors" });
      expect(baseGraph["2"]?.inputs).toMatchObject({ clip_name: "qwen_3_06b_base.safetensors", type: "stable_diffusion" });
      expect(baseGraph["3"]?.inputs).toMatchObject({ vae_name: "qwen_image_vae.safetensors" });
      expect(baseGraph["4"]?.inputs).toMatchObject({ steps: 20, cfg: 4.5, sampler_name: "er_sde" });
      expect(Object.values(baseGraph).filter(n => n.class_type === "LoraLoader").map(n => n.inputs.lora_name))
        .toEqual(["anima\\AIIlustOjisanAlt_AnimaB_v01-1.safetensors", "anima\\anima-highres-aesthetic-boost.safetensors"]);
      expect(String(baseGraph["6"]?.inputs.text)).toContain("@411llust0j1s4nalt");
      expect(String(baseGraph["6"]?.inputs.text)).toContain("Single continuous scene.");
      expect(baseGraph["9"]?.class_type).toBe("SaveImage");

      // SnapRef v3 Turbo fast workflow (stacks Uncle AI + Highres Boost LoRAs + SnapRef Character mode, explicit fidelity=0.70)
      const snapGraph = buildImageWorkflow(soloExhib, 102, { snaprefImage: "pa_ref_test.png" });
      expect(snapGraph["1"]?.inputs).toMatchObject({ unet_name: "anima-turbo-v1.2b.safetensors" });
      expect(snapGraph["20"]?.class_type).toBe("SnapRefSimple");
      expect(snapGraph["20"]?.inputs).toMatchObject({
        adapter: "snapref_v3.safetensors", reference: "pa_ref_test.png", mode: "Character", strength: 0.85, fidelity: 0.7,
      });
      expect(snapGraph["4"]?.inputs).toMatchObject({ steps: 10, cfg: 1.0, sampler_name: "euler" });
      expect(Object.values(snapGraph).filter(n => n.class_type === "LoraLoader").map(n => n.inputs.lora_name))
        .toEqual(["anima\\AIIlustOjisanAlt_AnimaB_v01-1.safetensors", "anima\\anima-highres-aesthetic-boost.safetensors"]);
      expect(String(snapGraph["6"]?.inputs.text)).toContain("@411llust0j1s4nalt");
      expect(String(snapGraph["6"]?.inputs.text)).not.toContain("dark red hair");
      expect(String(snapGraph["6"]?.inputs.text)).toContain("completely nude");
      expect(snapGraph["9"]?.class_type).toBe("SaveImage");
    }

    // 1b. Ordinary walking/chatting turn strips hallucinated partial_pov, phone, sunlit outdoor garden, and excited smile, while keeping mature identity anchors in SnapRef prompt
    const ordinaryWalk = planDirectorImage(
      JSON.stringify({
        should_draw: true, style: "glossy", people_count: 2, framing: "medium", male_presence: "partial_pov",
        clothing: "black velvet lace dress", action: "holding phone, stepping forward, slight lean forward",
        expression: "excited smile, bright eyes, subtle blush",
        background: "sunlit garden path, wooden fence, green grass, bright living room, morning sunlight through curtains, coffee aroma",
        scene_en: "She walks forward holding a phone down a sunlit garden path beside a wooden fence. She glances back warmly.",
        scene_zh: "江瑶走向一楼酒廊",
      }),
      "好啊，小房东。跟我来，我刚刚发现了一条隐秘的小径，从这里一直通向1F的酒廊。",
      "anima_uncle_ai",
      { expectedSolo: true, userMessage: "带我逛逛吧", speakerAppearance: "成年冻龄成熟高挑御姐，偏分及腰乌黑长卷发带暗紫挑光、狭长暗紫眼" },
    );
    expect(ordinaryWalk).toMatchObject({ shouldDraw: true, count: 1, isPartialMale: false, style: "anima_uncle_ai" });
    if (ordinaryWalk.shouldDraw) {
      expect(ordinaryWalk.tags).not.toMatch(/\b1boy\b|holding phone|morning sunlight|sunlit|wooden fence|green grass|excited smile|bright eyes/i);
      expect(ordinaryWalk.tags).toContain("confident warm smile");
      expect(ordinaryWalk.tags).toContain("alluring gaze");
      expect(ordinaryWalk.sceneEn).toBe("She glances back warmly.");
      const walkGraph = buildImageWorkflow(ordinaryWalk, 303, { snaprefImage: "pa_ref_jy.png" });
      expect(String(walkGraph["6"]?.inputs.text)).toContain("mature female");
      expect(String(walkGraph["6"]?.inputs.text)).toContain("purple eyes");
      expect(String(walkGraph["6"]?.inputs.text)).toContain("narrow alluring eyes");
      expect(String(walkGraph["6"]?.inputs.text)).not.toContain("black hair");
      expect(String(walkGraph["6"]?.inputs.text)).not.toContain("hair between eyes");
      expect(String(walkGraph["6"]?.inputs.text)).not.toContain("glossy skin highlights");
      expect(String(walkGraph["7"]?.inputs.text)).toContain("phone, smartphone, cellphone");
      expect(String(walkGraph["7"]?.inputs.text)).toContain("floating hand, 1boy, male hand");
      expect(String(walkGraph["7"]?.inputs.text)).toContain("oily skin");
      expect(String(walkGraph["7"]?.inputs.text)).toContain("big eyes");
    }

    // 1c. Mentioning multiple building venues in dialogue ("一楼酒廊 + 地下泡池") never merges a hot spring tub into the bar scene
    const tourPlan = planDirectorImage(
      JSON.stringify({
        should_draw: true, style: "night", people_count: 1, framing: "medium", male_presence: "none",
        clothing: "black velvet lace dress", action: "holding perfume bottle, tilting head",
        expression: "soft smile, alluring gaze", background: "warm lamp, marble wall",
        scene_en: "She tilts her head holding a perfume bottle in the lounge bar.",
        scene_zh: "江瑶在一楼吧台前轻晃香水瓶微笑",
      }),
      "我带你逛逛这栋公馆吧，一楼是酒廊吧台，地下还有恒温泡池。",
      "anima_uncle_ai",
      { expectedSolo: true, userMessage: "带我逛逛吧", speakerAppearance: "成年冻龄成熟高挑御姐，偏分及腰乌黑长卷发、狭长暗紫眼" },
    );
    expect(tourPlan.shouldDraw).toBe(true);
    if (tourPlan.shouldDraw) {
      const tourGraph = buildImageWorkflow(tourPlan, 304, { snaprefImage: "pa_ref_jy.png" });
      expect(String(tourGraph["6"]?.inputs.text)).toContain("marble bar counter");
      expect(String(tourGraph["6"]?.inputs.text)).not.toContain("hot spring bath");
      expect(String(tourGraph["6"]?.inputs.text)).not.toContain("hair between eyes");
    }

    // 2. Non-Uncle-AI Anima LoRA style (anima_rda) stays on Base + rda_anima_v3.0 even if snaprefImage passed
    const rdaPlan = planDirectorImage(
      JSON.stringify({
        should_draw: true, style: "night", people_count: 1, framing: "full_body", male_presence: "none",
        clothing: "black velvet lace dress", action: "holding wine glass, leaning on bar counter",
        expression: "confident smile, looking at viewer", background: "dimly lit lounge bar, night",
        scene_en: "She leans gracefully on the marble bar counter holding a wine glass.",
        scene_zh: "江瑶倚在吧台端着红酒杯微笑",
      }),
      "江瑶倚在吧台端着红酒杯微笑", "anima_rda", { expectedSolo: true },
    );
    expect(rdaPlan).toMatchObject({ shouldDraw: true, style: "anima_rda" });
    if (rdaPlan.shouldDraw) {
      const rdaGraph = buildImageWorkflow(rdaPlan, 202, { snaprefImage: "pa_ref_test.png" });
      expect(rdaGraph["1"]?.inputs).toMatchObject({ unet_name: "anima-base-v1.0.safetensors" });
      expect(rdaGraph["20"]).toBeUndefined();
      expect(Object.values(rdaGraph).filter(n => n.class_type === "LoraLoader").map(n => n.inputs.lora_name))
        .toEqual(["anima\\rda_anima_v3.0.safetensors", "anima\\anima-highres-aesthetic-boost.safetensors"]);
    }

    // 3. End-to-end service: empty-action retry + persona reference upload/cache + WAI→Anima redraw upgrade
    let llmCalls = 0;
    let uploads = 0;
    const { app, api, calls, create, member } = fixture(async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/api/upload/image") { uploads++; return Response.json({ name: "uploaded.png" }); }
      if (p === "/v1/chat/completions") {
        llmCalls++;
        // First call returns empty action -> must trigger strictEnglishRetry!
        const payload = llmCalls === 1
          ? { people_count: 1, framing: "medium", male_presence: "none", clothing: "wine red silk dress", action: "", expression: "smiling", background: "living room, sofa", scene_zh: "她微笑" }
          : { people_count: 1, framing: "full_body", male_presence: "none", clothing: "wine red silk dress", action: "kneeling on sofa, holding silver ruler", expression: "seductive smirk, looking at viewer", background: "dimly lit living room, velvet sofa", scene_en: "She kneels on the velvet sofa holding a silver ruler near her lips.", scene_zh: "她跪在沙发上拿着银戒尺" };
        return Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] });
      }
      return success(url, init);
    });
    const sessionId = create();
    app.localImageService.updateSettings({ enabled: true, defaultStyle: "anima_uncle_ai" });
    app.localImageService.savePersonaReference(member.id, png);
    const msg = app.db.insertMessage({
      sessionId, role: "assistant", status: "committed",
      content: "我跪在丝绒沙发上，一手撑着扶手，一手把银戒尺抵在唇边看着你。",
      metadata: { generatedImages: [{ id: "old1", seed: 1, createdAt: new Date().toISOString(), status: "ready", sceneZh: "旧图", style: "wai_glossy" }] },
    });
    // Redrawing old wai_glossy message under anima_uncle_ai upgrades engine automatically + retries empty action + uploads ref
    expect((await api(`/api/side-chats/${sessionId}/messages/${msg.id}/illustrate`, {})).status).toBe(202);
    await app.localImageService.whenIdle();
    expect(llmCalls).toBe(2);
    expect(uploads).toBe(1);
    const firstRender = calls.filter(c => c.path === "/api/prompt")[0]!;
    const firstGraph = JSON.parse(firstRender.body).prompt;
    expect(firstGraph["1"].inputs.unet_name).toBe("anima-turbo-v1.2b.safetensors");
    expect(firstGraph["20"].class_type).toBe("SnapRefSimple");
    expect(firstGraph["20"].inputs.fidelity).toBe(0.75);
    expect(firstGraph["6"].inputs.text).toContain("kneeling on sofa");
    expect(app.db.getMessage(msg.id)?.metadata.generatedImages?.at(-1)).toMatchObject({ status: "ready", style: "anima_uncle_ai" });

    // Second render reuses cached ComfyUI reference without re-uploading
    expect((await api(`/api/side-chats/${sessionId}/messages/${msg.id}/illustrate`, {})).status).toBe(202);
    await app.localImageService.whenIdle();
    expect(uploads).toBe(1);
  });
});
