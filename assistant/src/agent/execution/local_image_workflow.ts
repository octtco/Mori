import type { LocalImageSettings } from "../../types.ts";

type Style = Exclude<LocalImageSettings["defaultStyle"], "auto">;
type WaiStyle = Extract<Style, `wai${string}`>;
type AnimaStyle = Extract<Style, `anima_${string}`>;
const gothic = "moriimee_gothic_niji_il.safetensors";
const light = "s1_dramatic_lighting_il.safetensors";
const detail = "illustrious_detailer.safetensors";
const presets: Record<WaiStyle, { loras: [string, number][]; suffix: string }> = {
  wai: { loras: [[gothic, 0.38], [light, 0.30], [detail, 0.55]], suffix: ", s1_dram" },
  wai_day: { loras: [[gothic, 0.42], [detail, 0.60]], suffix: ", rich shading, luminous highlights" },
  wai_night: { loras: [[gothic, 0.40], [light, 0.35], [detail, 0.60]], suffix: ", s1_dram" },
  wai_glossy: { loras: [[gothic, 0.45], [detail, 0.50]], suffix: "" },
  wai_dramatic: { loras: [[light, 0.50], [detail, 0.55]], suffix: ", s1_dram" },
  wai_raw: { loras: [], suffix: "" },
};
const animaHighres = "anima\\anima-highres-aesthetic-boost.safetensors";
const animaPresets: Record<AnimaStyle, {
  unet: string; steps: number; cfg: number; sampler: string;
  loras: [string, number][]; prefix: string; supportsSnapRefStyle: boolean;
}> = {
  anima_uncle_ai: {
    unet: "anima-base-v1.0.safetensors", steps: 20, cfg: 4.5, sampler: "er_sde",
    loras: [["anima\\AIIlustOjisanAlt_AnimaB_v01-1.safetensors", 0.80], [animaHighres, 0.50]],
    prefix: "@411llust0j1s4nalt, ", supportsSnapRefStyle: true,
  },
  anima_rda: {
    unet: "anima-base-v1.0.safetensors", steps: 20, cfg: 4.5, sampler: "er_sde",
    loras: [["anima\\rda_anima_v3.0.safetensors", 0.80], [animaHighres, 0.50]],
    prefix: "", supportsSnapRefStyle: false,
  },
  anima_masterpiece: {
    unet: "anima-base-v1.0.safetensors", steps: 24, cfg: 4.5, sampler: "er_sde",
    loras: [[animaHighres, 0.80], ["anima\\anima-base-1-masterpiece-v51.safetensors", 0.75]],
    prefix: "very aesthetic, ", supportsSnapRefStyle: false,
  },
  anima_nai: {
    unet: "anima-base-v1.0.safetensors", steps: 24, cfg: 4.5, sampler: "er_sde",
    loras: [["anima\\Nai4Ref-Style_anima.safetensors", 0.80], [animaHighres, 0.50]],
    prefix: "@Nai4Ref, ", supportsSnapRefStyle: false,
  },
  anima_gpt2: {
    unet: "anima-base-v1.0.safetensors", steps: 24, cfg: 4.5, sampler: "er_sde",
    loras: [["anima\\gpt-image-2_anima-base1_v1-1.safetensors", 0.75]],
    prefix: "@gpt-image-2, ", supportsSnapRefStyle: false,
  },
  anima_blue_archive: {
    unet: "anima-base-v1.0.safetensors", steps: 24, cfg: 4.5, sampler: "er_sde",
    loras: [["anima\\blue_archive_cg_anima.safetensors", 0.75]],
    prefix: "Blue Archive, ", supportsSnapRefStyle: false,
  },
  anima_base: {
    unet: "anima-base-v1.0.safetensors", steps: 24, cfg: 4.5, sampler: "er_sde",
    loras: [[animaHighres, 0.60]],
    prefix: "", supportsSnapRefStyle: false,
  },
};
const animaNegative = "worst quality, low quality, score_1, score_2, score_3, artist name, blurry, jpeg artifacts, chromatic aberration, bad anatomy, bad hands, extra fingers, missing fingers, split screen, panel, multiple views, extra person, duplicate, watermark, text, speech bubble, signature";
const negative = "bad quality, worst quality, worst detail, sketch, censored, mosaic censoring, bar censor, split screen, panel, multiple views, extra person, duplicate, bad anatomy, bad hands, mutated hands, extra digits, fewer digits, signature, watermark, text, english text, chinese text, japanese text, speech bubble, subtitle, dialogue, comic, logo, username, cropped, head out of frame, out of frame, blurry, 3d, realistic, photorealistic, western art style, semi-realistic face, heavy makeup, thick lipstick, dark eyeshadow, prominent nose bridge, harsh nose shadow, flat lighting, dull colors, washed out, foggy, hazy";
const adultNegativeExtra = ", childlike, loli, young girl, baby face, chibi, oversized moe eyes";
const matureNegativeExtra = ", childlike, loli, young girl, petite, baby face, chibi, oversized moe eyes, round face, chubby cheeks, wide eyes, big eyes, cute, kawaii, teenage, bare forehead, receding hairline, stiff pose";
const vnStyleTail = ", refined Japanese anime art style, high-budget Japanese visual novel CG, crisp lineart, glossy hair highlights, subtle skin sheen, rich deep shadows, cinematic rim lighting";
const vnMatureFaceBoost = ", slender sculpted oval face, delicate mature anime face, subtle small anime nose, slender arched eyebrows, long dark eyelashes, soft natural lips, defined collarbones";
const vnDefaultFaceBoost = ", delicate anime face, subtle small anime nose, slender eyebrows, long eyelashes, soft natural lips";

export function isAnimaStyle(value: unknown): value is AnimaStyle {
  return typeof value === "string" && Object.hasOwn(animaPresets, value);
}

export function supportsSnapRefStyle(value: unknown): boolean {
  return isAnimaStyle(value) && animaPresets[value].supportsSnapRefStyle;
}

export function isImageStyle(value: unknown): value is LocalImageSettings["defaultStyle"] {
  return typeof value === "string" && (value === "auto" || Object.hasOwn(presets, value) || Object.hasOwn(animaPresets, value));
}

export interface TranslationInput {
  sceneZh: string;
  mode: "chat_only" | "group_chat";
  speaker?: { name: string; appearance?: string };
  otherPersonas?: Array<{ name: string; appearance?: string }>;
  currentState?: string;
  previousScene?: string;
  previousLocation?: string;
  stillNude?: boolean;
  strictEnglishRetry?: boolean;
}

export interface DirectorTranslationInput extends TranslationInput {
  userMessage?: string;
  explicitDrawRequest?: boolean;
}

const slotTranslationRules = `Fill ONLY the fixed JSON slots for THIS TURN'S single frozen visual moment (tableau), NOT a sequence of past events.
First-person "我" depicts Speaker. Focus strictly on the NEW action, posture and location in UserMessage and AssistantReply (or Scene).
people_count is the integer number of visible people. Set male_presence="none" for ordinary conversation, walking, inviting, solo portraits, and solo self-display poses where the user is not physically touching Speaker; set "partial_pov" ONLY when the user's hands, arms, hips, or body are explicitly touching or physically interacting with Speaker in frame (do NOT add an extra full person); set "full_body" only if a second full person is explicitly visible.
Write ALL English slots FIRST before scene_zh. Fill each English tag slot concisely with comma-separated Danbooru tags using spaces between words (max 5 tags per slot, ZERO Chinese, ZERO repetition, ZERO category prefixes):
- clothing: ONLY what Speaker is wearing right now (or nude/topless/undressed state), including fabric sheen/lace/accessories when mentioned.
- action: REQUIRED. ONLY THIS TURN'S single core pose/act with exact limb and hand placement (repeat 2-3 close Danbooru synonyms of that SAME single act; NEVER mix unrelated acts, NEVER leave empty). For consenting adult explicit acts, be 100% literal and direct, never soften or euphemize.
- expression: REQUIRED. Concrete Danbooru facial expression, gaze direction, eye state, mouth state, and blush/sweat/tears/saliva ONLY (avoid abstract words like glowing/intense; keep mature poised demeanor for mature speakers unless excited/crying is explicitly written).
- background: REQUIRED. Exact room/location, furniture, water/tiles/bed/props, and rich lighting contrast (e.g. warm lamp light vs cool night window).
- scene_en: REQUIRED. 1-2 crisp pure ASCII English sentences in THIRD PERSON ("She..." / "Her...", NEVER "I"/"my"/"your") depicting THIS turn's exact frozen posture, hand placement, props, expression, and lighting. ZERO Chinese, ZERO outer quotes.
framing: choose "close_up" (face/intimate focal point), "medium" (upper body + action), "full_body" (full posture/legs/room), or "landscape" (wide multi-person).
Never invent unstated smartphones, phones, coffee cups, morning sunlight, clothes, props, weather, locations, or extra people. Output ONLY valid JSON, no markdown or commentary.`;

const groupTranslationRules = `people_count is the integer number of people whose bodies are visible in frame. First-person "我" depicts Speaker.
Start tags with the Danbooru count tag (1girl, 1boy, etc.). Never use solo when people_count > 1.
Translate EVERY visual trait in SpeakerAppearance (always attaching colors directly to hair and eyes, keeping hair, eyes and face visible in frame) and EVERY concrete visual detail in the supplied text into concise comma-separated English Danbooru tags using spaces between words (never hyphen-joined slugs). Include OtherCharacters' appearances only for those visibly present.
Only when people_count is 3 or 4, put count and shared details in tags and individual traits in zones, one comma-separated English Danbooru tag string per visible person from left to right, each starting with 1girl or 1boy. Otherwise zones MUST be [] and all details go in tags.
Never write category labels or meta prefixes in tags. Skip non-visual dialogue. Never invent unstated clothes, props, weather or locations.
Output ONLY valid JSON. Use pure ASCII English with ZERO Chinese characters in tag strings. No markdown or commentary.`;

const directorRules = `Default to should_draw=false for ordinary Q&A, greetings and brief replies without concrete visual details.
Set should_draw=true only if ExplicitDrawRequest is true, UserMessage asks to draw, see, change outfit or angle, or AssistantReply vividly describes physical posture, clothing, expression or surroundings.
If UserMessage says not to draw, always decline to draw. When declining, output ONLY {"should_draw": false}.
When drawing, write scene_zh (20-45 Chinese chars) summarizing ONLY THIS TURN'S NEW action, pose and location from UserMessage and AssistantReply.`;

function systemPrompt(director: boolean, regional: boolean) {
  const decision = director
    ? '"should_draw": <bool>, "style": "auto"|"day"|"night"|"glossy"|"dramatic", '
    : "";
  if (regional) {
    const regionalDecision = director
      ? '"should_draw": <bool>, "scene_zh": "<20-45 char Chinese summary of THIS turn only>", "style": "auto"|"day"|"night"|"glossy"|"dramatic", '
      : "";
    return [
      director ? directorRules : "Convert Scene into a single JSON object:",
      `{${regionalDecision}"people_count": <int>, "framing": "portrait"|"landscape", "tags": "<comma-separated English Danbooru tags>", "zones": []}`,
      groupTranslationRules,
    ].join("\n");
  }
  return [
    director ? directorRules : "Convert Scene into a single JSON object with fixed slots:",
    `{${decision}"people_count": <int>, "framing": "close_up"|"medium"|"full_body"|"landscape", "male_presence": "none"|"partial_pov"|"full_body", "clothing": "<max 5 English tags>", "action": "<3-5 English tags>", "expression": "<3-5 English tags>", "background": "<3-5 English tags>", "scene_en": "<1-2 concise pure English sentences>", "scene_zh": "<20-45 char Chinese summary of THIS turn only>"}`,
    slotTranslationRules,
  ].join("\n");
}

