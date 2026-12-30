import http from "node:http";
import { Readable } from "node:stream";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { LocalModelPreset } from "../../types.ts";
import { parseSideChatSpec, validLocalPreset } from "../cognition/side_chat_policy.ts";

export class LocalModelConflict extends Error {}

const key = "local_model_presets_v1";
const agent = new http.Agent({ keepAlive: false });
export function normalizeLoopbackBaseUrl(raw: string) {
  const match = typeof raw === "string" && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/v1)?\/?$/.exec(raw);
  if (!match || Number(match[2]) > 65535) throw new Error("Explicit loopback HTTP host and port required.");
  const resolvedHost = match[1] === "[::1]" ? "::1" as const : "127.0.0.1" as const;
  const port = Number(match[2]);
  return { resolvedHost, port, baseUrl: `http://${resolvedHost === "::1" ? "[::1]" : resolvedHost}:${port}/v1` };
}

export async function loopbackFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const match = typeof input === "string" && /^(http:\/\/[^/]+)(\/v1\/(?:models|chat\/completions)|\/api\/tags)$/.exec(input);
  if (!match || (init.body != null && typeof init.body !== "string")) throw new Error("Invalid local request.");
  const { resolvedHost, port } = normalizeLoopbackBaseUrl(match[1]!);
  const signal = init.signal ?? AbortSignal.timeout(120_000);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: resolvedHost, port, agent, path: match[2], method: init.method ?? "GET", signal,
      headers: { "Content-Type": "application/json", "Accept-Encoding": "identity" },
    }, (res) => {
      const status = res.statusCode!;
      if (status >= 300 && status < 400) {
        res.destroy();
        reject(new Error("Local model redirect rejected."));
        return;
      }
      const body = status === 204 || status === 205 ? null : Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
      if (!body) res.resume();
      resolve(new Response(body, { status, headers: { "content-type": res.headers["content-type"] ?? "" } }));
    });
    req.on("error", reject);
    req.setTimeout(120_000, () => req.destroy(new Error("Local model timeout.")));
    req.end(init.body);
  });
}

export async function discoverLocalModels(raw: string, runtime: LocalModelPreset["runtime"]) {
  const { baseUrl } = normalizeLoopbackBaseUrl(raw);
  const ollama = runtime === "ollama";
  const url = ollama ? baseUrl.slice(0, -3) + "/api/tags" : baseUrl + "/models";
  const response = await loopbackFetch(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Local discovery failed (${response.status}).`);
  }
  const payload = await response.json() as { models?: {name: string}[]; data?: {id: string}[] };
  const names = ollama ? payload.models?.map(m => m.name) : payload.data?.map(m => m.id);
  if (!names?.every(name => typeof name === "string" && name.trim())) throw new Error("Invalid local model list.");
  return [...new Set(names)];
}

export async function smokeTestLocalModel(preset: LocalModelPreset) {
  const start = performance.now();
  const response = await loopbackFetch(preset.baseUrl + "/chat/completions", {
    method: "POST", signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({ model: preset.model, messages: [{ role: "user", content: "Reply OK." }], max_tokens: 32, stream: false }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Local inference failed.");
  }
  const payload = await response.json() as { choices?: { message?: { content?: string } }[] };
  const text = payload.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("No text reply.");
  return { ok: true, latencyMs: Math.round(performance.now() - start), replyPreview: Array.from(text.trim()).slice(0, 80).join(""), capabilities: { text: true } };
}

export class LocalModelStore {
  constructor(private readonly db: KernelDatabase) {}
  list(): LocalModelPreset[] {
    const presets = JSON.parse(this.db.getState(key) ?? "[]");
    if (!Array.isArray(presets) || !presets.every(validLocalPreset)) throw new Error("Corrupt local model presets.");
    return presets;
  }
  get(id: string) {
    const preset = this.list().find(p => p.presetId === id);
    if (!preset) throw new Error("Local preset not found.");
    return preset;
  }
  save(input: Partial<LocalModelPreset>, id?: string) {
    const previous = id ? this.get(id) : undefined;
    const { label, model, runtime, contextWindowTokens = 8192, baseUrl } = { ...previous, ...input };
    const preset = { presetId: id ?? crypto.randomUUID(), label, runtime, model, contextWindowTokens,
      ...normalizeLoopbackBaseUrl(baseUrl!) } as LocalModelPreset;
    if (!validLocalPreset(preset)) throw new Error("Invalid local model preset.");
    this.db.setState(key, JSON.stringify([...this.list().filter(p => p.presetId !== id), preset]));
    return preset;
  }
  dependentSessions(id: string) {
    this.get(id);
    return this.db.listSessions("bot", { includeSideChats: true }).filter((session) => {
      if (session.channel !== "web_sidechat") return false;
      const binding = parseSideChatSpec(session).spec?.modelBinding;
      return binding?.kind === "local_preset" && binding.presetId === id;
    });
  }
  delete(id: string, force = false, expectedCount?: number) {
    const count = this.dependentSessions(id).length;
    if (expectedCount !== undefined && expectedCount !== count) throw new LocalModelConflict("Bindings changed.");
    if (count && !force) throw new LocalModelConflict("Local preset is in use.");
    this.db.setState(key, JSON.stringify(this.list().filter(p => p.presetId !== id)));
  }
}
