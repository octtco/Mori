import type { ForgetAndBackupService } from "../agent/orchestration/forget_and_backup.ts";
import { createRuleTools } from "../agent/cognition/rule_tools.ts";
import { CognitiveIndex } from "../agent/cognition/cognitive_index.ts";
import { FeedbackLedger } from "../agent/cognition/feedback_ledger.ts";
import { MarkdownVault } from "../agent/cognition/markdown_vault.ts";
import { SegmentedContextStore } from "../agent/core/segmented_context.ts";
import type { MemoryModule } from "../agent/extensions/types.ts";
import { IdentityStore } from "../agent/identity/identity_store.ts";
import { VaultMemoryModule, type LegacyFileMemoryMigrationReport } from "../agent/memory/vault_memory_adapter.ts";
import { createSegmentedContextTools } from "../agent/tools/context_tools.ts";
import { createConversationHistoryTools } from "../agent/tools/conversation_history.ts";
import { createMemoryForgetTool, searchCognitiveCandidatesForForget } from "../agent/tools/memory_forget_tool.ts";
import { getCurrentTraceContext } from "../agent/observability/trace_context.ts";
import type { SideEffectLedger } from "../kernel/tool_gateway.ts";
import type { BootstrappedAssistant, BootstrapOverrides } from "./types.ts";

type CognitionInputs = Pick<BootstrappedAssistant, "config" | "db" | "traceStore" | "toolGateway"> & {
  overrides: Pick<BootstrapOverrides, "memoryModule">;
  sideEffectLedger: SideEffectLedger;
};

