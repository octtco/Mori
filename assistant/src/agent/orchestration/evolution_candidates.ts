import type { DreamEvolutionProposalDraft } from "./dreaming_service.ts";

export interface RootCause {
  rootCauseKey?: string;
  subsystem?: string;
  failureClass?: string;
  entrypoint?: string;
  invariant?: string;
}

const normalize = (s: unknown) => typeof s === "string" ? s.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ") : "";

export function rootCauseKey(draft: RootCause & {
  category?: string; suggestedFiles?: string[]; targetFiles?: string[]; summary: string;
}): string {
  const key = normalize(draft.rootCauseKey);
  if (key.length >= 3 && !/^(?:generic|unknown|default|other|misc|none|null|n\/a)$/.test(key)) return key;
  const files = (draft.suggestedFiles ?? draft.targetFiles ?? []).map(normalize).sort();
  return JSON.stringify([
    normalize(draft.subsystem) || files[0]?.split("/").at(-2) || draft.category,
    normalize(draft.failureClass) || draft.category,
    normalize(draft.entrypoint) || files.join(","),
    normalize(draft.invariant) || normalize(draft.summary),
  ]);
}

export function causeMetadata(input: Record<string, unknown>): RootCause {
  return Object.fromEntries(["rootCauseKey", "subsystem", "failureClass", "entrypoint", "invariant"]
    .filter(key => typeof input[key] === "string" && input[key].trim())
    .map(key => [key, normalize(input[key]).slice(0, 400)]));
}

const priorities = new Map<string, number>([
  ["task_blocked", 0], ["crash", 0],
  ["data_safety", 1], ["false_success", 1], ["security", 1],
  ["recurring", 2], ["reproducible", 2],
  ["measured_performance", 3], ["measured_simplification", 3],
  ["style", 4], ["cosmetic", 4], ["speculative", 4],
]);

const signals = {
  style: /(?<![a-z])(?:style|cosmetic|speculative|hypothetical|formatting)(?![a-z])|纯风格|代码风格|仅排版|推测性|假设性|无实证|纯样式|纯格式/g,
  blocked: /crash|stuck_running_trace|task[_ -]?block|user[_ -]?block|任务阻断|无法完成任务|阻断用户/g,
  safety: /false[_ -]?success|data[_ -]?(safety|loss|security)|假成功|虚假完成|数据安全|数据丢失|泄漏|越权/g,
  recurring: /reproducible|recurring|frequent|高频|反复出现|稳定复现/g,
  measured: /measured[_ -]?(performance|simplification)|实测|真实性能|简化收益|cache_efficiency_issue/g,
  suggestion: /优化|简化|风格|可能|性能|optimis|optimiz|simplif|performance/g,
};
// "no crash or data loss" shares a negation, "no crash but data loss" does not.
const tag = [signals.blocked, signals.safety, signals.recurring, signals.measured].map(re => re.source).join("|");
const alternative = new RegExp(`\\b(?:${tag})\\s+or\\s+$`);
const englishNegation = /(?:^|[\s,(])(?:no|not|without|never|non)(?:\s+(?:a|an|any|the|really|strictly|purely|merely|only|just|actually|clearly|stably|consistently|truly))?\s*$/i;
const chineseNegation = /(?:并非|不是|不属于|没有|并未|尚未|不曾|非|没|未|无)(?:发生|出现|属于|稳定|纯|明显|真正|任何)?\s*$/;

function hasUnnegatedMatch(text: string, re: RegExp): boolean {
  for (const clause of text.split(/[,;。.!?；，！？\n]/)) {
    for (const match of clause.matchAll(re)) {
      const prefix = clause.slice(0, match.index);
      if (!chineseNegation.test(prefix) && !englishNegation.test(prefix.replace(alternative, ""))) return true;
    }
  }
  return false;
}

export function proposalPriority(d: DreamEvolutionProposalDraft): number {
  const kind = normalize(d.failureClass);
  const priority = priorities.get(kind);
  if (priority !== undefined) return priority;
  const text = [kind, d.invariant, d.title, d.summary, d.rationale].join("。").toLowerCase();
  const has = (re: RegExp) => hasUnnegatedMatch(text, re);
  if (has(signals.style)) return 4;
  if (has(signals.blocked)) return 0;
  if (has(signals.safety)) return 1;
  if ((d.occurrences ?? 0) > 1 || has(signals.recurring)) return 2;
  if (has(signals.measured)) return 3;
  return !kind && d.category === "agent_code_fix" && !has(signals.suggestion) ? 2 : 4;
}

export function rankCandidates(drafts: readonly DreamEvolutionProposalDraft[]) {
  const merged = new Map<string, DreamEvolutionProposalDraft>();
  for (const draft of drafts) {
    const key = rootCauseKey(draft);
    const previous = merged.get(key);
    const best = previous && proposalPriority(previous) <= proposalPriority(draft) ? previous : draft;
    const refs = [...previous?.evidenceRefs ?? [], ...draft.evidenceRefs].map(r => r.trim()).filter(Boolean);
    merged.set(key, { ...best, rootCauseKey: key, evidenceRefs: [...new Set(refs)] });
  }
  return [...merged.values()].sort((a, b) => proposalPriority(a) - proposalPriority(b));
}
