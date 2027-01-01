import { createHash } from "node:crypto";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern, type KernelGateway } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { MessageRecord, ModelStreamRequest, PersonaCard, SideChatSpec } from "../../types.ts";
import { isTruncatedFinishReason } from "../model_wire/conversation.ts";
import { resolveContextWindow } from "../model_wire/token_estimation.ts";
import { checkBinding, streamBoundModel, streamLocalPresetInference } from "./side_chat_model.ts";
import { estimateConservativeMemoryTokens } from "./persona_memory_prompt.ts";
import {
  isDiscreetAllowedKind,
  PERSONA_MEMORY_LIMITS,
  type PersonaMemoryEntry,
  type PersonaMemoryEntryKind,
  type PersonaMemorySensitivity,
} from "./persona_memory_store.ts";

type ExtractedEntry = Omit<PersonaMemoryEntry, "entryId" | "userEdited" | "excludeFromGroups">;

export interface DistillationTurn {
  userMessage: MessageRecord;
  assistantMessages: MessageRecord[];
}

export interface DirectDistillationResult {
  entries: ExtractedEntry[];
  consumedMessages: MessageRecord[];
  skippedOversized?: boolean;
}

export interface GroupDistillationResult {
  shared: ExtractedEntry[];
  personalByPersona: Map<string, ExtractedEntry[]>;
  consumedMessages: MessageRecord[];
  skippedOversized?: boolean;
}

const DIRECT_ENTRY_KEYS = new Set(["kind", "sensitivity", "text", "refs"]);
const GROUP_SHARED_KEYS = new Set(["kind", "sensitivity", "text", "refs"]);
const GROUP_PERSONAL_KEYS = new Set(["speaker", "kind", "sensitivity", "text", "refs"]);
const DIRECT_KINDS = new Set<PersonaMemoryEntryKind>([
  "preference",
  "casual_fact",
  "relationship_style",
  "relationship",
  "commitment",
  "boundary",
]);
const GROUP_KINDS = new Set<PersonaMemoryEntryKind>([
  "preference",
  "casual_fact",
  "relationship_style",
  "relationship",
  "commitment",
  "shared_event",
  "boundary",
]);

const SECRECY_REQUEST_RE = /(?:别告诉|不要告诉|别说出去|保密|替我保密|千万别提|别让.{0,12}知道|私下说|只告诉你|don'?t tell|keep (?:this|it) (?:secret|between us|private)|confidential)/i;
const MAX_DISTILL_INPUT_TOKENS = 2_000;
const MAX_DISTILL_OUTPUT_TOKENS = 512;
const MAX_DIRECT_BATCH_ENTRIES = 4;
const MAX_GROUP_BATCH_ENTRIES = 8;

export function containsSecrecyRequest(text: string): boolean {
  return SECRECY_REQUEST_RE.test(text);
}

export function computeBindingScope(spec: SideChatSpec): string {
  const b = spec.modelBinding;
  if (b.kind === "local_preset") {
    return createHash("sha256").update(`local_only|${b.runtime}|${b.baseUrl}`).digest("hex").slice(0, 32);
  }
  if (b.kind === "cloud_slot") {
    return createHash("sha256")
      .update(`standard|${b.provider}|${b.protocol}|${b.normalizedBaseUrl}`)
      .digest("hex")
      .slice(0, 32);
  }
  throw new Error("Missing model binding for persona memory.");
}

function containsSecret(text: string): boolean {
  return classifyLocalSensitivity(text).level === "secret" || detectInlineSecretPattern([text]);
}

function selectTurnsWithinInputBudget(
  turns: readonly DistillationTurn[],
  windowTokens: number,
  instructionsTokens: number,
  renderTurn: (turn: DistillationTurn) => string,
): { selected: DistillationTurn[]; skippedFirstOversized: DistillationTurn | null } {
  const maxOutputReserve = Math.min(MAX_DISTILL_OUTPUT_TOKENS, Math.max(128, Math.floor(windowTokens / 3)));
  const availableInWindow = Math.max(128, windowTokens - instructionsTokens - maxOutputReserve - 64);
  const budget = Math.min(MAX_DISTILL_INPUT_TOKENS, availableInWindow);
  const selected: DistillationTurn[] = [];
  let used = 0;
  for (const turn of turns) {
    const tokens = estimateConservativeMemoryTokens(renderTurn(turn));
    if (used + tokens > budget) {
      if (selected.length === 0) return { selected: [], skippedFirstOversized: turn };
      break;
    }
    selected.push(turn);
    used += tokens;
  }
  return { selected, skippedFirstOversized: null };
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return (fenced ? fenced[1]! : trimmed).trim();
}

function cleanText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || /[\u0000-\u001f\u007f\u2028\u2029]/.test(cleaned)) return null;
  if (Array.from(cleaned).length > PERSONA_MEMORY_LIMITS.maxEntryChars) return null;
  if (containsSecret(cleaned)) return null;
  return cleaned;
}

