import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern, resolveEffectiveDataClass, toStoredDataClass, type KernelGateway } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity, type ToolHandler } from "../../kernel/tool_gateway.ts";
import type {
  ChannelDataScope, DataClass, DeliveryFeedbackRecord, MessageRecord, SessionRecord, StoredDataClass, WorkAttemptRecord,
} from "../../types.ts";
import { isTruncatedFinishReason } from "../model_wire/conversation.ts";
import { MarkdownVault } from "../cognition/markdown_vault.ts";
import { resolveAuthorizedSourceContext } from "../execution/work_sources.ts";
import type { WorkSessionManager } from "../execution/work_sessions.ts";
import type { ArtifactRecord, WorkTaskSpec } from "../execution/work_contracts.ts";
import { redactSecretString } from "../observability/redaction.ts";
import type { TraceQueryService, TraceRunRow, TraceSpanRow, TraceTimelineResult } from "../observability/trace_queries.ts";

export type WorkDistillationErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "A06_VISIBILITY_DENIED"
  | "V05_RESTRICTED_DENIED"
  | "PUBLIC_ONLY_DENIED";

export class WorkDistillationAccessError extends Error {
  public readonly code: WorkDistillationErrorCode;
  public readonly httpStatus: 400 | 403 | 404;

  constructor(code: WorkDistillationErrorCode, message: string, httpStatus?: 400 | 403 | 404) {
    super(message);
    this.name = "WorkDistillationAccessError";
    this.code = code;
    this.httpStatus = httpStatus ?? (code === "NOT_FOUND" ? 404 : code === "INVALID_INPUT" ? 400 : 403);
  }
}

export interface WorkDistillationDeps {
  db: KernelDatabase;
  workSessions: Pick<WorkSessionManager, "listArtifacts">;
  traceQueries?: TraceQueryService;
  gateway?: KernelGateway;
}

export interface WorkDistillationParams {
  workSessionId?: string;
  traceId?: string;
  sinceHours?: number;
  focusQuestion?: string;
  callerSessionId?: string;
  callerScope?: ChannelDataScope;
  allowRestricted?: boolean;
}

export interface WorkDistillationResult {
  title: string;
  summary: string;
  keyDecisions: string[];
  pitfallsAndFixes: string[];
  conceptsToLearn: string[];
  changedFiles: string[];
  evidenceRefs: string[];
  markdown: string;
  dataClass?: StoredDataClass;
  polishedByModel?: boolean;
}

interface ParsedSpecSlice {
  sourceKind?: WorkTaskSpec["sourceKind"];
  sourceMessageIds?: string[];
  goal: string;
  parentSessionId: string | null;
  executor: string | null;
  acpAgentId: string | null;
  worktreePath: string | null;
  branch: string | null;
  changedFiles: string[];
  diffSummary: string | null;
  handoffFromWorkSessionId: string | null;
  handoffSourceTitle: string | null;
  handoffChangedFiles: string[];
  confirmedNotes: string[];
  confirmedAnswers: Record<string, string>;
  pauseReason: string | null;
  projectId: string | null;
  taskKind: string | null;
  domain: string | null;
}

interface AssembledWorkEvidence {
  session: SessionRecord;
  spec: ParsedSpecSlice;
  sourceUserMessages: MessageRecord[];
  workerMessages: MessageRecord[];
  attempts: WorkAttemptRecord[];
  artifacts: ArtifactRecord[];
  feedback: DeliveryFeedbackRecord[];
  timelines: TraceTimelineResult[];
  hasRestricted: boolean;
  dataClasses: DataClass[];
}

const DEFAULT_SINCE_HOURS = 24;
const MAX_SINCE_HOURS = 168;
const MAX_WINDOW_SESSIONS = 5;
const MAX_ARTIFACTS_PER_SESSION = 6;
const MAX_ARTIFACT_EXCERPT_CHARS = 1200;
const MAX_DIFF_EXCERPT_CHARS = 1200;
const MAX_GATEWAY_PROMPT_CHARS = 5800;

function sanitizeDistillText(raw: string | null | undefined, maxChars = 1200): string {
  const input = typeof raw === "string" ? raw : "";
  if (!input.trim()) return "";
  let clean = redactSecretString(input).value;
  if (detectInlineSecretPattern([clean]) || classifyLocalSensitivity(clean).level === "secret") {
    clean = clean
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED:PRIVATE_KEY]")
      .replace(/\bsk-(?:proj-|ant-|or-v1-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED:API_KEY]")
      .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED:GH_TOKEN]")
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:AWS_KEY]")
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED:TOKEN]")
      .replace(/(?:密码|口令|\bpassword|\bpasscode)\s*[:：=]\s*[\x21-\x7e]{6,}/gi, "[REDACTED:PASSWORD]");
    if (detectInlineSecretPattern([clean]) || classifyLocalSensitivity(clean).level === "secret") {
      // Line-level fallback so one unpatternable secret never leaks while preserving surrounding safe context.
      clean = clean
        .split(/\r?\n/)
        .map((line) => (detectInlineSecretPattern([line]) || classifyLocalSensitivity(line).level === "secret"
          ? "[REDACTED:SECRET]"
          : line))
        .join("\n");
    }
    if (detectInlineSecretPattern([clean]) || classifyLocalSensitivity(clean).level === "secret") {
      return "[REDACTED:SECRET]";
    }
  }
  const trimmed = clean.trim();
  return trimmed.length > maxChars ? `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…` : trimmed;
}

