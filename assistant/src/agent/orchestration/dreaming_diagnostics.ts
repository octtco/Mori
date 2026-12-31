import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { AuditEventRecord, PersistedToolTraceEntry } from "../../types.ts";
import { redactSecretString } from "../observability/redaction.ts";
import type { TraceSpanRow } from "../observability/trace_queries.ts";
import type { DreamPainPointClassification, DreamTracePainPoint } from "./dreaming_contracts.ts";

export interface DreamGitDiffSummary {
  headSha: string | null;
  diffStat: string;
}

export const MAX_GIT_DIFF_BYTES = 6 * 1024;
export const MAX_NOTICE_CHARS = 160;

const EMPTY_TOOL_OUTPUT_RE =
  /(?:"(?:results|matches|entries|files|items|events|reminders|hits)"\s*:\s*\[\s*\]|"(?:count|total|matchCount|resultCount|hitCount)"\s*:\s*0\b|\b0\s+(?:results|matches|files|items)\b|未找到|没有找到|无匹配|空结果|no\s+(?:results|matches|files)\s+found)/i;

const TRUST_PROFILE_STRICTNESS: Readonly<Record<string, number>> = {
  strict: 2,
  balanced: 1,
  autonomous: 0,
};

const NEGATIVE_AUDIT_PATTERNS = [
  "correction",
  "user_corrected",
  "feedback",
  "rejected",
  "revoked",
  "egress_blocked",
];

