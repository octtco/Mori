import type { AcpPermissionOption, AcpPermissionRequest, AcpToolCallInfo } from "../../contracts/acp.ts";
import { classifyLocalSensitivity } from "../../../kernel/tool_gateway.ts";
import type { ExecutionState, ToolExecutionStatus } from "../../../types.ts";
import type { ExternalExecutorUsage } from "../../extensions/types.ts";
import type { AcpPermissionResponse, AcpSessionUpdatePayload, AcpUsageMetrics } from "./acp_client.ts";
import {
  extractAcpPermissionCommand, RAW_INPUT_COMMAND_KEYS, RAW_INPUT_PATH_KEYS, SHELL_TOOL_KINDS,
  SHELL_TOOL_NAMES,
} from "../../execution/acp_action.ts";

export const MAX_ACP_RESULT_PREVIEW_CHARS = 800;

/**
 * Redacts credentials/secrets and bounds text previews persisted for ACP tool execution details.
 * Defense-in-depth: runs regex scrubbers first, then verifies via kernel `classifyLocalSensitivity`.
 */
export function redactAcpPreviewText(raw: string, maxChars = MAX_ACP_RESULT_PREVIEW_CHARS): string {
  let text = raw.replace(/\r\n/g, "\n").trim();
  if (!text) return "";

  text = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]")
    .replace(/\bAIza[0-9A-Za-z_-]{25,}\b/g, "[REDACTED_KEY]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_KEY]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi, "$1[REDACTED]")
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer[_-]?token|assistant[_-]?api[_-]?token|bark[_-]?key|secret[_-]?key|client[_-]?secret|password|passwd|passcode|token|secret)\b\s*[:=]\s*["']?)([^\s"',;}\n]{6,})(["']?)/gi,
      "$1[REDACTED]$3",
    );

  if (classifyLocalSensitivity(text).level === "secret") {
    return "[已脱敏：检测到疑似敏感凭证，已隐藏输出预览]";
  }

  if (text.length > maxChars) {
    return `${text.slice(0, Math.max(16, maxChars - 3)).trimEnd()}...`;
  }
  return text;
}

export function normalizeAcpToolStatus(rawStatus: string | undefined, prevStatus: ToolExecutionStatus | undefined): ToolExecutionStatus {
  const s = (rawStatus ?? "").trim().toLowerCase();
  if (s === "failed" || s === "error") return "failed";
  if (s === "rejected" || s === "denied" || s === "cancelled" || s === "canceled") return "rejected";
  if (s === "completed" || s === "done" || s === "succeeded" || s === "success" || s === "ok") return "completed";
  if (s === "awaiting_approval" || s === "waiting") return "awaiting_approval";
  if (s === "pending" || s === "running" || s === "in_progress" || s === "started" || s === "queued") {
    if (prevStatus === "completed" || prevStatus === "failed" || prevStatus === "rejected") return prevStatus;
    return "pending";
  }
  return prevStatus ?? "pending";
}

export function statusToExecutionState(status: ToolExecutionStatus): ExecutionState {
  if (status === "completed") return "succeeded";
  if (status === "failed") return "failed";
  if (status === "rejected") return "cancelled";
  if (status === "unknown") return "unknown";
  if (status === "pending") return "dispatching";
  return "not_started";
}

export function extractAcpResultPreview(u: AcpSessionUpdatePayload): string | null {
  let rawText = "";
  if (typeof u.rawOutput === "string") {
    rawText = u.rawOutput;
  } else if (u.rawOutput && typeof u.rawOutput === "object" && !Array.isArray(u.rawOutput)) {
    const obj = u.rawOutput as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ["stdout", "output", "text", "result", "message"] as const) {
      if (typeof obj[key] === "string" && obj[key].trim()) parts.push(obj[key].trim());
    }
    if (typeof obj.stderr === "string" && obj.stderr.trim()) {
      parts.push(parts.length > 0 ? `[stderr] ${obj.stderr.trim()}` : obj.stderr.trim());
    }
    rawText = parts.length > 0 ? parts.join("\n") : JSON.stringify(obj);
  } else if (u.rawOutput !== undefined && u.rawOutput !== null) {
    rawText = String(u.rawOutput);
  }

  if (!rawText.trim() && u.content) {
    if (!Array.isArray(u.content)) {
      if (typeof u.content.text === "string") rawText = u.content.text;
    } else {
      const blocks: string[] = [];
      for (const b of u.content) {
        if (!b || typeof b !== "object") continue;
        if (typeof b.text === "string" && b.text.trim()) {
          blocks.push(b.text.trim());
        } else if (b.content && typeof b.content.text === "string" && b.content.text.trim()) {
          blocks.push(b.content.text.trim());
        } else if (b.type === "diff" && typeof b.path === "string" && b.path.trim()) {
          blocks.push(`diff: ${b.path.trim()}`);
        }
      }
      rawText = blocks.join("\n");
    }
  }

  const preview = redactAcpPreviewText(rawText, MAX_ACP_RESULT_PREVIEW_CHARS);
  return preview || null;
}

function sanitizeRawInputObject(rawInput: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return {};
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(rawInput)) {
    if (count >= 12) break;
    if (v === undefined || v === null) continue;
    if (typeof v === "string") {
      out[k] = redactAcpPreviewText(v, 300);
      count += 1;
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
      count += 1;
    } else if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean")) {
      out[k] = v.slice(0, 8).map((x) => (typeof x === "string" ? redactAcpPreviewText(x, 120) : x));
      count += 1;
    }
  }
  return out;
}

