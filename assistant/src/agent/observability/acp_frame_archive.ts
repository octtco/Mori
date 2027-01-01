import { redactUnknown } from "./redaction.ts";

export interface AcpRawFrameEvent {
  direction: "outbound" | "inbound" | "meta";
  rpcId?: string | number | null;
  method?: string | null;
  eventKind?: string;
  payload: unknown;
  at?: string;
}

export interface AcpPersistedFrame {
  seq: number;
  at: string;
  direction: "outbound" | "inbound" | "meta";
  rpcId: string | number | null;
  method: string | null;
  eventKind?: string;
  payloadHash: string;
  payload: unknown;
}

const CRITICAL_METHODS = new Set([
  "initialize",
  "session/new",
  "session/load",
  "session/prompt",
  "session/request_permission",
  "permission_response",
  "session/cancel",
]);

const CRITICAL_EVENT_KINDS = new Set([
  "permission_request",
  "permission_response",
  "rpc_error",
  "rpc_timeout",
  "process_exit",
  "attempt_start",
  "attempt_finish",
  "worktree_snapshot",
  "stderr",
  "stdout_non_json",
  "recovery_detected",
]);

export function isCriticalFrame(ev: AcpRawFrameEvent): boolean {
  if (ev.method && CRITICAL_METHODS.has(ev.method)) return true;
  if (ev.eventKind && CRITICAL_EVENT_KINDS.has(ev.eventKind)) return true;
  if (ev.rpcId !== undefined && ev.rpcId !== null) return true;
  return false;
}

export const MAX_STORED_NDJSON_BYTES = 512 * 1024;

function isCriticalLine(line: string): boolean {
  try {
    const obj = JSON.parse(line) as Partial<AcpPersistedFrame>;
    if (typeof obj.method === "string" && CRITICAL_METHODS.has(obj.method)) return true;
    if (typeof obj.eventKind === "string" && CRITICAL_EVENT_KINDS.has(obj.eventKind)) return true;
    if (obj.rpcId !== undefined && obj.rpcId !== null) return true;
    // Preserve tool_call & terminal/failed tool_call_update frames for post-mortem diagnosis.
    if (obj.method === "session/update" && obj.payload && typeof obj.payload === "object") {
      const upd = (obj.payload as { update?: { sessionUpdate?: string; status?: string } }).update;
      if (upd?.sessionUpdate === "tool_call") return true;
      if (upd?.sessionUpdate === "tool_call_update" && (upd.status === "completed" || upd.status === "failed" || upd.status === "error")) {
        return true;
      }
    }
  } catch (parseErr) {
    void parseErr;
  }
  return false;
}

function shrinkSingleJsonLine(line: string, maxLineBytes: number): string {
  if (Buffer.byteLength(line, "utf8") <= maxLineBytes) return line;
  try {
    const parsed = JSON.parse(line);
    const compacted = JSON.stringify(
      redactUnknown(parsed, { maxStringChars: Math.max(128, Math.floor(maxLineBytes / 4)), markTruncated: true }).value,
    );
    if (Buffer.byteLength(compacted, "utf8") <= maxLineBytes) return compacted;
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    return JSON.stringify({
      seq: obj.seq ?? null,
      at: obj.at ?? null,
      direction: obj.direction ?? "meta",
      method: obj.method ?? null,
      eventKind: obj.eventKind ?? null,
      _truncated: true,
      originalBytes: Buffer.byteLength(line, "utf8"),
    });
  } catch (parseErr) {
    void parseErr;
    return JSON.stringify({
      _rawMalformedLine: true,
      _truncated: true,
      text: line.slice(0, Math.max(64, Math.min(512, maxLineBytes - 80))),
    });
  }
}

/**
 * Compacts oversized NDJSON (>512KB default) strictly on valid JSONL line boundaries while preserving:
 * - head window (~12.5% budget, e.g. attempt_start & initialize),
 * - critical middle frames (permission requests/responses, tool calls/errors, RPC errors, stderr, up to ~20% budget),
 * - tail window (~67.5% budget, guaranteeing process_exit & attempt_finish / recovery_detected are NEVER cut off).
 * Never slices mid-JSON!
 */
export function compactNdjsonForArchive(rawText: string, maxBytes = MAX_STORED_NDJSON_BYTES): string {
  const originalBytes = Buffer.byteLength(rawText, "utf8");
  if (originalBytes <= maxBytes) return rawText;

  const rawLines = rawText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (rawLines.length === 0) return "";

  const markerReserve = 280;
  const usable = Math.max(512, maxBytes - markerReserve);
  const maxSingleLineBytes = Math.max(256, Math.floor(usable * 0.45));
  const lines = rawLines.map((l) => shrinkSingleJsonLine(l, maxSingleLineBytes));

  // If shrinking oversized nested strings brought total within maxBytes, keep all lines intact!
  const rejoined = `${lines.join("\n")}\n`;
  if (Buffer.byteLength(rejoined, "utf8") <= maxBytes) return rejoined;

  const headBudget = Math.floor(usable * 0.125);
  const middleCriticalBudget = Math.floor(usable * 0.2);
  const tailBudget = usable - headBudget - middleCriticalBudget;

  const headLines: string[] = [];
  let headUsed = 0;
  let headEnd = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const lineBytes = Buffer.byteLength(lines[i]!, "utf8") + 1;
    if (headLines.length > 0 && headUsed + lineBytes > headBudget) break;
    headLines.push(lines[i]!);
    headUsed += lineBytes;
    headEnd = i + 1;
  }

  const tailLinesRev: string[] = [];
  let tailUsed = 0;
  let tailStart = lines.length;
  for (let i = lines.length - 1; i >= headEnd; i -= 1) {
    const lineBytes = Buffer.byteLength(lines[i]!, "utf8") + 1;
    if (tailLinesRev.length > 0 && tailUsed + lineBytes > tailBudget) break;
    tailLinesRev.push(lines[i]!);
    tailUsed += lineBytes;
    tailStart = i;
  }
  const tailLines = tailLinesRev.reverse();

  const middleCriticalLines: string[] = [];
  let midUsed = 0;
  let omittedLines = 0;
  for (let i = headEnd; i < tailStart; i += 1) {
    const line = lines[i]!;
    if (isCriticalLine(line)) {
      const lineBytes = Buffer.byteLength(line, "utf8") + 1;
      if (midUsed + lineBytes <= middleCriticalBudget) {
        middleCriticalLines.push(line);
        midUsed += lineBytes;
        continue;
      }
    }
    omittedLines += 1;
  }

  const marker = JSON.stringify({
    truncated: true,
    originalBytes,
    omittedLines,
    preservedHeadLines: headLines.length,
    preservedMiddleCriticalLines: middleCriticalLines.length,
    preservedTailLines: tailLines.length,
  });

  return [...headLines, ...middleCriticalLines, marker, ...tailLines].join("\n") + "\n";
}