function resolveSensitivity(
  rawSensitivity: unknown,
  kind: PersonaMemoryEntryKind,
  hasUserEvidence: boolean,
  turnForcedSecret: boolean,
): PersonaMemorySensitivity {
  if (turnForcedSecret || !hasUserEvidence || !isDiscreetAllowedKind(kind)) return "secret_only";
  return rawSensitivity === "discreet_ok" ? "discreet_ok" : "secret_only";
}

function extractModelWindow(spec: SideChatSpec): number {
  const b = spec.modelBinding;
  if (b.kind === "local_preset") return b.contextWindowTokens;
  if (b.kind === "cloud_slot") return resolveContextWindow(b.model);
  return 8192;
}

export async function runBoundDistillInference(params: {
  cacheLane?: "persona_memory" | "side_chat_state" | "persona_stage";
  db: KernelDatabase;
  gateway: KernelGateway;
  sessionId: string;
  spec: SideChatSpec;
  instructions: string;
  userPrompt: string;
  signal: AbortSignal;
}): Promise<string | null> {
  const { db, gateway, sessionId, spec, instructions, userPrompt, signal, cacheLane = "persona_memory" } = params;
  checkBinding(db, gateway, sessionId, spec);
  if (containsSecret(instructions) || containsSecret(userPrompt)) return null;

  const window = extractModelWindow(spec);
  const maxOutputTokens = Math.min(MAX_DISTILL_OUTPUT_TOKENS, Math.max(128, Math.floor(window / 3)));
  const b = spec.modelBinding;
  let text = "";
  let completed = false;
  let finishReason: string | undefined;

  if (b.kind === "local_preset") {
    const stream = streamLocalPresetInference(b, {
      sessionId,
      instructions,
      messages: [{ role: "user", content: userPrompt, dataClass: "restricted" }],
      maxOutputTokens,
      signal,
      cacheLane,
    });
    for await (const chunk of stream) {
      signal.throwIfAborted();
      if (chunk.type === "tool_call" || (chunk.type === "completed" && chunk.toolCalls?.length)) return null;
      if (chunk.type === "delta") text += chunk.text;
      else if (chunk.type === "completed") {
        completed = true;
        text = chunk.text || text;
        finishReason = chunk.finishReason;
      }
    }
  } else if (b.kind === "cloud_slot") {
    const req: ModelStreamRequest = {
      sessionId,
      roleSlot: b.slot,
      taskKind: "side_chat",
      pool: "background_research",
      instructions,
      messages: [{ role: "user", content: userPrompt, dataClass: "personal" }],
      contextDataClasses: ["personal"],
      tools: [],
      maxOutputTokens,
      reasoningEffort: "off",
      reasoningSummary: false,
      omitReasoningParameters: true,
      allowRestrictedModelEgress: false,
      queryPreview: "",
      signal,
      metadata: { cacheLane },
    };
    for await (const chunk of streamBoundModel(db, gateway, req, undefined)) {
      signal.throwIfAborted();
      if (chunk.type === "tool_call" || (chunk.type === "completed" && chunk.toolCalls?.length)) return null;
      if (chunk.type === "delta") text += chunk.text;
      else if (chunk.type === "completed") {
        completed = true;
        text = chunk.text || text;
        finishReason = chunk.finishReason;
      }
    }
  } else {
    return null;
  }

  signal.throwIfAborted();
  if (!completed || isTruncatedFinishReason(finishReason)) return null;
  if (cacheLane === "persona_memory" && containsSecret(text)) return null;
  return text;
}

