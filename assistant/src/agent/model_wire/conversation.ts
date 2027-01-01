import type { ModelConversationItem, ModelInputMessage, ModelProviderRequest, StoredDataClass } from "../../types.ts";

export const COMPACTION_PREFIX = "<summary>\n";
export const COMPACTION_SUFFIX = "\n</summary>";

export function isTruncatedFinishReason(reason?: string): boolean {
  if (!reason) return false;
  const r = reason.toLowerCase();
  return r === "length" || r === "max_tokens" || r === "max_output_tokens" || r === "model_context_window_exceeded" || r === "content_filter";
}

export function currentTurnToolOutputs(items: ModelProviderRequest["items"], currentTurnItemStart?: number) {
  if (!items) return [];
  const lastUser = currentTurnItemStart ?? items.findLastIndex((item) => item.type === "message" && item.role === "user");
  return lastUser < 0 ? [] : items.slice(lastUser + 1).filter((item) => item.type === "function_call_output");
}

export function modelMessagesFromItems(items: readonly ModelConversationItem[]): ModelInputMessage[] {
  return items.flatMap((item) =>
    item.type === "message"
      ? [{
          role: item.role,
          content: item.content,
          dataClass: item.dataClass,
          ...(item.images?.length ? { images: item.images } : {}),
          ...(item.messageId ? { messageId: item.messageId } : {}),
        }]
      : []
  );
}

/**
 * 3A Window-Edge Wire-Protocol Repair (V1.3 §3.2):
 * - Drops orphaned `function_call_output` whose matching `function_call` was cut off before the anchor.
 * - Drops dangling `function_call` that has no matching `function_call_output`.
 * - Strips corrupted/empty Anthropic/OpenAI thinking signatures from replayed `function_call` items.
 */
export function repairConversationItemEdges(items: readonly ModelConversationItem[]): ModelConversationItem[] {
  const callIds = new Set<string>();
  const outputIds = new Set<string>();
  for (const item of items) {
    if (item.type === "function_call") callIds.add(item.callId);
    else if (item.type === "function_call_output") outputIds.add(item.callId);
  }
  const repaired: ModelConversationItem[] = [];
  for (const item of items) {
    if (item.type === "function_call") {
      if (!outputIds.has(item.callId)) continue;
      if (item.providerContext?.anthropicThinking) {
        const cleanThinking = item.providerContext.anthropicThinking.filter((b) =>
          b.type === "thinking" ? Boolean(b.thinking?.trim() && b.signature?.trim()) : Boolean(b.data?.trim()),
        );
        repaired.push({
          ...item,
          providerContext: {
            ...item.providerContext,
            anthropicThinking: cleanThinking.length ? cleanThinking : undefined,
          },
        });
        continue;
      }
      repaired.push(item);
      continue;
    }
    if (item.type === "function_call_output") {
      if (!callIds.has(item.callId)) continue;
      repaired.push(item);
      continue;
    }
    repaired.push(item);
  }
  return repaired;
}

export function checkpointItem(summary: string, dataClass: StoredDataClass): ModelConversationItem {
  return { type: "message", role: "user", content: COMPACTION_PREFIX + summary + COMPACTION_SUFFIX, dataClass };
}
