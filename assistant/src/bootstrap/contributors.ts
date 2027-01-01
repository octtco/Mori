import { resolveSideChatCapabilities } from "../agent/cognition/side_chat_policy.ts";
import { createHash } from "node:crypto";
import { type AcpCapabilityStore, collectWikiUnavailableAcpWarnings } from "../agent/orchestration/acp_capability_store.ts";
import type { DreamingService } from "../agent/orchestration/dreaming_service.ts";
import type { LearningWorker } from "../agent/orchestration/learning_worker.ts";
import { formatConstraintsForPromptWithMeta, resolveConstraints } from "../agent/cognition/constraint_resolver.ts";
import {
  createAcpRosterContextContributor,
  createDeviceNodesContextContributor,
  createDreamNoticeContextContributor,
  createRuntimeHealthPulseContextContributor,
  createWorkingStateContextContributor,
} from "../agent/core/context_builder.ts";
import type { ContextContributor, LifecycleHooks } from "../agent/extensions/types.ts";
import { VaultMemoryModule } from "../agent/memory/vault_memory_adapter.ts";
import { getCurrentTraceContext } from "../agent/observability/trace_context.ts";
import type { BootstrappedAssistant, BootstrapOverrides } from "./types.ts";

type ContributorInputs = Pick<BootstrappedAssistant,
  "db" | "memoryStore" | "cognitiveIndex" | "deviceNodeHub" | "segmentedContext" | "traceQueries"
> & {
  overrides: Pick<BootstrapOverrides,
    "contextContributors" | "topicBoost" | "lifecycleHooks" | "learningIntervalMs" | "disableBackgroundTimers"
  >;
  signal: AbortSignal;
};

