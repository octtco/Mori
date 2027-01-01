import type { SafeDaemonReloader } from "../agent/orchestration/evolution_reload.ts";
import type { RunningAssistantServer } from "../agent/server/server.ts";
import type { SideEffectLedger } from "../kernel/tool_gateway.ts";
import type { BootstrappedAssistant, BootstrapOverrides } from "./types.ts";
import { createMaintenanceRunner } from "./maintenance.ts";

type LifecycleInputs = Pick<BootstrappedAssistant,
  "config" | "db" | "routines" | "deviceNodeHub" | "recoveryWatchdog" | "learningWorker" | "toolGateway" | "workSessions"
  | "executorRouter" | "notifications" | "lorebook" | "sideChatState" | "personaMemory" | "browserAdapter" | "runtime" | "traceStore"
  | "forgetAndBackup" | "selfEvolution" | "dreamingService" | "autoEvolutionRunner"
> & {
  overrides: Pick<BootstrapOverrides, "disableBackgroundTimers" | "disableAutoEvolution" | "watchdogIntervalMs" | "learningIntervalMs">;
  server: RunningAssistantServer | null;
  sideEffectLedger: SideEffectLedger;
  shutdownController: AbortController;
  daemonReloader: Pick<SafeDaemonReloader, "dispose">;
  unsubscribeDeviceNodes: () => void;
  cancelLearningDrain: () => void;
};

