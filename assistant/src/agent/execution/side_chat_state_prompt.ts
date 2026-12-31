import type { KernelDatabase } from "../../kernel/db.ts";
import type { SessionRecord, SideChatSpec } from "../../types.ts";
import { eligiblePersonaIdsForSpec, resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import type { PersonaMemoryBudgetRequest } from "./group_chat_orchestrator.ts";
import { computeBindingScope } from "./persona_memory_model.ts";
import { estimateConservativeMemoryTokens as tokens } from "./persona_memory_prompt.ts";
import { containsCredential, sameStateSource, SideChatStateCorruptError, SideChatStateUnavailableError,
  type SideChatStateDocument, type SideChatStateStore, type StateSource } from "./side_chat_state_store.ts";

export function stateSource(session: SessionRecord | null): StateSource | null {
  const { spec } = resolveSideChatCapabilities(session);
  if (!session || !spec || spec.mode === "standard" || session.status !== "active") return null;
  const participantPersonaIds = eligiblePersonaIdsForSpec(spec);
  if (!participantPersonaIds.length) return null;
  return { sessionId: session.id, mode: spec.mode, privacyMode: spec.privacyMode, participantPersonaIds,
    bindingScope: computeBindingScope(spec) };
}

export function verifyEvidence(db: KernelDatabase, src: StateSource, ids: Set<string>) {
  if (!ids.size) return true;
  const rows = db.raw.query<{ content: string }, string[]>(
    `SELECT content FROM messages WHERE session_id = ? AND id IN (${[...ids].map(() => "?").join(",")})
     AND status = 'committed' AND (? = 'local_only' OR data_class != 'restricted')
     AND json_valid(metadata_json) AND coalesce(json_extract(metadata_json,'$.superseded'),0) = 0
     AND coalesce(json_extract(metadata_json,'$.truncated'),0) = 0`,
  ).all(src.sessionId, ...ids, src.privacyMode);
  return rows.length === ids.size && rows.every(row => !containsCredential(row.content));
}

export function hasLiveEvidence(db: KernelDatabase, doc: SideChatStateDocument) {
  const ids = new Set(doc.events.flatMap(e => [...e.refs, ...e.batchRange]));
  if (doc.cursorMessageId) ids.add(doc.cursorMessageId);
  // Scene and summary also derive from the batch. Withhold the entire snapshot if its evidence went stale.
  return verifyEvidence(db, doc, ids);
}

export function readLiveState(db: KernelDatabase, store: SideChatStateStore, src: StateSource) {
  try {
    const doc = store.read(src.privacyMode, src.sessionId);
    if (!doc || !sameStateSource(doc, src)) return null;
    return hasLiveEvidence(db, doc) ? doc : null;
  } catch (err) {
    if (err instanceof SideChatStateCorruptError || err instanceof SideChatStateUnavailableError) return null;
    throw err;
  }
}

function sceneLines({ scene }: SideChatStateDocument) {
  return [scene.location && "地点：" + scene.location, scene.timeAtmosphere && "时间氛围：" + scene.timeAtmosphere,
    scene.ongoingActivity && "正在进行：" + scene.ongoingActivity,
    ...Object.entries(scene.characterStates).map(([name, state]) => name + "：" + state)].filter(Boolean);
}

export function formatStateForIllustration(doc: SideChatStateDocument) {
  return [...sceneLines(doc), ...doc.events.slice(-2).map(e => e.text)].join("；");
}

const boundary = "以上私下经历本群其他成员并不知情；是否隐瞒、装傻、暗中默契还是主动提及，完全按你的性格和当下处境自然决定，不要误以为其他人当时也在现场。";
export interface StatePromptRequest extends PersonaMemoryBudgetRequest {
  session: SessionRecord; spec: SideChatSpec; personaId: string;
}

export function projectStateForPrompt(db: KernelDatabase, store: SideChatStateStore, p: StatePromptRequest) {
  const budget = Math.min(1600, Math.floor(p.windowTokens * 0.12),
    p.windowTokens - p.baseInstructionTokens - p.maxOutputTokens - p.reservedHistoryTokens - 64);
  if (budget < 24) return "";
  const session = db.getSession(p.session.id);
  const current = stateSource(session);
  if (!current || (current.privacyMode === "standard" && session?.dataClass === "restricted")
    || !current.participantPersonaIds.includes(p.personaId) || current.privacyMode !== p.spec.privacyMode
    || current.bindingScope !== computeBindingScope(p.spec) || current.mode !== p.spec.mode) return "";
  const cross = p.spec.allowCrossSessionPersonaMemory !== false
    && resolveSideChatCapabilities(session).spec?.allowCrossSessionPersonaMemory !== false;
  const group = current.mode === "group_chat";
  const blocks = new Map<string, string[]>();
  let used = 0;
  let note = "";
  function add(doc: SideChatStateDocument, own: boolean) {
    let title: string;
    if (own) title = group ? "【本群当前场景与已发生的事（在场成员都知道）】" : "【当前对话场景与剧情状态】";
    else if (doc.mode === "chat_only") title = group ? "【你与用户的私下经历（仅你和用户知道，本群其他人当时不在场）】" : "【你与用户的其他私聊经历】";
    else title = group ? "【你参与的其他群聊经历（本群其他人未必在场）】" : "【你参与过的群聊经历】";
    const lines = own ? sceneLines(doc) : [];
    if (doc.summary) lines.push("前情：" + doc.summary);
    for (const e of doc.events.slice(own ? -8 : -3).reverse()) lines.push(e.text + (e.secret ? "（用户曾嘱咐保密）" : ""));
    for (const raw of lines) {
      const line = "- " + raw.replace(/[【】#`]/g, "");
      const extra = !own && group && !note ? boundary : "";
      const cost = tokens(line) + tokens(extra) + (blocks.has(title) ? 0 : tokens(title));
      if (used + cost > budget) continue;
      if (!blocks.has(title)) blocks.set(title, []);
      blocks.get(title)!.push(line);
      used += cost;
      if (extra) note = extra;
    }
  }
  const own = readLiveState(db, store, current);
  if (own) add(own, true);
  if (cross && used + 24 < budget) {
    const others: SideChatStateDocument[] = [];
    // Authorize against live DB records BEFORE opening any file. Never use a directory scan for prompt projection.
    for (const candidate of db.listSessions("bot", { includeSideChats: true })) {
      if (candidate.id === current.sessionId || candidate.channel !== "web_sidechat") continue;
      const src = stateSource(candidate);
      if (!src || (src.privacyMode === "standard" && candidate.dataClass === "restricted")
        || src.privacyMode !== current.privacyMode || src.bindingScope !== current.bindingScope
        || !src.participantPersonaIds.includes(p.personaId)) continue;
      const doc = readLiveState(db, store, src);
      if (doc) others.push(doc);
    }
    for (const doc of others.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) add(doc, false);
  }
  return [...Array.from(blocks, ([title, lines]) => [title, ...lines].join("\n")), note].filter(Boolean).join("\n\n");
}