export function buildStructuredAcpToolArgs(
  u: AcpSessionUpdatePayload,
  prevArgs: Record<string, unknown> | undefined,
  hint: AcpToolCallInfo | undefined,
): { args: Record<string, unknown>; extractedCommand: string | null; toolKind: string } {
  const args: Record<string, unknown> = {
    ...(prevArgs ?? {}),
    ...sanitizeRawInputObject(hint?.rawInput),
    ...sanitizeRawInputObject(u.rawInput),
  };

  const prevKind = typeof prevArgs?.kind === "string" ? prevArgs.kind : "";
  const toolKind = (u.kind || hint?.kind || prevKind || "other").trim().toLowerCase();
  const toolName = (u.name || hint?.name || "").trim().toLowerCase();
  const rawTitle = (u.title || hint?.title || u.name || hint?.name || (typeof prevArgs?.title === "string" ? prevArgs.title : "")).trim();

  const syntheticReq: AcpPermissionRequest = {
    requestId: u.toolCallId ?? "update",
    sessionId: "",
    title: rawTitle || undefined,
    toolCall: {
      toolCallId: u.toolCallId,
      title: u.title || hint?.title,
      name: u.name || hint?.name,
      kind: toolKind,
      rawInput: u.rawInput ?? hint?.rawInput,
      locations: u.locations ?? hint?.locations,
    },
    options: [],
  };

  const hasRawCommandKey = Boolean(
    (u.rawInput && RAW_INPUT_COMMAND_KEYS.some((k) => k in u.rawInput!))
    || (hint?.rawInput && RAW_INPUT_COMMAND_KEYS.some((k) => k in hint.rawInput!)),
  );
  const isShellLike = SHELL_TOOL_KINDS.has(toolKind) || SHELL_TOOL_NAMES.has(toolName);
  let extractedCommand: string | null = null;
  if (hasRawCommandKey || (isShellLike && !prevArgs?.command)) {
    extractedCommand = extractAcpPermissionCommand(syntheticReq);
  }
  if (!extractedCommand && typeof prevArgs?.command === "string" && prevArgs.command.trim()) {
    extractedCommand = prevArgs.command.trim();
  }

  const pathSet = new Set<string>();
  const addPath = (val: unknown): void => {
    if (typeof val === "string" && val.trim()) {
      const cleaned = redactAcpPreviewText(val.trim(), 240);
      if (cleaned) pathSet.add(cleaned);
    }
  };
  if (Array.isArray(prevArgs?.paths)) for (const p of prevArgs.paths) addPath(p);
  addPath(prevArgs?.path);
  for (const loc of hint?.locations ?? []) addPath(loc?.path);
  for (const loc of u.locations ?? []) addPath(loc?.path);
  if (Array.isArray(u.content)) {
    for (const block of u.content) {
      if (block?.type === "diff") addPath(block.path);
    }
  }
  for (const inputObj of [hint?.rawInput, u.rawInput]) {
    if (!inputObj || typeof inputObj !== "object") continue;
    for (const key of RAW_INPUT_PATH_KEYS) {
      addPath(inputObj[key]);
    }
    if (typeof inputObj.url === "string" && inputObj.url.trim()) {
      args.url = redactAcpPreviewText(inputObj.url.trim(), 300);
    } else if (typeof inputObj.Url === "string" && inputObj.Url.trim()) {
      args.url = redactAcpPreviewText(inputObj.Url.trim(), 300);
    }
    for (const qKey of ["query", "Query", "pattern", "Pattern"] as const) {
      if (typeof inputObj[qKey] === "string" && inputObj[qKey].trim()) {
        args.query = redactAcpPreviewText(inputObj[qKey].trim(), 240);
        break;
      }
    }
  }

  const paths = Array.from(pathSet).slice(0, 8);
  if (paths.length > 0) {
    args.paths = paths;
    args.path = paths[0]!;
  }
  if (extractedCommand) {
    args.command = redactAcpPreviewText(extractedCommand, 400);
  }
  if (rawTitle) {
    args.title = redactAcpPreviewText(rawTitle, 200);
  }
  if (toolKind) {
    args.kind = toolKind;
  }

  return { args, extractedCommand, toolKind };
}

export function normalizeUsage(raw?: AcpUsageMetrics): ExternalExecutorUsage | undefined {
  if (!raw) return undefined;
  return {
    inputTokens: Number(raw.inputTokens ?? 0),
    outputTokens: Number(raw.outputTokens ?? 0),
    thinkingTokens: Number(raw.thinkingTokens ?? 0),
    cacheReadTokens: Number(raw.cacheReadTokens ?? 0),
    totalTokens: Number(raw.totalTokens ?? 0),
  };
}

export function choosePermissionResponse(
  options: readonly AcpPermissionOption[],
  decision: "approved" | "rejected" | "cancelled",
  preferredOptionId?: string,
): AcpPermissionResponse {
  const allowed = (o: AcpPermissionOption) => decision === "approved" ? o.kind === "allow_once"
    : decision === "rejected" && (o.kind === "reject_once" || o.kind === "reject_always");
  const picked = options.find(o => o.optionId === preferredOptionId && allowed(o))
    ?? options.find(o => allowed(o) && o.kind !== "reject_always")
    ?? options.find(allowed);
  return picked ? { outcome: { outcome: "selected", optionId: picked.optionId } }
    : { outcome: { outcome: "cancelled" } };
}