export function createCognition({ config, overrides, db, traceStore, toolGateway, sideEffectLedger }: CognitionInputs) {
  let segmentedContextRef: SegmentedContextStore | null = null;
  const markdownVault = new MarkdownVault(config.dataDir, {
    localDeviceId: () => db.getLocalDeviceIdentity().deviceId,
    nextSyncClock: () => db.tickSyncClock(),
    onDocumentMutated: (ev) => {
      if ((ev.action === "purge_source" || ev.action === "revoke") && segmentedContextRef) {
        const reason = ev.reason ?? ev.action;
        const msgIds = new Set<string>();
        const explicitSessionIds = new Set<string>();
        const collectRef = (ref: string | undefined, allowSessionExpansion: boolean) => {
          if (!ref) return;
          const trimmed = ref.trim();
          if (trimmed.startsWith("source:message:")) {
            const id = trimmed.slice("source:message:".length).trim();
            if (id) msgIds.add(id);
          } else if (trimmed.startsWith("message:")) {
            const id = trimmed.slice("message:".length).trim();
            if (id) msgIds.add(id);
          } else if (trimmed.startsWith("msg_")) {
            msgIds.add(trimmed);
          } else if (allowSessionExpansion && (trimmed.startsWith("source:session:") || trimmed.startsWith("session:"))) {
            const sid = trimmed.replace(/^source:/, "").slice("session:".length).trim();
            if (sid) {
              explicitSessionIds.add(sid);
              for (const msg of db.listMessages(sid)) msgIds.add(msg.id);
            }
          }
        };
        // Only expand `session:<sid>` on explicit source-level purges (`ev.action === "purge_source"` on `ev.docId`),
        // NEVER from item-level `revoke` `sourceRefs` (legacy memories carry `session:<primarySessionId>` provenance).
        collectRef(ev.docId, ev.action === "purge_source");
        for (const r of ev.sourceRefs ?? []) collectRef(r, false);
        for (const sid of explicitSessionIds) {
          segmentedContextRef.clearSessionState(sid, reason);
        }
        if (msgIds.size > 0) {
          const ids = Array.from(msgIds);
          segmentedContextRef.invalidateBlocksForMessages(null, ids, reason);
          segmentedContextRef.invalidateWorkingStateForMessages(null, ids, reason);
        }
      }
      const active = getCurrentTraceContext();
      if (!active?.traceId) return;
      const now = new Date().toISOString();
      const sp = traceStore.startSpan({
        traceId: active.traceId,
        parentSpanId: active.spanId,
        kind: "vault_mutation",
        name: `vault.${ev.action}`,
        status: "ok",
        startedAt: now,
        endedAt: now,
        summary: {
          action: ev.action,
          docId: ev.docId,
          kind: ev.kind ?? null,
          version: ev.version ?? null,
          state: ev.state ?? null,
          contentHash: ev.contentHash ?? null,
          unchanged: ev.unchanged ?? false,
          reason: ev.reason ?? null,
        },
        priority: "low",
      });
      if (ev.docId && !ev.docId.startsWith("source:")) {
        traceStore.addRef(active.traceId, sp, "cognitive_doc", ev.docId);
      }
    },
  });
  const cognitiveIndex = new CognitiveIndex(db, markdownVault);
  cognitiveIndex.syncFromVault();
  cognitiveIndex.backfillMessages({ batchSize: 1000 });
  const feedbackLedger = new FeedbackLedger(db);
  let forgetAndBackupRef: ForgetAndBackupService | null = null;
  for (const t of createRuleTools(db, cognitiveIndex, (itemId, reason) => {
    const existingItem = cognitiveIndex.getItem(itemId);
    const existingDoc = markdownVault.readDocumentById(itemId);
    const result = forgetAndBackupRef
      ? forgetAndBackupRef.forget({ itemId, reason })
      : cognitiveIndex.revokeAndForget(itemId, reason);
    const scrubTokens = [itemId, existingItem?.title, existingItem?.body, existingDoc?.title, existingDoc?.body]
      .filter((tok): tok is string => typeof tok === "string" && tok.trim().length >= 3);
    if (segmentedContextRef && scrubTokens.length > 0) {
      segmentedContextRef.scrubWorkingStateByMatchText(null, scrubTokens, reason);
    }
    return result;
  })) toolGateway.registerTool(t);

  let legacyMemoryMigration: LegacyFileMemoryMigrationReport | null = null;
  const memoryStore: MemoryModule = overrides.memoryModule ?? (() => {
    const vaultMemory = new VaultMemoryModule(db, cognitiveIndex);
    legacyMemoryMigration = vaultMemory.migrateLegacyFileMemoryIfPresent();
    return vaultMemory;
  })();
  for (const t of memoryStore.createTools()) toolGateway.registerTool(t);
  toolGateway.registerTool(createMemoryForgetTool({
    forget: (params) => {
      if (forgetAndBackupRef) return forgetAndBackupRef.forget(params);
      if (params.itemId) {
        const res = cognitiveIndex.revokeAndForget(params.itemId, params.reason ?? "user_forgotten");
        return {
          tombstoneWritten: res.revoked,
          deletedCognitiveIds: res.revoked ? [params.itemId] : [],
          rewrittenCognitiveIds: [],
        };
      }
      return { tombstoneWritten: false, deletedCognitiveIds: [], rewrittenCognitiveIds: [] };
    },
    searchCandidates: (query, ctx) => searchCognitiveCandidatesForForget(
      cognitiveIndex,
      db.getSession(ctx.sessionId),
      query,
      ctx.limit ?? 20,
    ),
    scrubSession: ({ deletedIds, matchTokens, reason }) => {
      if (!segmentedContextRef) return;
      const tokens = [...deletedIds, ...matchTokens].filter((t) => typeof t === "string" && t.trim().length >= 2);
      if (tokens.length > 0) {
        segmentedContextRef.scrubWorkingStateByMatchText(null, tokens, reason);
      }
    },
    cognitiveIndex,
    db,
  }));
  for (const t of createConversationHistoryTools({ db, cognitiveIndex })) toolGateway.registerTool(t);
  const segmentedContext = new SegmentedContextStore({
    db,
    isMessageRevoked: (messageId) =>
      Boolean(markdownVault.isRevoked({ sourceRefs: [`message:${messageId}`], matchItemDerivedSources: true })),
  });
  segmentedContextRef = segmentedContext;
  for (const t of createSegmentedContextTools(segmentedContext)) toolGateway.registerTool(t);
  toolGateway.registerAlias("memory_record", "memory_write", (a) => ({ ...a }));
  const identity = new IdentityStore(db, sideEffectLedger, memoryStore);
  for (const t of identity.createTools()) toolGateway.registerTool(t);

  return {
    markdownVault, cognitiveIndex, feedbackLedger, memoryStore, legacyMemoryMigration, segmentedContext, identity,
    bindForgetAndBackup(service: ForgetAndBackupService) { forgetAndBackupRef = service; },
  };
}