export const translationPrompt = systemPrompt(false, false);
const groupTranslationPrompt = systemPrompt(false, true);

type TranslationMessages = Array<{ role: "system" | "user"; content: string }>;

function translationMessages(input: DirectorTranslationInput, director: boolean): TranslationMessages {
  const { speaker, otherPersonas = [], sceneZh } = input;
  const castSize = (speaker ? 1 : 0) + otherPersonas.length;
  const regional = input.mode === "group_chat" && castSize >= 3;
  let system = regional ? groupTranslationPrompt : translationPrompt;
  if (director) system = systemPrompt(true, regional);
  if (input.currentState) {
    system += "\nUse CurrentState only for continuity. The current turn takes precedence over earlier events.";
  }
  if (input.previousLocation?.trim() || input.stillNude) {
    system += "\nUse PreviousLocation/StillNude ONLY if the current text does not specify a new location or putting clothes back on. Action, pose, expression and scene_zh MUST come 100% from THIS turn.";
  }
  if (input.strictEnglishRetry) {
    system += "\nYour previous output contained Chinese or empty slots. Fill EVERY English slot (clothing, action, expression, background, scene_en) with concise pure ASCII English only. Do NOT leave action empty.";
  }
  const others = otherPersonas.map(p => p.appearance ? `${p.name}(${p.appearance})` : p.name).join("; ");
  const content = [
    speaker && "Speaker: " + speaker.name,
    speaker?.appearance && "SpeakerAppearance: " + speaker.appearance,
    others && "OtherCharacters: " + others,
    input.currentState && "CurrentState: " + input.currentState,
    input.previousLocation?.trim() && "PreviousLocation: " + input.previousLocation.trim(),
    input.stillNude && "StillNude: true",
    director && input.explicitDrawRequest && "ExplicitDrawRequest: true",
    input.userMessage?.trim() && "UserMessage: " + input.userMessage.trim(),
    (director ? "AssistantReply: " : "Scene: ") + sceneZh,
  ].filter(Boolean).join("\n");
  return [{ role: "system", content: system }, { role: "user", content }];
}

export function buildTranslationMessages(input: TranslationInput): TranslationMessages {
  return translationMessages(input, false);
}

export function buildDirectorTranslationMessages(input: DirectorTranslationInput): TranslationMessages {
  return translationMessages(input, true);
}

export function containsCjk(text: string): boolean {
  return /\p{Script=Han}/u.test(text);
}

const tagPrefix = /^(?:hair color|eye color|hairstyle|fabric|pose|expression|setting|lighting|body proportions|age|framing)\b[ :=-]*/i;

const keepHyphen = /^(?:close-up|t-shirt|v-neck|off-shoulder|semi-realistic|cross-laced|wine-red|blue-green|blue-grey|red-brown)$/i;

