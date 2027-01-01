import { createHash } from "node:crypto";
import { classifyLocalSensitivity } from "../../../kernel/tool_gateway.ts";

export const json = (data: unknown, status = 200, extraHeaders?: Record<string, string>) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders } });
export const err = (message: string, status = 400) => json({ error: message }, status);

export const CAPABILITY_HEADERS = { Vary: "X-Alcor-Capabilities, X-Mori-Capabilities" };

export const sha256Text = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export function canonicalPayloadDigest(payload: object): string {
  const normalized = JSON.stringify(payload, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return sha256Text(normalized);
}

export function rejectIfSecretText(texts: ReadonlyArray<string | null | undefined>, fieldLabel: string): Response | null {
  const joined = texts.filter((t): t is string => typeof t === "string" && t.length > 0).join("\n");
  if (!joined) return null;
  const scan = classifyLocalSensitivity(joined);
  if (scan.level === "secret") {
    return err(`${fieldLabel} contains sensitive secret patterns and was rejected.`, 400);
  }
  return null;
}

export function readTraceId(headers: Headers): string | null {
  return headers.get("X-Alcor-Trace-Id") ?? headers.get("X-Trace-Id") ?? headers.get("X-Mori-Trace-Id");
}

export function withTraceHeaders(res: Response, traceId: string): Response {
  const headers = new Headers(res.headers);
  headers.set("X-Trace-Id", traceId);
  headers.set("X-Alcor-Trace-Id", traceId);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