export function createContributors({
  overrides, db, memoryStore, cognitiveIndex, deviceNodeHub, segmentedContext, traceQueries, signal,
}: ContributorInputs) {
  const memoryContributor: ContextContributor = {
    name: memoryStore.name,
    contribute: ({ session, userQuery, scope, allowRestricted }) => {
      if (memoryStore instanceof VaultMemoryModule) {
        return memoryStore.recallWithDiagnostics({ session, userQuery, scope, allowRestricted });
      }
      return memoryStore.recall({ session, userQuery, scope, allowRestricted });
    },
  };
  const constraintContributor: ContextContributor = {
    name: "cognitive_constraints",
    contribute: ({ session, scope }) => {
      if (scope === "public_only" || session.kind === "work") return null;
      const isSideChat = session.channel === "web_sidechat";
      const resolution = resolveConstraints(cognitiveIndex, {
        conversationId: session.id,
        sideChatId: isSideChat ? session.id : null,
        projectId: session.projectId ?? null,
        taskKind: session.taskKind ?? null,
        taskRevision: session.taskRevision ?? 1,
      }, isSideChat ? "side_chat" : "companion");
      const formatted = formatConstraintsForPromptWithMeta(resolution);
      const text = formatted.text;
      const toDc = (c: string | null | undefined) => (c === "public" || c === "restricted" ? c : "personal") as "public" | "personal" | "restricted";
      const ruleDiags = [
        ...resolution.applied.map((r) => ({
          id: r.itemId, ruleKey: r.ruleKey, version: r.version, contentHash: r.contentHash,
          decision: "applied" as const, reason: "matched_scope_and_visibility", byRuleId: null, dataClass: toDc(r.classification),
        })),
        ...resolution.candidates.map((r) => ({
          id: r.itemId, ruleKey: r.ruleKey, version: r.version, contentHash: r.contentHash,
          decision: "candidate" as const, reason: "foreground_project_candidate", byRuleId: null, dataClass: toDc(r.classification),
        })),
        ...resolution.suppressed.map((s) => ({
          id: s.rule.itemId, ruleKey: s.rule.ruleKey, version: s.rule.version, contentHash: s.rule.contentHash,
          decision: "suppressed" as const, reason: s.reason, byRuleId: s.byRuleId ?? null, dataClass: toDc(s.rule.classification),
        })),
        ...resolution.excluded.map((e) => ({
          id: e.rule.itemId, ruleKey: e.rule.ruleKey, version: e.rule.version, contentHash: e.rule.contentHash,
          decision: "excluded" as const, reason: e.reason, byRuleId: null, dataClass: toDc(e.rule.classification),
        })),
        ...resolution.conflicts.flatMap((c) => c.competingRules.map((r) => ({
          id: r.itemId, ruleKey: r.ruleKey, version: r.version, contentHash: r.contentHash,
          decision: "conflict" as const, reason: `intersecting_scope_conflict:${c.ruleKey}`, byRuleId: null, dataClass: toDc(r.classification),
        }))),
      ];
      const sourceRefs = formatted.includedRules.map((r) => ({
        sourceKind: "cognitive_doc",
        sourceId: r.itemId,
        sourceVersion: String(r.version),
        sensitive: true,
      }));
      if (!text && ruleDiags.length === 0) return null;
      return {
        text,
        dataClass: formatted.dataClass,
        diagnostics: { rules: ruleDiags, sourceRefs },
      };
    },
  };

  const wikiRecallContributor: ContextContributor = {
    name: "cognitive_wiki_recall",
    contribute: ({ session, userQuery, scope, allowRestricted }) => {
      if (scope === "public_only" || session.kind === "work") return null;
      const isSideChat = session.channel === "web_sidechat";
      const recalled = cognitiveIndex.recallCognitiveContext({
        query: userQuery,
        sessionId: session.id,
        sideChatId: isSideChat ? session.id : null,
        projectId: session.projectId ?? null,
        allowRestricted: scope === "full_trust" && allowRestricted === true,
        topicBoost: overrides.topicBoost,
      });
      const allIncluded = [...recalled.episodes, ...recalled.directoryRows, ...recalled.candidates, ...recalled.notes];
      const includedIds = Array.from(new Set(allIncluded.map((i) => i.itemId)));
      const sourceRefs = allIncluded.map((i) => ({
        sourceKind: "cognitive_doc",
        sourceId: i.itemId,
        sourceVersion: String(i.version),
        sensitive: true,
      }));
      if (!recalled.formattedText && recalled.diagnostics.length === 0) return null;
      return {
        text: recalled.formattedText,
        dataClass: recalled.dataClass,
        recalledMemoryIds: includedIds,
        diagnostics: { memoryCandidates: recalled.diagnostics, sourceRefs },
      };
    },
  };

  const retiredHistoryContributor: ContextContributor = {
    name: "retired_session_history",
    contribute: ({ session, userQuery, scope, allowRestricted }) => {
      if (scope === "public_only" || session.kind !== "bot" || !session.windowAnchorMessageId) return null;
      const recalled = cognitiveIndex.recallRetiredSessionMessages({
        sessionId: session.id,
        anchorMessageId: session.windowAnchorMessageId,
        query: userQuery,
        allowRestricted: scope === "full_trust" && allowRestricted === true,
      });
      if (!recalled.formattedText) return null;
      const hasRestricted = [...recalled.matched, ...recalled.recentDrafts].some((m) => m.dataClass === "restricted");
      const allRetired = [...recalled.matched, ...recalled.recentDrafts];
      const memoryCandidates = allRetired.map((m, idx) => ({
        id: m.id,
        source: "retired_history" as const,
        kind: m.role,
        contentHash: createHash("sha256").update(m.content, "utf8").digest("hex").slice(0, 16),
        score: null,
        rank: idx + 1,
        decision: "included" as const,
        reason: idx < recalled.matched.length ? "retired_lexical_match" : "retired_recent_draft",
        dataClass: m.dataClass,
      }));
      const sourceRefs = allRetired.map((m) => ({ sourceKind: "message", sourceId: m.id, sensitive: true }));
      return {
        text: recalled.formattedText,
        dataClass: hasRestricted ? "restricted" : "personal",
        diagnostics: { memoryCandidates, sourceRefs },
      };
    },
  };

  let learningDrainTimer: ReturnType<typeof setTimeout> | null = null;
  let learningWorkerRef: LearningWorker | null = null;
  const learningDebounceMs = Math.min(5_000, Math.max(40, Math.floor((overrides.learningIntervalMs ?? 45_000) / 3)));
  const triggerLearningDrain = () => {
    if (signal.aborted || overrides.disableBackgroundTimers) return;
    if (!learningWorkerRef || !learningWorkerRef.isAutoLearningEnabled()) return;
    if (db.getState("restore_paused") === "true" || db.getState("pause_all_background") === "true") return;
    // Short debounce coalesces rapid multi-turn chats into ONE batched LLM proposal call (V1.3 §7.2 / §6).
    if (learningDrainTimer) clearTimeout(learningDrainTimer);
    learningDrainTimer = setTimeout(() => {
      learningDrainTimer = null;
      if (signal.aborted || !learningWorkerRef) return;
      void learningWorkerRef.processDueEvents({ limit: 16 }).catch(() => undefined);
    }, learningDebounceMs);
    learningDrainTimer.unref?.();
  };
  const composedLifecycleHooks: LifecycleHooks = {
    onTurnCompleted: (event) => {
      overrides.lifecycleHooks?.onTurnCompleted?.(event);
      triggerLearningDrain();
    },
    onIdle: (session) => {
      overrides.lifecycleHooks?.onIdle?.(session);
    },
  };

  let acpCapabilityStoreRef: AcpCapabilityStore | null = null;
  let dreamingServiceRef: DreamingService | null = null;
  const acpRosterContributor = createAcpRosterContextContributor(() => acpCapabilityStoreRef?.renderRosterForPrompt({
    unavailableWarnings: collectWikiUnavailableAcpWarnings(cognitiveIndex),
  }) ?? "");
  const deviceNodesContributor = createDeviceNodesContextContributor(deviceNodeHub);
  const workingStateContributor = createWorkingStateContextContributor(segmentedContext);
  const dreamNoticeContributor = createDreamNoticeContextContributor(
    (sessionId) => dreamingServiceRef?.consumePendingTailNotices(sessionId) ?? [],
    { db },
  );
  const runtimeHealthPulseContributor = createRuntimeHealthPulseContextContributor({
    db,
    windowMinutes: 30,
    getRecentAnomalies: ({ windowMinutes }) => {
      const since = new Date(Date.now() - windowMinutes * 60_000).toISOString();
      const activeTraceId = getCurrentTraceContext()?.traceId;
      const excludeTraceIds = activeTraceId ? [activeTraceId] : [];
      const anomalies: Array<{ code?: string | null; message: string; at?: string | null }> = [];
      for (const st of traceQueries.listStuckRunningTraces({ olderThanMs: 10 * 60_000, limit: 2, excludeTraceIds })) {
        anomalies.push({
          code: "stuck_running_trace",
          message: `存在卡住 ${Math.round(st.ageMs / 60_000)} 分钟未结束的运行链路 (${st.rootKind})`,
          at: st.lastAt,
        });
      }
      for (const sp of traceQueries.listRecentErrors({ since, limit: 6 })) {
        if (activeTraceId && sp.traceId === activeTraceId) continue;
        if (sp.sessionId && !resolveSideChatCapabilities(db.getSession(sp.sessionId)).allowGlobalDiagnostics) continue;
        if (sp.kind === "provider_retry") continue;
        const msg = typeof sp.summary.errorMessage === "string"
          ? sp.summary.errorMessage
          : typeof sp.summary.error === "string"
            ? sp.summary.error
            : typeof sp.summary.reason === "string"
              ? sp.summary.reason
              : sp.name;
        anomalies.push({
          code: sp.errorCode ?? sp.errorClass ?? sp.kind,
          message: msg,
          at: sp.startedAt,
        });
        if (anomalies.length >= 2) break;
      }
      return anomalies.slice(0, 2);
    },
    listStalledWork: () => db.raw
      .query<{ id: string; title: string; status: string; task_spec_json: string | null }, []>(
        "SELECT id, title, status, task_spec_json FROM sessions WHERE kind = 'work' AND status = 'paused' ORDER BY updated_at DESC LIMIT 2",
      )
      .all()
      .map((r) => {
        let reason: string | null = null;
        if (r.task_spec_json) {
          try {
            const spec = JSON.parse(r.task_spec_json) as {
              pauseReason?: unknown;
              waitingForDeviceReason?: unknown;
              pendingClarification?: { question?: unknown };
            };
            const rawReason = spec.pauseReason ?? spec.waitingForDeviceReason ?? spec.pendingClarification?.question;
            if (typeof rawReason === "string" && rawReason.trim()) reason = rawReason.trim().slice(0, 60);
          } catch (err) {
            void err;
          }
        }
        return { workSessionId: r.id, title: r.title, status: r.status, reason };
      }),
  });

  return {
    buildContextContributors: (): ContextContributor[] => [
      workingStateContributor,
      deviceNodesContributor,
      acpRosterContributor,
      constraintContributor,
      wikiRecallContributor,
      memoryContributor,
      retiredHistoryContributor,
      ...(overrides.contextContributors ?? []),
      runtimeHealthPulseContributor,
      dreamNoticeContributor,
    ],
    lifecycleHooks: composedLifecycleHooks,
    bindAcpCapabilityStore(store: AcpCapabilityStore) { acpCapabilityStoreRef = store; },
    bindDreamingService(service: DreamingService) { dreamingServiceRef = service; },
    bindLearningWorker(worker: LearningWorker) { learningWorkerRef = worker; },
    cancelLearningDrain() {
      if (learningDrainTimer) clearTimeout(learningDrainTimer);
      learningDrainTimer = null;
    },
  };
}