function sanitizeLine(raw: string | null | undefined, maxChars = 240): string {
  const text = sanitizeDistillText(raw, maxChars + 40).replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!text) return "";
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…` : text;
}

function parseSpec(raw: string | null): ParsedSpecSlice {
  const empty: ParsedSpecSlice = {
    goal: "",
    parentSessionId: null,
    executor: null,
    acpAgentId: null,
    worktreePath: null,
    branch: null,
    changedFiles: [],
    diffSummary: null,
    handoffFromWorkSessionId: null,
    handoffSourceTitle: null,
    handoffChangedFiles: [],
    confirmedNotes: [],
    confirmedAnswers: {},
    pauseReason: null,
    projectId: null,
    taskKind: null,
    domain: null,
  };
  if (!raw) return empty;
  try {
    const p = JSON.parse(raw) as Partial<WorkTaskSpec> & { branch?: unknown };
    const handoffCtx = p.handoffContext && typeof p.handoffContext === "object" ? p.handoffContext : null;
    const rawBranch = typeof p.worktreeBranch === "string" && p.worktreeBranch.trim()
      ? p.worktreeBranch.trim()
      : typeof p.branch === "string" && p.branch.trim()
        ? p.branch.trim()
        : null;
    return {
      sourceKind: p.sourceKind,
      sourceMessageIds: Array.isArray(p.sourceMessageIds) ? p.sourceMessageIds.filter((id) => typeof id === "string") : undefined,
      goal: typeof p.goal === "string" ? p.goal.trim() : "",
      parentSessionId: typeof p.parentSessionId === "string" && p.parentSessionId.trim() ? p.parentSessionId.trim() : null,
      executor: typeof p.executor === "string" && p.executor.trim() ? p.executor.trim() : null,
      acpAgentId: typeof p.acpAgentId === "string" && p.acpAgentId.trim() ? p.acpAgentId.trim() : null,
      worktreePath: typeof p.worktreePath === "string" && p.worktreePath.trim() ? p.worktreePath.trim() : null,
      branch: rawBranch,
      changedFiles: Array.isArray(p.changedFiles)
        ? p.changedFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0).map((f) => f.trim())
        : [],
      diffSummary: typeof p.diffSummary === "string" && p.diffSummary.trim() ? p.diffSummary.trim() : null,
      handoffFromWorkSessionId: typeof p.handoffFromWorkSessionId === "string" && p.handoffFromWorkSessionId.trim()
        ? p.handoffFromWorkSessionId.trim()
        : null,
      handoffSourceTitle: handoffCtx && typeof handoffCtx.sourceTitle === "string" && handoffCtx.sourceTitle.trim()
        ? handoffCtx.sourceTitle.trim()
        : null,
      handoffChangedFiles: handoffCtx && Array.isArray(handoffCtx.changedFiles)
        ? handoffCtx.changedFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0).map((f) => f.trim())
        : [],
      confirmedNotes: Array.isArray(p.confirmedNotes)
        ? p.confirmedNotes.filter((n): n is string => typeof n === "string" && n.trim().length > 0).map((n) => n.trim())
        : [],
      confirmedAnswers: p.confirmedAnswers && typeof p.confirmedAnswers === "object" && !Array.isArray(p.confirmedAnswers)
        ? Object.fromEntries(
            Object.entries(p.confirmedAnswers as Record<string, unknown>)
              .filter(([, v]) => typeof v === "string" && v.trim().length > 0)
              .map(([k, v]) => [k, String(v).trim()]),
          )
        : {},
      pauseReason: typeof p.pauseReason === "string" && p.pauseReason.trim() ? p.pauseReason.trim() : null,
      projectId: typeof p.projectId === "string" && p.projectId.trim() ? p.projectId.trim() : null,
      taskKind: typeof p.taskKind === "string" && p.taskKind.trim() ? p.taskKind.trim() : null,
      domain: typeof p.domain === "string" && p.domain.trim() ? p.domain.trim() : null,
    };
  } catch {
    // Malformed taskSpecJson falls back to empty metadata without crashing distillation.
    return empty;
  }
}

function parseBriefObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const p = JSON.parse(raw);
    return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
  } catch {
    // Ignore malformed attempt brief JSON.
    return {};
  }
}

function dedupeStrings(items: readonly string[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function extractConceptsFromEvidence(params: {
  changedFiles: readonly string[];
  specs: readonly ParsedSpecSlice[];
  timelines: readonly TraceTimelineResult[];
  artifacts: readonly ArtifactRecord[];
  focusQuestion?: string;
}): string[] {
  const concepts: string[] = [];

  const fileAreas = new Set<string>();
  for (const file of params.changedFiles) {
    const norm = file.replaceAll("\\", "/").toLowerCase();
    if (norm.includes("/kernel/")) fileAreas.add("内核安全与数据边界（kernel/）");
    if (norm.includes("/orchestration/")) fileAreas.add("L3 编排层与状态机（agent/orchestration/）");
    if (norm.includes("/cognition/")) fileAreas.add("认知记忆与 Markdown Vault 索引（agent/cognition/）");
    if (norm.includes("/observability/")) fileAreas.add("全链路可观测性与 6-Hop Trace（agent/observability/）");
    if (norm.includes("/execution/")) fileAreas.add("后台事务与并发隔离（agent/execution/）");
    if (norm.includes("/core/")) fileAreas.add("上下文拼装、Prompt Cache 与回合循环（agent/core/）");
    if (norm.includes("/server/")) fileAreas.add("本地 HTTP/WS 路由与接口契约（agent/server/）");
    if (norm.includes("/providers/")) fileAreas.add("模型协议适配与退避重试（agent/providers/）");
    if (norm.endsWith(".swift")) fileAreas.add("SwiftUI / macOS 客户端数据模型与通信");
    if (norm.endsWith(".sql")) fileAreas.add("SQLite 迁移与事务一致性");
    if (norm.includes(".test.")) fileAreas.add("自动化回归测试与隔离夹具设计");
  }
  for (const area of fileAreas) concepts.push(area);

  for (const spec of params.specs) {
    if (spec.worktreePath || spec.branch) {
      concepts.push(`Git Worktree 隔离开发流程（分支 ${sanitizeLine(spec.branch ?? "worktree", 60)}）`);
    }
    if (spec.handoffFromWorkSessionId) {
      concepts.push(`跨 Worker 交接上下文与接力协作（来自 ${sanitizeLine(spec.handoffFromWorkSessionId, 60)}）`);
    }
    if (spec.acpAgentId || (spec.executor && spec.executor !== "internal")) {
      concepts.push(`外部 ACP 编码代理调度（executor=${sanitizeLine(spec.acpAgentId ?? spec.executor ?? "acp", 40)}）`);
    }
  }

  const spanKinds = new Set<string>();
  const errorCodes = new Set<string>();
  for (const tl of params.timelines) {
    for (const sp of tl.spans) {
      spanKinds.add(sp.kind);
      if (sp.errorCode) errorCodes.add(sp.errorCode);
    }
  }
  if (spanKinds.has("acp_execute")) concepts.push("ACP JSON-RPC 协议执行与帧录制");
  if (spanKinds.has("tool")) concepts.push("KernelToolGateway 权限与外发策略控制");
  if (errorCodes.size > 0) {
    concepts.push(`故障排查与恢复模式（涉及错误码：${Array.from(errorCodes).slice(0, 3).map((c) => sanitizeLine(c, 50)).join("、")}）`);
  }

  for (const art of params.artifacts) {
    for (const line of art.content.split(/\r?\n/)) {
      const m = /^#{1,3}\s+(.+)$/.exec(line.trim());
      if (m?.[1]) {
        const heading = sanitizeLine(m[1], 80);
        if (heading && heading.length >= 3 && !heading.includes("[REDACTED")) {
          concepts.push(`产物专题：${heading}`);
        }
      }
    }
  }

  if (params.focusQuestion) {
    concepts.unshift(`聚焦问题拆解：${sanitizeLine(params.focusQuestion, 140)}`);
  }

  return dedupeStrings(concepts, 10);
}

function buildMarkdown(params: {
  title: string;
  summary: string;
  focusQuestion?: string;
  metaLines: readonly string[];
  keyDecisions: readonly string[];
  pitfallsAndFixes: readonly string[];
  conceptsToLearn: readonly string[];
  changedFiles: readonly string[];
  evidenceRefs: readonly string[];
  excerpts: ReadonlyArray<{ label: string; content: string }>;
}): string {
  const lines: string[] = [
    `# ${params.title}`,
    "",
    "## 概览",
    params.summary,
    "",
  ];

  if (params.focusQuestion) {
    lines.push(`- 关注问题：${params.focusQuestion}`);
  }
  for (const m of params.metaLines) {
    lines.push(`- ${m}`);
  }
  if (params.focusQuestion || params.metaLines.length > 0) {
    lines.push("");
  }

  lines.push("## 关键决策");
  if (params.keyDecisions.length === 0) {
    lines.push("- （当前证据中未记录显式决策项）");
  } else {
    for (const d of params.keyDecisions) lines.push(`- ${d}`);
  }
  lines.push("");

  lines.push("## 踩坑与修复");
  if (params.pitfallsAndFixes.length === 0) {
    lines.push("- （当前证据中未出现明显异常或返工记录）");
  } else {
    for (const p of params.pitfallsAndFixes) lines.push(`- ${p}`);
  }
  lines.push("");

  lines.push("## 值得学习的知识点");
  if (params.conceptsToLearn.length === 0) {
    lines.push("- （暂无额外提炼知识点）");
  } else {
    for (const c of params.conceptsToLearn) lines.push(`- ${c}`);
  }
  lines.push("");

  lines.push("## 变更文件");
  if (params.changedFiles.length === 0) {
    lines.push("- （无变更文件记录）");
  } else {
    for (const f of params.changedFiles) lines.push(`- \`${f}\``);
  }
  lines.push("");

  lines.push("## 证据锚点");
  if (params.evidenceRefs.length === 0) {
    lines.push("- （无可用证据锚点）");
  } else {
    for (const ref of params.evidenceRefs) lines.push(`- \`${ref}\``);
  }

  if (params.excerpts.length > 0) {
    lines.push("", "## 关键证据摘录");
    for (const ex of params.excerpts.slice(0, 4)) {
      lines.push(`### ${ex.label}`);
      lines.push(ex.content);
      lines.push("");
    }
  }

  return lines.join("\n").trimEnd();
}

