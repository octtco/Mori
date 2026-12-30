import type { CognitiveAudience, CognitiveIndexRecord, CognitiveScope } from "../../types.ts";
import type { CognitiveIndex } from "./cognitive_index.ts";
import { normalizeScope } from "./markdown_vault.ts";

export interface TemporaryConstraintOverride {
  key?: string;
  suppressKeys?: string[];
  instruction: string;
  taskRevision: number;
}

export interface ConstraintSnapshot {
  conversationId: string;
  sideChatId?: string | null;
  sharedSideChatRuleIds?: readonly string[];
  projectId?: string | null;
  taskKind?: string | null;
  domain?: string | null;
  taskId?: string | null;
  taskRevision?: number;
  temporaryOverrides?: readonly TemporaryConstraintOverride[];
}

export interface ResolvedRuleEntry {
  rule: CognitiveIndexRecord;
  decision: "applied" | "candidate";
}

export interface SuppressedRuleEntry {
  rule: CognitiveIndexRecord;
  reason: "temporary_override" | "dominated_by_more_specific_scope" | "overridden_by_side_chat";
  byInstruction?: string;
  byRuleId?: string;
}

export interface ExcludedRuleEntry {
  rule: CognitiveIndexRecord;
  reason:
    | "revoked"
    | "visibility_side_chat"
    | "visibility_project"
    | "scope_project_mismatch"
    | "scope_domain_mismatch"
    | "scope_domain_missing"
    | "scope_audience_mismatch"
    | "scope_task_kind_mismatch"
    | "scope_task_kind_missing";
}

export interface ConstraintConflict {
  ruleKey: string;
  competingRules: CognitiveIndexRecord[];
  clarificationHint: string;
}

export interface ConstraintResolution {
  audience: CognitiveAudience;
  applied: CognitiveIndexRecord[];
  candidates: CognitiveIndexRecord[];
  suppressed: SuppressedRuleEntry[];
  excluded: ExcludedRuleEntry[];
  conflicts: ConstraintConflict[];
  activeOverrides: TemporaryConstraintOverride[];
  excludedCount: number;
}

export const CONVERSATIONAL_GLOBAL_DOMAINS: ReadonlySet<string> = new Set([
  "communication",
  "chat",
  "general",
  "style",
  "response",
  "writing",
  "conversation",
  "reply",
  "tone",
  "format",
  "沟通",
  "聊天",
  "通用",
  "风格",
  "回复",
  "表达",
  "写作",
]);

function normVal(v: string | null | undefined): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim().toLowerCase();
  return trimmed || null;
}

function scopeDimensions(scope: CognitiveScope): Array<[string, string]> {
  const n = normalizeScope(scope);
  return Object.entries(n).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0);
}

/** Returns true iff `broader` is a strict subset of `narrower` (same values on all shared dimensions + fewer dims). */
function isStrictSubsetScope(broader: CognitiveScope, narrower: CognitiveScope): boolean {
  const bDims = scopeDimensions(broader);
  const nMap = new Map(scopeDimensions(narrower));
  if (bDims.length >= nMap.size) return false;
  return bDims.every(([k, v]) => nMap.get(k) === v);
}

function sameScope(a: CognitiveScope, b: CognitiveScope): boolean {
  const aDims = scopeDimensions(a), bDims = scopeDimensions(b);
  if (aDims.length !== bDims.length) return false;
  const bMap = new Map(bDims);
  return aDims.every(([k, v]) => bMap.get(k) === v);
}

/**
 * Shared single-source constraint resolver for main chat (companion), side chats, workers, and external executors.
 * Enforces:
 * - Hard visibility boundary (A09 / R04: unshared side_chat rules never leak to main chat or workers)
 * - Hard scope boundary (A04 / A05: projectId & taskKind isolation)
 * - Foreground candidate rules when projectId is known & taskKind is unknown (R01)
 * - Strict subset specificity + intersecting-scope conflict detection without last-write-wins overwrite (A06)
 * - Per-taskRevision temporary overrides with cross-key suppression (A02 / A03)
 */
