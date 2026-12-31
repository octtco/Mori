import path from "node:path";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { NodeExecutionPolicy, WorkHandoffContext } from "../../types.ts";
import type { TaskExecutionResult } from "../extensions/types.ts";
import {
  VALID_EXECUTOR_CHOICES, VALID_NODE_POLICIES, type WorkDeliveryIntent, type WorkExecutorChoice,
  type WorkScopeViolation, type WorkTaskSpec,
} from "./work_contracts.ts";
import { parseWorkNotice } from "./work_notice.ts";

export const MAX_HANDOFF_CHANGED_FILES = 40;
export const MAX_HANDOFF_DIFF_CHARS = 800;
export const MAX_HANDOFF_ARTIFACT_SUMMARY_CHARS = 1600;
export const MAX_HANDOFF_DELIVERY_CHARS = 1000;
const MAX_HANDOFF_BLOCK_CHARS = 4200;

const MAX_SCOPE_PATHS = 40;

function normalizeScopePath(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^[`"'"「《（(]+|[`"'"」》）),，。;；:：]+$/gu, "")
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
  return cleaned.slice(0, 200);
}

const GIT_STATUS_SHORT_PREFIX_RE = /^[MTADRCU?!]{1,2}\s+/;

function unquoteGitPath(raw: string): string {
  const s = raw.trim();
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const inner = s.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= "0" && next <= "7" && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      i += 1;
      switch (next) {
        case "\\": bytes.push(0x5c); break;
        case '"': bytes.push(0x22); break;
        case "t": bytes.push(0x09); break;
        case "n": bytes.push(0x0a); break;
        case "r": bytes.push(0x0d); break;
        case "b": bytes.push(0x08); break;
        case "f": bytes.push(0x0c); break;
        case "a": bytes.push(0x07); break;
        case "v": bytes.push(0x0b); break;
        default:
          for (const b of Buffer.from(next, "utf8")) bytes.push(b);
          break;
      }
      continue;
    }
    for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

function splitGitRenamePaths(payload: string): string[] {
  let inQuotes = false;
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload[i]!;
    if (ch === "\\" && inQuotes) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && payload.startsWith(" -> ", i)) {
      const left = payload.slice(0, i).trim();
      const right = payload.slice(i + 4).trim();
      return [left, right].filter(Boolean);
    }
  }
  return [payload];
}

/**
 * Extracts canonical repo-relative file path(s) from either raw `git status --short`
 * porcelain entries (e.g. `"M calc.ts"`, `"?? new.ts"`, `"R  old.ts -> new.ts"`,
 * `"\"dir/my file.ts\""`) or plain paths. Renames expand to BOTH source and destination
 * paths so both `allowedPaths` and `forbiddenPaths` are enforced accurately.
 */
export function extractCanonicalChangedPaths(entry: string): string[] {
  const trimmed = entry.trim();
  if (!trimmed) return [];
  const stripped = trimmed.replace(GIT_STATUS_SHORT_PREFIX_RE, "");
  const parts = splitGitRenamePaths(stripped);
  const out: string[] = [];
  for (const part of parts) {
    const canonical = unquoteGitPath(part)
      .trim()
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/^\/+/, "")
      .slice(0, 200);
    if (canonical && !out.includes(canonical)) {
      out.push(canonical);
    }
  }
  return out;
}

export function sanitizeScopePaths(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const norm = normalizeScopePath(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= MAX_SCOPE_PATHS) break;
  }
  return out.length > 0 ? out : undefined;
}