export function startLifecycle({
  config, overrides, db, routines, deviceNodeHub, recoveryWatchdog, learningWorker, toolGateway, workSessions, executorRouter,
  notifications, lorebook, sideChatState, personaMemory, browserAdapter, runtime, traceStore, forgetAndBackup, selfEvolution,
  dreamingService, autoEvolutionRunner, server, sideEffectLedger, shutdownController, unsubscribeDeviceNodes, cancelLearningDrain,
  daemonReloader,
}: LifecycleInputs) {
  const { signal } = shutdownController;
  const routineTimer = overrides.disableBackgroundTimers ? undefined : setInterval(() => {
    if (signal.aborted) return;
    void routines.tick().catch(() => console.error("[personal-agent] Routine scheduler tick failed."));
  }, 30_000);
  routineTimer?.unref?.();

  const watchdogTimer = overrides.disableBackgroundTimers ? undefined : setInterval(() => {
    if (signal.aborted) return;
    try {
      deviceNodeHub.reapStaleNodes();
    } catch {
      console.error("[personal-agent] DeviceNodeHub stale reaper failed.");
    }
    void recoveryWatchdog.runSweep().catch(() => console.error("[personal-agent] RecoveryWatchdog sweep failed."));
  }, Math.max(100, overrides.watchdogIntervalMs ?? 60_000));
  watchdogTimer?.unref?.();

  const learningTimer = overrides.disableBackgroundTimers ? undefined : setInterval(() => {
    if (signal.aborted) return;
    if (db.getState("restore_paused") === "true" || db.getState("pause_all_background") === "true") return;
    if (!learningWorker.isAutoLearningEnabled()) return;
    void learningWorker.processDueEvents({ limit: 16 }).catch(() => console.error("[personal-agent] LearningWorker tick failed."));
  }, Math.max(100, overrides.learningIntervalMs ?? 45_000));
  learningTimer?.unref?.();

  const { runMaintenanceTick, getActiveDream } = createMaintenanceRunner({
    config, db, deviceNodeHub, forgetAndBackup, traceStore, selfEvolution, dreamingService, autoEvolutionRunner, overrides, signal,
  });
  const maintenanceTimer = overrides.disableBackgroundTimers ? undefined : setInterval(() => {
    if (signal.aborted) return;
    runMaintenanceTick();
  }, 15 * 60 * 1000);
  maintenanceTimer?.unref?.();
  const startupMaintenanceTimer = overrides.disableBackgroundTimers ? undefined : setTimeout(() => {
    if (signal.aborted) return;
    runMaintenanceTick();
  }, 15_000);
  startupMaintenanceTimer?.unref?.();

  if (!overrides.disableBackgroundTimers) {
    queueMicrotask(() => {
      if (signal.aborted) return;
      void recoveryWatchdog.runSweep().catch(() => undefined);
    });
  } else {
    for (const ex of sideEffectLedger.listUnknownExecutions()) void toolGateway.verifyUnknownExecution(ex.id).catch(() => undefined);
  }

  let shutdownComplete = false;
  let shutdownGracefullyPromise: Promise<void> | null = null;
  const clearBackgroundTimers = () => {
    shutdownController.abort();
    daemonReloader.dispose();
    cancelLearningDrain();
    if (routineTimer) clearInterval(routineTimer);
    if (watchdogTimer) clearInterval(watchdogTimer);
    if (learningTimer) clearInterval(learningTimer);
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    if (startupMaintenanceTimer) clearTimeout(startupMaintenanceTimer);
  };
  const stopAcceptingWork = () => {
    server?.stop();
    clearBackgroundTimers();
  };
  const closeResources = () => {
    unsubscribeDeviceNodes();
    deviceNodeHub.dispose();
    notifications.dispose();
    lorebook.dispose();
    sideChatState.dispose();
    personaMemory.dispose();
    traceStore.close();
    db.close();
  };
  const shutdown = () => {
    if (shutdownComplete || shutdownGracefullyPromise) return;
    shutdownComplete = true;
    stopAcceptingWork();
    runtime.abortAll();
    void workSessions.quiesce(500);
    void executorRouter.dispose();
    void browserAdapter.dispose?.();
    closeResources();
  };
  const drainAndClose = async (timeoutMs: number, reason?: string) => {
    stopAcceptingWork();
    const waitMs = Math.max(100, timeoutMs);
    const runtimeIdle = runtime.quiesce(waitMs);
    const normalizedReason = reason?.trim() || "shutdown_graceful";
    const signalName = normalizedReason.startsWith("signal:") ? normalizedReason.slice("signal:".length) : null;
    try {
      const activeWorkSessionIds = db.raw
        .query<{ id: string }, []>("SELECT id FROM sessions WHERE kind = 'work' AND status = 'active'")
        .all()
        .map((row) => row.id);
      db.appendAuditEvent({
        eventType: "runtime.shutdown",
        actor: "kernel",
        dataClass: "public",
        payload: {
          reason: normalizedReason,
          signal: signalName,
          pid: process.pid,
          activeWorkCount: activeWorkSessionIds.length,
          activeWorkSessionIds,
          at: new Date().toISOString(),
        },
      });
    } catch {
      // Ignore audit failure if database is already closed during shutdown.
    }
    const timeout = Promise.withResolvers<void>();
    const timer = setTimeout(timeout.resolve, waitMs + 250);
    timer.unref?.();
    try {
      const drained = Promise.allSettled([
        runtimeIdle,
        workSessions.quiesce(waitMs),
        personaMemory.quiesce(waitMs),
        lorebook.quiesce(waitMs),
        sideChatState.quiesce(waitMs),
        executorRouter.dispose(),
        Promise.resolve().then(() => browserAdapter.dispose?.()),
        getActiveDream(),
      ]);
      await Promise.race([drained, timeout.promise]);
    } finally {
      clearTimeout(timer);
    }
    try {
      workSessions.reconcileInterruptedRemoteWorkSessions("Hub 重启导致远程任务中断，等待设备重新上线后自动续跑。");
    } catch {
      // Ignore reconciliation failure if database already closed during shutdown.
    }
    closeResources();
  };
  const shutdownGracefully = (timeoutMs = 2000, reason?: string): Promise<void> => {
    if (shutdownGracefullyPromise) return shutdownGracefullyPromise;
    if (shutdownComplete) return Promise.resolve();
    // Publish before aborting turns so even reentrant shutdown requests join this drain.
    const pending = Promise.withResolvers<void>();
    shutdownGracefullyPromise = pending.promise;
    pending.resolve(drainAndClose(timeoutMs, reason));
    return shutdownGracefullyPromise;
  };

  return { runMaintenanceTick, shutdown, shutdownGracefully };
}
