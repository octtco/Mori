import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import type { KernelDatabase } from "../../kernel/db.ts";
import { classifyLocalSensitivity, type ToolHandler } from "../../kernel/tool_gateway.ts";
import type { DeviceContext, MessageRecord, RuntimeEvent } from "../../types.ts";
import type { InlineCardRuntimePort } from "./card_runtime_port.ts";
import { isValidTraceId, newSpanId, newTraceId, parseTraceCarrier } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import {
  cardNeedsRecord,
  cardSegmentCanActivate,
  mayHaveInlineCards,
  parseReply,
  replyHistoryText,
} from "./siu/inline-cards.ts";
import {
  applyCardAction,
  applyCardValues,
  cardAnswerText,
  freezeCard,
} from "./siu/lifecycle.ts";
import { getCardGuide, getMermaidGuide } from "./siu/prompt/index.ts";
import type { CardActionRequest, CardState, CardValuesRequest } from "./siu/types.ts";
import { prepareCardActions } from "./siu/validate.ts";

const MAX_CARDS_PER_MESSAGE = 16;
const MAX_CARD_VALUES_BYTES = 64 * 1024;
const RECENT_MESSAGES_FREEZE_WINDOW = 24;

export type CardRecordsMap = Record<string, CardState>;

/**
 * Compact static prompt instructions for inline `<card>` blocks and Mermaid diagrams (~180 tokens).
 * Kept strictly static and concise so Prompt Cache prefix hashes stay 100% invariant and tight context windows never bloat;
 * the model can call `card_authoring_guide(kind="cards"|"mermaid")` on demand for the full reference guide.
 */
export const INLINE_CARDS_PROMPT_SECTION = [
  "[INLINE SEMANTIC CARDS & MERMAID DIAGRAMS]",
  "Alcor 已内置离线 IntelligentUI（`simple-intelligent-ui`）`<card>` 与 Mermaid 渲染器；提及 intelligentui/卡片即指本内置能力，勿联网查外部项目，勿用 ` ```text `/ASCII 冒充卡片或图示。",
  "- **优先发挥图形/可视化表达优势**：当画图或可视化比纯文字更直观清楚时，**积极使用**：① 流程、架构、因果关系、时序、状态流转或概念结构，直接画 ` ```mermaid ` 图示；② 占比、趋势、对比、时间线、进度、多指标走势或图片对比，用 `<card>` 内的 `<share>`/`<trend>`/`<bars>`/`<timeline>`/`<progress>`/`<stat>`/`<carousel>`/`<collage>`；③ 需要用户直接点选、调节或提交时，用交互控件（`<choice>`/`<slider>`/`<checklist>`/`<input>`/`<toggle>`/`<date>`）。",
  "- **避免纯文字套壳**：仅包含普通文字总结、要点清单、复盘汇报或状态说明、没有图形可视化也没有交互需求时，直接写纯正文 Markdown，**不要为了好看硬套 `<card>`**。",
  "- 完整组件或 Mermaid 语法先调用只读工具 `card_authoring_guide`（`kind: \"cards\" | \"mermaid\"`）。",
].join("\n");

export function createCardAuthoringGuideTool(): ToolHandler {
  return {
    descriptor: {
      name: "card_authoring_guide",
      description: "获取 Alcor 已内置的 IntelligentUI（simple-intelligent-ui）内嵌交互卡片（`<card>`）或 Mermaid 图示的完整语法参考，按需调用，不联网，不产生外部副作用。",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["cards", "mermaid"] },
          locale: { type: "string", enum: ["zh", "en"] },
        },
        additionalProperties: false,
      },
      defaultPermission: "auto_allow",
      sideEffect: false,
      egressTarget: "local",
      resultDataClass: "public",
    },
    async execute(args) {
      const kind = args.kind === "mermaid" ? "mermaid" : "cards";
      const locale = args.locale === "en" ? "en" : "zh";
      const guide = kind === "mermaid"
        ? getMermaidGuide(locale, { mermaid: true })
        : getCardGuide(locale, { mermaid: true });
      return {
        output: { kind, locale, guide },
        dataClass: "public",
      };
    },
  };
}

export function extractCardRecords(metadata: Record<string, unknown> | null | undefined): CardRecordsMap | null {
  const raw = metadata?.cardRecords;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as CardRecordsMap;
}

/**
 * Initializes open `CardState` records keyed by `segment.digest` once an assistant turn commits.
 * Returns `undefined` when the reply has no activatable interactive cards so ordinary messages carry zero overhead.
 */