export function resolveConstraints(
  index: CognitiveIndex,
  snapshot: ConstraintSnapshot,
  audience: CognitiveAudience,
): ConstraintResolution {
  const projectId = normVal(snapshot.projectId);
  const rawTaskKind = normVal(snapshot.taskKind);
  const taskKind = rawTaskKind === "unknown" ? null : rawTaskKind;
  const domain = normVal(snapshot.domain);
  const sideChatId = snapshot.sideChatId?.trim() || null;
  const sharedRuleIds = new Set(snapshot.sharedSideChatRuleIds ?? []);
  const taskRevision = snapshot.taskRevision ?? 1;

  const excluded: ExcludedRuleEntry[] = [];
  const activeRules: CognitiveIndexRecord[] = [];
  for (const r of index.listItems({ kind: "rule", state: "active" })) {
    // Double-check against revocations tombstone registry (A10 / T5)
    if (index.vault.isRevoked({ itemId: r.itemId, sourceRefs: r.sourceRefs, contentHash: r.contentHash })) {
      excluded.push({ rule: r, reason: "revoked" });
      continue;
    }
    activeRules.push(r);
  }

  const matched: CognitiveIndexRecord[] = [];
  const candidates: CognitiveIndexRecord[] = [];
  let excludedCount = 0;

  for (const rule of activeRules) {
    // 1. Visibility gate (HARD)
    if (rule.visibility.kind === "side_chat") {
      const inSameSideChat = audience === "side_chat" && sideChatId !== null && rule.visibility.id === sideChatId;
      const explicitlyShared = sharedRuleIds.has(rule.itemId);
      if (!inSameSideChat && !explicitlyShared) {
        excludedCount += 1;
        excluded.push({ rule, reason: "visibility_side_chat" });
        continue;
      }
    } else if (rule.visibility.kind === "project") {
      if (!projectId || normVal(rule.visibility.id) !== projectId) {
        excludedCount += 1;
        excluded.push({ rule, reason: "visibility_project" });
        continue;
      }
    }

    // 2. Scope gate (HARD)
    const ruleProject = normVal(rule.scope.projectId);
    const ruleTaskKind = normVal(rule.scope.taskKind);
    const ruleDomain = normVal(rule.scope.domain);
    const ruleAudience = normVal(rule.scope.audience);

    if (ruleProject && ruleProject !== projectId) {
      excludedCount += 1;
      excluded.push({ rule, reason: "scope_project_mismatch" });
      continue;
    }
    if (ruleDomain && domain && ruleDomain !== domain) {
      excludedCount += 1;
      excluded.push({ rule, reason: "scope_domain_mismatch" });
      continue;
    }
    if (ruleDomain && !domain) {
      const isForegroundChat = audience === "companion" || audience === "side_chat";
      const isGlobalChatRule = rule.visibility.kind === "global"
        && (CONVERSATIONAL_GLOBAL_DOMAINS.has(ruleDomain) || (!ruleProject && !ruleTaskKind));
      const isSideChatConversationalRule = rule.visibility.kind === "side_chat"
        && CONVERSATIONAL_GLOBAL_DOMAINS.has(ruleDomain)
        && !ruleProject
        && !ruleTaskKind;
      if (!isForegroundChat || (!isGlobalChatRule && !isSideChatConversationalRule)) {
        excludedCount += 1;
        excluded.push({ rule, reason: "scope_domain_missing" });
        continue;
      }
    }
    if (ruleAudience && ruleAudience !== audience) {
      excludedCount += 1;
      excluded.push({ rule, reason: "scope_audience_mismatch" });
      continue;
    }

    if (ruleTaskKind) {
      if (taskKind) {
        if (ruleTaskKind !== taskKind) {
          excludedCount += 1;
          excluded.push({ rule, reason: "scope_task_kind_mismatch" });
          continue;
        }
      } else if (audience === "companion" && projectId && ruleProject === projectId) {
        // R01: projectId known + taskKind unknown in foreground -> inject as labeled candidate rule (0 extra model calls).
        candidates.push(rule);
        continue;
      } else {
        excludedCount += 1;
        excluded.push({ rule, reason: "scope_task_kind_missing" });
        continue;
      }
    }

    matched.push(rule);
  }

  // 3. Group by ruleKey -> strict subset precedence & intersecting scope conflict detection (A06 / R04)
  const byKey = new Map<string, CognitiveIndexRecord[]>();
  for (const r of matched) {
    const groupKey = r.ruleKey ?? r.itemId;
    const list = byKey.get(groupKey) ?? [];
    list.push(r);
    byKey.set(groupKey, list);
  }

  const preOverrideApplied: CognitiveIndexRecord[] = [];
  const suppressed: SuppressedRuleEntry[] = [];
  const conflicts: ConstraintConflict[] = [];

  for (const [ruleKey, group] of byKey.entries()) {
    if (group.length === 1) {
      preOverrideApplied.push(group[0]!);
      continue;
    }

    // Inside a side_chat, a side_chat-visible rule overrides non-side_chat rules with identical scope (R04).
    const survivingVisibility: CognitiveIndexRecord[] = [];
    for (const candidate of group) {
      if (audience === "side_chat" && candidate.visibility.kind !== "side_chat") {
        const localOverride = group.find(
          (other) => other.visibility.kind === "side_chat" && (sameScope(candidate.scope, other.scope) || isStrictSubsetScope(candidate.scope, other.scope)),
        );
        if (localOverride) {
          suppressed.push({ rule: candidate, reason: "overridden_by_side_chat", byRuleId: localOverride.itemId });
          continue;
        }
      }
      survivingVisibility.push(candidate);
    }

    // Strict subset scope dominance (e.g. {projectId, taskKind} dominates {projectId} and {taskKind}).
    const maximal: CognitiveIndexRecord[] = [];
    for (const r of survivingVisibility) {
      const dominator = survivingVisibility.find((other) => other.itemId !== r.itemId && isStrictSubsetScope(r.scope, other.scope));
      if (dominator) {
        suppressed.push({ rule: r, reason: "dominated_by_more_specific_scope", byRuleId: dominator.itemId });
      } else {
        maximal.push(r);
      }
    }

    if (maximal.length === 1) {
      preOverrideApplied.push(maximal[0]!);
    } else if (maximal.length > 1) {
      // Intersecting scopes with different requirements -> surface explicit conflict, NEVER last-write-wins (A06).
      const summaries = maximal.map((r) => `「${r.body.slice(0, 60)}」(${JSON.stringify(r.scope)})`).join(" 与 ");
      conflicts.push({
        ruleKey,
        competingRules: maximal,
        clarificationHint: `检测到交叉范围规则冲突（${ruleKey}）：${summaries}。请只针对本次交付确认采用哪条规则，不会自动覆盖原有长期规则。`,
      });
    }
  }

  // 4. Per-taskRevision temporary overrides + cross-key suppression (A02 / A03)
  const activeOverrides = (snapshot.temporaryOverrides ?? []).filter((ov) => ov.taskRevision === taskRevision);
  const applied: CognitiveIndexRecord[] = [];

  for (const rule of preOverrideApplied) {
    const overriding = activeOverrides.find((ov) => {
      if (ov.key && rule.ruleKey && ov.key === rule.ruleKey) return true;
      if (ov.suppressKeys?.length && rule.ruleKey && ov.suppressKeys.includes(rule.ruleKey)) return true;
      return false;
    });
    if (overriding) {
      suppressed.push({ rule, reason: "temporary_override", byInstruction: overriding.instruction });
    } else {
      applied.push(rule);
    }
  }

  // Deterministic ordering by ruleKey then itemId (Prompt-Cache stable!)
  applied.sort((a, b) => (a.ruleKey ?? a.itemId).localeCompare(b.ruleKey ?? b.itemId) || a.itemId.localeCompare(b.itemId));
  candidates.sort((a, b) => (a.ruleKey ?? a.itemId).localeCompare(b.ruleKey ?? b.itemId) || a.itemId.localeCompare(b.itemId));

  return { audience, applied, candidates, suppressed, excluded, conflicts, activeOverrides, excludedCount };
}

