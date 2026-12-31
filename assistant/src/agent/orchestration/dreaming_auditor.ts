import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import { causeMetadata } from "./evolution_candidates.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readAppsDir } from "../core/apps_dir.ts";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern, type KernelGateway } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type {
  ModelConversationItem,
  ModelInputMessage,
  ModelToolCall,
  ToolDescriptor,
} from "../../types.ts";
import { formatLocalTimestamp, isTruncatedFinishReason } from "../core/rolling_context.ts";
import { redactSecretString } from "../observability/redaction.ts";
import { getCurrentTraceContext } from "../observability/trace_context.ts";
import type { TraceQueryService } from "../observability/trace_queries.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import type { DecisionPointRubric } from "../eval/decision_point_store.ts";
import type {
  DreamEvolutionProposalDraft,
  DreamProposalCategory,
  DreamTracePainPoint,
  DreamUxFrictionEpisode,
  DreamUxReflectionFinding,
} from "./dreaming_service.ts";

export interface DreamingAuditAgentDeps {
  dataDir: string;
  db: KernelDatabase;
  gateway?: KernelGateway;
  traceQueries?: TraceQueryService;
  traceStore?: TraceStore;
  repoRoot?: string;
  clientRepoRoot?: string;
  getDynamicSecrets?: () => string[];
  /**
   * Local daily reflection audit scope:
   * - ALWAYS excludes `dataClass === "restricted"` sessions, parent sessions, messages, spans, and trace blobs (V05).
   * - ALWAYS scrubs inline and dynamic secrets from all tool outputs and generated outputs.
   * - Includes non-restricted side chats when true (default true) so local daily audits cover full user UX.
   */
  includeNonRestrictedSideChats?: boolean;
  maxSteps?: number;
  timeoutMs?: number;
  maxOutputTokens?: number;
}

export interface DreamingAuditRunInput {
  windowHours: number;
  nowDate: Date;
  headSha: string | null;
  painPoints?: readonly DreamTracePainPoint[];
  uxFrictionEpisodes?: readonly DreamUxFrictionEpisode[];
}

export interface DreamingAuditDecisionPointCandidate {
  sessionId: string;
  messageId: string;
  traceId?: string | null;
  title?: string;
  rubric: Partial<DecisionPointRubric>;
}

export interface DreamingAuditResult {
  ok: boolean;
  markdownReport: string | null;
  summary: string | null;
  healthScore: number | null;
  findings: DreamUxReflectionFinding[];
  decisionPointCandidates: DreamingAuditDecisionPointCandidate[];
  evolutionProposals: DreamEvolutionProposalDraft[];
  stepsUsed: number;
  toolCallsUsed: number;
  truncated?: boolean;
  reportTruncated?: boolean;
  reportTruncationReason?: string;
  structuredRecovered?: boolean;
  structuredRecoveryFailed?: boolean;
  structuredExtractionTruncated?: boolean;
  structuredExtractionTruncationReason?: string;
  error?: string;
}

const DEFAULT_MAX_STEPS = 18;
const DEFAULT_TIMEOUT_MS = 900_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
const MAX_TOOL_OUTPUT_CHARS = 18_000;
const VALID_SHA_RE = /^[0-9a-f]{6,40}$/i;
const VALID_PROPOSAL_CATEGORIES = new Set<DreamProposalCategory>([
  "memory_or_prompt",
  "agent_code_fix",
  "acp_routing",
]);

const ALLOWED_BACKEND_PREFIXES = [
  "assistant/src/",
  "assistant/tests/",
  "assistant/migrations/",
  "assistant/scripts/",
  "contracts/",
];
const ALLOWED_BACKEND_EXACT = new Set(["README.md", "assistant/package.json", "assistant/tsconfig.json"]);
const ALLOWED_CLIENT_PREFIXES = [
  "CompanionKit/",
  "WebBundle/",
  "AlcorApp/",
  "Sources/",
  "Tests/",
  "apps/",
];

const FORBIDDEN_PATH_SEGMENT_RE = /(?:^|\/)(?:\.git|\.env(?:\..+)?|data|node_modules|secrets?|credentials?|keychain|reflections)(?:\/|$)/i;
const FORBIDDEN_FILE_EXT_RE = /\.(?:sqlite|sqlite3|db|wal|shm|pem|key|p12|pfx|crt|env|log|zip)$/i;

const AUDITOR_SYSTEM_PROMPT = [
  "你是 Alcor 的只读每日全链路反思审计师（独立盲审模式）。你的任务是通过只读取证工具，全面核查过去窗口期内 Alcor 的真实运行质量、用户体验摩擦、代码与架构缺陷，输出一份证据扎实、零编造、可直接驱动自进化的中文深度反思报告。",
  "",
  "## 铁律（必须严格遵守）",
  "1. **证据优先，严禁编造**：每一个数字、traceId、messageId、时间戳、commit SHA、源码文件路径与行号，都必须来自本轮只读工具返回的一手事实；未核实的推断必须明确标出不确定性或排除原因。",
  "2. **版本时间线核验**：不要把旧版本已经修复的问题当成当前未修缺陷！务必调用 `audit_git_timeline` 对照每条 trace 的 `fingerprint.gitSha` 和后续提交，并用 `audit_read_source` 核查当前 HEAD 源码，明确区分：",
  "   - 当前 HEAD 仍未修复的真实缺陷",
  "   - 旧提交上发生、已在后续提交 `<sha>` 修复（转为回归验证项）",
  "   - 配置限制 / 外部网络抖动 / 正常安全拦截",
  "3. **隐私边界**：只审计工具返回的非受限数据，绝不尝试推断或复原任何已脱敏内容。",
  "4. **反空话写作**：直接写事实、指标、根因与精确改动点；不用套话、不堆砌宏大口号、不为了凑数量编造 P0/P1。",
  "",
  "## 建议取证流程（高效并行，控制在 5~14 步内）",
  "1. **第 1 步（强烈建议并行调用 3 个工具）**：同时调用 `audit_metrics_summary`、`audit_list_turns`、`audit_git_timeline(repo=\"both\")`，一次掌握全量指标、所有非受限真实用户对话与代码演进时间线。",
  "2. **第 2~5 步（深挖高价值异常）**：针对高风险线索并行调用 `audit_inspect_trace` 和 `audit_read_messages`，重点排查：",
  "   - 同一消息重试是否触发重复派工（`retry_of` + `work_session`）",
  "   - 看似 `status=ok` 但用户体验受阻的隐性软失败（如浏览器过早 `hand_off`、用户纠偏/吐槽、短句意图误解、内置能力失明、只完成一半却宣称已收录、高步骤工具绕路、长首字等待）",
  "   - 后台截断（`finishReason=length` 如 `work_distill`/`dreaming`）、统计口径污染（如评测流量混入 `user_turn`）、时区/耗时记录异常、自进化或 ACP 失败",
  "3. **第 6~10 步（源码级定位）**：对确认的每个 P0/P1/P2 问题，调用 `audit_read_source`（`grep`/`read`）定位真实根因到 `path:line`，并核对当前 HEAD 是否已修复。",
  "4. **最后一步（不再调用工具）**：输出完整中文反思报告 + 末尾 `<audit_json>...</audit_json>` 结构化块。",
  "",
  "## 最终输出格式（严格遵守）",
  "先输出完整的中文 Markdown 审计报告，结构包含：",
  "- `# Alcor 每日只读反思报告（Alcor Agentic Auditor）`",
  "- `## 1. 过去 24 小时运行健康总评（满分 10 分）`（含综合评分、审计时间窗、运行指标表、延迟分布 P50/P90/P95/Max 表、错误与后台健康、版本时间线）",
  "- `## 2. Top P0 / P1 / P2 问题清单`（每条含分类、时间与 traceId、复盘事实、源码 `file:line` 根因证据、当前 HEAD 状态）",
  "- `## 3. 低提示词质量 & 用户真实体验观察`（短句理解、工具绕路与软失败、主聊与旁聊上下文、记忆与规则、用户纠偏与静默失败）",
  "- `## 4. 最小可执行改进建议（最多 5 条，按投入产出比排序）`",
  "",
  "在报告正文最后，紧跟一个 `<audit_json>...</audit_json>` 严格 JSON 块（禁止尾逗号和注释），字段如下：",
  "```json",
  "{",
  "  \"healthScore\": 7.5,",
  "  \"summary\": \"3~5 句总览核心结论与最高优先级事项\",",
  "  \"findings\": [",
  "    {",
  "      \"title\": \"P1-01 简短标题\",",
  "      \"blindSpot\": \"具体问题表现与一手证据\",",
  "      \"minimalImprovement\": \"最小可落地改动与目标文件\",",
  "      \"evidenceRefs\": [\"trace:...\", \"file:assistant/src/...:123\"],",
  "      \"suggestedArea\": \"prompt|tool_contract|routing|ux|observability|orchestration\"",
  "    }",
  "  ],",
  "  \"decisionPointCandidates\": [",
  "    {",
  "      \"sessionId\": \"sess_...\",",
  "      \"messageId\": \"msg_...（必须是工具返回的真实 assistant messageId）\",",
  "      \"traceId\": \"tr_...\",",
  "      \"title\": \"简短回归用例名\",",
  "      \"rubric\": {",
  "        \"behaviorId\": \"snake_case_id\",",
  "        \"expectation\": \"该决策点应有的正确动作\",",
  "        \"mustDo\": [\"应做项\"],",
  "        \"mustAvoid\": [\"禁做项\"]",
  "      }",
  "    }",
  "  ],",
  "  \"evolutionProposals\": [",
  "    {",
  "      \"title\": \"仅针对当前 HEAD 尚未修复的高价值后端缺陷\",",
  "      \"category\": \"agent_code_fix|memory_or_prompt|acp_routing\",",
  '      "subsystem": "子系统", "entrypoint": "稳定入口", "invariant": "被破坏的行为约束",',
  '      "failureClass": "task_blocked|false_success|data_safety|recurring|measured_performance|measured_simplification|style|speculative",',
  "      \"summary\": \"清晰简明的问题与目标改动\",",
  "      \"rationale\": \"一手证据与根因分析\",",
  "      \"evidenceRefs\": [\"trace:...\"],",
  "      \"suggestedFiles\": [\"assistant/src/...\"]",
  "    }",
  "  ]",
  "}",
  "```",
  "注意：`evolutionProposals` 只保留当前 HEAD **尚未修复**且属于后端仓库（`assistant/src/...`）的最高 ROI 改进（0~5 条，已修复项不要重复生成提案）；`decisionPointCandidates` 仅填写从工具结果中核实到的真实 `sessionId` 和助手回复 `messageId`（0~6 条）。Markdown 正文保持高密度与可读性（控制在 300~450 行左右），`<audit_json>` 中每条字段言简意赅、避免整段复制正文。",
].join("\n");

