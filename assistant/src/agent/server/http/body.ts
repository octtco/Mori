import type { StoredDataClass } from "../../../types.ts";
import type { ApiRouterDeps } from "./contracts.ts";
import { json, err } from "./response.ts";

export const parseClass = (v: unknown): StoredDataClass | undefined => (v === "public" || v === "personal" || v === "restricted" ? v : undefined);

export function parseIfMatch(req: Request, bodyExpectedHash?: unknown): string | undefined {
  const fromBody = typeof bodyExpectedHash === "string" ? bodyExpectedHash.trim() : "";
  return fromBody || parseStrictIfMatch(req) || undefined;
}

// Preserve an explicitly quoted empty tag so it fails the version check.
export function parseStrictIfMatch(req: Request): string | undefined {
  const header = req.headers.get("If-Match")?.trim() ?? "";
  if (!header || header === "*") return undefined;
  return header.replace(/^W\//i, "").replace(/^"|"$/g, "").trim();
}

export async function readJson<T>(req: Request): Promise<T> {
  try { return (await req.json()) as T; }
  catch { throw new Error("Invalid JSON request body."); }
}

export async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  const parsed = await readJson<unknown>(req);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

// JSON.parse silently takes the last duplicate key. Scan only valid JSON and decode escaped keys.
export async function readModelBody<T>(req: Request): Promise<T> {
  const raw = await req.text();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error("Invalid JSON request body."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a JSON object.");
  const stack: Set<string>[] = [];
  for (const [token, key] of raw.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === "{") stack.push(new Set());
    else if (token === "}") stack.pop();
    else if (token.endsWith(":")) {
      const name = JSON.parse(key!) as string;
      const keys = stack.at(-1)!;
      if (keys.has(name)) throw new Error("Duplicate JSON field.");
      keys.add(name);
    }
  }
  return parsed as T;
}

export async function readPairingBody(req: Request): Promise<string | null> {
  const limit = 8192;
  if (Number(req.headers.get("content-length")) > limit) return null;
  if (!req.body) return "";
  // Unauthenticated exchanges may arrive chunked, without a declared length.
  const bytes = new Uint8Array(limit);
  let size = 0;
  for await (const chunk of req.body) {
    if (size + chunk.byteLength > limit) return null;
    bytes.set(chunk, size);
    size += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes.subarray(0, size));
}

export async function readOptionalJsonObject(req: Request): Promise<Record<string, unknown>> {
  return parseOptionalJsonObject(await req.text());
}

export function parseOptionalJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON request body.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export function parseAllowRestrictedFlag(
  raw: unknown,
  deps: Pick<ApiRouterDeps, "gateway">,
  fromQuery: boolean,
): { ok: true; allowRestricted: boolean } | { ok: false; response: Response } {
  let allowRestricted = false;
  if (fromQuery) {
    if (raw !== null && raw !== undefined && raw !== "") {
      if (raw !== "true" && raw !== "false") {
        return { ok: false, response: err("`allowRestricted` must be 'true' or 'false'.", 400) };
      }
      allowRestricted = raw === "true";
    }
  } else if (raw !== undefined) {
    if (typeof raw !== "boolean") {
      return { ok: false, response: err("`allowRestricted` must be a boolean.", 400) };
    }
    allowRestricted = raw;
  }
  if (allowRestricted && deps.gateway.getChannelDataScope("companion") === "public_only") {
    return {
      ok: false,
      response: json({ error: "Restricted context access is denied under public_only scope.", code: "RESTRICTED_DENIED" }, 403),
    };
  }
  return { ok: true, allowRestricted };
}