export async function extractDirectPersonaMemory(params: {
  db: KernelDatabase;
  gateway: KernelGateway;
  sessionId: string;
  spec: SideChatSpec;
  persona: PersonaCard;
  turns: readonly DistillationTurn[];
  signal: AbortSignal;
}): Promise<DirectDistillationResult | null> {
  const window = extractModelWindow(params.spec);
  const instructions = [
    `你是「${params.persona.name}」的长期记忆整理助手。请从下方 1v1 私聊增量中提取值得长期记住的极简要点，仅输出严格 JSON：{"entries":[...]}。`,
    `无长期价值时返回 {"entries":[]}。最多 ${MAX_DIRECT_BATCH_ENTRIES} 条，每条不超过 160 字。`,
    `字段白名单：{"kind":"preference|casual_fact|relationship_style|relationship|commitment|boundary","sensitivity":"secret_only|discreet_ok","text":"...","refs":["u1"]}`,
    "分类规则：",
    "- 默认全部标为 secret_only；凡涉及保密请求、离职/财务/健康/情感隐私、人际矛盾、或不确定是否适合他人在场时，一律标 secret_only。",
    "- 仅当内容属于低风险日常背景、沟通偏好或称呼风格（preference/casual_fact/relationship_style）且有用户消息证据时，才可标为 discreet_ok。",
    "- 严禁记录密码、密钥、Token、银行卡或地址等凭证；refs 必须引用对话中的真实编号。",
  ].join("\n");

  const { selected: selectedTurns, skippedFirstOversized } = selectTurnsWithinInputBudget(
    params.turns,
    window,
    estimateConservativeMemoryTokens(instructions),
    (t) => `u99 用户：${t.userMessage.content}\n${t.assistantMessages.map((m) => `a99 ${params.persona.name}：${m.content}`).join("\n")}`,
  );
  if (skippedFirstOversized) {
    return {
      entries: [],
      consumedMessages: [skippedFirstOversized.userMessage, ...skippedFirstOversized.assistantMessages],
      skippedOversized: true,
    };
  }
  if (selectedTurns.length === 0) return null;

  const aliasToMsg = new Map<string, MessageRecord>();
  const userAliases = new Set<string>();
  const transcriptLines: string[] = [];
  const consumedMessages: MessageRecord[] = [];
  let batchContainsSecrecyRequest = false;
  let uIdx = 0;
  let aIdx = 0;

  for (const turn of selectedTurns) {
    uIdx += 1;
    const uAlias = `u${uIdx}`;
    aliasToMsg.set(uAlias, turn.userMessage);
    userAliases.add(uAlias);
    consumedMessages.push(turn.userMessage);
    if (SECRECY_REQUEST_RE.test(turn.userMessage.content)) batchContainsSecrecyRequest = true;
    transcriptLines.push(`${uAlias} 用户：${turn.userMessage.content}`);
    for (const reply of turn.assistantMessages) {
      aIdx += 1;
      const aAlias = `a${aIdx}`;
      aliasToMsg.set(aAlias, reply);
      consumedMessages.push(reply);
      if (SECRECY_REQUEST_RE.test(reply.content)) batchContainsSecrecyRequest = true;
      transcriptLines.push(`${aAlias} ${params.persona.name}：${reply.content}`);
    }
  }

  const raw = await runBoundDistillInference({
    db: params.db,
    gateway: params.gateway,
    sessionId: params.sessionId,
    spec: params.spec,
    instructions,
    userPrompt: transcriptLines.join("\n"),
    signal: params.signal,
  });
  if (raw === null) return null;

  let parsed: unknown;
  try { parsed = JSON.parse(stripJsonFence(raw)); }
  catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  if (Object.keys(root).some((k) => k !== "entries") || !Array.isArray(root.entries)) return null;
  if (root.entries.length > MAX_DIRECT_BATCH_ENTRIES) return null;

  const batchRange: [string, string] = [consumedMessages[0]!.id, consumedMessages.at(-1)!.id];
  const entries: ExtractedEntry[] = [];
  for (const item of root.entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    if (Object.keys(obj).some((k) => !DIRECT_ENTRY_KEYS.has(k))) return null;
    if (!DIRECT_KINDS.has(obj.kind as PersonaMemoryEntryKind)) return null;
    const text = cleanText(obj.text);
    if (!text) return null;
    if (!Array.isArray(obj.refs) || obj.refs.length < 1 || obj.refs.length > PERSONA_MEMORY_LIMITS.maxRefsPerEntry) return null;
    const mappedRefs: string[] = [];
    let hasUserEvidence = false;
    for (const ref of obj.refs) {
      if (typeof ref !== "string") return null;
      const msg = aliasToMsg.get(ref);
      if (!msg) return null;
      mappedRefs.push(msg.id);
      if (userAliases.has(ref)) hasUserEvidence = true;
    }
    const kind = obj.kind as PersonaMemoryEntryKind;
    if ((kind === "preference" || kind === "casual_fact" || kind === "boundary") && !hasUserEvidence) continue;
    // Cross-turn secrecy guard: if ANY turn in the batch requests secrecy, downgrade the entire batch to secret_only!
    const sensitivity = resolveSensitivity(obj.sensitivity, kind, hasUserEvidence, batchContainsSecrecyRequest);
    entries.push({
      source: params.sessionId,
      refs: [...new Set(mappedRefs)],
      batchRange,
      kind,
      sensitivity,
      text,
    });
  }

  return { entries, consumedMessages };
}