/**
 * L3 Work Distillation Service ("工作是工作、学习是学习").
 * Distills completed/paused work sessions, 6-Hop causal trace timelines, or recent time windows
 * into evidence-anchored human learning notes while strictly enforcing:
 * - A06 cross-session / side-chat visibility isolation;
 * - V05 restricted data-class isolation (local-only when explicitly authorized, never sent to cloud models);
 * - `public_only` caller scope filtering;
 * - Inline secret redaction (`redactSecretString` + `detectInlineSecretPattern`).
 */
export class WorkDistillationService {
  private readonly db: KernelDatabase;
  private readonly workSessions: Pick<WorkSessionManager, "listArtifacts">;
  private readonly traceQueries?: TraceQueryService;
  private readonly gateway?: KernelGateway;

  private readonly vault: MarkdownVault;

  constructor(deps: WorkDistillationDeps) {
    this.vault = new MarkdownVault(deps.db.dataDir);
    this.db = deps.db;
    this.workSessions = deps.workSessions;
    this.traceQueries = deps.traceQueries;
    this.gateway = deps.gateway;
  }

  private isSideChatSession(session: SessionRecord | null | undefined): boolean {
    if (!session) return false;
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

  private resolveWorkOwnerId(workSession: SessionRecord, spec: ParsedSpecSlice): string | null {
    return workSession.parentSessionId?.trim() || spec.parentSessionId || null;
  }

  private resolveCallerSession(callerSessionId?: string): SessionRecord | null {
    const clean = callerSessionId?.trim();
    if (!clean) return null;
    const caller = this.db.getSession(clean);
    if (!caller) {
      throw new WorkDistillationAccessError(
        "A06_VISIBILITY_DENIED",
        `Caller session "${clean}" not found; refusing cross-session distillation.`,
        403,
      );
    }
    return caller;
  }

  private resolveEffectiveScope(callerScope?: ChannelDataScope): ChannelDataScope {
    if (callerScope === "full_trust" || callerScope === "work_only" || callerScope === "public_only") {
      return callerScope;
    }
    return this.gateway?.getChannelDataScope("companion") ?? "full_trust";
  }

  private checkWorkSessionAccess(
    workSession: SessionRecord,
    spec: ParsedSpecSlice,
    caller: SessionRecord | null,
    scope: ChannelDataScope,
    allowRestricted: boolean,
  ): { allowed: true } | { allowed: false; code: WorkDistillationErrorCode; reason: string } {
    if (scope === "public_only" && workSession.dataClass !== "public") {
      return {
        allowed: false,
        code: "PUBLIC_ONLY_DENIED",
        reason: `public_only caller cannot distill non-public work session "${workSession.id}".`,
      };
    }

    const ownerId = this.resolveWorkOwnerId(workSession, spec);
    const ownerSession = ownerId ? this.db.getSession(ownerId) : null;
    const ownerIsSideChat = this.isSideChatSession(ownerSession);
    const callerIsSideChat = this.isSideChatSession(caller);

    // A06: Private side-chat work sessions are strictly confined to their owning side chat.
    if (ownerIsSideChat) {
      if (!caller || caller.id !== ownerId) {
        return {
          allowed: false,
          code: "A06_VISIBILITY_DENIED",
          reason: `Cross-session distillation denied (A06): private side-chat work session "${workSession.id}" cannot be accessed outside its owning side chat.`,
        };
      }
    } else if (caller) {
      if (callerIsSideChat) {
        if (ownerId !== caller.id) {
          return {
            allowed: false,
            code: "A06_VISIBILITY_DENIED",
            reason: `Cross-session distillation denied (A06): side chat "${caller.id}" cannot distill work session "${workSession.id}".`,
          };
        }
      } else if (caller.kind === "work") {
        const callerSpec = parseSpec(caller.taskSpecJson);
        const callerOwnerId = this.resolveWorkOwnerId(caller, callerSpec);
        const sameOwner = Boolean(callerOwnerId && ownerId && callerOwnerId === ownerId);
        if (workSession.id !== caller.id && !sameOwner) {
          return {
            allowed: false,
            code: "A06_VISIBILITY_DENIED",
            reason: `Cross-session distillation denied (A06): work session "${caller.id}" cannot distill unrelated work session "${workSession.id}".`,
          };
        }
      } else if (ownerId && ownerId !== caller.id) {
        return {
          allowed: false,
          code: "A06_VISIBILITY_DENIED",
          reason: `Cross-session distillation denied (A06): work session "${workSession.id}" belongs to a different parent session.`,
        };
      }
    }

    // V05: Restricted work sessions require explicit allowRestricted authorization.
    if (workSession.dataClass === "restricted" && !allowRestricted) {
      return {
        allowed: false,
        code: "V05_RESTRICTED_DENIED",
        reason: `Restricted work session "${workSession.id}" cannot be distilled without explicit allowRestricted authorization (V05).`,
      };
    }

    return { allowed: true };
  }

  private assertWorkSessionAccess(
    workSession: SessionRecord,
    spec: ParsedSpecSlice,
    caller: SessionRecord | null,
    scope: ChannelDataScope,
    allowRestricted: boolean,
  ): void {
    const check = this.checkWorkSessionAccess(workSession, spec, caller, scope, allowRestricted);
    if (!check.allowed) {
      throw new WorkDistillationAccessError(check.code, check.reason, 403);
    }
  }

  private checkSessionVisibilityForTrace(
    targetSession: SessionRecord,
    caller: SessionRecord | null,
    scope: ChannelDataScope,
    allowRestricted: boolean,
  ): { allowed: true } | { allowed: false; code: WorkDistillationErrorCode; reason: string } {
    if (targetSession.kind === "work") {
      return this.checkWorkSessionAccess(targetSession, parseSpec(targetSession.taskSpecJson), caller, scope, allowRestricted);
    }
    if (scope === "public_only" && targetSession.dataClass !== "public") {
      return {
        allowed: false,
        code: "PUBLIC_ONLY_DENIED",
        reason: `public_only caller cannot distill non-public session "${targetSession.id}".`,
      };
    }
    const targetIsSideChat = this.isSideChatSession(targetSession);
    if (targetIsSideChat && (!caller || caller.id !== targetSession.id)) {
      return {
        allowed: false,
        code: "A06_VISIBILITY_DENIED",
        reason: `Cross-session distillation denied (A06): private side-chat trace for "${targetSession.id}" cannot be accessed from another session.`,
      };
    }
    if (caller && caller.id !== targetSession.id) {
      return {
        allowed: false,
        code: "A06_VISIBILITY_DENIED",
        reason: `Cross-session distillation denied (A06): trace belongs to session "${targetSession.id}", not caller "${caller.id}".`,
      };
    }
    if (targetSession.dataClass === "restricted" && !allowRestricted) {
      return {
        allowed: false,
        code: "V05_RESTRICTED_DENIED",
        reason: `Restricted trace session "${targetSession.id}" cannot be distilled without explicit allowRestricted authorization (V05).`,
      };
    }
    return { allowed: true };
  }

  private checkTraceTimelineAccess(
    timeline: TraceTimelineResult,
    caller: SessionRecord | null,
    scope: ChannelDataScope,
    allowRestricted: boolean,
  ): { allowed: true; hasRestricted: boolean } | { allowed: false; code: WorkDistillationErrorCode; reason: string } {
    let hasRestricted = false;
    const checkedSessionIds = new Set<string>();

    const verifySessionRef = (sessionId: string | null | undefined, requiredLabel: string) => {
      const clean = sessionId?.trim();
      if (!clean || checkedSessionIds.has(clean)) return null;
      checkedSessionIds.add(clean);
      const sess = this.db.getSession(clean);
      if (!sess) {
        if (caller) {
          return {
            allowed: false as const,
            code: "A06_VISIBILITY_DENIED" as const,
            reason: `Cross-session distillation denied (A06): ${requiredLabel} "${clean}" is not accessible to caller "${caller.id}".`,
          };
        }
        return null;
      }
      if (sess.dataClass === "restricted") hasRestricted = true;
      const check = this.checkSessionVisibilityForTrace(sess, caller, scope, allowRestricted);
      return check.allowed ? null : check;
    };

    const taskCheck = verifySessionRef(timeline.run.taskId, "trace task");
    if (taskCheck) return taskCheck;

    const sessCheck = verifySessionRef(timeline.run.sessionId, "trace session");
    if (sessCheck) return sessCheck;

    for (const span of timeline.spans) {
      const spanTaskCheck = verifySessionRef(span.taskId, "span task");
      if (spanTaskCheck) return spanTaskCheck;
      const spanSessCheck = verifySessionRef(span.sessionId, "span session");
      if (spanSessCheck) return spanSessCheck;
    }

    if (checkedSessionIds.size === 0 && caller && this.isSideChatSession(caller)) {
      return {
        allowed: false,
        code: "A06_VISIBILITY_DENIED",
        reason: `Cross-session distillation denied (A06): side chat "${caller.id}" cannot distill unbound trace "${timeline.run.traceId}".`,
      };
    }

    if (timeline.run.messageId) {
      const msg = this.db.getMessage(timeline.run.messageId);
      if (msg) {
        const msgOwnerCheck = verifySessionRef(msg.sessionId, "trace message session");
        if (msgOwnerCheck) return msgOwnerCheck;
        if (scope === "public_only" && msg.dataClass !== "public") {
          return {
            allowed: false,
            code: "PUBLIC_ONLY_DENIED",
            reason: `public_only caller cannot distill trace "${timeline.run.traceId}" containing non-public message.`,
          };
        }
        if (msg.dataClass === "restricted") {
          hasRestricted = true;
          if (!allowRestricted) {
            return {
              allowed: false,
              code: "V05_RESTRICTED_DENIED",
              reason: `Restricted trace message in "${timeline.run.traceId}" cannot be distilled without explicit allowRestricted authorization (V05).`,
            };
          }
        }
      }
    }

    for (const blob of timeline.blobs) {
      if (scope === "public_only" && blob.dataClass !== "public") {
        return {
          allowed: false,
          code: "PUBLIC_ONLY_DENIED",
          reason: `public_only caller cannot distill trace "${timeline.run.traceId}" containing non-public data.`,
        };
      }
      if (blob.dataClass === "restricted") {
        hasRestricted = true;
        if (!allowRestricted) {
          return {
            allowed: false,
            code: "V05_RESTRICTED_DENIED",
            reason: `Restricted trace payload in "${timeline.run.traceId}" cannot be distilled without explicit allowRestricted authorization (V05).`,
          };
        }
      }
    }

    if (scope === "public_only" && checkedSessionIds.size === 0 && timeline.blobs.length === 0) {
      return {
        allowed: false,
        code: "PUBLIC_ONLY_DENIED",
        reason: `public_only caller cannot distill trace "${timeline.run.traceId}" with unverified data classification.`,
      };
    }

    return { allowed: true, hasRestricted };
  }

  private isRecordDataClassAllowed(
    dataClass: StoredDataClass,
    scope: ChannelDataScope,
    allowRestricted: boolean,
  ): boolean {
    if (scope === "public_only") return dataClass === "public";
    if (dataClass === "restricted") return allowRestricted;
    return true;
  }

  private findSourceUserMessage(
    workSession: SessionRecord,
    ownerId: string | null,
    scope: ChannelDataScope,
    allowRestricted: boolean,
  ): MessageRecord | null {
    if (!ownerId) return null;
    const messages = this.db.listMessages(ownerId).filter((m) =>
      m.role === "user" && m.status === "committed" && !m.metadata.superseded
      && !m.metadata.systemContinuation && this.isRecordDataClassAllowed(m.dataClass, scope, allowRestricted));
    return messages.findLast((m) => m.createdAt <= workSession.createdAt) ?? messages[0] ?? null;
  }

  private assembleWorkSessionEvidence(
    workSession: SessionRecord,
    caller: SessionRecord | null,
    scope: ChannelDataScope,
    allowRestricted: boolean,
    explicitTraceId?: string,
  ): AssembledWorkEvidence {
    const spec = parseSpec(workSession.taskSpecJson);
    const ownerId = this.resolveWorkOwnerId(workSession, spec);
    let hasRestricted = workSession.dataClass === "restricted";
    const dataClasses: DataClass[] = [workSession.dataClass];

    const legacySource = spec.sourceKind === undefined && spec.sourceMessageIds === undefined
      ? this.findSourceUserMessage(workSession, ownerId, scope, allowRestricted) : null;
    const ids = spec.sourceMessageIds ?? (legacySource ? [legacySource.id] : []);
    const sourceUserMessages = resolveAuthorizedSourceContext(this.db, this.vault, {
      parentSessionId: ownerId, sourceMessageIds: ids, callerScope: scope, external: false, allowRestricted,
    });
    for (const sourceUserMessage of sourceUserMessages) {
      dataClasses.push(sourceUserMessage.dataClass);
      if (sourceUserMessage.dataClass === "restricted") hasRestricted = true;
    }

    const workerMessages = this.db.listMessages(workSession.id).filter((m) => {
      if (m.status !== "committed" && m.status !== "interrupted") return false;
      if (m.metadata.superseded === true) return false;
      if (!this.isRecordDataClassAllowed(m.dataClass, scope, allowRestricted)) return false;
      dataClasses.push(m.dataClass);
      if (m.dataClass === "restricted") hasRestricted = true;
      return true;
    });

    const attempts = this.db.listWorkAttempts(workSession.id, 12);
    const artifacts = this.workSessions.listArtifacts(workSession.id)
      .filter((a) => this.isRecordDataClassAllowed(a.dataClass, scope, allowRestricted))
      .slice(0, MAX_ARTIFACTS_PER_SESSION);
    for (const art of artifacts) {
      dataClasses.push(art.dataClass);
      if (art.dataClass === "restricted") hasRestricted = true;
    }

    const feedback = this.db.listDeliveryFeedback({ taskId: workSession.id }, 50);

    const timelines: TraceTimelineResult[] = [];
    const seenTraceIds = new Set<string>();
    const addTimelineIfAllowed = (tid: string) => {
      if (!this.traceQueries || seenTraceIds.has(tid)) return;
      const tl = this.traceQueries.getTimeline(tid, { depth: 1, maxSpans: 120, includePayloads: false });
      if (!tl) return;
      const access = this.checkTraceTimelineAccess(tl, caller, scope, allowRestricted);
      if (!access.allowed) return;
      seenTraceIds.add(tid);
      if (access.hasRestricted) {
        hasRestricted = true;
        dataClasses.push("restricted");
      }
      timelines.push(tl);
    };

    if (explicitTraceId) {
      addTimelineIfAllowed(explicitTraceId);
    }
    if (this.traceQueries) {
      try {
        const byTask = this.traceQueries.findTraces({ taskId: workSession.id, limit: 5 });
        for (const r of byTask) addTimelineIfAllowed(r.traceId);
        if (timelines.length === 0) {
          const bySess = this.traceQueries.findTraces({ sessionId: workSession.id, limit: 5 });
          for (const r of bySess) addTimelineIfAllowed(r.traceId);
        }
      } catch {
        // Trace lookup is strictly fail-open so distillation works even if trace sidecar is offline.
      }
    }

    return {
      session: workSession,
      spec,
      sourceUserMessages,
      workerMessages,
      attempts,
      artifacts,
      feedback,
      timelines,
      hasRestricted,
      dataClasses,
    };
  }

  private collectChangedFiles(evidences: readonly AssembledWorkEvidence[], extraTimelines: readonly TraceTimelineResult[]): string[] {
    const files: string[] = [];
    const pushFile = (raw: unknown) => {
      if (typeof raw !== "string") return;
      const clean = sanitizeLine(raw, 200);
      if (clean && !clean.includes("[REDACTED")) files.push(clean);
    };

    for (const ev of evidences) {
      for (const f of ev.spec.changedFiles) pushFile(f);
      for (const f of ev.spec.handoffChangedFiles) pushFile(f);
      for (const att of ev.attempts) {
        const brief = parseBriefObject(att.briefJson);
        if (Array.isArray(brief.changedFiles)) {
          for (const f of brief.changedFiles) pushFile(f);
        }
      }
    }

    const allTimelines = [...evidences.flatMap((e) => e.timelines), ...extraTimelines];
    for (const tl of allTimelines) {
      for (const span of tl.spans) {
        pushFile(span.summary.filePath);
        pushFile(span.summary.path);
        if (Array.isArray(span.summary.changedFiles)) {
          for (const f of span.summary.changedFiles) pushFile(f);
        }
      }
    }

    return dedupeStrings(files, 40);
  }

  private synthesizeDeterministic(params: {
    mode: "work_session" | "trace" | "window";
    sinceHours?: number;
    focusQuestion?: string;
    evidences: readonly AssembledWorkEvidence[];
    standaloneTimelines: readonly TraceTimelineResult[];
    standaloneMessages: readonly MessageRecord[];
    dataClass: StoredDataClass;
  }): { result: WorkDistillationResult; metaLines: string[]; excerpts: Array<{ label: string; content: string }> } {
    const focus = params.focusQuestion ? sanitizeLine(params.focusQuestion, 300) : undefined;
    const allTimelines = [...params.evidences.flatMap((e) => e.timelines), ...params.standaloneTimelines];
    const allArtifacts = params.evidences.flatMap((e) => e.artifacts);
    const changedFiles = this.collectChangedFiles(params.evidences, params.standaloneTimelines);

    const keyDecisions: string[] = [];
    const pitfallsAndFixes: string[] = [];
    const evidenceRefs: string[] = [];
    const metaLines: string[] = [];
    const excerpts: Array<{ label: string; content: string }> = [];

    for (const ev of params.evidences) {
      const safeTitle = sanitizeLine(ev.session.title, 100) || ev.session.id;
      evidenceRefs.push(`work:${ev.session.id}`);
      if (ev.spec.handoffFromWorkSessionId) {
        evidenceRefs.push(`handoff:${sanitizeLine(ev.spec.handoffFromWorkSessionId, 80)}`);
      }
      for (const sourceUserMessage of ev.sourceUserMessages) {
        evidenceRefs.push(`message:${sourceUserMessage.id}`);
        const reqSnippet = sanitizeDistillText(sourceUserMessage.content, 400);
        if (reqSnippet) {
          excerpts.push({ label: `源请求 (${sourceUserMessage.id})`, content: reqSnippet });
        }
      }

      const workMeta = [
        `Work Session: \`${ev.session.id}\` (${safeTitle}, status=${ev.session.status})`,
        ...(ev.spec.executor || ev.spec.acpAgentId ? [`Executor: \`${sanitizeLine(ev.spec.acpAgentId ?? ev.spec.executor ?? "", 60)}\``] : []),
        ...(ev.spec.branch ? [`Branch: \`${sanitizeLine(ev.spec.branch, 100)}\``] : []),
        ...(ev.spec.worktreePath ? [`Worktree: \`${sanitizeLine(ev.spec.worktreePath, 160)}\``] : []),
        ...(ev.spec.handoffFromWorkSessionId ? [`Handoff From: \`${sanitizeLine(ev.spec.handoffFromWorkSessionId, 80)}\`${ev.spec.handoffSourceTitle ? ` (${sanitizeLine(ev.spec.handoffSourceTitle, 80)})` : ""}`] : []),
      ];
      metaLines.push(...workMeta);

      if (ev.spec.goal) {
        keyDecisions.push(`任务目标（${safeTitle}）：${sanitizeLine(ev.spec.goal, 220)}`);
      }
      if (ev.spec.worktreePath || ev.spec.branch) {
        keyDecisions.push(
          `采用独立 Git Worktree 隔离改动（分支 ${sanitizeLine(ev.spec.branch ?? "unknown", 80)}${ev.spec.worktreePath ? `，路径 ${sanitizeLine(ev.spec.worktreePath, 120)}` : ""}）。`,
        );
      }
      if (ev.spec.handoffFromWorkSessionId) {
        keyDecisions.push(
          `承接上一工作会话 \`${sanitizeLine(ev.spec.handoffFromWorkSessionId, 80)}\` 的交接上下文继续推进。`,
        );
      }
      for (const note of ev.spec.confirmedNotes) {
        const clean = sanitizeLine(note, 220);
        if (clean) keyDecisions.push(`已确认约束：${clean}`);
      }
      for (const [q, a] of Object.entries(ev.spec.confirmedAnswers)) {
        const cleanQ = sanitizeLine(q, 100);
        const cleanA = sanitizeLine(a, 140);
        if (cleanQ && cleanA) keyDecisions.push(`澄清决定（${cleanQ}）：${cleanA}`);
      }

      if (ev.spec.pauseReason) {
        pitfallsAndFixes.push(`任务暂停原因（${safeTitle}）：${sanitizeLine(ev.spec.pauseReason, 220)}`);
      }
      if (ev.spec.diffSummary) {
        const cleanDiff = sanitizeDistillText(ev.spec.diffSummary, MAX_DIFF_EXCERPT_CHARS);
        if (cleanDiff) {
          excerpts.push({ label: `Diff 摘要 (${ev.session.id})`, content: `\`\`\`text\n${cleanDiff}\n\`\`\`` });
        }
      }

      let sawFailedAttempt = false;
      for (const att of ev.attempts) {
        evidenceRefs.push(`attempt:${att.id}`);
        if (att.status === "failed" || att.errorText) {
          sawFailedAttempt = true;
          pitfallsAndFixes.push(
            `尝试 \`${att.id}\` (${sanitizeLine(att.executorName, 40)}) 状态=${att.status}${att.errorText ? `：${sanitizeLine(att.errorText, 200)}` : ""}`,
          );
        } else if (att.status === "completed" && sawFailedAttempt) {
          pitfallsAndFixes.push(`后续尝试 \`${att.id}\` (${sanitizeLine(att.executorName, 40)}) 成功完成并产出修复结果。`);
          sawFailedAttempt = false;
        }
      }

      for (const fb of ev.feedback) {
        const isIssue = fb.userFeedback === "corrected"
          || fb.userFeedback === "rejected"
          || fb.userFeedback === "edited"
          || fb.verifiedFollowed === false;
        if (!isIssue) continue;
        evidenceRefs.push(`feedback:${fb.id}`);
        const note = fb.feedbackNote ? sanitizeLine(fb.feedbackNote, 200) : `规则/交付反馈=${fb.userFeedback}`;
        pitfallsAndFixes.push(`反馈纠偏（${fb.userFeedback !== "unknown" ? fb.userFeedback : "rule_mismatch"}）：${note}`);
      }

      for (const art of ev.artifacts) {
        evidenceRefs.push(`artifact:${art.id}@v${art.version}`);
        const safeArtTitle = sanitizeLine(art.title, 100);
        const excerpt = sanitizeDistillText(art.content, MAX_ARTIFACT_EXCERPT_CHARS);
        if (excerpt) {
          excerpts.push({ label: `产物：${safeArtTitle} (${art.id}@v${art.version})`, content: excerpt });
          const artLines = excerpt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          for (const l of artLines) {
            if (/(?:决定|方案|采用|设计|选择|decision|architecture|approach)/i.test(l) && l.length <= 220) {
              keyDecisions.push(`产物记录（${safeArtTitle}）：${sanitizeLine(l.replace(/^[-*#>\s]+/, ""), 200)}`);
            }
            if (/(?:坑|修复|问题|根因|回滚|降级|fix|bug|error|pitfall|workaround|rollback)/i.test(l) && l.length <= 220) {
              pitfallsAndFixes.push(`产物复盘（${safeArtTitle}）：${sanitizeLine(l.replace(/^[-*#>\s]+/, ""), 200)}`);
            }
          }
        }
      }

      const finalAssistantMsg = [...ev.workerMessages].reverse().find((m) => m.role === "assistant" && m.content.trim().length > 0);
      if (finalAssistantMsg) {
        evidenceRefs.push(`message:${finalAssistantMsg.id}`);
        const snippet = sanitizeDistillText(finalAssistantMsg.content, 600);
        if (snippet && excerpts.length < 4) {
          excerpts.push({ label: `最终交付消息 (${finalAssistantMsg.id})`, content: snippet });
        }
      }
    }

    for (const msg of params.standaloneMessages) {
      evidenceRefs.push(`message:${msg.id}`);
      const snippet = sanitizeDistillText(msg.content, 400);
      if (snippet) {
        excerpts.push({ label: `关联消息 (${msg.id})`, content: snippet });
      }
    }

    for (const tl of allTimelines) {
      evidenceRefs.push(`trace:${tl.run.traceId}`);
      metaLines.push(`Trace: \`${tl.run.traceId}\` (rootKind=${tl.run.rootKind}, status=${tl.run.status}, spans=${tl.spans.length})`);
      const toolSuccesses = new Set<string>();
      const errorSpans: TraceSpanRow[] = [];

      for (const sp of tl.spans) {
        const retryCount = typeof sp.summary.retryCount === "number" ? sp.summary.retryCount : 0;
        const truncated = sp.summary.truncated === true;
        if (sp.status === "error" || sp.errorCode) {
          errorSpans.push(sp);
          evidenceRefs.push(`span:${sp.spanId}`);
          const detail = sanitizeLine(
            typeof sp.summary.errorMessage === "string"
              ? sp.summary.errorMessage
              : typeof sp.summary.error === "string"
                ? sp.summary.error
                : typeof sp.summary.reason === "string"
                  ? sp.summary.reason
                  : "",
            180,
          );
          pitfallsAndFixes.push(
            `Trace \`${tl.run.traceId}\` 的 ${sp.kind}/${sanitizeLine(sp.name, 60)} 触发异常 [${sanitizeLine(sp.errorCode ?? sp.errorClass ?? "error", 60)}]${detail ? `：${detail}` : ""}`,
          );
        } else {
          if (retryCount > 0) {
            pitfallsAndFixes.push(
              `Trace \`${tl.run.traceId}\` 的 ${sp.kind}/${sanitizeLine(sp.name, 60)} 经历 ${retryCount} 次重试后恢复成功。`,
            );
          }
          if (truncated) {
            pitfallsAndFixes.push(
              `Trace \`${tl.run.traceId}\` 的 ${sp.kind}/${sanitizeLine(sp.name, 60)} 发生输出截断，需注意输出上限或分段处理。`,
            );
          }
          if (sp.kind === "tool" && sp.status === "ok") {
            const toolName = typeof sp.summary.toolName === "string" ? sp.summary.toolName : sp.name;
            toolSuccesses.add(sanitizeLine(toolName, 60));
          }
        }
      }

      if (toolSuccesses.size > 0) {
        keyDecisions.push(`执行链路调用并完成工具：${Array.from(toolSuccesses).slice(0, 8).join("、")}（trace=\`${tl.run.traceId}\`）。`);
      }
      if (errorSpans.length > 0 && tl.run.status === "ok") {
        pitfallsAndFixes.push(`尽管中间出现 ${errorSpans.length} 个异常 span，整条 Trace \`${tl.run.traceId}\` 最终恢复并以 status=ok 收尾。`);
      }
    }

    const dedupDecisions = dedupeStrings(keyDecisions, 12);
    const dedupPitfalls = dedupeStrings(pitfallsAndFixes, 12);
    const dedupRefs = dedupeStrings(evidenceRefs, 30);
    const conceptsToLearn = extractConceptsFromEvidence({
      changedFiles,
      specs: params.evidences.map((e) => e.spec),
      timelines: allTimelines,
      artifacts: allArtifacts,
      focusQuestion: focus,
    });

    let title: string;
    if (params.mode === "work_session" && params.evidences.length === 1) {
      title = sanitizeLine(`工作复盘与学习笔记：${params.evidences[0]!.session.title}`, 140);
    } else if (params.mode === "trace" && allTimelines.length > 0) {
      title = sanitizeLine(`轨迹复盘与学习笔记：${allTimelines[0]!.run.traceId}`, 140);
    } else {
      title = `近 ${params.sinceHours ?? DEFAULT_SINCE_HOURS} 小时工作复盘与学习笔记`;
    }

    let summary: string;
    if (params.evidences.length === 0 && allTimelines.length === 0) {
      summary = `过去 ${params.sinceHours ?? DEFAULT_SINCE_HOURS} 小时内未找到当前可见范围内的工作会话或轨迹记录，暂无可提炼的真实证据。`;
    } else {
      const summaryParts: string[] = [];
      if (params.evidences.length === 1) {
        const ev = params.evidences[0]!;
        summaryParts.push(`本次复盘基于工作会话「${sanitizeLine(ev.session.title, 80)}」（状态：${ev.session.status}）`);
        if (ev.spec.goal) summaryParts.push(`目标为「${sanitizeLine(ev.spec.goal, 120)}」`);
      } else if (params.evidences.length > 1) {
        summaryParts.push(`本次复盘汇总了 ${params.evidences.length} 个可见工作会话`);
      } else {
        summaryParts.push(`本次复盘基于 ${allTimelines.length} 条可回溯 Trace 时间线`);
      }
      summaryParts.push(
        `共锚定 ${dedupRefs.length} 条真实证据（涉及 ${changedFiles.length} 个变更文件、${allArtifacts.length} 份产物、${dedupPitfalls.length} 项异常/修复记录）`,
      );
      if (focus) {
        summaryParts.push(`重点围绕「${focus}」展开整理`);
      }
      summary = sanitizeLine(`${summaryParts.join("，")}。`, 420);
    }

    const dedupMetaLines = dedupeStrings(metaLines, 12);
    const markdown = buildMarkdown({
      title,
      summary,
      focusQuestion: focus,
      metaLines: dedupMetaLines,
      keyDecisions: dedupDecisions,
      pitfallsAndFixes: dedupPitfalls,
      conceptsToLearn,
      changedFiles,
      evidenceRefs: dedupRefs,
      excerpts,
    });

    return {
      result: {
        title,
        summary,
        keyDecisions: dedupDecisions,
        pitfallsAndFixes: dedupPitfalls,
        conceptsToLearn,
        changedFiles,
        evidenceRefs: dedupRefs,
        markdown,
        dataClass: params.dataClass,
        polishedByModel: false,
      },
      metaLines: dedupMetaLines,
      excerpts,
    };
  }

  private async polishWithGatewayIfAllowed(params: {
    base: WorkDistillationResult;
    metaLines: readonly string[];
    excerpts: ReadonlyArray<{ label: string; content: string }>;
    hasRestricted: boolean;
    scope: ChannelDataScope;
    callerSessionId?: string;
    focusQuestion?: string;
  }): Promise<WorkDistillationResult> {
    if (!this.gateway) return params.base;
    // V05 hard boundary: NEVER send restricted evidence to any external/cloud model!
    if (params.hasRestricted || params.base.dataClass === "restricted") return params.base;
    if (params.scope === "public_only" && params.base.dataClass !== "public") return params.base;
    if (params.base.evidenceRefs.length === 0) return params.base;

    const slotInfo = this.gateway.getSlotInfo("companion");
    if (slotInfo.isMock) return params.base;

    const modelSessionId = params.callerSessionId && this.db.getSession(params.callerSessionId)
      ? params.callerSessionId
      : this.db.getOrCreatePrimaryBotSession().id;

    const rawPrompt = [
      "你是严谨的技术复盘教练，负责「工作是工作、学习是学习」的复盘润色。",
      "请严格基于以下已核实证据，将内容润色为更清晰的中文学习笔记 JSON。",
      "严禁编造任何未出现在证据中的文件名、报错或结论。",
      "仅返回 JSON 对象，字段：{\"title\": string, \"summary\": string, \"keyDecisions\": string[], \"pitfallsAndFixes\": string[], \"conceptsToLearn\": string[]}。",
      params.focusQuestion ? `用户聚焦问题：${sanitizeLine(params.focusQuestion, 240)}` : "",
      `基础证据笔记：\n${params.base.markdown}`,
    ].filter(Boolean).join("\n\n");

    const safePrompt = sanitizeDistillText(rawPrompt, MAX_GATEWAY_PROMPT_CHARS);
    if (!safePrompt || detectInlineSecretPattern([safePrompt]) || classifyLocalSensitivity(safePrompt).level === "secret") {
      return params.base;
    }

    try {
      let generated = "";
      let finishReason: string | undefined;
      const promptDataClass: StoredDataClass = params.base.dataClass === "public" ? "public" : "personal";
      for await (const chunk of this.gateway.streamModel({
        sessionId: modelSessionId,
        roleSlot: "companion",
        taskKind: "other",
        instructions: "你是严谨的个人技术学习整理助手。严格基于给定证据输出有效 JSON，禁止编造未提供的事实。",
        messages: [{ role: "user", content: safePrompt, dataClass: promptDataClass }],
        maxOutputTokens: 4_096,
        allowRestrictedModelEgress: false,
        metadata: { cacheLane: "work_distill" },
        queryPreview: `work_distill:${params.base.title.slice(0, 80)}`,
      })) {
        if (chunk.type === "delta") generated += chunk.text;
        if (chunk.type === "completed") {
          generated = chunk.text || generated;
          finishReason = chunk.finishReason;
        }
      }

      if (isTruncatedFinishReason(finishReason)) return params.base;
      const cleaned = generated.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      if (!cleaned) return params.base;

      const parsed = JSON.parse(cleaned) as Partial<WorkDistillationResult>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return params.base;

      const sanitizeList = (arr: unknown, fallback: string[]): string[] => {
        if (!Array.isArray(arr)) return fallback;
        const cleanItems = dedupeStrings(
          arr.filter((v): v is string => typeof v === "string").map((v) => sanitizeLine(v, 240)).filter(Boolean),
          12,
        );
        return cleanItems.length > 0 ? cleanItems : fallback;
      };

      const title = typeof parsed.title === "string" && sanitizeLine(parsed.title, 140)
        ? sanitizeLine(parsed.title, 140)
        : params.base.title;
      const summary = typeof parsed.summary === "string" && sanitizeLine(parsed.summary, 420)
        ? sanitizeLine(parsed.summary, 420)
        : params.base.summary;
      const keyDecisions = sanitizeList(parsed.keyDecisions, params.base.keyDecisions);
      const pitfallsAndFixes = sanitizeList(parsed.pitfallsAndFixes, params.base.pitfallsAndFixes);
      const conceptsToLearn = sanitizeList(parsed.conceptsToLearn, params.base.conceptsToLearn);

      const markdown = buildMarkdown({
        title,
        summary,
        focusQuestion: params.focusQuestion ? sanitizeLine(params.focusQuestion, 240) : undefined,
        metaLines: params.metaLines,
        keyDecisions,
        pitfallsAndFixes,
        conceptsToLearn,
        changedFiles: params.base.changedFiles,
        evidenceRefs: params.base.evidenceRefs,
        excerpts: params.excerpts,
      });

      return {
        ...params.base,
        title,
        summary,
        keyDecisions,
        pitfallsAndFixes,
        conceptsToLearn,
        markdown,
        polishedByModel: true,
      };
    } catch {
      // Optional gateway polishing is strictly fail-open to deterministic evidence distillation.
      return params.base;
    }
  }

  public async distill(params: WorkDistillationParams = {}): Promise<WorkDistillationResult> {
    const workSessionId = params.workSessionId?.trim() || undefined;
    const traceId = params.traceId?.trim() || undefined;
    const focusQuestion = params.focusQuestion?.trim() || undefined;
    const allowRestricted = params.allowRestricted === true;
    const scope = this.resolveEffectiveScope(params.callerScope);
    const caller = this.resolveCallerSession(params.callerSessionId);

    const evidences: AssembledWorkEvidence[] = [];
    const standaloneTimelines: TraceTimelineResult[] = [];
    const standaloneMessages: MessageRecord[] = [];
    const allClasses: DataClass[] = ["public"];
    let hasRestricted = false;
    let mode: "work_session" | "trace" | "window" = "window";
    let sinceHours: number | undefined;

    if (workSessionId) {
      mode = "work_session";
      const ws = this.db.getSession(workSessionId);
      if (!ws || ws.kind !== "work") {
        throw new WorkDistillationAccessError("NOT_FOUND", `Work session not found: ${workSessionId}`, 404);
      }
      const spec = parseSpec(ws.taskSpecJson);
      this.assertWorkSessionAccess(ws, spec, caller, scope, allowRestricted);

      if (traceId && this.traceQueries) {
        const tl = this.traceQueries.getTimeline(traceId, { depth: 1, maxSpans: 120, includePayloads: false });
        if (!tl) {
          throw new WorkDistillationAccessError("NOT_FOUND", `Trace not found: ${traceId}`, 404);
        }
        const tlAccess = this.checkTraceTimelineAccess(tl, caller, scope, allowRestricted);
        if (!tlAccess.allowed) {
          throw new WorkDistillationAccessError(tlAccess.code, tlAccess.reason, 403);
        }
      }

      const ev = this.assembleWorkSessionEvidence(ws, caller, scope, allowRestricted, traceId);
      evidences.push(ev);
      allClasses.push(...ev.dataClasses);
      if (ev.hasRestricted) hasRestricted = true;
    } else if (traceId) {
      mode = "trace";
      if (!this.traceQueries) {
        throw new WorkDistillationAccessError("NOT_FOUND", "Trace query service is not configured.", 404);
      }
      const tl = this.traceQueries.getTimeline(traceId, { depth: 1, maxSpans: 120, includePayloads: false });
      if (!tl) {
        throw new WorkDistillationAccessError("NOT_FOUND", `Trace not found: ${traceId}`, 404);
      }
      const tlAccess = this.checkTraceTimelineAccess(tl, caller, scope, allowRestricted);
      if (!tlAccess.allowed) {
        throw new WorkDistillationAccessError(tlAccess.code, tlAccess.reason, 403);
      }
      if (tlAccess.hasRestricted) {
        hasRestricted = true;
        allClasses.push("restricted");
      }

      const linkedWorkId = tl.run.taskId ?? (tl.run.sessionId && this.db.getSession(tl.run.sessionId)?.kind === "work" ? tl.run.sessionId : null);
      const linkedWork = linkedWorkId ? this.db.getSession(linkedWorkId) : null;
      if (linkedWork && linkedWork.kind === "work") {
        const ev = this.assembleWorkSessionEvidence(linkedWork, caller, scope, allowRestricted, traceId);
        evidences.push(ev);
        allClasses.push(...ev.dataClasses);
        if (ev.hasRestricted) hasRestricted = true;
      } else {
        standaloneTimelines.push(tl);
        if (tl.run.sessionId) {
          const s = this.db.getSession(tl.run.sessionId);
          if (s) allClasses.push(s.dataClass);
        }
        if (tl.run.messageId) {
          const msg = this.db.getMessage(tl.run.messageId);
          if (msg && this.isRecordDataClassAllowed(msg.dataClass, scope, allowRestricted)) {
            standaloneMessages.push(msg);
            allClasses.push(msg.dataClass);
            if (msg.dataClass === "restricted") hasRestricted = true;
          }
        }
      }
    } else {
      mode = "window";
      const rawHours = typeof params.sinceHours === "number" && Number.isFinite(params.sinceHours)
        ? params.sinceHours
        : DEFAULT_SINCE_HOURS;
      sinceHours = Math.min(MAX_SINCE_HOURS, Math.max(1, Math.round(rawHours)));
      const cutoffIso = new Date(Date.now() - sinceHours * 3_600_000).toISOString();

      const candidates = this.db.listSessions("work")
        .filter((ws) => ws.status !== "cancelled" && (ws.updatedAt >= cutoffIso || ws.createdAt >= cutoffIso))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

      for (const ws of candidates) {
        const spec = parseSpec(ws.taskSpecJson);
        const check = this.checkWorkSessionAccess(ws, spec, caller, scope, allowRestricted);
        if (!check.allowed) continue;
        const ev = this.assembleWorkSessionEvidence(ws, caller, scope, allowRestricted);
        evidences.push(ev);
        allClasses.push(...ev.dataClasses);
        if (ev.hasRestricted) hasRestricted = true;
        if (evidences.length >= MAX_WINDOW_SESSIONS) break;
      }

      if (evidences.length === 0 && this.traceQueries) {
        try {
          const runs: TraceRunRow[] = this.traceQueries.findTraces({
            sessionId: caller?.id,
            since: cutoffIso,
            limit: 10,
          });
          for (const run of runs) {
            const tl = this.traceQueries.getTimeline(run.traceId, { depth: 1, maxSpans: 80, includePayloads: false });
            if (!tl) continue;
            const access = this.checkTraceTimelineAccess(tl, caller, scope, allowRestricted);
            if (!access.allowed) continue;
            standaloneTimelines.push(tl);
            if (access.hasRestricted) {
              hasRestricted = true;
              allClasses.push("restricted");
            }
            if (standaloneTimelines.length >= 3) break;
          }
        } catch {
          // Trace fallback in window mode is fail-open.
        }
      }
    }

    const effectiveDataClass = toStoredDataClass(
      resolveEffectiveDataClass(allClasses.length > 0 ? allClasses : ["personal"]),
    );

    const synthesized = this.synthesizeDeterministic({
      mode,
      sinceHours,
      focusQuestion,
      evidences,
      standaloneTimelines,
      standaloneMessages,
      dataClass: effectiveDataClass,
    });

    return this.polishWithGatewayIfAllowed({
      base: synthesized.result,
      metaLines: synthesized.metaLines,
      excerpts: synthesized.excerpts,
      hasRestricted,
      scope,
      callerSessionId: caller?.id,
      focusQuestion,
    });
  }
}

/**
 * Registers the Companion read-only `work_distill` tool ("工作是工作、学习是学习").
 * Strictly binds `callerSessionId`, `callerScope`, and `allowRestricted` from Kernel execution context
 * so the LLM can never bypass A06 visibility or V05 restricted boundaries.
 */
export function createWorkDistillationTool(service: WorkDistillationService): ToolHandler {
  return {
    descriptor: {
      name: "work_distill",
      description:
        "工作是工作、学习是学习：只读复盘并提炼已完成或暂停的后台工作会话（workSessionId）、全链路轨迹（traceId）或近期时间窗口（sinceHours）内的真实变更、关键决策、踩坑与修复及值得学习的知识点。严格遵守跨会话隔离（A06）、受限内容隔离（V05）与内联密钥脱敏。",
      parameters: {
        type: "object",
        properties: {
          workSessionId: {
            type: "string",
            minLength: 1,
            maxLength: 120,
            description: "可选：要复盘整理的工作会话 ID。",
          },
          traceId: {
            type: "string",
            minLength: 1,
            maxLength: 120,
            description: "可选：要复盘整理的全链路 Trace ID。",
          },
          sinceHours: {
            type: "number",
            minimum: 1,
            maximum: 168,
            description: "可选：未指定 workSessionId/traceId 时，回看最近多少小时的工作记录（默认 24）。",
          },
          focusQuestion: {
            type: "string",
            minLength: 1,
            maxLength: 500,
            description: "可选：希望重点解答或复盘的具体问题。",
          },
        },
        additionalProperties: false,
      },
      defaultPermission: "auto_allow",
      sideEffect: false,
      egressTarget: "local",
      resultDataClass: "personal",
    },
    execute: async (args, ctx) => {
      const result = await service.distill({
        workSessionId: typeof args.workSessionId === "string" ? args.workSessionId : undefined,
        traceId: typeof args.traceId === "string" ? args.traceId : undefined,
        sinceHours: typeof args.sinceHours === "number" ? args.sinceHours : undefined,
        focusQuestion: typeof args.focusQuestion === "string" ? args.focusQuestion : undefined,
        callerSessionId: ctx.sessionId,
        callerScope: ctx.channelDataScope,
        allowRestricted: ctx.contextDataClass === "restricted",
      });
      return {
        output: result,
        dataClass: result.dataClass ?? "personal",
      };
    },
  };
}
