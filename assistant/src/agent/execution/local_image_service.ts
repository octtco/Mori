import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { createHash, randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { LocalImageSettings, MessageGeneratedImage, MessageRecord, PersonaCard, RuntimeEvent } from "../../types.ts";
import { resolveSideChatCapabilities, validSideId } from "../cognition/side_chat_policy.ts";
import {
  buildDirectorTranslationMessages, buildImageWorkflow, buildTranslationMessages, dressedCueRe,
  extractLocationHint, isAnimaStyle, isImageStyle, planDirectorImage, planImage, supportsSnapRefStyle, undressedCueRe,
  type DirectorTranslationInput,
} from "./local_image_workflow.ts";

const settingsKey = "local_image_settings_v1";
const defaults: LocalImageSettings = {
  enabled: false, comfyUrl: "http://DESKTOP-0NL6UE8.local:8188",
  promptLlmUrl: "http://DESKTOP-0NL6UE8.local:8081/v1/chat/completions",
  promptModel: "Huihui-Qwen3.5-4B-abliterated.Q4_K_M.gguf", defaultStyle: "auto", maxPerTurn: 1,
};
const maxBytes = 24 * 1024 * 1024;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const jpegSignature = Buffer.from("ffd8ff", "hex");
type Preview = { bytes: Buffer<ArrayBuffer>; contentType: "image/jpeg" | "image/png" };

async function transcodePreview(source: string, output: string) {
  if (process.platform !== "darwin") throw new Error("Preview unavailable.");
  const proc = Bun.spawn(["/usr/bin/sips", "-s", "format", "jpeg", "-s", "formatOptions", "82",
    "-Z", "1080", source, "--out", output], { stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill("SIGKILL"), 10_000);
  try {
    if (await proc.exited !== 0) throw new Error("Preview failed.");
  } finally { clearTimeout(timer); }
}

function readImageFile(file: string, signature: Buffer, headerOnly = false) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || fs.realpathSync(file) !== file) {
      throw new Error("Unsafe image file.");
    }
    const bytes = headerOnly ? Buffer.alloc(signature.length) : fs.readFileSync(fd);
    if (headerOnly) fs.readSync(fd, bytes);
    if (bytes.length > maxBytes || !bytes.subarray(0, signature.length).equals(signature)) {
      throw new Error(signature === pngSignature ? "Invalid PNG." : "Invalid JPEG.");
    }
    return { bytes, stat };
  } finally { fs.closeSync(fd); }
}

const privateIp = (host: string) => isIPv4(host) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.0\.0\.1$)/.test(host);

class UnsafeImageContent extends Error {}

function checkSecrets(text: string) {
  if (detectInlineSecretPattern([text]) || classifyLocalSensitivity(text).level === "secret") {
    throw new UnsafeImageContent("Credentials blocked for local image generation.");
  }
}

export function validateLanEndpointUrl(raw: string) {
  const match = typeof raw === "string" && /^http:\/\/(\[::1\]|[a-z\d.-]+)(?::([1-9]\d{0,4}))?(?:\/[a-z\d._~/-]*)?$/i.exec(raw);
  if (!match || Number(match[2] ?? 80) > 65535 || raw.length > 2048 || /\/\.{1,2}(?:\/|$)/.test(raw)) {
    throw new Error("Invalid LAN HTTP endpoint.");
  }
  const host = match[1]!.toLowerCase();
  const mdns = host.length <= 253 && /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+local$/.test(host);
  if (!mdns && host !== "localhost" && host !== "[::1]" && !privateIp(host)) throw new Error("LAN host required.");
  checkSecrets(raw);
  return new URL(raw);
}

function validateSettings(settings: LocalImageSettings) {
  if (Object.keys(settings).some(k => !Object.hasOwn(defaults, k)) || typeof settings.enabled !== "boolean"
    || !isImageStyle(settings.defaultStyle) || ![1, 2].includes(settings.maxPerTurn)
    || typeof settings.promptModel !== "string" || !settings.promptModel.trim() || settings.promptModel.length > 256
    || /\p{Cc}/u.test(settings.promptModel)) throw new Error("Invalid local image settings.");
  validateLanEndpointUrl(settings.comfyUrl);
  validateLanEndpointUrl(settings.promptLlmUrl);
  checkSecrets(settings.promptModel);
  return settings;
}

export type ImageFetch = (url: string, init: RequestInit) => Promise<Response>;

