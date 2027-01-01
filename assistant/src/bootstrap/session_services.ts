import type { ApprovalCoordinator } from "../agent/execution/approval_coordinator.ts";
import { CompanionOrchestrator } from "../agent/orchestration/companion_orchestrator.ts";
import { ForgetAndBackupService } from "../agent/orchestration/forget_and_backup.ts";
import { LearningWorker } from "../agent/orchestration/learning_worker.ts";
import { MultiDeviceSyncService } from "../agent/orchestration/multi_device_sync.ts";
import { ObjectRegistryService } from "../agent/orchestration/object_registry.ts";
import { LorebookService } from "../agent/orchestration/lorebook_service.ts";
import { SideChatStateService } from "../agent/orchestration/side_chat_state_service.ts";
import { PersonaMemoryService } from "../agent/orchestration/persona_memory_service.ts";
import { RecoveryWatchdog } from "../agent/orchestration/recovery_watchdog.ts";
import { NotificationManager } from "../agent/execution/notifications.ts";
import { RoutineManager } from "../agent/execution/routines.ts";
import { SideChatManager } from "../agent/execution/side_chats.ts";
import { InlineCardsService } from "../agent/cards/inline_cards_service.ts";
import type { BootstrappedAssistant, BootstrapOverrides } from "./types.ts";
import { createConnections } from "./connections.ts";

type SessionInputs = Pick<BootstrappedAssistant,
  "config" | "db" | "toolGateway" | "runtime" | "workSessions" | "acpExecutor" | "cognitiveIndex" | "feedbackLedger"
  | "gateway" | "traceStore" | "identity" | "modelSettings" | "segmentedContext" | "markdownVault" | "decisionPointStore"
  | "memoryStore" | "localImageService" | "credBroker"
> & {
  overrides: Pick<BootstrapOverrides,
    "checkPinnedModel" | "learningProposalExtractor" | "syncAdapter" | "disableBackgroundTimers"
    | "personaMemoryOptions" | "lorebookOptions" | "sideChatStateOptions" | "provider" | "fetchImpl" | "suppressPushWhenDeviceFocused"
  >;
  worktreesBaseDir: string;
  approvals: ApprovalCoordinator;
  interrupted: readonly { id: string }[];
  bindLearningWorker: (worker: LearningWorker) => void;
  bindForgetAndBackup: (service: ForgetAndBackupService) => void;
  hasFocusedDevice: () => boolean;
};

