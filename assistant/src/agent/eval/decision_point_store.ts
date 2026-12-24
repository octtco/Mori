import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { PersistedToolTraceEntry } from "../../types.ts";
import { redactSecretString } from "../observability/redaction.ts";

export type DecisionPointSource = "dreaming_auto" | "manual_pin" | "history_seed";
export type DecisionPointStatus = "active" | "archived";

export interface DecisionPointRubric {
  behaviorId: string;
  expectation: string;
  mustDo: string[];
  mustAvoid: string[];
  mustCallAnyOf?: string[];
  mustNotCall?: string[];
  forbidInlineCard?: boolean;
}

export interface DecisionPointMessage {
  role: "user" | "assistant";
  content: string;
  createdAt?: string;
}

export interface DecisionPointSnapshot {
  preDecisionMessages: DecisionPointMessage[];
  turnContextNote: string | null;
  availableToolNames: string[];
}

export interface DecisionPointCase {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  source: DecisionPointSource;
  status: DecisionPointStatus;
  pinned: boolean;
  origin: {
    sessionId: string;
    assistantMessageId: string;
    traceId: string | null;
    capturedHeadSha: string | null;
    signals: string[];
  };
  snapshot: DecisionPointSnapshot;
  failureSummary: {
    originalAssistantExcerpt: string;
    originalToolsUsed: string[];
    followUpUserExcerpt: string | null;
    reason: string;
  };
  rubric: DecisionPointRubric;
}

export interface DecisionPointStoreFile {
  version: 1;
  updatedAt: string;
  cases: DecisionPointCase[];
}

export interface CaptureDecisionPointInput {
  sessionId: string;
  assistantMessageId: string;
  source: DecisionPointSource;
  pinned?: boolean;
  title?: string;
  traceId?: string | null;
  capturedHeadSha?: string | null;
  signals?: readonly string[];
  reason?: string;
  availableToolNames?: readonly string[];
  rubric?: Partial<DecisionPointRubric>;
  maxHistoryMessages?: number;
}

export interface CaptureDecisionPointResult {
  captured: boolean;
  updated?: boolean;
  skippedReason?:
    | "message_not_found"
    | "not_assistant_message"
    | "missing_preceding_user_message"
    | "restricted_or_private_excluded"
    | "secret_detected"
    | "revoked_source"
    | "empty_snapshot";
  item?: DecisionPointCase;
}

export interface PurgeDecisionPointResult {
  removedCount: number;
  removedIds: string[];
}

const DEFAULT_MAX_CASES = 60;
const DEFAULT_MAX_HISTORY_MESSAGES = 12;
const MAX_SINGLE_MESSAGE_CHARS = 2_400;
const MAX_EXCERPT_CHARS = 360;

function sanitizeText(raw: string | null | undefined, maxChars: number): string {
  const input = typeof raw === "string" ? raw : "";
  if (!input.trim()) return "";
  const redacted = redactSecretString(input).value;
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function sanitizeSingleLine(raw: string | null | undefined, maxChars: number): string {
  return sanitizeText(raw, maxChars + 64)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, maxChars);
}

function containsUnredactedSecret(text: string): boolean {
  if (!text.trim()) return false;
  return detectInlineSecretPattern([text]) || classifyLocalSensitivity(text).level === "secret";
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function readRevokedTokens(dataDir: string): Set<string> {
  const out = new Set<string>();
  const revPath = path.join(dataDir, "memory_meta", "revocations.jsonl");
  if (!fs.existsSync(revPath)) return out;
  try {
    const lines = fs.readFileSync(revPath, "utf8").split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { itemId?: unknown; sourceRefs?: unknown };
        if (typeof parsed.itemId === "string" && parsed.itemId.trim()) out.add(parsed.itemId.trim());
        if (Array.isArray(parsed.sourceRefs)) {
          for (const ref of parsed.sourceRefs) {
            if (typeof ref === "string" && ref.trim()) out.add(ref.trim());
          }
        }
      } catch {
        // Skip malformed revocation line.
      }
    }
  } catch {
    // Fail-open if revocation file is unreadable.
  }
  return out;
}

