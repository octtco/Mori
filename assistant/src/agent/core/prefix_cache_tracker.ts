import { createHash } from "node:crypto";
import type { ModelConversationItem, ModelRoleSlot } from "../../types.ts";

export type PrefixCacheDriftReason =
  | "none"
  | "model_changed"
  | "instructions_changed"
  | "tools_changed"
  | "anchor_moved"
  | "compaction"
  | "item_mutated"
  | "prefix_shrunk";

export interface PrefixCacheCheckResult {
  provider: string;
  model: string;
  instructionsHash: string;
  toolsHash: string;
  itemsPrefixHash: string;
  previousItemCount: number;
  currentItemCount: number;
  longestCommonPrefixItems: number;
  firstDivergentItemIndex: number | null;
  commonPrefixRatio: number;
  driftReason: PrefixCacheDriftReason;
  cachePrefixDrift: Record<string, unknown> | null;
}

interface PrefixCacheSnapshot {
  provider: string;
  model: string;
  instructionsHash: string;
  toolsHash: string;
  windowAnchorMessageId: string | null;
  compactionCutoffMessageId: string | null;
  itemHashes: string[];
  itemsPrefixHash: string;
}

function hashWireItem(item: ModelConversationItem): string {
  const sig = item.type === "message"
    ? `m:${item.role}:${item.content}:${item.images?.map((im) => `${im.mimeType}:${im.dataBase64.length}:${im.basename ?? ""}`).join(",") ?? ""}`
    : item.type === "function_call"
      ? `fc:${item.callId}:${item.name}:${item.argumentsJson}`
      : `fco:${item.callId}:${item.output}`;
  return createHash("sha256").update(sig, "utf8").digest("hex").slice(0, 16);
}

/**
 * Agent-layer KV prefix cache monitor (zero kernel edits): compares instructionsHash, toolsHash,
 * and per-item wire hashes against the previous step/turn to detect real prefix divergence.
 */
export class PrefixCacheTracker {
  private readonly snapshots = new Map<string, PrefixCacheSnapshot>();
  private readonly lastResults = new Map<string, PrefixCacheCheckResult>();

  public checkAndRecord(params: {
    sessionId: string;
    roleSlot: ModelRoleSlot;
    provider: string;
    model: string;
    instructionsHash: string;
    toolsHash: string;
    windowAnchorMessageId: string | null;
    compactionCutoffMessageId: string | null;
    items: readonly ModelConversationItem[];
  }): PrefixCacheCheckResult {
    const key = `${params.sessionId}:${params.roleSlot}`;
    const itemHashes = params.items.map(hashWireItem);
    const itemsPrefixHash = createHash("sha256").update(itemHashes.join("|"), "utf8").digest("hex").slice(0, 16);
    const prev = this.snapshots.get(key);

    let result: PrefixCacheCheckResult;
    if (!prev) {
      result = {
        provider: params.provider,
        model: params.model,
        instructionsHash: params.instructionsHash,
        toolsHash: params.toolsHash,
        itemsPrefixHash,
        previousItemCount: 0,
        currentItemCount: itemHashes.length,
        longestCommonPrefixItems: 0,
        firstDivergentItemIndex: null,
        commonPrefixRatio: 1,
        driftReason: "none",
        cachePrefixDrift: null,
      };
    } else {
      const minLen = Math.min(prev.itemHashes.length, itemHashes.length);
      let lcp = 0;
      while (lcp < minLen && prev.itemHashes[lcp] === itemHashes[lcp]) lcp += 1;
      const firstDivergentItemIndex = lcp < prev.itemHashes.length ? lcp : null;
      const commonPrefixRatio = prev.itemHashes.length > 0 ? Number((lcp / prev.itemHashes.length).toFixed(4)) : 1;

      let driftReason: PrefixCacheDriftReason = "none";
      if (prev.provider !== params.provider || prev.model !== params.model) driftReason = "model_changed";
      else if (prev.instructionsHash !== params.instructionsHash) driftReason = "instructions_changed";
      else if (prev.toolsHash !== params.toolsHash) driftReason = "tools_changed";
      else if (prev.compactionCutoffMessageId !== params.compactionCutoffMessageId) driftReason = "compaction";
      else if (prev.windowAnchorMessageId !== params.windowAnchorMessageId) driftReason = "anchor_moved";
      else if (lcp < prev.itemHashes.length) {
        driftReason = itemHashes.length < prev.itemHashes.length && lcp === itemHashes.length
          ? "prefix_shrunk"
          : "item_mutated";
      }

      result = {
        provider: params.provider,
        model: params.model,
        instructionsHash: params.instructionsHash,
        toolsHash: params.toolsHash,
        itemsPrefixHash,
        previousItemCount: prev.itemHashes.length,
        currentItemCount: itemHashes.length,
        longestCommonPrefixItems: lcp,
        firstDivergentItemIndex,
        commonPrefixRatio,
        driftReason,
        cachePrefixDrift: driftReason === "none"
          ? null
          : {
              reason: driftReason,
              firstDivergentItemIndex,
              longestCommonPrefixItems: lcp,
              previousItemCount: prev.itemHashes.length,
              currentItemCount: itemHashes.length,
              commonPrefixRatio,
            },
      };
    }

    this.snapshots.delete(key);
    this.snapshots.set(key, {
      provider: params.provider,
      model: params.model,
      instructionsHash: params.instructionsHash,
      toolsHash: params.toolsHash,
      windowAnchorMessageId: params.windowAnchorMessageId,
      compactionCutoffMessageId: params.compactionCutoffMessageId,
      itemHashes,
      itemsPrefixHash,
    });
    this.lastResults.delete(key);
    this.lastResults.set(key, result);
    if (this.snapshots.size > 512) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest) {
        this.snapshots.delete(oldest);
        this.lastResults.delete(oldest);
      }
    }
    return result;
  }

  public getLastCheck(sessionId: string, roleSlot: ModelRoleSlot = "companion"): PrefixCacheCheckResult | null {
    return this.lastResults.get(`${sessionId}:${roleSlot}`) ?? null;
  }
}
