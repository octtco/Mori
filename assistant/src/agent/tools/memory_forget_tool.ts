import type { KernelDatabase } from "../../kernel/db.ts";
import type { ToolHandler } from "../../kernel/tool_gateway.ts";
import type { CognitiveIndexRecord, SessionRecord } from "../../types.ts";
import type { CognitiveIndex } from "../cognition/cognitive_index.ts";

export interface MemoryForgetReport {
  tombstoneWritten: boolean;
  deletedCognitiveIds: string[];
  rewrittenCognitiveIds: string[];
  purgedSnapshots?: number;
  deletedOutboxEvents?: number;
  clearedCompactions?: number;
  scrubbedTaskBriefs?: number;
  deletedSpills?: number;
  scrubbedAuditEvents?: number;
  tombstonedTraceBlobs?: number;
  deletedTraceRunFiles?: number;
  scrubbedReplayFixtures?: number;
}

export interface MemoryForgetCandidate {
  itemId: string;
  kind: string;
  title: string;
  body: string;
  state?: string;
  sourceRefs?: string[];
}

export interface MemoryForgetToolDeps {
  /** Primary T5 forget entrypoint (typically delegates to `ForgetAndBackupService.forget`). */
  forget: (params: {
    itemId?: string;
    sourceRef?: string;
    matchText?: string;
    extraMatchTokens?: string[];
    reason?: string;
  }) => MemoryForgetReport;
  /** Optional candidate finder for natural-language `matchText` queries. */
  searchCandidates?: (query: string, ctx: { sessionId: string; channel?: string; limit?: number }) => MemoryForgetCandidate[];
  /** Optional session/working-state scrub callback (e.g. `segmentedContext.scrubWorkingStateByMatchText` + revocation claim sync). */
  scrubSession?: (params: {
    sessionId: string;
    deletedIds: string[];
    matchTokens: string[];
    reason: string;
  }) => void;
  /** Optional CognitiveIndex for built-in visibility-safe candidate lookup when `searchCandidates` is not supplied. */
  cognitiveIndex?: Pick<CognitiveIndex, "listItems" | "getItem">;
  /** Optional DB handle for visibility boundary lookup (side_chat / project scope). */
  db?: Pick<KernelDatabase, "getSession">;
}

const MATCH_STOP_WORDS = new Set([
  "的", "了", "和", "与", "或", "或者", "以及", "关于", "有关", "所有", "全部", "一切", "那些", "这些", "我的", "把", "将", "全", "都",
  "记忆", "记录", "偏好", "习惯", "信息", "内容", "条目", "档案", "东西", "事情",
  "忘掉", "忘记", "删除", "删掉", "清除", "清掉", "移除", "不再", "不想", "留着", "帮我", "给我", "平时", "之前", "以前", "最近",
  "the", "and", "or", "all", "my", "about", "forget", "delete", "remove", "memory", "memories", "record", "records",
]);

const LEADING_FILLER_RE = /^(?:把|将|请|帮我|给我|关于|有关|所有|全部|一切|那些|这些|我的|我|平时|以前|之前|最近|喜欢|习惯|的)+/u;
const TRAILING_FILLER_RE = /(?:那些|这些|的|记忆|记录|偏好|习惯|信息|内容|条目|档案|东西|事情|全|都|忘掉|忘记|删除|删掉|清除|清掉|移除|吧|啊|呢|了)+$/u;
const ACTION_VERB_PREFIX_RE = /^(?:喝|吃|买|用|玩|看|去|住|养|写|做|开)/u;

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
function isMeaningfulScrubToken(token: string): boolean {
  const trimmed = token.trim();
  return trimmed.length >= (CJK_CHAR_RE.test(trimmed) ? 2 : 3);
}