export function initInlineCardRecords(
  messageId: string,
  content: string,
  stopReason?: string,
): CardRecordsMap | undefined {
  if (!content || !mayHaveInlineCards(content)) return undefined;
  const parsed = parseReply(content);
  const byDigest: CardRecordsMap = {};
  let cardIndex = 0;
  let storedCount = 0;
  for (const seg of parsed.segments) {
    if (seg.type !== "card") continue;
    const idx = cardIndex++;
    if (storedCount >= MAX_CARDS_PER_MESSAGE) break;
    if (!cardSegmentCanActivate(seg, stopReason) || !cardNeedsRecord(seg.card)) continue;
    if (Object.prototype.hasOwnProperty.call(byDigest, seg.digest)) continue;
    const { card, actions } = prepareCardActions(seg.card);
    byDigest[seg.digest] = {
      card,
      actions,
      source: { itemId: messageId, cardIndex: idx, digest: seg.digest },
      status: "open",
      version: 0,
    };
    storedCount += 1;
  }
  return storedCount > 0 ? byDigest : undefined;
}

/** Projects assistant history containing `<card>` into compact plain summary for subsequent LLM turns. */
export function projectAssistantContentForHistory(content: string): string {
  if (!content || !mayHaveInlineCards(content)) return content;
  try {
    return replyHistoryText(content);
  } catch {
    return content;
  }
}

/**
 * Freezes any open interactive cards in recent committed assistant messages of a session
 * (e.g., when the user sends a plain text reply instead of clicking a card button).
 * Performs zero DB writes when no open cards exist.
 */