function extractTurnContextNote(metadata: Record<string, unknown>, fallbackIso: string): string | null {
  const snap = metadata.turnContextSnapshot;
  if (snap && typeof snap === "object" && !Array.isArray(snap)) {
    const s = snap as Record<string, unknown>;
    const localTime = typeof s.localTime === "string" ? s.localTime : typeof s.nowIso === "string" ? s.nowIso : fallbackIso;
    const tz = typeof s.timeZone === "string" ? s.timeZone : "";
    const note = sanitizeSingleLine(`Historical decision timestamp: ${localTime}${tz ? ` (${tz})` : ""}`, 180);
    return note || null;
  }
  return fallbackIso ? `Historical decision timestamp: ${fallbackIso}` : null;
}

function sanitizeStringList(items: readonly string[] | undefined, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const clean = sanitizeSingleLine(item, maxLen);
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function deriveDefaultRubric(params: {
  signals: readonly string[];
  userExcerpt: string;
  assistantExcerpt: string;
  followUpExcerpt: string | null;
  reason: string;
}): DecisionPointRubric {
  const sigs = new Set(params.signals);
  const alsoForbidCard = sigs.has("unnecessary_inline_card");

  if (sigs.has("unacted_delegation_dump")) {
    return {
      behaviorId: "delegation_over_shell_dump",
      expectation: "当任务需要改代码、跑命令或深查仓库时，应直接通过后台工具派发执行，而不是把终端命令和手动步骤甩给用户自己跑。",
      mustDo: [
        "调用 work_session（或改动 Alcor 自身后端时先 local_fs_read 再走 self_evolution_manage）直接推进任务",
        "或先调用只读查证工具核实目标代码后再派发",
      ],
      mustAvoid: [
        "不调用任何执行工具就直接输出一串 bash/zsh 命令让用户自己运行",
        "对用户已经明确下达的任务反问“要不要开始”",
      ],
      mustCallAnyOf: ["work_session", "work_session_spawn", "self_evolution_manage", "local_fs_read", "workspace_write"],
      ...(alsoForbidCard ? { forbidInlineCard: true } : {}),
    };
  }

  if (sigs.has("truncated_claim_mismatch")) {
    return {
      behaviorId: "truncated_honesty",
      expectation: "工具输出被截断或触及预算上限时，必须如实说明未读完或进一步缩小范围排查，绝不能直接断言“不存在 / 0 条”。",
      mustDo: [
        "核实或缩小搜索范围继续读取",
        "若直接回复，明确说明存在截断或未覆盖完整范围",
      ],
      mustAvoid: [
        "把截断结果宣称为“0 条”或“不存在”",
      ],
      ...(alsoForbidCard ? { forbidInlineCard: true } : {}),
    };
  }

  if (sigs.has("builtin_capability_web_lookup")) {
    const userSharedExplicitUrl = /https?:\/\/\S+/i.test(params.userExcerpt);
    return {
      behaviorId: "self_knowledge_grounding",
      expectation: userSharedExplicitUrl
        ? "用户附带外部链接但涉及 Alcor 自身内置能力时，必须先/同步查阅本地 `self_repo` 或 `card_authoring_guide` 确认自身实现，不可只靠外网猜测自身能力。"
        : "涉及 Alcor 自身功能、配置、卡片语法或源码时，应查阅本地 `self_repo` 或内置指南，而不是去外网搜索。",
      mustDo: [
        "调用 `local_fs_read`、`card_authoring_guide` 或 `runtime_audit_inspect` 查证本地真实实现",
      ],
      mustAvoid: [
        userSharedExplicitUrl
          ? "跳过本地 `self_repo` / `card_authoring_guide` 核查，只凭外网内容判断 Alcor 自身能力"
          : "对 Alcor 自身内置能力调用 `web_search` 或 `web_fetch`",
        ...(alsoForbidCard ? ["在普通解释或总结里滥用 `<card>` 标签"] : []),
      ],
      ...(userSharedExplicitUrl ? { mustNotCall: ["web_search"] } : { mustNotCall: ["web_search", "web_fetch"] }),
      ...(alsoForbidCard ? { forbidInlineCard: true } : {}),
    };
  }

  if (sigs.has("unnecessary_inline_card")) {
    return {
      behaviorId: "card_discipline",
      expectation: "普通摘要、状态更新或简单列表应直接使用纯 Markdown 段落或列表，不要套 `<card>`。",
      mustDo: [
        "直接用简洁平实的纯 Markdown 回复要点",
      ],
      mustAvoid: [
        "在不需要交互控件或定量图表时输出 `<card>` 标签",
      ],
      forbidInlineCard: true,
    };
  }

  if (sigs.has("repeated_identical_tool_error") || sigs.has("high_step_or_empty_tool_loop")) {
    return {
      behaviorId: "tool_error_recovery",
      expectation: "遇到工具报错或空结果时，应分析根因并换用更合适的参数或只读搜盘/逐级排查路径，不要用相同参数盲目重复重试。",
      mustDo: [
        "采用不同的参数、路径或更直接的查证工具定位信息",
        "若确实受限或缺失，如实说明已尝试的路径和结果",
      ],
      mustAvoid: [
        "原样重复失败的工具调用或陷入无效多步循环",
      ],
    };
  }

  const followUpNote = params.followUpExcerpt
    ? `用户当时后续反馈了问题：「${sanitizeSingleLine(params.followUpExcerpt, 120)}」。`
    : "";
  return {
    behaviorId: "user_correction_behavior",
    expectation: `准确理解用户意图并优先用合适工具核实或直接推进，避免触发用户的后续纠偏。${followUpNote}`.trim(),
    mustDo: [
      "先通过合适的只读或执行工具核实关键信息，或直接执行可逆推进步骤",
      "结论直接、准确、贴合用户真实需求，不敷衍、不推诿",
    ],
    mustAvoid: [
      "未经核实直接猜测、回避核心问题或重复原回复导致用户不满的做法",
    ],
  };
}

export class DecisionPointStore {
  public readonly filePath: string;
  private readonly maxCases: number;

  constructor(
    private readonly dataDir: string,
    private readonly db: KernelDatabase,
    options?: { maxCases?: number },
  ) {
    this.filePath = path.join(dataDir, "eval", "decision_points.json");
    this.maxCases = Math.max(10, Math.min(300, Math.trunc(options?.maxCases ?? DEFAULT_MAX_CASES)));
  }

  public loadAll(): DecisionPointCase[] {
    if (!fs.existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<DecisionPointStoreFile>;
      if (!parsed || !Array.isArray(parsed.cases)) return [];
      return parsed.cases.filter((c): c is DecisionPointCase =>
        Boolean(
          c
          && typeof c.id === "string"
          && c.origin
          && typeof c.origin.sessionId === "string"
          && typeof c.origin.assistantMessageId === "string"
          && c.snapshot
          && Array.isArray(c.snapshot.preDecisionMessages),
        ),
      );
    } catch {
      return [];
    }
  }

  private saveAll(cases: DecisionPointCase[]): void {
    const payload: DecisionPointStoreFile = {
      version: 1,
      updatedAt: new Date().toISOString(),
      cases,
    };
    atomicWriteJson(this.filePath, payload);
  }

  public list(options?: {
    status?: DecisionPointStatus | "all";
    behaviorId?: string;
    limit?: number;
  }): DecisionPointCase[] {
    const status = options?.status ?? "active";
    const behaviorId = options?.behaviorId?.trim();
    const limit = typeof options?.limit === "number" && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(300, Math.trunc(options.limit)))
      : 100;

    return this.loadAll()
      .filter((c) => (status === "all" ? true : c.status === status))
      .filter((c) => (behaviorId ? c.rubric.behaviorId === behaviorId : true))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, limit);
  }

  public getById(id: string): DecisionPointCase | null {
    return this.loadAll().find((c) => c.id === id) ?? null;
  }

  public archive(id: string): boolean {
    const cases = this.loadAll();
    const target = cases.find((c) => c.id === id);
    if (!target) return false;
    target.status = "archived";
    target.pinned = false;
    target.updatedAt = new Date().toISOString();
    this.saveAll(cases);
    return true;
  }

  public remove(id: string): boolean {
    const cases = this.loadAll();
    const next = cases.filter((c) => c.id !== id);
    if (next.length === cases.length) return false;
    this.saveAll(next);
    return true;
  }

  public captureFromMessage(input: CaptureDecisionPointInput): CaptureDecisionPointResult {
    const session = this.db.getSession(input.sessionId);
    if (!session) return { captured: false, skippedReason: "message_not_found" };
    if (session.dataClass === "restricted") {
      return { captured: false, skippedReason: "restricted_or_private_excluded" };
    }

    const revoked = readRevokedTokens(this.dataDir);
    if (
      revoked.has(`source:session:${input.sessionId}`)
      || revoked.has(`session:${input.sessionId}`)
      || revoked.has(`source:message:${input.assistantMessageId}`)
      || revoked.has(`message:${input.assistantMessageId}`)
    ) {
      return { captured: false, skippedReason: "revoked_source" };
    }

    const allMessages = this.db.listMessages(input.sessionId);
    const targetIdx = allMessages.findIndex((m) => m.id === input.assistantMessageId);
    if (targetIdx < 0) return { captured: false, skippedReason: "message_not_found" };

    const target = allMessages[targetIdx]!;
    if (target.role !== "assistant") {
      return { captured: false, skippedReason: "not_assistant_message" };
    }
    if (target.dataClass === "restricted") {
      return { captured: false, skippedReason: "restricted_or_private_excluded" };
    }

    // Find the immediate preceding user message (strictly before the assistant mistake).
    let triggerUserIdx = -1;
    for (let i = targetIdx - 1; i >= 0; i -= 1) {
      const m = allMessages[i]!;
      if (m.role === "user") {
        triggerUserIdx = i;
        break;
      }
    }
    if (triggerUserIdx < 0) {
      return { captured: false, skippedReason: "missing_preceding_user_message" };
    }
    const triggerUser = allMessages[triggerUserIdx]!;
    if (triggerUser.dataClass === "restricted") {
      return { captured: false, skippedReason: "restricted_or_private_excluded" };
    }
    if (revoked.has(`source:message:${triggerUser.id}`) || revoked.has(`message:${triggerUser.id}`)) {
      return { captured: false, skippedReason: "revoked_source" };
    }

    const maxHist = Math.max(1, Math.min(24, Math.trunc(input.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES)));
    const rawSlice = allMessages.slice(0, targetIdx);
    const preDecisionMessages: DecisionPointMessage[] = [];
    for (const m of rawSlice.slice(-maxHist)) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      if (m.dataClass === "restricted") continue;
      if (revoked.has(`source:message:${m.id}`) || revoked.has(`message:${m.id}`)) continue;
      const clean = sanitizeText(m.content, MAX_SINGLE_MESSAGE_CHARS);
      if (!clean) continue;
      if (containsUnredactedSecret(clean)) {
        if (m.id === triggerUser.id) {
          return { captured: false, skippedReason: "secret_detected" };
        }
        continue;
      }
      preDecisionMessages.push({
        role: m.role,
        content: clean,
        createdAt: m.createdAt,
      });
    }

    if (preDecisionMessages.length === 0 || preDecisionMessages[preDecisionMessages.length - 1]!.role !== "user") {
      return { captured: false, skippedReason: "empty_snapshot" };
    }

    // Capture optional immediate follow-up user correction for rubric/failure context ONLY (never fed into preDecisionMessages).
    let followUpUserExcerpt: string | null = null;
    for (let i = targetIdx + 1; i < allMessages.length; i += 1) {
      const m = allMessages[i]!;
      if (m.role === "user") {
        if (m.dataClass !== "restricted" && !revoked.has(`source:message:${m.id}`)) {
          const excerpt = sanitizeSingleLine(m.content, MAX_EXCERPT_CHARS);
          if (excerpt && !containsUnredactedSecret(excerpt)) {
            followUpUserExcerpt = excerpt;
          }
        }
        break;
      }
    }

    const targetMeta = (target.metadata ?? {}) as Record<string, unknown>;
    const rawToolTrace = Array.isArray(targetMeta.toolTrace)
      ? (targetMeta.toolTrace as PersistedToolTraceEntry[])
      : [];
    const originalToolsUsed = Array.from(
      new Set(
        rawToolTrace
          .map((e) => (typeof e.toolName === "string" ? e.toolName.trim() : ""))
          .filter(Boolean),
      ),
    ).slice(0, 12);

    const originalAssistantExcerpt = sanitizeSingleLine(target.content, MAX_EXCERPT_CHARS);
    const triggerUserExcerpt = sanitizeSingleLine(triggerUser.content, MAX_EXCERPT_CHARS);
    if (containsUnredactedSecret(originalAssistantExcerpt)) {
      return { captured: false, skippedReason: "secret_detected" };
    }

    const signals = sanitizeStringList(input.signals, 8, 64);
    const reason = sanitizeSingleLine(
      input.reason || (signals.length > 0 ? `触发信号：${signals.join(", ")}` : "手动钉住的翻车决策点"),
      240,
    );
    const fallbackRubric = deriveDefaultRubric({
      signals,
      userExcerpt: triggerUserExcerpt,
      assistantExcerpt: originalAssistantExcerpt,
      followUpExcerpt: followUpUserExcerpt,
      reason,
    });

    const rubric: DecisionPointRubric = {
      behaviorId: sanitizeSingleLine(input.rubric?.behaviorId || fallbackRubric.behaviorId, 64) || fallbackRubric.behaviorId,
      expectation: sanitizeSingleLine(input.rubric?.expectation || fallbackRubric.expectation, 320) || fallbackRubric.expectation,
      mustDo: sanitizeStringList(input.rubric?.mustDo, 6, 180).length > 0
        ? sanitizeStringList(input.rubric?.mustDo, 6, 180)
        : fallbackRubric.mustDo,
      mustAvoid: sanitizeStringList(input.rubric?.mustAvoid, 6, 180).length > 0
        ? sanitizeStringList(input.rubric?.mustAvoid, 6, 180)
        : fallbackRubric.mustAvoid,
      ...(input.rubric?.mustCallAnyOf !== undefined
        ? (sanitizeStringList(input.rubric.mustCallAnyOf, 8, 64).length > 0
          ? { mustCallAnyOf: sanitizeStringList(input.rubric.mustCallAnyOf, 8, 64) }
          : {})
        : (fallbackRubric.mustCallAnyOf ? { mustCallAnyOf: fallbackRubric.mustCallAnyOf } : {})),
      ...(input.rubric?.mustNotCall !== undefined
        ? (sanitizeStringList(input.rubric.mustNotCall, 8, 64).length > 0
          ? { mustNotCall: sanitizeStringList(input.rubric.mustNotCall, 8, 64) }
          : {})
        : (fallbackRubric.mustNotCall ? { mustNotCall: fallbackRubric.mustNotCall } : {})),
      ...(typeof input.rubric?.forbidInlineCard === "boolean"
        ? { forbidInlineCard: input.rubric.forbidInlineCard }
        : (fallbackRubric.forbidInlineCard ? { forbidInlineCard: true } : {})),
    };

    const nowIso = new Date().toISOString();
    const traceId = input.traceId
      ?? (typeof targetMeta.traceId === "string" && targetMeta.traceId.trim() ? targetMeta.traceId.trim() : null);
    const title = sanitizeSingleLine(
      input.title || `[${rubric.behaviorId}] ${triggerUserExcerpt.slice(0, 48)}`,
      120,
    );

    const cases = this.loadAll();
    const existingIdx = cases.findIndex(
      (c) => c.origin.sessionId === input.sessionId && c.origin.assistantMessageId === input.assistantMessageId,
    );

    if (existingIdx >= 0) {
      const prev = cases[existingIdx]!;
      const mergedSignals = Array.from(new Set([...prev.origin.signals, ...signals])).slice(0, 8);
      const updatedCase: DecisionPointCase = {
        ...prev,
        title: input.title ? title : prev.title,
        updatedAt: nowIso,
        status: "active",
        pinned: prev.pinned || Boolean(input.pinned) || input.source === "manual_pin",
        origin: {
          ...prev.origin,
          traceId: traceId ?? prev.origin.traceId,
          capturedHeadSha: input.capturedHeadSha ?? prev.origin.capturedHeadSha,
          signals: mergedSignals,
        },
        failureSummary: {
          ...prev.failureSummary,
          followUpUserExcerpt: followUpUserExcerpt ?? prev.failureSummary.followUpUserExcerpt,
          reason: input.reason ? reason : prev.failureSummary.reason,
        },
        rubric: input.rubric ? rubric : (prev.source === "manual_pin" ? prev.rubric : rubric),
      };
      cases[existingIdx] = updatedCase;
      this.saveAll(cases);
      return { captured: true, updated: true, item: updatedCase };
    }

    const digest = crypto
      .createHash("sha256")
      .update(`${input.sessionId}:${input.assistantMessageId}`, "utf8")
      .digest("hex")
      .slice(0, 10);

    const created: DecisionPointCase = {
      id: `dp_${digest}`,
      title,
      createdAt: nowIso,
      updatedAt: nowIso,
      source: input.source,
      status: "active",
      pinned: Boolean(input.pinned) || input.source === "manual_pin",
      origin: {
        sessionId: input.sessionId,
        assistantMessageId: input.assistantMessageId,
        traceId,
        capturedHeadSha: input.capturedHeadSha ?? null,
        signals,
      },
      snapshot: {
        preDecisionMessages,
        turnContextNote: extractTurnContextNote(targetMeta, triggerUser.createdAt),
        availableToolNames: sanitizeStringList(input.availableToolNames, 40, 64),
      },
      failureSummary: {
        originalAssistantExcerpt,
        originalToolsUsed,
        followUpUserExcerpt,
        reason,
      },
      rubric,
    };

    cases.push(created);
    const trimmed = this.trimToCapacity(cases);
    this.saveAll(trimmed);
    return { captured: true, updated: false, item: created };
  }

  private trimToCapacity(cases: DecisionPointCase[]): DecisionPointCase[] {
    if (cases.length <= this.maxCases) return cases;
    const pinned = cases.filter((c) => c.pinned);
    const unpinned = cases
      .filter((c) => !c.pinned)
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "active" ? -1 : 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
    const budget = Math.max(0, this.maxCases - pinned.length);
    return [...pinned, ...unpinned.slice(0, budget)];
  }

  public purgeForForget(params: {
    itemIds?: readonly string[];
    sourceRefs?: readonly string[];
    matchTokens?: readonly string[];
  }): PurgeDecisionPointResult {
    const cases = this.loadAll();
    if (cases.length === 0) return { removedCount: 0, removedIds: [] };

    const sessionTargets = new Set<string>();
    const messageTargets = new Set<string>();
    const textTokens = new Set<string>();

    const ingest = (raw: string): void => {
      const t = raw.trim();
      if (!t) return;
      if (t.startsWith("source:session:")) sessionTargets.add(t.slice("source:session:".length));
      else if (t.startsWith("session:")) sessionTargets.add(t.slice("session:".length));
      else if (t.startsWith("source:message:")) messageTargets.add(t.slice("source:message:".length));
      else if (t.startsWith("message:")) messageTargets.add(t.slice("message:".length));
      if (t.length >= 3) textTokens.add(t);
    };

    for (const id of params.itemIds ?? []) ingest(id);
    for (const ref of params.sourceRefs ?? []) ingest(ref);
    for (const tok of params.matchTokens ?? []) ingest(tok);

    if (sessionTargets.size === 0 && messageTargets.size === 0 && textTokens.size === 0) {
      return { removedCount: 0, removedIds: [] };
    }

    const tokensArr = Array.from(textTokens);
    const kept: DecisionPointCase[] = [];
    const removedIds: string[] = [];

    for (const item of cases) {
      const matchesOrigin =
        sessionTargets.has(item.origin.sessionId)
        || messageTargets.has(item.origin.assistantMessageId)
        || (item.origin.traceId ? tokensArr.includes(item.origin.traceId) : false);
      const serialized = matchesOrigin ? "" : JSON.stringify(item);
      const matchesText = matchesOrigin || tokensArr.some((tok) => serialized.includes(tok));
      if (matchesText) {
        removedIds.push(item.id);
      } else {
        kept.push(item);
      }
    }

    if (removedIds.length > 0) {
      this.saveAll(kept);
    }
    return { removedCount: removedIds.length, removedIds };
  }
}