// Pin the checked address for the actual socket. No proxy environment, DNS re-resolution or redirect following.
async function directFetch(raw: string, init: RequestInit): Promise<Response> {
  const url = new URL(raw);
  let host = url.hostname;
  if (host === "localhost") host = "127.0.0.1";
  if (host === "[::1]") host = "::1";
  if (host.endsWith(".local")) host = (await lookup(host, { family: 4 })).address;
  if (host !== "::1" && !privateIp(host)) throw new Error("Non-LAN address.");
  const signal = init.signal!;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const customHeaders = init.headers && typeof init.headers === "object" && !Array.isArray(init.headers)
      ? init.headers as Record<string, string>
      : {};
    const contentType = customHeaders["Content-Type"] ?? customHeaders["content-type"] ?? "application/json";
    const req = http.request({
      host, port: Number(url.port || 80), path: url.pathname + url.search, method: init.method, agent: false, signal,
      headers: { Host: url.host, "Content-Type": contentType, "Accept-Encoding": "identity" },
    }, res => {
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        res.destroy();
        reject(new Error("Image endpoint rejected."));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) res.destroy(new Error("Response too large."));
        else chunks.push(chunk);
      });
      res.on("end", () => resolve(new Response(size ? Buffer.concat(chunks) : null)));
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

interface IllustrationInput {
  sessionId: string;
  messageId: string;
  sceneZh: string;
  userMessage?: string;
  refreshSceneZh?: boolean;
  styleHint?: string;
  seed?: number;
  personas: PersonaCard[];
  speakerPersonaId?: string;
  automatic?: boolean;
}
interface DirectorInput extends Omit<IllustrationInput, "sceneZh" | "seed" | "styleHint" | "userMessage" | "refreshSceneZh"> {
  userMessage: string;
  assistantReply: string;
  explicitDrawRequest?: boolean;
}
interface OutputImage { filename: string; subfolder?: string; type?: string }
interface HistoryItem { status?: { status_str?: string; completed?: boolean }; outputs?: Record<string, { images?: OutputImage[] }> }

export class LocalImageService {
  private queue = Promise.resolve();
  private readonly previewJobs = new Map<string, Promise<Preview | null>>();
  private readonly jobs = new Map<string, { sessionId: string; messageId: string; controller: AbortController; promptText: string }>();
  private readonly uploadedRefs = new Set<string>();
  private readSessionState?: (sessionId: string) => string | undefined;

  setSessionStateReader(reader: (sessionId: string) => string | undefined) {
    this.readSessionState = reader;
  }

  async requestStateExtraction(instructions: string, input: string, signal: AbortSignal) {
    const settings = this.getSettings();
    if (!settings.enabled) return null;
    const response = await this.request(settings.promptLlmUrl, AbortSignal.any([signal, AbortSignal.timeout(25_000)]), {
      model: settings.promptModel, temperature: 0.1, max_tokens: 768, stream: false,
      messages: [{ role: "system", content: instructions }, { role: "user", content: input }],
    });
    const result = await response.json() as { choices: { message: { content: string }; finish_reason?: string }[] };
    const choice = result.choices[0];
    return choice?.finish_reason === "length" ? null : choice?.message.content ?? null;
  }

  constructor(private readonly db: KernelDatabase, private readonly emit: (event: RuntimeEvent) => void,
    private readonly fetchImpl: ImageFetch = directFetch, private readonly transcode = transcodePreview) {}

  getSettings(): LocalImageSettings {
    const raw = this.db.getState(settingsKey);
    return raw == null ? { ...defaults } : validateSettings(JSON.parse(raw));
  }

  updateSettings(patch: Partial<LocalImageSettings>) {
    const settings = validateSettings({ ...this.getSettings(), ...patch });
    this.db.setState(settingsKey, JSON.stringify(settings));
    if (!settings.enabled) this.cancelAll();
    return settings;
  }

  isEnabled() { return this.getSettings().enabled; }
  whenIdle() { return this.queue; }

  private async request(url: string, signal: AbortSignal, payload?: unknown) {
    signal.throwIfAborted();
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    checkSecrets(url);
    if (body) checkSecrets(body);
    const res = await this.fetchImpl(url, { signal, redirect: "manual", credentials: "omit",
      method: body ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body });
    signal.throwIfAborted();
    if (!res.ok || res.redirected) {
      await res.body?.cancel();
      throw new Error("Image endpoint rejected.");
    }
    return res;
  }