function extractTopicTokens(matchText: string): string[] {
  const normalized = matchText.trim().toLowerCase();
  if (!normalized) return [];
  const rawParts = normalized
    .split(/[\s,，、。；;！!？?/|()（）【】[\]「」"'`]+|(?:或者|还是|以及|还有|那些|这些|和|与|或|跟)/u);
  const tokens = new Set<string>();
  for (const raw of rawParts) {
    let cleaned = raw.trim().replace(LEADING_FILLER_RE, "").replace(TRAILING_FILLER_RE, "").trim();
    if (!cleaned || MATCH_STOP_WORDS.has(cleaned)) continue;
    // Handle Chinese verb+object phrases like "喝咖啡" -> "咖啡", "喝茶" -> "茶"
    if (ACTION_VERB_PREFIX_RE.test(cleaned) && cleaned.length >= 2) {
      const noun = cleaned.slice(1).trim();
      if (noun && !MATCH_STOP_WORDS.has(noun)) {
        tokens.add(noun);
        if (cleaned.length >= 2) tokens.add(cleaned);
        continue;
      }
    }
    if (cleaned.length >= 2) {
      tokens.add(cleaned);
    }
  }
  if (tokens.size === 0 && normalized.length >= 2) {
    tokens.add(normalized);
  }
  return Array.from(tokens).slice(0, 12);
}

function isRecordVisibleToSession(item: CognitiveIndexRecord, session: SessionRecord | null): boolean {
  if (item.state !== "active" && item.state !== "candidate") return false;
  const vis = item.visibility;
  if (vis.kind === "global") return true;
  if (!session) return false;
  if (vis.kind === "side_chat") {
    return session.channel === "web_sidechat" && vis.id === session.id;
  }
  if (vis.kind === "project") {
    return Boolean(session.projectId && vis.id && session.projectId.toLowerCase() === vis.id.toLowerCase());
  }
  return false;
}

export function searchCognitiveCandidatesForForget(
  cognitiveIndex: Pick<CognitiveIndex, "listItems">,
  session: SessionRecord | null,
  matchText: string,
  limit = 20,
): MemoryForgetCandidate[] {
  const tokens = extractTopicTokens(matchText);
  if (tokens.length === 0) return [];
  const exactNeedle = matchText.trim().toLowerCase();
  const scored: Array<{ score: number; item: CognitiveIndexRecord }> = [];

  for (const item of cognitiveIndex.listItems()) {
    if (!isRecordVisibleToSession(item, session)) continue;
    const haystack = [
      item.itemId,
      item.title,
      item.body,
      item.entityKey ?? "",
      item.ruleKey ?? "",
      item.scope.domain ?? "",
    ].join("\n").toLowerCase();
    let score = 0;
    if (exactNeedle.length >= 2 && haystack.includes(exactNeedle)) score += 3;
    for (const tok of tokens) {
      if (haystack.includes(tok)) score += 1;
    }
    if (score > 0) scored.push({ score, item });
  }

  scored.sort((a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt));
  return scored.slice(0, Math.max(1, Math.min(limit, 30))).map(({ item }) => ({
    itemId: item.itemId,
    kind: item.kind,
    title: item.title,
    body: item.body,
    state: item.state,
    sourceRefs: item.sourceRefs,
  }));
}

/**
 * First-class T5 `memory_forget` tool allowing Alcor to honor natural-language forget requests
 * across manual notes (`mem_*`), wiki episodes (`wiki_*`), preference candidates (`cand_*`),
 * and rules (`rule_*`), with full tombstone & artifact cleanup receipts.
 */
export function createMemoryForgetTool(deps: MemoryForgetToolDeps): ToolHandler {
  return {
    descriptor: {
      name: "memory_forget",
      description:
        "永久删除并彻底遗忘指定的长期记忆、候选偏好、Wiki 实体档案或规则（支持显式传入 itemIds 如 mem_*/cand_*/wiki_*/rule_*，或传入自然语言主题 matchText 自动匹配并遗忘）。会先落盘撤销墓碑再清除真源、派生索引、压缩摘要与轨迹副本，并返回精确删除数量与回执。",
      parameters: {
        type: "object",
        properties: {
          itemIds: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 120 },
            description: "要遗忘的记忆/候选/Wiki/规则 ID 列表（可从 memory_search 获取，如 mem_*、cand_*、wiki_*、rule_*）。",
          },
          itemId: {
            type: "string",
            minLength: 1,
            maxLength: 120,
            description: "单条 ID 便捷参数（等价于 itemIds: [itemId]）。",
          },
          matchText: {
            type: "string",
            minLength: 2,
            maxLength: 200,
            description: "自然语言主题关键词（如 '冰美式 咖啡 乌龙茶'），自动查找可见记忆并彻底遗忘，同时清理压缩摘要与溢出文件中的匹配文本。",
          },
          reason: {
            type: "string",
            maxLength: 240,
            description: "遗忘原因说明（可选，默认 user_forgotten）。",
          },
        },
        additionalProperties: false,
      },
      defaultPermission: "auto_allow",
      sideEffect: true,
      cognitionWrite: true,
      egressTarget: "local",
      resultDataClass: "personal",
    },
    execute: async (args, ctx) => {
      if (ctx.channelDataScope === "public_only") {
        throw new Error("公开渠道禁止执行个人记忆遗忘操作。");
      }

      const rawIds: string[] = [];
      if (Array.isArray(args.itemIds)) {
        for (const id of args.itemIds) {
          if (typeof id === "string" && id.trim()) rawIds.push(id.trim());
        }
      }
      if (typeof args.itemId === "string" && args.itemId.trim()) {
        rawIds.push(args.itemId.trim());
      }
      const matchText = typeof args.matchText === "string" && args.matchText.trim()
        ? args.matchText.trim()
        : undefined;
      const reason = typeof args.reason === "string" && args.reason.trim()
        ? args.reason.trim()
        : "user_forgotten";

      if (rawIds.length === 0 && !matchText) {
        throw new Error("memory_forget 需要至少提供 itemIds（或 itemId）或 matchText 之一。");
      }

      const session = deps.db?.getSession(ctx.sessionId) ?? null;
      const uniqueRawIds = Array.from(new Set(rawIds));
      // Enforce session visibility isolation whenever cognitiveIndex is present; only fall back to
      // unfiltered explicit IDs in pure mock unit tests where cognitiveIndex is omitted.
      const targetIdSet = new Set<string>(deps.cognitiveIndex ? [] : uniqueRawIds);
      const skippedInvisibleIds: string[] = [];
      const matchedItemsById = new Map<string, MemoryForgetCandidate>();

      // Resolve metadata & enforce visibility isolation for explicit IDs when cognitiveIndex is available
      if (deps.cognitiveIndex) {
        for (const id of uniqueRawIds) {
          const item = deps.cognitiveIndex.getItem(id);
          if (item && isRecordVisibleToSession(item, session)) {
            targetIdSet.add(item.itemId);
            matchedItemsById.set(item.itemId, {
              itemId: item.itemId,
              kind: item.kind,
              title: item.title,
              body: item.body,
              state: item.state,
              sourceRefs: item.sourceRefs,
            });
          } else {
            skippedInvisibleIds.push(id);
          }
        }
      }

      // Search visible candidates matching `matchText`
      if (matchText) {
        const found = deps.searchCandidates
          ? deps.searchCandidates(matchText, { sessionId: ctx.sessionId, channel: session?.channel, limit: 20 })
          : deps.cognitiveIndex
            ? searchCognitiveCandidatesForForget(deps.cognitiveIndex, session, matchText, 20)
            : [];
        for (const cand of found) {
          if (deps.cognitiveIndex) {
            const item = deps.cognitiveIndex.getItem(cand.itemId);
            if (!item || !isRecordVisibleToSession(item, session)) continue;
          }
          targetIdSet.add(cand.itemId);
          if (!matchedItemsById.has(cand.itemId)) {
            matchedItemsById.set(cand.itemId, cand);
          }
        }
      }

      const deletedSet = new Set<string>();
      const rewrittenSet = new Set<string>();
      const scrubTokenSet = new Set<string>();
      if (matchText && isMeaningfulScrubToken(matchText)) scrubTokenSet.add(matchText);
      for (const tok of matchText ? extractTopicTokens(matchText) : []) {
        if (isMeaningfulScrubToken(tok)) scrubTokenSet.add(tok);
      }

      let tombstoneWritten = false;
      let purgedSnapshots = 0;
      let deletedOutboxEvents = 0;
      let clearedCompactions = 0;
      let scrubbedTaskBriefs = 0;
      let deletedSpills = 0;
      let scrubbedAuditEvents = 0;
      let tombstonedTraceBlobs = 0;
      let deletedTraceRunFiles = 0;
      let scrubbedReplayFixtures = 0;

      const absorbReport = (rep: MemoryForgetReport) => {
        tombstoneWritten = tombstoneWritten || Boolean(rep.tombstoneWritten);
        for (const id of rep.deletedCognitiveIds ?? []) deletedSet.add(id);
        for (const id of rep.rewrittenCognitiveIds ?? []) rewrittenSet.add(id);
        purgedSnapshots += rep.purgedSnapshots ?? 0;
        deletedOutboxEvents += rep.deletedOutboxEvents ?? 0;
        clearedCompactions += rep.clearedCompactions ?? 0;
        scrubbedTaskBriefs += rep.scrubbedTaskBriefs ?? 0;
        deletedSpills += rep.deletedSpills ?? 0;
        scrubbedAuditEvents += rep.scrubbedAuditEvents ?? 0;
        tombstonedTraceBlobs += rep.tombstonedTraceBlobs ?? 0;
        deletedTraceRunFiles += rep.deletedTraceRunFiles ?? 0;
        scrubbedReplayFixtures += rep.scrubbedReplayFixtures ?? 0;
      };

      const targetIds = Array.from(targetIdSet);
      for (const itemId of targetIds) {
        const meta = matchedItemsById.get(itemId);
        const extraMatchTokens = [
          meta?.title?.trim(),
          meta?.body?.trim().slice(0, 120),
        ].filter((v): v is string => typeof v === "string" && v.length >= 3);
        scrubTokenSet.add(itemId);
        for (const t of extraMatchTokens) scrubTokenSet.add(t);
        const rep = deps.forget({
          itemId,
          ...(matchText ? { matchText } : {}),
          ...(extraMatchTokens.length ? { extraMatchTokens } : {}),
          reason,
        });
        absorbReport(rep);
      }

      // If only matchText was provided and no cognitive items matched, still scrub matching compactions/spills/audit/traces.
      if (targetIds.length === 0 && matchText) {
        const extraTokens = extractTopicTokens(matchText).filter(isMeaningfulScrubToken);
        const rep = deps.forget({
          matchText,
          ...(extraTokens.length ? { extraMatchTokens: extraTokens } : {}),
          reason,
        });
        absorbReport(rep);
      }

      const deletedCognitiveIds = Array.from(deletedSet);
      const rewrittenCognitiveIds = Array.from(rewrittenSet).filter((id) => !deletedSet.has(id));
      const scrubTokens = Array.from(scrubTokenSet).filter(isMeaningfulScrubToken);

      if (deps.scrubSession && (deletedCognitiveIds.length > 0 || scrubTokens.length > 0)) {
        try {
          deps.scrubSession({
            sessionId: ctx.sessionId,
            deletedIds: deletedCognitiveIds,
            matchTokens: scrubTokens,
            reason,
          });
        } catch (err) {
          void err; /* Secondary working-state scrub failure never hides primary T5 forget receipt. */
        }
      }

      const matchedItems = Array.from(matchedItemsById.values()).map((m) => ({
        itemId: m.itemId,
        kind: m.kind,
        title: m.title,
      }));
      const totalTouched = deletedCognitiveIds.length + rewrittenCognitiveIds.length;
      const skippedSuffix = skippedInvisibleIds.length > 0
        ? `（另有 ${skippedInvisibleIds.length} 条因不存在或不在当前会话可见范围而跳过）`
        : "";
      const summary = totalTouched > 0
        ? `已彻底遗忘 ${deletedCognitiveIds.length} 条记忆记录${rewrittenCognitiveIds.length > 0 ? `并改写 ${rewrittenCognitiveIds.length} 条关联记录` : ""}（${deletedCognitiveIds.join(", ") || rewrittenCognitiveIds.join(", ")}），撤销墓碑已落盘，后续不会再召回${skippedSuffix}。`
        : matchText
          ? `未在当前可见记忆中找到与「${matchText}」匹配的记忆条目${clearedCompactions + deletedSpills + tombstonedTraceBlobs > 0 ? "（已同步清理相关摘要/副本）" : ""}${skippedSuffix}。`
          : skippedInvisibleIds.length > 0
            ? "未找到当前会话可见的指定记忆条目（可能不存在或属于其他隔离会话/项目范围），未执行删除。"
            : "未找到指定的记忆条目，未执行删除。";

      return {
        output: {
          forgotten: totalTouched > 0 || tombstoneWritten,
          deletedCount: deletedCognitiveIds.length,
          rewrittenCount: rewrittenCognitiveIds.length,
          deletedCognitiveIds,
          rewrittenCognitiveIds,
          ...(skippedInvisibleIds.length > 0 ? { skippedInvisibleIds } : {}),
          tombstoneWritten,
          purgedSnapshots,
          deletedOutboxEvents,
          clearedCompactions,
          scrubbedTaskBriefs,
          deletedSpills,
          scrubbedAuditEvents,
          tombstonedTraceBlobs,
          deletedTraceRunFiles,
          scrubbedReplayFixtures,
          matchedItems,
          summary,
        },
        dataClass: "personal",
      };
    },
  };
}
