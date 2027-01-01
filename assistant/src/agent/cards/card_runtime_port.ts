import type { DeviceContext, EventVisibility, MessageRecord, RuntimeEvent } from "../../types.ts";

export interface InlineCardSendMessageInput {
  sessionId: string;
  content: string;
  userAuthored: true;
  originDevice?: DeviceContext;
  clientRequestId?: string;
  traceId?: string;
  linkFrom?: { traceId: string; spanId?: string; relation: "task_followup" };
  skipFreezeOpenCards: true;
  cardSubmission: { sourceMessageId: string; digest: string; actionId: string | null; buttonText: string | null };
}

export interface InlineCardRuntimePort {
  emit(event: RuntimeEvent, options?: { visibility?: EventVisibility }): void;
  sendMessage(input: InlineCardSendMessageInput): {
    traceId: string;
    userMessage: MessageRecord;
    completion: Promise<unknown>;
  };
}