  async checkHealth() {
    const { enabled, comfyUrl, promptLlmUrl } = this.getSettings();
    const probe = async (url: string) => {
      const attempts = new URL(url).hostname.endsWith(".local") ? 2 : 1;
      for (let i = 0; i < attempts; i++) {
        if (i) await delay(250);
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        // DNS lookup precedes the HTTP socket and does not accept an AbortSignal.
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error("Health probe timed out.");
            err.name = "TimeoutError";
            controller.abort(err);
            reject(err);
          }, 7000);
          timer.unref?.();
        });
        try {
          const res = await Promise.race([this.request(url, controller.signal), timeout]);
          await res.body?.cancel();
          return { ok: true };
        } catch { /* Retry only cold mDNS endpoints. */ } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      return { ok: false };
    };
    const [comfy, promptLlm] = await Promise.all([
      probe(comfyUrl.replace(/\/+$/, "") + "/api/system_stats"), probe(new URL("/health", promptLlmUrl).href),
    ]);
    return { enabled, comfy, promptLlm };
  }

  private personaRefDir(create: boolean) {
    let dir = fs.realpathSync(this.db.dataDir);
    for (const component of ["side_chat_images", "_persona_refs"]) {
      dir = path.join(dir, component);
      if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!fs.existsSync(dir) && !create) return null;
      if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error("Unsafe reference directory.");
      if (create) fs.chmodSync(dir, 0o700);
    }
    return dir;
  }

  readPersonaReference(personaId: string): { bytes: Buffer; remoteName: string } | null {
    if (!validSideId(personaId)) return null;
    const dir = this.personaRefDir(false);
    if (!dir) return null;
    const file = path.join(dir, personaId + ".png");
    if (!fs.existsSync(file)) return null;
    try {
      const { bytes } = readImageFile(file, pngSignature);
      const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
      return { bytes, remoteName: `pa_ref_${personaId}_${hash}.png` };
    } catch { return null; }
  }

  savePersonaReference(personaId: string, bytes: Buffer): { remoteName: string; sizeBytes: number } {
    if (!validSideId(personaId)) throw new Error("Invalid persona id.");
    if (bytes.length < 33 || bytes.length > maxBytes || !bytes.subarray(0, 8).equals(pngSignature)
      || bytes.toString("ascii", 12, 16) !== "IHDR" || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) {
      throw new Error("Invalid PNG reference.");
    }
    const dir = this.personaRefDir(true)!;
    const target = path.join(dir, personaId + ".png");
    const tmp = path.join(dir, `.ref-${personaId}-${crypto.randomUUID()}.png`);
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, target);
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
    return { remoteName: `pa_ref_${personaId}_${hash}.png`, sizeBytes: bytes.length };
  }

  private async ensureComfyReferenceUploaded(comfyBase: string, ref: { bytes: Buffer; remoteName: string }, signal: AbortSignal) {
    const cacheKey = `${comfyBase.replace(/\/+$/, "")}|${ref.remoteName}`;
    if (this.uploadedRefs.has(cacheKey)) return ref.remoteName;
    const url = comfyBase.replace(/\/+$/, "") + "/api/upload/image";
    checkSecrets(url);
    const boundary = "----AlcorSnapRefBoundary" + crypto.randomUUID().replaceAll("-", "");
    const header = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${ref.remoteName}"\r\nContent-Type: image/png\r\n\r\n`,
      "utf8",
    );
    const footer = Buffer.from(
      `\r\n--${boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n--${boundary}--\r\n`,
      "utf8",
    );
    const body = Buffer.concat([header, ref.bytes, footer]);
    signal.throwIfAborted();
    const res = await this.fetchImpl(url, {
      signal, redirect: "manual", credentials: "omit", method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
    signal.throwIfAborted();
    if (!res.ok || res.redirected) {
      await res.body?.cancel();
      throw new Error("Reference upload rejected.");
    }
    await res.body?.cancel();
    this.uploadedRefs.add(cacheKey);
    return ref.remoteName;
  }

  private directory(sessionId: string, create: boolean) {
    if (!validSideId(sessionId)) throw new Error("Invalid image session.");
    let dir = fs.realpathSync(this.db.dataDir);
    for (const component of ["side_chat_images", sessionId]) {
      dir = path.join(dir, component);
      if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!fs.existsSync(dir) && !create) return null;
      if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error("Unsafe image directory.");
      if (create) fs.chmodSync(dir, 0o700);
    }
    return dir;
  }

  readSessionImage(sessionId: string, imageId: string) {
    if (!validSideId(imageId)) throw new Error("Invalid image id.");
    const dir = this.directory(sessionId, false);
    if (!dir) return null;
    const file = path.join(dir, imageId + ".png");
    if (!fs.existsSync(file)) return null;
    return readImageFile(file, pngSignature).bytes;
  }

  async readSessionImagePreview(sessionId: string, imageId: string): Promise<Preview | null> {
    if (!validSideId(sessionId) || !validSideId(imageId)) return null;
    const key = sessionId + "/" + imageId;
    const dir = this.directory(sessionId, false);
    if (!dir) return null;
    const source = path.join(dir, imageId + ".png");
    const target = path.join(dir, imageId + ".preview.jpg");
    let original: fs.Stats;
    try {
      original = readImageFile(source, pngSignature, true).stat;
    } catch { return null; }
    const pending = this.previewJobs.get(key);
    if (pending) return pending;
    try {
      const cached = readImageFile(target, jpegSignature);
      if (cached.stat.mtimeMs >= original.mtimeMs) return { bytes: cached.bytes, contentType: "image/jpeg" };
    } catch {
      // Never follow or replace an unsafe cache entry. A corrupt regular file can be regenerated.
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) return null;
    }

    const generate = async (): Promise<Preview | null> => {
      const tmp = path.join(dir, ".preview-" + imageId + "-" + crypto.randomUUID() + ".jpg");
      const unchanged = () => {
        const current = fs.lstatSync(source, { throwIfNoEntry: false });
        return current?.isFile() && current.nlink === 1 && current.ino === original.ino
          && current.dev === original.dev && current.mtimeMs === original.mtimeMs && fs.realpathSync(source) === source;
      };
      try {
        await this.transcode(source, tmp);
        const { bytes } = readImageFile(tmp, jpegSignature);
        fs.chmodSync(tmp, 0o600);
        if (!unchanged()) return null;
        fs.renameSync(tmp, target);
        return { bytes, contentType: "image/jpeg" };
      } catch {
        if (!unchanged()) return null;
        return { bytes: readImageFile(source, pngSignature).bytes, contentType: "image/png" };
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    };
    const job = generate().finally(() => this.previewJobs.delete(key));
    this.previewJobs.set(key, job);
    return job;
  }

  private publish(message: MessageRecord, generatedImages: MessageGeneratedImage[] | undefined) {
    const updated = this.db.updateMessage(message.id, { metadata: { generatedImages } });
    this.emit({ type: "message.updated", sessionId: updated.sessionId, message: updated });
    return updated;
  }

  private complete(messageId: string, id: string, patch: Partial<MessageGeneratedImage>) {
    const msg = this.db.getMessage(messageId);
    const images = msg?.metadata.generatedImages;
    if (!msg || !images?.some(img => img.id === id)) return;
    this.publish(msg, images.map(img => img.id !== id ? img : { ...img, ...patch, completedAt: new Date().toISOString() }));
  }

  cancelSession(sessionId: string) {
    for (const [id, job] of this.jobs) {
      if (job.sessionId !== sessionId) continue;
      job.controller.abort();
      this.jobs.delete(id);
      this.complete(job.messageId, id, { status: "error", error: "生图已取消" });
    }
  }

  cancelAll() {
    for (const sid of new Set([...this.jobs.values()].map(job => job.sessionId))) this.cancelSession(sid);
  }

  purgeMessageImages(sessionId: string, messageIds: readonly string[]) {
    if (!messageIds.length || !validSideId(sessionId)) return;
    const ids = new Set(messageIds);
    for (const [jobId, job] of this.jobs) {
      if (job.sessionId !== sessionId || !ids.has(job.messageId)) continue;
      job.controller.abort();
      this.jobs.delete(jobId);
    }
    const dir = this.directory(sessionId, false);
    for (const messageId of ids) {
      const msg = this.db.getMessage(messageId);
      if (msg?.sessionId !== sessionId || !msg.metadata.generatedImages?.length) continue;
      if (dir) {
        for (const img of msg.metadata.generatedImages) {
          if (!validSideId(img.id)) continue;
          fs.rmSync(path.join(dir, img.id + ".png"), { force: true });
          fs.rmSync(path.join(dir, img.id + ".preview.jpg"), { force: true });
        }
      }
      this.publish(msg, undefined);
    }
  }

  purgeSessionImages(sessionId: string) {
    this.cancelSession(sessionId);
    const dir = this.directory(sessionId, false);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    for (const msg of this.db.listMessages(sessionId, { includeSuperseded: true })) {
      if (msg.metadata.generatedImages) this.publish(msg, undefined);
    }
  }

  scrubForForgetSync(input: { sessionIds: ReadonlySet<string>; messageIds: ReadonlySet<string>; matchTokens: readonly string[] }) {
    const sessions = new Set(input.sessionIds);
    for (const id of input.messageIds) {
      const msg = this.db.getMessage(id);
      if (msg) sessions.add(msg.sessionId);
    }
    if (input.matchTokens.length) {
      for (const job of this.jobs.values()) {
        if (input.matchTokens.some(t => t && job.promptText.includes(t))) sessions.add(job.sessionId);
      }
      const rows = this.db.raw.query<{ session_id: string; content: string; images: string }, []>(
        `SELECT session_id, content, json_extract(metadata_json, '$.generatedImages') AS images
         FROM messages WHERE json_valid(metadata_json) AND json_type(metadata_json, '$.generatedImages') = 'array'`).all();
      for (const row of rows) {
        if (input.matchTokens.some(t => t && (row.images.includes(t) || row.content.includes(t)))) sessions.add(row.session_id);
      }
    }
    const affected = new Set<string>();
    for (const sid of sessions) {
      if (!validSideId(sid) || this.db.getSession(sid)?.channel !== "web_sidechat") continue;
      this.purgeSessionImages(sid);
      affected.add(sid);
    }
    return affected;
  }

  scheduleIllustration(input: IllustrationInput) {
    return this.enqueueIllustration(input);
  }

  evaluateAndIllustrate(input: DirectorInput): void {
    if (!input.explicitDrawRequest && input.assistantReply.trim().length < 25
      && !/(?:穿|裙|袍|发|眼|眸|跪|坐|躺|站|笑|光|窗|床|桌|灯|雨|夜|阳光|丝|蕾丝|脸|手|腿|腰|胸)/.test(input.assistantReply)) return;
    this.enqueueIllustration(input);
  }

  private enqueueIllustration(input: IllustrationInput | DirectorInput) {
    const settings = this.getSettings();
    if (!settings.enabled) throw new Error("Local images disabled.");
    const { sessionId, messageId, personas } = input;
    const session = this.db.getSession(sessionId);
    const spec = resolveSideChatCapabilities(session).spec;
    const message = this.db.getMessage(messageId);
    if (!session || session.status !== "active" || !spec || spec.mode === "standard" || !validSideId(sessionId)
      || message?.sessionId !== sessionId || message.role !== "assistant" || message.status !== "committed" || message.metadata.superseded) {
      throw new Error("Invalid illustration target.");
    }
    if (input.automatic && spec.illustrationMode !== "model") throw new Error("Automatic illustration disabled.");
    const director = "assistantReply" in input;
    const seed = (!director ? input.seed : undefined) ?? randomInt(1, 2 ** 31);
    const sceneZh = director ? input.assistantReply : input.sceneZh.trim();
    const hint = director ? "auto" : input.styleHint ?? "auto";
    const requested = /^(day|night|glossy|dramatic|raw)$/.test(hint) ? "wai_" + hint : hint;
    const style = requested === "auto" ? settings.defaultStyle : requested;
    if ((!director && (!sceneZh || sceneZh.length > 4000)) || !isImageStyle(style)
      || !Number.isSafeInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER - 7) {
      throw new Error("Invalid illustration parameters.");
    }
    checkSecrets(sceneZh);
    if (director) checkSecrets(input.userMessage);
    const speaker = personas.find(p => p.id === input.speakerPersonaId)
      ?? (spec.mode === "chat_only" && personas.length === 1 ? personas[0] : undefined);
    const currentText = [director || input.userMessage ? input.userMessage : undefined, sceneZh].filter(Boolean).join(" ");
    let previousLocation: string | undefined;
    let stillNude = false;
    if (director || !input.automatic) {
      const history = this.db.listMessages(sessionId);
      const targetIdx = history.findIndex(m => m.id === messageId);
      const prior = (targetIdx > 0 ? history.slice(0, targetIdx) : [])
        .filter(m => (m.role === "assistant" || m.role === "user") && m.status === "committed" && !m.metadata.superseded)
        .slice(-6);
      if (!extractLocationHint(currentText)) {
        for (let i = prior.length - 1; i >= 0; i--) {
          const loc = extractLocationHint(prior[i]!.content)
            ?? prior[i]!.metadata.generatedImages?.map(img => extractLocationHint(img.sceneZh)).findLast(Boolean);
          if (loc) { previousLocation = loc; break; }
        }
      }
      if (!dressedCueRe.test(currentText) && !undressedCueRe.test(currentText)) {
        for (let i = prior.length - 1; i >= 0; i--) {
          const txt = prior[i]!.content + " " + (prior[i]!.metadata.generatedImages?.map(img => `${img.sceneZh} ${img.tags ?? ""}`).join(" ") ?? "");
          if (dressedCueRe.test(txt) && !undressedCueRe.test(txt)) break;
          if (undressedCueRe.test(txt)) { stillNude = true; break; }
        }
      }
    }
    const translationInput: DirectorTranslationInput = {
      sceneZh, mode: spec.mode === "group_chat" ? "group_chat" : "chat_only", speaker,
      otherPersonas: personas.filter(p => p !== speaker),
      currentState: this.readSessionState?.(sessionId),
      ...(previousLocation && { previousLocation }),
      ...(stillNude && { stillNude }),
      ...(director
        ? { userMessage: input.userMessage, explicitDrawRequest: input.explicitDrawRequest }
        : input.userMessage ? { userMessage: input.userMessage } : {}),
    };
    const buildMessages = director ? buildDirectorTranslationMessages : buildTranslationMessages;
    const messages = buildMessages(translationInput);
    checkSecrets(messages[1]!.content);
    const id = crypto.randomUUID();
    const controller = new AbortController();
    this.jobs.set(id, { controller, sessionId, messageId, promptText: messages[1]!.content });
    const append = (target: MessageRecord, image: Pick<MessageGeneratedImage, "sceneZh" | "style" | "status" | "error">) =>
      this.publish(target, [...(target.metadata.generatedImages ?? []), { id, seed, createdAt: new Date().toISOString(), ...image }]);
    let updated = message;
    if (!director) {
      try {
        const pendingCaption = input.refreshSceneZh ? "正在提炼当前画面…" : sceneZh;
        updated = append(message, { status: "pending", sceneZh: pendingCaption, style });
      } catch (error) {
        this.jobs.delete(id);
        throw error;
      }
    }
    this.queue = this.queue.then(async () => {
      if (controller.signal.aborted) return;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
      let stage = director ? "配图评估" : "提示词翻译";
      let published = !director;
      const currentTarget = () => {
        const target = this.db.getMessage(messageId);
        if (target?.status !== "committed" || target.metadata.superseded || target.sessionId !== sessionId) return;
        return target;
      };
      try {
        const translate = async (strictEnglishRetry: boolean) => {
          const response = await this.request(settings.promptLlmUrl, AbortSignal.any([signal, AbortSignal.timeout(45_000)]), {
            model: settings.promptModel, temperature: strictEnglishRetry ? 0.1 : (director ? 0.15 : 0.2),
            top_p: 0.9, frequency_penalty: 0.4, presence_penalty: 0.25, max_tokens: director ? 480 : 440, stream: false,
            messages: strictEnglishRetry ? buildMessages({ ...translationInput, strictEnglishRetry }) : messages,
          });
          const translation = await response.json() as { choices: { message: { content: string } }[] };
          const raw = translation.choices[0]!.message.content;
          checkSecrets(raw);
          const options = {
            expectedSolo: spec.mode === "chat_only",
            mode: translationInput.mode,
            speakerName: speaker?.name,
            speakerAppearance: speaker?.appearance,
            otherPersonas: translationInput.otherPersonas,
            userMessage: translationInput.userMessage, explicitDrawRequest: translationInput.explicitDrawRequest,
            previousLocation: translationInput.previousLocation, stillNude: translationInput.stillNude,
            sourceText: sceneZh,
          };
          if (director) return planDirectorImage(raw, sceneZh, style, options);
          const planned = planImage(raw, sceneZh, style, options);
          const finalSceneZh = input.refreshSceneZh && planned.parsedSceneZh ? planned.parsedSceneZh : sceneZh;
          return { shouldDraw: true as const, sceneZh: finalSceneZh, ...planned };
        };
        let plan = await translate(false);
        if (!plan.shouldDraw) return;
        signal.throwIfAborted();
        if (director) {
          const target = currentTarget();
          if (!target) return;
          append(target, { status: "pending", sceneZh: plan.sceneZh, style: plan.style });
          published = true;
        }
        const tagCount = plan.rawTagCount;
        const missingAction = plan.isSlotFormat && plan.actionTagCount === 0;
        if (plan.hadCjkLeakage || missingAction || (speaker?.appearance && tagCount < 6)) {
          try {
            const retry = await translate(true);
            if (retry.shouldDraw && retry.tags && !retry.hadCjkLeakage
              && (plan.hadCjkLeakage || retry.actionTagCount > plan.actionTagCount || retry.rawTagCount > tagCount)) plan = retry;
          } catch {
            // A failed refinement can still use the original translation unless the job was cancelled.
            signal.throwIfAborted();
          }
        }
        if (!plan.tags) throw new Error("Empty translation.");
        stage = "ComfyUI 渲染";
        let snaprefImage: string | undefined;
        if (isAnimaStyle(plan.style) && supportsSnapRefStyle(plan.style) && (plan.count <= 1 || plan.isPartialMale) && speaker?.id) {
          const ref = this.readPersonaReference(speaker.id);
          if (ref) {
            try {
              snaprefImage = await this.ensureComfyReferenceUploaded(settings.comfyUrl, ref, signal);
            } catch {
              signal.throwIfAborted();
              snaprefImage = undefined;
            }
          }
        }
        const bytes = await this.render(settings.comfyUrl, buildImageWorkflow(plan, seed, snaprefImage ? { snaprefImage } : undefined), signal);
        signal.throwIfAborted();
        stage = "图片保存";
        const file = path.join(this.directory(sessionId, true)!, id + ".png");
        const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
        this.complete(messageId, id, {
          status: "ready", sceneZh: plan.sceneZh, style: plan.style, tags: plan.tags, zones: plan.zones, sizeBytes: bytes.length,
          width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), mimeType: "image/png",
          imageUrl: `/api/side-chats/${sessionId}/images/${id}`,
        });
      } catch (cause) {
        if (controller.signal.aborted) return;
        const error = stage + (signal.aborted ? "超时" : "失败");
        if (published) {
          this.complete(messageId, id, { status: "error", error });
        } else if (director && input.explicitDrawRequest && !(cause instanceof UnsafeImageContent)) {
          const target = currentTarget();
          if (target) append(target, { status: "error", error, sceneZh: sceneZh.slice(0, 120), style });
        } else {
          console.warn("Side chat image evaluation failed.");
        }
      } finally { this.jobs.delete(id); }
    }).catch(() => {
      // A failed metadata write must not poison the serial queue for other sessions.
      console.error("Unable to persist local image job status.");
    });
    return updated;
  }

  private async render(base: string, prompt: ReturnType<typeof buildImageWorkflow>, signal: AbortSignal) {
    const api = base.replace(/\/+$/, "") + "/api/";
    const submit = await this.request(api + "prompt", signal, { prompt });
    const { prompt_id: pid } = await submit.json() as { prompt_id: string };
    if (!validSideId(pid)) throw new Error("Invalid prompt id.");
    const polling = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    let output: OutputImage | undefined;
    while (!output) {
      const response = await this.request(api + "history/" + pid, polling);
      const item = (await response.json() as Record<string, HistoryItem>)[pid];
      if (item?.status?.status_str === "error") throw new Error("Workflow failed.");
      output = item?.outputs?.["9"]?.images?.[0];
      if (!output && item?.status?.completed) throw new Error("Missing output.");
      if (!output) await delay(150, undefined, { signal: polling });
    }
    if (!/^[\w.-]+\.png$/i.test(output.filename) || (output.type && output.type !== "output") || output.subfolder) {
      throw new Error("Invalid ComfyUI output.");
    }
    const query = new URLSearchParams({ filename: output.filename, subfolder: "", type: "output" });
    const view = await this.request(api + "view?" + query, signal);
    const bytes = Buffer.from(await view.arrayBuffer());
    if (bytes.length < 33 || bytes.length > maxBytes || !bytes.subarray(0, 8).equals(pngSignature)
      || bytes.toString("ascii", 12, 16) !== "IHDR" || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) {
      throw new Error("Invalid PNG response.");
    }
    return bytes;
  }
}
