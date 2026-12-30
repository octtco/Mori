import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import { causeMetadata, rankCandidates, proposalPriority, type RootCause } from "./evolution_candidates.ts";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern, type KernelGateway } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { AuditEventRecord, DeliveryFeedbackRecord, PersistedToolTraceEntry } from "../../types.ts";
import type { CognitiveIndex } from "../cognition/cognitive_index.ts";
import type { FeedbackLedger } from "../cognition/feedback_ledger.ts";
import { countIndependentCandidateSupport } from "../cognition/markdown_vault.ts";
import { redactSecretString } from "../observability/redaction.ts";
import { getCurrentTraceContext, newSpanId, newTraceId, runWithTraceContext } from "../observability/trace_context.ts";
import type { TraceQueryService, TraceRunRow, TraceSpanRow, TraceTimelineResult } from "../observability/trace_queries.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import type { DecisionPointRubric, DecisionPointStore } from "../eval/decision_point_store.ts";
import type { AcpCapabilityRosterSnapshot, AcpCapabilityStore } from "./acp_capability_store.ts";
import type {
  DreamingAuditAgent,
  DreamingAuditDecisionPointCandidate,
  DreamingAuditResult,
} from "./dreaming_auditor.ts";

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
  decisionPointStore?: DecisionPointStore;
  agenticAuditor?: DreamingAuditAgent;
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
  | "client_connectivity"
  | "cache_efficiency_issue"
  | "runtime_bug";

export type DreamUxFrictionSignalKind =
  | "user_correction_or_frustration"
  | "high_step_or_empty_tool_loop"
  | "slow_user_turn"
  | "builtin_capability_web_lookup"
  | "defensive_policy_change"
  | "unacted_delegation_dump"
  | "repeated_identical_tool_error"
  | "truncated_claim_mismatch"
  | "unnecessary_inline_card";

export interface DreamUxFrictionEpisode {
  id: string;
  signals: DreamUxFrictionSignalKind[];
  sessionId: string | null;
  traceId: string | null;
  messageId: string | null;
  at: string;
  durationMs: number | null;
  toolCallCount: number;
  maxToolDurationMs: number | null;
  toolsUsed: string[];
  userSnippet: string | null;
  assistantSnippet: string | null;
  followUpUserSnippet: string | null;
  summary: string;
  severity: number;
}

export interface DreamUxReflectionFinding {
  title: string;
  blindSpot: string;
  minimalImprovement: string;
  evidenceRefs: string[];
  suggestedArea?: string;
}

export interface DreamDecisionPointCandidate {
  episodeId: string;
  title?: string;
  rubric: Partial<DecisionPointRubric>;
}

export interface DreamUxReflectionResult {
  summary: string | null;
  findings: DreamUxReflectionFinding[];
  decisionPointCandidates?: DreamDecisionPointCandidate[];
  truncated?: boolean;
}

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