const AUDIT_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "audit_metrics_summary",
    description: "计算当前审计时间窗 [windowStart, windowEnd) 内的全量量化指标：真实用户轮次（主聊/旁聊拆分、去重、重试）、工具与 ACP 成功率、LLM 调用与 Prompt Cache 命中率、截断清单（finishReason=length）、延迟分位（P50/P90/P95/Max）、Span 异常分类、后台子系统状态（Dreaming/AutoEvolution/ACP/Learning/配置）及遥测口径异常检测。",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    defaultPermission: "auto_allow",
    sideEffect: false,
    egressTarget: "local",
    resultDataClass: "personal",
  },
  {
    name: "audit_list_turns",
    description: "按时间顺序列出审计时间窗内全部非受限用户对话轮次（含主聊与非受限旁聊），返回 traceId、sessionId、sessionKind、messageId、耗时、工具列表、是否重试、是否触发 browser hand_off、是否派发 work_session、用户原话与助手回复摘要（已脱敏）。",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "最多返回条数，默认 60。" },
        sessionKind: { type: "string", enum: ["all", "main", "side"], description: "按会话类型过滤，默认 all。" },
      },
      additionalProperties: false,
    },
    defaultPermission: "auto_allow",
    sideEffect: false,
    egressTarget: "local",
    resultDataClass: "personal",
  },
  {
    name: "audit_inspect_trace",
    description: "深入检视指定非受限 traceId 的完整时间线：runtime fingerprint（gitSha/dirtyTree）、所有 span（耗时/状态/错误码/工具参数摘要/模型 TTFT/outputTokens/finishReason）、trace_links（如 retry_of）、关联 work_attempts / approvals_executions 及 audit 事件。",
    parameters: {
      type: "object",
      properties: {
        traceId: { type: "string", minLength: 3, description: "要检视的 traceId。" },
        maxSpans: { type: "integer", minimum: 10, maximum: 150, description: "最多返回 span 数，默认 80。" },
      },
      required: ["traceId"],
      additionalProperties: false,
    },
    defaultPermission: "auto_allow",
    sideEffect: false,
    egressTarget: "local",
    resultDataClass: "personal",
  },
  {
    name: "audit_read_messages",
    description: "读取指定非受限会话的完整脱敏对话消息（含 metadata.toolTrace、truncated、superseded、traceId），用于核实用户短句上下文、纠偏原因及静默软失败。",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string", minLength: 3, description: "会话 ID。" },
        aroundMessageId: { type: "string", description: "可选，围绕该 messageId 读取前后消息。" },
        limit: { type: "integer", minimum: 1, maximum: 40, description: "最多返回消息条数，默认 20。" },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    defaultPermission: "auto_allow",
    sideEffect: false,
    egressTarget: "local",
    resultDataClass: "personal",
  },
  {
    name: "audit_git_timeline",
    description: "只读查询后端仓库（以及若存在同级客户端仓库 personal-agent-apps）的近期 Git 提交时间线，或查看指定 commitSha 的 diff --stat，用于对照 trace 发生时的版本与当前 HEAD 源码是否已修复。",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", enum: ["backend", "client", "both"], description: "查询哪个仓库，默认 both。" },
        limit: { type: "integer", minimum: 1, maximum: 40, description: "每个仓库最多返回提交数，默认 20。" },
        commitSha: { type: "string", description: "可选，传入 6~40 位十六进制 SHA 查看该提交的 stat 详情。" },
      },
      additionalProperties: false,
    },
    defaultPermission: "auto_allow",
    sideEffect: false,
    egressTarget: "local",
    resultDataClass: "public",
  },
  {
    name: "audit_read_source",
    description: "只读检索或按行号读取后端仓库（assistant/src、tests、contracts 等）或同级客户端仓库源码，核实缺陷根因到精确的 file:line。禁止读取 data/、.env、密钥或反思目录。",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", enum: ["backend", "client"], description: "默认 backend。" },
        action: { type: "string", enum: ["read", "grep"], description: "read 按行读取文件；grep 在源码目录内检索关键词。" },
        path: { type: "string", description: "action=read 时必填，仓库相对路径（如 assistant/src/agent/core/turn_loop.ts）。" },
        startLine: { type: "integer", minimum: 1, description: "action=read 起始行号（1-indexed），默认 1。" },
        endLine: { type: "integer", minimum: 1, description: "action=read 结束行号（单次最多 180 行）。" },
        query: { type: "string", description: "action=grep 时必填，固定字符串检索关键词。" },
        subdir: { type: "string", description: "action=grep 可选子目录过滤（如 assistant/src/agent/orchestration）。" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    defaultPermission: "auto_allow",
    sideEffect: false,
    egressTarget: "local",
    resultDataClass: "public",
  },
];

function normalizeFinishReason(reason: string | undefined): string | undefined {
  const normalized = reason?.trim().toLowerCase();
  return normalized || undefined;
}

function sanitizeSingleLine(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function nearestRankPercentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return Number(sorted[idx]!.toFixed(3));
}

function summarizeLatencySeconds(msValues: readonly number[]): {
  count: number;
  p50Sec: number | null;
  p90Sec: number | null;
  p95Sec: number | null;
  maxSec: number | null;
} {
  const secs = msValues.filter((v) => Number.isFinite(v) && v >= 0).map((v) => v / 1000);
  if (secs.length === 0) {
    return { count: 0, p50Sec: null, p90Sec: null, p95Sec: null, maxSec: null };
  }
  const maxVal = Math.max(...secs);
  return {
    count: secs.length,
    p50Sec: nearestRankPercentile(secs, 50),
    p90Sec: nearestRankPercentile(secs, 90),
    p95Sec: nearestRankPercentile(secs, 95),
    maxSec: Number(maxVal.toFixed(3)),
  };
}

function safeJsonParse(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch (err) {
    // Ignore malformed persisted metadata JSON.
    void err;
  }
  return {};
}

function computeSpanDurationMs(startedAt: string, endedAt: string | null): number | null {
  if (!endedAt) return null;
  const s = Date.parse(startedAt);
  const e = Date.parse(endedAt);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return Math.max(0, e - s);
}

function detectSiblingClientRepo(repoRoot: string | undefined): string | null {
  if (!repoRoot) return null;
  const envDir = readAppsDir();
  const candidates = envDir && envDir !== "none"
    ? [path.resolve(envDir)]
    : [path.resolve(repoRoot, "..", "personal-agent-apps")];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      return dir;
    }
  }
  return null;
}

export class DreamingAuditAgent {
  private readonly dataDir: string;
  private readonly db: KernelDatabase;
  private readonly gateway?: KernelGateway;
  private readonly traceQueries?: TraceQueryService;
  private readonly traceStore?: TraceStore;
  private readonly repoRoot: string | null;
  private readonly clientRepoRoot: string | null;
  private readonly getDynamicSecrets?: () => string[];
  private readonly includeNonRestrictedSideChats: boolean;
  private readonly maxSteps: number;
  private readonly timeoutMs: number;
  private readonly maxOutputTokens: number;

  constructor(deps: DreamingAuditAgentDeps) {
    this.dataDir = path.resolve(deps.dataDir);
    this.db = deps.db;
    this.gateway = deps.gateway;
    this.traceQueries = deps.traceQueries;
    this.traceStore = deps.traceStore ?? deps.traceQueries?.getStore();
    this.repoRoot = deps.repoRoot ? path.resolve(deps.repoRoot) : null;
    this.clientRepoRoot = deps.clientRepoRoot
      ? path.resolve(deps.clientRepoRoot)
      : detectSiblingClientRepo(this.repoRoot ?? undefined);
    this.getDynamicSecrets = deps.getDynamicSecrets;
    this.includeNonRestrictedSideChats = deps.includeNonRestrictedSideChats !== false;
    this.maxSteps = Math.max(2, Math.min(30, Math.trunc(deps.maxSteps ?? DEFAULT_MAX_STEPS)));
    this.timeoutMs = Math.max(15_000, Math.trunc(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    this.maxOutputTokens = Math.max(1024, Math.trunc(deps.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS));
  }

  private scrub(raw: string, maxChars?: number): string {
    const dynamic = this.getDynamicSecrets?.() ?? [];
    let out = redactSecretString(raw, dynamic).value;
    if (detectInlineSecretPattern([out]) || classifyLocalSensitivity(out).level === "secret") {
      out = out
        .replace(/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:api_key]")
        .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:private_key]");
      if (detectInlineSecretPattern([out])) {
        out = "[REDACTED:secret_content]";
      }
    }
    if (maxChars && out.length > maxChars) {
      return `${out.slice(0, Math.max(1, maxChars - 1))}…`;
    }
    return out;
  }

  private isSideChatSession(sessionId: string): boolean {
    const sess = this.db.getSession(sessionId);
    if (!sess) return false;
    if (sess.channel === "web_sidechat") return true;
    try {
      const row = this.db.raw
        .query<{ session_id: string }, [string]>("SELECT session_id FROM side_chats WHERE session_id = ? LIMIT 1")
        .get(sessionId);
      return Boolean(row);
    } catch (err) {
      // Fail-open if side_chats table is unavailable.
      void err;
      return false;
    }
  }

  private isSessionExcluded(sessionId: string | null | undefined, cache: Map<string, boolean>): boolean {
    const id = sessionId?.trim();
    if (!id) return false;
    const hit = cache.get(id);
    if (hit !== undefined) return hit;

    // Seed false before recursive parent lookup to break any cycle.
    cache.set(id, false);
    const sess = this.db.getSession(id);
    if (!sess) return false;

    // V05 hard boundary: NEVER include restricted sessions.
    if (sess.dataClass === "restricted" || !resolveSideChatCapabilities(sess).allowDreaming) {
      cache.set(id, true);
      return true;
    }

    if (!this.includeNonRestrictedSideChats && this.isSideChatSession(id)) {
      cache.set(id, true);
      return true;
    }

    // Check parent session chain (for side chats & work sessions spawned by a restricted parent).
    if (sess.parentSessionId && sess.parentSessionId !== id) {
      if (this.isSessionExcluded(sess.parentSessionId, cache)) {
        cache.set(id, true);
        return true;
      }
    }
    if (sess.taskSpecJson) {
      const spec = safeJsonParse(sess.taskSpecJson);
      const specParent = typeof spec.parentSessionId === "string" ? spec.parentSessionId.trim() : "";
      if (specParent && specParent !== id && this.isSessionExcluded(specParent, cache)) {
        cache.set(id, true);
        return true;
      }
    }

    return false;
  }

  private isMessageExcluded(messageId: string | null | undefined, sessionCache: Map<string, boolean>): boolean {
    const id = messageId?.trim();
    if (!id) return false;
    const msg = this.db.getMessage(id);
    if (!msg) return false;
    if (msg.dataClass === "restricted") return true;
    return this.isSessionExcluded(msg.sessionId, sessionCache);
  }

  private isTraceExcluded(traceId: string, sessionCache: Map<string, boolean>): boolean {
    const tdb = this.traceStore?.getReadableDb();
    if (!tdb) return false;
    const run = tdb
      .query<{ session_id: string | null; task_id: string | null; message_id: string | null }, [string]>(
        "SELECT session_id, task_id, message_id FROM trace_runs WHERE trace_id = ? AND deleted_at IS NULL",
      )
      .get(traceId);
    if (!run) return false;
    if (
      this.isSessionExcluded(run.session_id, sessionCache)
      || this.isSessionExcluded(run.task_id, sessionCache)
      || this.isMessageExcluded(run.message_id, sessionCache)
    ) {
      return true;
    }

    const restrictedBlob = tdb
      .query<{ hit: number }, [string]>(
        `SELECT 1 AS hit
         FROM trace_blob_refs r
         JOIN trace_spans s ON s.span_id = r.span_id
         JOIN trace_blobs b ON b.blob_hash = r.blob_hash
         WHERE s.trace_id = ? AND b.data_class = 'restricted'
         LIMIT 1`,
      )
      .get(traceId);
    if (restrictedBlob) return true;

    const spanRefs = tdb
      .query<{ session_id: string | null; task_id: string | null; message_id: string | null }, [string]>(
        "SELECT DISTINCT session_id, task_id, message_id FROM trace_spans WHERE trace_id = ?",
      )
      .all(traceId);
    for (const sp of spanRefs) {
      if (
        this.isSessionExcluded(sp.session_id, sessionCache)
        || this.isSessionExcluded(sp.task_id, sessionCache)
        || this.isMessageExcluded(sp.message_id, sessionCache)
      ) {
        return true;
      }
    }
    return false;
  }

  private isAllowedSourceFile(repo: "backend" | "client", relPath: string): boolean {
    const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!norm || norm.includes("..")) return false;
    if (FORBIDDEN_PATH_SEGMENT_RE.test(norm) || FORBIDDEN_FILE_EXT_RE.test(norm)) return false;
    if (repo === "backend") {
      if (ALLOWED_BACKEND_EXACT.has(norm)) return true;
      return ALLOWED_BACKEND_PREFIXES.some((p) => norm.startsWith(p));
    }
    return ALLOWED_CLIENT_PREFIXES.some((p) => norm.startsWith(p));
  }