export async function extractGroupPersonaMemory(params: {
  db: KernelDatabase;
  gateway: KernelGateway;
  sessionId: string;
  spec: SideChatSpec;
  members: readonly PersonaCard[];
  turns: readonly DistillationTurn[];
  signal: AbortSignal;
}): Promise<GroupDistillationResult | null> {
  const window = extractModelWindow(params.spec);
  const memberAliasById = new Map<string, string>();
  const memberByAlias = new Map<string, PersonaCard>();
  params.members.forEach((m, idx) => {
    const alias = `p${idx + 1}`;
    memberAliasById.set(m.id, alias);
    memberByAlias.set(alias, m);
  });

  const rosterText = params.members.map((m) => `${memberAliasById.get(m.id)}=${m.name}`).join("，");
  const instructions = [
    `你是群聊记忆整理助手。群成员：${rosterText}。请仅根据下方本批公开群聊对话，提取值得长期记住的要点，仅输出严格 JSON：{"shared":[...],"personal":[...]}。`,
    `无长期价值时返回 {"shared":[],"personal":[]}。shared 与 personal 合计最多 ${MAX_GROUP_BATCH_ENTRIES} 条，每条不超过 160 字。`,
    `shared 字段白名单：{"kind":"shared_event|preference|casual_fact|relationship_style|relationship|commitment|boundary","sensitivity":"secret_only|discreet_ok","text":"...","refs":["u1"]}`,
    `personal 字段白名单：{"speaker":"p1","kind":"commitment|relationship|preference|casual_fact|relationship_style|boundary","sensitivity":"secret_only|discreet_ok","text":"...","refs":["m1"]}`,
    "规则：",
    "- shared 只记录全群共同见证的公开事件或约定；personal 只记录某成员亲自表态/承诺且 refs 中包含该成员发言编号的事项。",
    "- 默认标为 secret_only；仅低敏日常偏好/风格（preference/casual_fact/relationship_style）可标为 discreet_ok。",
    "- 严禁揣测未说出口的心理或记录任何密钥凭证；refs 必须引用对话中的真实编号。",
  ].join("\n");

  const { selected: selectedTurns, skippedFirstOversized } = selectTurnsWithinInputBudget(
    params.turns,
    window,
    estimateConservativeMemoryTokens(instructions),
    (t) => `u99 用户：${t.userMessage.content}\n${t.assistantMessages.map((m) => `m99 成员(p1)：${m.content}`).join("\n")}`,
  );
  if (skippedFirstOversized) {
    return {
      shared: [],
      personalByPersona: new Map(),
      consumedMessages: [skippedFirstOversized.userMessage, ...skippedFirstOversized.assistantMessages],
      skippedOversized: true,
    };
  }
  if (selectedTurns.length === 0) return null;

  const aliasToMsg = new Map<string, MessageRecord>();
  const userAliases = new Set<string>();
  const speakerByAlias = new Map<string, string>();
  const transcriptLines: string[] = [];
  const consumedMessages: MessageRecord[] = [];
  let batchContainsSecrecyRequest = false;
  let uIdx = 0;
  let mIdx = 0;

  for (const turn of selectedTurns) {
    uIdx += 1;
    const uAlias = `u${uIdx}`;
    aliasToMsg.set(uAlias, turn.userMessage);
    userAliases.add(uAlias);
    consumedMessages.push(turn.userMessage);
    if (SECRECY_REQUEST_RE.test(turn.userMessage.content)) batchContainsSecrecyRequest = true;
    transcriptLines.push(`${uAlias} 用户：${turn.userMessage.content}`);
    for (const reply of turn.assistantMessages) {
      const speakerId = reply.metadata.speakerPersonaId ?? reply.metadata.groupRelay?.speakerPersonaId;
      const pAlias = speakerId ? memberAliasById.get(speakerId) : undefined;
      if (!speakerId || !pAlias) continue;
      mIdx += 1;
      const mAlias = `m${mIdx}`;
      const memberName = memberByAlias.get(pAlias)!.name;
      aliasToMsg.set(mAlias, reply);
      speakerByAlias.set(mAlias, speakerId);
      consumedMessages.push(reply);
      if (SECRECY_REQUEST_RE.test(reply.content)) batchContainsSecrecyRequest = true;
      transcriptLines.push(`${mAlias} ${memberName}(${pAlias})：${reply.content}`);
    }
  }

  const raw = await runBoundDistillInference({
    db: params.db,
    gateway: params.gateway,
    sessionId: params.sessionId,
    spec: params.spec,
    instructions,
    userPrompt: transcriptLines.join("\n"),
    signal: params.signal,
  });
  if (raw === null) return null;

  let parsed: unknown;
  try { parsed = JSON.parse(stripJsonFence(raw)); }
  catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  if (Object.keys(root).some((k) => k !== "shared" && k !== "personal")) return null;
  if (!Array.isArray(root.shared) || !Array.isArray(root.personal)) return null;
  if (root.shared.length + root.personal.length > MAX_GROUP_BATCH_ENTRIES) return null;

  const batchRange: [string, string] = [consumedMessages[0]!.id, consumedMessages.at(-1)!.id];
  const shared: ExtractedEntry[] = [];
  const personalByPersona = new Map<string, ExtractedEntry[]>();

  for (const item of root.shared) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    if (Object.keys(obj).some((k) => !GROUP_SHARED_KEYS.has(k))) return null;
    if (!GROUP_KINDS.has(obj.kind as PersonaMemoryEntryKind)) return null;
    const text = cleanText(obj.text);
    if (!text) return null;
    if (!Array.isArray(obj.refs) || obj.refs.length < 1 || obj.refs.length > PERSONA_MEMORY_LIMITS.maxRefsPerEntry) return null;
    const mappedRefs: string[] = [];
    let hasUserEvidence = false;
    for (const ref of obj.refs) {
      if (typeof ref !== "string") return null;
      const msg = aliasToMsg.get(ref);
      if (!msg) return null;
      mappedRefs.push(msg.id);
      if (userAliases.has(ref)) hasUserEvidence = true;
    }
    const kind = obj.kind as PersonaMemoryEntryKind;
    if ((kind === "preference" || kind === "casual_fact" || kind === "boundary") && !hasUserEvidence) continue;
    shared.push({
      source: params.sessionId,
      refs: [...new Set(mappedRefs)],
      batchRange,
      kind,
      sensitivity: resolveSensitivity(obj.sensitivity, kind, hasUserEvidence, batchContainsSecrecyRequest),
      text,
    });
  }

  for (const item of root.personal) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    if (Object.keys(obj).some((k) => !GROUP_PERSONAL_KEYS.has(k))) return null;
    if (typeof obj.speaker !== "string") return null;
    const speaker = memberByAlias.get(obj.speaker);
    if (!speaker) return null;
    if (!GROUP_KINDS.has(obj.kind as PersonaMemoryEntryKind)) return null;
    const text = cleanText(obj.text);
    if (!text) return null;
    if (!Array.isArray(obj.refs) || obj.refs.length < 1 || obj.refs.length > PERSONA_MEMORY_LIMITS.maxRefsPerEntry) return null;
    const mappedRefs: string[] = [];
    let hasSpeakerEvidence = false;
    let hasUserEvidence = false;
    for (const ref of obj.refs) {
      if (typeof ref !== "string") return null;
      const msg = aliasToMsg.get(ref);
      if (!msg) return null;
      mappedRefs.push(msg.id);
      if (speakerByAlias.get(ref) === speaker.id) hasSpeakerEvidence = true;
      if (userAliases.has(ref)) hasUserEvidence = true;
    }
    if (!hasSpeakerEvidence) continue;
    const kind = obj.kind as PersonaMemoryEntryKind;
    const bucket = personalByPersona.get(speaker.id) ?? [];
    bucket.push({
      source: params.sessionId,
      refs: [...new Set(mappedRefs)],
      batchRange,
      kind,
      sensitivity: resolveSensitivity(obj.sensitivity, kind, hasUserEvidence, batchContainsSecrecyRequest),
      text,
    });
    personalByPersona.set(speaker.id, bucket);
  }

  return { shared, personalByPersona, consumedMessages };
}