export function sanitizeText(raw: string | null | undefined, maxChars = 400): string {
  const input = typeof raw === "string" ? raw : "";
  if (!input.trim()) return "";
  let clean = redactSecretString(input).value;
  if (detectInlineSecretPattern([clean]) || classifyLocalSensitivity(clean).level === "secret") {
    clean = clean
      .replace(/\bsk-(?:proj-|ant-|or-v1-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED:API_KEY]")
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED:PRIVATE_KEY]")
      .replace(/(?:密码|口令|\bpassword|\bpasscode)\s*[:：=]\s*[\x21-\x7e]{6,}/gi, "[REDACTED:PASSWORD]");
    if (detectInlineSecretPattern([clean]) || classifyLocalSensitivity(clean).level === "secret") {
      return "[REDACTED:SECRET]";
    }
  }
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

export function sanitizeSingleLine(raw: string | null | undefined, maxChars = MAX_NOTICE_CHARS): string {
  const collapsed = sanitizeText(raw, maxChars + 64).replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function truncateUtf8Bytes(raw: string, maxBytes: number): string {
  const buf = Buffer.from(raw, "utf8");
  if (buf.byteLength <= maxBytes) return raw;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return `${buf.subarray(0, end).toString("utf8").trimEnd()}\n…[truncated to ${maxBytes} bytes]`;
}

export function extractSpanToolName(span: TraceSpanRow): string | null {
  const summaryTool = span.summary.toolName ?? span.summary.tool ?? span.summary.name;
  if (typeof summaryTool === "string" && summaryTool.trim()) {
    return summaryTool.trim().slice(0, 80);
  }
  if (span.kind === "tool" && span.name.trim()) {
    return span.name.replace(/^tool[.:/]/, "").trim().slice(0, 80) || null;
  }
  return null;
}

export function extractSpanSampleMessage(span: TraceSpanRow): string | null {
  const candidates = [
    span.summary.errorMessage,
    span.summary.errorText,
    span.summary.error,
    span.summary.reason,
    span.summary.message,
    span.summary.detail,
    span.summary.summary,
    span.summary.note,
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim()) {
      const cleaned = sanitizeSingleLine(cand, 200);
      if (cleaned) return cleaned;
    }
  }
  return null;
}

export function extractSpanHttpStatus(span: TraceSpanRow): number | null {
  if (typeof span.summary.httpStatus === "number") return span.summary.httpStatus;
  if (typeof span.summary.statusCode === "number") return span.summary.statusCode;
  if (typeof span.summary.status === "number") return span.summary.status;
  return null;
}

export function extractSpanEffectiveDurationMs(span: TraceSpanRow): number | null {
  if (span.durationMs !== null && Number.isFinite(span.durationMs) && span.durationMs >= 0) {
    return Math.round(span.durationMs);
  }
  const summaryMs = span.summary.durationMs;
  if (typeof summaryMs === "number" && Number.isFinite(summaryMs) && summaryMs >= 0) {
    return Math.round(summaryMs);
  }
  return null;
}

export function isToolSpanEmptyResult(span: TraceSpanRow): boolean {
  if (span.summary.dataClass === "restricted") return false;
  const s = span.summary;
  if (s.empty === true || s.emptyResult === true) return true;
  for (const key of ["resultCount", "matchCount", "hitCount", "count", "total"] as const) {
    if (typeof s[key] === "number" && s[key] === 0) return true;
  }
  for (const key of ["outputPreview", "resultPreview", "summary", "detail", "message"] as const) {
    const val = s[key];
    if (typeof val === "string" && EMPTY_TOOL_OUTPUT_RE.test(val)) return true;
  }
  return false;
}

export function extractToolArgsTextFromSpan(span: TraceSpanRow): string {
  if (span.summary.dataClass === "restricted") return "";
  const parts: string[] = [];
  for (const key of ["argsSummary", "argsPreview", "query", "url", "argumentsJson", "input"] as const) {
    const v = span.summary[key];
    if (typeof v === "string" && v.trim()) parts.push(v);
  }
  if (span.summary.args && typeof span.summary.args === "object") {
    try {
      parts.push(JSON.stringify(span.summary.args));
    } catch {
      // Ignore non-serializable tool args objects.
    }
  } else if (typeof span.summary.args === "string" && span.summary.args.trim()) {
    parts.push(span.summary.args);
  }
  return parts.join(" ");
}

export function isToolTraceEntryEmptyResult(entry: PersistedToolTraceEntry): boolean {
  if (entry.dataClass === "restricted") return false;
  return typeof entry.outputPreview === "string" && EMPTY_TOOL_OUTPUT_RE.test(entry.outputPreview);
}

export function isWebLookupToolName(toolName: string | null | undefined): boolean {
  const normalized = (toolName ?? "").trim().toLowerCase();
  return normalized === "web_search" || normalized === "web_fetch";
}

export function extractTraceIdFromMessageMeta(meta: Record<string, unknown>): string | null {
  if (typeof meta.traceId === "string" && meta.traceId.trim()) return meta.traceId.trim();
  const carrier = meta._trace;
  if (carrier && typeof carrier === "object" && !Array.isArray(carrier)) {
    const tid = (carrier as Record<string, unknown>).traceId;
    if (typeof tid === "string" && tid.trim()) return tid.trim();
  }
  return null;
}

export function detectDefensivePolicyChange(ev: AuditEventRecord): string | null {
  const et = ev.eventType.toLowerCase();
  const payload = ev.payload ?? {};
  if (et === "permission_policy.profile_updated" || et === "policy.profile_updated") {
    const from = typeof payload.from === "string"
      ? payload.from.trim().toLowerCase()
      : (typeof payload.previousProfile === "string" ? payload.previousProfile.trim().toLowerCase() : "");
    const to = typeof payload.to === "string"
      ? payload.to.trim().toLowerCase()
      : (typeof payload.profile === "string" ? payload.profile.trim().toLowerCase() : "");
    if (!to || from === to) return null;
    const fromScore = TRUST_PROFILE_STRICTNESS[from];
    const toScore = TRUST_PROFILE_STRICTNESS[to];
    const loosened =
      (to === "autonomous" && from !== "autonomous")
      || (fromScore !== undefined && toScore !== undefined && toScore < fromScore);
    if (!loosened) return null;
    return sanitizeSingleLine(`权限策略放宽：trust profile ${from || "unknown"} -> ${to}`, 180);
  }
  if (et === "policy.rule_updated") {
    const mode = typeof payload.mode === "string" ? payload.mode.trim().toLowerCase() : "";
    const enabled = payload.enabled !== false;
    if (mode !== "auto_allow" || !enabled) return null;
    const toolName = typeof payload.toolName === "string" ? payload.toolName.trim() : "unknown";
    return sanitizeSingleLine(`权限策略放宽：工具 ${toolName} 设为 auto_allow`, 180);
  }
  if (et === "permission_policy.rule_added") {
    const decision = typeof payload.decision === "string" ? payload.decision.trim().toLowerCase() : "";
    if (decision !== "allow") return null;
    const pattern = typeof payload.pattern === "string" ? payload.pattern.trim() : "*";
    return sanitizeSingleLine(`权限策略放宽：新增持久 allow 规则 (${pattern})`, 180);
  }
  return null;
}

export function classifyTracePainPoint(input: {
  errorCode: string;
  spanKind: string;
  spanName: string;
  toolName: string | null;
  sampleMessage: string | null;
  httpStatus?: number | null;
}): DreamPainPointClassification {
  const code = input.errorCode.toLowerCase();
  const kind = input.spanKind.toLowerCase();
  const name = input.spanName.toLowerCase();
  const msg = (input.sampleMessage ?? "").toLowerCase();
  const hay = `${code} ${kind} ${name} ${msg}`;
  const httpStatus = input.httpStatus ?? null;

  // Expected human waits & approval expiries (NEVER route to agent_code_fix!).
  if (
    code === "expected_human_wait"
    || code === "acp_permission_expired"
    || code === "approval.resolved.expired"
    || name === "approval.resolved.expired"
    || (kind === "approval_resolved" && (name.includes("expired") || code.includes("expired") || msg.includes("expired")))
    || /(?:acp_permission_expired|approval\.resolved\.expired|approval_stale_expired|approval\s+request\s+expired|expired\s+past\s+expiresat|acp\s+permission\s+request\s+expired)/.test(hay)
  ) {
    return "expected_human_wait";
  }

  if (code === "low_prompt_cache_hit_rate" || name.startsWith("prompt_cache.")) {
    return "cache_efficiency_issue";
  }

  // Client connectivity & HTTP 404 noise (NEVER route to agent_code_fix or turn_loop.ts!).
  const isWsConnectivity =
    code === "ws.abnormal_close"
    || code === "ws.close_abnormal"
    || code === "client.ws_disconnect"
    || code === "ws_disconnect"
    || name === "ws.abnormal_close"
    || name === "ws.close_abnormal"
    || name === "client.ws_disconnect"
    || (/(?:\bws\b|ws[._-]|websocket)/.test(hay)
      && /(?:abnormal[_\s.-]?close|close[_\s.-]?abnormal|disconnect|inactivity[_\s.-]?timeout|idle[_\s.-]?timeout|pong[_\s.-]?timeout|closed?\s*\(\s*100[56]\s*\))/.test(hay))
    || (kind === "ws_connect" && /(?:inactivity|idle|timeout|disconnect|close)/.test(hay));
  if (isWsConnectivity) {
    return "client_connectivity";
  }

  const isHttpRequestSpan =
    kind === "http_request"
    || kind === "http"
    || name.startsWith("http.")
    || name.startsWith("http_")
    || /^(?:get|post|put|patch|delete|head|options)\s+\//.test(name);
  const isHttp404 =
    code === "http_404"
    || httpStatus === 404
    || /\bhttp[_\s]?404\b/.test(hay);
  if (isHttpRequestSpan && isHttp404) {
    return "client_connectivity";
  }

  // Budget cap / quota limit configured by the user (NEVER route to agent_code_fix!).
  if (
    code === "budget_exceeded"
    || code === "budgetexceedederror"
    || /(?:budget[_\s-]?exceeded|budgetexceedederror|daily[_\s-]?budget|research[_\s-]?budget|exceeds\s+turn\s+limit|超出(?:每日|单轮|后台研究)?预算|预算上限)/.test(hay)
  ) {
    return "config_or_credential_error";
  }

  // Config / credential / device-key / OS-permission errors (NEVER route to agent_code_fix!).
  const isBarkOrNotification = kind === "notification" || kind === "notification_delivery" || hay.includes("bark");
  const isConfigHttp = httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || /\bhttp[_\s]?40[013]\b/.test(hay);
  const hasConfigSignal = /(device[_\s-]?key|device[_\s-]?token|设备密钥|invalid[_\s-]?key|invalid[_\s-]?api[_\s-]?key|authentication_error|unauthorized|missing_secret|forbidden|permission_denied|未授权|暂不可读)/.test(hay);
  if ((isBarkOrNotification && (isConfigHttp || hasConfigSignal || code.includes("bark_failed"))) || (hasConfigSignal && !hay.includes("tool_policy"))) {
    if (!(isBarkOrNotification && /\b(50[0234]|network|timeout|econnreset|etimedout)\b/.test(hay))) {
      return "config_or_credential_error";
    }
  }
  if ((kind === "model" || code.startsWith("gateway.")) && (httpStatus === 401 || httpStatus === 403 || /\bhttp[_\s]?40[13]\b/.test(hay))) {
    return "config_or_credential_error";
  }

  // Provider transient / upstream rate-limit / 5xx network errors (not local tool bugs).
  const isProviderOrNetworkScope = kind === "provider_retry" || kind === "model" || code.startsWith("gateway.") || isBarkOrNotification;
  if (
    kind === "provider_retry"
    || (isProviderOrNetworkScope && (
      httpStatus === 429 || (httpStatus !== null && httpStatus >= 500 && httpStatus < 600)
      || /\b(429|500|502|503|504|overloaded|rate_limit|econnreset|etimedout|socket hang up|network_error|temporarily unavailable)\b/.test(hay)
    ))
  ) {
    return "provider_transient_error";
  }

  return "runtime_bug";
}

export function suggestFilesForPainPoint(painPoint: DreamTracePainPoint): string[] {
  const lowerCode = painPoint.errorCode.toLowerCase();
  const lowerKind = painPoint.spanKind.toLowerCase();
  const lowerName = painPoint.spanName.toLowerCase();
  const lowerTool = (painPoint.toolName ?? "").toLowerCase();

  if (painPoint.classification === "cache_efficiency_issue" || lowerCode === "low_prompt_cache_hit_rate") {
    return [
      "assistant/src/agent/core/context_builder.ts",
      "assistant/src/agent/providers/chat_completions.ts",
    ];
  }
  if (lowerKind === "notification" || lowerKind === "notification_delivery" || lowerCode.includes("bark") || lowerName.includes("notification")) {
    return ["assistant/src/agent/execution/notifications.ts"];
  }
  if (
    lowerCode === "orphaned_running_trace"
    || lowerCode === "stuck_running_trace"
    || lowerCode === "trace_carrier_invalid"
    || lowerKind === "orphan_reconciled"
    || lowerKind === "carrier_reconcile"
  ) {
    return [
      "assistant/src/agent/observability/trace_store.ts",
      "assistant/src/agent/observability/trace_context.ts",
    ];
  }
  if (lowerKind === "acp_execute" || lowerKind === "acp_tool" || lowerKind.startsWith("acp_") || lowerCode.includes("acp") || lowerName.includes("acp")) {
    return [
      "assistant/src/agent/orchestration/executors/acp_executor.ts",
      "assistant/src/agent/orchestration/executors/acp_client.ts",
    ];
  }
  if (lowerKind === "tool" || lowerTool) {
    if (lowerTool.startsWith("browser_")) {
      return ["assistant/src/agent/tools/browser_tools.ts", "assistant/src/agent/core/tool_executor.ts"];
    }
    if (lowerTool.startsWith("workspace_")) {
      return ["assistant/src/agent/tools/workspace.ts"];
    }
    if (lowerTool.startsWith("calendar_") || lowerTool.startsWith("reminder_")) {
      return ["assistant/src/agent/tools/macos_pim.ts"];
    }
    if (lowerTool.startsWith("web_")) {
      return ["assistant/src/agent/tools/web_tools.ts"];
    }
    if (lowerTool === "runtime_audit_inspect") {
      return ["assistant/src/agent/tools/runtime_inspect.ts"];
    }
    return ["assistant/src/agent/core/tool_executor.ts"];
  }
  if (lowerKind === "routine" || lowerKind === "routine_run" || lowerCode.startsWith("routine_")) {
    return ["assistant/src/agent/execution/routines.ts"];
  }
  if (lowerKind === "side_distill") {
    return ["assistant/src/agent/execution/side_chats.ts"];
  }
  if (lowerKind === "card_action" || lowerKind === "card_values") {
    return ["assistant/src/agent/cards/inline_cards_service.ts"];
  }
  if (lowerKind === "work_handoff" || lowerKind === "work_attempt" || lowerCode.startsWith("work_")) {
    return ["assistant/src/agent/execution/work_sessions.ts"];
  }
  if (lowerKind === "learning" || lowerKind === "learning_event" || lowerKind.startsWith("learning_")) {
    return ["assistant/src/agent/orchestration/learning_worker.ts"];
  }
  if (lowerKind === "dreaming" || lowerKind.startsWith("dreaming_")) {
    return ["assistant/src/agent/orchestration/dreaming_service.ts"];
  }
  if (lowerKind === "self_evolution" || lowerKind === "evolution_phase") {
    return [
      "assistant/src/agent/orchestration/auto_evolution_runner.ts",
      "assistant/src/agent/orchestration/self_evolution_service.ts",
    ];
  }
  if (lowerKind === "ws_connect" || lowerCode.startsWith("ws.")) {
    return ["assistant/src/agent/server/server.ts"];
  }
  if (lowerKind === "http_request" || lowerKind === "client_diagnostic" || lowerCode.startsWith("client.")) {
    return ["assistant/src/agent/server/routes.ts"];
  }
  if (lowerKind === "context" || lowerKind === "context_manifest") {
    return ["assistant/src/agent/core/context_builder.ts"];
  }
  if (lowerKind === "model" || lowerKind === "provider_retry" || lowerCode.startsWith("gateway.")) {
    return [
      "assistant/src/agent/providers/http_retry.ts",
      "assistant/src/agent/core/turn_loop.ts",
    ];
  }
  return ["assistant/src/agent/core/turn_loop.ts"];
}

export function runDefaultGitDiff(repoRoot: string, sinceSha: string | null): DreamGitDiffSummary {
  if (!repoRoot.trim() || !fs.existsSync(repoRoot)) {
    return { headSha: null, diffStat: "" };
  }
  try {
    const headRes = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (headRes.status !== 0) {
      return { headSha: null, diffStat: "" };
    }
    const headSha = headRes.stdout.trim() || null;
    if (!headSha) return { headSha: null, diffStat: "" };

    let rawDiff = "";
    if (sinceSha && sinceSha.trim()) {
      if (sinceSha.trim() === headSha) {
        return { headSha, diffStat: "" };
      }
      const verifyBase = spawnSync("git", ["-C", repoRoot, "rev-parse", "--verify", `${sinceSha.trim()}^{commit}`], {
        encoding: "utf8",
        timeout: 2000,
      });
      if (verifyBase.status === 0) {
        const diffRes = spawnSync("git", ["-C", repoRoot, "diff", "--stat", `${sinceSha.trim()}..${headSha}`], {
          encoding: "utf8",
          timeout: 4000,
        });
        rawDiff = diffRes.status === 0 ? diffRes.stdout : "";
      } else {
        const logRes = spawnSync("git", ["-C", repoRoot, "log", "-n", "5", "--oneline", "--stat"], {
          encoding: "utf8",
          timeout: 4000,
        });
        rawDiff = logRes.status === 0 ? logRes.stdout : "";
      }
    } else {
      const logRes = spawnSync("git", ["-C", repoRoot, "log", "-n", "5", "--oneline", "--stat"], {
        encoding: "utf8",
        timeout: 4000,
      });
      rawDiff = logRes.status === 0 ? logRes.stdout : "";
    }

    const redacted = redactSecretString(rawDiff.trim()).value;
    return {
      headSha,
      diffStat: truncateUtf8Bytes(redacted, MAX_GIT_DIFF_BYTES),
    };
  } catch {
    // Fail-open when git is unavailable or directory is not a git repository.
    return { headSha: null, diffStat: "" };
  }
}

export function isNegativeAuditEvent(event: AuditEventRecord): boolean {
  if (event.dataClass === "restricted") return false;
  if (event.eventType.startsWith("dreaming.")) return false;
  const lower = event.eventType.toLowerCase();
  return NEGATIVE_AUDIT_PATTERNS.some((pattern) => lower.includes(pattern));
}