  // --- Tool 1: audit_metrics_summary ---
  public buildMetricsSummary(windowStartIso: string, windowEndIso: string): Record<string, unknown> {
    const sessionCache = new Map<string, boolean>();
    const tdb = this.traceStore?.getReadableDb() ?? null;

    // 1) Traces & spans in exact [windowStartIso, windowEndIso)
    const excludedTraceIds = new Set<string>();
    const runs: Array<{
      trace_id: string;
      fingerprint_id: string | null;
      root_kind: string;
      root_at: string;
      last_at: string;
      status: string;
      session_id: string | null;
      message_id: string | null;
      task_id: string | null;
    }> = [];
    const spans: Array<{
      span_id: string;
      trace_id: string;
      parent_span_id: string | null;
      kind: string;
      name: string;
      status: string;
      started_at: string;
      ended_at: string | null;
      session_id: string | null;
      message_id: string | null;
      task_id: string | null;
      error_code: string | null;
      error_class: string | null;
      summary_json: string;
    }> = [];
    const links: Array<{
      from_trace_id: string;
      to_trace_id: string;
      relation: string;
      created_at: string;
    }> = [];
    const fingerprints = new Map<string, { gitSha: string; dirtyTree: boolean; createdAt: string }>();

    if (tdb) {
      const rawRuns = tdb
        .query<typeof runs[number], [string, string]>(
          `SELECT trace_id, fingerprint_id, root_kind, root_at, last_at, status, session_id, message_id, task_id
           FROM trace_runs
           WHERE deleted_at IS NULL AND root_at >= ? AND root_at < ?
           ORDER BY root_at ASC`,
        )
        .all(windowStartIso, windowEndIso);

      for (const r of rawRuns) {
        if (this.isTraceExcluded(r.trace_id, sessionCache)) {
          excludedTraceIds.add(r.trace_id);
          continue;
        }
        runs.push(r);
      }

      const rawSpans = tdb
        .query<typeof spans[number], [string, string]>(
          `SELECT span_id, trace_id, parent_span_id, kind, name, status, started_at, ended_at,
                  session_id, message_id, task_id, error_code, error_class, summary_json
           FROM trace_spans
           WHERE started_at >= ? AND started_at < ?
           ORDER BY started_at ASC`,
        )
        .all(windowStartIso, windowEndIso);
      for (const sp of rawSpans) {
        if (excludedTraceIds.has(sp.trace_id)) continue;
        if (
          this.isSessionExcluded(sp.session_id, sessionCache)
          || this.isSessionExcluded(sp.task_id, sessionCache)
          || this.isMessageExcluded(sp.message_id, sessionCache)
        ) {
          continue;
        }
        spans.push(sp);
      }

      const rawLinks = tdb
        .query<typeof links[number], [string, string]>(
          `SELECT from_trace_id, to_trace_id, relation, created_at
           FROM trace_links
           WHERE created_at >= ? AND created_at < ?`,
        )
        .all(windowStartIso, windowEndIso);
      for (const lk of rawLinks) {
        if (excludedTraceIds.has(lk.from_trace_id) || excludedTraceIds.has(lk.to_trace_id)) continue;
        links.push(lk);
      }

      const rawFps = tdb
        .query<{ fingerprint_id: string; git_sha: string; dirty_tree: number; created_at: string }, []>(
          "SELECT fingerprint_id, git_sha, dirty_tree, created_at FROM runtime_fingerprints",
        )
        .all();
      for (const fp of rawFps) {
        fingerprints.set(fp.fingerprint_id, {
          gitSha: fp.git_sha,
          dirtyTree: fp.dirty_tree === 1,
          createdAt: fp.created_at,
        });
      }
    }

    const spansByTrace = new Map<string, typeof spans>();
    for (const sp of spans) {
      const arr = spansByTrace.get(sp.trace_id) ?? [];
      arr.push(sp);
      spansByTrace.set(sp.trace_id, arr);
    }

    // Separate real foreground user_turn runs vs synthetic/eval user_turn contamination!
    const rootKindCounts: Record<string, number> = {};
    const foregroundRuns: typeof runs = [];
    const evalContaminatedUserTurns: string[] = [];
    for (const r of runs) {
      rootKindCounts[r.root_kind] = (rootKindCounts[r.root_kind] ?? 0) + 1;
      if (r.root_kind === "user_turn") {
        const trSpans = spansByTrace.get(r.trace_id) ?? [];
        const hasTurnSpan = trSpans.some((s) => s.kind === "turn");
        const isDecisionEval = !hasTurnSpan && trSpans.every((s) => {
          const sum = safeJsonParse(s.summary_json);
          const lane = typeof sum.cacheLane === "string" ? sum.cacheLane : "";
          return s.kind === "model" && lane.startsWith("decision_point_");
        });
        if (isDecisionEval && trSpans.length > 0) {
          evalContaminatedUserTurns.push(r.trace_id);
        } else {
          foregroundRuns.push(r);
        }
      }
    }

    const retryTraceIds = new Set(links.filter((l) => l.relation === "retry_of").map((l) => l.from_trace_id));
    let mainTurns = 0;
    let sideTurns = 0;
    const seenUserMessageIds = new Set<string>();
    const fgAllDurationsMs: number[] = [];
    const fgOkDurationsMs: number[] = [];
    let fgFirstTryOk = 0;
    let fgUniqueCount = 0;
    const retryDuplicateWorkSpawns: Array<{ retryTraceId: string; originalTraceId: string }> = [];
    const browserHandOffTraces: Array<{ traceId: string; sessionId: string | null; status: string; atLocal: string }> = [];

    const hasWorkSpawn = (traceId: string): boolean =>
      (spansByTrace.get(traceId) ?? []).some(
        (s) => s.kind === "tool" && s.name === "tool.work_session" && JSON.stringify(safeJsonParse(s.summary_json)).includes("spawn"),
      );

    for (const lk of links) {
      if (lk.relation === "retry_of" && hasWorkSpawn(lk.from_trace_id) && hasWorkSpawn(lk.to_trace_id)) {
        retryDuplicateWorkSpawns.push({ retryTraceId: lk.from_trace_id, originalTraceId: lk.to_trace_id });
      }
    }

    const runsByMessageId = new Map<string, typeof runs>();
    for (const r of foregroundRuns) {
      const trSpans = spansByTrace.get(r.trace_id) ?? [];
      const turnSpan = trSpans.find((s) => s.kind === "turn");
      const dur = turnSpan ? computeSpanDurationMs(turnSpan.started_at, turnSpan.ended_at) : computeSpanDurationMs(r.root_at, r.last_at);
      if (dur !== null) {
        fgAllDurationsMs.push(dur);
        if (r.status === "ok") fgOkDurationsMs.push(dur);
      }

      if (
        trSpans.some((s) => {
          if (s.kind !== "tool" || s.name !== "tool.browser_read") return false;
          const sum = safeJsonParse(s.summary_json);
          return JSON.stringify(sum).includes("hand_off");
        })
      ) {
        browserHandOffTraces.push({
          traceId: r.trace_id,
          sessionId: r.session_id,
          status: r.status,
          atLocal: formatLocalTimestamp(new Date(r.root_at)),
        });
      }

      if (r.message_id) {
        const list = runsByMessageId.get(r.message_id) ?? [];
        list.push(r);
        runsByMessageId.set(r.message_id, list);
        if (!seenUserMessageIds.has(r.message_id)) {
          seenUserMessageIds.add(r.message_id);
          if (r.session_id && this.isSideChatSession(r.session_id)) sideTurns += 1;
          else mainTurns += 1;
        }
      } else if (!retryTraceIds.has(r.trace_id)) {
        if (r.session_id && this.isSideChatSession(r.session_id)) sideTurns += 1;
        else mainTurns += 1;
      }
    }

    for (const [, list] of runsByMessageId) {
      fgUniqueCount += 1;
      if (list[0]?.status === "ok") fgFirstTryOk += 1;
    }

    // Tool / ACP / span error breakdown & latency percentiles
    let regularToolTotal = 0;
    let regularToolOk = 0;
    let acpToolTotal = 0;
    let acpToolOk = 0;
    const regularToolDurationsMs: number[] = [];
    const acpToolDurationsMs: number[] = [];
    const spanStatusCounts: Record<string, number> = {};
    const abnormalSpanGroups = new Map<string, { kind: string; name: string; status: string; errorCode: string | null; count: number; sampleTraces: string[] }>();
    const zeroDurationParentSpans: Array<{ traceId: string; name: string; childMaxMs: number }> = [];

    const childMaxByParent = new Map<string, number>();
    for (const sp of spans) {
      const dur = computeSpanDurationMs(sp.started_at, sp.ended_at);
      if (sp.parent_span_id && dur !== null) {
        childMaxByParent.set(sp.parent_span_id, Math.max(childMaxByParent.get(sp.parent_span_id) ?? 0, dur));
      }
    }

    for (const sp of spans) {
      spanStatusCounts[sp.status] = (spanStatusCounts[sp.status] ?? 0) + 1;
      const dur = computeSpanDurationMs(sp.started_at, sp.ended_at);
      if (dur === 0) {
        const childMax = childMaxByParent.get(sp.span_id) ?? 0;
        if (childMax >= 1000) {
          zeroDurationParentSpans.push({ traceId: sp.trace_id, name: sp.name, childMaxMs: childMax });
        }
      }
      if (sp.kind === "tool") {
        regularToolTotal += 1;
        if (sp.status === "ok") {
          regularToolOk += 1;
          if (dur !== null) regularToolDurationsMs.push(dur);
        }
      } else if (sp.kind === "acp_tool") {
        acpToolTotal += 1;
        if (sp.status === "ok") {
          acpToolOk += 1;
          if (dur !== null) acpToolDurationsMs.push(dur);
        }
      }
      if (sp.status !== "ok") {
        const key = `${sp.kind}|${sp.name}|${sp.status}|${sp.error_code ?? ""}`;
        const existing = abnormalSpanGroups.get(key) ?? {
          kind: sp.kind,
          name: sp.name,
          status: sp.status,
          errorCode: sp.error_code,
          count: 0,
          sampleTraces: [],
        };
        existing.count += 1;
        if (existing.sampleTraces.length < 5 && !existing.sampleTraces.includes(sp.trace_id)) {
          existing.sampleTraces.push(sp.trace_id);
        }
        abnormalSpanGroups.set(key, existing);
      }
    }

    // 2) LLM & Prompt Cache metrics from turn_traces + budget_ledger
    const llmRows = this.db.raw
      .query<{
        id: string;
        session_id: string | null;
        message_id: string | null;
        model: string;
        query_preview: string | null;
        data_class: string;
        input_tokens: number;
        cached_tokens: number;
        output_tokens: number;
        cost_usd: number;
        latency_ms: number;
        outcome_signal: string;
        metadata_json: string;
        created_at: string;
      }, [string, string]>(
        `SELECT id, session_id, message_id, model, query_preview, data_class,
                input_tokens, cached_tokens, output_tokens, cost_usd, latency_ms,
                outcome_signal, metadata_json, created_at
         FROM turn_traces
         WHERE created_at >= ? AND created_at < ? AND data_class != 'restricted'
         ORDER BY created_at ASC`,
      )
      .all(windowStartIso, windowEndIso);

    let llmCalls = 0;
    let totalInputTokens = 0;
    let totalCachedTokens = 0;
    let totalOutputTokens = 0;
    let cachedCallsCount = 0;
    let llmAutoRetries = 0;
    let fgCostUsd = 0;
    let bgCostUsd = 0;
    const llmLatenciesMs: number[] = [];
    const llmTtftMs: number[] = [];
    const truncatedModelCalls: Array<{
      atLocal: string;
      model: string;
      queryPreview: string | null;
      outputTokens: number;
      latencyMs: number;
      finishReason: string;
      traceId: string | null;
    }> = [];
    const prefixDriftCountByReason: Record<string, number> = {};

    for (const row of llmRows) {
      if (this.isSessionExcluded(row.session_id, sessionCache) || this.isMessageExcluded(row.message_id, sessionCache)) {
        continue;
      }
      const meta = safeJsonParse(row.metadata_json);
      if (row.outcome_signal === "error" && row.input_tokens === 0 && row.output_tokens === 0) {
        continue;
      }
      llmCalls += 1;
      totalInputTokens += row.input_tokens;
      totalCachedTokens += row.cached_tokens;
      totalOutputTokens += row.output_tokens;
      if (row.cached_tokens > 0) cachedCallsCount += 1;
      const pool = meta.pool === "background_research" ? "background_research" : "foreground";
      if (pool === "background_research") bgCostUsd += row.cost_usd;
      else fgCostUsd += row.cost_usd;
      if (row.latency_ms > 0) llmLatenciesMs.push(row.latency_ms);
      if (typeof meta.ttftMs === "number" && Number.isFinite(meta.ttftMs) && meta.ttftMs >= 0) {
        llmTtftMs.push(meta.ttftMs);
      }
      if (typeof meta.retryCount === "number" && meta.retryCount > 0) {
        llmAutoRetries += meta.retryCount;
      }
      if (typeof meta.cachePrefixDrift === "string" && meta.cachePrefixDrift) {
        prefixDriftCountByReason[meta.cachePrefixDrift] = (prefixDriftCountByReason[meta.cachePrefixDrift] ?? 0) + 1;
      }
      const finishReason = typeof meta.finishReason === "string" ? meta.finishReason : "";
      if (finishReason === "length" || finishReason === "max_tokens") {
        truncatedModelCalls.push({
          atLocal: formatLocalTimestamp(new Date(row.created_at)),
          model: row.model,
          queryPreview: row.query_preview ? this.scrub(sanitizeSingleLine(row.query_preview, 80)) : null,
          outputTokens: row.output_tokens,
          latencyMs: row.latency_ms,
          finishReason,
          traceId: typeof meta.traceId === "string" ? meta.traceId : null,
        });
      }
    }

    // 3) Budget ledger & work_attempts & approvals in window
    const budgetSummary = this.db.raw
      .query<{ pool: string; settled_usd: number; pending_count: number }, [string, string]>(
        `SELECT pool,
                COALESCE(SUM(CASE WHEN status='settled' THEN actual_usd ELSE 0 END), 0) AS settled_usd,
                COALESCE(SUM(CASE WHEN status IN ('reserved','stale_recovered') THEN 1 ELSE 0 END), 0) AS pending_count
         FROM budget_ledger
         WHERE created_at >= ? AND created_at < ?
         GROUP BY pool`,
      )
      .all(windowStartIso, windowEndIso);

    const workAttempts = this.db.raw
      .query<{
        id: string;
        task_id: string;
        executor_name: string;
        status: string;
        error_text: string | null;
        started_at: string;
        finished_at: string | null;
      }, [string, string]>(
        `SELECT id, task_id, executor_name, status, error_text, started_at, finished_at
         FROM work_attempts
         WHERE started_at >= ? AND started_at < ?
         ORDER BY started_at ASC`,
      )
      .all(windowStartIso, windowEndIso)
      .filter((w) => !this.isSessionExcluded(w.task_id, sessionCache))
      .map((w) => ({
        id: w.id,
        taskId: w.task_id,
        executor: w.executor_name,
        status: w.status,
        durationMs: computeSpanDurationMs(w.started_at, w.finished_at),
        startedAtLocal: formatLocalTimestamp(new Date(w.started_at)),
        error: w.error_text ? this.scrub(sanitizeSingleLine(w.error_text, 160)) : null,
      }));

    // 4) Background state snapshot (safe non-secret subset of state.json)
    const rawAutoEvo = safeJsonParse(this.db.getState("auto_evolution_state_v1"));
    const rawProposalsObj = safeJsonParse(this.db.getState("self_evolution_proposals_v1"));
    const rawProposals = Array.isArray(rawProposalsObj.proposals) ? rawProposalsObj.proposals : [];
    const windowProposals = rawProposals
      .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
      .filter((p) => {
        const createdAt = typeof p.createdAt === "string" ? p.createdAt : "";
        const updatedAt = typeof p.updatedAt === "string" ? p.updatedAt : "";
        return (createdAt >= windowStartIso && createdAt < windowEndIso)
          || (updatedAt >= windowStartIso && updatedAt < windowEndIso);
      })
      .map((p) => ({
        id: p.id,
        title: typeof p.title === "string" ? this.scrub(sanitizeSingleLine(p.title, 120)) : "",
        status: p.status,
        implementer: p.implementerAgentId,
        reviewer: p.reviewerAgentId,
        rejectionReason: typeof p.rejectionReason === "string" ? this.scrub(sanitizeSingleLine(p.rejectionReason, 180)) : null,
        createdAtLocal: typeof p.createdAt === "string" ? formatLocalTimestamp(new Date(p.createdAt)) : null,
      }));

    const modelSlotsRaw = safeJsonParse(this.db.getState("model_slots_v02"));
    const companionSlot = modelSlotsRaw.companion && typeof modelSlotsRaw.companion === "object"
      ? (modelSlotsRaw.companion as Record<string, unknown>)
      : {};

    // Fingerprint timeline observed in window
    const seenFingerprints: Array<{ fingerprintId: string; gitSha: string; dirtyTree: boolean; firstAtLocal: string; runCount: number }> = [];
    const fpCount = new Map<string, { firstAt: string; count: number }>();
    for (const r of runs) {
      if (!r.fingerprint_id) continue;
      const cur = fpCount.get(r.fingerprint_id);
      if (!cur) fpCount.set(r.fingerprint_id, { firstAt: r.root_at, count: 1 });
      else cur.count += 1;
    }
    for (const [fpId, stat] of fpCount) {
      const info = fingerprints.get(fpId);
      if (info) {
        seenFingerprints.push({
          fingerprintId: fpId,
          gitSha: info.gitSha.slice(0, 10),
          dirtyTree: info.dirtyTree,
          firstAtLocal: formatLocalTimestamp(new Date(stat.firstAt)),
          runCount: stat.count,
        });
      }
    }

    return {
      window: {
        startIso: windowStartIso,
        endIso: windowEndIso,
        startLocal: formatLocalTimestamp(new Date(windowStartIso)),
        endLocal: formatLocalTimestamp(new Date(windowEndIso)),
        includeNonRestrictedSideChats: this.includeNonRestrictedSideChats,
      },
      traceInventory: {
        totalNonRestrictedTraces: runs.length,
        excludedRestrictedTraces: excludedTraceIds.size,
        totalSpans: spans.length,
        rootKindCounts,
        spanStatusCounts,
        observedRuntimeFingerprints: seenFingerprints,
      },
      foregroundUx: {
        uniqueUserTurns: mainTurns + sideTurns,
        mainChatTurns: mainTurns,
        sideChatTurns: sideTurns,
        foregroundAttempts: foregroundRuns.length,
        retryAttempts: retryTraceIds.size,
        firstTrySuccessRatePct: fgUniqueCount > 0 ? Number(((fgFirstTryOk / fgUniqueCount) * 100).toFixed(2)) : null,
        turnsOver30s: fgOkDurationsMs.filter((d) => d > 30_000).length,
      },
      tools: {
        regularToolCalls: regularToolTotal,
        regularToolOk,
        regularToolSuccessRatePct: regularToolTotal > 0 ? Number(((regularToolOk / regularToolTotal) * 100).toFixed(2)) : null,
        acpToolCalls: acpToolTotal,
        acpToolOk,
        acpToolSuccessRatePct: acpToolTotal > 0 ? Number(((acpToolOk / acpToolTotal) * 100).toFixed(2)) : null,
      },
      llmAndCost: {
        settledCalls: llmCalls,
        totalInputTokens,
        totalCachedTokens,
        totalOutputTokens,
        promptCacheHitRatePct: totalInputTokens > 0 ? Number(((totalCachedTokens / totalInputTokens) * 100).toFixed(2)) : 0,
        callsWithCachePct: llmCalls > 0 ? Number(((cachedCallsCount / llmCalls) * 100).toFixed(2)) : 0,
        llmAutoRetries,
        prefixDriftCountByReason,
        turnTraceCostUsd: {
          total: Number((fgCostUsd + bgCostUsd).toFixed(6)),
          foreground: Number(fgCostUsd.toFixed(6)),
          backgroundResearch: Number(bgCostUsd.toFixed(6)),
        },
        budgetLedgerSummary: budgetSummary,
        truncatedModelCalls,
      },
      latencySeconds: {
        foregroundAll: summarizeLatencySeconds(fgAllDurationsMs),
        foregroundSucceeded: summarizeLatencySeconds(fgOkDurationsMs),
        llmTotal: summarizeLatencySeconds(llmLatenciesMs),
        llmTtft: summarizeLatencySeconds(llmTtftMs),
        regularTools: summarizeLatencySeconds(regularToolDurationsMs),
        acpTools: summarizeLatencySeconds(acpToolDurationsMs),
      },
      abnormalSpans: Array.from(abnormalSpanGroups.values()).sort((a, b) => b.count - a.count).slice(0, 25),
      backgroundHealth: {
        workAttempts,
        autoEvolution: {
          enabled: rawAutoEvo.enabled ?? null,
          maxProposalsPerDay: rawAutoEvo.maxProposalsPerDay ?? null,
          dailyCounts: rawAutoEvo.dailyCounts ?? {},
          lastSummary: typeof rawAutoEvo.lastSummary === "string" ? this.scrub(sanitizeSingleLine(rawAutoEvo.lastSummary, 160)) : null,
          windowProposals,
        },
        runtimeConfig: {
          companionModel: companionSlot.model ?? null,
          companionReasoningEffort: companionSlot.reasoningEffort ?? null,
          trustProfile: this.db.getState("permission_trust_profile_v1") ?? null,
          acpTimeoutSec: this.db.getState("acp_default_timeout_sec") ?? null,
        },
      },
      telemetryAnomalies: {
        evalContaminatedUserTurnsCount: evalContaminatedUserTurns.length,
        evalContaminatedUserTurnSamples: evalContaminatedUserTurns.slice(0, 5),
        retryDuplicateWorkSpawns,
        browserHandOffTraces,
        zeroDurationParentSpans: zeroDurationParentSpans.slice(0, 10),
      },
    };
  }

