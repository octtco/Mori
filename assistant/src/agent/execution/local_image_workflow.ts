import type { LocalImageSettings } from "../../types.ts";

type Style = Exclude<LocalImageSettings["defaultStyle"], "auto">;
const gothic = "moriimee_gothic_niji_il.safetensors";
const light = "s1_dramatic_lighting_il.safetensors";
const detail = "illustrious_detailer.safetensors";
const presets: Record<Style, { loras: [string, number][]; suffix: string }> = {
  wai: { loras: [[gothic, 0.38], [light, 0.30], [detail, 0.55]], suffix: ", s1_dram" },
  wai_day: { loras: [[gothic, 0.42], [detail, 0.60]], suffix: ", rich shading, luminous highlights" },
  wai_night: { loras: [[gothic, 0.40], [light, 0.35], [detail, 0.60]], suffix: ", s1_dram" },
  wai_glossy: { loras: [[gothic, 0.45], [detail, 0.50]], suffix: "" },
  wai_dramatic: { loras: [[light, 0.50], [detail, 0.55]], suffix: ", s1_dram" },
  wai_raw: { loras: [], suffix: "" },
};
const negative = "bad quality, worst quality, worst detail, sketch, censor, bad anatomy, bad hands, mutated hands, extra digits, fewer digits, signature, watermark, blurry, 3d, realistic, photorealistic, western art style, semi-realistic face";

export function isImageStyle(value: unknown): value is LocalImageSettings["defaultStyle"] {
  return typeof value === "string" && (value === "auto" || Object.hasOwn(presets, value));
}

export const translationPrompt = `Convert the Chinese roleplay scene into a single JSON object:
{"char_count": <int>, "framing": "portrait"|"landscape", "tags": "<global comma-separated English Danbooru tags>", "zones": []}
Start tags with subject count. Never use solo for multiple characters.
Translate only stated visual elements: pose, expression, outfit, material, lighting, setting and camera. Never invent weather, props, gender traits or locations.
Use immutable traits only for present characters. Take outfit and action from the current scene.
For 3 or 4 characters, tags describe shared scene, lighting, background and count. Put each character's individual tags, starting with 1girl or 1boy, in zones left to right, one string per character. Otherwise zones is empty.
Output valid JSON only. No Chinese, markdown or commentary.`;