/**
 * Formats resolved constraints for either Companion turn context or Worker/External Task Brief,
 * returning the highest dataClass across ALL actually emitted sections (applied rules,
 * companion candidates, and conflict competing-rule summaries) so restricted content never downgrades.
 */
export function formatConstraintsForPromptWithMeta(resolution: ConstraintResolution): {
  text: string;
  dataClass: "public" | "personal" | "restricted";
  includedRules: CognitiveIndexRecord[];
} {
  const sections: string[] = [];
  const includedRules: CognitiveIndexRecord[] = [];

  if (resolution.applied.length > 0) {
    includedRules.push(...resolution.applied);
    const lines = resolution.applied.map((r) => `- [${r.itemId}@v${r.version} | ${r.ruleKey ?? "rule"}] ${r.body}`);
    sections.push(`[ACTIVE CONSTRAINTS]\n${lines.join("\n")}\n[/ACTIVE CONSTRAINTS]`);
  }

  if (resolution.activeOverrides.length > 0) {
    const lines = resolution.activeOverrides.map((ov) => `- (仅本次任务生效，不修改长期规则) ${ov.instruction}`);
    sections.push(`[TASK TEMPORARY OVERRIDES]\n${lines.join("\n")}\n[/TASK TEMPORARY OVERRIDES]`);
  }

  if (resolution.candidates.length > 0 && resolution.audience === "companion") {
    includedRules.push(...resolution.candidates);
    const lines = resolution.candidates.map((r) => {
      const tk = r.scope.taskKind ?? "general";
      return `- [CANDIDATE RULE — 仅当意图匹配任务类型 ${tk} 时采用 | ${r.itemId}@v${r.version}] ${r.body}`;
    });
    sections.push(`[CANDIDATE RULES]\n${lines.join("\n")}\n[/CANDIDATE RULES]`);
  }

  if (resolution.conflicts.length > 0) {
    for (const c of resolution.conflicts) includedRules.push(...c.competingRules);
    const lines = resolution.conflicts.map((c) => `- ${c.clarificationHint}`);
    sections.push(`[CONSTRAINT CONFLICTS — 请先向用户确认一次]\n${lines.join("\n")}\n[/CONSTRAINT CONFLICTS]`);
  }

  const text = sections.join("\n\n");
  const dataClass: "public" | "personal" | "restricted" = !text
    ? "public"
    : includedRules.some((r) => r.classification === "restricted")
      ? "restricted"
      : "personal";

  return { text, dataClass, includedRules };
}

export function formatConstraintsForPrompt(resolution: ConstraintResolution): string {
  return formatConstraintsForPromptWithMeta(resolution).text;
}