  // --- Tool 2: audit_list_turns ---
  public listAuditableTurns(
    windowStartIso: string,
    windowEndIso: string,
    options: { limit?: number; sessionKind?: "all" | "main" | "side" } = {},
  ): Record<string, unknown> {
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 60)));
    const sessionKindFilter = options.sessionKind ?? "all";
    const sessionCache = new Map<string, boolean>();
    const tdb = this.traceStore?.getReadableDb() ?? null;

    // Fetch all non-restricted user/assistant messages in window to map user/assistant/follow-up text.
    const msgRows = this.db.raw
      .query<{
        id: string;
        session_id: string;
        role: string;
        content: string;
        status: string;
        data_class: string;
        metadata_json: string;
        created_at: string;
      }, [string, string]>(
        `SELECT id, session_id, role, content, status, data_class, metadata_json, created_at
         FROM messages
         WHERE created_at >= ? AND created_at < ? AND data_class != 'restricted' AND role IN ('user', 'assistant')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(windowStartIso, windowEndIso);

    type MsgItem = {
      id: string;
      sessionId: string;
      role: "user" | "assistant";
      content: string;
      status: string;
      meta: Record<string, unknown>;
      createdAt: string;
    };
    const msgById = new Map<string, MsgItem>();
    const msgsBySession = new Map<string, MsgItem[]>();
    const assistantByTraceId = new Map<string, MsgItem>();

    for (const r of msgRows) {
      if (this.isSessionExcluded(r.session_id, sessionCache)) continue;
      const meta = safeJsonParse(r.metadata_json);
      const item: MsgItem = {
        id: r.id,
        sessionId: r.session_id,
        role: r.role === "assistant" ? "assistant" : "user",
        content: r.content,
        status: r.status,
        meta,
        createdAt: r.created_at,
      };
      msgById.set(item.id, item);
      const arr = msgsBySession.get(item.sessionId) ?? [];
      arr.push(item);
      msgsBySession.set(item.sessionId, arr);
      if (item.role === "assistant" && typeof meta.traceId === "string" && meta.traceId) {
        assistantByTraceId.set(meta.traceId, item);
      }
    }

    const findAdjacentMsgs = (sessionId: string, anchorId: string): { prevUser?: MsgItem; nextAssistant?: MsgItem; followUpUser?: MsgItem } => {
      const list = msgsBySession.get(sessionId);
      if (!list) return {};
      const idx = list.findIndex((m) => m.id === anchorId);
      if (idx < 0) return {};
      const anchor = list[idx]!;
      let prevUser: MsgItem | undefined;
      let nextAssistant: MsgItem | undefined;
      let followUpUser: MsgItem | undefined;
      if (anchor.role === "user") {
        prevUser = anchor;
        for (let i = idx + 1; i < list.length; i += 1) {
          const m = list[i]!;
          if (m.meta.superseded === true) continue;
          if (!nextAssistant && m.role === "assistant") {
            nextAssistant = m;
            continue;
          }
          if (nextAssistant && m.role === "user" && m.meta.systemContinuation !== true) {
            followUpUser = m;
            break;
          }
        }
      } else {
        nextAssistant = anchor;
        for (let i = idx - 1; i >= 0; i -= 1) {
          const m = list[i]!;
          if (m.role === "user" && m.meta.systemContinuation !== true) {
            prevUser = m;
            break;
          }
        }
        for (let i = idx + 1; i < list.length; i += 1) {
          const m = list[i]!;
          if (m.meta.superseded === true) continue;
          if (m.role === "user" && m.meta.systemContinuation !== true) {
            followUpUser = m;
            break;
          }
        }
      }
      return { prevUser, nextAssistant, followUpUser };
    };

    const turns: Array<Record<string, unknown>> = [];
    if (tdb) {
      const runs = tdb
        .query<{
          trace_id: string;
          fingerprint_id: string | null;
          root_kind: string;
          root_at: string;
          last_at: string;
          status: string;
          session_id: string | null;
          message_id: string | null;
        }, [string, string]>(
          `SELECT trace_id, fingerprint_id, root_kind, root_at, last_at, status, session_id, message_id
           FROM trace_runs
           WHERE deleted_at IS NULL AND root_kind = 'user_turn' AND root_at >= ? AND root_at < ?
           ORDER BY root_at ASC`,
        )
        .all(windowStartIso, windowEndIso);

      const retryMap = new Map<string, string>();
      for (const lk of tdb
        .query<{ from_trace_id: string; to_trace_id: string }, [string, string]>(
          "SELECT from_trace_id, to_trace_id FROM trace_links WHERE relation = 'retry_of' AND created_at >= ? AND created_at < ?",
        )
        .all(windowStartIso, windowEndIso)) {
        retryMap.set(lk.from_trace_id, lk.to_trace_id);
      }

      for (const r of runs) {
        if (this.isTraceExcluded(r.trace_id, sessionCache)) continue;
        const trSpans = tdb
          .query<{
            kind: string;
            name: string;
            status: string;
            started_at: string;
            ended_at: string | null;
            error_code: string | null;
            summary_json: string;
          }, [string]>(
            "SELECT kind, name, status, started_at, ended_at, error_code, summary_json FROM trace_spans WHERE trace_id = ? ORDER BY event_seq ASC",
          )
          .all(r.trace_id);

        // Skip eval-contaminated single-model runs (already flagged in audit_metrics_summary).
        const hasTurnSpan = trSpans.some((s) => s.kind === "turn");
        const isEvalContam = !hasTurnSpan && trSpans.length > 0 && trSpans.every((s) => {
          const lane = String(safeJsonParse(s.summary_json).cacheLane ?? "");
          return s.kind === "model" && lane.startsWith("decision_point_");
        });
        if (isEvalContam) continue;

        const sid = r.session_id ?? "";
        const isSide = sid ? this.isSideChatSession(sid) : false;
        const kindLabel: "main" | "side" = isSide ? "side" : "main";
        if (sessionKindFilter !== "all" && kindLabel !== sessionKindFilter) continue;

        const sess = sid ? this.db.getSession(sid) : null;
        const assistantFromTrace = assistantByTraceId.get(r.trace_id);
        const anchorId = assistantFromTrace?.id ?? r.message_id ?? "";
        const adj = sid && anchorId ? findAdjacentMsgs(sid, anchorId) : {};
        const userMsg = (r.message_id ? msgById.get(r.message_id) : undefined) ?? adj.prevUser;
        const assistantMsg = assistantFromTrace ?? adj.nextAssistant;

        const toolSpans = trSpans.filter((s) => s.kind === "tool");
        const toolsUsed = Array.from(
          new Set(
            toolSpans.map((s) => {
              const sum = safeJsonParse(s.summary_json);
              return typeof sum.toolName === "string" && sum.toolName ? sum.toolName : s.name.replace(/^tool\./, "");
            }),
          ),
        );
        const errorCodes = Array.from(
          new Set(trSpans.filter((s) => s.status === "error").map((s) => s.error_code ?? s.name)),
        );
        const turnSpan = trSpans.find((s) => s.kind === "turn");
        const durationMs = turnSpan
          ? computeSpanDurationMs(turnSpan.started_at, turnSpan.ended_at)
          : computeSpanDurationMs(r.root_at, r.last_at);

        const hasBrowserHandOff = toolSpans.some(
          (s) => s.name === "tool.browser_read" && JSON.stringify(safeJsonParse(s.summary_json)).includes("hand_off"),
        );
        const hasWorkSpawn = toolSpans.some(
          (s) => s.name === "tool.work_session" && JSON.stringify(safeJsonParse(s.summary_json)).includes("spawn"),
        );
        const hasInlineCard = Boolean(assistantMsg?.content && /<card\b/i.test(assistantMsg.content));
        const truncated = assistantMsg?.meta.truncated === true;

        turns.push({
          traceId: r.trace_id,
          sessionId: sid || null,
          sessionKind: kindLabel,
          sessionTitle: sess?.title ? this.scrub(sanitizeSingleLine(sess.title, 60)) : null,
          userMessageId: userMsg?.id ?? r.message_id ?? null,
          assistantMessageId: assistantMsg?.id ?? null,
          startedAtLocal: formatLocalTimestamp(new Date(r.root_at)),
          status: r.status,
          durationMs,
          toolCallCount: toolSpans.length,
          toolsUsed,
          errorCodes,
          retryOfTraceId: retryMap.get(r.trace_id) ?? null,
          hasBrowserHandOff,
          hasWorkSpawn,
          hasInlineCard,
          truncated,
          userSnippet: userMsg ? this.scrub(sanitizeSingleLine(userMsg.content, 360)) : null,
          assistantSnippet: assistantMsg ? this.scrub(sanitizeSingleLine(assistantMsg.content, 360)) : null,
          followUpUserSnippet: adj.followUpUser ? this.scrub(sanitizeSingleLine(adj.followUpUser.content, 240)) : null,
        });
      }
    }

    return {
      totalFound: turns.length,
      returned: Math.min(limit, turns.length),
      turns: turns.slice(0, limit),
    };
  }

  // --- Tool 3: audit_inspect_trace ---
  public inspectTrace(traceId: string, maxSpans = 80): Record<string, unknown> {
    const cleanId = traceId.trim();
    if (!cleanId) return { error: "traceId is required." };
    const sessionCache = new Map<string, boolean>();
    if (this.isTraceExcluded(cleanId, sessionCache)) {
      return { error: "Trace excluded by V05 restricted or privacy policy." };
    }
    if (!this.traceQueries) return { error: "TraceQueryService unavailable." };

    const tl = this.traceQueries.getTimeline(cleanId, {
      depth: 1,
      maxSpans: Math.min(150, Math.max(10, Math.trunc(maxSpans))),
      includePayloads: false,
    });
    if (!tl) return { error: `Trace not found: ${cleanId}` };
    if (tl.blobs.some((b) => b.dataClass === "restricted")) {
      return { error: "Trace contains restricted blobs and is excluded by V05 policy." };
    }

    const sanitizedSpans = tl.spans.map((sp) => {
      const scrubbedSummary: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(sp.summary)) {
        if (typeof v === "string") {
          scrubbedSummary[k] = this.scrub(sanitizeSingleLine(v, 300));
        } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
          scrubbedSummary[k] = v;
        } else {
          scrubbedSummary[k] = this.scrub(sanitizeSingleLine(JSON.stringify(v), 300));
        }
      }
      return {
        spanId: sp.spanId,
        parentSpanId: sp.parentSpanId,
        kind: sp.kind,
        name: sp.name,
        status: sp.status,
        startedAtLocal: formatLocalTimestamp(new Date(sp.startedAt)),
        durationMs: sp.durationMs,
        errorCode: sp.errorCode,
        errorClass: sp.errorClass,
        summary: scrubbedSummary,
      };
    });

    const sanitizedAudits = tl.auditEvents.slice(0, 30).map((ev) => ({
      id: ev.id,
      eventType: ev.eventType,
      createdAtLocal: formatLocalTimestamp(new Date(ev.createdAt)),
      payload: this.scrub(sanitizeSingleLine(JSON.stringify(ev.payload), 320)),
    }));

    return {
      run: {
        traceId: tl.run.traceId,
        rootKind: tl.run.rootKind,
        status: tl.run.status,
        rootAtLocal: formatLocalTimestamp(new Date(tl.run.rootAt)),
        lastAtLocal: formatLocalTimestamp(new Date(tl.run.lastAt)),
        sessionId: tl.run.sessionId,
        messageId: tl.run.messageId,
        taskId: tl.run.taskId,
      },
      fingerprint: tl.fingerprint
        ? {
            gitSha: tl.fingerprint.gitSha,
            dirtyTree: tl.fingerprint.dirtyTree,
            appVersion: tl.fingerprint.appVersion,
          }
        : null,
      links: tl.links,
      linkedTraces: tl.linkedTraces.map((lt) => ({
        relation: lt.relation,
        direction: lt.direction,
        traceId: lt.run.traceId,
        rootKind: lt.run.rootKind,
        status: lt.run.status,
        durationMs: lt.durationMs,
        errorCount: lt.errorCount,
        lastErrorCode: lt.lastErrorCode,
      })),
      truncatedSpans: tl.truncatedSpans,
      spans: sanitizedSpans,
      auditEvents: sanitizedAudits,
    };
  }

  // --- Tool 4: audit_read_messages ---
  public readSessionMessages(
    sessionId: string,
    options: { aroundMessageId?: string; limit?: number } = {},
  ): Record<string, unknown> {
    const cleanSid = sessionId.trim();
    if (!cleanSid) return { error: "sessionId is required." };
    const sessionCache = new Map<string, boolean>();
    if (this.isSessionExcluded(cleanSid, sessionCache)) {
      return { error: "Session excluded by V05 restricted or privacy policy." };
    }
    const sess = this.db.getSession(cleanSid);
    if (!sess) return { error: `Session not found: ${cleanSid}` };

    const limit = Math.min(40, Math.max(1, Math.trunc(options.limit ?? 20)));
    const allRows = this.db.raw
      .query<{
        id: string;
        role: string;
        content: string;
        status: string;
        data_class: string;
        metadata_json: string;
        created_at: string;
      }, [string]>(
        `SELECT id, role, content, status, data_class, metadata_json, created_at
         FROM messages
         WHERE session_id = ? AND data_class != 'restricted'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(cleanSid);

    let slice = allRows;
    if (options.aroundMessageId?.trim()) {
      const idx = allRows.findIndex((m) => m.id === options.aroundMessageId!.trim());
      if (idx >= 0) {
        const half = Math.floor(limit / 2);
        const start = Math.max(0, idx - half);
        slice = allRows.slice(start, start + limit);
      } else {
        slice = allRows.slice(-limit);
      }
    } else {
      slice = allRows.slice(-limit);
    }

    const messages = slice.map((m) => {
      const meta = safeJsonParse(m.metadata_json);
      const toolTrace = Array.isArray(meta.toolTrace)
        ? (meta.toolTrace as Array<Record<string, unknown>>).slice(0, 15).map((t) => ({
            toolName: t.toolName,
            status: t.status,
            argsPreview: typeof t.argsPreview === "string" ? this.scrub(sanitizeSingleLine(t.argsPreview, 180)) : undefined,
            error: typeof t.error === "string" ? this.scrub(sanitizeSingleLine(t.error, 160)) : undefined,
          }))
        : undefined;
      return {
        id: m.id,
        role: m.role,
        status: m.status,
        createdAtLocal: formatLocalTimestamp(new Date(m.created_at)),
        superseded: meta.superseded === true ? true : undefined,
        truncated: meta.truncated === true ? true : undefined,
        finishReason: typeof meta.finishReason === "string" ? meta.finishReason : undefined,
        traceId: typeof meta.traceId === "string" ? meta.traceId : undefined,
        toolTrace,
        content: this.scrub(m.content, 1_800),
      };
    });

    return {
      sessionId: cleanSid,
      sessionKind: this.isSideChatSession(cleanSid) ? "side" : sess.kind,
      title: this.scrub(sanitizeSingleLine(sess.title, 80)),
      totalNonRestrictedMessages: allRows.length,
      returned: messages.length,
      messages,
    };
  }

  // --- Tool 5: audit_git_timeline ---
  public readGitTimeline(options: { repo?: "backend" | "client" | "both"; limit?: number; commitSha?: string } = {}): Record<string, unknown> {
    const repoOpt = options.repo ?? "both";
    const limit = Math.min(40, Math.max(1, Math.trunc(options.limit ?? 20)));
    const sha = options.commitSha?.trim();

    const runGit = (cwd: string, args: string[]): string | null => {
      const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 8_000 });
      if (res.status !== 0) return null;
      return (res.stdout ?? "").trim();
    };

    const inspectOne = (label: "backend" | "client", cwd: string | null): Record<string, unknown> => {
      if (!cwd || !fs.existsSync(path.join(cwd, ".git"))) {
        return { available: false, repo: label };
      }
      if (sha) {
        if (!VALID_SHA_RE.test(sha)) {
          return { available: true, repo: label, error: "Invalid commitSha format." };
        }
        const stat = runGit(cwd, ["show", "--stat", "--format=fuller", sha]);
        if (!stat) return { available: true, repo: label, found: false };
        return { available: true, repo: label, found: true, showStat: this.scrub(stat, 6_000) };
      }
      const head = runGit(cwd, ["rev-parse", "--short=10", "HEAD"]);
      const logRaw = runGit(cwd, [
        "log",
        `-n`,
        String(limit),
        "--date=iso-strict",
        "--pretty=format:%h|%ad|%s",
      ]);
      const commits = (logRaw ?? "")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [hash, date, ...subjParts] = line.split("|");
          return {
            sha: hash ?? "",
            date: date ?? "",
            subject: this.scrub(subjParts.join("|"), 140),
          };
        });
      return { available: true, repo: label, head, commits };
    };

    if (repoOpt === "backend") return inspectOne("backend", this.repoRoot);
    if (repoOpt === "client") return inspectOne("client", this.clientRepoRoot);
    return {
      backend: inspectOne("backend", this.repoRoot),
      client: inspectOne("client", this.clientRepoRoot),
    };
  }

  // --- Tool 6: audit_read_source ---
  public readSource(options: {
    repo?: "backend" | "client";
    action: "read" | "grep";
    path?: string;
    startLine?: number;
    endLine?: number;
    query?: string;
    subdir?: string;
  }): Record<string, unknown> {
    const repo = options.repo === "client" ? "client" : "backend";
    const root = repo === "client" ? this.clientRepoRoot : this.repoRoot;
    if (!root) return { error: `${repo} repository root not available.` };

    if (options.action === "read") {
      const rel = (options.path ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
      if (!this.isAllowedSourceFile(repo, rel)) {
        return { error: `Path denied by read-only source allowlist: ${rel}` };
      }
      const abs = path.resolve(root, rel);
      const resolvedRoot = path.resolve(root);
      if (!abs.startsWith(`${resolvedRoot}${path.sep}`)) {
        return { error: "Path escapes repository root." };
      }
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return { error: `File not found: ${rel}` };
      }
      const raw = fs.readFileSync(abs, "utf8");
      const allLines = raw.split("\n");
      const start = Math.max(1, Math.trunc(options.startLine ?? 1));
      const requestedEnd = options.endLine ? Math.trunc(options.endLine) : start + 119;
      const end = Math.min(allLines.length, Math.max(start, Math.min(requestedEnd, start + 179)));
      const numbered = allLines
        .slice(start - 1, end)
        .map((line, i) => `L${start + i}: ${line}`)
        .join("\n");
      return {
        repo,
        path: rel,
        totalLines: allLines.length,
        startLine: start,
        endLine: end,
        content: this.scrub(numbered, 14_000),
      };
    }

    // action === "grep"
    const query = (options.query ?? "").trim();
    if (!query || query.length < 2) return { error: "query (min 2 chars) is required for grep." };

    const defaultDirs = repo === "backend"
      ? ["assistant/src", "contracts"]
      : ALLOWED_CLIENT_PREFIXES.map((d) => d.replace(/\/$/, "")).filter((d) => fs.existsSync(path.join(root, d)));

    let searchDirs = defaultDirs;
    if (options.subdir?.trim()) {
      const cleanSub = options.subdir.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
      if (!this.isAllowedSourceFile(repo, `${cleanSub}/x.ts`)) {
        return { error: `subdir denied by allowlist: ${cleanSub}` };
      }
      searchDirs = [cleanSub];
    }

    const args = ["grep", "-n", "-F", "--max-count=8", "--", query, ...searchDirs];
    const res = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 8_000 });
    const lines = (res.stdout ?? "")
      .split("\n")
      .filter(Boolean)
      .filter((line) => {
        const filePart = line.split(":")[0] ?? "";
        return this.isAllowedSourceFile(repo, filePart);
      })
      .slice(0, 40)
      .map((line) => this.scrub(sanitizeSingleLine(line, 240)));

    return {
      repo,
      query,
      hitCount: lines.length,
      hits: lines,
    };
  }

  private executeToolCall(
    call: ModelToolCall,
    windowStartIso: string,
    windowEndIso: string,
  ): string {
    const args = safeJsonParse(call.argumentsJson);
    let result: Record<string, unknown>;
    try {
      switch (call.name) {
        case "audit_metrics_summary":
          result = this.buildMetricsSummary(windowStartIso, windowEndIso);
          break;
        case "audit_list_turns":
          result = this.listAuditableTurns(windowStartIso, windowEndIso, {
            limit: typeof args.limit === "number" ? args.limit : undefined,
            sessionKind: args.sessionKind === "main" || args.sessionKind === "side" ? args.sessionKind : "all",
          });
          break;
        case "audit_inspect_trace":
          result = this.inspectTrace(
            typeof args.traceId === "string" ? args.traceId : "",
            typeof args.maxSpans === "number" ? args.maxSpans : 80,
          );
          break;
        case "audit_read_messages":
          result = this.readSessionMessages(
            typeof args.sessionId === "string" ? args.sessionId : "",
            {
              aroundMessageId: typeof args.aroundMessageId === "string" ? args.aroundMessageId : undefined,
              limit: typeof args.limit === "number" ? args.limit : undefined,
            },
          );
          break;
        case "audit_git_timeline":
          result = this.readGitTimeline({
            repo: args.repo === "backend" || args.repo === "client" ? args.repo : "both",
            limit: typeof args.limit === "number" ? args.limit : undefined,
            commitSha: typeof args.commitSha === "string" ? args.commitSha : undefined,
          });
          break;
        case "audit_read_source":
          result = this.readSource({
            repo: args.repo === "client" ? "client" : "backend",
            action: args.action === "grep" ? "grep" : "read",
            path: typeof args.path === "string" ? args.path : undefined,
            startLine: typeof args.startLine === "number" ? args.startLine : undefined,
            endLine: typeof args.endLine === "number" ? args.endLine : undefined,
            query: typeof args.query === "string" ? args.query : undefined,
            subdir: typeof args.subdir === "string" ? args.subdir : undefined,
          });
          break;
        default:
          result = { error: `Unknown audit tool: ${call.name}` };
      }
    } catch (err) {
      result = { error: this.scrub(err instanceof Error ? err.message : String(err), 300) };
    }

    const serialized = this.scrub(JSON.stringify(result));
    if (serialized.length <= MAX_TOOL_OUTPUT_CHARS) return serialized;
    return `${serialized.slice(0, MAX_TOOL_OUTPUT_CHARS - 80)}… [TRUNCATED ${serialized.length} chars; narrow query/range]`;
  }

  private parseAuditOutput(rawText: string, truncated: boolean): {
    markdownReport: string | null;
    summary: string | null;
    healthScore: number | null;
    findings: DreamUxReflectionFinding[];
    decisionPointCandidates: DreamingAuditDecisionPointCandidate[];
    evolutionProposals: DreamEvolutionProposalDraft[];
  } {
    const trimmed = rawText.trim();
    if (!trimmed) {
      return {
        markdownReport: null,
        summary: null,
        healthScore: null,
        findings: [],
        decisionPointCandidates: [],
        evolutionProposals: [],
      };
    }

    const jsonBlockMatch = /<audit_json>\s*([\s\S]*?)\s*<\/audit_json>/i.exec(trimmed);
    const markdownOnly = jsonBlockMatch
      ? trimmed.slice(0, jsonBlockMatch.index).trim()
      : trimmed.replace(/<audit_json>[\s\S]*$/i, "").trim();

    let summary: string | null = null;
    let healthScore: number | null = null;
    const findings: DreamUxReflectionFinding[] = [];
    const decisionPointCandidates: DreamingAuditDecisionPointCandidate[] = [];
    const evolutionProposals: DreamEvolutionProposalDraft[] = [];

    if (jsonBlockMatch?.[1]) {
      const unfenced = jsonBlockMatch[1]
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
      try {
        const parsed = JSON.parse(unfenced) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (typeof parsed.healthScore === "number" && Number.isFinite(parsed.healthScore)) {
            healthScore = Math.max(0, Math.min(10, Number(parsed.healthScore.toFixed(1))));
          }
          if (typeof parsed.summary === "string") {
            summary = this.scrub(sanitizeSingleLine(parsed.summary, 1_200)) || null;
          }
          if (Array.isArray(parsed.findings)) {
            for (const item of parsed.findings.slice(0, 15)) {
              if (!item || typeof item !== "object") continue;
              const obj = item as Record<string, unknown>;
              const title = this.scrub(sanitizeSingleLine(typeof obj.title === "string" ? obj.title : "", 200));
              const blindSpot = this.scrub(sanitizeSingleLine(typeof obj.blindSpot === "string" ? obj.blindSpot : "", 1_200));
              const minimalImprovement = this.scrub(
                sanitizeSingleLine(typeof obj.minimalImprovement === "string" ? obj.minimalImprovement : "", 1_200),
              );
              if (!title && !blindSpot) continue;
              const rawRefs = Array.isArray(obj.evidenceRefs) ? obj.evidenceRefs : [];
              const evidenceRefs = Array.from(
                new Set(
                  rawRefs
                    .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
                    .map((r) => this.scrub(sanitizeSingleLine(r, 140)))
                    .filter(Boolean),
                ),
              ).slice(0, 12);
              const suggestedArea = typeof obj.suggestedArea === "string"
                ? (sanitizeSingleLine(obj.suggestedArea, 40) || undefined)
                : undefined;
              findings.push({
                title: title || "审计发现",
                blindSpot: blindSpot || title,
                minimalImprovement: minimalImprovement || "补充根因修复与回归测试",
                evidenceRefs,
                ...(suggestedArea ? { suggestedArea } : {}),
              });
            }
          }
          if (Array.isArray(parsed.decisionPointCandidates)) {
            const sessionCache = new Map<string, boolean>();
            for (const item of parsed.decisionPointCandidates.slice(0, 10)) {
              if (!item || typeof item !== "object") continue;
              const obj = item as Record<string, unknown>;
              const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
              const messageId = typeof obj.messageId === "string" ? obj.messageId.trim() : "";
              if (!sessionId || !messageId) continue;
              if (this.isSessionExcluded(sessionId, sessionCache) || this.isMessageExcluded(messageId, sessionCache)) {
                continue;
              }
              const msg = this.db.getMessage(messageId);
              if (!msg || msg.sessionId !== sessionId || msg.role !== "assistant") continue;
              const rubricObj = obj.rubric && typeof obj.rubric === "object" ? (obj.rubric as Record<string, unknown>) : {};
              const expectation = this.scrub(
                sanitizeSingleLine(typeof rubricObj.expectation === "string" ? rubricObj.expectation : "", 600),
              );
              if (!expectation) continue;
              const behaviorId = typeof rubricObj.behaviorId === "string"
                ? (sanitizeSingleLine(rubricObj.behaviorId, 48) || undefined)
                : undefined;
              const mustDo = Array.isArray(rubricObj.mustDo)
                ? rubricObj.mustDo
                    .filter((v): v is string => typeof v === "string")
                    .map((v) => this.scrub(sanitizeSingleLine(v, 240)))
                    .filter(Boolean)
                    .slice(0, 6)
                : undefined;
              const mustAvoid = Array.isArray(rubricObj.mustAvoid)
                ? rubricObj.mustAvoid
                    .filter((v): v is string => typeof v === "string")
                    .map((v) => this.scrub(sanitizeSingleLine(v, 240)))
                    .filter(Boolean)
                    .slice(0, 6)
                : undefined;
              decisionPointCandidates.push({
                sessionId,
                messageId,
                traceId: typeof obj.traceId === "string" ? obj.traceId.trim() || null : null,
                title: typeof obj.title === "string" ? (this.scrub(sanitizeSingleLine(obj.title, 140)) || undefined) : undefined,
                rubric: {
                  ...(behaviorId ? { behaviorId } : {}),
                  expectation,
                  ...(mustDo && mustDo.length > 0 ? { mustDo } : {}),
                  ...(mustAvoid && mustAvoid.length > 0 ? { mustAvoid } : {}),
                },
              });
            }
          }
          if (Array.isArray(parsed.evolutionProposals)) {
            for (const item of parsed.evolutionProposals.slice(0, 5)) {
              if (!item || typeof item !== "object") continue;
              const obj = item as Record<string, unknown>;
              const title = this.scrub(sanitizeSingleLine(typeof obj.title === "string" ? obj.title : "", 120));
              const propSummary = this.scrub(sanitizeSingleLine(typeof obj.summary === "string" ? obj.summary : "", 400));
              const rationale = this.scrub(sanitizeSingleLine(typeof obj.rationale === "string" ? obj.rationale : "", 600));
              const rawRefs = Array.isArray(obj.evidenceRefs) ? obj.evidenceRefs : [];
              const evidenceRefs = Array.from(
                new Set(
                  rawRefs
                    .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
                    .map((r) => this.scrub(sanitizeSingleLine(r, 140)))
                    .filter(Boolean),
                ),
              );
              if (!title || evidenceRefs.length === 0) continue;
              const rawCat = typeof obj.category === "string" ? (obj.category as DreamProposalCategory) : "agent_code_fix";
              const category: DreamProposalCategory = VALID_PROPOSAL_CATEGORIES.has(rawCat) ? rawCat : "agent_code_fix";
              const rawFiles = Array.isArray(obj.suggestedFiles) ? obj.suggestedFiles : [];
              const suggestedFiles = Array.from(
                new Set(
                  rawFiles
                    .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
                    .map((f) => f.trim().replace(/\\/g, "/").replace(/^\/+/, ""))
                    .filter((f) => {
                      if (!this.isAllowedSourceFile("backend", f)) return false;
                      if (f.startsWith("assistant/src/kernel/")) return false;
                      if (!this.repoRoot) return true;
                      return fs.existsSync(path.resolve(this.repoRoot, f));
                    }),
                ),
              ).slice(0, 8);
              evolutionProposals.push({
                ...causeMetadata(obj),
                title,
                category,
                summary: propSummary || title,
                rationale: rationale || propSummary || title,
                evidenceRefs,
                suggestedFiles,
              });
            }
          }
        }
      } catch (err) {
        // Malformed <audit_json> still preserves human-readable Markdown report.
        void err;
      }
    }

    if (!summary && markdownOnly && !truncated) {
      const firstMeaningful = markdownOnly
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length > 15 && !l.startsWith("#") && !l.startsWith("|") && !l.startsWith("---"));
      if (firstMeaningful) {
        summary = this.scrub(sanitizeSingleLine(firstMeaningful, 360));
      }
    }

    return {
      markdownReport: markdownOnly ? this.scrub(markdownOnly) : null,
      summary,
      healthScore,
      findings,
      decisionPointCandidates,
      evolutionProposals,
    };
  }

  public async runAudit(input: DreamingAuditRunInput): Promise<DreamingAuditResult> {
    const empty = (error?: string): DreamingAuditResult => ({
      ok: false,
      markdownReport: null,
      summary: null,
      healthScore: null,
      findings: [],
      decisionPointCandidates: [],
      evolutionProposals: [],
      stepsUsed: 0,
      toolCallsUsed: 0,
      ...(error ? { error } : {}),
    });

    if (!this.gateway) return empty("gateway_unavailable");
    const slot = this.gateway.getSlotInfo("companion");
    if (slot.isMock || slot.channelDataScope === "public_only") {
      return empty(slot.isMock ? "mock_provider" : "public_only_scope");
    }
    const budget = this.gateway.getBudgetSummary();
    if ((!budget.unlimited && budget.remainingUsd <= 0) || (!budget.researchPool.unlimited && budget.researchPool.remainingUsd <= 0)) {
      return empty("budget_exhausted");
    }

    const safeHours = Math.max(1, Math.min(24 * 7, Math.trunc(input.windowHours)));
    const windowEndIso = input.nowDate.toISOString();
    const windowStartIso = new Date(input.nowDate.getTime() - safeHours * 3_600_000).toISOString();
    const primary = this.db.getOrCreatePrimaryBotSession();
    const activeTrace = getCurrentTraceContext();

    const precomputedHint = [
      `请对过去 ${safeHours} 小时（${formatLocalTimestamp(new Date(windowStartIso))} 至 ${formatLocalTimestamp(new Date(windowEndIso))}，左闭右开）执行独立只读反思审计。`,
      `当前仓库 HEAD：${input.headSha ?? "unknown"}。`,
      input.painPoints && input.painPoints.length > 0
        ? `Dreaming 预检已观测到 ${input.painPoints.length} 类异常聚类，请结合全量 SQLite/Trace/消息/Git/源码独立核实，不要局限于预检摘要。`
        : "请先并行调用 audit_metrics_summary、audit_list_turns 与 audit_git_timeline 展开全量取证，再针对关键 trace 与源码做深度核验。",
      "完成后请输出完整的中文 Markdown 审计报告，并在末尾附上严格合法的 <audit_json>...</audit_json> 块。",
    ].join("\n");

    const items: ModelConversationItem[] = [
      { type: "message", role: "user", content: precomputedHint, dataClass: "personal" },
    ];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let stepsUsed = 0;
    let toolCallsUsed = 0;
    let finalText = "";
    let finalFinishReason: string | undefined;

    try {
      for (let step = 0; step < this.maxSteps; step += 1) {
        if (controller.signal.aborted) {
          return { ...empty("timeout"), stepsUsed, toolCallsUsed };
        }
        stepsUsed = step + 1;
        let stepText = "";
        let stepFinishReason: string | undefined;
        const collectedCalls = new Map<string, ModelToolCall>();

        const plainMessages: ModelInputMessage[] = items
          .filter((i): i is Extract<ModelConversationItem, { type: "message" }> => i.type === "message")
          .map(({ role, content, dataClass }) => ({ role, content, dataClass }));

        for await (const chunk of this.gateway.streamModel({
          sessionId: primary.id,
          roleSlot: "companion",
          taskKind: "other",
          pool: "background_research",
          traceId: activeTrace?.traceId,
          spanId: activeTrace?.spanId,
          stepIndex: step + 1,
          instructions: AUDITOR_SYSTEM_PROMPT,
          messages: plainMessages,
          items,
          currentTurnItemStart: 0,
          tools: AUDIT_TOOL_DESCRIPTORS,
          parallelToolCalls: true,
          maxOutputTokens: this.maxOutputTokens,
          allowRestrictedModelEgress: false,
          signal: controller.signal,
          metadata: { cacheLane: "dreaming_agentic_audit" },
          queryPreview: `dreaming_agentic_audit:step_${step + 1}`,
        })) {
          if (chunk.type === "delta") stepText += chunk.text;
          else if (chunk.type === "tool_call") {
            collectedCalls.set(chunk.call.callId, chunk.call);
          } else if (chunk.type === "completed") {
            stepText = chunk.text || stepText;
            stepFinishReason = chunk.finishReason;
            if (Array.isArray(chunk.toolCalls)) {
              for (const c of chunk.toolCalls) {
                collectedCalls.set(c.callId, c);
              }
            }
          }
        }

        const pendingCalls = Array.from(collectedCalls.values());
        if (pendingCalls.length === 0) {
          finalText = stepText;
          finalFinishReason = stepFinishReason;
          break;
        }

        if (stepText.trim()) {
          items.push({ type: "message", role: "assistant", content: stepText, dataClass: "personal" });
        }
        for (const call of pendingCalls) {
          items.push({ type: "function_call", ...call, dataClass: "personal" });
        }
        for (const call of pendingCalls) {
          toolCallsUsed += 1;
          const output = this.executeToolCall(call, windowStartIso, windowEndIso);
          items.push({
            type: "function_call_output",
            callId: call.callId,
            output,
            dataClass: "personal",
          });
        }

        // On penultimate step, instruct the model to synthesize its final report without calling more tools
        // while keeping `tools` identical to preserve Prompt Cache prefix!
        if (step === this.maxSteps - 2) {
          items.push({
            type: "message",
            role: "user",
            content: "工具调研预算即将用尽，下一步请不要再调用工具，直接基于已获取的全部一手证据输出最终中文 Markdown 反思报告与 <audit_json>...</audit_json>。",
            dataClass: "personal",
          });
        }
      }

      const reportTruncated = isTruncatedFinishReason(finalFinishReason);
      const reportTruncationReason = reportTruncated ? normalizeFinishReason(finalFinishReason) : undefined;
      let parsed = this.parseAuditOutput(finalText, reportTruncated);
      const looksLikeTruncatedJson = reportTruncated
        && (!parsed.markdownReport || parsed.markdownReport.trimStart().startsWith("{"));
      if (looksLikeTruncatedJson || (!parsed.markdownReport && parsed.findings.length === 0)) {
        return {
          ...empty(reportTruncated ? "truncated_empty" : "empty_output"),
          stepsUsed,
          toolCallsUsed,
          truncated: reportTruncated,
          ...(reportTruncated
            ? {
                reportTruncated: true,
                ...(reportTruncationReason ? { reportTruncationReason } : {}),
              }
            : {}),
        };
      }

      // If the model produced a rich Markdown audit report but ran out of output tokens before
      // emitting `<audit_json>...</audit_json>` (or omitted it), run ONE cached follow-up turn
      // solely to emit the compact structured JSON block (preserving instructions+tools prefix!).
      // Keep original prose truncation fact separate from structured recovery state because
      // `parsed.markdownReport` still comes from the initial response.
      let structuredRecovered = false;
      let structuredRecoveryFailed = false;
      let structuredExtractionTruncated = false;
      let structuredExtractionTruncationReason: string | undefined;
      if (
        parsed.markdownReport
        && parsed.markdownReport.length >= 120
        && parsed.findings.length === 0
        && parsed.evolutionProposals.length === 0
        && parsed.healthScore === null
        && !controller.signal.aborted
      ) {
        stepsUsed += 1;
        const extractItems: ModelConversationItem[] = [
          ...items,
          { type: "message", role: "assistant", content: parsed.markdownReport, dataClass: "personal" },
          {
            type: "message",
            role: "user",
            content: [
              "上述中文审计报告已完成。请不要重复输出 Markdown 正文，也不要再调用工具；",
              "请仅输出严格合法的 `<audit_json>...</audit_json>` JSON 块（包含 healthScore、summary、findings、decisionPointCandidates、evolutionProposals）。",
              "注意：`evolutionProposals` 只保留当前 HEAD 尚未修复且属于后端仓库（`assistant/src/...`）的最高 ROI 项（0~5 条）；`decisionPointCandidates` 必须使用前述工具返回的真实 `sessionId` 和助手 `messageId`。",
            ].join("\n"),
            dataClass: "personal",
          },
        ];
        const extractMessages: ModelInputMessage[] = extractItems
          .filter((i): i is Extract<ModelConversationItem, { type: "message" }> => i.type === "message")
          .map(({ role, content, dataClass }) => ({ role, content, dataClass }));

        let extractText = "";
        let extractFinishReason: string | undefined;
        try {
          for await (const chunk of this.gateway.streamModel({
            sessionId: primary.id,
            roleSlot: "companion",
            taskKind: "other",
            pool: "background_research",
            traceId: activeTrace?.traceId,
            spanId: activeTrace?.spanId,
            stepIndex: stepsUsed,
            instructions: AUDITOR_SYSTEM_PROMPT,
            messages: extractMessages,
            items: extractItems,
            currentTurnItemStart: 0,
            tools: AUDIT_TOOL_DESCRIPTORS,
            parallelToolCalls: true,
            maxOutputTokens: Math.min(this.maxOutputTokens, 8_192),
            allowRestrictedModelEgress: false,
            signal: controller.signal,
            metadata: { cacheLane: "dreaming_agentic_audit" },
            queryPreview: "dreaming_agentic_audit:extract_json",
          })) {
            if (chunk.type === "delta") extractText += chunk.text;
            else if (chunk.type === "completed") {
              extractText = chunk.text || extractText;
              extractFinishReason = chunk.finishReason;
            }
          }
          const extractWasTruncated = isTruncatedFinishReason(extractFinishReason);
          if (extractWasTruncated) {
            structuredExtractionTruncated = true;
            structuredExtractionTruncationReason = normalizeFinishReason(extractFinishReason);
          }
          const wrappedExtract = /<audit_json>/i.test(extractText)
            ? extractText
            : `<audit_json>\n${extractText}\n</audit_json>`;
          const extracted = this.parseAuditOutput(wrappedExtract, extractWasTruncated);
          if (
            extracted.healthScore !== null
            || extracted.findings.length > 0
            || extracted.evolutionProposals.length > 0
            || extracted.decisionPointCandidates.length > 0
          ) {
            parsed = {
              markdownReport: parsed.markdownReport,
              summary: extracted.summary ?? parsed.summary,
              healthScore: extracted.healthScore ?? parsed.healthScore,
              findings: extracted.findings,
              decisionPointCandidates: extracted.decisionPointCandidates,
              evolutionProposals: extracted.evolutionProposals,
            };
            structuredRecovered = true;
          } else {
            structuredRecoveryFailed = true;
          }
        } catch (extractErr) {
          // Fail-open: preserve the completed Markdown report even if JSON follow-up fails.
          void extractErr;
          structuredRecoveryFailed = true;
        }
      }

      const truncated = reportTruncated || structuredExtractionTruncated;
      return {
        ok: true,
        markdownReport: parsed.markdownReport,
        summary: parsed.summary,
        healthScore: parsed.healthScore,
        findings: parsed.findings,
        decisionPointCandidates: parsed.decisionPointCandidates,
        evolutionProposals: parsed.evolutionProposals,
        stepsUsed,
        toolCallsUsed,
        ...(truncated ? { truncated: true } : {}),
        ...(reportTruncated ? { reportTruncated: true } : {}),
        ...(reportTruncationReason ? { reportTruncationReason } : {}),
        ...(structuredRecovered ? { structuredRecovered: true } : {}),
        ...(structuredRecoveryFailed ? { structuredRecoveryFailed: true } : {}),
        ...(structuredExtractionTruncated ? { structuredExtractionTruncated: true } : {}),
        ...(structuredExtractionTruncationReason ? { structuredExtractionTruncationReason } : {}),
      };
    } catch (err) {
      return {
        ...empty(this.scrub(err instanceof Error ? err.message : String(err), 240)),
        stepsUsed,
        toolCallsUsed,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