export function sanitizeTags(raw: string, count: number) {
  const parts = raw.replace(/[，、\n]/g, ",").replace(/[^\x20-\x7e]/g, " ").replace(/["`*#{}\[\]]/g, "")
    .split(",").map(s => s.replace(/\s+/g, " ").replace(/^[ .;-]+|[ .;-]+$/g, "")).filter(Boolean);
  const joined = parts.join(", ").toLowerCase().replaceAll("_", " ");
  const multi = count > 1 || /\b(?:[2-9]\d*\s*(?:girls?|boys?|people|persons?|women|men)|multiple (?:girls|boys|people)|crowd|couple|duo|group)\b/.test(joined)
    || (/\b\d*girls?\b/.test(joined) && /\b\d*boys?\b/.test(joined));
  const seen = new Set(["masterpiece", "best quality", "amazing quality", "s1_dram"]);
  if (multi) for (const tag of ["solo", "alone", "1person"]) seen.add(tag);
  return parts.filter(tag => {
    const key = tag.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join(", ");
}

function autoStyle(text: string, count: number): Style {
  if (/雨夜|下雨|夜晚|夜袭|月光|暗巷|酒馆|战斗|火把|篝火|rain|wet|night|moonlight|alley|lantern|battle/.test(text)) return "wai_night";
  if (/丝绒|蕾丝|晚礼服|板甲|盔甲|丝绸|缎面|珠宝|velvet|lace|plate armor|evening gown|silk|satin/.test(text)) return "wai_glossy";
  if (/白天|阳光|上午|清晨|午后|蓝天|樱花|日光|操场|庭院|晴朗|sunlight|daylight|blue sky|sunny|afternoon/.test(text)) return "wai_day";
  if (count <= 1 && /烛光|烛火|特写|阴影|追光|明暗|candlelight|chiaroscuro|spotlight/.test(text)) return "wai_dramatic";
  return "wai";
}

function canvas(count: number, wide: boolean, full: boolean) {
  if (count >= 4) return { width: 1344, height: 704, scale: 1.35 };
  if (count === 3) return { width: 1280, height: 704, scale: 1.4 };
  if (count === 2 || wide) return { width: 1024, height: 704, scale: 1.4 };
  if (full) return { width: 768, height: 1152, scale: 1.4 };
  return { width: 832, height: 1216, scale: 0 };
}

export function planImage(raw: string, sceneZh: string, hint: LocalImageSettings["defaultStyle"]) {
  const json = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("Missing translation.");
  const { char_count: count, tags: source, framing, zones: regions } = JSON.parse(json);
  if (!Number.isSafeInteger(count) || count < 0 || typeof source !== "string") throw new Error("Invalid translation.");
  const tags = sanitizeTags(source, count);
  if (!tags) throw new Error("Empty translation.");
  const zones = (count === 3 || count === 4) && Array.isArray(regions) && regions.length === count
    ? regions.map((z: unknown) => typeof z === "string" ? sanitizeTags(z, count) : "") : [];
  const text = (sceneZh + " " + tags).toLowerCase().replaceAll("_", " ");
  const style = hint === "auto" ? autoStyle(text, count) : hint;
  const wide = framing === "landscape" || text.includes("wide shot");
  const full = style === "wai_day" || /全身|full body|head to toe|standing/.test(text);
  return { style, tags, zones: zones.every(Boolean) ? zones : [], count, ...canvas(count, wide, full) };
}

const align = (n: number) => Math.floor(n / 8) * 8;
type Node = { class_type: string; inputs: Record<string, unknown> };

export function buildImageWorkflow(plan: ReturnType<typeof planImage>, seed: number) {
  const { width, height, scale, style, zones, tags, count } = plan;
  const preset = presets[style];
  const workflow: Record<string, Node> = {};
  const add = (id: number, class_type: string, inputs: Node["inputs"]) => {
    workflow[id] = { class_type, inputs };
    return [String(id), 0] as const;
  };
  let model = add(4, "CheckpointLoaderSimple", { ckpt_name: "waiNSFWIllustrious_v140.safetensors" });
  let clip = ["4", 1];
  for (const [i, [lora_name, strength]] of preset.loras.entries()) {
    model = add(50 + i, "LoraLoader", { model, clip, lora_name, strength_model: strength, strength_clip: strength });
    clip = [model[0], 1];
  }
  const encode = (id: number, text: string) => add(id, "CLIPTextEncode", {
    clip, text: "masterpiece, best quality, amazing quality, " + text + preset.suffix,
  });
  const global = encode(6, tags);
  let positive = global;
  if (zones.length) {
    positive = add(100, "ConditioningSetArea", { conditioning: global, width, height, x: 0, y: 0, strength: 0.95 });
    const halfOverlap = align(width * 0.12) / 2;
    for (const [i, zone] of zones.entries()) {
      const id = 101 + i * 3;
      const x = Math.max(0, align(width * i / zones.length - halfOverlap));
      const end = Math.min(width, align(width * (i + 1) / zones.length + halfOverlap));
      const area = add(id + 1, "ConditioningSetArea", {
        conditioning: encode(id, zone), x, y: 0, width: end - x, height, strength: 0.8,
      });
      positive = add(id + 2, "ConditioningCombine", { conditioning_1: positive, conditioning_2: area });
    }
  }
  const vae = ["4", 2];
  const sampler = { model, cfg: 5, sampler_name: "euler_ancestral", scheduler: "normal",
    positive: global, negative: add(7, "CLIPTextEncode", { text: negative, clip }) };
  const latent = add(5, "EmptyLatentImage", { width, height, batch_size: 1 });
  const samples = add(3, "KSampler", { ...sampler, seed, positive, steps: scale ? 18 : 20, denoise: 1, latent_image: latent });
  let image = add(8, "VAEDecode", { samples, vae });
  if (scale) {
    const pixels = add(30, "ImageScale", {
      image, upscale_method: "lanczos", width: align(width * scale), height: align(height * scale), crop: "disabled",
    });
    const latent_image = add(31, "VAEEncode", { pixels, vae });
    // Pass 2 uses the global conditioning only, blending away zone boundaries.
    const refined = add(32, "KSampler", { ...sampler, latent_image, seed: seed + 7, steps: 12, denoise: count >= 3 ? 0.42 : 0.45 });
    image = add(33, "VAEDecode", { samples: refined, vae });
  } else {
    const bbox_detector = add(20, "UltralyticsDetectorProvider", { model_name: "bbox/face_yolov8m.pt" });
    image = add(21, "FaceDetailer", {
      ...sampler, image, clip, vae, bbox_detector, guide_size: 384, guide_size_for: true, max_size: 768,
      seed: seed + 1, steps: 10, denoise: 0.42, feather: 12, noise_mask: true, force_inpaint: true,
      bbox_threshold: 0.4, bbox_dilation: 16, bbox_crop_factor: 2, sam_detection_hint: "center-1",
      sam_dilation: 0, sam_threshold: 0.93, sam_bbox_expansion: 0, sam_mask_hint_threshold: 0.7,
      sam_mask_hint_use_negative: "False", drop_size: 10, wildcard: "", cycle: 1,
    });
  }
  add(9, "SaveImage", { filename_prefix: "tavern_" + style, images: image });
  return workflow;
}
