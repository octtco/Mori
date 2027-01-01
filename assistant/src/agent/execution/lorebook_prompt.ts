import type { MessageRecord, SideChatPrivacyMode } from "../../types.ts";
import type { PersonaMemoryBudgetRequest } from "./group_chat_orchestrator.ts";
import type { LorebookDocument, LorebookEntry, LorebookEntryKind } from "./lorebook_store.ts";
import { eligibleStageMessage } from "./persona_stage_model.ts";
import type { PersonaStageLevel } from "./persona_stage_store.ts";
import { estimateConservativeMemoryTokens as tokens } from "./persona_memory_prompt.ts";
import { hasSecret } from "./private_json_store.ts";

interface Selection {
  lorebooks: readonly LorebookDocument[];
  speakerId: string;
  privacyMode: SideChatPrivacyMode;
  currentStage: PersonaStageLevel;
  recentMessages: readonly MessageRecord[];
}
interface Match {
  lorebookId: string;
  lorebookName: string;
  entry: LorebookEntry;
  matchedKeywords: string[];
}

const rank = { always: 0, stage: 1, keyword: 2 };
const headers = {
  always: "【世界背景与常驻设定】",
  stage: "【当前关系与相处分寸】",
  keyword: "【当前涉及的地点与线索】",
};
const normalize = (text: string) => text.normalize("NFKC").trim().toLowerCase();

function recentText({ recentMessages, privacyMode }: Selection) {
  const text: string[] = [];
  let users = 0;
  for (let i = recentMessages.length - 1; i >= 0 && text.length < 6 && users < 3; i--) {
    const m = recentMessages[i]!;
    if (!eligibleStageMessage(m, privacyMode)) continue;
    if (m.role === "user") users++;
    text.push(normalize(m.content));
  }
  return text.reverse().join("\n");
}

export function selectMatchedLorebookEntries(input: Selection) {
  const { speakerId, currentStage, privacyMode } = input;
  const search = recentText(input);
  const matched: Match[] = [];
  for (const book of input.lorebooks) {
    if (!book.enabled || book.privacyMode !== privacyMode || (book.scope !== "global" && !book.personaIds.includes(speakerId))) continue;
    for (const entry of book.entries) {
      if (!entry.enabled || (entry.personaId && entry.personaId !== speakerId)) continue;
      let matchedKeywords: string[] = [];
      if (entry.kind === "stage") {
        const range = entry.stageRange;
        if (!range || currentStage < range.min || currentStage > (range.max ?? 3)) continue;
      } else if (entry.kind === "keyword") {
        matchedKeywords = entry.keywords!.filter(k => normalize(k) && search.includes(normalize(k)));
        if (!matchedKeywords.length) continue;
      }
      matched.push({ lorebookId: book.id, lorebookName: book.name, entry, matchedKeywords });
    }
  }
  return matched.sort((a, b) => rank[a.entry.kind] - rank[b.entry.kind] || b.entry.priority - a.entry.priority);
}

function sanitizeLorebookLine(raw: string) {
  if (hasSecret(raw)) return "";
  const line = raw.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/[【】#\x60\[\]]/g, "")
    .replace(/阶段\s*[123]|\bstage\s*[:=]\s*[123]\b|\bS[123]\b/gi, " ")
    .replace(/\s+/g, " ").trim();
  return hasSecret(line) ? "" : line;
}

export function projectLorebookForPrompt(input: Selection & PersonaMemoryBudgetRequest) {
  const budget = Math.min(2200, Math.floor(input.windowTokens * 0.16),
    input.windowTokens - input.baseInstructionTokens - input.maxOutputTokens - input.reservedHistoryTokens - 64);
  if (budget < 24) return "";
  let output = "";
  let previous: LorebookEntryKind | undefined;
  for (const { entry } of selectMatchedLorebookEntries(input)) {
    const line = sanitizeLorebookLine(entry.content);
    if (!line) continue;
    const header = entry.kind === previous ? "\n" : (output ? "\n\n" : "") + headers[entry.kind] + "\n";
    const prefix = output + header + "- ";
    // Preserve the highest-priority prefix even if its last entry alone exceeds the budget.
    let text = line;
    if (tokens(prefix + line) > budget) {
      const chars = Array.from(line);
      let lo = 0, hi = chars.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (tokens(prefix + chars.slice(0, mid).join("") + "…") <= budget) lo = mid;
        else hi = mid - 1;
      }
      if (!lo) break;
      text = chars.slice(0, lo).join("") + "…";
    }
    output = prefix + text;
    previous = entry.kind;
    if (text !== line) break;
  }
  return output;
}
