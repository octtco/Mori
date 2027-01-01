import type {
  DeviceContext, GroupRelayMetadata, MessageImageAttachment, MessageRecord, ModelStreamRequest, ModelUsage,
  PersonaCard, RuntimeEvent, SessionRecord, SideChatSpec, StoredDataClass, StructuredFactCard, ToolExecutionRecord,
  TraceLinkRelation,
} from "../../types.ts";
import type { SideChatCapabilities } from "../cognition/side_chat_policy.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import type { ChatOptions } from "./chat_controls.ts";

interface PersonaMemoryPromptParams {
  personaId: string;
  session: SessionRecord;
  spec: SideChatSpec;
  windowTokens: number;
  baseInstructionTokens: number;
  maxOutputTokens: number;
  reservedHistoryTokens: number;
}

export interface PersonaMemoryRuntimeHooks {
  readLorebook?: (params: PersonaMemoryPromptParams & { recentMessages: readonly MessageRecord[] }) => string;
  readSideChatState?: (params: PersonaMemoryPromptParams) => string;
  readPersonaMemory?: (params: PersonaMemoryPromptParams) => string;
  onMessagesSupersededSync?: (sessionId: string, supersededIds: readonly string[]) => void;
}

export interface SendMessageInput {
  transientWorkContext?: () => string;
  chat?: ChatOptions;
  sessionId: string; content: string; images?: MessageImageAttachment[]; revisedFromMessageId?: string; untrustedToolResult?: boolean;
  systemContinuation?: boolean; userAuthored?: boolean; systemDiagnostic?: boolean;
  dataClass?: StoredDataClass; allowRestrictedModelEgress?: boolean;
  originDevice?: DeviceContext; clientMutationId?: string; clientPayloadDigest?: string;
  traceId?: string; clientRequestId?: string;
  linkFrom?: { traceId: string; spanId?: string | null; relation: TraceLinkRelation };
  skipFreezeOpenCards?: boolean;
  cardSubmission?: { sourceMessageId: string; digest: string; actionId?: string | null; buttonText?: string | null };
}
export interface TurnHandle { session: SessionRecord; userMessage: MessageRecord; traceId: string; completion: Promise<TurnResult>; }
export interface TurnResult {
  assistantMessage: MessageRecord; toolExecutions: ToolExecutionRecord[]; factCard?: StructuredFactCard;
  usage?: ModelUsage; aborted: boolean; exhaustedSteps?: boolean; truncated?: boolean; finishReason?: string; error?: string;
  traceId?: string;
}

export interface Scene {
  session: SessionRecord; spec: SideChatSpec; members: PersonaCard[]; history: MessageRecord[];
  triggerId?: string; allowRestricted?: boolean;
  directorReservations?: number;
}

export type BatonResult =
  | { kind: "committed"; message: MessageRecord }
  | { kind: "aborted"; message?: MessageRecord }
  | { kind: "failed"; message?: MessageRecord; error: string };

export interface GroupRuntimePort {
  readonly modelTraceStore: TraceStore | undefined;
  assertSessionAdmission(id: string): void;
  prepareMessage(input: SendMessageInput): {
    content: string;
    dataClass: StoredDataClass;
    images: MessageImageAttachment[];
    session: SessionRecord;
    policy: Pick<SideChatCapabilities, "spec" | "allowCloudEgress">;
    members: PersonaCard[];
  };
  batonRequest(scene: Scene, signal: AbortSignal, traceId: string, baton: GroupRelayMetadata | "director"): ModelStreamRequest;
  executeSingleBaton(scene: Scene, signal: AbortSignal, traceId: string, groupRelay: GroupRelayMetadata): Promise<BatonResult>;
  notifyMessagesSupersededSync(sessionId: string, supersededIds: readonly string[]): void;
  emit(event: RuntimeEvent): void;
}
