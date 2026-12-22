import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern, type KernelGateway } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { AuditEventRecord, DeliveryFeedbackRecord } from "../../types.ts";
import type { CognitiveIndex } from "../cognition/cognitive_index.ts";
import type { FeedbackLedger } from "../cognition/feedback_ledger.ts";
import { countIndependentCandidateSupport } from "../cognition/markdown_vault.ts";
import { redactSecretString } from "../observability/redaction.ts";
import { getCurrentTraceContext, newSpanId, newTraceId, runWithTraceContext } from "../observability/trace_context.ts";
import type { TraceQueryService, TraceRunRow, TraceSpanRow } from "../observability/trace_queries.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import type { AcpCapabilityRosterSnapshot, AcpCapabilityStore } from "./acp_capability_store.ts";

export interface DreamGitDiffSummary {
  headSha: string | null;
  diffStat: string;
}

export interface DreamingServiceDeps {
  dataDir: string;
  db: KernelDatabase;
  cognitiveIndex: CognitiveIndex;
  feedbackLedger: FeedbackLedger;
  acpCapabilityStore: AcpCapabilityStore;
  traceQueries?: TraceQueryService;
  traceStore?: TraceStore;
  gateway?: KernelGateway;
  repoRoot?: string;
  now?: () => Date;
  gitDiffRunner?: (repoRoot: string, sinceSha: string | null) => DreamGitDiffSummary;
  cooldownHours?: number;
  enabled?: boolean;
}

export interface DreamStatusSnapshot {
  enabled: boolean;
  cooldownHours: number;
  lastRunAt: string | null;
  lastFingerprint: string | null;
  lastReportId: string | null;
  lastHeadSha: string | null;
  pendingNoticeCount: number;
}

export interface DreamPromotedPreference {
  candidateId: string;
  wikiId: string;
  title: string;
  supportCount: number;
}

export type DreamPainPointClassification =
  | "config_or_credential_error"
  | "expected_human_wait"
  | "provider_transient_error"
  | "cache_efficiency_issue"
  | "runtime_bug";

export interface DreamTracePainPoint {
  key: string;
  traceId: string;
  traceIds: string[];
  errorCode: string;
  toolName: string | null;
  spanKind: string;
  spanName: string;
  count: number;
  avgDurationMs: number | null;
  sampleMessage: string | null;
  classification?: DreamPainPointClassification;
  approvalWaitMs?: number | null;
}

export interface DreamAcpResearchItem {
  agentId: string;
  nodeId: string;
  version: string | null;
  previousVersion: string | null;
  versionChangedAt: string | null;
}

export interface DreamAcpLowPassItem {
  agentId: string;
  nodeId: string;
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  reworkCount: number;
  passRate: number;
}

export type DreamProposalCategory = "memory_or_prompt" | "agent_code_fix" | "acp_routing";

export interface DreamEvolutionProposalDraft {
  title: string;
  category: DreamProposalCategory;
  summary: string;
  rationale: string;
  evidenceRefs: string[];
  suggestedFiles: string[];
}

export interface DreamFeedbackSignal {
  id: string;
  source: "delivery_feedback" | "audit_event" | "turn_trace";
  taskId: string | null;
  ruleId: string | null;
  artifactId: string | null;
  kind: string;
  note: string | null;
  at: string;
}

export interface DreamCandidateSnapshotItem {
  id: string;
  title: string;
  version: number;
  contentHash: string;
  authority: string;
  supportCount: number;
  counterexampleCount: number;
  eligibleForPromotion: boolean;
}

export interface DreamFrozenSnapshot {
  capturedAt: string;
  windowHours: number;
  windowStartIso: string;
  tracePainPoints: DreamTracePainPoint[];
  slowOrFailedTraceCount: number;
  recentFeedback: DreamFeedbackSignal[];
  activeCandidates: DreamCandidateSnapshotItem[];
  acpResearchNeeded: DreamAcpResearchItem[];
  acpLowPassAgents: DreamAcpLowPassItem[];
  gitSummary: DreamGitDiffSummary;
}

export interface DreamSynthesisOutput {
  evolutionProposals?: DreamEvolutionProposalDraft[];
  oneLineNotice?: string | null;
  notes?: string[];
}

export interface DreamReportSummary {
  runId: string;
  createdAt: string;
  windowHours: number;
  inputFingerprint: string;
  headSha: string | null;
  promotedCount: number;
  painPointCount: number;
  acpResearchCount: number;
  proposalCount: number;
  oneLineNotice: string | null;
}

export interface DreamReport {
  runId: string;
  traceId?: string | null;
  createdAt: string;
  windowHours: number;
  inputFingerprint: string;
  headSha: string | null;
  gitDiffStat: string;
  promotedPreferences: DreamPromotedPreference[];
  mergedCandidateGroups: number;
  supersededCandidateIds: string[];
  tracePainPoints: DreamTracePainPoint[];
  feedbackSignals: DreamFeedbackSignal[];
  acpResearchNeeded: DreamAcpResearchItem[];
  acpLowPassAgents: DreamAcpLowPassItem[];
  evolutionProposals: DreamEvolutionProposalDraft[];
  oneLineNotice: string | null;
  notes: string[];
  reportJsonPath: string;
  reportMarkdownPath: string;
  reflectionMarkdownPath?: string;
}

export type DreamSkippedReason =
  | "disabled"
  | "restore_paused"
  | "pause_all_background"
  | "cooldown"
  | "unchanged_fingerprint";

export interface DreamRunOptions {
  force?: boolean;
  windowHours?: number;
  now?: Date;
  synthesizer?: (snapshot: DreamFrozenSnapshot) => Promise<Partial<DreamSynthesisOutput>>;
}

export interface DreamRunResult {
  ran: boolean;
  skippedReason?: DreamSkippedReason;
  report?: DreamReport;
  inputFingerprint?: string;
}

export type DreamTailNoticeSource = "dreaming" | "memory" | "evolution";
export type DreamTailNoticeVisibility = "primary_bot";

export interface DreamTailNoticeInput {
  id?: string;
  source: DreamTailNoticeSource;
  text: string;
  visibility?: DreamTailNoticeVisibility;
  createdAt?: string;
}

export interface DreamTailNoticeRecord {
  id: string;
  seq: number;
  source: DreamTailNoticeSource;
  text: string;
  visibility: DreamTailNoticeVisibility;
  createdAt: string;
}

interface PersistedDreamingState {
  schemaVersion: 1;
  lastRunAt: string | null;
  lastFingerprint: string | null;
  lastPostRunFingerprint: string | null;
  lastReportId: string | null;
  lastHeadSha: string | null;
  tailNotices: DreamTailNoticeRecord[];
  nextNoticeSeq: number;
  sessionNoticeCursors: Record<string, number>;
  sessionLastNoticeIds: Record<string, string>;
  updatedAt: string;
}

const DREAMING_STATE_KEY = "dreaming_state_v1";
const DEFAULT_COOLDOWN_HOURS = 4;
const DEFAULT_WINDOW_HOURS = 24;
const MAX_WINDOW_HOURS = 168;
const MAX_GIT_DIFF_BYTES = 6 * 1024;
const SLOW_TRACE_THRESHOLD_MS = 30_000;
const ACP_SLOW_ACTIVE_THRESHOLD_MS = 300_000;
const STUCK_RUNNING_THRESHOLD_MS = 30 * 60_000;
const MAX_TAIL_NOTICES = 5;
const MAX_SESSION_CURSORS = 200;
const MAX_NOTICE_CHARS = 160;
const VALID_RUN_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const VALID_NOTICE_SOURCES = new Set<DreamTailNoticeSource>(["dreaming", "memory", "evolution"]);
const VALID_PROPOSAL_CATEGORIES = new Set<DreamProposalCategory>(["memory_or_prompt", "agent_code_fix", "acp_routing"]);

const NEGATIVE_AUDIT_PATTERNS = [
  "correction",
  "user_corrected",
  "feedback",
  "rejected",
  "revoked",
  "egress_blocked",
];