const FORBIDDEN_PATH_GOAL_RE = /(?:不要修改|不要改|不要动|禁止修改|不得修改|切勿修改|不能修改|别改|do not modify|don't modify|do not touch|never modify)\s*[`"'"「《]?\s*([A-Za-z0-9_./*-]+(?:\.[A-Za-z0-9_+-]+|\/[A-Za-z0-9_./*-]*))/giu;
const ALLOWED_PATH_GOAL_RE = /(?:只修改|仅修改|只能修改|只改|仅改|only modify|only edit|only touch)\s*[`"'"「《]?\s*([A-Za-z0-9_./*-]+(?:\.[A-Za-z0-9_+-]+|\/[A-Za-z0-9_./*-]*))/giu;

export function extractScopeConstraintsFromGoal(goal: string): { allowedPaths?: string[]; forbiddenPaths?: string[] } {
  const forbidden: string[] = [];
  const allowed: string[] = [];
  FORBIDDEN_PATH_GOAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FORBIDDEN_PATH_GOAL_RE.exec(goal)) !== null) {
    const p = normalizeScopePath(m[1] ?? "");
    if (p && !forbidden.includes(p)) forbidden.push(p);
  }
  ALLOWED_PATH_GOAL_RE.lastIndex = 0;
  while ((m = ALLOWED_PATH_GOAL_RE.exec(goal)) !== null) {
    const p = normalizeScopePath(m[1] ?? "");
    if (p && !allowed.includes(p)) allowed.push(p);
  }
  return {
    ...(allowed.length > 0 ? { allowedPaths: allowed.slice(0, MAX_SCOPE_PATHS) } : {}),
    ...(forbidden.length > 0 ? { forbiddenPaths: forbidden.slice(0, MAX_SCOPE_PATHS) } : {}),
  };
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function matchesScopePattern(filePath: string, pattern: string): boolean {
  const file = normalizeScopePath(filePath);
  const pat = normalizeScopePath(pattern);
  if (!file || !pat) return false;
  if (pat.includes("*")) {
    const re = globToRegExp(pat);
    if (re.test(file)) return true;
    if (!pat.includes("/") && re.test(path.posix.basename(file))) return true;
    return false;
  }
  if (pat.endsWith("/")) {
    return file.startsWith(pat);
  }
  if (file === pat || file.startsWith(`${pat}/`)) return true;
  if (!pat.includes("/") && path.posix.basename(file) === pat) return true;
  return false;
}

export function authoritativeChanges(result: TaskExecutionResult): string[] | undefined {
  const files = new Set(result.gitChangedFiles);
  let verified = result.gitChangedFiles !== undefined;
  for (const exec of result.toolExecutions) {
    if (exec.toolName !== "local_fs" || exec.status !== "completed") continue;
    const evidence = (exec.result as { evidence?: { source?: string; changedFiles?: unknown } } | null)?.evidence;
    if (evidence?.source !== "local_fs" || !Array.isArray(evidence.changedFiles)) continue;
    for (const file of evidence.changedFiles) {
      if (typeof file === "string" && file.trim()) { files.add(file); verified = true; }
    }
  }
  return verified ? [...files] : undefined;
}

export function evaluateFileScopeGuard(
  changedFiles: readonly string[],
  allowedPaths?: readonly string[],
  forbiddenPaths?: readonly string[],
): WorkScopeViolation | null {
  const hasAllowed = Boolean(allowedPaths && allowedPaths.length > 0);
  const hasForbidden = Boolean(forbiddenPaths && forbiddenPaths.length > 0);
  if (!hasAllowed && !hasForbidden) return null;
  if (!changedFiles.length) return null;

  const forbiddenHits: string[] = [];
  const outOfScopeHits: string[] = [];
  for (const rawFile of changedFiles) {
    for (const file of extractCanonicalChangedPaths(rawFile)) {
      if (!file) continue;
      if (hasForbidden && forbiddenPaths!.some((pat) => matchesScopePattern(file, pat))) {
        if (!forbiddenHits.includes(file)) forbiddenHits.push(file);
        continue;
      }
      if (hasAllowed && !allowedPaths!.some((pat) => matchesScopePattern(file, pat))) {
        if (!outOfScopeHits.includes(file)) outOfScopeHits.push(file);
      }
    }
  }

  const violatedFiles = Array.from(new Set([...forbiddenHits, ...outOfScopeHits]));
  if (violatedFiles.length === 0) return null;

  const parts: string[] = [];
  if (forbiddenHits.length > 0) {
    parts.push(`修改了禁止触碰的文件：${forbiddenHits.join(", ")}`);
  }
  if (outOfScopeHits.length > 0) {
    parts.push(`修改了允许范围之外的文件：${outOfScopeHits.join(", ")}（仅允许：${allowedPaths!.join(", ")}）`);
  }
  return {
    violatedFiles,
    reason: `scope_violation: ${parts.join("；")}。已拦截交付并暂停任务，请核实差异后决定撤销或显式恢复。`,
  };
}

export function formatScopeConstraintLines(spec: Pick<WorkTaskSpec, "allowedPaths" | "forbiddenPaths">): string {
  const lines: string[] = [];
  if (spec.allowedPaths?.length) lines.push(`- 仅允许修改以下路径：${spec.allowedPaths.join(", ")}`);
  if (spec.forbiddenPaths?.length) lines.push(`- 严禁修改以下路径：${spec.forbiddenPaths.join(", ")}`);
  return lines.length > 0 ? `[FILE SCOPE GUARD]\n${lines.join("\n")}\n[/FILE SCOPE GUARD]` : "";
}

export function sanitizeHandoffExcerpt(raw: string | null | undefined, maxChars: number): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return null;
  if (classifyLocalSensitivity(trimmed).level === "secret") return "[redacted sensitive content]";
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

function parseHandoffContext(raw: unknown): WorkHandoffContext | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.sourceWorkSessionId !== "string" || !o.sourceWorkSessionId.trim()) return null;
  const status = o.sourceStatus === "active" || o.sourceStatus === "paused" || o.sourceStatus === "completed" || o.sourceStatus === "cancelled"
    ? o.sourceStatus
    : "completed";
  return {
    sourceWorkSessionId: o.sourceWorkSessionId.trim(),
    sourceTitle: typeof o.sourceTitle === "string" ? o.sourceTitle : "",
    sourceExecutor: typeof o.sourceExecutor === "string" && o.sourceExecutor.trim() ? o.sourceExecutor.trim() : null,
    sourceAgentId: typeof o.sourceAgentId === "string" && o.sourceAgentId.trim() ? o.sourceAgentId.trim() : null,
    sourceStatus: status,
    worktreePath: typeof o.worktreePath === "string" && o.worktreePath.trim() ? o.worktreePath.trim() : null,
    branch: typeof o.branch === "string" && o.branch.trim() ? o.branch.trim() : null,
    changedFiles: Array.isArray(o.changedFiles)
      ? o.changedFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0).map((f) => f.trim().slice(0, 200)).slice(0, MAX_HANDOFF_CHANGED_FILES)
      : [],
    ...(typeof o.diffSummary === "string" && o.diffSummary.trim() ? { diffSummary: o.diffSummary.trim().slice(0, MAX_HANDOFF_DIFF_CHARS) } : {}),
    artifactSummary: typeof o.artifactSummary === "string" && o.artifactSummary.trim() ? o.artifactSummary.trim().slice(0, MAX_HANDOFF_ARTIFACT_SUMMARY_CHARS) : null,
    deliverySummary: typeof o.deliverySummary === "string" && o.deliverySummary.trim() ? o.deliverySummary.trim().slice(0, MAX_HANDOFF_DELIVERY_CHARS) : null,
  };
}

export function formatCrossWorkerHandoffBlock(ctx: WorkHandoffContext): string {
  const lines: string[] = [
    "[CROSS-WORKER HANDOFF]",
    `sourceWorkSessionId: ${ctx.sourceWorkSessionId}`,
    `sourceTitle: ${ctx.sourceTitle || "(untitled)"}`,
    `sourceExecutor: ${ctx.sourceExecutor ?? "unknown"}`,
    `sourceAgentId: ${ctx.sourceAgentId ?? "none"}`,
    `sourceStatus: ${ctx.sourceStatus}`,
  ];
  if (ctx.worktreePath) lines.push(`worktreePath: ${ctx.worktreePath}`);
  if (ctx.branch) lines.push(`branch: ${ctx.branch}`);
  if (ctx.changedFiles.length > 0) {
    const shown = ctx.changedFiles.slice(0, 30);
    const suffix = ctx.changedFiles.length > shown.length ? ` (+${ctx.changedFiles.length - shown.length} more)` : "";
    lines.push(`changedFiles: ${shown.join(", ")}${suffix}`);
  }
  if (ctx.diffSummary) {
    lines.push(`diffSummary:\n${ctx.diffSummary.slice(0, MAX_HANDOFF_DIFF_CHARS)}`);
  }
  if (ctx.artifactSummary) {
    lines.push(`artifacts:\n${ctx.artifactSummary.slice(0, MAX_HANDOFF_ARTIFACT_SUMMARY_CHARS)}`);
  }
  if (ctx.deliverySummary) {
    lines.push(`deliverySummary:\n${ctx.deliverySummary.slice(0, MAX_HANDOFF_DELIVERY_CHARS)}`);
  }
  const footer = "[/CROSS-WORKER HANDOFF]";
  const body = lines.join("\n");
  if (body.length + footer.length + 1 <= MAX_HANDOFF_BLOCK_CHARS) {
    return `${body}\n${footer}`;
  }
  const clipped = body.slice(0, Math.max(200, MAX_HANDOFF_BLOCK_CHARS - footer.length - 4));
  return `${clipped}…\n${footer}`;
}

export function normalizeWorkNodeId(raw?: string | null): string {
  const trimmed = typeof raw === "string" ? raw.trim().slice(0, 80) : "";
  if (!trimmed || trimmed.toLowerCase() === "local") return "local";
  return trimmed;
}

function retryCount(value: number = 0): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function parseDeliveryIntent(raw: WorkDeliveryIntent | null | undefined): WorkDeliveryIntent | null {
  if (!raw) return null;
  const p = raw.summaryPayload, card = raw.factCard;
  if (typeof raw.eventId !== "string" || !raw.eventId || typeof raw.deliveryKey !== "string"
    || !["pending", "claimed", "delivered", "suppressed"].includes(raw.state)
    || !["completed", "paused", "clarification", "waiting_for_device", "failed", "cancelled"].includes(raw.kind)
    || !["L0", "L1", "L2"].includes(raw.attentionLevel)
    || (raw.attentionLevel !== "L0" && (raw.kind === "completed") !== (raw.attentionLevel === "L1"))
    || (raw.attentionLevel === "L0" && raw.state !== "suppressed")
    || typeof raw.createdAt !== "string" || typeof raw.updatedAt !== "string"
    || !Number.isFinite(Date.parse(raw.createdAt)) || !Number.isFinite(Date.parse(raw.updatedAt))
    || (raw.state === "claimed" && (!raw.batchId || !Number.isFinite(Date.parse(raw.leaseUntil ?? ""))))
    || [raw.batchId, raw.leaseUntil, raw.deliveredMessageId, raw.approvalId].some((v) => v != null && typeof v !== "string")
    || (raw.state === "delivered" && !raw.deliveredMessageId)
    || (p != null && (typeof p.output !== "string" || !Number.isSafeInteger(p.length) || p.length < p.output.length
      || (p.artifactId !== undefined && typeof p.artifactId !== "string")
      || (p.trace && (typeof p.trace.traceId !== "string" || typeof p.trace.spanId !== "string"))))
    || (card != null && (card.kind !== "work_session" || !Array.isArray(card.items)
      || card.items.some((item) => !item || typeof item.label !== "string" || typeof item.status !== "string")))) return null;
  return { ...raw, approvalAlreadyNotified: raw.approvalAlreadyNotified === true };
}

export function parseTaskSpec(raw: string | null): WorkTaskSpec {
  if (!raw) return { goal: "", parentSessionId: null, pendingUpdates: [], nodeId: "local", nodePolicy: "local" };
  try {
    const p = JSON.parse(raw) as Partial<WorkTaskSpec>;
    const parsedNodeId = normalizeWorkNodeId(p.nodeId);
    const rawNodePolicy: NodeExecutionPolicy = typeof p.nodePolicy === "string" && VALID_NODE_POLICIES.has(p.nodePolicy as NodeExecutionPolicy)
      ? (p.nodePolicy as NodeExecutionPolicy)
      : (parsedNodeId !== "local" ? "pinned_node" : "local");
    return {
      sourceKind: p.sourceKind === "user_turn" || p.sourceKind === "routine" || p.sourceKind === "api" || p.sourceKind === "evolution" || p.sourceKind === "evolution_review"
        ? p.sourceKind : undefined,
      sourceMessageIds: Array.isArray(p.sourceMessageIds) ? p.sourceMessageIds.filter((id) => typeof id === "string") : undefined,
      sourceRevision: Number.isSafeInteger(p.sourceRevision) ? p.sourceRevision : undefined,
      reworkCount: retryCount(p.reworkCount),
      continuationCount: retryCount(p.continuationCount),
      internalReworkInstruction: typeof p.internalReworkInstruction === "string" ? p.internalReworkInstruction : undefined,
      lastAcceptance: p.lastAcceptance,
      shadowReview: p.shadowReview,
      deliveryIntent: parseDeliveryIntent(p.deliveryIntent),
      goal: typeof p.goal === "string" ? p.goal : "", parentSessionId: typeof p.parentSessionId === "string" ? p.parentSessionId : null,
      pendingUpdates: Array.isArray(p.pendingUpdates) ? p.pendingUpdates : [], profile: p.profile === "coding" ? "coding" : "general",
      pendingRevision: typeof p.pendingRevision === "number" && Number.isInteger(p.pendingRevision) ? p.pendingRevision : null,
      pauseReason: typeof p.pauseReason === "string" ? p.pauseReason : undefined,
      projectId: typeof p.projectId === "string" && p.projectId.trim() ? p.projectId.trim().toLowerCase() : null,
      taskKind: typeof p.taskKind === "string" && p.taskKind.trim() ? p.taskKind.trim().toLowerCase() : null,
      domain: typeof p.domain === "string" && p.domain.trim() ? p.domain.trim().toLowerCase() : null,
      temporaryOverrides: Array.isArray(p.temporaryOverrides) ? p.temporaryOverrides : [],
      sharedSideChatRuleIds: Array.isArray(p.sharedSideChatRuleIds) ? p.sharedSideChatRuleIds.map(String) : [],
      confirmedNotes: Array.isArray(p.confirmedNotes) ? p.confirmedNotes.filter((n) => typeof n === "string").slice(-12) : [],
      clarificationCount: p.clarificationCount ?? 0, allowRestrictedModelEgress: p.allowRestrictedModelEgress === true,
      pendingClarification: p.pendingClarification && typeof p.pendingClarification.question === "string"
        ? {
            question: p.pendingClarification.question,
            requestedAt: String(p.pendingClarification.requestedAt ?? ""),
            ...(typeof (p.pendingClarification as { suggestedAnswer?: unknown }).suggestedAnswer === "string" && (p.pendingClarification as { suggestedAnswer?: string }).suggestedAnswer!.trim()
              ? { suggestedAnswer: (p.pendingClarification as { suggestedAnswer: string }).suggestedAnswer.trim() }
              : {}),
          }
        : null,
      confirmedAnswers: p.confirmedAnswers && typeof p.confirmedAnswers === "object" && !Array.isArray(p.confirmedAnswers)
        ? Object.fromEntries(Object.entries(p.confirmedAnswers as Record<string, unknown>).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => [k, String(v).trim()]))
        : undefined,
      executor: typeof p.executor === "string" && VALID_EXECUTOR_CHOICES.has(p.executor) ? (p.executor as WorkExecutorChoice) : undefined,
      acpAgentId: typeof p.acpAgentId === "string" && p.acpAgentId.trim() ? p.acpAgentId.trim() : null,
      cwd: typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : null,
      requireHardBudgetCap: p.requireHardBudgetCap === true,
      externalConversationId: typeof p.externalConversationId === "string" && p.externalConversationId.trim() ? p.externalConversationId.trim() : null,
      worktreePath: typeof p.worktreePath === "string" && p.worktreePath.trim() ? p.worktreePath.trim() : null,
      worktreeBranch: typeof p.worktreeBranch === "string" && p.worktreeBranch.trim() ? p.worktreeBranch.trim().slice(0, 160) : null,
      changedFiles: Array.isArray(p.changedFiles)
        ? p.changedFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0).map((f) => f.trim().slice(0, 200)).slice(0, MAX_HANDOFF_CHANGED_FILES)
        : undefined,
      diffSummary: typeof p.diffSummary === "string" && p.diffSummary.trim() ? p.diffSummary.trim().slice(0, 2000) : null,
      handoffFromWorkSessionId: typeof p.handoffFromWorkSessionId === "string" && p.handoffFromWorkSessionId.trim() ? p.handoffFromWorkSessionId.trim() : null,
      handoffContext: parseHandoffContext(p.handoffContext),
      nodeId: parsedNodeId,
      requestedNodeId: typeof p.requestedNodeId === "string" && p.requestedNodeId.trim() ? p.requestedNodeId.trim() : null,
      nodePolicy: rawNodePolicy,
      waitingForNodeId: typeof p.waitingForNodeId === "string" && p.waitingForNodeId.trim() ? p.waitingForNodeId.trim().slice(0, 80) : null,
      waitingForDeviceSince: typeof p.waitingForDeviceSince === "string" && p.waitingForDeviceSince.trim() ? p.waitingForDeviceSince.trim() : null,
      waitingForDeviceReason: typeof p.waitingForDeviceReason === "string" && p.waitingForDeviceReason.trim() ? p.waitingForDeviceReason.trim().slice(0, 400) : null,
      allowedPaths: sanitizeScopePaths(p.allowedPaths),
      forbiddenPaths: sanitizeScopePaths(p.forbiddenPaths),
      scopeStatus: p.scopeStatus,
      locationHints: p.locationHints,
      scopeViolation: p.scopeViolation && typeof p.scopeViolation === "object" && Array.isArray(p.scopeViolation.violatedFiles) && typeof p.scopeViolation.reason === "string"
        ? {
            violatedFiles: p.scopeViolation.violatedFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0).slice(0, MAX_SCOPE_PATHS),
            reason: p.scopeViolation.reason.slice(0, 600),
          }
        : null,
      executionModeIntent: p.executionModeIntent === "readonly" || p.executionModeIntent === "workspace_write" || p.executionModeIntent === "host_default"
        ? p.executionModeIntent
        : undefined,
      requireVerifiedBoundary: p.requireVerifiedBoundary === true ? true : undefined,
      backgroundApprovalPolicy: p.backgroundApprovalPolicy === "pause_and_release" || p.backgroundApprovalPolicy === "wait"
        ? p.backgroundApprovalPolicy
        : undefined,
      approvalGrantId: typeof p.approvalGrantId === "string" ? p.approvalGrantId : undefined,
      pendingApprovalId: typeof p.pendingApprovalId === "string" && p.pendingApprovalId.trim() ? p.pendingApprovalId.trim() : null,
      lastOutcome: p.lastOutcome && typeof p.lastOutcome === "object" && typeof (p.lastOutcome as { kind?: unknown }).kind === "string"
        ? { ...p.lastOutcome, notice: parseWorkNotice(p.lastOutcome.notice) }
        : null,
      lastFinalMessageText: typeof p.lastFinalMessageText === "string" && p.lastFinalMessageText.trim()
        ? p.lastFinalMessageText
        : null,
      lastExecutionBoundary: p.lastExecutionBoundary && typeof p.lastExecutionBoundary === "object"
        && (p.lastExecutionBoundary.environment === "readonly" || p.lastExecutionBoundary.environment === "isolated" || p.lastExecutionBoundary.environment === "host")
        ? {
            agentId: typeof p.lastExecutionBoundary.agentId === "string" ? p.lastExecutionBoundary.agentId : null,
            environment: p.lastExecutionBoundary.environment,
            verified: p.lastExecutionBoundary.verified === true,
            negotiatedMode: typeof p.lastExecutionBoundary.negotiatedMode === "string" ? p.lastExecutionBoundary.negotiatedMode : null,
          }
        : null,
      reviewBinding: p.reviewBinding && typeof p.reviewBinding === "object"
        && typeof p.reviewBinding.proposalId === "string" && p.reviewBinding.proposalId.trim()
        && typeof p.reviewBinding.headSha === "string" && p.reviewBinding.headSha.trim()
        && typeof p.reviewBinding.patchSha256 === "string" && p.reviewBinding.patchSha256.trim()
        ? {
            proposalId: p.reviewBinding.proposalId.trim(),
            headSha: p.reviewBinding.headSha.trim(),
            patchSha256: p.reviewBinding.patchSha256.trim(),
          }
        : null,
    };
  } catch { return { goal: "", parentSessionId: null, pendingUpdates: [], nodeId: "local", nodePolicy: "local" }; }
}