export function freezeOpenCardsInSession(
  db: KernelDatabase,
  sessionId: string,
  reason: string,
  emit: (event: RuntimeEvent) => void,
  exclude?: { messageId: string; digest: string },
): MessageRecord[] {
  // O(1) bounded indexed query (R13): never full-scan `listMessages(sessionId)`.
  const rows = db.raw
    .query<{ id: string }, [string, number]>(
      "SELECT id FROM messages WHERE session_id = ? AND role = 'assistant' AND status = 'committed' AND metadata_json LIKE '%\"cardRecords\"%' ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .all(sessionId, RECENT_MESSAGES_FREEZE_WINDOW);
  const updatedMessages: MessageRecord[] = [];
  for (const row of rows) {
    const msg = db.getMessage(row.id);
    if (!msg) continue;
    const records = extractCardRecords(msg.metadata);
    if (!records) continue;
    let changed = false;
    const nextRecords: CardRecordsMap = { ...records };
    for (const [digest, rec] of Object.entries(records)) {
      if (!rec || rec.status !== "open") continue;
      if (exclude && exclude.messageId === msg.id && exclude.digest === digest) continue;
      nextRecords[digest] = freezeCard(rec, reason);
      changed = true;
    }
    if (!changed) continue;
    const updated = db.updateMessage(msg.id, { metadata: { cardRecords: nextRecords } });
    updatedMessages.push(updated);
    emit({ type: "message.updated", sessionId, message: updated });
  }
  return updatedMessages;
}

export type UpdateCardValuesOutcome =
  | { status: 200; record: CardState; message: MessageRecord }
  | { status: 400 | 404; error: string }
  | { status: 409; error: string; conflictRecord: CardState };

export type SubmitCardActionOutcome =
  | {
      status: 200;
      record: CardState;
      message: MessageRecord;
      userMessage: MessageRecord;
      answerText: string;
      traceId: string;
    }
  | { status: 400 | 404; error: string }
  | { status: 409; error: string; conflictRecord: CardState };

export class InlineCardsService {
  constructor(
    private readonly db: KernelDatabase,
    private readonly runtime: InlineCardRuntimePort,
    private traceStore?: TraceStore,
  ) {}

  public setTraceStore(traceStore: TraceStore): void {
    this.traceStore = traceStore;
  }

  private resolveMessageTraceId(message: MessageRecord): string | null {
    const direct = message.metadata?.traceId;
    if (isValidTraceId(direct)) return direct;
    const parsed = parseTraceCarrier(message.metadata);
    return parsed.valid && parsed.carrier ? parsed.carrier.traceId : null;
  }

  private loadCardRecord(
    sessionId: string,
    messageId: string,
    digest: string,
  ): { message: MessageRecord; records: CardRecordsMap; record: CardState } | { status: 404; error: string } {
    if (!resolveSideChatCapabilities(this.db.getSession(sessionId)).allowInlineCards) throw new Error("Inline cards disabled.");
    const msg = this.db.getMessage(messageId);
    if (!msg || msg.sessionId !== sessionId || msg.role !== "assistant") {
      return { status: 404, error: "Assistant message not found in session." };
    }
    const records = extractCardRecords(msg.metadata);
    if (!records || !Object.prototype.hasOwnProperty.call(records, digest)) {
      return { status: 404, error: "Interactive card record not found on message." };
    }
    const record = records[digest];
    if (!record) return { status: 404, error: "Interactive card record not found on message." };
    return { message: msg, records, record };
  }

  private assertValuesSafe(payload: unknown): string | null {
    let serialized = "";
    try {
      serialized = JSON.stringify(payload ?? {});
    } catch {
      return "Card values payload is not valid JSON.";
    }
    if (Buffer.byteLength(serialized, "utf8") > MAX_CARD_VALUES_BYTES) {
      return "Card values payload exceeds 64 KB limit.";
    }
    const scan = classifyLocalSensitivity(serialized);
    if (scan.level === "secret") {
      return scan.summary ?? "Card values contain sensitive secret patterns and were rejected.";
    }
    return null;
  }

  public updateCardValues(params: {
    sessionId: string;
    messageId: string;
    digest: string;
    req: CardValuesRequest;
  }): UpdateCardValuesOutcome {
    const loaded = this.loadCardRecord(params.sessionId, params.messageId, params.digest);
    if ("error" in loaded) return loaded;

    const safetyError = this.assertValuesSafe(params.req?.values);
    if (safetyError) return { status: 400, error: safetyError };

    const outcome = applyCardValues(loaded.record, loaded.record.card, params.req);
    if ("conflict" in outcome) {
      return { status: 409, error: "Card state changed on another client.", conflictRecord: outcome.conflict };
    }

    const nextRecords: CardRecordsMap = { ...loaded.records, [params.digest]: outcome.record };
    const updated = this.db.updateMessage(loaded.message.id, { metadata: { cardRecords: nextRecords } });
    this.runtime.emit({ type: "message.updated", sessionId: params.sessionId, message: updated });
    if (this.traceStore) {
      const cardTraceId = newTraceId();
      const cardSpanId = newSpanId();
      const now = new Date().toISOString();
      const parentMsgTraceId = this.resolveMessageTraceId(loaded.message);
      this.traceStore.startRun({
        traceId: cardTraceId,
        rootKind: "card_action",
        sessionId: params.sessionId,
        messageId: params.messageId,
        startedAt: now,
      });
      this.traceStore.startSpan({
        spanId: cardSpanId,
        traceId: cardTraceId,
        kind: "card_values",
        name: "card.values_update",
        status: "ok",
        startedAt: now,
        endedAt: now,
        sessionId: params.sessionId,
        messageId: params.messageId,
        summary: {
          digest: params.digest,
          version: outcome.record.version,
          fieldCount: Object.keys(params.req?.values ?? {}).length,
        },
      });
      if (parentMsgTraceId && parentMsgTraceId !== cardTraceId) {
        this.traceStore.addLink({
          fromTraceId: parentMsgTraceId,
          toTraceId: cardTraceId,
          toSpanId: cardSpanId,
          relation: "task_followup",
          metadata: { digest: params.digest, kind: "card_values" },
        });
      }
      this.traceStore.finishRun(cardTraceId, "ok");
    }
    return { status: 200, record: outcome.record, message: updated };
  }

  public submitCardAction(params: {
    sessionId: string;
    messageId: string;
    digest: string;
    req: CardActionRequest;
    locale?: "zh" | "en";
    originDevice?: DeviceContext;
    clientRequestId?: string;
    traceId?: string;
  }): SubmitCardActionOutcome {
    const loaded = this.loadCardRecord(params.sessionId, params.messageId, params.digest);
    if ("error" in loaded) return loaded;

    const safetyError = this.assertValuesSafe(params.req?.form_value);
    if (safetyError) return { status: 400, error: safetyError };

    const outcome = applyCardAction(loaded.record, loaded.record.card, params.req);
    if ("conflict" in outcome) {
      return { status: 409, error: "Card state already updated or frozen.", conflictRecord: outcome.conflict };
    }
    if ("error" in outcome) {
      return { status: 400, error: outcome.error };
    }

    const parentMsgTraceId = this.resolveMessageTraceId(loaded.message);
    const cardTraceId = this.traceStore ? newTraceId() : null;
    const cardSpanId = this.traceStore ? newSpanId() : null;
    const startedAt = new Date().toISOString();
    if (this.traceStore && cardTraceId && cardSpanId) {
      this.traceStore.startRun({
        traceId: cardTraceId,
        rootKind: "card_action",
        clientRequestId: params.clientRequestId ?? null,
        sessionId: params.sessionId,
        messageId: params.messageId,
        startedAt,
      });
      this.traceStore.startSpan({
        spanId: cardSpanId,
        traceId: cardTraceId,
        kind: "card_action",
        name: "card.action",
        status: "running",
        startedAt,
        sessionId: params.sessionId,
        messageId: params.messageId,
        summary: {
          sourceMessageId: params.messageId,
          digest: params.digest,
          actionId: params.req.action_id ?? null,
          buttonText: params.req.button_text ?? null,
        },
      });
      if (parentMsgTraceId && parentMsgTraceId !== cardTraceId) {
        this.traceStore.addLink({
          fromTraceId: parentMsgTraceId,
          toTraceId: cardTraceId,
          toSpanId: cardSpanId,
          relation: "task_followup",
          metadata: { sourceMessageId: params.messageId, digest: params.digest },
        });
      }
    }

    try {
      const nextRecords: CardRecordsMap = { ...loaded.records, [params.digest]: outcome.record };
      const updated = this.db.updateMessage(loaded.message.id, { metadata: { cardRecords: nextRecords } });
      this.runtime.emit({ type: "message.updated", sessionId: params.sessionId, message: updated });

      // Freeze any other open cards in this session now that the user acted on this card.
      const frozenMessages = freezeOpenCardsInSession(
        this.db,
        params.sessionId,
        params.locale === "en" ? "Superseded by another card submission" : "已在其他卡片提交操作",
        (ev) => this.runtime.emit(ev),
        { messageId: params.messageId, digest: params.digest },
      );
      if (this.traceStore && cardTraceId && cardSpanId && frozenMessages.length > 0) {
        const freezeAt = new Date().toISOString();
        this.traceStore.startSpan({
          traceId: cardTraceId,
          parentSpanId: cardSpanId,
          kind: "card_freeze",
          name: "card.freeze",
          status: "ok",
          startedAt: freezeAt,
          endedAt: freezeAt,
          sessionId: params.sessionId,
          summary: {
            frozenCount: frozenMessages.length,
            frozenMessageIds: frozenMessages.map((m) => m.id),
          },
        });
      }

      const locale = params.locale === "en" ? "en" : "zh";
      const answerText = cardAnswerText(loaded.record.card, outcome.record, { locale }).trim()
        || (params.req.button_text?.trim() || (locale === "en" ? "Submitted card" : "已提交卡片操作"));

      const linkFrom = cardTraceId && cardSpanId
        ? { traceId: cardTraceId, spanId: cardSpanId, relation: "task_followup" as const }
        : (parentMsgTraceId ? { traceId: parentMsgTraceId, relation: "task_followup" as const } : undefined);

      const handle = this.runtime.sendMessage({
        sessionId: params.sessionId,
        content: answerText,
        userAuthored: true,
        originDevice: params.originDevice,
        clientRequestId: params.clientRequestId,
        traceId: params.traceId,
        linkFrom,
        skipFreezeOpenCards: true,
        cardSubmission: {
          sourceMessageId: params.messageId,
          digest: params.digest,
          actionId: params.req.action_id ?? null,
          buttonText: params.req.button_text ?? null,
        },
      });
      // Async turn failures are persisted and broadcast via runtime events; observe completion to prevent unhandled rejections.
      void handle.completion.catch(() => undefined);

      if (this.traceStore && cardTraceId && cardSpanId) {
        this.traceStore.finishSpan({
          spanId: cardSpanId,
          traceId: cardTraceId,
          status: "ok",
          summaryPatch: {
            followupTraceId: handle.traceId,
            userMessageId: handle.userMessage.id,
            frozenCount: frozenMessages.length,
          },
        });
        this.traceStore.finishRun(cardTraceId, "ok");
      }

      return {
        status: 200,
        record: outcome.record,
        message: updated,
        userMessage: handle.userMessage,
        answerText,
        traceId: handle.traceId,
      };
    } catch (err) {
      if (this.traceStore && cardTraceId && cardSpanId) {
        this.traceStore.finishSpan({
          spanId: cardSpanId,
          traceId: cardTraceId,
          status: "error",
          errorCode: "card_action_failed",
          errorClass: err instanceof Error ? err.name : "Error",
          summaryPatch: { error: (err instanceof Error ? err.message : String(err)).slice(0, 240) },
        });
        this.traceStore.finishRun(cardTraceId, "error");
      }
      throw err;
    }
  }
}