export function sanitizeTags(raw: string, count: number, sceneZh = "") {
  const allowCamera = /(?:相机|照相机|摄影机|摄像机|单反|拍立得)/.test(sceneZh);
  const parts = raw.replace(/[，、\n]/g, ",").replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[^\x20-\x7e]/g, " ").replace(/["`*#{}\[\]]/g, "")
    .replace(/\b(\d+(?:girls?|boys?))\s+(?=\d+(?:girls?|boys?)\b)/gi, "$1,")
    .split(",").map(s => {
      const clean = s.replace(/\s+/g, " ").replace(/^[ .;-]+|[ .;-]+$/g, "").replace(tagPrefix, "");
      if (!clean.includes("-") || keepHyphen.test(clean)) return clean;
      if (!clean.includes(" ")) return clean.replace(/-/g, " ").replace(/\s+/g, " ").trim();
      return clean.split(" ").map(w => w.split("-").length >= 3 && !keepHyphen.test(w) ? w.replace(/-/g, " ") : w).join(" ");
    })
    .filter(tag => tag && (allowCamera || !/\bcamera\b/i.test(tag)));
  const joined = parts.join(", ").toLowerCase().replaceAll("_", " ");
  const closeExplicit = /\b(?:fellatio|oral|paizuri|handjob|titfuck|tongue|ahegao|blowjob|deepthroat|licking)\b/.test(joined);
  const hasLowerBody = !closeExplicit
    && /\b(?:long legs?|thin legs?|legs?|thighs?|bare ?feet|barefoot|kneeling|standing|full body|crossed legs|heels|shoes|floor)\b/.test(joined)
    && !/(?:脸部特写|面部特写|眼神特写|唇部特写)/.test(sceneZh);
  const multi = count > 1 || /\b(?:[2-9]\d*\s*(?:girls?|boys?|people|persons?|women|men)|multiple (?:girls|boys|people)|crowd|couple|duo|group)\b/.test(joined)
    || (/\b\d*girls?\b/.test(joined) && /\b\d*boys?\b/.test(joined));
  const seen = new Set([
    "masterpiece", "best quality", "amazing quality", "s1_dram",
    "text", "english text", "chinese text", "japanese text", "speech bubble", "subtitle", "dialogue", "comic", "caption", "watermark",
  ]);
  if (multi) for (const tag of ["solo", "alone", "1person"]) seen.add(tag);
  const normalized = (hasLowerBody
    ? parts.map(tag => /^close[- ]?up$/i.test(tag) ? "cowboy shot" : tag)
    : parts
  ).map(tag => /^(?:moon\s+bay\s+mansion|mansion)$/i.test(tag) ? "modern luxury apartment interior" : tag);
  return normalized.filter(tag => {
    const key = tag.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join(", ");
}

function autoStyle(text: string, count: number): WaiStyle {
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
  if (full) return { width: 768, height: 1344, scale: 1.35 };
  return { width: 832, height: 1216, scale: 0 };
}

function inferCount(source: string, fallback: number) {
  if (/\b4(?:girls|boys)\b/i.test(source)) return 4;
  if (/\b3(?:girls|boys)\b/i.test(source)) return 3;
  const girl = /\b1girl\b/i.test(source);
  const boy = /\b1boy\b/i.test(source);
  if (/\b2(?:girls|boys)\b/i.test(source) || (girl && boy)) return 2;
  return girl || boy ? 1 : fallback;
}

const subjectCount = /\b(?:[1-9]\d*\s*(?:girls?|boys?|people|persons?|women|men)|multiple\s+(?:girls|boys|people)|couple|duo|group)\b/i;

interface PersonaAppearanceRef {
  name: string;
  appearance?: string;
}

export interface RegionSpec {
  prompt: string;
  x: number;
  y: number;
  width: number;
  height: number;
  strength: number;
}

interface PlanOptions {
  expectedSolo?: boolean;
  mode?: "chat_only" | "group_chat";
  speakerName?: string;
  speakerAppearance?: string;
  otherPersonas?: PersonaAppearanceRef[];
  userMessage?: string;
  sourceText?: string;
  previousScene?: string;
  previousLocation?: string;
  stillNude?: boolean;
  allowExplicitSkinMode?: boolean;
}

const hairColorAnchors: ReadonlyArray<{ cn: RegExp; tags: readonly string[]; match: RegExp; bare: RegExp }> = [
  { cn: /(?:黑茶|深栗|茶棕|焦糖棕|深棕|浅棕|栗色|茶色|咖啡色|暖棕|暖茶棕)/, tags: ["brown hair"], match: /\b(?:brown|brunette|chestnut)\s+hair\b/i, bare: /^(?:brown|chestnut)$/i },
  { cn: /(?:酒红|暗红|深红|绛红|勃艮第)/, tags: ["dark red hair", "red hair"], match: /\b(?:dark red|wine[- ]?red|burgundy|crimson|red)\s+hair\b/i, bare: /^(?:wine[- ]?red|burgundy|crimson|dark red|red)$/i },
  { cn: /(?:绯红|朱红|赤红|火红|红)/, tags: ["red hair"], match: /\b(?:red|crimson|scarlet)\s+hair\b/i, bare: /^(?:crimson|scarlet|red)$/i },
  { cn: /(?:银灰|灰银)/, tags: ["silver hair", "grey hair"], match: /\b(?:silver|grey|gray|white)\s+hair\b/i, bare: /^(?:silver|grey|gray)$/i },
  { cn: /(?:银白|银)/, tags: ["silver hair"], match: /\b(?:silver|white)\s+hair\b/i, bare: /^silver$/i },
  { cn: /(?:雪白|纯白|白)/, tags: ["white hair"], match: /\b(?:white|silver)\s+hair\b/i, bare: /^white$/i },
  { cn: /(?:午夜蓝|深海蓝|藏蓝|深蓝)/, tags: ["dark blue hair", "blue hair"], match: /\b(?:dark |midnight |navy )?blue\s+hair\b/i, bare: /^(?:dark |navy )?blue$/i },
  { cn: /(?:冰蓝|浅蓝|湛蓝|宝蓝|蓝)/, tags: ["blue hair"], match: /\b(?:dark |light |pale )?blue\s+hair\b/i, bare: /^(?:dark |light )?blue$/i },
  { cn: /(?:香槟金|淡金|浅金|金黄)/, tags: ["blonde hair"], match: /\b(?:blonde|blond|golden)\s+hair\b/i, bare: /^(?:blonde|blond|golden|gold)$/i },
  { cn: /(?:乌黑|墨黑|漆黑|黑)/, tags: ["black hair"], match: /\bblack\s+hair\b/i, bare: /^black$/i },
  { cn: /金/, tags: ["blonde hair"], match: /\b(?:blonde|blond|golden)\s+hair\b/i, bare: /^(?:blonde|blond|golden|gold)$/i },
  { cn: /(?:樱粉|桃粉|浅粉|柔粉|粉红|粉)/, tags: ["pink hair"], match: /\bpink\s+hair\b/i, bare: /^pink$/i },
  { cn: /(?:淡紫|深紫|浅紫|暗紫|紫)/, tags: ["purple hair"], match: /\b(?:purple|violet|lavender)\s+hair\b/i, bare: /^(?:purple|violet|lavender)$/i },
  { cn: /(?:棕|褐)/, tags: ["brown hair"], match: /\b(?:brown|brunette|chestnut)\s+hair\b/i, bare: /^(?:brown|chestnut)$/i },
  { cn: /(?:翠绿|墨绿|浅绿|深绿|绿)/, tags: ["green hair"], match: /\b(?:green|emerald)\s+hair\b/i, bare: /^(?:green|emerald)$/i },
  { cn: /(?:浅灰|深灰|灰)/, tags: ["grey hair"], match: /\b(?:grey|gray)\s+hair\b/i, bare: /^(?:grey|gray)$/i },
];

const eyeColorAnchors: ReadonlyArray<{ cn: RegExp; tag: string; match: RegExp }> = [
  { cn: /琥珀/, tag: "amber eyes", match: /\b(?:amber|golden|yellow)\s+eyes\b/i },
  { cn: /(?:绯红|赤|血红|红)/, tag: "red eyes", match: /\b(?:red|crimson)\s+eyes\b/i },
  { cn: /(?:宝石蓝|湛蓝|冰蓝|深蓝|浅蓝|蓝)/, tag: "blue eyes", match: /\b(?:blue|sapphire|aqua|cyan)\s+eyes\b/i },
  { cn: /(?:翡翠|碧绿|翠绿|绿)/, tag: "green eyes", match: /\b(?:green|emerald)\s+eyes\b/i },
  { cn: /(?:炽金|淡金|金)/, tag: "golden eyes", match: /\b(?:golden|gold|yellow|amber)\s+eyes\b/i },
  { cn: /(?:暗紫|淡紫|紫)/, tag: "purple eyes", match: /\b(?:purple|violet)\s+eyes\b/i },
  { cn: /(?:乌黑|漆黑|黑)/, tag: "black eyes", match: /\bblack\s+eyes\b/i },
  { cn: /(?:棕|褐|茶)/, tag: "brown eyes", match: /\bbrown\s+eyes\b/i },
  { cn: /(?:灰|银)/, tag: "grey eyes", match: /\b(?:grey|gray|silver)\s+eyes\b/i },
];

function extractAppearanceAnchors(appearance: string) {
  const clauses = appearance.split(/[，,、。；;\n]+/).map(c => c.trim()).filter(Boolean);
  let hair: (typeof hairColorAnchors)[number] | undefined;
  let eye: (typeof eyeColorAnchors)[number] | undefined;
  for (const clause of clauses) {
    if (!hair && /(?:发|大波浪|波浪|狼尾|马尾|丸子头|刘海|辫)/.test(clause)) {
      const baseHairClause = clause
        .replace(/配[^，,、。；;]*/g, "")
        .replace(/(?:带|发尾)?(?:挑光|挑染|内衬)[^，,、。；;]*/g, "")
        .replace(/(?:带|挑)(?:暗紫|墨绿|柔粉|浅粉|银|金)[^，,、。；;]*/g, "");
      hair = hairColorAnchors.find(rule => rule.cn.test(baseHairClause)) ?? hairColorAnchors.find(rule => rule.cn.test(clause));
    }
    const eyeClause = clause.replace(/眼镜|眼下小?痣/g, "");
    if (!eye && /(?:眼|瞳|眸)/.test(eyeClause)) {
      eye = eyeColorAnchors.find(rule => rule.cn.test(eyeClause));
    }
  }
  return { hair, eye };
}

function buildLockedAppearanceTags(appearance: string, maturePortrait: boolean): string[] {
  const tags: string[] = [];
  const add = (...items: string[]) => {
    for (const item of items) if (!tags.includes(item)) tags.push(item);
  };
  if (maturePortrait) add("mature female", "tall adult woman", "refined mature face");
  else if (/成年/.test(appearance)) add("mature female");
  const { hair, eye } = extractAppearanceAnchors(appearance);
  if (hair) add(...hair.tags);
  if (/松散低盘发|低盘发/.test(appearance)) add("long hair", "loose low bun");
  else if (/波波头/.test(appearance)) add("short hair", "bob cut");
  else if (/狼尾短发|狼尾/.test(appearance)) add("short hair", "wolf cut");
  else if (/高马尾/.test(appearance)) add("high ponytail");
  else if (/低侧马尾|低马尾/.test(appearance)) add("low ponytail");
  else if (/双马尾/.test(appearance)) add("twintails");
  else if (/马尾/.test(appearance)) add("ponytail");
  else if (/丸子头/.test(appearance)) add("hair bun");
  else if (/黑长直|长直发/.test(appearance)) add("long straight hair");
  else if (/大波浪|波浪长发|长卷发/.test(appearance)) add("long hair", "wavy hair", "glossy wavy hair draped over one shoulder");
  else if (/卷发/.test(appearance)) add("wavy hair");
  else if (/长发/.test(appearance)) add("long hair");
  else if (/短发/.test(appearance)) add("short hair");
  if (/半扎/.test(appearance)) add("half updo");
  if (/偏分/.test(appearance)) add("swept bangs", "hair between eyes", "side-parted swept bangs");
  else if (/刘海/.test(appearance)) add("bangs");
  if (/(?:挑染?柔粉|挑染?浅粉|粉挑染)/.test(appearance)) add("pink inner hair");
  if (eye) add(eye.tag);
  if (maturePortrait && /(?:狭长|锐利|妩媚)/.test(appearance)) add("narrow alluring eyes", "long dark eyelashes");
  if (/(?:金丝.*眼镜|半框眼镜|细框眼镜|眼镜)/.test(appearance)) add("glasses", "semi-rimless eyewear");
  if (/眼下小?痣|泪痣/.test(appearance)) add("mole under eye");
  if (/黑丝带/.test(appearance)) add("black ribbon");
  if (/翡翠耳钉/.test(appearance)) add("emerald earrings");
  if (/红山茶花发夹/.test(appearance)) add("red camellia hairclip");
  if (/珍珠发夹/.test(appearance)) add("pearl hairclip");
  if (/极饱满|爆乳/.test(appearance)) add("large breasts", "busty", "deep cleavage", "voluptuous hourglass");
  else if (/巨乳|丰满/.test(appearance)) add("large breasts");
  else if (/小荷才露尖尖角|小巧微隆|小巧精致微隆/.test(appearance)) add("small breasts", "slender");
  else if (/平胸/.test(appearance)) add("flat chest");
  if (/马甲线/.test(appearance)) add("toned midriff");
  if (/细腰|纤腰/.test(appearance)) add("narrow waist");
  if (/肉感大腿|丰腴大腿|软嫩肉感大腿|丰腴肉感大腿/.test(appearance)) add("curvy hips", "thick thighs", "plump thighs");
  else if (/细长腿|超长腿|长腿/.test(appearance)) add("long slender legs");
  if (/高挑/.test(appearance)) add("tall", "slender");
  return tags;
}

const customOutfitOverrideRe = /(?:全裸|赤裸|脱光|一丝不挂|睡袍|睡衣|睡裙|浴袍|泳衣|比基尼|换上|只穿|内衣|真空)/;
const shurabaCueRe = /(?:撞破|撞见|推门|推开门|门缝|门后|偷看|偷拍|对峙|抓现行|背着|躲在|捉奸|修罗场|审视|举着手机)/;

function extractSignatureOutfitTags(appearance: string): string[] {
  const out: string[] = [];
  const add = (...items: string[]) => {
    for (const item of items) if (!out.includes(item)) out.push(item);
  };
  if (/黑丝绒.*高叉长裙|黑丝绒蕾丝高叉长裙/.test(appearance)) add("(black velvet high-slit dress:1.15)", "black lace trim");
  if (/墨绿丝绸高叉长裙/.test(appearance)) add("(deep emerald green silk high-slit dress:1.15)", "plunging v-neck");
  if (/透视黑花纹蕾丝长袖/.test(appearance)) add("sheer black floral lace sleeves");
  if (/白色露背丝绸蕾丝束腰短裙/.test(appearance)) add("(white satin lace corset mini dress:1.2)", "pure white bustier");
  if (/敞开黑皮衣/.test(appearance)) add("open black leather biker jacket");
  if (/红色挂脖露腰背心/.test(appearance)) add("(crimson red halter crop top:1.2)");
  if (/链条皮短裤/.test(appearance)) add("black leather shorts");
  if (/贴身黑无袖高领针织/.test(appearance)) add("fitted black sleeveless turtleneck");
  if (/滑肩藏蓝西装外套/.test(appearance)) add("draped navy blazer");
  if (/漆皮紧身包臀短裙/.test(appearance)) add("glossy dark navy pencil miniskirt");
  if (/露肩米白紧身麻花针织包臀短裙/.test(appearance)) add("(off-shoulder ivory cable knit bodycon mini dress:1.15)");
  if (/滑肩米白宽松麻花针织开衫/.test(appearance)) add("off-shoulder ivory knit cardigan");
  if (/白蕾丝吊带/.test(appearance)) add("white lace camisole");
  if (/酒红百褶短裙/.test(appearance)) add("burgundy pleated mini skirt");
  if (/黑蕾丝吊带过膝袜/.test(appearance)) add("garter straps", "dark sheer thighhighs");
  else if (/蕾丝过膝黑丝/.test(appearance)) add("black lace thighhighs");
  else if (/蕾丝过膝白丝/.test(appearance)) add("white lace thighhighs");
  else if (/透肉黑丝/.test(appearance)) add("sheer black pantyhose");
  return out;
}

const isTallAppearance = (appearance: string) => /(?:高挑|17[0-9]cm)/.test(appearance);
const isPetiteAppearance = (appearance: string) => /(?:娇小|15[0-9]cm|160cm)/.test(appearance);
const isMatureAppearance = (appearance: string) =>
  /(?:成熟|御姐|熟女|人妻)/.test(appearance) && !/(?:少女|萝莉|幼女|小女孩|儿童)/.test(appearance);
const isAdultAppearance = (appearance: string) =>
  /成年/.test(appearance) && !/(?:少女|萝莉|幼女|小女孩|儿童)/.test(appearance);

interface ExplicitActRule {
  id: string;
  pattern: RegExp;
  tags: readonly string[];
  conflicts: RegExp;
}

const primaryExplicitActs: readonly ExplicitActRule[] = [
  {
    id: "cowgirl",
    pattern: /(?:骑乘|女上位|跨坐.{0,14}(?:插|进|套弄|起伏|动))/,
    tags: ["cowgirl position", "straddling", "sex", "vaginal", "vaginal penetration", "penis inserted", "thrusting"],
    conflicts: /\b(?:fellatio|oral|deepthroat|sucking|paizuri|titfuck|handjob|footjob|doggystyle)\b/i,
  },
  {
    id: "doggystyle",
    pattern: /(?:后入|从背后.{0,14}(?:插|进|操|顶|撞)|趴着.{0,14}(?:插|进|操))/,
    tags: ["doggystyle", "from behind", "sex", "vaginal", "vaginal penetration", "penis inserted", "thrusting"],
    conflicts: /\b(?:fellatio|oral|deepthroat|sucking|paizuri|titfuck|handjob|footjob|cowgirl position)\b/i,
  },
  {
    id: "vaginal",
    pattern: /(?:按在|压在|抬起.{0,8}腿|分开.{0,8}腿|狠狠地?|用力).{0,18}(?:插进|操进|干进|顶进|挺进|填满)|(?:插进去|插进来|操进来|抽插|贯入|贯穿|被你填满)/,
    tags: ["sex", "vaginal", "vaginal penetration", "penis inserted", "thrusting"],
    conflicts: /\b(?:fellatio|oral|deepthroat|sucking|paizuri|titfuck|handjob|footjob|cowgirl position|doggystyle)\b/i,
  },
  {
    id: "fellatio",
    pattern: /(?:口交|深喉|口活|整根.{0,6}吃|用嘴.{0,8}(?:帮|吃|含|吸|伺候)|含住(?:你的)?(?:肉棒|阴茎|下身|分身|顶端|那里)|塞进.{0,4}口中|一口咬住.{0,8}顶端)/,
    tags: ["fellatio", "oral", "deepthroat", "penis in mouth", "sucking"],
    conflicts: /\b(?:vaginal|vaginal penetration|cowgirl position|doggystyle|paizuri|titfuck|handjob|footjob)\b/i,
  },
  {
    id: "paizuri",
    pattern: /(?:乳交|胸推|用胸夹)/,
    tags: ["paizuri", "titfuck", "penis between breasts"],
    conflicts: /\b(?:fellatio|oral|vaginal|vaginal penetration|cowgirl position|doggystyle|handjob|footjob)\b/i,
  },
  {
    id: "handjob",
    pattern: /(?:手交|打飞机|撸动|握住(?:你的)?(?:肉棒|阴茎|分身))/,
    tags: ["handjob", "holding penis", "stroking penis"],
    conflicts: /\b(?:fellatio|oral|vaginal|vaginal penetration|cowgirl position|doggystyle|paizuri|footjob)\b/i,
  },
  {
    id: "footjob",
    pattern: /(?:足交|用脚(?:夹|踩).{0,8}(?:肉棒|阴茎|下身))/,
    tags: ["footjob", "feet on penis"],
    conflicts: /\b(?:fellatio|oral|vaginal|vaginal penetration|cowgirl position|doggystyle|paizuri|handjob)\b/i,
  },
];

const soloExplicitPoses: ReadonlyArray<{ pattern: RegExp; tags: readonly string[]; fullBody?: boolean }> = [
  {
    pattern: /(?:扒开|掰开|撑开|拨开).{0,10}(?:穴|逼|私处|花瓣|两瓣|小穴)|(?:穴口?|逼|私处|花瓣|两瓣|小穴).{0,6}(?:扒开|掰开|撑开|拨开)/,
    tags: ["spread legs", "spread pussy", "spreading own pussy", "pussy", "looking at viewer", "pov"],
    fullBody: true,
  },
  {
    pattern: /(?:叉开|张开|分开|敞开).{0,8}(?:双腿|大腿|腿)|腿.{0,4}叉开/,
    tags: ["spread legs"],
    fullBody: true,
  },
  {
    pattern: /(?:戒尺|道具|按摩棒|跳蛋|震动棒).{0,12}(?:插|埋|探入|抵住|深入|抽出)/,
    tags: ["object insertion", "sex toy"],
    fullBody: true,
  },
  {
    pattern: /(?:自己|指尖|手指).{0,10}(?:探入|插进|伸进|抠弄|揉弄|抵住).{0,10}(?:穴|逼|私处|花瓣|小穴)/,
    tags: ["fingering", "masturbation", "pussy"],
    fullBody: true,
  },
];

const soloSelfDisplayRe = /(?:自己.{0,8}(?:扒开|掰开|撑开|叉开|展示|脱|摸)|给我看|让你看|瞧个够|看个够|腿叉开|叉开双腿)/;
const malePhysicalContactRe = /(?:按住|摁住|按在|压在|扣住|掐着|握着|攥住|抓着|揉着|抚摸|抱住|搂住|顶住|插进|顶进|抽插|操进|干进|填满|亲吻|吻住|跨坐|骑在|跪坐在|拍打|扇|抽打|握手|牵手|挽着.{0,4}手臂|握住.{0,6}(?:手|腰|胯|颈|下巴))/;
const phoneMentionRe = /(?:手机|电话|拍照|自拍|发消息|短信|微信|屏幕)/;
const daylightMentionRe = /(?:清晨|早晨|上午|白天|阳光|日光|晴朗|晨光|午后)/;
const outdoorGardenMentionRe = /(?:草坪|草地|花园|庭院|院子|栅栏|篱笆|公园|森林|树林|田野|户外|室外)/;
const moodyVenueMentionRe = /(?:酒廊|吧台|暗灯|夜|晚|画廊|镜面|工作室|泡池|隐秘|小径|走廊)/;
const hallucinatedPhoneTagRe = /\b(?:holding |using )?(?:smart)?phone\b|\bcellphone\b|\bmobile phone\b/i;
const hallucinatedDaylightTagRe = /\b(?:morning |warm |bright )?sunlight\b|\bsunlight through curtains\b|\bsunlit\b|\bsunbeams?\b|\bsunny\b|\bblue sky\b|\bbright living room\b|\bcoffee aroma\b|\bsoft wind\b/i;
const hallucinatedOutdoorTagRe = /\bgarden path\b|\bgreen grass\b|\bwooden fence\b|\bbackyard\b|\blawn\b/i;

const secondaryExplicitModifiers: ReadonlyArray<[RegExp, readonly string[]]> = [
  [/(?:全裸|赤裸|脱光|一丝不挂|光着身子|扯下.{0,12}(?:睡袍|睡衣|家居服|裙子|衣服))/, ["nude", "nipples"]],
  [/(?:精液|射出来|颜射|口爆|内射)/, ["cum"]],
  [/(?:按住|摁住|扣住).{0,8}(?:头|后脑)/, ["head grab"]],
  [/(?:掌印|巴掌印|红印)/, ["slap mark", "red mark"]],
  [/(?:项圈|链子)/, ["collar", "leash"]],
];

const expressionRules: ReadonlyArray<{ cn: RegExp; tags: readonly string[]; match: RegExp }> = [
  { cn: /(?:眼神迷离|迷离|失神|涣散|朦胧)/, tags: ["half-closed eyes", "hazy eyes", "bedroom eyes"], match: /\b(?:half-closed eyes|hazy eyes|bedroom eyes)\b/i },
  { cn: /(?:狂热|渴望|贪婪|占有欲|淫荡|情欲|痴迷)/, tags: ["aroused", "lustful", "bedroom eyes"], match: /\b(?:aroused|lustful|bedroom eyes)\b/i },
  { cn: /(?:挑衅|坏笑|冷笑|魅笑|妖冶|勾唇|淫邪的笑)/, tags: ["seductive smile", "smirk"], match: /\b(?:seductive smile|smirk)\b/i },
  { cn: /(?:满足的笑|满足又.{0,3}笑|微笑|浅笑)/, tags: ["seductive smile"], match: /\b(?:smile|smirk)\b/i },
  { cn: /(?:轻舔|舔过|舔着).{0,6}(?:嘴唇|下唇|唇)|吐.{0,3}舌/, tags: ["licking lips", "tongue out"], match: /\b(?:licking lips|tongue out)\b/i },
  { cn: /(?:张开嘴|微张|呻吟|娇喘|喘息|呼吸急促|滚烫)/, tags: ["open mouth", "parted lips", "heavy breathing"], match: /\b(?:open mouth|parted lips)\b/i },
  { cn: /(?:咬唇|咬着.{0,4}唇)/, tags: ["biting lip"], match: /\bbiting lip\b/i },
  { cn: /(?:脸红|红晕|潮红|泛红)/, tags: ["blush", "heavy blush", "flushed face"], match: /\b(?:blush|heavy blush|flushed)\b/i },
  { cn: /(?:眼泪|泪光|泪水|湿润的眼|眼眶湿润|哭)/, tags: ["tears", "watery eyes"], match: /\b(?:tears|watery eyes)\b/i },
  { cn: /(?:仰起头|仰着头|仰头|抬头)/, tags: ["head tilted back", "looking up"], match: /\b(?:head tilted back|looking up)\b/i },
  { cn: /(?:死死盯着你|盯着你|看着你|注视着你|仰望着你|望着你)/, tags: ["looking at viewer"], match: /\blooking at viewer\b/i },
  { cn: /(?:高潮|失控|翻白眼|脑子空白)/, tags: ["ahegao", "rolling eyes", "open mouth", "saliva", "heavy blush"], match: /\bahegao\b/i },
  { cn: /(?:汗水|汗珠|香汗|出汗)/, tags: ["sweat"], match: /\bsweat\b/i },
  { cn: /(?:口水|津液|唾液)/, tags: ["saliva"], match: /\bsaliva\b/i },
];

const abstractExpressionNoise = /^(?:glowing|intense|breathy|eager|desperate|glancing|expressive|sensual|erotic|sexual|intimate|dynamic)$/i;
const phantomClothingWhenNude = /\b(?:dress|gown|robe|bathrobe|bathing suit|swimsuit|bikini|lingerie|underwear|panties|bra|shirt|sweater|skirt|uniform|jacket|coat|suit|jeans|pants|shorts|apron|home wear|sleepwear|pajamas|high waist|tight fit|smooth silk|silk)\b|^(?:red|wine[- ]?red|blue|black|white|open|loose)$/i;

function extractExpressionTags(text: string, existing: readonly string[]): string[] {
  const joined = existing.join(", ");
  const out: string[] = [];
  const seen = new Set(existing.map(t => t.toLowerCase()));
  for (const rule of expressionRules) {
    if (!rule.cn.test(text) || rule.match.test(joined)) continue;
    for (const tag of rule.tags) {
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(tag);
    }
  }
  return out;
}

const locationRules: ReadonlyArray<{ cn: RegExp; tags: readonly string[]; match: RegExp; venue?: boolean; id?: string; parent?: string }> = [
  { cn: /浴缸/, tags: ["bathtub", "warm bath water", "wet ceramic tiles", "steam", "bathroom"], match: /(?:^|, )bathtub(?:,|$)/i, venue: true, parent: "bathroom" },
  { cn: /泡池|汤池/, tags: ["luxury modern indoor hot spring bath", "warm steam", "frosted glass"], match: /\b(?:hot spring|onsen|bath)\b/i, venue: true },
  { cn: /浴室|淋浴/, tags: ["bathroom", "wet ceramic tiles", "steam"], match: /\bbathroom\b/i, venue: true, id: "bathroom" },
  { cn: /床上|大床|被窝|床单|卧室/, tags: ["bedroom", "bed", "rumpled sheets"], match: /\b(?:bed|bedroom|sheets)\b/i, venue: true },
  { cn: /沙发/, tags: ["sofa", "living room"], match: /\b(?:sofa|couch)\b/i, venue: true },
  { cn: /吧台|酒廊/, tags: ["modern dimly lit luxury lounge bar", "marble bar counter"], match: /\b(?:bar|lounge)\b/i, venue: true },
  { cn: /镜面工作室|全身镜|影棚/, tags: ["modern private photo studio", "full-length mirror"], match: /\bmirror\b/i, venue: true },
  { cn: /瑜伽垫/, tags: ["yoga mat", "indoor floor"], match: /\byoga mat\b/i, venue: true },
  { cn: /落地窗/, tags: ["floor to ceiling window"], match: /\bwindow\b/i },
  { cn: /月湾公馆|公馆|套房|公寓/, tags: ["modern luxury apartment interior"], match: /\bmodern luxury apartment\b/i },
  { cn: /雨夜|细雨|窗外.{0,6}雨/, tags: ["rainy window", "night"], match: /\b(?:rain|rainy window)\b/i },
];

const concreteVenueTagRe = /\b(?:bathroom|bathtub|hot spring|onsen|bedroom|living room|sofa|couch|bar|lounge|studio|hallway|corridor|lobby|balcony|terrace|kitchen|office)\b/gi;

function pickLocationTags(sceneZh: string, locSource: string, existingJoined: string): string[] {
  const out: string[] = [];
  if (!sceneZh && !locSource) return out;
  const pickEarliestVenue = (src: string) => {
    let best: { rule: (typeof locationRules)[number]; idx: number } | undefined;
    for (const rule of locationRules) {
      if (!rule.venue) continue;
      const m = rule.cn.exec(src);
      if (m && (best === undefined || m.index < best.idx)) best = { rule, idx: m.index };
    }
    const venue = best?.rule;
    if (!venue?.id) return venue;
    return locationRules.find(rule => rule.parent === venue.id && rule.cn.test(src)) ?? venue;
  };
  const sceneVenue = sceneZh ? pickEarliestVenue(sceneZh) : undefined;
  const chosenVenue = sceneVenue ?? (locSource ? pickEarliestVenue(locSource) : undefined);
  if (chosenVenue && !chosenVenue.match.test(existingJoined)) {
    const conflict = !sceneVenue && existingJoined.match(concreteVenueTagRe)
      ?.some(tag => tag.toLowerCase() !== chosenVenue.parent);
    if (!conflict) out.push(...chosenVenue.tags);
  }
  const modifierSrc = [sceneZh, locSource].filter(Boolean).join(" ");
  for (const rule of locationRules) {
    if (rule.venue) continue;
    if (rule.cn.test(modifierSrc) && !rule.match.test(existingJoined)) out.push(...rule.tags);
  }
  return out;
}

export function extractLocationHint(text: string): string | undefined {
  if (/浴缸/.test(text)) return "浴室浴缸";
  if (/泡池|汤池/.test(text)) return "地下恒温泡池";
  if (/浴室|淋浴/.test(text)) return "浴室";
  if (/床上|大床|卧室|床单/.test(text)) return "卧室床边";
  if (/沙发/.test(text)) return "客厅沙发";
  if (/吧台|酒廊/.test(text)) return "一楼暗灯吧台";
  if (/镜面工作室|全身镜|影棚/.test(text)) return "镜面光影工作室";
  if (/阳台|露台/.test(text)) return "露台";
  if (/瑜伽垫/.test(text)) return "室内瑜伽垫";
  return undefined;
}

export const dressedCueRe = /(?:穿上|换上|披上|套上|穿着|身着|连衣裙|长裙|睡袍|睡裙|毛衣|衬衫|礼服|家居服|制服)/;
export const undressedCueRe = /(?:全裸|赤裸|脱光|一丝不挂|光着身子|扯下.{0,12}(?:睡袍|睡衣|家居服|裙子|衣服)|\bnude\b|\bundressed\b)/i;

function readSlotString(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every(v => typeof v === "string")) return value.join(", ");
  return "";
}

function dropRepetitivePrefixSpam(parts: string[]): string[] {
  const prefixCounts = new Map<string, number>();
  return parts.filter(tag => {
    const first = tag.toLowerCase().split(" ")[0] ?? "";
    if (!first || tag.indexOf(" ") < 0 || /^(?:1girl|1boy|dark|light|long|short|large|small|wet|warm|soft)$/.test(first)) return true;
    const count = (prefixCounts.get(first) ?? 0) + 1;
    prefixCounts.set(first, count);
    return count <= 2;
  });
}

function cleanSlotTags(raw: string, count: number, sceneZh: string, maxItems: number): string[] {
  if (!raw.trim()) return [];
  const cleaned = sanitizeTags(raw, count, sceneZh);
  if (!cleaned) return [];
  return dropRepetitivePrefixSpam(cleaned.split(", ")).slice(0, maxItems);
}

function parseTranslation(raw: string): Record<string, unknown> {
  const json = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("Missing translation.");
  try {
    return JSON.parse(json);
  } catch {
    const repaired = json
      .replace(/:\s*[“”]/g, ': "')
      .replace(/[“”]\s*([,}\]])/g, '"$1')
      .replace(/([\[,]\s*)[“”]/g, '$1"');
    return JSON.parse(repaired);
  }
}

function sanitizeEnglishSentence(raw: string): string {
  if (!raw.trim()) return "";
  return raw
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/[`*#{}[\]]/g, "")
    .replace(/^["'\s]+|["'\s]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 450);
}

export function planDirectorImage(raw: string, fallbackSceneZh: string, defaultStyle: LocalImageSettings["defaultStyle"],
  options?: PlanOptions & { explicitDrawRequest?: boolean }) {
  const parsed = parseTranslation(raw);
  if (parsed.should_draw === false && !options?.explicitDrawRequest) return { shouldDraw: false as const };
  const sceneZh = (typeof parsed.scene_zh === "string" && parsed.scene_zh.trim()) || fallbackSceneZh.slice(0, 120);
  const rawStyle = typeof parsed.style === "string" ? parsed.style : "";
  let hint: LocalImageSettings["defaultStyle"];
  if (isAnimaStyle(defaultStyle)) {
    // Keep Anima engine when defaultStyle is Anima; generic director lighting tokens ("day"/"night"/"glossy") must not revert to WAI.
    hint = isImageStyle(rawStyle) && rawStyle !== "auto" ? rawStyle : defaultStyle;
  } else {
    const style = /^(day|night|glossy|dramatic|raw)$/.test(rawStyle) ? "wai_" + rawStyle : rawStyle;
    const nightEvidence = /(?:深夜|夜晚|雨夜|月光|月夜|夜景|昏暗|暗灯|烛光|moonlight|night|dimly lit|candlelight)/i.test(
      [sceneZh, fallbackSceneZh, readSlotString(parsed.background), typeof parsed.tags === "string" ? parsed.tags : ""].join(" "),
    );
    const correctedStyle = style === "wai_day" && nightEvidence ? "wai_night" : style;
    hint = isImageStyle(correctedStyle) && correctedStyle !== "auto" ? correctedStyle : defaultStyle;
  }
  return {
    shouldDraw: true as const, sceneZh,
    ...planTranslation(parsed, sceneZh, hint, { ...options, sourceText: fallbackSceneZh, allowExplicitSkinMode: defaultStyle === "auto" || isAnimaStyle(defaultStyle) }),
  };
}

export function planImage(raw: string, sceneZh: string, hint: LocalImageSettings["defaultStyle"], options?: PlanOptions) {
  const parsed = parseTranslation(raw);
  const resolvedSceneZh = (typeof parsed.scene_zh === "string" && parsed.scene_zh.trim()) || sceneZh;
  const plan = planTranslation(parsed, resolvedSceneZh, hint, options);
  if (!plan.tags && !plan.hadCjkLeakage) throw new Error("Empty translation.");
  return { ...plan, parsedSceneZh: typeof parsed.scene_zh === "string" && parsed.scene_zh.trim() ? parsed.scene_zh.trim() : undefined };
}

function joinUniqueTags(...groups: string[][]): string {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const group of groups) {
    for (const tag of group) {
      const key = tag.toLowerCase();
      if (!tag || seen.has(key)) continue;
      seen.add(key);
      tags.push(tag);
    }
  }
  return tags.join(", ");
}

function planTranslation(parsed: Record<string, unknown>, sceneZh: string, hint: LocalImageSettings["defaultStyle"],
  options?: PlanOptions) {
  const rawCount = parsed.people_count ?? parsed.char_count;
  const { tags: rawTags, framing, zones: regions, male_presence: rawMalePresence } = parsed;
  const slotClothing = readSlotString(parsed.clothing);
  const slotAction = readSlotString(parsed.action);
  const slotExpression = readSlotString(parsed.expression);
  const slotBackground = readSlotString(parsed.background);
  const rawSceneEn = readSlotString(parsed.scene_en);
  const sceneEn = sanitizeEnglishSentence(rawSceneEn);
  const isSlotFormat = rawTags === undefined && Boolean(slotClothing || slotAction || slotExpression || slotBackground || rawSceneEn);
  const flatSource = Array.isArray(rawTags) && rawTags.every(t => typeof t === "string") ? rawTags.join(", ") : rawTags;
  if (typeof rawCount !== "number" || !Number.isSafeInteger(rawCount) || rawCount < 0
    || (!isSlotFormat && typeof flatSource !== "string")) {
    throw new Error("Invalid translation.");
  }
  const combinedRawSource = isSlotFormat
    ? [slotClothing, slotAction, slotExpression, slotBackground, rawSceneEn].filter(Boolean).join(", ")
    : (flatSource as string);
  let count = rawCount > 6 ? inferCount(combinedRawSource, options?.expectedSolo ? 1 : Math.min(rawCount, 4)) : rawCount;
  const hadCjkLeakage = containsCjk(combinedRawSource) || (Array.isArray(regions) && regions.some(z => typeof z === "string" && containsCjk(z)));
  const turnText = [options?.userMessage, options?.sourceText].filter(Boolean).join(" ") || sceneZh;
  const context = [turnText, sceneZh].filter(Boolean).join(" ");
  const appearanceText = (options?.speakerAppearance ?? "") + " " + sceneZh;
  const adultPortrait = /成年/.test(appearanceText) && !/(?:少女|萝莉|幼女|小女孩|儿童)/.test(appearanceText);
  const maturePortrait = /(?:成熟|御姐|熟女|人妻)/.test(appearanceText) && !/(?:少女|萝莉|幼女|小女孩|儿童)/.test(appearanceText);
  const framingNorm = typeof framing === "string" ? framing.toLowerCase().replace("-", "_") : "";
  const malePresence = typeof rawMalePresence === "string" ? rawMalePresence.toLowerCase() : "";

  // Match AT MOST ONE primary explicit act strictly from THIS turn (UserMessage takes priority over AssistantReply).
  const matchedPrimaryAct = primaryExplicitActs.find(rule => options?.userMessage && rule.pattern.test(options.userMessage))
    ?? primaryExplicitActs.find(rule => rule.pattern.test(turnText));
  const matchedSoloPoses = matchedPrimaryAct ? [] : soloExplicitPoses.filter(rule => rule.pattern.test(turnText));
  const isSoloExhibition = !matchedPrimaryAct && (matchedSoloPoses.length > 0 || soloSelfDisplayRe.test(turnText))
    && !malePhysicalContactRe.test(turnText);
  const hasRealMaleContact = Boolean(matchedPrimaryAct) || malePhysicalContactRe.test(turnText);
  const falsePartialPov = options?.expectedSolo === true && malePresence === "partial_pov" && !hasRealMaleContact;
  if ((isSoloExhibition || falsePartialPov) && options?.expectedSolo && count > 1) {
    count = 1;
  }
  const isPartialMale = Boolean(matchedPrimaryAct && options?.expectedSolo)
    || (malePresence === "partial_pov" && !isSoloExhibition && (!options?.expectedSolo || hasRealMaleContact));
  const allowPhoneProp = phoneMentionRe.test(turnText);
  const blockHallucinatedDaylight = !daylightMentionRe.test(turnText) && moodyVenueMentionRe.test(turnText);
  const blockHallucinatedOutdoor = blockHallucinatedDaylight && !outdoorGardenMentionRe.test(turnText);
  let cleanSceneEn = !allowPhoneProp
    ? sceneEn.replace(/\b(?:while\s+)?(?:holding|gripping|clutching)\s+(?:a|her|the)\s+(?:smart)?phone(?:\s+in\s+(?:her\s+)?(?:left|right)\s+hand)?\b,?\s*/gi, "").replace(/\s+/g, " ").trim()
    : sceneEn;
  if (blockHallucinatedDaylight && cleanSceneEn) {
    cleanSceneEn = cleanSceneEn
      .split(/(?<=[.!?])\s+/)
      .filter(s => !hallucinatedDaylightTagRe.test(s) && !(blockHallucinatedOutdoor && hallucinatedOutdoorTagRe.test(s)))
      .join(" ")
      .trim();
  }
  const carryNude = (options?.stillNude || Boolean(options?.previousScene && undressedCueRe.test(options.previousScene)) || undressedCueRe.test(turnText))
    && !dressedCueRe.test(turnText);

  let tags = "";
  let rawTagCount = 0;
  let actionTagCount = 0;
  let faceExpressionTags: string[] = [];
  let lockedFaceTraits: string[] = [];
  let slotClothingParts: string[] = [];
  let slotActionParts: string[] = [];
  let slotBackgroundParts: string[] = [];
  let resolvedFramingTag: string[] = [];

  if (isSlotFormat) {
    let clothingParts = cleanSlotTags(slotClothing, count, sceneZh, 5);
    if (carryNude) clothingParts = clothingParts.filter(t => !phantomClothingWhenNude.test(t));
    if (!allowPhoneProp) clothingParts = clothingParts.filter(t => !hallucinatedPhoneTagRe.test(t));
    slotClothingParts = clothingParts;
    let actionParts = cleanSlotTags(slotAction, count, sceneZh, 6);
    if (!allowPhoneProp) actionParts = actionParts.filter(t => !hallucinatedPhoneTagRe.test(t));
    slotActionParts = actionParts;
    let rawExprParts = cleanSlotTags(slotExpression, count, sceneZh, 6);
    if (maturePortrait && !/(?:兴奋|激动|雀跃|欢呼)/.test(turnText)) {
      rawExprParts = rawExprParts.map(t => /^excited smile$/i.test(t) ? "confident warm smile" : (/^bright eyes$/i.test(t) ? "alluring gaze" : t));
    }
    let backgroundParts = cleanSlotTags(slotBackground, count, sceneZh, 6);
    if (blockHallucinatedDaylight) {
      backgroundParts = backgroundParts.filter(t => !hallucinatedDaylightTagRe.test(t) && !(blockHallucinatedOutdoor && hallucinatedOutdoorTagRe.test(t)));
      if (!backgroundParts.some(t => /\b(?:dim|warm|lamp|night|shadow|ambient|candle)\b/i.test(t))) {
        backgroundParts.push("dimly lit luxury interior", "warm golden wall sconces", "rich shadows");
      }
    }
    slotBackgroundParts = backgroundParts;
    rawTagCount = clothingParts.length + actionParts.length + rawExprParts.length + backgroundParts.length;
    actionTagCount = actionParts.length + (matchedPrimaryAct ? matchedPrimaryAct.tags.length : 0) + matchedSoloPoses.length;
    const cleanedExprParts = rawExprParts.filter(t => !abstractExpressionNoise.test(t));
    const anchoredExprParts = extractExpressionTags(turnText, cleanedExprParts);
    faceExpressionTags = [...cleanedExprParts, ...anchoredExprParts].slice(0, 8);
    const lockedAppearance = options?.speakerAppearance && (count <= 1 || isPartialMale)
      ? buildLockedAppearanceTags(options.speakerAppearance, maturePortrait)
      : (maturePortrait ? ["mature female", "tall adult woman", "refined mature face"] : []);
    lockedFaceTraits = lockedAppearance.filter(t => !/\b(?:breasts|chest|waist|legs)\b/i.test(t));
    const subjectTags = isPartialMale ? ["1girl", "1boy"] : (count <= 1 ? ["1girl"] : [`${count}people`]);
    const needsFullBodyPose = matchedSoloPoses.some(r => r.fullBody)
      || /\b(?:spread legs|spread pussy|kneeling|lying|on back|all fours|doggystyle|cowgirl position)\b/i.test(actionParts.join(", "));
    const framingTag = framingNorm === "close_up" ? ["close-up"]
      : framingNorm === "medium" ? [needsFullBodyPose ? "full body" : "cowboy shot"]
      : framingNorm === "full_body" ? ["full body"]
      : framingNorm === "landscape" ? ["wide shot"]
      : (needsFullBodyPose ? ["full body"] : []);
    resolvedFramingTag = framingTag;
    // Keep facial expression next to character identity for CLIP and FaceDetailer.
    tags = joinUniqueTags(subjectTags, lockedAppearance, faceExpressionTags, clothingParts, actionParts, backgroundParts, framingTag);
  } else {
    tags = sanitizeTags(flatSource as string, count, sceneZh);
    if (tags) tags = dropRepetitivePrefixSpam(tags.split(", ")).join(", ");
    rawTagCount = tags ? tags.split(",").filter(Boolean).length : 0;
    actionTagCount = rawTagCount;
  }

  if (tags) {
    let parts = tags.split(", ");
    let matchedExplicit = false;
    if (matchedPrimaryAct) {
      matchedExplicit = true;
      parts = parts.filter(tag => !matchedPrimaryAct.conflicts.test(tag)
        && !(/^kissing$/i.test(tag) && !/(?:亲吻|接吻|吻住)/.test(turnText)));
      const lower = new Set(parts.map(p => p.toLowerCase()));
      for (const add of matchedPrimaryAct.tags) {
        if (!lower.has(add)) { parts.push(add); lower.add(add); }
      }
      if (options?.expectedSolo && !lower.has("1boy")) {
        parts.splice(parts[0] && /^1girl$/i.test(parts[0]) ? 1 : 0, 0, "1boy");
        lower.add("1boy");
      }
      for (const add of ["penis", "pov", "partial male presence", "faceless male"]) {
        if (!lower.has(add)) { parts.push(add); lower.add(add); }
      }
    } else if (matchedSoloPoses.length) {
      matchedExplicit = true;
      parts = parts.filter(tag => !/^1boy$/i.test(tag));
      const lower = new Set(parts.map(p => p.toLowerCase()));
      for (const rule of matchedSoloPoses) {
        for (const add of rule.tags) {
          if (!lower.has(add)) { parts.push(add); lower.add(add); }
        }
      }
    }
    const lower = new Set(parts.map(p => p.toLowerCase()));
    if (isPartialMale) {
      for (const add of ["pov", "partial male presence", "faceless male"]) {
        if (!lower.has(add)) { parts.push(add); lower.add(add); }
      }
    }
    for (const [pattern, additions] of secondaryExplicitModifiers) {
      if (!pattern.test(turnText)) continue;
      matchedExplicit = true;
      for (const add of additions) {
        if (!lower.has(add)) { parts.push(add); lower.add(add); }
      }
    }
    if (carryNude) {
      matchedExplicit = true;
      for (const add of ["nude", "nipples"]) {
        if (!lower.has(add)) { parts.push(add); lower.add(add); }
      }
    }
    // Deterministic background fallback from THIS turn's concrete location (at most one primary venue so touring multiple rooms never merges them).
    const locSource = extractLocationHint(turnText) ? turnText : (options?.previousLocation ?? "");
    if (locSource || sceneZh) {
      for (const add of pickLocationTags(sceneZh, locSource, parts.join(", "))) {
        if (!lower.has(add)) { parts.push(add); lower.add(add); }
      }
    }
    if (matchedExplicit || /\b(?:nude|completely nude|naked|topless|bottomless|nipples|pussy|penis|fellatio|paizuri|handjob|footjob|sex(?!\s+toy)|vaginal|anal|cowgirl|doggystyle|missionary|cum|creampie|blowjob)\b/i.test(parts.join(", "))) {
      if ((options?.expectedSolo || isPartialMale) && !isSoloExhibition
        && /\b(?:penis|fellatio|paizuri|handjob|footjob|sex(?!\s+toy)|vaginal|anal|cowgirl|doggystyle|missionary|blowjob)\b/i.test(parts.join(", "))
        && !/\b(?:male face|boy face|handsome man|short hair boy|beard|mustache)\b/i.test(parts.join(", "))) {
        for (const add of ["partial male presence", "faceless male"]) {
          if (!lower.has(add)) { parts.push(add); lower.add(add); }
        }
      }
      for (const req of ["nsfw", "explicit", "uncensored"]) {
        if (!lower.has(req)) { parts.push(req); lower.add(req); }
      }
    }
    tags = parts.join(", ");
  }

  const traits = tags.replaceAll("_", " ");
  const explicitAct = /\b(?:explicit|nsfw|nude|completely nude|naked|topless|bottomless|nipples|pussy|sex|fellatio|oral|paizuri|handjob|footjob|penis|vaginal|anal|cowgirl|doggystyle|missionary|cum|creampie|blowjob)\b/i.test(traits)
    || /(?:用嘴|口交|含住|舔|骑乘|后入|插进|高潮|精液|全裸|赤裸|脱掉|脱光)/.test(turnText);
  const offscreenViewer = options?.expectedSolo === true
    && !explicitAct
    && !isPartialMale
    && (count === 2 || (/\b1girl\b/i.test(traits) && /\b1boy\b/i.test(traits)))
    && !/(?:两人|二人|情侣|拥抱|抱住|跨坐|亲吻|吻着|按在|压在|牵手|并肩|一起坐|面对面|男人|男子|少年|男性|他把|他伸手|他站|他坐)/.test(context)
    && /\b(?:1girl|mature female|adult woman|breasts?|bust|cleavage|dress|gown|skirt)\b/i.test(traits)
    && !/\b(?:boy|beard|mustache|moustache|man|male focus|2girls|2boys)\b/i.test(traits);
  if (offscreenViewer) {
    count = 1;
    tags = tags.split(", ").filter(tag => !/^1boy$/i.test(tag)).join(", ");
  }
  if (!isSlotFormat && tags && /(?:成熟|成年|御姐|熟女|人妻)/.test(appearanceText)) {
    const parts = tags.split(", ").filter(tag => {
      if (/^(?:loli|child)$/i.test(tag)) return false;
      if (maturePortrait && /^(?:adult|female|mature|woman)$/i.test(tag)) return false;
      return true;
    });
    const lower = new Set(parts.map(p => p.toLowerCase()));
    const insertAt = subjectCount.test(parts[0] ?? "") ? 1 : 0;
    const toInsert: string[] = [];
    if (!/\b(?:mature female|milf|adult woman)\b/i.test(parts.join(", "))) toInsert.push("mature female");
    if (maturePortrait) {
      if (!lower.has("tall adult woman") && !lower.has("adult woman")) toInsert.push("tall adult woman");
      if (!lower.has("refined mature face") && !lower.has("mature face")) toInsert.push("refined mature face");
    }
    if (toInsert.length) parts.splice(insertAt, 0, ...toInsert);
    tags = parts.join(", ");
  }
  const traitsForPov = tags.replaceAll("_", " ");
  const povPortrait = (options?.expectedSolo === true && (explicitAct || isPartialMale) && framingNorm !== "landscape" && /\bpov\b/i.test(traitsForPov));
  const isSoloOrPov = count <= 1 || povPortrait || isPartialMale;
  if (!isSlotFormat && tags && options?.speakerAppearance && isSoloOrPov) {
    const { hair, eye } = extractAppearanceAnchors(options.speakerAppearance);
    let parts = tags.split(", ");
    if (hair && !hair.match.test(tags)) {
      parts = parts.filter(tag => !hair.bare.test(tag) && !/^(?:(?:dark|light|pale|deep|bright|wine[- ]?)\s*)?(?:red|crimson|scarlet|burgundy|silver|white|black|blonde|blond|golden|pink|blue|purple|violet|lavender|brown|brunette|chestnut|green|emerald|grey|gray|orange)\s+hair$/i.test(tag));
      const existingLower = new Set(parts.map(p => p.toLowerCase()));
      const additions = hair.tags.filter(t => !existingLower.has(t));
      if (additions.length) {
        const hairIdx = parts.findIndex(p => /\bhair\b|\bponytail\b|\bbun\b|\bbraid\b/i.test(p));
        const insertAt = hairIdx >= 0 ? hairIdx : (subjectCount.test(parts[0] ?? "") ? 1 : 0);
        parts.splice(insertAt, 0, ...additions);
      }
    }
    if (eye && !eye.match.test(parts.join(", "))) {
      parts = parts.filter(tag => !/^(?:(?:dark|light|pale|deep|bright)\s*)?(?:amber|golden|gold|yellow|red|crimson|blue|sapphire|aqua|cyan|green|emerald|purple|violet|black|brown|grey|gray|silver|pink)\s+eyes$/i.test(tag));
      const insertAt = subjectCount.test(parts[0] ?? "") ? 1 : 0;
      parts.splice(insertAt, 0, eye.tag);
    }
    tags = parts.join(", ");
  }
  if (count === 1 && !subjectCount.test(tags) && /\b(?:mature female|breasts?|bust|cleavage|dress|gown|skirt)\b/i.test(tags)
    && !/\b(?:1boy|boy|man|men|male focus)\b/i.test(tags)) {
    tags = "1girl, " + tags;
  }
  const zones = (count === 3 || count === 4) && Array.isArray(regions) && regions.length === count
    ? regions.map((z: unknown) => typeof z === "string" ? sanitizeTags(z, count, sceneZh) : "") : [];
  let regionSpecs: RegionSpec[] = [];
  let resolvedAdultPortrait = adultPortrait;
  let resolvedMaturePortrait = maturePortrait;
  let avoidViewerGaze = false;

  const hasMaleCue = /\b(?:1boy|boy|man|men|male|penis)\b/i.test(combinedRawSource);
  const candidateOther = count === 2 && !isPartialMale && !hasMaleCue && options?.speakerAppearance && options?.otherPersonas?.length
    ? (options.otherPersonas.find(p => p.appearance && p.name && context.includes(p.name))
      ?? (options.otherPersonas.length === 1 && options.otherPersonas[0]?.appearance ? options.otherPersonas[0] : undefined))
    : undefined;

  if (candidateOther?.appearance && options?.speakerAppearance) {
    const first = { name: options.speakerName ?? "", appearance: options.speakerAppearance };
    const second = { name: candidateOther.name, appearance: candidateOther.appearance };
    const firstTall = isTallAppearance(first.appearance);
    const firstPetite = isPetiteAppearance(first.appearance);
    const secondTall = isTallAppearance(second.appearance);
    const secondPetite = isPetiteAppearance(second.appearance);
    const hasHeightContrast = (firstTall && secondPetite) || (firstPetite && secondTall);
    const [left, right] = firstPetite && secondTall ? [second, first] : [first, second];
    const leftTall = isTallAppearance(left.appearance);
    const leftPetite = isPetiteAppearance(left.appearance);
    const rightTall = isTallAppearance(right.appearance);
    const rightPetite = isPetiteAppearance(right.appearance);

    resolvedAdultPortrait = resolvedAdultPortrait || isAdultAppearance(second.appearance);
    resolvedMaturePortrait = resolvedMaturePortrait || isMatureAppearance(second.appearance);

    const isShuraba = shurabaCueRe.test(context);
    avoidViewerGaze = isShuraba || !/(?:盯着你|看着你|注视着你|望着你|仰望着你)/.test(context);
    const useSignatureOutfits = !carryNude && !customOutfitOverrideRe.test(turnText);
    const leftOutfit = useSignatureOutfits ? extractSignatureOutfitTags(left.appearance) : [];
    const rightOutfit = useSignatureOutfits ? extractSignatureOutfitTags(right.appearance) : [];

    const regWidth = 1280;
    const regHeight = 832;
    const leftW = align(regWidth * 0.5375);
    const rightX = regWidth - leftW;
    const petiteY = align(regHeight * 0.175);

    const buildSidePrompt = (side: { name: string; appearance: string }, sidePos: "left" | "right", outfit: string[], tall: boolean, petite: boolean) => {
      const sideMature = isMatureAppearance(side.appearance);
      const { hair, eye } = extractAppearanceAnchors(side.appearance);
      const isUltraBusty = /极饱满|爆乳/.test(side.appearance);
      const locked = buildLockedAppearanceTags(side.appearance, sideMature).map(tag => {
        if (eye && tag === eye.tag) return `(${tag}:1.25)`;
        if (hair && tag === hair.tags[0]) return `(${tag}:1.15)`;
        if (isUltraBusty && tag === "large breasts") return "(large breasts:1.12)";
        return tag;
      });
      const statureTags = hasHeightContrast
        ? (tall ? ["tall statuesque woman", "head near top of frame"] : ["noticeably shorter stature", "head noticeably lower", "standing beside taller woman"])
        : [];
      const gazeTags = avoidViewerGaze
        ? (sidePos === "left"
          ? (hasHeightContrast && tall ? ["looking right", "facing right", "looking down at shorter woman"] : ["looking right", "facing right"])
          : (hasHeightContrast && petite ? ["looking left", "facing left", "looking up at taller woman"] : ["looking left", "facing left"]))
        : [];
      const boostBust = isUltraBusty ? ["voluptuous shortstack figure"] : [];
      return joinUniqueTags(
        ["1girl", sidePos === "left" ? "on left side" : "on right side"],
        statureTags,
        locked,
        boostBust,
        outfit,
        gazeTags,
      );
    };

    regionSpecs = [
      {
        prompt: buildSidePrompt(left, "left", leftOutfit, leftTall, leftPetite),
        x: 0,
        y: hasHeightContrast && leftPetite ? petiteY : 0,
        width: leftW,
        height: hasHeightContrast && leftPetite ? regHeight - petiteY : regHeight,
        strength: 0.85,
      },
      {
        prompt: buildSidePrompt(right, "right", rightOutfit, rightTall, rightPetite),
        x: rightX,
        y: hasHeightContrast && rightPetite ? petiteY : 0,
        width: leftW,
        height: hasHeightContrast && rightPetite ? regHeight - petiteY : regHeight,
        strength: 0.85,
      },
    ];

    const dropGlobalClothing = leftOutfit.length > 0 && rightOutfit.length > 0
      ? new Set(slotClothingParts.map(t => t.toLowerCase()))
      : new Set<string>();
    const globalParts = tags.split(", ").filter(tag => {
      if (!tag || /^(?:solo|alone|1person|2people)$/i.test(tag)) return false;
      if (avoidViewerGaze && /^looking at viewer$/i.test(tag)) return false;
      if (dropGlobalClothing.has(tag.toLowerCase())) return false;
      return true;
    });
    const extraGlobal: string[] = [];
    if (!/\b2girls\b/i.test(globalParts.join(", "))) extraGlobal.push("2girls");
    if (hasHeightContrast) extraGlobal.push("height difference", "tall woman and shorter woman");
    if (isShuraba && /(?:推门|门缝|门后|开门|门口)/.test(context) && !/\bdoor\b/i.test(globalParts.join(", "))) {
      extraGlobal.push("half-open wooden door", "dramatic doorway confrontation");
    }
    if (isShuraba) extraGlobal.push("dramatic eye-line tension");
    tags = joinUniqueTags(extraGlobal, globalParts);
  }

  const text = (sceneZh + " " + tags).toLowerCase().replaceAll("_", " ");
  const style: Style = hint === "auto" ? autoStyle(text, count) : hint;
  const wide = framingNorm === "landscape" || text.includes("wide shot");
  const full = framingNorm === "full_body" || (framingNorm !== "close_up" && (style === "wai_day" || /全身|full body|head to toe|standing/.test(text)));
  const layoutCount = povPortrait || isPartialMale ? 1 : count;
  const allowSkinMode = options?.allowExplicitSkinMode ?? (hint === "auto" || isAnimaStyle(style));
  const explicitSkinMode = allowSkinMode && /\b(?:explicit|nude|completely nude|naked|topless|bottomless|nipples|pussy|penis|fellatio|paizuri|handjob|footjob|sex|vaginal|anal|cowgirl|doggystyle|missionary|cum|creampie|blowjob|spread pussy|object insertion)\b/i.test(tags);
  const facePrompt = (count <= 1 || isPartialMale) && (lockedFaceTraits.length || faceExpressionTags.length)
    ? joinUniqueTags(["1girl"], lockedFaceTraits, faceExpressionTags, explicitSkinMode ? ["nsfw"] : [])
    : undefined;
  // Clean scene-only prompt for SnapRef v3 Character & Style (omits appearance traits so SnapRef locks identity from reference image).
  const snaprefExplicitTags = [
    ...(matchedPrimaryAct ? [...matchedPrimaryAct.tags, "penis", "pov", "partial male presence", "faceless male"] : []),
    ...matchedSoloPoses.flatMap(r => [...r.tags]),
    ...(carryNude ? ["completely nude", "nude", "nipples"] : []),
    ...(explicitSkinMode ? ["nsfw", "explicit", "uncensored"] : []),
  ];
  const snaprefClothing = carryNude
    ? ["completely nude", "nude"]
    : (customOutfitOverrideRe.test(turnText) ? slotClothingParts : []);
  const locFallbackSource = extractLocationHint(turnText) ? turnText : (options?.previousLocation ?? "");
  const snaprefLocTags = pickLocationTags(sceneZh, locFallbackSource, slotBackgroundParts.join(", "));
  const snaprefIdentityAnchors = lockedFaceTraits.filter(t =>
    !/\bhair\b/i.test(t) && /\b(?:mature|adult woman|eyes|eyelashes|mole|glasses)\b/i.test(t),
  );
  const snaprefPrompt = isSlotFormat
    ? joinUniqueTags(
        isPartialMale ? ["exactly two people", "1girl", "1boy", "pov", "partial male presence", "faceless male"] : ["1girl", "solo"],
        snaprefIdentityAnchors,
        resolvedFramingTag,
        snaprefClothing,
        slotActionParts,
        faceExpressionTags,
        slotBackgroundParts,
        snaprefLocTags,
        snaprefExplicitTags,
      )
    : undefined;
  const baseCanvas = isAnimaStyle(style)
    ? (layoutCount >= 2 || (!offscreenViewer && !povPortrait && !isPartialMale && wide)
      ? { width: 1152, height: 832, scale: 0 }
      : { width: 832, height: 1216, scale: 0 })
    : (regionSpecs.length === 2
      ? { width: 1280, height: 832, scale: 1.35 }
      : canvas(layoutCount, !offscreenViewer && !povPortrait && !isPartialMale && wide, !offscreenViewer && !povPortrait && !isPartialMale && full));
  const finalZones = regionSpecs.length ? regionSpecs.map(r => r.prompt) : (zones.every(Boolean) ? zones : []);
  return {
    style, tags, rawTagCount, actionTagCount, isSlotFormat, isPartialMale, sceneEn: cleanSceneEn, snaprefPrompt,
    allowPhoneProp, zones: finalZones, regionSpecs, avoidViewerGaze, count, hadCjkLeakage,
    explicitSkinMode, maturePortrait: resolvedMaturePortrait, adultPortrait: resolvedAdultPortrait, facePrompt, ...baseCanvas,
  };
}

const align = (n: number) => Math.floor(n / 8) * 8;
type Node = { class_type: string; inputs: Record<string, unknown> };

export interface WorkflowRuntimeOptions {
  snaprefImage?: string;
}

export function buildImageWorkflow(plan: ReturnType<typeof planTranslation>, seed: number, runtime?: WorkflowRuntimeOptions) {
  const { width, height, scale, style, zones, regionSpecs, avoidViewerGaze, tags, count, explicitSkinMode, maturePortrait, adultPortrait, facePrompt, isPartialMale, sceneEn, snaprefPrompt, allowPhoneProp } = plan;
  if (isAnimaStyle(style)) {
    const preset = animaPresets[style];
    const useSnapRef = Boolean(runtime?.snaprefImage && preset.supportsSnapRefStyle && (count <= 1 || isPartialMale));
    const workflow: Record<string, Node> = {};
    const add = (id: number, class_type: string, inputs: Node["inputs"]) => {
      workflow[id] = { class_type, inputs };
      return [String(id), 0] as const;
    };
    let model = add(1, "UNETLoader", {
      unet_name: useSnapRef ? "anima-turbo-v1.2b.safetensors" : preset.unet,
      weight_dtype: "default",
    });
    let clip = add(2, "CLIPLoader", {
      clip_name: "qwen_3_06b_base.safetensors",
      type: "stable_diffusion",
      device: "default",
    });
    const vae = add(3, "VAELoader", { vae_name: "qwen_image_vae.safetensors" });
    // Always keep the style LoRAs (e.g. Uncle AI + Highres Boost) loaded even with SnapRef so Turbo retains full portrait-grade lighting & texture.
    for (const [i, [lora_name, strength]] of preset.loras.entries()) {
      model = add(50 + i, "LoraLoader", { model, clip, lora_name, strength_model: strength, strength_clip: strength });
      clip = [model[0], 1] as unknown as readonly [string, 0];
    }
    if (useSnapRef) {
      // Character-only mode lets Uncle AI + Highres Boost own rendering quality while SnapRef locks exact facial identity without neon blush/eye drift.
      model = add(20, "SnapRefSimple", {
        model, clip, vae,
        adapter: "snapref_v3.safetensors",
        reference: runtime!.snaprefImage,
        mode: "Character",
        strength: 0.85,
        fidelity: explicitSkinMode ? 0.70 : 0.75,
      });
    }
    const corePrompt = useSnapRef ? (snaprefPrompt || tags) : tags;
    const prefix = `${preset.prefix}masterpiece, best quality, score_7, `;
    const lightingPolish = /\b(?:sunlight|sunlit|sunny|daylight|blue sky|outdoor)\b/i.test(corePrompt)
      ? ""
      : ", warm ambient cinematic lighting, soft natural skin shading, rich deep shadows, intricate fabric detail";
    const sceneTail = sceneEn ? `. ${sceneEn}` : "";
    const positiveText = `${prefix}${corePrompt}${lightingPolish}${sceneTail} Single continuous scene.`;
    let negativeText = animaNegative;
    if (maturePortrait) negativeText += matureNegativeExtra;
    else if (adultPortrait) negativeText += adultNegativeExtra;
    if (!explicitSkinMode && !/\b(?:sweat|wet|oil|bath|water|rain)\b/i.test(corePrompt)) {
      negativeText += ", oily skin, overly glossy skin, plastic skin";
    }
    if (!allowPhoneProp) negativeText += ", phone, smartphone, cellphone";
    if (!isPartialMale && count <= 1) negativeText += ", floating hand, 1boy, male hand";
    if (explicitSkinMode) negativeText += ", censored, mosaic censoring, bar censor";
    if (isPartialMale) negativeText += ", male face";
    if (avoidViewerGaze) negativeText += ", looking at viewer";
    const positive = add(6, "CLIPTextEncode", { clip, text: positiveText });
    const negativeNode = add(7, "CLIPTextEncode", { clip, text: negativeText });
    const latent = add(5, "EmptyLatentImage", { width, height, batch_size: 1 });
    const samples = add(4, "KSampler", {
      model, positive, negative: negativeNode, latent_image: latent, seed,
      steps: useSnapRef ? 10 : preset.steps,
      cfg: useSnapRef ? 1.0 : preset.cfg,
      sampler_name: useSnapRef ? "euler" : preset.sampler,
      scheduler: "simple",
      denoise: 1,
    });
    const image = add(8, "VAEDecode", { samples, vae });
    add(9, "SaveImage", { filename_prefix: "tavern_" + style, images: image });
    return workflow;
  }
  const preset = presets[style];
  let loras: [string, number][];
  let suffix: string;
  if (explicitSkinMode) {
    const useLight = style === "wai_night" || style === "wai_dramatic" || maturePortrait;
    loras = useLight ? [[light, maturePortrait ? 0.28 : 0.25], [detail, 0.50]] : [[detail, 0.50]];
    suffix = useLight ? ", s1_dram" : "";
  } else if (maturePortrait && style !== "wai_raw") {
    loras = preset.loras.map(([name, strength]) => [
      name,
      name === gothic ? Math.min(strength, 0.20)
        : name === light ? Math.max(strength, 0.34)
        : name === detail ? Math.min(strength, 0.50)
        : strength,
    ]);
    if (!loras.some(([name]) => name === light)) loras.splice(loras.length - 1, 0, [light, 0.34]);
    suffix = preset.suffix.includes("s1_dram") ? preset.suffix : preset.suffix + ", s1_dram";
  } else if (adultPortrait && style !== "wai_raw") {
    loras = preset.loras.map(([name, strength]) => [
      name,
      name === gothic ? Math.min(strength, 0.24) : name === detail ? Math.min(strength, 0.50) : strength,
    ]);
    suffix = preset.suffix;
  } else {
    loras = preset.loras;
    suffix = preset.suffix;
  }
  const hasTwoRegions = Boolean(regionSpecs?.length === 2);
  let negativeText = maturePortrait ? negative + matureNegativeExtra : adultPortrait ? negative + adultNegativeExtra : negative;
  if (hasTwoRegions) negativeText += ", 1girl, solo, 3girls, crowd, gigantic breasts, hyper breasts, exaggerated breasts";
  if (avoidViewerGaze) negativeText += ", looking at viewer, eye contact with viewer";
  const faceBoost = style === "wai_raw" ? "" : (maturePortrait && !explicitSkinMode ? vnMatureFaceBoost : vnDefaultFaceBoost);
  const angleBoost = style !== "wai_raw" && !explicitSkinMode && count <= 1 && !/\b(?:close-up|from behind|back|doggystyle|lying|sitting|kneeling|three-quarter)\b/i.test(tags)
    ? ", slight three-quarter view, graceful relaxed pose"
    : "";
  const stylePolish = style === "wai_raw" ? "" : faceBoost + angleBoost + vnStyleTail;
  const workflow: Record<string, Node> = {};
  const add = (id: number, class_type: string, inputs: Node["inputs"]) => {
    workflow[id] = { class_type, inputs };
    return [String(id), 0] as const;
  };
  let model = add(4, "CheckpointLoaderSimple", { ckpt_name: "waiNSFWIllustrious_v140.safetensors" });
  let clip = ["4", 1];
  for (const [i, [lora_name, strength]] of loras.entries()) {
    model = add(50 + i, "LoraLoader", { model, clip, lora_name, strength_model: strength, strength_clip: strength });
    clip = [model[0], 1];
  }
  const encode = (id: number, text: string) => add(id, "CLIPTextEncode", {
    clip, text: "masterpiece, best quality, amazing quality, " + text + stylePolish + suffix,
  });
  const regionPolish = style === "wai_raw" ? "" : ", slender sculpted oval face, refined Japanese anime art style, glossy hair highlights, subtle skin sheen, rich deep shadows";
  const encodeRegion = (id: number, text: string) => add(id, "CLIPTextEncode", {
    clip, text: "masterpiece, best quality, amazing quality, " + text + regionPolish + suffix,
  });
  const global = encode(6, tags);
  let positive = global;
  if (regionSpecs?.length) {
    positive = add(100, "ConditioningSetArea", { conditioning: global, width, height, x: 0, y: 0, strength: 0.62 });
    for (const [i, region] of regionSpecs.entries()) {
      const id = 101 + i * 3;
      const area = add(id + 1, "ConditioningSetArea", {
        conditioning: encodeRegion(id, region.prompt),
        x: region.x, y: region.y, width: region.width, height: region.height, strength: region.strength,
      });
      positive = add(id + 2, "ConditioningCombine", { conditioning_1: positive, conditioning_2: area });
    }
  } else if (zones.length) {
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
  const sampler = { model, cfg: 5.2, sampler_name: "euler_ancestral", scheduler: "normal",
    positive: global, negative: add(7, "CLIPTextEncode", { text: negativeText, clip }) };
  const latent = add(5, "EmptyLatentImage", { width, height, batch_size: 1 });
  const samples = add(3, "KSampler", { ...sampler, seed, positive, steps: 22, denoise: 1, latent_image: latent });
  let image = add(8, "VAEDecode", { samples, vae });
  if (scale) {
    const pixels = add(30, "ImageScale", {
      image, upscale_method: "lanczos", width: align(width * scale), height: align(height * scale), crop: "disabled",
    });
    const latent_image = add(31, "VAEEncode", { pixels, vae });
    // Pass 2 uses the global conditioning only, blending away zone boundaries.
    const hiresDenoise = hasTwoRegions ? 0.33 : (count >= 3 ? 0.36 : 0.40);
    const refined = add(32, "KSampler", { ...sampler, latent_image, seed: seed + 7, steps: 10, denoise: hiresDenoise });
    image = add(33, "VAEDecode", { samples: refined, vae });
  }
  if (count <= 2) {
    const bbox_detector = add(20, "UltralyticsDetectorProvider", { model_name: "bbox/face_yolov8m.pt" });
    const facePositive = facePrompt ? encode(22, facePrompt) : global;
    const faceDenoise = hasTwoRegions ? 0.28 : (scale ? 0.40 : 0.42);
    image = add(21, "FaceDetailer", {
      ...sampler, positive: facePositive, image, clip, vae, bbox_detector, guide_size: 384, guide_size_for: true, max_size: 768,
      seed: seed + 1, steps: 10, denoise: faceDenoise, feather: 12, noise_mask: true, force_inpaint: true,
      bbox_threshold: 0.4, bbox_dilation: 16, bbox_crop_factor: 2, sam_detection_hint: "center-1",
      sam_dilation: 0, sam_threshold: 0.93, sam_bbox_expansion: 0, sam_mask_hint_threshold: 0.7,
      sam_mask_hint_use_negative: "False", drop_size: 10, wildcard: "", cycle: 1,
    });
  }
  add(9, "SaveImage", { filename_prefix: "tavern_" + style, images: image });
  return workflow;
}