function sanitizeText(raw: string | null | undefined, maxChars = 400): string {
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

function sanitizeSingleLine(raw: string | null | undefined, maxChars = MAX_NOTICE_CHARS): string {
  const collapsed = sanitizeText(raw, maxChars + 64).replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function truncateUtf8Bytes(raw: string, maxBytes: number): string {
  const buf = Buffer.from(raw, "utf8");
  if (buf.byteLength <= maxBytes) return raw;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return `${buf.subarray(0, end).toString("utf8").trimEnd()}\n…[truncated to ${maxBytes} bytes]`;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

function sha256Json(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(canonicalize(value)), "utf8").digest("hex");
}

function atomicWriteText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID().slice(0, 10)}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function formatLocalDateYmd(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function clampWindowHours(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_WINDOW_HOURS;
  return Math.min(MAX_WINDOW_HOURS, Math.max(1, Math.round(raw)));
}

function extractSpanToolName(span: TraceSpanRow): string | null {
  const summaryTool = span.summary.toolName ?? span.summary.tool ?? span.summary.name;
  if (typeof summaryTool === "string" && summaryTool.trim()) {
    return summaryTool.trim().slice(0, 80);
  }
  if (span.kind === "tool" && span.name.trim()) {
    return span.name.replace(/^tool[.:/]/, "").trim().slice(0, 80) || null;
  }
  return null;
}

function extractSpanSampleMessage(span: TraceSpanRow): string | null {
  const candidates = [
    span.summary.errorMessage,
    span.summary.error,
    span.summary.reason,
    span.summary.message,
    span.summary.detail,
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim()) {
      const cleaned = sanitizeSingleLine(cand, 200);
      if (cleaned) return cleaned;
    }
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

  if (code === "expected_human_wait") return "expected_human_wait";
  if (code === "low_prompt_cache_hit_rate" || name.startsWith("prompt_cache.")) {
    return "cache_efficiency_issue";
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

function suggestFilesForPainPoint(painPoint: DreamTracePainPoint): string[] {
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
  if (lowerKind === "client_diagnostic" || lowerCode.startsWith("client.")) {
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

function runDefaultGitDiff(repoRoot: string, sinceSha: string | null): DreamGitDiffSummary {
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

function isNegativeAuditEvent(event: AuditEventRecord): boolean {
  if (event.dataClass === "restricted") return false;
  if (event.eventType.startsWith("dreaming.")) return false;
  const lower = event.eventType.toLowerCase();
  return NEGATIVE_AUDIT_PATTERNS.some((pattern) => lower.includes(pattern));
}

function renderReportMarkdown(report: DreamReport): string {
  const lines: string[] = [
    `# Alcor Dreaming Report · ${report.runId}`,
    "",
    `- Created At: ${report.createdAt}`,
    `- Window: past ${report.windowHours}h`,
    `- Input Fingerprint: \`${report.inputFingerprint}\``,
    `- Git HEAD: \`${report.headSha ?? "n/a"}\``,
    ...(report.oneLineNotice ? [`- One-Line Notice: ${report.oneLineNotice}`] : ["- One-Line Notice: (quiet run)"]),
    "",
  ];

  lines.push("## Promoted Preferences");
  if (report.promotedPreferences.length === 0) {
    lines.push("- (none)");
  } else {
    for (const p of report.promotedPreferences) {
      lines.push(`- **${p.title}** (\`${p.wikiId}\`, from \`${p.candidateId}\`, support=${p.supportCount})`);
    }
  }
  if (report.mergedCandidateGroups > 0) {
    lines.push(`- Merged duplicate candidate groups: ${report.mergedCandidateGroups} (superseded: ${report.supersededCandidateIds.join(", ") || "none"})`);
  }
  lines.push("");

  lines.push("## Trace Pain Points");
  if (report.tracePainPoints.length === 0) {
    lines.push("- (none)");
  } else {
    for (const tp of report.tracePainPoints) {
      const clsTag = tp.classification ? ` {${tp.classification}}` : "";
      const toolTag = tp.toolName ? ` tool=\`${tp.toolName}\`` : "";
      const avgTag = tp.avgDurationMs !== null ? ` avg=${tp.avgDurationMs}ms` : "";
      const waitTag = tp.approvalWaitMs ? ` approvalWait=${tp.approvalWaitMs}ms` : "";
      const sampleTag = tp.sampleMessage ? ` — ${tp.sampleMessage}` : "";
      lines.push(`- [${tp.errorCode}]${clsTag} (${tp.spanKind}/${tp.spanName}${toolTag}) x${tp.count}${avgTag}${waitTag} | traces: ${tp.traceIds.slice(0, 5).map((id) => `\`${id}\``).join(", ")}${sampleTag}`);
    }
  }
  lines.push("");

  lines.push("## ACP Capability Watchlist");
  if (report.acpResearchNeeded.length === 0 && report.acpLowPassAgents.length === 0) {
    lines.push("- (all tracked ACP agents stable)");
  } else {
    for (const item of report.acpResearchNeeded) {
      lines.push(`- Version changed: \`${item.nodeId}/${item.agentId}\` (${item.previousVersion ?? "unknown"} -> ${item.version ?? "unknown"})`);
    }
    for (const lp of report.acpLowPassAgents) {
      lines.push(`- Low empirical pass rate: \`${lp.nodeId}/${lp.agentId}\` (${lp.completedRuns}/${lp.totalRuns} ok = ${Math.round(lp.passRate * 100)}%, failed=${lp.failedRuns}, rework=${lp.reworkCount})`);
    }
  }
  lines.push("");

  lines.push("## Evidence-Backed Evolution Proposals");
  if (report.evolutionProposals.length === 0) {
    lines.push("- (none)");
  } else {
    for (const prop of report.evolutionProposals) {
      lines.push(`### [${prop.category}] ${prop.title}`);
      lines.push(`- Summary: ${prop.summary}`);
      lines.push(`- Rationale: ${prop.rationale}`);
      lines.push(`- Evidence: ${prop.evidenceRefs.map((r) => `\`${r}\``).join(", ")}`);
      if (prop.suggestedFiles.length > 0) {
        lines.push(`- Suggested Files: ${prop.suggestedFiles.map((f) => `\`${f}\``).join(", ")}`);
      }
      lines.push("");
    }
  }

  if (report.feedbackSignals.length > 0) {
    lines.push("## Recent Negative / Correction Feedback");
    for (const fb of report.feedbackSignals.slice(0, 15)) {
      lines.push(`- [${fb.source}/${fb.kind}] id=\`${fb.id}\`${fb.taskId ? ` task=\`${fb.taskId}\`` : ""}${fb.note ? ` — ${fb.note}` : ""}`);
    }
    lines.push("");
  }

  if (report.gitDiffStat.trim()) {
    lines.push("## Bounded Git Diff Summary");
    lines.push("```text");
    lines.push(report.gitDiffStat.trim());
    lines.push("```");
    lines.push("");
  }

  if (report.notes.length > 0) {
    lines.push("## Notes");
    for (const n of report.notes) {
      lines.push(`- ${n}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function emptyState(): PersistedDreamingState {
  return {
    schemaVersion: 1,
    lastRunAt: null,
    lastFingerprint: null,
    lastPostRunFingerprint: null,
    lastReportId: null,
    lastHeadSha: null,
    tailNotices: [],
    nextNoticeSeq: 1,
    sessionNoticeCursors: {},
    sessionLastNoticeIds: {},
    updatedAt: new Date(0).toISOString(),
  };
}

/**
 * L3 Offline Self-Consolidation & Dreaming Service.
 * - Freezes bounded evidence snapshots from Traces, FeedbackLedger, CognitiveIndex candidates,
 *   AcpCapabilityStore, and read-only Git diffs.
 * - Enforces strict cooldown + SHA-256 input fingerprint zero-write no-op gating.
 * - Promotes repeatedly observed user candidates and emits strictly evidence-anchored evolution proposals.
 * - Maintains a cache-safe, consume-once-per-session tail notice queue in `state.json`
 *   (never mutating static System Prompt prefixes).
 */
export class DreamingService {
  private readonly dataDir: string;
  private readonly reportsDir: string;
  private readonly db: KernelDatabase;
  private readonly cognitiveIndex: CognitiveIndex;
  private readonly feedbackLedger: FeedbackLedger;
  private readonly acpCapabilityStore: AcpCapabilityStore;
  private readonly traceQueries?: TraceQueryService;
  private readonly traceStore?: TraceStore;
  private readonly gateway?: KernelGateway;
  private readonly repoRoot?: string;
  private readonly nowFn: () => Date;
  private readonly gitDiffRunner?: (repoRoot: string, sinceSha: string | null) => DreamGitDiffSummary;
  private readonly cooldownHours: number;
  private readonly enabled: boolean;
  private inFlightRun: Promise<DreamRunResult> | null = null;

  constructor(deps: DreamingServiceDeps) {
    this.dataDir = path.resolve(deps.dataDir);
    this.reportsDir = path.join(this.dataDir, "dreaming", "reports");
    this.db = deps.db;
    this.cognitiveIndex = deps.cognitiveIndex;
    this.feedbackLedger = deps.feedbackLedger;
    this.acpCapabilityStore = deps.acpCapabilityStore;
    this.traceQueries = deps.traceQueries;
    this.traceStore = deps.traceStore ?? deps.traceQueries?.getStore();
    this.gateway = deps.gateway;
    this.repoRoot = deps.repoRoot ? path.resolve(deps.repoRoot) : undefined;
    this.nowFn = deps.now ?? (() => new Date());
    this.gitDiffRunner = deps.gitDiffRunner;
    this.cooldownHours = typeof deps.cooldownHours === "number" && Number.isFinite(deps.cooldownHours) && deps.cooldownHours > 0
      ? deps.cooldownHours
      : DEFAULT_COOLDOWN_HOURS;
    this.enabled = deps.enabled !== false;
  }

  public getTraceStore(): TraceStore | undefined {
    return this.traceStore;
  }

  private loadState(): PersistedDreamingState {
    const raw = this.db.getState(DREAMING_STATE_KEY);
    if (!raw) return emptyState();
    try {
      const p = JSON.parse(raw) as Partial<PersistedDreamingState>;
      const notices: DreamTailNoticeRecord[] = [];
      let maxSeq = 0;
      if (Array.isArray(p.tailNotices)) {
        for (const item of p.tailNotices) {
          if (!item || typeof item !== "object") continue;
          const source = item.source as DreamTailNoticeSource;
          if (!VALID_NOTICE_SOURCES.has(source)) continue;
          const text = sanitizeSingleLine(typeof item.text === "string" ? item.text : "", 200);
          if (!text) continue;
          const seq = typeof item.seq === "number" && Number.isInteger(item.seq) && item.seq > 0
            ? item.seq
            : maxSeq + 1;
          if (seq > maxSeq) maxSeq = seq;
          notices.push({
            id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `notice_${seq}`,
            seq,
            source,
            text,
            visibility: "primary_bot",
            createdAt: typeof item.createdAt === "string" && item.createdAt.trim()
              ? item.createdAt.trim()
              : new Date(0).toISOString(),
          });
        }
      }
      notices.sort((a, b) => a.seq - b.seq);
      const trimmedNotices = notices.slice(-MAX_TAIL_NOTICES);
      const nextNoticeSeq = Math.max(
        maxSeq + 1,
        typeof p.nextNoticeSeq === "number" && Number.isInteger(p.nextNoticeSeq) && p.nextNoticeSeq > 0 ? p.nextNoticeSeq : 1,
      );

      const sessionNoticeCursors: Record<string, number> = {};
      if (p.sessionNoticeCursors && typeof p.sessionNoticeCursors === "object" && !Array.isArray(p.sessionNoticeCursors)) {
        for (const [k, v] of Object.entries(p.sessionNoticeCursors)) {
          if (k.trim() && typeof v === "number" && Number.isInteger(v) && v >= 0) {
            sessionNoticeCursors[k] = v;
          }
        }
      }

      const sessionLastNoticeIds: Record<string, string> = {};
      if (p.sessionLastNoticeIds && typeof p.sessionLastNoticeIds === "object" && !Array.isArray(p.sessionLastNoticeIds)) {
        for (const [k, v] of Object.entries(p.sessionLastNoticeIds)) {
          if (k.trim() && typeof v === "string" && v.trim()) {
            sessionLastNoticeIds[k] = v.trim();
          }
        }
      }

      return {
        schemaVersion: 1,
        lastRunAt: typeof p.lastRunAt === "string" && p.lastRunAt.trim() ? p.lastRunAt.trim() : null,
        lastFingerprint: typeof p.lastFingerprint === "string" && p.lastFingerprint.trim() ? p.lastFingerprint.trim() : null,
        lastPostRunFingerprint: typeof p.lastPostRunFingerprint === "string" && p.lastPostRunFingerprint.trim()
          ? p.lastPostRunFingerprint.trim()
          : (typeof p.lastFingerprint === "string" && p.lastFingerprint.trim() ? p.lastFingerprint.trim() : null),
        lastReportId: typeof p.lastReportId === "string" && p.lastReportId.trim() ? p.lastReportId.trim() : null,
        lastHeadSha: typeof p.lastHeadSha === "string" && p.lastHeadSha.trim() ? p.lastHeadSha.trim() : null,
        tailNotices: trimmedNotices,
        nextNoticeSeq,
        sessionNoticeCursors,
        sessionLastNoticeIds,
        updatedAt: typeof p.updatedAt === "string" && p.updatedAt.trim() ? p.updatedAt.trim() : new Date(0).toISOString(),
      };
    } catch {
      // Corrupt dreaming state recovers cleanly to empty defaults.
      return emptyState();
    }
  }

  private saveState(state: PersistedDreamingState, nowIso: string): void {
    state.updatedAt = nowIso;
    if (state.tailNotices.length > MAX_TAIL_NOTICES) {
      state.tailNotices = state.tailNotices.slice(-MAX_TAIL_NOTICES);
    }
    const cursorEntries = Object.entries(state.sessionNoticeCursors);
    if (cursorEntries.length > MAX_SESSION_CURSORS) {
      const keep = cursorEntries.slice(-MAX_SESSION_CURSORS);
      state.sessionNoticeCursors = Object.fromEntries(keep);
      const keepSet = new Set(keep.map(([k]) => k));
      state.sessionLastNoticeIds = Object.fromEntries(
        Object.entries(state.sessionLastNoticeIds).filter(([k]) => keepSet.has(k)),
      );
    }
    this.db.setState(DREAMING_STATE_KEY, JSON.stringify(state));
  }

  public getStatus(): DreamStatusSnapshot {
    const state = this.loadState();
    return {
      enabled: this.enabled,
      cooldownHours: this.cooldownHours,
      lastRunAt: state.lastRunAt,
      lastFingerprint: state.lastFingerprint,
      lastReportId: state.lastReportId,
      lastHeadSha: state.lastHeadSha,
      pendingNoticeCount: state.tailNotices.length,
    };
  }

  public listReports(limit = 20): DreamReportSummary[] {
    if (!fs.existsSync(this.reportsDir)) return [];
    const maxItems = Math.min(100, Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : 20)));
    const entries = fs.readdirSync(this.reportsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".json"));
    const summaries: DreamReportSummary[] = [];

    for (const entry of entries) {
      const fullPath = path.join(this.reportsDir, entry.name);
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8")) as Partial<DreamReport>;
        if (typeof parsed.runId !== "string" || typeof parsed.createdAt !== "string") continue;
        summaries.push({
          runId: parsed.runId,
          createdAt: parsed.createdAt,
          windowHours: typeof parsed.windowHours === "number" ? parsed.windowHours : DEFAULT_WINDOW_HOURS,
          inputFingerprint: typeof parsed.inputFingerprint === "string" ? parsed.inputFingerprint : "",
          headSha: typeof parsed.headSha === "string" ? parsed.headSha : null,
          promotedCount: Array.isArray(parsed.promotedPreferences) ? parsed.promotedPreferences.length : 0,
          painPointCount: Array.isArray(parsed.tracePainPoints) ? parsed.tracePainPoints.length : 0,
          acpResearchCount: Array.isArray(parsed.acpResearchNeeded) ? parsed.acpResearchNeeded.length : 0,
          proposalCount: Array.isArray(parsed.evolutionProposals) ? parsed.evolutionProposals.length : 0,
          oneLineNotice: typeof parsed.oneLineNotice === "string" ? parsed.oneLineNotice : null,
        });
      } catch {
        // Ignore corrupt or partially unreadable report JSON files during listing.
      }
    }

    summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId));
    return summaries.slice(0, maxItems);
  }

  public getReport(runId: string): DreamReport | null {
    const clean = runId.trim();
    if (!VALID_RUN_ID_RE.test(clean)) return null;
    const jsonPath = path.join(this.reportsDir, `${clean}.json`);
    if (!fs.existsSync(jsonPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as DreamReport;
      return parsed && typeof parsed.runId === "string" ? parsed : null;
    } catch {
      // Corrupt report JSON returns null rather than crashing callers.
      return null;
    }
  }

  public enqueueTailNotice(notice: DreamTailNoticeInput): void {
    const source = VALID_NOTICE_SOURCES.has(notice.source) ? notice.source : "dreaming";
    const text = sanitizeSingleLine(notice.text, MAX_NOTICE_CHARS);
    if (!text) return;

    const nowIso = notice.createdAt?.trim() || this.nowFn().toISOString();
    const state = this.loadState();
    const explicitId = notice.id?.trim();

    // Deduplicate by explicit id OR identical (source, normalized text) already in queue.
    const duplicate = state.tailNotices.some(
      (n) => (explicitId && n.id === explicitId) || (n.source === source && n.text === text),
    );
    if (duplicate) return;

    const seq = state.nextNoticeSeq;
    state.nextNoticeSeq = seq + 1;
    const id = explicitId || `dnotice_${seq}_${crypto.randomUUID().slice(0, 6)}`;
    const visibility: DreamTailNoticeVisibility = notice.visibility ?? "primary_bot";
    state.tailNotices.push({ id, seq, source, text, visibility, createdAt: nowIso });
    if (state.tailNotices.length > MAX_TAIL_NOTICES) {
      state.tailNotices = state.tailNotices.slice(-MAX_TAIL_NOTICES);
    }
    this.saveState(state, nowIso);
  }

  private formatNoticeLine(record: DreamTailNoticeRecord): string {
    const prefix = `[${record.source}]`;
    return record.text.startsWith(prefix) ? record.text : `${prefix} ${record.text}`;
  }

  /**
   * A06 + V05 visibility boundary for global Dreaming/Evolution tail notices:
   * - Known DB sessions MUST be primary non-side-chat, non-restricted bot sessions (`kind === "bot"`, `isPrimary === true`).
   * - Private `web_sidechat` sessions (and any row in `side_chats`), work sessions, restricted sessions, and non-primary bot sessions
   *   NEVER see or consume global tail notices.
   */
  private isSessionEligibleForGlobalTailNotices(sessionId: string): boolean {
    const clean = sessionId.trim();
    if (!clean) return false;
    const session = this.db.getSession(clean);
    if (!session) {
      try {
        const side = this.db.raw
          .query<{ session_id: string }, [string]>("SELECT session_id FROM side_chats WHERE session_id = ?")
          .get(clean);
        if (side) return false;
      } catch {
        // Fallback when side_chats lookup is unavailable.
      }
      return true;
    }
    if (session.kind !== "bot") return false;
    if (!session.isPrimary) return false;
    if (session.dataClass === "restricted") return false;
    if (this.isSideChatSession(session)) return false;
    return true;
  }

  private filterPendingRecords(state: PersistedDreamingState, sessionId: string): DreamTailNoticeRecord[] {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId || state.tailNotices.length === 0) return [];
    if (!this.isSessionEligibleForGlobalTailNotices(cleanSessionId)) return [];
    const cursorSeq = state.sessionNoticeCursors[cleanSessionId] ?? 0;
    const lastId = state.sessionLastNoticeIds[cleanSessionId] ?? null;
    return state.tailNotices.filter((n) => n.seq > cursorSeq && n.id !== lastId);
  }

  public peekPendingTailNotices(sessionId: string): string[] {
    const cleanSessionId = sessionId.trim();
    if (!this.isSessionEligibleForGlobalTailNotices(cleanSessionId)) return [];
    const state = this.loadState();
    return this.filterPendingRecords(state, cleanSessionId).map((n) => this.formatNoticeLine(n));
  }

  public consumePendingTailNotices(sessionId: string): string[] {
    const cleanSessionId = sessionId.trim();
    if (!this.isSessionEligibleForGlobalTailNotices(cleanSessionId)) return [];
    const state = this.loadState();
    const pending = this.filterPendingRecords(state, cleanSessionId);
    if (pending.length === 0) return [];

    const latest = pending[pending.length - 1]!;
    state.sessionNoticeCursors[cleanSessionId] = latest.seq;
    state.sessionLastNoticeIds[cleanSessionId] = latest.id;
    this.saveState(state, this.nowFn().toISOString());
    return pending.map((n) => this.formatNoticeLine(n));
  }

  private isSideChatSession(session: { id: string; channel: string }): boolean {
    if (session.channel === "web_sidechat") return true;
    try {
      const row = this.db.raw
        .query<{ session_id: string }, [string]>("SELECT session_id FROM side_chats WHERE session_id = ?")
        .get(session.id);
      return Boolean(row);
    } catch {
      // Fallback to channel check if side_chats query fails.
      return false;
    }
  }

  private extractTaskSpecParentId(taskSpecJson: string | null): string | null {
    if (!taskSpecJson) return null;
    try {
      const parsed = JSON.parse(taskSpecJson) as { parentSessionId?: unknown };
      return typeof parsed?.parentSessionId === "string" && parsed.parentSessionId.trim()
        ? parsed.parentSessionId.trim()
        : null;
    } catch {
      // Ignore malformed taskSpecJson while resolving parent visibility.
      return null;
    }
  }

  /**
   * A06 + V05 privacy boundary for global Dreaming reports:
   * excludes any restricted session, private side_chat, or work session owned by a side_chat / restricted session.
   */
  private isSessionExcludedFromGlobalDreaming(
    sessionOrTaskId: string | null | undefined,
    cache: Map<string, boolean>,
  ): boolean {
    const id = sessionOrTaskId?.trim();
    if (!id) return false;
    const cached = cache.get(id);
    if (cached !== undefined) return cached;

    // Seed false before recursive parent lookup to prevent any cycle.
    cache.set(id, false);
    const session = this.db.getSession(id);
    if (!session) return false;

    if (session.dataClass === "restricted" || this.isSideChatSession(session)) {
      cache.set(id, true);
      return true;
    }
    if (session.kind === "work") {
      const ownerId = session.parentSessionId?.trim() || this.extractTaskSpecParentId(session.taskSpecJson);
      if (ownerId && ownerId !== id && this.isSessionExcludedFromGlobalDreaming(ownerId, cache)) {
        cache.set(id, true);
        return true;
      }
    }
    return false;
  }

  private isMessageExcludedFromGlobalDreaming(
    messageId: string | null | undefined,
    sessionCache: Map<string, boolean>,
  ): boolean {
    const id = messageId?.trim();
    if (!id) return false;
    const msg = this.db.getMessage(id);
    if (!msg) return false;
    if (msg.dataClass === "restricted") return true;
    return this.isSessionExcludedFromGlobalDreaming(msg.sessionId, sessionCache);
  }

  private readActiveCandidateSnapshot(): DreamCandidateSnapshotItem[] {
    const docs = this.cognitiveIndex.vault.scanAll().filter(
      (d) =>
        d.kind === "candidate"
        && d.state === "candidate"
        && !d.promotedTo
        && d.classification !== "restricted"
        && d.visibility.kind !== "side_chat",
    );
    const items: DreamCandidateSnapshotItem[] = [];
    for (const doc of docs) {
      if (this.cognitiveIndex.vault.isRevoked({ itemId: doc.id, sourceRefs: doc.sourceRefs, contentHash: doc.contentHash })) {
        continue;
      }
      const stats = countIndependentCandidateSupport(doc);
      items.push({
        id: doc.id,
        title: sanitizeSingleLine(doc.title || doc.id, 120),
        version: doc.version,
        contentHash: doc.contentHash,
        authority: doc.authority,
        supportCount: stats.supportCount,
        counterexampleCount: stats.counterexampleCount,
        eligibleForPromotion:
          doc.authority !== "external_untrusted"
          && stats.counterexampleCount === 0
          && stats.supportCount >= 2,
      });
    }
    items.sort((a, b) => a.id.localeCompare(b.id));
    return items;
  }

  private collectTracePainPoints(
    windowStartIso: string,
    excludedCache: Map<string, boolean>,
    nowMs = Date.now(),
    windowHours = DEFAULT_WINDOW_HOURS,
  ): {
    painPoints: DreamTracePainPoint[];
    slowOrFailedTraceCount: number;
    observedTaskIds: string[];
  } {
    if (!this.traceQueries) {
      return { painPoints: [], slowOrFailedTraceCount: 0, observedTaskIds: [] };
    }

    type Cluster = {
      key: string;
      traceIds: Set<string>;
      latestTraceId: string;
      errorCode: string;
      toolName: string | null;
      spanKind: string;
      spanName: string;
      count: number;
      durationSum: number;
      durationCount: number;
      approvalWaitSum: number;
      approvalWaitCount: number;
      sampleMessage: string | null;
      classification: DreamPainPointClassification;
    };

    const clusters = new Map<string, Cluster>();
    const slowOrFailedTraceIds = new Set<string>();
    const observedTaskIds = new Set<string>();
    const errorCoveredTraceIds = new Set<string>();

    const upsertCluster = (input: {
      traceId: string;
      errorCode: string;
      toolName: string | null;
      spanKind: string;
      spanName: string;
      durationMs: number | null;
      approvalWaitMs?: number | null;
      sampleMessage: string | null;
      httpStatus?: number | null;
      classification?: DreamPainPointClassification;
    }) => {
      const classification = input.classification ?? classifyTracePainPoint({
        errorCode: input.errorCode,
        spanKind: input.spanKind,
        spanName: input.spanName,
        toolName: input.toolName,
        sampleMessage: input.sampleMessage,
        httpStatus: input.httpStatus,
      });
      const key = `${classification}|${input.errorCode}|${input.toolName ?? input.spanName}|${input.spanKind}`;
      let c = clusters.get(key);
      if (!c) {
        c = {
          key,
          traceIds: new Set<string>(),
          latestTraceId: input.traceId,
          errorCode: input.errorCode,
          toolName: input.toolName,
          spanKind: input.spanKind,
          spanName: input.spanName,
          count: 0,
          durationSum: 0,
          durationCount: 0,
          approvalWaitSum: 0,
          approvalWaitCount: 0,
          sampleMessage: input.sampleMessage,
          classification,
        };
        clusters.set(key, c);
      }
      c.traceIds.add(input.traceId);
      c.count += 1;
      if (input.durationMs !== null && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
        c.durationSum += input.durationMs;
        c.durationCount += 1;
      }
      if (input.approvalWaitMs != null && Number.isFinite(input.approvalWaitMs) && input.approvalWaitMs > 0) {
        c.approvalWaitSum += input.approvalWaitMs;
        c.approvalWaitCount += 1;
      }
      if (!c.sampleMessage && input.sampleMessage) {
        c.sampleMessage = input.sampleMessage;
      }
    };

    let recentTraces: Array<TraceRunRow & { spanCount: number; errorCount: number; lastErrorCode: string | null }> = [];
    try {
      recentTraces = this.traceQueries.findTraces({ since: windowStartIso, limit: 100 });
    } catch (err) {
      void err;
      recentTraces = [];
    }

    const traceExcludedCache = new Map<string, boolean>();
    const isRunExcluded = (run: TraceRunRow | null | undefined): boolean => {
      if (!run) return false;
      return (
        this.isSessionExcludedFromGlobalDreaming(run.sessionId, excludedCache)
        || this.isSessionExcludedFromGlobalDreaming(run.taskId, excludedCache)
        || this.isMessageExcludedFromGlobalDreaming(run.messageId, excludedCache)
      );
    };
    for (const run of recentTraces) {
      traceExcludedCache.set(run.traceId, isRunExcluded(run));
    }

    const isTraceExcluded = (traceId: string): boolean => {
      const cached = traceExcludedCache.get(traceId);
      if (cached !== undefined) return cached;
      let excluded = false;
      try {
        const tl = this.traceQueries?.getTimeline(traceId, { depth: 0, maxSpans: 1, includePayloads: false });
        if (tl) {
          excluded =
            isRunExcluded(tl.run)
            || tl.blobs.some((b) => b.dataClass === "restricted");
        }
      } catch (err) {
        void err;
      }
      traceExcludedCache.set(traceId, excluded);
      return excluded;
    };

    let recentErrors: Array<TraceSpanRow & { rootKind: string; fingerprintId: string | null }> = [];
    try {
      recentErrors = this.traceQueries.listRecentErrors({ since: windowStartIso, limit: 100 });
    } catch (err) {
      void err;
      recentErrors = [];
    }

    for (const span of recentErrors) {
      if (
        this.isSessionExcludedFromGlobalDreaming(span.sessionId, excludedCache)
        || this.isSessionExcludedFromGlobalDreaming(span.taskId, excludedCache)
        || this.isMessageExcludedFromGlobalDreaming(span.messageId, excludedCache)
        || isTraceExcluded(span.traceId)
      ) {
        continue;
      }
      errorCoveredTraceIds.add(span.traceId);
      slowOrFailedTraceIds.add(span.traceId);
      if (span.taskId) observedTaskIds.add(span.taskId);
      const httpStatus = typeof span.summary.httpStatus === "number"
        ? span.summary.httpStatus
        : (typeof span.summary.statusCode === "number" ? span.summary.statusCode : null);
      upsertCluster({
        traceId: span.traceId,
        errorCode: sanitizeSingleLine(span.errorCode || span.errorClass || "span_error", 80) || "span_error",
        toolName: extractSpanToolName(span),
        spanKind: span.kind,
        spanName: sanitizeSingleLine(span.name, 80) || span.kind,
        durationMs: span.durationMs,
        sampleMessage: extractSpanSampleMessage(span),
        httpStatus,
      });
    }

    // Detect stuck/orphaned running traces (missed by error-only queries).
    try {
      const stuckRuns = this.traceQueries.listStuckRunningTraces({ olderThanMs: STUCK_RUNNING_THRESHOLD_MS, limit: 20, nowMs });
      for (const st of stuckRuns) {
        if (
          this.isSessionExcludedFromGlobalDreaming(st.sessionId, excludedCache)
          || this.isSessionExcludedFromGlobalDreaming(st.taskId, excludedCache)
          || this.isMessageExcludedFromGlobalDreaming(st.messageId, excludedCache)
          || isTraceExcluded(st.traceId)
        ) {
          continue;
        }
        errorCoveredTraceIds.add(st.traceId);
        slowOrFailedTraceIds.add(st.traceId);
        upsertCluster({
          traceId: st.traceId,
          errorCode: "stuck_running_trace",
          toolName: null,
          spanKind: st.openSpanKind ?? st.rootKind,
          spanName: st.openSpanName ?? "trace.stuck_running",
          durationMs: st.ageMs,
          sampleMessage: `Stuck running trace (${st.rootKind}) open for ${Math.round(st.ageMs / 60_000)}m without finish`,
          classification: "runtime_bug",
        });
      }
    } catch (err) {
      void err;
    }

    // Inspect recent traces for failures & approval-adjusted slowness.
    for (const run of recentTraces) {
      if (traceExcludedCache.get(run.traceId) === true) continue;
      if (run.taskId) observedTaskIds.add(run.taskId);
      const startMs = Date.parse(run.rootAt);
      const endMs = Date.parse(run.lastAt);
      const runDurationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
        ? endMs - startMs
        : null;
      const isFailed = run.status === "error" || run.errorCount > 0;
      const isPotentiallySlow = run.rootKind !== "dreaming" && runDurationMs !== null && runDurationMs >= SLOW_TRACE_THRESHOLD_MS;

      if (isFailed) {
        slowOrFailedTraceIds.add(run.traceId);
        if (!errorCoveredTraceIds.has(run.traceId)) {
          upsertCluster({
            traceId: run.traceId,
            errorCode: sanitizeSingleLine(run.lastErrorCode || "trace_error", 80) || "trace_error",
            toolName: null,
            spanKind: run.rootKind,
            spanName: run.rootKind,
            durationMs: runDurationMs,
            sampleMessage: `Trace run ended with status=${run.status}`,
          });
        }
      }
      if (isPotentiallySlow && !isFailed) {
        let approvalWaitMs = 0;
        let hasAcpSpan = false;
        let hasApprovalActivity = false;
        try {
          const tl = this.traceQueries.getTimeline(run.traceId, { depth: 1, maxSpans: 60, includePayloads: false });
          if (tl) {
            let earliestApprovalCreatedMs: number | null = null;
            let latestApprovalResolvedMs: number | null = null;
            for (const sp of tl.spans) {
              if (sp.kind === "acp_execute" || sp.kind === "acp_tool") {
                hasAcpSpan = true;
                if (typeof sp.summary.approvalWaitMs === "number" && sp.summary.approvalWaitMs > 0) {
                  approvalWaitMs += sp.summary.approvalWaitMs;
                  hasApprovalActivity = true;
                }
                if (typeof sp.summary.permissionRequestCount === "number" && sp.summary.permissionRequestCount > 0) {
                  hasApprovalActivity = true;
                }
              }
              if (sp.kind === "approval_created") {
                hasApprovalActivity = true;
                const ms = Date.parse(sp.startedAt);
                if (Number.isFinite(ms)) earliestApprovalCreatedMs = earliestApprovalCreatedMs === null ? ms : Math.min(earliestApprovalCreatedMs, ms);
              }
              if (sp.kind === "approval_resolved" || sp.kind === "approval") {
                hasApprovalActivity = true;
                const w = Number(sp.summary.approvalWaitMs ?? sp.summary.waitMs ?? 0);
                if (Number.isFinite(w) && w > 0) approvalWaitMs += w;
                const ms = Date.parse(sp.startedAt);
                if (Number.isFinite(ms)) latestApprovalResolvedMs = latestApprovalResolvedMs === null ? ms : Math.max(latestApprovalResolvedMs, ms);
              }
            }
            // Check outgoing approval_resolution links for human wait durations.
            for (const lt of tl.linkedTraces) {
              if (lt.relation === "approval_resolution") {
                hasApprovalActivity = true;
                const resTl = this.traceQueries.getTimeline(lt.run.traceId, { depth: 0, maxSpans: 10, includePayloads: false });
                if (resTl) {
                  for (const rsp of resTl.spans) {
                    const w = Number(rsp.summary.approvalWaitMs ?? rsp.summary.waitMs ?? 0);
                    if (Number.isFinite(w) && w > 0) approvalWaitMs += w;
                  }
                }
                const ms = Date.parse(lt.run.rootAt);
                if (Number.isFinite(ms)) latestApprovalResolvedMs = latestApprovalResolvedMs === null ? ms : Math.max(latestApprovalResolvedMs, ms);
              }
            }
            if (approvalWaitMs === 0 && earliestApprovalCreatedMs !== null && latestApprovalResolvedMs !== null && latestApprovalResolvedMs > earliestApprovalCreatedMs) {
              approvalWaitMs = latestApprovalResolvedMs - earliestApprovalCreatedMs;
            }
            if (approvalWaitMs === 0 && hasApprovalActivity && earliestApprovalCreatedMs !== null && Number.isFinite(endMs) && endMs > earliestApprovalCreatedMs) {
              approvalWaitMs = endMs - earliestApprovalCreatedMs;
            }
          }
        } catch (err) {
          void err;
        }

        const activeDurationMs = Math.max(0, runDurationMs - approvalWaitMs);
        const slowThreshold = hasAcpSpan ? ACP_SLOW_ACTIVE_THRESHOLD_MS : SLOW_TRACE_THRESHOLD_MS;

        if (hasApprovalActivity && activeDurationMs < slowThreshold) {
          upsertCluster({
            traceId: run.traceId,
            errorCode: "expected_human_wait",
            toolName: null,
            spanKind: hasAcpSpan ? "acp_execute" : run.rootKind,
            spanName: hasAcpSpan ? "acp.human_approval_wait" : run.rootKind,
            durationMs: activeDurationMs,
            approvalWaitMs,
            sampleMessage: `包含人工审批等待 ${approvalWaitMs}ms（活跃执行 ${activeDurationMs}ms），属正常等待而非性能缺陷`,
            classification: "expected_human_wait",
          });
        } else if (activeDurationMs >= slowThreshold) {
          slowOrFailedTraceIds.add(run.traceId);
          upsertCluster({
            traceId: run.traceId,
            errorCode: "slow_trace",
            toolName: null,
            spanKind: hasAcpSpan ? "acp_execute" : run.rootKind,
            spanName: hasAcpSpan ? "acp_execute" : run.rootKind,
            durationMs: activeDurationMs,
            approvalWaitMs: approvalWaitMs > 0 ? approvalWaitMs : null,
            sampleMessage: `Slow trace active duration=${activeDurationMs}ms (>= ${slowThreshold}ms${approvalWaitMs > 0 ? `, excluded approvalWait=${approvalWaitMs}ms` : ""})`,
            classification: "runtime_bug",
          });
        }
      }
    }

    // Detect sustained prompt cache inefficiency across non-mock model calls.
    try {
      const cacheSummary = this.traceQueries.computeCacheSummary({ windowHours, since: windowStartIso });
      if (
        cacheSummary.totalCalls >= 4
        && cacheSummary.totalInputTokens >= 4000
        && cacheSummary.overallHitPct < 35
        && cacheSummary.recentZeroCacheTraceIds.length > 0
      ) {
        for (const tid of cacheSummary.recentZeroCacheTraceIds) {
          if (isTraceExcluded(tid)) continue;
          upsertCluster({
            traceId: tid,
            errorCode: "low_prompt_cache_hit_rate",
            toolName: null,
            spanKind: "model",
            spanName: "prompt_cache.window",
            durationMs: null,
            sampleMessage: `窗口期内 Prompt Cache 命中率仅 ${cacheSummary.overallHitPct}%（${cacheSummary.totalCachedTokens}/${cacheSummary.totalInputTokens} tokens，0% 命中 ${cacheSummary.zeroCacheCalls} 次）`,
            classification: "cache_efficiency_issue",
          });
        }
      }
    } catch (err) {
      void err;
    }

    const painPoints: DreamTracePainPoint[] = Array.from(clusters.values())
      .map((c) => {
        const sortedTraceIds = Array.from(c.traceIds).sort().slice(0, 20);
        return {
          key: c.key,
          traceId: sortedTraceIds[0] ?? c.latestTraceId,
          traceIds: sortedTraceIds,
          errorCode: c.errorCode,
          toolName: c.toolName,
          spanKind: c.spanKind,
          spanName: c.spanName,
          count: c.count,
          avgDurationMs: c.durationCount > 0 ? Math.round(c.durationSum / c.durationCount) : null,
          sampleMessage: c.sampleMessage,
          classification: c.classification,
          ...(c.approvalWaitCount > 0 ? { approvalWaitMs: Math.round(c.approvalWaitSum / c.approvalWaitCount) } : {}),
        };
      })
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
      .slice(0, 20);

    return {
      painPoints,
      slowOrFailedTraceCount: slowOrFailedTraceIds.size,
      observedTaskIds: Array.from(observedTaskIds),
    };
  }

  private collectRecentFeedback(
    windowStartIso: string,
    observedTaskIds: readonly string[],
    excludedCache: Map<string, boolean>,
  ): DreamFeedbackSignal[] {
    const signals: DreamFeedbackSignal[] = [];
    const seenFeedbackIds = new Set<string>();

    const pushDeliveryRow = (row: DeliveryFeedbackRecord) => {
      if (seenFeedbackIds.has(row.id)) return;
      if (this.isSessionExcludedFromGlobalDreaming(row.taskId, excludedCache)) return;
      const at = row.feedbackAt ?? row.updatedAt ?? row.createdAt;
      if (at < windowStartIso) return;
      const isNegative =
        row.userFeedback === "corrected"
        || row.userFeedback === "rejected"
        || row.userFeedback === "edited"
        || row.verifiedFollowed === false;
      if (!isNegative) return;
      seenFeedbackIds.add(row.id);
      const kind = row.userFeedback !== "unknown" ? row.userFeedback : "rule_not_followed";
      signals.push({
        id: row.id,
        source: "delivery_feedback",
        taskId: row.taskId,
        ruleId: row.ruleId,
        artifactId: row.artifactId,
        kind,
        note: row.feedbackNote ? sanitizeSingleLine(row.feedbackNote, 200) : null,
        at,
      });
    };

    try {
      const recentRows = this.db.raw.query<Record<string, unknown>, [string]>(
        `SELECT * FROM delivery_feedback
         WHERE COALESCE(feedback_at, updated_at, created_at) >= ?
         ORDER BY COALESCE(feedback_at, updated_at, created_at) DESC
         LIMIT 200`,
      ).all(windowStartIso);
      for (const r of recentRows) {
        pushDeliveryRow({
          id: String(r.id),
          taskId: String(r.task_id),
          taskRevision: Number(r.task_revision ?? 1),
          attemptId: r.attempt_id == null ? null : String(r.attempt_id),
          ruleId: r.rule_id == null ? null : String(r.rule_id),
          ruleVersion: r.rule_version == null ? null : Number(r.rule_version),
          audience: String(r.audience) as DeliveryFeedbackRecord["audience"],
          decision: String(r.decision) as DeliveryFeedbackRecord["decision"],
          delivered: Number(r.delivered ?? 0) === 1,
          artifactId: r.artifact_id == null ? null : String(r.artifact_id),
          artifactVersion: r.artifact_version == null ? null : Number(r.artifact_version),
          verifiedFollowed: r.verified_followed == null ? null : Number(r.verified_followed) === 1,
          userFeedback: String(r.user_feedback ?? "unknown") as DeliveryFeedbackRecord["userFeedback"],
          feedbackNote: r.feedback_note == null ? null : String(r.feedback_note),
          feedbackAt: r.feedback_at == null ? null : String(r.feedback_at),
          createdAt: String(r.created_at),
          updatedAt: String(r.updated_at),
        });
      }
    } catch {
      // Fallback to KernelDatabase helper if raw query fails.
      for (const row of this.db.listDeliveryFeedback({}, 200)) {
        pushDeliveryRow(row);
      }
    }

    for (const taskId of observedTaskIds) {
      for (const row of this.feedbackLedger.listForTask(taskId)) {
        pushDeliveryRow(row);
      }
    }

    try {
      const audits = this.db.listAuditEvents(200);
      for (const ev of audits) {
        if (ev.createdAt < windowStartIso) continue;
        if (!isNegativeAuditEvent(ev)) continue;
        const payloadTaskId = typeof ev.payload.taskId === "string" ? ev.payload.taskId : null;
        if (
          this.isSessionExcludedFromGlobalDreaming(ev.sessionId, excludedCache)
          || this.isSessionExcludedFromGlobalDreaming(payloadTaskId, excludedCache)
        ) {
          continue;
        }
        const rawNote = typeof ev.payload.reason === "string"
          ? ev.payload.reason
          : typeof ev.payload.note === "string"
            ? ev.payload.note
            : typeof ev.payload.message === "string"
              ? ev.payload.message
              : null;
        signals.push({
          id: String(ev.id),
          source: "audit_event",
          taskId: payloadTaskId,
          ruleId: typeof ev.payload.ruleId === "string" ? ev.payload.ruleId : null,
          artifactId: typeof ev.payload.artifactId === "string" ? ev.payload.artifactId : null,
          kind: ev.eventType,
          note: rawNote ? sanitizeSingleLine(rawNote, 200) : null,
          at: ev.createdAt,
        });
      }
    } catch {
      // Fail-open if audit log is unreadable.
    }

    try {
      const turnTraces = this.db.listTurnTraces(100);
      for (const tt of turnTraces) {
        if (tt.createdAt < windowStartIso) continue;
        if (tt.dataClass === "restricted") continue;
        if (this.isSessionExcludedFromGlobalDreaming(tt.sessionId, excludedCache)) continue;
        if (tt.outcomeSignal !== "user_corrected") continue;
        signals.push({
          id: tt.id,
          source: "turn_trace",
          taskId: null,
          ruleId: null,
          artifactId: null,
          kind: tt.outcomeSignal,
          note: tt.queryPreview ? sanitizeSingleLine(tt.queryPreview, 160) : null,
          at: tt.createdAt,
        });
      }
    } catch {
      // Fail-open if turn_traces query fails.
    }

    signals.sort((a, b) => a.id.localeCompare(b.id));
    return signals.slice(0, 50);
  }

  private async collectAcpSignals(): Promise<{
    acpResearchNeeded: DreamAcpResearchItem[];
    acpLowPassAgents: DreamAcpLowPassItem[];
  }> {
    let snapshot: AcpCapabilityRosterSnapshot;
    try {
      snapshot = await this.acpCapabilityStore.refreshStatusesAsync({ forceRefresh: true });
    } catch {
      // Fail-open to cached roster if live CLI probing throws.
      snapshot = this.acpCapabilityStore.getRosterSnapshot();
    }

    const acpResearchNeeded: DreamAcpResearchItem[] = snapshot.entries
      .filter((e) => e.needsResearch)
      .map((e) => ({
        agentId: e.agentId,
        nodeId: e.nodeId,
        version: e.version,
        previousVersion: e.previousVersion,
        versionChangedAt: e.versionChangedAt,
      }))
      .sort((a, b) => `${a.nodeId}/${a.agentId}`.localeCompare(`${b.nodeId}/${b.agentId}`));

    const acpLowPassAgents: DreamAcpLowPassItem[] = snapshot.entries
      .filter((e) => {
        if (e.stats.totalRuns < 2) return false;
        const passRate = e.stats.completedRuns / e.stats.totalRuns;
        const reworkRate = e.stats.reworkCount / e.stats.totalRuns;
        return passRate < 0.7 || reworkRate >= 0.5;
      })
      .map((e) => ({
        agentId: e.agentId,
        nodeId: e.nodeId,
        totalRuns: e.stats.totalRuns,
        completedRuns: e.stats.completedRuns,
        failedRuns: e.stats.failedRuns,
        reworkCount: e.stats.reworkCount,
        passRate: Number((e.stats.completedRuns / e.stats.totalRuns).toFixed(4)),
      }))
      .sort((a, b) => a.passRate - b.passRate || `${a.nodeId}/${a.agentId}`.localeCompare(`${b.nodeId}/${b.agentId}`));

    return { acpResearchNeeded, acpLowPassAgents };
  }

  private collectGitSummary(sinceSha: string | null): DreamGitDiffSummary {
    const repoRoot = this.repoRoot ?? "";
    if (this.gitDiffRunner) {
      try {
        const res = this.gitDiffRunner(repoRoot, sinceSha);
        const headSha = typeof res?.headSha === "string" && res.headSha.trim() ? res.headSha.trim() : null;
        const diffStat = truncateUtf8Bytes(
          redactSecretString(typeof res?.diffStat === "string" ? res.diffStat : "").value,
          MAX_GIT_DIFF_BYTES,
        );
        return { headSha, diffStat };
      } catch {
        // Fail-open when custom gitDiffRunner throws.
        return { headSha: null, diffStat: "" };
      }
    }
    return runDefaultGitDiff(repoRoot, sinceSha);
  }

  private computeSnapshotFingerprint(snapshot: DreamFrozenSnapshot): string {
    return sha256Json({
      windowHours: snapshot.windowHours,
      slowOrFailedTraceCount: snapshot.slowOrFailedTraceCount,
      tracePainPoints: snapshot.tracePainPoints.map((tp) => ({
        key: tp.key,
        traceIds: tp.traceIds,
        errorCode: tp.errorCode,
        toolName: tp.toolName,
        spanKind: tp.spanKind,
        spanName: tp.spanName,
        count: tp.count,
      })),
      recentFeedback: snapshot.recentFeedback.map((f) => ({
        id: f.id,
        source: f.source,
        taskId: f.taskId,
        ruleId: f.ruleId,
        artifactId: f.artifactId,
        kind: f.kind,
        note: f.note,
      })),
      activeCandidates: snapshot.activeCandidates.map((c) => ({
        id: c.id,
        version: c.version,
        contentHash: c.contentHash,
        authority: c.authority,
        supportCount: c.supportCount,
        counterexampleCount: c.counterexampleCount,
        eligibleForPromotion: c.eligibleForPromotion,
      })),
      acpResearchNeeded: snapshot.acpResearchNeeded.map((a) => ({
        nodeId: a.nodeId,
        agentId: a.agentId,
        version: a.version,
        previousVersion: a.previousVersion,
      })),
      acpLowPassAgents: snapshot.acpLowPassAgents.map((a) => ({
        nodeId: a.nodeId,
        agentId: a.agentId,
        totalRuns: a.totalRuns,
        completedRuns: a.completedRuns,
        failedRuns: a.failedRuns,
        reworkCount: a.reworkCount,
      })),
      gitHeadSha: snapshot.gitSummary.headSha,
      // When headSha is present it already uniquely identifies git commit state;
      // only hash diffStat when no git HEAD is available.
      ...(snapshot.gitSummary.headSha === null ? { gitDiffStat: snapshot.gitSummary.diffStat } : {}),
    });
  }

  private buildDeterministicProposals(snapshot: DreamFrozenSnapshot): DreamEvolutionProposalDraft[] {
    const proposals: DreamEvolutionProposalDraft[] = [];

    let emittedTraceProposals = 0;
    for (const tp of snapshot.tracePainPoints) {
      if (emittedTraceProposals >= 5) break;
      const cls = tp.classification ?? "runtime_bug";
      // NEVER route user config/credential errors, normal approval waits, or transient provider flakes to `agent_code_fix`!
      if (cls === "config_or_credential_error" || cls === "expected_human_wait" || cls === "provider_transient_error") {
        continue;
      }
      const evidenceRefs = tp.traceIds.slice(0, 5).map((id) => `trace:${id}`);
      if (evidenceRefs.length === 0) continue;

      if (cls === "cache_efficiency_issue") {
        proposals.push({
          title: sanitizeSingleLine(`优化 Prompt Cache 前缀稳定性（${tp.spanName}）`, 120),
          category: "memory_or_prompt",
          summary: sanitizeText(
            tp.sampleMessage ?? `过去 ${snapshot.windowHours} 小时 Prompt Cache 命中率偏低（关联 ${tp.traceIds.length} 条 trace）。`,
            280,
          ),
          rationale: sanitizeText(
            "排查动态上下文块、prompt_cache_key 透传或跨回合前缀漂移，提升缓存命中率并降低 token 成本。",
            360,
          ),
          evidenceRefs,
          suggestedFiles: suggestFilesForPainPoint(tp),
        });
        emittedTraceProposals += 1;
        continue;
      }

      const targetLabel = tp.toolName ? `工具 ${tp.toolName}` : `${tp.spanKind}/${tp.spanName}`;
      proposals.push({
        title: sanitizeSingleLine(`修复高频运行痛点：${tp.errorCode}（${targetLabel}）`, 120),
        category: "agent_code_fix",
        summary: sanitizeText(
          `过去 ${snapshot.windowHours} 小时内在 ${targetLabel} 观测到 ${tp.count} 次 ${tp.errorCode} 异常（关联 ${tp.traceIds.length} 条 trace）。`,
          280,
        ),
        rationale: sanitizeText(
          tp.sampleMessage
            ? `典型报错/现象：${tp.sampleMessage}。建议补充防御校验或降级策略并增加回归测试。`
            : `同类异常在窗口期内重复出现 ${tp.count} 次，建议基于关联 trace 定位根因并补齐回归测试。`,
          360,
        ),
        evidenceRefs,
        suggestedFiles: suggestFilesForPainPoint(tp),
      });
      emittedTraceProposals += 1;
    }

    for (const acp of snapshot.acpResearchNeeded) {
      proposals.push({
        title: sanitizeSingleLine(
          `调研 ACP 代理 ${acp.agentId} 版本升级（${acp.previousVersion ?? "unknown"} -> ${acp.version ?? "unknown"}）`,
          120,
        ),
        category: "acp_routing",
        summary: sanitizeText(
          `检测到节点 ${acp.nodeId} 上 ACP 代理 ${acp.agentId} 版本由 ${acp.previousVersion ?? "unknown"} 变为 ${acp.version ?? "unknown"}，需核查新能力、CLI 参数与协议兼容性。`,
          280,
        ),
        rationale: sanitizeText(
          `AcpCapabilityStore 已标记 ${acp.nodeId}/${acp.agentId} 为 needsResearch=true，更新能力卡片并验证路由预设可避免运行时参数失配。`,
          360,
        ),
        evidenceRefs: [`acp_version:${acp.nodeId}:${acp.agentId}:${acp.previousVersion ?? "none"}->${acp.version ?? "unknown"}`],
        suggestedFiles: [
          "assistant/src/agent/orchestration/executors/acp_registry.ts",
          "assistant/src/agent/orchestration/acp_capability_store.ts",
        ],
      });
    }

    for (const lp of snapshot.acpLowPassAgents) {
      const pct = Math.round(lp.passRate * 100);
      proposals.push({
        title: sanitizeSingleLine(`优化低通过率 ACP 代理 ${lp.agentId} 路由与交接策略（通过率 ${pct}%）`, 120),
        category: "acp_routing",
        summary: sanitizeText(
          `节点 ${lp.nodeId} 的 ${lp.agentId} 经验统计显示通过率偏低：${lp.completedRuns}/${lp.totalRuns} 成功，failed=${lp.failedRuns}，rework=${lp.reworkCount}。`,
          280,
        ),
        rationale: sanitizeText(
          `基于真实 work_attempts 与 delivery_feedback 统计，建议核查该代理适用任务类型与超时/交接配置，必要时调整默认路由优先级。`,
          360,
        ),
        evidenceRefs: [`acp_stats:${lp.nodeId}:${lp.agentId}:pass_${pct}pct`],
        suggestedFiles: [
          "assistant/src/agent/orchestration/executors/executor_router.ts",
          "assistant/src/agent/orchestration/acp_capability_store.ts",
        ],
      });
    }

    if (snapshot.recentFeedback.length > 0) {
      const evidenceRefs = snapshot.recentFeedback
        .slice(0, 6)
        .map((f) => `${f.source}:${f.id}`);
      const sampleNotes = snapshot.recentFeedback
        .map((f) => f.note)
        .filter((n): n is string => Boolean(n))
        .slice(0, 3);
      proposals.push({
        title: sanitizeSingleLine(`根据 ${snapshot.recentFeedback.length} 条纠偏/负反馈优化提示与约束解析`, 120),
        category: "memory_or_prompt",
        summary: sanitizeText(
          `过去 ${snapshot.windowHours} 小时收集到 ${snapshot.recentFeedback.length} 条用户纠偏、拒绝或规则未遵循信号。`,
          280,
        ),
        rationale: sanitizeText(
          sampleNotes.length > 0
            ? `典型反馈摘录：${sampleNotes.join("；")}。建议复核对应规则表达与动态上下文拼装。`
            : `存在未遵循规则或用户纠偏记录，建议核查约束解析与规则交付链路。`,
          360,
        ),
        evidenceRefs,
        suggestedFiles: [
          "assistant/src/agent/core/context_builder.ts",
          "assistant/src/agent/cognition/constraint_resolver.ts",
        ],
      });
    }

    return proposals.filter((p) => p.evidenceRefs.length > 0);
  }

  private sanitizeProposalDrafts(rawDrafts: readonly DreamEvolutionProposalDraft[] | undefined): DreamEvolutionProposalDraft[] {
    if (!Array.isArray(rawDrafts)) return [];
    const out: DreamEvolutionProposalDraft[] = [];
    for (const draft of rawDrafts) {
      if (!draft || typeof draft !== "object") continue;
      const title = sanitizeSingleLine(draft.title, 120);
      const summary = sanitizeText(draft.summary, 300);
      const rationale = sanitizeText(draft.rationale, 400);
      const rawRefs: unknown[] = Array.isArray(draft.evidenceRefs) ? draft.evidenceRefs : [];
      const evidenceRefs: string[] = Array.from(
        new Set(
          rawRefs
            .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
            .map((r) => sanitizeSingleLine(r, 140))
            .filter(Boolean),
        ),
      );
      // Hard grounding rule: NEVER emit ungrounded proposals without real evidenceRefs!
      if (!title || evidenceRefs.length === 0) continue;
      const category: DreamProposalCategory = VALID_PROPOSAL_CATEGORIES.has(draft.category)
        ? draft.category
        : "agent_code_fix";
      const rawSuggested: unknown[] = Array.isArray(draft.suggestedFiles) ? draft.suggestedFiles : [];
      const suggestedFiles: string[] = Array.from(
        new Set(
          rawSuggested
            .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
            .map((f) => f.trim().slice(0, 180)),
        ),
      );
      out.push({
        title,
        category,
        summary: summary || title,
        rationale: rationale || summary || title,
        evidenceRefs,
        suggestedFiles,
      });
    }
    return out;
  }

  private buildOneLineNotice(params: {
    promotedPreferences: DreamPromotedPreference[];
    mergedCandidateGroups: number;
    tracePainPoints: DreamTracePainPoint[];
    acpResearchNeeded: DreamAcpResearchItem[];
    acpLowPassAgents: DreamAcpLowPassItem[];
    evolutionProposals: DreamEvolutionProposalDraft[];
  }): string | null {
    const parts: string[] = [];
    if (params.promotedPreferences.length > 0) {
      const titles = params.promotedPreferences.slice(0, 2).map((p) => p.title).join("、");
      parts.push(`晋升 ${params.promotedPreferences.length} 条偏好（${titles}）`);
    } else if (params.mergedCandidateGroups > 0) {
      parts.push(`合并 ${params.mergedCandidateGroups} 组重复候选记忆`);
    }
    const configIssues = params.tracePainPoints.filter((tp) => tp.classification === "config_or_credential_error");
    const actionableRuntimePains = params.tracePainPoints.filter(
      (tp) => tp.classification !== "config_or_credential_error" && tp.classification !== "expected_human_wait",
    );
    if (configIssues.length > 0) {
      parts.push(`检测到 ${configIssues.length} 项配置/凭证异常待检查`);
    }
    if (actionableRuntimePains.length > 0) {
      parts.push(`发现 ${actionableRuntimePains.length} 类运行痛点`);
    }
    if (params.acpResearchNeeded.length > 0) {
      const ids = params.acpResearchNeeded.slice(0, 2).map((a) => a.agentId).join("/");
      parts.push(`${params.acpResearchNeeded.length} 个 ACP 代理升级待调研（${ids}）`);
    } else if (params.acpLowPassAgents.length > 0) {
      parts.push(`${params.acpLowPassAgents.length} 个 ACP 代理通过率偏低`);
    }
    if (params.evolutionProposals.length > 0) {
      parts.push(`生成 ${params.evolutionProposals.length} 条演进提案`);
    }
    if (parts.length === 0) return null;
    return sanitizeSingleLine(`后台整理完成：${parts.join("；")}。`, MAX_NOTICE_CHARS);
  }

  private async runOptionalGatewayNote(snapshot: DreamFrozenSnapshot): Promise<string | null> {
    if (!this.gateway) return null;
    try {
      const slot = this.gateway.getSlotInfo("companion");
      if (slot.isMock || slot.channelDataScope === "public_only") return null;
      const primary = this.db.getOrCreatePrimaryBotSession();
      const prompt = sanitizeText(
        `请基于以下只读运行快照写一句不超过 100 字的中文诊断备注（严禁编造未出现的事实）：\n${JSON.stringify({
          painPoints: snapshot.tracePainPoints.slice(0, 3).map((p) => ({ code: p.errorCode, count: p.count, tool: p.toolName })),
          acpResearch: snapshot.acpResearchNeeded.map((a) => `${a.agentId}:${a.previousVersion}->${a.version}`),
          candidates: snapshot.activeCandidates.filter((c) => c.eligibleForPromotion).map((c) => c.title),
        })}`,
        1800,
      );
      if (!prompt || detectInlineSecretPattern([prompt])) return null;
      let text = "";
      const activeTrace = getCurrentTraceContext();
      for await (const chunk of this.gateway.streamModel({
        sessionId: primary.id,
        roleSlot: "companion",
        taskKind: "other",
        pool: "background_research",
        traceId: activeTrace?.traceId,
        spanId: activeTrace?.spanId,
        instructions: "你是谨慎的系统运维诊断助手，只输出一句简洁中文总结。",
        messages: [{ role: "user", content: prompt, dataClass: "personal" }],
        maxOutputTokens: 120,
        allowRestrictedModelEgress: false,
        metadata: { cacheLane: "dreaming" },
        queryPreview: "dreaming_synthesis",
      })) {
        if (chunk.type === "delta") text += chunk.text;
        if (chunk.type === "completed") text = chunk.text || text;
      }
      return sanitizeSingleLine(text, 160) || null;
    } catch {
      // Optional model note is strictly fail-open.
      return null;
    }
  }

  public async runDream(options: DreamRunOptions = {}): Promise<DreamRunResult> {
    const force = options.force === true;
    if (this.inFlightRun) {
      if (!force) return this.inFlightRun;
      await this.inFlightRun.catch(() => undefined);
    }
    const task = this.executeDreamRun(options).finally(() => {
      if (this.inFlightRun === task) this.inFlightRun = null;
    });
    this.inFlightRun = task;
    return task;
  }

  private async executeDreamRun(options: DreamRunOptions = {}): Promise<DreamRunResult> {
    const force = options.force === true;
    const nowDate = options.now ?? this.nowFn();
    const nowIso = nowDate.toISOString();
    const nowMs = nowDate.getTime();
    const windowHours = clampWindowHours(options.windowHours);

    if (!force && !this.enabled) {
      return { ran: false, skippedReason: "disabled" };
    }
    if (!force && this.db.getState("restore_paused") === "true") {
      return { ran: false, skippedReason: "restore_paused" };
    }
    if (!force && this.db.getState("pause_all_background") === "true") {
      return { ran: false, skippedReason: "pause_all_background" };
    }

    const state = this.loadState();
    if (!force && state.lastRunAt) {
      const lastRunMs = Date.parse(state.lastRunAt);
      if (Number.isFinite(lastRunMs) && nowMs - lastRunMs < this.cooldownHours * 3_600_000) {
        return { ran: false, skippedReason: "cooldown" };
      }
    }

    const excludedCache = new Map<string, boolean>();
    const windowStartIso = new Date(nowMs - windowHours * 3_600_000).toISOString();
    const { painPoints, slowOrFailedTraceCount, observedTaskIds } = this.collectTracePainPoints(windowStartIso, excludedCache, nowMs, windowHours);
    const recentFeedback = this.collectRecentFeedback(windowStartIso, observedTaskIds, excludedCache);
    const activeCandidates = this.readActiveCandidateSnapshot();
    const { acpResearchNeeded, acpLowPassAgents } = await this.collectAcpSignals();
    const gitSummary = this.collectGitSummary(state.lastHeadSha);

    const snapshot: DreamFrozenSnapshot = {
      capturedAt: nowIso,
      windowHours,
      windowStartIso,
      tracePainPoints: painPoints,
      slowOrFailedTraceCount,
      recentFeedback,
      activeCandidates,
      acpResearchNeeded,
      acpLowPassAgents,
      gitSummary,
    };

    const inputFingerprint = this.computeSnapshotFingerprint(snapshot);
    const baselineFingerprint = state.lastPostRunFingerprint ?? state.lastFingerprint;
    if (!force && baselineFingerprint && inputFingerprint === baselineFingerprint) {
      return { ran: false, skippedReason: "unchanged_fingerprint", inputFingerprint };
    }

    // Passed all no-op gates — start a first-class `rootKind: "dreaming"` trace!
    const dreamTraceId = this.traceStore ? newTraceId() : null;
    const dreamRootSpanId = this.traceStore ? newSpanId() : null;
    if (this.traceStore && dreamTraceId && dreamRootSpanId) {
      this.traceStore.startRun({ traceId: dreamTraceId, rootKind: "dreaming", startedAt: nowIso });
      this.traceStore.startSpan({
        spanId: dreamRootSpanId,
        traceId: dreamTraceId,
        kind: "dreaming",
        name: "dreaming.run",
        status: "running",
        startedAt: nowIso,
        summary: { windowHours, force, inputFingerprint },
      });
      this.traceStore.startSpan({
        traceId: dreamTraceId,
        parentSpanId: dreamRootSpanId,
        kind: "dreaming_collect",
        name: "dreaming.collect_signals",
        status: "ok",
        startedAt: nowIso,
        endedAt: nowIso,
        summary: {
          painPointCount: painPoints.length,
          configErrorCount: painPoints.filter((p) => p.classification === "config_or_credential_error").length,
          expectedHumanWaitCount: painPoints.filter((p) => p.classification === "expected_human_wait").length,
          runtimeBugCount: painPoints.filter((p) => (p.classification ?? "runtime_bug") === "runtime_bug").length,
          feedbackCount: recentFeedback.length,
          candidateCount: activeCandidates.length,
          acpResearchCount: acpResearchNeeded.length,
        },
      });
    }

    const executeBody = async (): Promise<DreamRunResult> => {
      // Perform candidate consolidation & promotion.
      const consolidation = this.cognitiveIndex.consolidateCandidatesAndPromote({ minSupport: 2 });
      const promotedPreferences: DreamPromotedPreference[] = consolidation.promoted
        .filter((p) => {
          const doc = this.cognitiveIndex.vault.readDocumentById(p.wikiId);
          return !doc || (doc.classification !== "restricted" && doc.visibility.kind !== "side_chat");
        })
        .map((p) => ({
          candidateId: p.candidateId,
          wikiId: p.wikiId,
          title: sanitizeSingleLine(p.title, 120),
          supportCount: p.supportCount,
        }));

      let evolutionProposals = this.buildDeterministicProposals(snapshot);
      let customNotice: string | null | undefined;
      const notes: string[] = [];

      for (const cfg of painPoints.filter((p) => p.classification === "config_or_credential_error")) {
        notes.push(
          sanitizeSingleLine(
            `配置/凭证异常（非代码缺陷，不生成代码修复提案）：[${cfg.errorCode}] x${cfg.count}${cfg.sampleMessage ? ` — ${cfg.sampleMessage}` : ""}`,
            240,
          ),
        );
      }

      const synthSpanId = this.traceStore && dreamTraceId ? newSpanId() : null;
      const clockStamp = () => (options.now ? nowIso : new Date().toISOString());
      if (this.traceStore && dreamTraceId && synthSpanId) {
        this.traceStore.startSpan({
          spanId: synthSpanId,
          traceId: dreamTraceId,
          parentSpanId: dreamRootSpanId,
          kind: "dreaming_synthesis",
          name: "dreaming.synthesis",
          status: "running",
          startedAt: clockStamp(),
          summary: { hasCustomSynthesizer: Boolean(options.synthesizer), promotedCount: promotedPreferences.length },
        });
      }

      const runSynthesis = async () => {
        if (options.synthesizer) {
          try {
            const synth = await options.synthesizer(snapshot);
            if (synth) {
              if (Array.isArray(synth.evolutionProposals)) {
                const extra = this.sanitizeProposalDrafts(synth.evolutionProposals);
                const seenTitles = new Set(evolutionProposals.map((p) => p.title));
                for (const p of extra) {
                  if (!seenTitles.has(p.title)) {
                    seenTitles.add(p.title);
                    evolutionProposals.push(p);
                  }
                }
              }
              if (synth.oneLineNotice !== undefined) {
                customNotice = synth.oneLineNotice === null
                  ? null
                  : (sanitizeSingleLine(synth.oneLineNotice, MAX_NOTICE_CHARS) || null);
              }
              if (Array.isArray(synth.notes)) {
                for (const n of synth.notes) {
                  const cleaned = sanitizeSingleLine(typeof n === "string" ? n : "", 240);
                  if (cleaned) notes.push(cleaned);
                }
              }
            }
          } catch (err) {
            notes.push(`Synthesizer hook failed open: ${sanitizeSingleLine(err instanceof Error ? err.message : String(err), 160)}`);
          }
        } else if (
          painPoints.length > 0
          || acpResearchNeeded.length > 0
          || promotedPreferences.length > 0
        ) {
          const gatewayNote = await this.runOptionalGatewayNote(snapshot);
          if (gatewayNote) notes.push(gatewayNote);
        }
      };

      try {
        if (dreamTraceId && synthSpanId) {
          await runWithTraceContext({ traceId: dreamTraceId, spanId: synthSpanId, rootKind: "dreaming" }, runSynthesis);
        } else {
          await runSynthesis();
        }
        if (this.traceStore && dreamTraceId && synthSpanId) {
          this.traceStore.finishSpan({ spanId: synthSpanId, traceId: dreamTraceId, status: "ok", endedAt: clockStamp(), summaryPatch: { noteCount: notes.length } });
        }
      } catch (synthErr) {
        if (this.traceStore && dreamTraceId && synthSpanId) {
          this.traceStore.finishSpan({
            spanId: synthSpanId,
            traceId: dreamTraceId,
            status: "error",
            endedAt: clockStamp(),
            errorCode: "dreaming_synthesis_error",
            errorClass: synthErr instanceof Error ? synthErr.name : "Error",
          });
        }
        throw synthErr;
      }

      evolutionProposals = this.sanitizeProposalDrafts(evolutionProposals);
      const defaultNotice = this.buildOneLineNotice({
        promotedPreferences,
        mergedCandidateGroups: consolidation.mergedGroups,
        tracePainPoints: painPoints,
        acpResearchNeeded,
        acpLowPassAgents,
        evolutionProposals,
      });
      const oneLineNotice = customNotice !== undefined ? customNotice : defaultNotice;

      const compactStamp = nowIso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      const runId = `dream_${compactStamp}_${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`;
      const reportJsonPath = path.join(this.reportsDir, `${runId}.json`);
      const reportMarkdownPath = path.join(this.reportsDir, `${runId}.md`);
      const reflectionMarkdownPath = path.join(this.dataDir, "dreaming", "reflections", `${formatLocalDateYmd(nowDate)}_alcor.md`);

      const report: DreamReport = {
        runId,
        ...(dreamTraceId ? { traceId: dreamTraceId } : {}),
        createdAt: nowIso,
        windowHours,
        inputFingerprint,
        headSha: gitSummary.headSha,
        gitDiffStat: gitSummary.diffStat,
        promotedPreferences,
        mergedCandidateGroups: consolidation.mergedGroups,
        supersededCandidateIds: consolidation.supersededIds,
        tracePainPoints: painPoints,
        feedbackSignals: recentFeedback,
        acpResearchNeeded,
        acpLowPassAgents,
        evolutionProposals,
        oneLineNotice,
        notes,
        reportJsonPath,
        reportMarkdownPath,
        reflectionMarkdownPath,
      };

      const markdownReport = renderReportMarkdown(report);
      atomicWriteText(reportJsonPath, JSON.stringify(report, null, 2));
      atomicWriteText(reportMarkdownPath, markdownReport);
      atomicWriteText(reflectionMarkdownPath, markdownReport);

      if (this.traceStore && dreamTraceId) {
        const emitAt = clockStamp();
        this.traceStore.startSpan({
          traceId: dreamTraceId,
          parentSpanId: dreamRootSpanId,
          kind: "dreaming_proposals",
          name: "dreaming.emit_proposals",
          status: "ok",
          startedAt: emitAt,
          endedAt: emitAt,
          summary: {
            runId,
            proposalCount: evolutionProposals.length,
            categories: evolutionProposals.map((p) => p.category),
            promotedCount: promotedPreferences.length,
          },
        });
      }

      // Recompute post-run steady-state fingerprint so a follow-up run after cooldown with
      // zero new activity cleanly skips with `unchanged_fingerprint` even if candidates were promoted.
      const postRunCandidates = promotedPreferences.length > 0 || consolidation.mergedGroups > 0
        ? this.readActiveCandidateSnapshot()
        : activeCandidates;
      const postRunFingerprint = postRunCandidates === activeCandidates
        ? inputFingerprint
        : this.computeSnapshotFingerprint({ ...snapshot, activeCandidates: postRunCandidates });

      // Reload latest persisted state AFTER async synthesis/gateway awaits so concurrent
      // enqueueTailNotice / consumePendingTailNotices mutations are never overwritten.
      const latestState = this.loadState();
      latestState.lastRunAt = nowIso;
      latestState.lastFingerprint = inputFingerprint;
      latestState.lastPostRunFingerprint = postRunFingerprint;
      latestState.lastReportId = runId;
      if (gitSummary.headSha) {
        latestState.lastHeadSha = gitSummary.headSha;
      }

      if (oneLineNotice) {
        const dupNotice = latestState.tailNotices.some((n) => n.source === "dreaming" && n.text === oneLineNotice);
        if (!dupNotice) {
          const seq = latestState.nextNoticeSeq;
          latestState.nextNoticeSeq = seq + 1;
          latestState.tailNotices.push({
            id: `dream_${runId}`,
            seq,
            source: "dreaming",
            text: oneLineNotice,
            visibility: "primary_bot",
            createdAt: nowIso,
          });
        }
      }

      this.saveState(latestState, nowIso);

      this.db.appendAuditEvent({
        eventType: "dreaming.completed",
        actor: "system",
        dataClass: "public",
        traceId: dreamTraceId,
        spanId: dreamRootSpanId,
        payload: {
          runId,
          windowHours,
          inputFingerprint,
          headSha: gitSummary.headSha,
          promotedCount: promotedPreferences.length,
          mergedCandidateGroups: consolidation.mergedGroups,
          painPointCount: painPoints.length,
          acpResearchCount: acpResearchNeeded.length,
          acpLowPassCount: acpLowPassAgents.length,
          proposalCount: evolutionProposals.length,
          hasNotice: Boolean(oneLineNotice),
        },
      });

      return {
        ran: true,
        report,
        inputFingerprint,
      };
    };

    try {
      const result = dreamTraceId && dreamRootSpanId
        ? await runWithTraceContext({ traceId: dreamTraceId, spanId: dreamRootSpanId, rootKind: "dreaming" }, executeBody)
        : await executeBody();
      if (this.traceStore && dreamTraceId && dreamRootSpanId) {
        const endStamp = options.now ? nowIso : new Date().toISOString();
        this.traceStore.finishSpan({
          spanId: dreamRootSpanId,
          traceId: dreamTraceId,
          status: "ok",
          endedAt: endStamp,
          summaryPatch: {
            runId: result.report?.runId ?? null,
            proposalCount: result.report?.evolutionProposals.length ?? 0,
            painPointCount: painPoints.length,
          },
        });
        this.traceStore.finishRun(dreamTraceId, "ok", endStamp);
      }
      return result;
    } catch (err) {
      if (this.traceStore && dreamTraceId && dreamRootSpanId) {
        const endStamp = options.now ? nowIso : new Date().toISOString();
        const msg = err instanceof Error ? err.message : String(err);
        this.traceStore.finishSpan({
          spanId: dreamRootSpanId,
          traceId: dreamTraceId,
          status: "error",
          endedAt: endStamp,
          errorCode: "dreaming_failed",
          errorClass: err instanceof Error ? err.name : "Error",
          summaryPatch: { error: sanitizeSingleLine(msg, 240) },
        });
        this.traceStore.finishRun(dreamTraceId, "error", endStamp);
      }
      throw err;
    }
  }
}