export function createSessionServices({
  config, overrides, db, toolGateway, runtime, workSessions, acpExecutor, cognitiveIndex, feedbackLedger,
  gateway, traceStore, identity, modelSettings, segmentedContext, markdownVault, decisionPointStore,
  memoryStore, localImageService, credBroker, worktreesBaseDir, approvals, interrupted,
  bindLearningWorker, bindForgetAndBackup, hasFocusedDevice,
}: SessionInputs) {
  const orchestrator = new CompanionOrchestrator(
    db, toolGateway, runtime, workSessions,
    (approvalId) => { acpExecutor.resolvePermission(approvalId, "cancelled"); },
  );
  const learningWorker = new LearningWorker(
    db, cognitiveIndex, feedbackLedger, gateway, overrides.checkPinnedModel, overrides.learningProposalExtractor, traceStore,
  );
  bindLearningWorker(learningWorker);
  const recoveryWatchdog = new RecoveryWatchdog(
    db, toolGateway, cognitiveIndex, workSessions,
    () => acpExecutor.expireOrphanedPermissions(),
    (approvalId) => {
      acpExecutor.resolvePermission(approvalId, "cancelled");
      runtime.emit({ type: "inbox.updated", approvalId });
    },
    traceStore,
    worktreesBaseDir,
  );

  // Restore callbacks run only after the session services have finished starting.
  const forgetAndBackup = new ForgetAndBackupService(db, cognitiveIndex, (context) => {
    runtime.resetAfterRestore();
    personaMemory.finishRestore(true);
    sideChatState.finishRestore(true);
    lorebook.finishRestore(true);
    sideChats.clearRecentPulls();
    workSessions.reloadArtifactsFromDisk();
    identity.reloadFromDisk();
    modelSettings.reload();
    routines.reloadFromDisk();
    if (context?.restoreKind === "sqlite_only") {
      segmentedContext.clearAllStateForSqliteOnlyRestore("sqlite_only_restore_reset");
      return;
    }
    const revokedSessionIds = new Set<string>();
    const revokedMessageIds = new Set<string>();
    const revokedItemIds = new Set<string>();
    for (const tomb of markdownVault.readRevocations()) {
      const scopeKind = tomb.scopeKind ?? (tomb.itemId.startsWith("source:") ? "source" : "item");
      if (tomb.itemId.startsWith("source:session:")) {
        const sid = tomb.itemId.slice("source:session:".length).trim();
        if (sid) {
          revokedSessionIds.add(sid);
          for (const msg of db.listMessages(sid)) revokedMessageIds.add(msg.id);
        }
      } else if (tomb.itemId.startsWith("source:message:")) {
        const id = tomb.itemId.slice("source:message:".length).trim();
        if (id) revokedMessageIds.add(id);
      } else if (scopeKind === "item" && tomb.itemId && !tomb.itemId.startsWith("source:") && !tomb.itemId.startsWith("session:")) {
        revokedItemIds.add(tomb.itemId);
      }
      for (const ref of tomb.sourceRefs) {
        if (ref.startsWith("message:")) {
          const id = ref.slice("message:".length).trim();
          if (id) revokedMessageIds.add(id);
        } else if (ref.startsWith("msg_")) {
          revokedMessageIds.add(ref);
        } else if (scopeKind === "source" && (ref.startsWith("source:session:") || ref.startsWith("session:"))) {
          const sid = ref.replace(/^source:/, "").slice("session:".length).trim();
          if (sid) {
            revokedSessionIds.add(sid);
            for (const msg of db.listMessages(sid)) revokedMessageIds.add(msg.id);
          }
        }
      }
    }
    for (const sid of revokedSessionIds) {
      segmentedContext.clearSessionState(sid, "restore_revocation_enforce");
    }
    if (revokedMessageIds.size > 0) {
      const ids = Array.from(revokedMessageIds);
      segmentedContext.invalidateBlocksForMessages(null, ids, "restore_revocation_enforce");
      segmentedContext.invalidateWorkingStateForMessages(null, ids, "restore_revocation_enforce");
    }
    if (revokedItemIds.size > 0) {
      segmentedContext.scrubWorkingStateByMatchText(null, Array.from(revokedItemIds), "restore_revocation_enforce");
    }
    decisionPointStore.purgeForForget({
      itemIds: Array.from(revokedItemIds),
      sourceRefs: [
        ...Array.from(revokedSessionIds).map((id) => `session:${id}`),
        ...Array.from(revokedMessageIds).map((id) => `message:${id}`),
      ],
    });
  }, traceStore, decisionPointStore, workSessions);
  bindForgetAndBackup(forgetAndBackup);
  const multiDeviceSync = new MultiDeviceSyncService(db, cognitiveIndex, overrides.syncAdapter);
  const objectRegistry = new ObjectRegistryService(db);
  for (const t of workSessions.createTools()) toolGateway.registerTool(t);
  toolGateway.registerAlias("work_session_spawn", "work_session", (a) => ({ ...a, action: "spawn" }));
  toolGateway.registerAlias("work_session_control", "work_session", (a) => ({ ...a }));
  const sideChats = new SideChatManager(db, runtime, memoryStore, gateway, identity, traceStore, localImageService);
  const personaMemory = new PersonaMemoryService(db, gateway, runtime, {
    disableBackgroundTimers: overrides.disableBackgroundTimers,
    ...overrides.personaMemoryOptions,
  });
  const sideChatState = new SideChatStateService(db, gateway, runtime, localImageService, {
    disableBackgroundTimers: overrides.disableBackgroundTimers,
    ...overrides.sideChatStateOptions,
  });
  const lorebook = new LorebookService(db, gateway, runtime, {
    disableBackgroundTimers: overrides.disableBackgroundTimers,
    ...overrides.lorebookOptions,
  });
  localImageService.setSessionStateReader(id => sideChatState.readSceneContextForImage(id));
  runtime.setPersonaMemoryHooks({
    readLorebook: p => lorebook.readLorebookForPrompt(p),
    readSideChatState: p => sideChatState.readStateForPrompt(p),
    readPersonaMemory: (p) => personaMemory.readMemoryForPrompt(p),
    onMessagesSupersededSync: (sid, ids) => {
      sideChatState.onMessagesSupersededSync(sid, ids);
      lorebook.onMessagesSupersededSync(sid, ids);
      personaMemory.onMessagesSupersededSync(sid, ids);
    },
  });
  sideChats.setPersonaMemoryHooks({
    onSessionDeleting: sid => {
      sideChatState.onSessionDeleting(sid);
      lorebook.onSessionDeleting(sid);
      return personaMemory.onSessionDeleting(sid);
    },
    onSessionDeleted: sid => {
      sideChatState.onSessionDeleted(sid);
      lorebook.onSessionDeleted(sid);
      personaMemory.onSessionDeleted(sid);
    },
    onPersonaDeletingSync: pid => {
      sideChatState.onPersonaDeletingSync(pid);
      lorebook.onPersonaDeletingSync(pid);
      personaMemory.onPersonaDeletingSync(pid);
    },
  });
  forgetAndBackup.setOnForgetScrub((p) => {
    sideChatState.scrubForForgetSync(p);
    lorebook.scrubForForgetSync(p);
    personaMemory.scrubForForgetSync(p);
    const sessions = localImageService.scrubForForgetSync(p);
    for (const sid of sessions) runtime.clearSessionEvents(sid);
  });
  forgetAndBackup.setOnBeforeDatabaseSwap(() => {
    localImageService.cancelAll();
    sideChatState.markRestoreSwapped();
    lorebook.markRestoreSwapped();
    personaMemory.markRestoreSwapped();
  });
  db.getOrCreatePrimaryBotSession();

  const connections = createConnections({ config, overrides, db, credBroker, gateway, modelSettings, runtime });
  const notifications = new NotificationManager({
    db, credBroker, runtime, fetchImpl: overrides.fetchImpl, traceStore,
    isAnyDeviceFocused: overrides.suppressPushWhenDeviceFocused ? hasFocusedDevice : undefined,
  });
  // Remote recovery needs the running attempt before generic orphan handling closes it.
  workSessions.reconcileInterruptedRemoteWorkSessions("检测到远程后台任务在 Hub 重启时中断，等待目标设备重新上线后自动续跑。");
  for (const { id } of interrupted) workSessions.pauseOrphan(id, true);
  approvals.recover();
  workSessions.recoverPendingDeliveries();
  const routines = new RoutineManager({ dataDir: config.dataDir, db, workSessions, runtime, traceStore });
  const inlineCards = new InlineCardsService(db, runtime, traceStore);

  return {
    orchestrator, learningWorker, recoveryWatchdog, forgetAndBackup, multiDeviceSync, objectRegistry,
    sideChats, personaMemory, sideChatState, lorebook, connections, notifications, routines, inlineCards,
  };
}