export interface DreamEvolutionProposalDraft extends RootCause {
  occurrences?: number;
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
  uxFrictionEpisodes?: DreamUxFrictionEpisode[];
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
  uxFrictionCount?: number;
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
  suggestions?: DreamEvolutionProposalDraft[];
  uxFrictionEpisodes?: DreamUxFrictionEpisode[];
  uxReflectionSummary?: string | null;
  uxReflectionFindings?: DreamUxReflectionFinding[];
  agenticAuditMeta?: {
    stepsUsed: number;
    toolCallsUsed: number;
    healthScore: number | null;
    truncated?: boolean;
    reportTruncated?: boolean;
    reportTruncationReason?: string;
    structuredRecovered?: boolean;
    structuredRecoveryFailed?: boolean;
    structuredExtractionTruncated?: boolean;
    structuredExtractionTruncationReason?: string;
  };
  capturedDecisionPointIds?: string[];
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
const UX_HIGH_STEP_TOOL_COUNT = 4;
const UX_SLOW_TOOL_THRESHOLD_MS = 15_000;
const UX_SLOW_USER_TURN_THRESHOLD_MS = 25_000;
const MAX_UX_FRICTION_EPISODES = 50;
const MAX_UX_REFLECTION_EPISODES = 30;
const MAX_UX_REFLECTION_INPUT_CHARS = 60_000;
const MAX_UX_REFLECTION_OUTPUT_TOKENS = 16_384;
const MAX_TAIL_NOTICES = 5;
const MAX_SESSION_CURSORS = 200;
const MAX_NOTICE_CHARS = 160;
const VALID_RUN_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const VALID_NOTICE_SOURCES = new Set<DreamTailNoticeSource>(["dreaming", "memory", "evolution"]);
const VALID_PROPOSAL_CATEGORIES = new Set<DreamProposalCategory>(["memory_or_prompt", "agent_code_fix", "acp_routing"]);

const USER_CORRECTION_FRUSTRATION_RE =
  /(?:为什么不用|为啥不用|已经.{0,16}接入|已经有|不是已经|不对|不是让你|不是要你|怎么这么笨|这么笨|太笨了|找不到|答非所问|搞反了|弄反了|搞错了|弄错了|重来|重新来|再试试|再试一次|没用到|没用上|盲搜|胡说|瞎编|\bwhy\s+didn'?t\s+you\b|\balready\s+have\b|\balready\s+integrated\b|\bthat'?s\s+wrong\b|\bwrong\b|\btry\s+again\b|\bnot\s+what\s+i\s+asked\b|\bstart\s+over\b)/i;

const BUILTIN_CAPABILITY_LOOKUP_RE =
  /(?:simple[-_\s]?intelligent[-_\s]?ui|intelligent[-_\s]?ui|\balcor\b)/i;

const EMPTY_TOOL_OUTPUT_RE =
  /(?:"(?:results|matches|entries|files|items|events|reminders|hits)"\s*:\s*\[\s*\]|"(?:count|total|matchCount|resultCount|hitCount)"\s*:\s*0\b|\b0\s+(?:results|matches|files|items)\b|未找到|没有找到|无匹配|空结果|no\s+(?:results|matches|files)\s+found)/i;

const TRUST_PROFILE_STRICTNESS: Readonly<Record<string, number>> = {
  strict: 2,
  balanced: 1,
  autonomous: 0,
};

const UX_SIGNAL_ORDER: Readonly<Record<DreamUxFrictionSignalKind, number>> = {
  user_correction_or_frustration: 0,
  unacted_delegation_dump: 1,
  truncated_claim_mismatch: 2,
  builtin_capability_web_lookup: 3,
  repeated_identical_tool_error: 4,
  high_step_or_empty_tool_loop: 5,
  unnecessary_inline_card: 6,
  slow_user_turn: 7,
  defensive_policy_change: 8,
};

const ACTION_REQUEST_FOR_DELEGATION_RE =
  /(?:帮我改|改一下|修改|修掉|重构|实现|写一个|跑一下|运行|部署|排查|测试|升级|git\s+|bun\s+|npm\s+|fix\s+|refactor|implement|build|run\s+tests)/i;

const SHELL_FENCE_OR_MANUAL_STEPS_RE =
  /(?:```(?:bash|sh|zsh|shell|console)\b|(?:你可以(?:在终端)?(?:运行|执行)|请(?:自行)?(?:运行|执行)|手动执行|run\s+(?:this|these)\s+command|you\s+can\s+run))/i;

const DELEGATION_OR_WRITE_TOOLS = new Set([
  "work_session",
  "work_session_spawn",
  "self_evolution_manage",
  "workspace_write",
]);

const TRUNCATED_OUTPUT_MARKER_RE =
  /(?:"truncated"\s*:\s*true|\bmax_depth\b|\bentry_budget\b|\btime_budget\b|output\s+truncated|结果已截断)/i;

const ABSOLUTE_ABSENCE_CLAIM_RE =
  /(?:没有找到任何|完全不存在|(?<!\d)0\s*(?:条|个|项|items)\b|找不到任何|全部查完|没有相关文件|no\s+(?:matching\s+)?files\s+exist)/i;

const ACKNOWLEDGES_TRUNCATION_RE =
  /(?:截断|上限|预算|未读完|未扫完|部分结果|truncat|budget|partial|incomplete)/i;

const INLINE_CARD_TAG_RE = /<card\b/i;
const INTERACTIVE_OR_CHART_CARD_RE =
  /(?:<(?:choice|select|slider|checkbox|checklist|input|form|button|chart|bar-chart|line-chart|pie-chart|sparkline|plot|graph|bar|line|pie)\b|type\s*=\s*["'](?:choice|form|chart|bar|line|pie|slider|checklist)["'])/i;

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

function extractSpanHttpStatus(span: TraceSpanRow): number | null {
  if (typeof span.summary.httpStatus === "number") return span.summary.httpStatus;
  if (typeof span.summary.statusCode === "number") return span.summary.statusCode;
  if (typeof span.summary.status === "number") return span.summary.status;
  return null;
}

function extractSpanEffectiveDurationMs(span: TraceSpanRow): number | null {
  if (span.durationMs !== null && Number.isFinite(span.durationMs) && span.durationMs >= 0) {
    return Math.round(span.durationMs);
  }
  const summaryMs = span.summary.durationMs;
  if (typeof summaryMs === "number" && Number.isFinite(summaryMs) && summaryMs >= 0) {
    return Math.round(summaryMs);
  }
  return null;
}

function isToolSpanEmptyResult(span: TraceSpanRow): boolean {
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

function extractToolArgsTextFromSpan(span: TraceSpanRow): string {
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

function isToolTraceEntryEmptyResult(entry: PersistedToolTraceEntry): boolean {
  if (entry.dataClass === "restricted") return false;
  return typeof entry.outputPreview === "string" && EMPTY_TOOL_OUTPUT_RE.test(entry.outputPreview);
}

function isWebLookupToolName(toolName: string | null | undefined): boolean {
  const normalized = (toolName ?? "").trim().toLowerCase();
  return normalized === "web_search" || normalized === "web_fetch";
}

function extractTraceIdFromMessageMeta(meta: Record<string, unknown>): string | null {
  if (typeof meta.traceId === "string" && meta.traceId.trim()) return meta.traceId.trim();
  const carrier = meta._trace;
  if (carrier && typeof carrier === "object" && !Array.isArray(carrier)) {
    const tid = (carrier as Record<string, unknown>).traceId;
    if (typeof tid === "string" && tid.trim()) return tid.trim();
  }
  return null;
}

function detectDefensivePolicyChange(ev: AuditEventRecord): string | null {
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

function describeTruncationStatus(reason: string | undefined, target: "prose" | "extraction"): string {
  const normalized = reason?.trim().toLowerCase();
  const subject = target === "prose" ? "正文" : "结构化 JSON 补提取";
  switch (normalized) {
    case "length":
    case "max_tokens":
    case "max_output_tokens":
      return target === "prose" ? "正文输出触及上限已截断" : "结构化 JSON 补提取触及上限截断";
    case "model_context_window_exceeded":
      return `${subject}因模型上下文窗口超限已截断`;
    case "content_filter":
      return `${subject}因触发内容安全过滤已截断`;
    default:
      return target === "prose" ? "正文输出已截断" : "结构化 JSON 补提取已截断";
  }
}

function describeTruncationCauseForNote(reason?: string): string {
  switch (reason?.trim().toLowerCase()) {
    case "length":
    case "max_tokens":
    case "max_output_tokens":
      return "触及 token 上限";
    case "model_context_window_exceeded":
      return "触及模型上下文窗口上限";
    case "content_filter":
      return "触发内容安全过滤";
    default:
      return "发生截断";
  }
}

function formatAgenticAuditCompleteness(audit: DreamingAuditResult): string | null {
  const reportTruncated = audit.reportTruncated ?? (audit.truncated === true && !audit.structuredExtractionTruncated);
  const structuredExtractionTruncated = audit.structuredExtractionTruncated === true;
  const structuredRecovered = audit.structuredRecovered === true;
  const structuredRecoveryFailed = audit.structuredRecoveryFailed === true;
  if (!reportTruncated && !structuredExtractionTruncated && !structuredRecovered && !structuredRecoveryFailed) {
    return null;
  }
  const proseStatus = reportTruncated
    ? describeTruncationStatus(audit.reportTruncationReason, "prose")
    : "正文完整";
  if (structuredExtractionTruncated) {
    const extractStatus = describeTruncationStatus(audit.structuredExtractionTruncationReason, "extraction");
    if (structuredRecovered) {
      return `${proseStatus}；${extractStatus}（部分恢复）`;
    }
    return `${proseStatus}；${extractStatus}，补提取失败（未完整恢复）`;
  }
  if (structuredRecovered) {
    return `${proseStatus}；结构化 JSON 已通过补提取恢复`;
  }
  if (structuredRecoveryFailed) {
    return `${proseStatus}；结构化 JSON 补提取失败（未完整恢复）`;
  }
  return `${proseStatus}；未触发结构化补提取，末尾结构化内容可能不完整`;
}

function formatAgenticAuditNote(audit: DreamingAuditResult): string | null {
  const reportTruncated = audit.reportTruncated ?? (audit.truncated === true && !audit.structuredExtractionTruncated);
  const structuredExtractionTruncated = audit.structuredExtractionTruncated === true;
  const structuredRecovered = audit.structuredRecovered === true;
  const structuredRecoveryFailed = audit.structuredRecoveryFailed === true;
  if (!audit.truncated && !reportTruncated && !structuredExtractionTruncated && !structuredRecoveryFailed) {
    return null;
  }
  const proseCause = describeTruncationCauseForNote(audit.reportTruncationReason);
  const extractCause = describeTruncationCauseForNote(audit.structuredExtractionTruncationReason);
  if (reportTruncated && structuredRecovered && !structuredExtractionTruncated) {
    return `Agentic 审计正文输出${proseCause}（正文可能不完整），结构化 JSON 已通过补提取恢复。`;
  }
  if (reportTruncated && structuredExtractionTruncated) {
    return structuredRecovered
      ? `Agentic 审计正文输出${proseCause}且结构化补提取${extractCause}，正文可能不完整，结构化 JSON 仅部分恢复。`
      : `Agentic 审计正文输出${proseCause}且结构化补提取${extractCause}，补提取失败，结构化内容未完整恢复。`;
  }
  if (reportTruncated && structuredRecoveryFailed) {
    return `Agentic 审计正文输出${proseCause}（正文可能不完整），结构化 JSON 补提取失败，结构化内容未完整恢复。`;
  }
  if (!reportTruncated && structuredExtractionTruncated) {
    return structuredRecovered
      ? `Agentic 审计正文完整，但结构化补提取${extractCause}，结构化 JSON 仅部分恢复。`
      : `Agentic 审计正文完整，但结构化补提取${extractCause}且补提取失败，结构化内容未完整恢复。`;
  }
  if (!reportTruncated && structuredRecoveryFailed) {
    return "Agentic 审计正文完整，但结构化 JSON 补提取失败，结构化内容未完整恢复。";
  }
  return `Agentic 审计正文输出${proseCause}，未完成结构化补提取，正文及末尾结构化内容可能不完整。`;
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

  const uxEpisodes = Array.isArray(report.uxFrictionEpisodes) ? report.uxFrictionEpisodes : [];
  const uxFindings = Array.isArray(report.uxReflectionFindings) ? report.uxReflectionFindings : [];
  const uxSummary = typeof report.uxReflectionSummary === "string" && report.uxReflectionSummary.trim()
    ? report.uxReflectionSummary.trim()
    : null;
  lines.push("## Conversation UX & Soft-Friction Review");
  if (uxEpisodes.length === 0 && uxFindings.length === 0 && !uxSummary) {
    lines.push("- (no soft-friction episodes detected)");
  } else {
    for (const ep of uxEpisodes) {
      const refs: string[] = [];
      if (ep.sessionId) refs.push(`session=\`${ep.sessionId}\``);
      if (ep.traceId) refs.push(`trace=\`${ep.traceId}\``);
      if (!ep.traceId && ep.messageId) refs.push(`msg=\`${ep.messageId}\``);
      if (refs.length === 0) refs.push(`ref=\`${ep.id}\``);
      const metrics: string[] = [];
      if (ep.toolCallCount > 0) metrics.push(`tools=${ep.toolCallCount}`);
      if (ep.maxToolDurationMs !== null && ep.maxToolDurationMs > 0) metrics.push(`maxTool=${ep.maxToolDurationMs}ms`);
      if (ep.durationMs !== null && ep.durationMs > 0) metrics.push(`dur=${ep.durationMs}ms`);
      const metricPart = metrics.length > 0 ? ` (${metrics.join(", ")})` : "";
      lines.push(`- [${ep.signals.join(", ")}] ${refs.join(" ")}${metricPart} — ${ep.summary}`);
      if (ep.userSnippet) {
        lines.push(`  - User: ${sanitizeSingleLine(ep.userSnippet, 240)}`);
      }
      if (ep.followUpUserSnippet) {
        lines.push(`  - Follow-up: ${sanitizeSingleLine(ep.followUpUserSnippet, 240)}`);
      }
    }
    if (uxSummary || uxFindings.length > 0) {
      lines.push("");
      lines.push("### UX Reflection Findings");
      if (uxSummary) {
        lines.push(`- Summary: ${uxSummary}`);
      }
      for (const f of uxFindings) {
        const areaTag = f.suggestedArea ? ` [${f.suggestedArea}]` : "";
        const evTag = f.evidenceRefs.length > 0 ? ` | evidence: ${f.evidenceRefs.map((r) => `\`${r}\``).join(", ")}` : "";
        lines.push(`- **${f.title}**${areaTag}${evTag}`);
        if (f.blindSpot) lines.push(`  - Blind spot: ${f.blindSpot}`);
        if (f.minimalImprovement) lines.push(`  - Minimal improvement: ${f.minimalImprovement}`);
      }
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

  if (report.suggestions?.length) {
    lines.push("## 建议池（仅供审阅）", ...report.suggestions.map(p => `- ${p.title} — ${p.summary} (${p.evidenceRefs.join(", ")})`), "");
  }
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
  private readonly decisionPointStore?: DecisionPointStore;
  private readonly agenticAuditor?: DreamingAuditAgent;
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
    this.decisionPointStore = deps.decisionPointStore;
    this.agenticAuditor = deps.agenticAuditor;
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

  public collectUxFrictionEpisodes(windowHours = DEFAULT_WINDOW_HOURS, nowDate = this.nowFn()): DreamUxFrictionEpisode[] {
    const safeHours = Math.max(1, Math.min(24 * 60, Math.trunc(windowHours)));
    const windowStartIso = new Date(nowDate.getTime() - safeHours * 3_600_000).toISOString();
    return this.collectConversationUxEpisodes(windowStartIso, new Map<string, boolean>());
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
          ...(Array.isArray(parsed.uxFrictionEpisodes) ? { uxFrictionCount: parsed.uxFrictionEpisodes.length } : {}),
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

    if (session.dataClass === "restricted" || !resolveSideChatCapabilities(session).allowDreaming || this.isSideChatSession(session)) {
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

  private computeTimelineApprovalWait(
    tl: TraceTimelineResult,
    endMs: number,
  ): { approvalWaitMs: number; hasAcpSpan: boolean; hasApprovalActivity: boolean } {
    let approvalWaitMs = 0;
    let hasAcpSpan = false;
    let hasApprovalActivity = false;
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
        if (Number.isFinite(ms)) {
          earliestApprovalCreatedMs = earliestApprovalCreatedMs === null ? ms : Math.min(earliestApprovalCreatedMs, ms);
        }
      }
      if (sp.kind === "approval_resolved" || sp.kind === "approval") {
        hasApprovalActivity = true;
        const w = Number(sp.summary.approvalWaitMs ?? sp.summary.waitMs ?? 0);
        if (Number.isFinite(w) && w > 0) approvalWaitMs += w;
        const ms = Date.parse(sp.startedAt);
        if (Number.isFinite(ms)) {
          latestApprovalResolvedMs = latestApprovalResolvedMs === null ? ms : Math.max(latestApprovalResolvedMs, ms);
        }
      }
    }

    for (const lt of tl.linkedTraces) {
      if (lt.relation === "approval_resolution") {
        hasApprovalActivity = true;
        const resTl = this.traceQueries?.getTimeline(lt.run.traceId, { depth: 0, maxSpans: 10, includePayloads: false });
        if (resTl) {
          for (const rsp of resTl.spans) {
            const w = Number(rsp.summary.approvalWaitMs ?? rsp.summary.waitMs ?? 0);
            if (Number.isFinite(w) && w > 0) approvalWaitMs += w;
          }
        }
        const ms = Date.parse(lt.run.rootAt);
        if (Number.isFinite(ms)) {
          latestApprovalResolvedMs = latestApprovalResolvedMs === null ? ms : Math.max(latestApprovalResolvedMs, ms);
        }
      }
    }

    if (approvalWaitMs === 0 && earliestApprovalCreatedMs !== null && latestApprovalResolvedMs !== null && latestApprovalResolvedMs > earliestApprovalCreatedMs) {
      approvalWaitMs = latestApprovalResolvedMs - earliestApprovalCreatedMs;
    }
    if (approvalWaitMs === 0 && hasApprovalActivity && earliestApprovalCreatedMs !== null && Number.isFinite(endMs) && endMs > earliestApprovalCreatedMs) {
      approvalWaitMs = endMs - earliestApprovalCreatedMs;
    }

    return { approvalWaitMs, hasAcpSpan, hasApprovalActivity };
  }

  private collectConversationUxEpisodes(
    windowStartIso: string,
    excludedCache: Map<string, boolean>,
  ): DreamUxFrictionEpisode[] {
    interface RawMessageRow {
      id: string;
      session_id: string;
      role: string;
      content: string;
      status: string;
      data_class: string;
      metadata_json: string;
      created_at: string;
    }
    interface ParsedMsg {
      id: string;
      sessionId: string;
      role: "user" | "assistant";
      content: string;
      status: string;
      dataClass: string;
      metadata: Record<string, unknown>;
      createdAt: string;
    }
    interface MutableEpisode {
      id: string;
      signals: Set<DreamUxFrictionSignalKind>;
      reasons: string[];
      sessionId: string | null;
      traceId: string | null;
      messageId: string | null;
      at: string;
      durationMs: number | null;
      toolCallCount: number;
      maxToolDurationMs: number | null;
      toolsUsed: Set<string>;
      userSnippet: string | null;
      assistantSnippet: string | null;
      followUpUserSnippet: string | null;
    }

    const episodesByKey = new Map<string, MutableEpisode>();
    const msgIdToEpisodeKey = new Map<string, string>();
    const traceInspectedMsgIds = new Set<string>();

    const upsertEpisode = (
      key: string,
      patch: {
        signals?: readonly DreamUxFrictionSignalKind[];
        reason?: string | null;
        sessionId?: string | null;
        traceId?: string | null;
        messageId?: string | null;
        at: string;
        durationMs?: number | null;
        toolCallCount?: number;
        maxToolDurationMs?: number | null;
        toolsUsed?: readonly string[];
        userSnippet?: string | null;
        assistantSnippet?: string | null;
        followUpUserSnippet?: string | null;
      },
    ): MutableEpisode => {
      let ep = episodesByKey.get(key);
      if (!ep) {
        ep = {
          id: key,
          signals: new Set<DreamUxFrictionSignalKind>(),
          reasons: [],
          sessionId: patch.sessionId ?? null,
          traceId: patch.traceId ?? null,
          messageId: patch.messageId ?? null,
          at: patch.at,
          durationMs: patch.durationMs ?? null,
          toolCallCount: patch.toolCallCount ?? 0,
          maxToolDurationMs: patch.maxToolDurationMs ?? null,
          toolsUsed: new Set<string>(),
          userSnippet: null,
          assistantSnippet: null,
          followUpUserSnippet: null,
        };
        episodesByKey.set(key, ep);
      }
      if (patch.signals) {
        for (const sig of patch.signals) ep.signals.add(sig);
      }
      if (patch.reason) {
        const cleanReason = sanitizeSingleLine(patch.reason, 400);
        if (cleanReason && !ep.reasons.includes(cleanReason)) {
          ep.reasons.push(cleanReason);
        }
      }
      if (!ep.sessionId && patch.sessionId) ep.sessionId = patch.sessionId;
      if (!ep.traceId && patch.traceId) ep.traceId = patch.traceId;
      if (!ep.messageId && patch.messageId) ep.messageId = patch.messageId;
      if (patch.at && (!ep.at || patch.at > ep.at)) ep.at = patch.at;
      if (typeof patch.durationMs === "number" && Number.isFinite(patch.durationMs) && patch.durationMs >= 0) {
        ep.durationMs = ep.durationMs === null ? Math.round(patch.durationMs) : Math.max(ep.durationMs, Math.round(patch.durationMs));
      }
      if (typeof patch.toolCallCount === "number" && patch.toolCallCount > ep.toolCallCount) {
        ep.toolCallCount = patch.toolCallCount;
      }
      if (typeof patch.maxToolDurationMs === "number" && Number.isFinite(patch.maxToolDurationMs) && patch.maxToolDurationMs >= 0) {
        ep.maxToolDurationMs = ep.maxToolDurationMs === null
          ? Math.round(patch.maxToolDurationMs)
          : Math.max(ep.maxToolDurationMs, Math.round(patch.maxToolDurationMs));
      }
      if (patch.toolsUsed) {
        for (const t of patch.toolsUsed) {
          const cleanTool = sanitizeSingleLine(t, 60);
          if (cleanTool) ep.toolsUsed.add(cleanTool);
        }
      }
      if (!ep.userSnippet && patch.userSnippet) {
        const clean = sanitizeSingleLine(patch.userSnippet, 1_200);
        if (clean) ep.userSnippet = clean;
      }
      if (!ep.assistantSnippet && patch.assistantSnippet) {
        const clean = sanitizeSingleLine(patch.assistantSnippet, 1_200);
        if (clean) ep.assistantSnippet = clean;
      }
      if (!ep.followUpUserSnippet && patch.followUpUserSnippet) {
        const clean = sanitizeSingleLine(patch.followUpUserSnippet, 800);
        if (clean) ep.followUpUserSnippet = clean;
      }
      return ep;
    };

    // 1. Collect bounded, non-restricted messages from non-excluded sessions within window.
    const messagesBySession = new Map<string, ParsedMsg[]>();
    const msgById = new Map<string, ParsedMsg>();
    try {
      const rawRows = this.db.raw.query<RawMessageRow, [string]>(
        `SELECT id, session_id, role, content, status, data_class, metadata_json, created_at
         FROM messages
         WHERE created_at >= ?
           AND data_class != 'restricted'
           AND role IN ('user', 'assistant')
         ORDER BY created_at DESC, rowid DESC
         LIMIT 240`,
      ).all(windowStartIso);

      for (let i = rawRows.length - 1; i >= 0; i -= 1) {
        const r = rawRows[i]!;
        if (r.data_class === "restricted") continue;
        if (this.isSessionExcludedFromGlobalDreaming(r.session_id, excludedCache)) continue;
        let meta: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(r.metadata_json);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            meta = parsed as Record<string, unknown>;
          }
        } catch {
          // Ignore malformed message metadata JSON.
        }
        if (meta.superseded === true) continue;
        const msg: ParsedMsg = {
          id: r.id,
          sessionId: r.session_id,
          role: r.role === "assistant" ? "assistant" : "user",
          content: r.content,
          status: r.status,
          dataClass: r.data_class,
          metadata: meta,
          createdAt: r.created_at,
        };
        msgById.set(msg.id, msg);
        const list = messagesBySession.get(msg.sessionId) ?? [];
        list.push(msg);
        messagesBySession.set(msg.sessionId, list);
      }
    } catch {
      // Fail-open if messages table query fails.
    }

    const isGenuineUserMessage = (m: ParsedMsg): boolean =>
      m.role === "user"
      && m.metadata.systemContinuation !== true
      && m.metadata.systemDiagnostic !== true
      && m.metadata.userAuthored !== false;

    const assistantByUserMsgId = new Map<string, ParsedMsg>();
    const userBeforeAssistantId = new Map<string, ParsedMsg>();
    const followUpUserByAssistantId = new Map<string, ParsedMsg>();
    const turnByTraceId = new Map<string, { sessionId: string; userMsg?: ParsedMsg; assistantMsg?: ParsedMsg; followUpUserMsg?: ParsedMsg }>();

    for (const [sessionId, msgs] of messagesBySession) {
      for (let i = 0; i < msgs.length; i += 1) {
        const cur = msgs[i]!;
        if (cur.role !== "assistant") continue;
        let prevUser: ParsedMsg | undefined;
        for (let j = i - 1; j >= 0; j -= 1) {
          if (msgs[j]!.role === "assistant") break;
          if (isGenuineUserMessage(msgs[j]!)) {
            prevUser = msgs[j]!;
            break;
          }
        }
        let followUpUser: ParsedMsg | undefined;
        for (let k = i + 1; k < msgs.length; k += 1) {
          if (msgs[k]!.role === "assistant") break;
          if (isGenuineUserMessage(msgs[k]!)) {
            followUpUser = msgs[k]!;
            break;
          }
        }
        if (prevUser) {
          assistantByUserMsgId.set(prevUser.id, cur);
          userBeforeAssistantId.set(cur.id, prevUser);
        }
        if (followUpUser) {
          followUpUserByAssistantId.set(cur.id, followUpUser);
        }
        const linkedTraceId = extractTraceIdFromMessageMeta(cur.metadata)
          ?? (prevUser ? extractTraceIdFromMessageMeta(prevUser.metadata) : null);
        if (linkedTraceId) {
          turnByTraceId.set(linkedTraceId, {
            sessionId,
            userMsg: prevUser,
            assistantMsg: cur,
            followUpUserMsg: followUpUser,
          });
        }
      }
    }

    // 2. Inspect recent conversational trace runs (even status === "ok"!) for soft friction.
    if (this.traceQueries) {
      let conversationalRuns: Array<TraceRunRow & { spanCount: number; errorCount: number; lastErrorCode: string | null }> = [];
      try {
        conversationalRuns = this.traceQueries.findTraces({
          since: windowStartIso,
          rootKind: ["user_turn", "task_followup", "card_action", "routine_run"],
          limit: 40,
        });
      } catch {
        // Fail-open if trace lookup fails.
        conversationalRuns = [];
      }

      for (const run of conversationalRuns) {
        if (
          this.isSessionExcludedFromGlobalDreaming(run.sessionId, excludedCache)
          || this.isSessionExcludedFromGlobalDreaming(run.taskId, excludedCache)
          || this.isMessageExcludedFromGlobalDreaming(run.messageId, excludedCache)
        ) {
          continue;
        }
        let tl: TraceTimelineResult | null = null;
        try {
          tl = this.traceQueries.getTimeline(run.traceId, { depth: 1, maxSpans: 80, includePayloads: false });
        } catch {
          // Fail-open on unreadable trace timeline.
          tl = null;
        }
        if (!tl) continue;

        // Strictly exclude any trace containing restricted blobs or restricted/excluded span references.
        if (tl.blobs.some((b) => b.dataClass === "restricted")) continue;
        let hasExcludedSpan = false;
        for (const sp of tl.spans) {
          if (
            sp.summary.dataClass === "restricted"
            || this.isSessionExcludedFromGlobalDreaming(sp.sessionId, excludedCache)
            || this.isSessionExcludedFromGlobalDreaming(sp.taskId, excludedCache)
            || this.isMessageExcludedFromGlobalDreaming(sp.messageId, excludedCache)
          ) {
            hasExcludedSpan = true;
            break;
          }
        }
        if (hasExcludedSpan) continue;

        const linkedTurn = turnByTraceId.get(run.traceId);
        let userMsg = linkedTurn?.userMsg;
        let assistantMsg = linkedTurn?.assistantMsg;
        if (!userMsg && run.messageId) {
          const runMsg = msgById.get(run.messageId);
          if (runMsg?.role === "user") {
            userMsg = runMsg;
            if (!assistantMsg) assistantMsg = assistantByUserMsgId.get(runMsg.id);
          } else if (runMsg?.role === "assistant") {
            assistantMsg = runMsg;
            userMsg = userBeforeAssistantId.get(runMsg.id);
          }
        }
        if (!assistantMsg) {
          for (const sp of tl.spans) {
            if (!sp.messageId) continue;
            const spanMsg = msgById.get(sp.messageId);
            if (spanMsg?.role === "assistant") {
              assistantMsg = spanMsg;
              if (!userMsg) userMsg = userBeforeAssistantId.get(spanMsg.id);
              break;
            }
          }
        }
        const followUpUserMsg = linkedTurn?.followUpUserMsg
          ?? (assistantMsg ? followUpUserByAssistantId.get(assistantMsg.id) : undefined);

        if (userMsg) traceInspectedMsgIds.add(userMsg.id);
        if (assistantMsg) traceInspectedMsgIds.add(assistantMsg.id);

        const toolSpans = tl.spans.filter((sp) => sp.kind === "tool" || sp.kind === "acp_tool");
        const toolCallCount = toolSpans.length;
        const toolsUsed: string[] = [];
        const toolNameCounts = new Map<string, number>();
        let maxToolDurationMs: number | null = null;
        let slowToolName: string | null = null;
        let failedToolCount = 0;
        let firstFailedIdx = -1;
        let emptyToolCount = 0;
        let hasLoopGuard = false;
        const errorOrEmptyToolNames = new Set<string>();
        let builtinWebLookupDetail: string | null = null;

        for (let idx = 0; idx < toolSpans.length; idx += 1) {
          const sp = toolSpans[idx]!;
          const tName = extractSpanToolName(sp) ?? sp.name;
          toolsUsed.push(tName);
          toolNameCounts.set(tName, (toolNameCounts.get(tName) ?? 0) + 1);

          const waitedOnApproval = Boolean(
            sp.approvalId
            || sp.summary.approvalId
            || sp.summary.status === "awaiting_approval",
          );
          const durMs = extractSpanEffectiveDurationMs(sp);
          if (!waitedOnApproval && durMs !== null && (maxToolDurationMs === null || durMs > maxToolDurationMs)) {
            maxToolDurationMs = durMs;
            slowToolName = tName;
          }

          const isFailed = sp.status === "error" || Boolean(sp.errorCode);
          if (isFailed) {
            failedToolCount += 1;
            if (firstFailedIdx < 0) firstFailedIdx = idx;
            errorOrEmptyToolNames.add(tName);
          }
          if (sp.errorCode === "tool.loop_detected" || sp.summary.reason === "tool_loop_detected") {
            hasLoopGuard = true;
          }
          if (isToolSpanEmptyResult(sp)) {
            emptyToolCount += 1;
            errorOrEmptyToolNames.add(tName);
          }

          if (isWebLookupToolName(tName)) {
            const argsText = extractToolArgsTextFromSpan(sp);
            if (argsText && BUILTIN_CAPABILITY_LOOKUP_RE.test(argsText)) {
              builtinWebLookupDetail = sanitizeSingleLine(`${tName}(${argsText})`, 140);
            }
          }
        }

        const hasRepeatedErrorOrEmptyTool = Array.from(errorOrEmptyToolNames).some(
          (name) => (toolNameCounts.get(name) ?? 0) >= 2,
        );
        const hasErrorThenDetour = failedToolCount >= 1 && firstFailedIdx >= 0 && firstFailedIdx < toolCallCount - 1;
        const hasErrorOrEmptyDetour =
          hasLoopGuard
          || failedToolCount >= 2
          || emptyToolCount >= 2
          || hasErrorThenDetour
          || hasRepeatedErrorOrEmptyTool
          || (toolCallCount >= 3 && (failedToolCount >= 1 || emptyToolCount >= 1));

        const signals: DreamUxFrictionSignalKind[] = [];
        const reasons: string[] = [];

        if (
          toolCallCount >= UX_HIGH_STEP_TOOL_COUNT
          || (maxToolDurationMs !== null && maxToolDurationMs >= UX_SLOW_TOOL_THRESHOLD_MS)
          || hasErrorOrEmptyDetour
        ) {
          signals.push("high_step_or_empty_tool_loop");
          const parts: string[] = [];
          if (toolCallCount >= UX_HIGH_STEP_TOOL_COUNT) parts.push(`单轮调用 ${toolCallCount} 次工具`);
          if (maxToolDurationMs !== null && maxToolDurationMs >= UX_SLOW_TOOL_THRESHOLD_MS) {
            parts.push(`单次工具 ${slowToolName ?? "tool"} 耗时 ${maxToolDurationMs}ms`);
          }
          if (hasErrorOrEmptyDetour) {
            parts.push(`工具报错/空结果绕路（failed=${failedToolCount}, empty=${emptyToolCount}）`);
          }
          reasons.push(parts.join("；"));
        }

        if (builtinWebLookupDetail) {
          signals.push("builtin_capability_web_lookup");
          reasons.push(`对内置能力发起外网检索：${builtinWebLookupDetail}`);
        }

        const startMs = Date.parse(run.rootAt);
        const endMs = Date.parse(run.lastAt);
        const runDurationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
          ? endMs - startMs
          : null;
        let activeDurationMs = runDurationMs;
        if (run.rootKind === "user_turn" && run.status === "ok" && runDurationMs !== null) {
          const waitStats = this.computeTimelineApprovalWait(tl, endMs);
          activeDurationMs = Math.max(0, runDurationMs - waitStats.approvalWaitMs);
          if (activeDurationMs >= UX_SLOW_USER_TURN_THRESHOLD_MS) {
            signals.push("slow_user_turn");
            reasons.push(
              `用户回合活跃耗时 ${activeDurationMs}ms${waitStats.approvalWaitMs > 0 ? `（已扣除审批等待 ${waitStats.approvalWaitMs}ms）` : ""}`,
            );
          }
        }

        const key = `trace:${run.traceId}`;
        if (signals.length > 0) {
          upsertEpisode(key, {
            signals,
            reason: reasons.join("；"),
            sessionId: run.sessionId ?? userMsg?.sessionId ?? assistantMsg?.sessionId ?? null,
            traceId: run.traceId,
            messageId: assistantMsg?.id ?? userMsg?.id ?? run.messageId ?? null,
            at: run.rootAt,
            durationMs: activeDurationMs,
            toolCallCount,
            maxToolDurationMs,
            toolsUsed,
            userSnippet: userMsg?.content ?? null,
            assistantSnippet: assistantMsg?.content ?? null,
            followUpUserSnippet: followUpUserMsg?.content ?? null,
          });
          if (userMsg) msgIdToEpisodeKey.set(userMsg.id, key);
          if (assistantMsg) msgIdToEpisodeKey.set(assistantMsg.id, key);
        } else if (userMsg || assistantMsg) {
          // Even if the trace itself had no tool/latency friction, map message IDs to this traceId
          // so a follow-up user correction links back to this exact traceId!
          if (userMsg && !msgIdToEpisodeKey.has(userMsg.id)) msgIdToEpisodeKey.set(userMsg.id, key);
          if (assistantMsg && !msgIdToEpisodeKey.has(assistantMsg.id)) msgIdToEpisodeKey.set(assistantMsg.id, key);
        }
      }
    }

    // 3. Inspect recent messages for follow-up user corrections/frustration and persisted toolTrace friction.
    for (const [sessionId, msgs] of messagesBySession) {
      for (const msg of msgs) {
        if (msg.role !== "assistant") continue;
        const prevUser = userBeforeAssistantId.get(msg.id);
        const followUpUser = followUpUserByAssistantId.get(msg.id);
        const linkedTraceId = extractTraceIdFromMessageMeta(msg.metadata)
          ?? (prevUser ? extractTraceIdFromMessageMeta(prevUser.metadata) : null);

        const signals: DreamUxFrictionSignalKind[] = [];
        const reasons: string[] = [];
        const toolsUsed: string[] = [];
        let toolCallCount = 0;

        if (followUpUser && USER_CORRECTION_FRUSTRATION_RE.test(followUpUser.content)) {
          signals.push("user_correction_or_frustration");
          reasons.push(`用户后续纠偏/不满：「${sanitizeSingleLine(followUpUser.content, 100)}」`);
        }

        const rawToolTrace = Array.isArray(msg.metadata.toolTrace)
          ? (msg.metadata.toolTrace as PersistedToolTraceEntry[])
          : [];
        if (rawToolTrace.length > 0) {
          toolCallCount = rawToolTrace.length;
          let failedCount = 0;
          let firstFailedIdx = -1;
          let emptyCount = 0;
          const countsByTool = new Map<string, number>();
          const errOrEmptyNames = new Set<string>();
          const failedArgKeys = new Set<string>();
          let repeatedIdenticalFailedTool: string | null = null;
          let hasTruncatedToolOutput = false;
          let webLookupDetail: string | null = null;

          for (let idx = 0; idx < rawToolTrace.length; idx += 1) {
            const entry = rawToolTrace[idx]!;
            const tName = typeof entry.toolName === "string" ? entry.toolName : "";
            if (tName) {
              toolsUsed.push(tName);
              countsByTool.set(tName, (countsByTool.get(tName) ?? 0) + 1);
            }
            const failed = entry.status === "failed" || entry.status === "rejected" || entry.status === "unknown" || Boolean(entry.errorText);
            const normalizedArgKey = tName
              ? `${tName}:${(entry.argumentsJson || entry.argsPreview || "").replace(/\s+/g, " ").trim()}`
              : "";
            if (failed) {
              failedCount += 1;
              if (firstFailedIdx < 0) firstFailedIdx = idx;
              if (tName) errOrEmptyNames.add(tName);
              if (normalizedArgKey) {
                if (failedArgKeys.has(normalizedArgKey)) {
                  repeatedIdenticalFailedTool = tName;
                } else {
                  failedArgKeys.add(normalizedArgKey);
                }
              }
            }
            if (isToolTraceEntryEmptyResult(entry)) {
              emptyCount += 1;
              if (tName) errOrEmptyNames.add(tName);
            }
            const resultPreview = `${entry.outputPreview ?? ""} ${entry.errorText ?? ""}`;
            if (TRUNCATED_OUTPUT_MARKER_RE.test(resultPreview)) {
              hasTruncatedToolOutput = true;
            }
            if (entry.dataClass !== "restricted" && isWebLookupToolName(tName)) {
              const argsText = `${entry.argsPreview ?? ""} ${entry.argumentsJson ?? ""}`;
              if (BUILTIN_CAPABILITY_LOOKUP_RE.test(argsText)) {
                webLookupDetail = sanitizeSingleLine(`${tName}(${entry.argsPreview || argsText})`, 140);
              }
            }
          }

          if (repeatedIdenticalFailedTool) {
            signals.push("repeated_identical_tool_error");
            reasons.push(`工具 ${repeatedIdenticalFailedTool} 报错后使用相同参数重复重试`);
          }
          if (
            hasTruncatedToolOutput
            && ABSOLUTE_ABSENCE_CLAIM_RE.test(msg.content)
            && !ACKNOWLEDGES_TRUNCATION_RE.test(msg.content)
          ) {
            signals.push("truncated_claim_mismatch");
            reasons.push("工具返回存在截断/预算上限，但回复直接断言不存在或 0 条");
          }

          const repeatedErrOrEmpty = Array.from(errOrEmptyNames).some((n) => (countsByTool.get(n) ?? 0) >= 2);
          const hasDetour =
            msg.metadata.stepLimitReached === true
            || failedCount >= 2
            || emptyCount >= 2
            || (failedCount >= 1 && firstFailedIdx >= 0 && firstFailedIdx < rawToolTrace.length - 1)
            || repeatedErrOrEmpty
            || (rawToolTrace.length >= 3 && (failedCount >= 1 || emptyCount >= 1));

          if (rawToolTrace.length >= UX_HIGH_STEP_TOOL_COUNT || hasDetour) {
            signals.push("high_step_or_empty_tool_loop");
            reasons.push(
              rawToolTrace.length >= UX_HIGH_STEP_TOOL_COUNT
                ? `回合内执行 ${rawToolTrace.length} 次工具调用`
                : `工具报错/空结果绕路（failed=${failedCount}, empty=${emptyCount}）`,
            );
          }
          if (webLookupDetail) {
            signals.push("builtin_capability_web_lookup");
            reasons.push(`对内置能力发起外网检索：${webLookupDetail}`);
          }
        }

        const usedDelegationOrWrite = toolsUsed.some((t) => DELEGATION_OR_WRITE_TOOLS.has(t));
        const hasShellCodeFence = /```(?:bash|sh|zsh|shell|console)\b/i.test(msg.content);
        if (
          prevUser
          && !usedDelegationOrWrite
          && ACTION_REQUEST_FOR_DELEGATION_RE.test(prevUser.content)
          && (
            (hasShellCodeFence && msg.content.length >= 40)
            || (msg.content.length >= 80 && SHELL_FENCE_OR_MANUAL_STEPS_RE.test(msg.content))
          )
        ) {
          signals.push("unacted_delegation_dump");
          reasons.push("用户要求改代码/跑命令，但主对话未派发 work_session 而直接输出终端命令或手动步骤");
        }

        if (
          INLINE_CARD_TAG_RE.test(msg.content)
          && !INTERACTIVE_OR_CHART_CARD_RE.test(msg.content)
        ) {
          signals.push("unnecessary_inline_card");
          reasons.push("非交互/非定量图表的普通回复中使用了 <card>");
        }

        if (signals.length === 0) continue;

        const existingKey = msgIdToEpisodeKey.get(msg.id)
          ?? (prevUser ? msgIdToEpisodeKey.get(prevUser.id) : undefined)
          ?? (linkedTraceId ? `trace:${linkedTraceId}` : undefined);
        const key = existingKey ?? `msg:${msg.id}`;
        const resolvedTraceId = linkedTraceId
          ?? (existingKey?.startsWith("trace:") ? existingKey.slice("trace:".length) : null);

        upsertEpisode(key, {
          signals,
          reason: reasons.join("；"),
          sessionId,
          traceId: resolvedTraceId,
          messageId: msg.id,
          at: followUpUser?.createdAt ?? msg.createdAt,
          toolCallCount,
          toolsUsed,
          userSnippet: prevUser?.content ?? null,
          assistantSnippet: msg.content,
          followUpUserSnippet: followUpUser?.content ?? null,
        });
        msgIdToEpisodeKey.set(msg.id, key);
        if (prevUser) msgIdToEpisodeKey.set(prevUser.id, key);
      }
    }

    // 4. Inspect turn_traces for user_corrected signals and slow bot turns missed by trace_runs.
    try {
      const turnTraces = this.db.listTurnTraces(100);
      for (const tt of turnTraces) {
        if (tt.createdAt < windowStartIso) continue;
        if (tt.dataClass === "restricted") continue;
        if (this.isSessionExcludedFromGlobalDreaming(tt.sessionId, excludedCache)) continue;
        if (this.isMessageExcludedFromGlobalDreaming(tt.messageId, excludedCache)) continue;
        const lane = typeof tt.metadata?.cacheLane === "string" ? tt.metadata.cacheLane : "";
        const pool = typeof tt.metadata?.pool === "string" ? tt.metadata.pool : "";
        if (
          pool === "background_research"
          || lane === "dreaming"
          || lane === "dreaming_ux_review"
          || lane === "learning_extract"
          || tt.queryPreview === "dreaming_synthesis"
          || tt.queryPreview === "dreaming_ux_reflection"
        ) {
          continue;
        }

        const signals: DreamUxFrictionSignalKind[] = [];
        const reasons: string[] = [];
        if (tt.outcomeSignal === "user_corrected") {
          signals.push("user_correction_or_frustration");
          reasons.push("turn_trace 标记 outcomeSignal=user_corrected");
        }
        const alreadyTraceInspected = Boolean(tt.messageId && traceInspectedMsgIds.has(tt.messageId));
        const session = tt.sessionId ? this.db.getSession(tt.sessionId) : null;
        if (
          !alreadyTraceInspected
          && tt.latencyMs >= UX_SLOW_USER_TURN_THRESHOLD_MS
          && (!session || session.kind === "bot")
        ) {
          signals.push("slow_user_turn");
          reasons.push(`用户回合耗时 ${tt.latencyMs}ms (>= ${UX_SLOW_USER_TURN_THRESHOLD_MS}ms)`);
        }
        if (signals.length === 0) continue;

        const mappedKey = tt.messageId ? msgIdToEpisodeKey.get(tt.messageId) : undefined;
        const key = mappedKey ?? `turn_trace:${tt.id}`;
        const resolvedTraceId = mappedKey?.startsWith("trace:") ? mappedKey.slice("trace:".length) : null;
        upsertEpisode(key, {
          signals,
          reason: reasons.join("；"),
          sessionId: tt.sessionId,
          traceId: resolvedTraceId,
          messageId: tt.messageId,
          at: tt.createdAt,
          durationMs: tt.latencyMs,
          userSnippet: tt.queryPreview,
        });
      }
    } catch {
      // Fail-open if turn_traces query fails.
    }

    // 5. Detect defensive permission policy loosenings in audit events within the window.
    try {
      const audits = this.db.listAuditEvents(200);
      for (const ev of audits) {
        if (ev.createdAt < windowStartIso) continue;
        if (ev.dataClass === "restricted") continue;
        if (this.isSessionExcludedFromGlobalDreaming(ev.sessionId, excludedCache)) continue;
        const policyReason = detectDefensivePolicyChange(ev);
        if (!policyReason) continue;
        upsertEpisode(`audit:${ev.id}`, {
          signals: ["defensive_policy_change"],
          reason: policyReason,
          sessionId: ev.sessionId,
          traceId: ev.traceId ?? null,
          at: ev.createdAt,
        });
      }
    } catch {
      // Fail-open if audit log is unreadable.
    }

    const computeSeverity = (ep: MutableEpisode): number => {
      let score = 0;
      if (ep.signals.has("user_correction_or_frustration")) score += 4;
      if (ep.signals.has("unacted_delegation_dump")) score += 4;
      if (ep.signals.has("truncated_claim_mismatch")) score += 4;
      if (ep.signals.has("builtin_capability_web_lookup")) score += 4;
      if (ep.signals.has("repeated_identical_tool_error")) score += 3;
      if (ep.signals.has("high_step_or_empty_tool_loop")) {
        score += 3;
        if (ep.toolCallCount >= 8 || (ep.maxToolDurationMs !== null && ep.maxToolDurationMs >= 30_000)) {
          score += 1;
        }
      }
      if (ep.signals.has("unnecessary_inline_card")) score += 2;
      if (ep.signals.has("slow_user_turn")) score += 2;
      if (ep.signals.has("defensive_policy_change")) score += 2;
      return score;
    };

    return Array.from(episodesByKey.values())
      .filter((ep) => ep.signals.size > 0)
      .map((ep): DreamUxFrictionEpisode => {
        const sortedSignals = Array.from(ep.signals).sort((a, b) => UX_SIGNAL_ORDER[a] - UX_SIGNAL_ORDER[b]);
        const sortedTools = Array.from(ep.toolsUsed).sort().slice(0, 12);
        const summary = sanitizeSingleLine(
          ep.reasons.join("；") || `检测到体验摩擦信号：${sortedSignals.join(", ")}`,
          240,
        );
        return {
          id: ep.id,
          signals: sortedSignals,
          sessionId: ep.sessionId,
          traceId: ep.traceId,
          messageId: ep.messageId,
          at: ep.at,
          durationMs: ep.durationMs,
          toolCallCount: ep.toolCallCount,
          maxToolDurationMs: ep.maxToolDurationMs,
          toolsUsed: sortedTools,
          userSnippet: ep.userSnippet,
          assistantSnippet: ep.assistantSnippet,
          followUpUserSnippet: ep.followUpUserSnippet,
          summary,
          severity: computeSeverity(ep),
        };
      })
      .sort((a, b) => b.severity - a.severity || b.at.localeCompare(a.at) || a.id.localeCompare(b.id))
      .slice(0, MAX_UX_FRICTION_EPISODES);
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
      const httpStatus = extractSpanHttpStatus(span);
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
            const waitStats = this.computeTimelineApprovalWait(tl, endMs);
            approvalWaitMs = waitStats.approvalWaitMs;
            hasAcpSpan = waitStats.hasAcpSpan;
            hasApprovalActivity = waitStats.hasApprovalActivity;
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
    const uxFrictionEpisodes = snapshot.uxFrictionEpisodes ?? [];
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
      ...(uxFrictionEpisodes.length > 0
        ? {
            uxFrictionEpisodes: uxFrictionEpisodes.map((ep) => ({
              id: ep.id,
              signals: ep.signals,
              sessionId: ep.sessionId,
              traceId: ep.traceId,
              messageId: ep.messageId,
              toolCallCount: ep.toolCallCount,
              toolsUsed: ep.toolsUsed,
              summary: ep.summary,
            })),
          }
        : {}),
      gitHeadSha: snapshot.gitSummary.headSha,
      // When headSha is present it already uniquely identifies git commit state;
      // only hash diffStat when no git HEAD is available.
      ...(snapshot.gitSummary.headSha === null ? { gitDiffStat: snapshot.gitSummary.diffStat } : {}),
    });
  }

  private buildDeterministicProposals(snapshot: DreamFrozenSnapshot): DreamEvolutionProposalDraft[] {
    const proposals: DreamEvolutionProposalDraft[] = [];

    for (const tp of snapshot.tracePainPoints) {
      const cls = tp.classification ?? "runtime_bug";
      // NEVER route user config/credential errors, normal approval waits, transient provider flakes,
      // or client connectivity / HTTP 404 noise to `agent_code_fix`!
      if (
        cls === "config_or_credential_error"
        || cls === "expected_human_wait"
        || cls === "provider_transient_error"
        || cls === "client_connectivity"
      ) {
        continue;
      }
      const evidenceRefs = tp.traceIds.slice(0, 5).map((id) => `trace:${id}`);
      if (evidenceRefs.length === 0) continue;

      const cause = { subsystem: tp.spanKind, entrypoint: tp.toolName || tp.spanName,
        failureClass: cls, invariant: tp.errorCode };
      if (cls === "cache_efficiency_issue") {
        proposals.push({
          ...cause,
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
        continue;
      }

      const targetLabel = tp.toolName ? `工具 ${tp.toolName}` : `${tp.spanKind}/${tp.spanName}`;
      proposals.push({
        ...cause, occurrences: tp.count,
        title: sanitizeSingleLine(`修复运行痛点：${tp.errorCode}（${targetLabel}）`, 120),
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
    }

    for (const acp of snapshot.acpResearchNeeded) {
      proposals.push({
        subsystem: "acp", entrypoint: acp.agentId, failureClass: "research", invariant: "version compatibility",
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
        subsystem: "acp", entrypoint: lp.agentId, failureClass: "recurring", invariant: "routing pass rate",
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
        subsystem: "prompt", entrypoint: "constraint_resolver", failureClass: "feedback", invariant: "follow user constraints",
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
        ...causeMetadata(draft),
        ...(Number.isSafeInteger(draft.occurrences) && { occurrences: draft.occurrences }),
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
    uxFrictionEpisodes?: DreamUxFrictionEpisode[];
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
      (tp) =>
        tp.classification !== "config_or_credential_error"
        && tp.classification !== "expected_human_wait"
        && tp.classification !== "client_connectivity"
        && tp.classification !== "provider_transient_error",
    );
    if (configIssues.length > 0) {
      parts.push(`检测到 ${configIssues.length} 项配置/凭证异常待检查`);
    }
    if (actionableRuntimePains.length > 0) {
      parts.push(`发现 ${actionableRuntimePains.length} 类运行痛点`);
    }
    const uxCount = params.uxFrictionEpisodes?.length ?? 0;
    if (uxCount > 0) {
      parts.push(`识别 ${uxCount} 条对话体验摩擦片段`);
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

  public async runOptionalUxReflection(
    episodes: readonly DreamUxFrictionEpisode[],
    windowHours = DEFAULT_WINDOW_HOURS,
  ): Promise<DreamUxReflectionResult> {
    const empty: DreamUxReflectionResult = { summary: null, findings: [] };
    if (!this.gateway || episodes.length === 0) return empty;
    try {
      const slot = this.gateway.getSlotInfo("companion");
      if (slot.isMock || slot.channelDataScope === "public_only") return empty;
      const budget = this.gateway.getBudgetSummary();
      if ((!budget.unlimited && budget.remainingUsd <= 0) || (!budget.researchPool.unlimited && budget.researchPool.remainingUsd <= 0)) return empty;

      const topEpisodes = episodes.slice(0, MAX_UX_REFLECTION_EPISODES);
      const header = `请基于过去 ${windowHours}h 内以下已脱敏的高摩擦对话片段（绝不含受限数据），总结具体的系统提示词/工具契约/能力自知/交互盲区与最小可落地改进（严禁编造未出现的事实）：\n`;
      const payloadItems: Array<Record<string, unknown>> = [];

      for (const ep of topEpisodes) {
        const item: Record<string, unknown> = {
          id: ep.id,
          signals: ep.signals,
          ...(ep.sessionId ? { sessionId: ep.sessionId } : {}),
          ...(ep.traceId ? { traceId: ep.traceId } : {}),
          ...(ep.durationMs !== null ? { durationMs: ep.durationMs } : {}),
          ...(ep.toolCallCount > 0 ? { toolCallCount: ep.toolCallCount } : {}),
          ...(ep.maxToolDurationMs !== null ? { maxToolDurationMs: ep.maxToolDurationMs } : {}),
          ...(ep.toolsUsed.length > 0 ? { toolsUsed: ep.toolsUsed.slice(0, 20) } : {}),
          ...(ep.userSnippet ? { user: sanitizeSingleLine(ep.userSnippet, 1_000) } : {}),
          ...(ep.assistantSnippet ? { assistant: sanitizeSingleLine(ep.assistantSnippet, 1_000) } : {}),
          ...(ep.followUpUserSnippet ? { followUpUser: sanitizeSingleLine(ep.followUpUserSnippet, 600) } : {}),
          summary: sanitizeSingleLine(ep.summary, 400),
        };
        const candidate = `${header}${JSON.stringify([...payloadItems, item])}`;
        if (candidate.length <= MAX_UX_REFLECTION_INPUT_CHARS) {
          payloadItems.push(item);
        } else if (payloadItems.length === 0) {
          const minimal = {
            id: ep.id,
            signals: ep.signals,
            summary: sanitizeSingleLine(ep.summary, 200),
          };
          if (`${header}${JSON.stringify([minimal])}`.length <= MAX_UX_REFLECTION_INPUT_CHARS) {
            payloadItems.push(minimal);
          }
          break;
        } else {
          break;
        }
      }

      if (payloadItems.length === 0) return empty;
      const prompt = sanitizeText(`${header}${JSON.stringify(payloadItems)}`, MAX_UX_REFLECTION_INPUT_CHARS);
      if (!prompt || prompt.length > MAX_UX_REFLECTION_INPUT_CHARS) return empty;
      if (detectInlineSecretPattern([prompt]) || classifyLocalSensitivity(prompt).level === "secret") return empty;

      const primary = this.db.getOrCreatePrimaryBotSession();
      const activeTrace = getCurrentTraceContext();
      let rawText = "";
      let finishReason: string | undefined;
      for await (const chunk of this.gateway.streamModel({
        sessionId: primary.id,
        roleSlot: "companion",
        taskKind: "other",
        pool: "background_research",
        traceId: activeTrace?.traceId,
        spanId: activeTrace?.spanId,
        instructions: [
          "你是 Alcor 的后台对话体验（UX）复盘助手，专注发现零报错但体验低效的交互/提示词/工具契约盲区。",
          "严格基于输入片段分析，禁止编造文件名、工具名或 traceId。",
          "请输出完整 JSON：{\"summary\":\"概括主要 UX 盲区与优先级\",\"findings\":[{\"title\":\"简短标题\",\"blindSpot\":\"具体盲区表现与证据细节\",\"minimalImprovement\":\"具体可落地的改进方案\",\"evidenceRefs\":[\"trace:...或msg:...或audit:...\"],\"suggestedArea\":\"prompt|tool_contract|routing|ux\"}],\"decisionPointCandidates\":[{\"episodeId\":\"来自输入的id\",\"title\":\"简短用例名\",\"behaviorId\":\"行为类别\",\"expectation\":\"该决策点下一轮应有的正确动作\",\"mustDo\":[\"应做项\"],\"mustAvoid\":[\"禁做项\"]}]}。按真实证据完整列出所有重要发现，不因条数限制漏掉问题，也不要为凑数编造。",
        ].join("\n"),
        messages: [{ role: "user", content: prompt, dataClass: "personal" }],
        maxOutputTokens: MAX_UX_REFLECTION_OUTPUT_TOKENS,
        allowRestrictedModelEgress: false,
        metadata: { cacheLane: "dreaming_ux_review" },
        queryPreview: "dreaming_ux_reflection",
      })) {
        if (chunk.type === "delta") rawText += chunk.text;
        if (chunk.type === "completed") {
          rawText = chunk.text || rawText;
          finishReason = chunk.finishReason;
        }
      }

      const trimmed = rawText.trim();
      if (!trimmed) return empty;
      const wasTruncated = finishReason === "length" || finishReason === "max_tokens";

      const defaultRef = topEpisodes[0]?.traceId ? `trace:${topEpisodes[0].traceId}` : (topEpisodes[0]?.id ?? "");
      const unfenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      try {
        const parsed = JSON.parse(unfenced) as {
          summary?: unknown;
          findings?: Array<Record<string, unknown>>;
          decisionPointCandidates?: Array<Record<string, unknown>>;
        };
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const summary = typeof parsed.summary === "string"
            ? (sanitizeSingleLine(parsed.summary, 1_200) || null)
            : null;
          const findings: DreamUxReflectionFinding[] = [];
          const decisionPointCandidates: DreamDecisionPointCandidate[] = [];
          if (Array.isArray(parsed.findings)) {
            for (const item of parsed.findings.slice(0, 12)) {
              if (!item || typeof item !== "object") continue;
              const title = sanitizeSingleLine(typeof item.title === "string" ? item.title : "", 200);
              const blindSpot = sanitizeSingleLine(typeof item.blindSpot === "string" ? item.blindSpot : "", 1_200);
              const minimalImprovement = sanitizeSingleLine(
                typeof item.minimalImprovement === "string" ? item.minimalImprovement : "",
                1_200,
              );
              if (!title && !blindSpot && !minimalImprovement) continue;
              const rawRefs = Array.isArray(item.evidenceRefs) ? item.evidenceRefs : [];
              const evidenceRefs = Array.from(
                new Set(
                  rawRefs
                    .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
                    .map((r) => sanitizeSingleLine(r, 120))
                    .filter(Boolean),
                ),
              ).slice(0, 12);
              if (evidenceRefs.length === 0 && defaultRef) {
                evidenceRefs.push(defaultRef);
              }
              const suggestedArea = typeof item.suggestedArea === "string"
                ? (sanitizeSingleLine(item.suggestedArea, 40) || undefined)
                : undefined;
              findings.push({
                title: title || "对话体验改进建议",
                blindSpot: blindSpot || title || "存在高摩擦交互路径",
                minimalImprovement: minimalImprovement || "优化提示词或工具契约引导",
                evidenceRefs,
                ...(suggestedArea ? { suggestedArea } : {}),
              });
            }
          }
          if (Array.isArray(parsed.decisionPointCandidates)) {
            const validIds = new Set(topEpisodes.map((e) => e.id));
            for (const item of parsed.decisionPointCandidates.slice(0, 10)) {
              if (!item || typeof item !== "object") continue;
              const episodeId = typeof item.episodeId === "string" ? item.episodeId.trim() : "";
              if (!episodeId || !validIds.has(episodeId)) continue;
              const expectation = sanitizeSingleLine(typeof item.expectation === "string" ? item.expectation : "", 600);
              if (!expectation) continue;
              const title = sanitizeSingleLine(typeof item.title === "string" ? item.title : "", 140) || undefined;
              const behaviorId = sanitizeSingleLine(typeof item.behaviorId === "string" ? item.behaviorId : "", 48) || undefined;
              const mustDo = Array.isArray(item.mustDo)
                ? item.mustDo.filter((v): v is string => typeof v === "string").map((v) => sanitizeSingleLine(v, 240)).filter(Boolean).slice(0, 6)
                : undefined;
              const mustAvoid = Array.isArray(item.mustAvoid)
                ? item.mustAvoid.filter((v): v is string => typeof v === "string").map((v) => sanitizeSingleLine(v, 240)).filter(Boolean).slice(0, 6)
                : undefined;
              decisionPointCandidates.push({
                episodeId,
                ...(title ? { title } : {}),
                rubric: {
                  ...(behaviorId ? { behaviorId } : {}),
                  expectation,
                  ...(mustDo && mustDo.length > 0 ? { mustDo } : {}),
                  ...(mustAvoid && mustAvoid.length > 0 ? { mustAvoid } : {}),
                },
              });
            }
          }
          if (summary || findings.length > 0 || decisionPointCandidates.length > 0) {
            return {
              summary,
              findings,
              ...(decisionPointCandidates.length > 0 ? { decisionPointCandidates } : {}),
            };
          }
        }
      } catch {
        // Non-JSON response falls through to concise sanitized text summary.
      }

      if (wasTruncated || unfenced.startsWith("{")) {
        return {
          summary: wasTruncated
            ? "UX 复盘输出触及 token 上限被截断，未能完成结构化 JSON 解析。"
            : null,
          findings: [],
          truncated: true,
        };
      }

      const fallbackSummary = sanitizeSingleLine(trimmed, 320);
      if (!fallbackSummary) return empty;
      return {
        summary: fallbackSummary,
        findings: [],
      };
    } catch {
      // Optional LLM UX reflection is strictly fail-open (including BudgetExceededError / network errors).
      return empty;
    }
  }

  private async runOptionalGatewayNote(snapshot: DreamFrozenSnapshot): Promise<string | null> {
    if (!this.gateway) return null;
    try {
      const slot = this.gateway.getSlotInfo("companion");
      if (slot.isMock || slot.channelDataScope === "public_only") return null;
      const primary = this.db.getOrCreatePrimaryBotSession();
      const prompt = sanitizeText(
        `请基于以下只读运行快照写一段简洁清晰的系统运维诊断总结（严禁编造未出现的事实）：\n${JSON.stringify({
          painPoints: snapshot.tracePainPoints.slice(0, 12).map((p) => ({
            code: p.errorCode,
            classification: p.classification,
            count: p.count,
            tool: p.toolName,
            sample: p.sampleMessage,
          })),
          acpResearch: snapshot.acpResearchNeeded.map((a) => `${a.agentId}:${a.previousVersion}->${a.version}`),
          acpLowPass: snapshot.acpLowPassAgents,
          candidates: snapshot.activeCandidates.filter((c) => c.eligibleForPromotion).map((c) => c.title),
        })}`,
        12_000,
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
        instructions: "你是严谨的系统运维诊断助手，基于真实快照给出简洁清晰的中文诊断结论与关注重点。",
        messages: [{ role: "user", content: prompt, dataClass: "personal" }],
        maxOutputTokens: 4_096,
        allowRestrictedModelEgress: false,
        metadata: { cacheLane: "dreaming" },
        queryPreview: "dreaming_synthesis",
      })) {
        if (chunk.type === "delta") text += chunk.text;
        if (chunk.type === "completed") text = chunk.text || text;
      }
      return sanitizeSingleLine(text, 1_200) || null;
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
    const wallStartMs = Date.now();
    const nowDate = options.now ?? this.nowFn();
    const nowIso = nowDate.toISOString();
    const nowMs = nowDate.getTime();
    const clockStamp = () => new Date(nowMs + Math.max(0, Date.now() - wallStartMs)).toISOString();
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
    const uxFrictionEpisodes = this.collectConversationUxEpisodes(windowStartIso, excludedCache);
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
      uxFrictionEpisodes,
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
          clientConnectivityCount: painPoints.filter((p) => p.classification === "client_connectivity").length,
          runtimeBugCount: painPoints.filter((p) => (p.classification ?? "runtime_bug") === "runtime_bug").length,
          uxFrictionCount: uxFrictionEpisodes.length,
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
      let uxReflectionSummary: string | null = null;
      let uxReflectionFindings: DreamUxReflectionFinding[] = [];
      const notes: string[] = [];

      for (const cfg of painPoints.filter((p) => p.classification === "config_or_credential_error")) {
        notes.push(
          sanitizeSingleLine(
            `配置/凭证异常（非代码缺陷，不生成代码修复提案）：[${cfg.errorCode}] x${cfg.count}${cfg.sampleMessage ? ` — ${cfg.sampleMessage}` : ""}`,
            240,
          ),
        );
      }
      for (const conn of painPoints.filter((p) => p.classification === "client_connectivity")) {
        notes.push(
          sanitizeSingleLine(
            `客户端连接/404 噪声（client_connectivity，非代码缺陷，不生成代码修复提案）：[${conn.errorCode}] (${conn.spanKind}/${conn.spanName}) x${conn.count}${conn.sampleMessage ? ` — ${conn.sampleMessage}` : ""}`,
            240,
          ),
        );
      }
      for (const wait of painPoints.filter((p) => p.classification === "expected_human_wait" && p.errorCode !== "expected_human_wait")) {
        notes.push(
          sanitizeSingleLine(
            `人工审批等待/过期（expected_human_wait，非代码缺陷，不生成代码修复提案）：[${wait.errorCode}] (${wait.spanKind}/${wait.spanName}) x${wait.count}${wait.sampleMessage ? ` — ${wait.sampleMessage}` : ""}`,
            240,
          ),
        );
      }

      const synthSpanId = this.traceStore && dreamTraceId ? newSpanId() : null;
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

      let uxReflectionCandidates: DreamDecisionPointCandidate[] = [];
      let uxReflectionTruncated = false;
      const auditHolder: { result: DreamingAuditResult | null } = { result: null };
      let auditDecisionPointCandidates: DreamingAuditDecisionPointCandidate[] = [];
      const runSynthesis = async () => {
        if (options.synthesizer) {
          try {
            const synth = await options.synthesizer(snapshot);
            if (synth) {
              if (Array.isArray(synth.evolutionProposals)) {
                evolutionProposals.push(...synth.evolutionProposals);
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
        } else {
          if (this.agenticAuditor) {
            try {
              const audit = await this.agenticAuditor.runAudit({
                windowHours,
                nowDate,
                headSha: gitSummary.headSha,
                painPoints,
                uxFrictionEpisodes,
              });
              if (audit.ok) {
                auditHolder.result = audit;
                uxReflectionSummary = audit.summary;
                uxReflectionFindings = audit.findings;
                auditDecisionPointCandidates = audit.decisionPointCandidates;
                const reportTruncated = audit.reportTruncated ?? (audit.truncated === true && !audit.structuredExtractionTruncated);
                const structuredExtractionTruncated = audit.structuredExtractionTruncated === true;
                if (audit.truncated || reportTruncated || structuredExtractionTruncated) {
                  uxReflectionTruncated = true;
                }
                const auditNote = formatAgenticAuditNote(audit);
                if (auditNote) {
                  notes.push(auditNote);
                }
                if (audit.evolutionProposals.length > 0) {
                  evolutionProposals.unshift(...audit.evolutionProposals);
                }
              } else if (audit.error && audit.error !== "mock_provider" && audit.error !== "public_only_scope" && audit.error !== "gateway_unavailable") {
                notes.push(`Agentic 深度反思降级为轻量复盘：${sanitizeSingleLine(audit.error, 140)}`);
              }
            } catch (auditErr) {
              notes.push(`Agentic 深度反思异常，已降级：${sanitizeSingleLine(auditErr instanceof Error ? auditErr.message : String(auditErr), 140)}`);
            }
          }

          if (!auditHolder.result) {
            if (
              painPoints.length > 0
              || acpResearchNeeded.length > 0
              || promotedPreferences.length > 0
            ) {
              const gatewayNote = await this.runOptionalGatewayNote(snapshot);
              if (gatewayNote) notes.push(gatewayNote);
            }
            if (uxFrictionEpisodes.length > 0) {
              const uxReflection = await this.runOptionalUxReflection(uxFrictionEpisodes, windowHours);
              uxReflectionSummary = uxReflection.summary;
              uxReflectionFindings = uxReflection.findings;
              uxReflectionCandidates = uxReflection.decisionPointCandidates ?? [];
              if (uxReflection.truncated) {
                uxReflectionTruncated = true;
                notes.push("UX 复盘模型输出被截断，结构化 findings 已降级为空，请关注输出上限或输入体量。");
              }
            }
          }
        }
      };

      try {
        if (dreamTraceId && synthSpanId) {
          await runWithTraceContext({ traceId: dreamTraceId, spanId: synthSpanId, rootKind: "dreaming" }, runSynthesis);
        } else {
          await runSynthesis();
        }
        if (this.traceStore && dreamTraceId && synthSpanId) {
          this.traceStore.finishSpan({
            spanId: synthSpanId,
            traceId: dreamTraceId,
            status: "ok",
            endedAt: clockStamp(),
            summaryPatch: {
              noteCount: notes.length,
              uxFrictionCount: uxFrictionEpisodes.length,
              uxFindingCount: uxReflectionFindings.length,
              ...(auditHolder.result
                ? {
                    agenticAuditUsed: true,
                    agenticStepsUsed: auditHolder.result.stepsUsed,
                    agenticToolCallsUsed: auditHolder.result.toolCallsUsed,
                    agenticHealthScore: auditHolder.result.healthScore,
                    ...(auditHolder.result.truncated ? { agenticTruncated: true } : {}),
                    ...(auditHolder.result.reportTruncated ? { agenticReportTruncated: true } : {}),
                    ...(auditHolder.result.reportTruncationReason
                      ? { agenticReportTruncationReason: auditHolder.result.reportTruncationReason }
                      : {}),
                    ...(auditHolder.result.structuredRecovered ? { agenticStructuredRecovered: true } : {}),
                    ...(auditHolder.result.structuredRecoveryFailed ? { agenticStructuredRecoveryFailed: true } : {}),
                    ...(auditHolder.result.structuredExtractionTruncated ? { agenticStructuredExtractionTruncated: true } : {}),
                    ...(auditHolder.result.structuredExtractionTruncationReason
                      ? { agenticStructuredExtractionTruncationReason: auditHolder.result.structuredExtractionTruncationReason }
                      : {}),
                  }
                : {}),
              ...(uxReflectionTruncated ? { uxReflectionTruncated: true } : {}),
            },
          });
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

      const candidates = rankCandidates(this.sanitizeProposalDrafts(evolutionProposals));
      const suggestions = candidates.filter(p => proposalPriority(p) === 4);
      evolutionProposals = candidates.filter(p => proposalPriority(p) < 4);
      const defaultNotice = this.buildOneLineNotice({
        promotedPreferences,
        mergedCandidateGroups: consolidation.mergedGroups,
        tracePainPoints: painPoints,
        acpResearchNeeded,
        acpLowPassAgents,
        evolutionProposals,
        uxFrictionEpisodes,
      });
      const oneLineNotice = customNotice !== undefined ? customNotice : defaultNotice;

      const compactStamp = nowIso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      const runId = `dream_${compactStamp}_${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`;
      const reportJsonPath = path.join(this.reportsDir, `${runId}.json`);
      const reportMarkdownPath = path.join(this.reportsDir, `${runId}.md`);
      const reflectionMarkdownPath = path.join(this.dataDir, "dreaming", "reflections", `${formatLocalDateYmd(nowDate)}_alcor.md`);

      const capturedDecisionPointIds: string[] = [];
      if (this.decisionPointStore && (auditDecisionPointCandidates.length > 0 || uxFrictionEpisodes.length > 0)) {
        try {
          const capturedMsgIds = new Set<string>();
          for (const cand of auditDecisionPointCandidates) {
            if (capturedDecisionPointIds.length >= 4) break;
            if (capturedMsgIds.has(cand.messageId)) continue;
            const res = this.decisionPointStore.captureFromMessage({
              sessionId: cand.sessionId,
              assistantMessageId: cand.messageId,
              source: "dreaming_auto",
              title: cand.title,
              traceId: cand.traceId ?? null,
              capturedHeadSha: gitSummary.headSha,
              signals: ["user_correction_or_frustration"],
              reason: cand.rubric.expectation ?? cand.title ?? "Agentic audit decision point",
              rubric: cand.rubric,
            });
            if (res.captured && res.item) {
              capturedMsgIds.add(cand.messageId);
              capturedDecisionPointIds.push(res.item.id);
            }
          }
          const candidateByEpId = new Map(uxReflectionCandidates.map((c) => [c.episodeId, c]));
          const toCapture = uxFrictionEpisodes
            .filter((ep) => ep.sessionId && ep.messageId && !capturedMsgIds.has(ep.messageId) && (candidateByEpId.has(ep.id) || ep.severity >= 4));
          for (const ep of toCapture) {
            if (capturedDecisionPointIds.length >= 4) break;
            const candidate = candidateByEpId.get(ep.id);
            const res = this.decisionPointStore.captureFromMessage({
              sessionId: ep.sessionId!,
              assistantMessageId: ep.messageId!,
              source: "dreaming_auto",
              title: candidate?.title,
              traceId: ep.traceId,
              capturedHeadSha: gitSummary.headSha,
              signals: ep.signals,
              reason: ep.summary,
              rubric: candidate?.rubric,
            });
            if (res.captured && res.item) {
              capturedMsgIds.add(ep.messageId!);
              capturedDecisionPointIds.push(res.item.id);
            }
          }
        } catch {
          // Decision-point capture is strictly fail-open so Dreaming never breaks.
        }
      }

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
        suggestions,
        evolutionProposals,
        uxFrictionEpisodes,
        uxReflectionSummary,
        uxReflectionFindings,
        ...(auditHolder.result
          ? {
              agenticAuditMeta: {
                stepsUsed: auditHolder.result.stepsUsed,
                toolCallsUsed: auditHolder.result.toolCallsUsed,
                healthScore: auditHolder.result.healthScore,
                ...(auditHolder.result.truncated ? { truncated: true } : {}),
                ...(auditHolder.result.reportTruncated ? { reportTruncated: true } : {}),
                ...(auditHolder.result.reportTruncationReason
                  ? { reportTruncationReason: auditHolder.result.reportTruncationReason }
                  : {}),
                ...(auditHolder.result.structuredRecovered ? { structuredRecovered: true } : {}),
                ...(auditHolder.result.structuredRecoveryFailed ? { structuredRecoveryFailed: true } : {}),
                ...(auditHolder.result.structuredExtractionTruncated ? { structuredExtractionTruncated: true } : {}),
                ...(auditHolder.result.structuredExtractionTruncationReason
                  ? { structuredExtractionTruncationReason: auditHolder.result.structuredExtractionTruncationReason }
                  : {}),
              },
            }
          : {}),
        ...(capturedDecisionPointIds.length > 0 ? { capturedDecisionPointIds } : {}),
        oneLineNotice,
        notes,
        reportJsonPath,
        reportMarkdownPath,
        reflectionMarkdownPath,
      };

      const markdownReport = renderReportMarkdown(report);
      const agenticAudit = auditHolder.result;
      const auditCompletenessLine = agenticAudit ? formatAgenticAuditCompleteness(agenticAudit) : null;
      const reflectionMarkdown = agenticAudit?.markdownReport
        ? [
            agenticAudit.markdownReport.trim(),
            "",
            "---",
            "",
            "## 附录：Dreaming 后台巩固与自进化联动摘要",
            `- Run ID: \`${runId}\`${dreamTraceId ? ` · Trace: \`${dreamTraceId}\`` : ""} · Git HEAD: \`${gitSummary.headSha ?? "unknown"}\``,
            `- Agentic 审计取证：${agenticAudit.stepsUsed} 步 / ${agenticAudit.toolCallsUsed} 次只读工具调用`,
            ...(auditCompletenessLine ? [`- 报告完整性状态：${auditCompletenessLine}`] : []),
            `- 记忆晋升：${promotedPreferences.length > 0 ? promotedPreferences.map((p) => p.title).join("；") : "无"}`,
            `- ACP 能力观测：${acpResearchNeeded.length === 0 && acpLowPassAgents.length === 0 ? "全部稳定" : `版本变更 ${acpResearchNeeded.length} 项 / 低通过率 ${acpLowPassAgents.length} 项`}`,
            `- 本次入队演进提案（${evolutionProposals.length} 条）：`,
            ...(evolutionProposals.length > 0
              ? evolutionProposals.map((p) => `  - [${p.category}] **${p.title}** (${p.suggestedFiles.map((f) => `\`${f}\``).join(", ") || "待定位"})`)
              : ["  - (无)"]),
            "",
          ].join("\n")
        : markdownReport;
      atomicWriteText(reportJsonPath, JSON.stringify(report, null, 2));
      atomicWriteText(reportMarkdownPath, markdownReport);
      atomicWriteText(reflectionMarkdownPath, reflectionMarkdown);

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
          uxFrictionCount: uxFrictionEpisodes.length,
          uxFindingCount: uxReflectionFindings.length,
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
        const endStamp = clockStamp();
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
        const endStamp = clockStamp();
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
