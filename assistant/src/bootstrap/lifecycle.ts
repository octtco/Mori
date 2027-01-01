import type { RunningAssistantServer } from "../agent/server/server.ts";
import type { SideEffectLedger } from "../kernel/tool_gateway.ts";
import type { BootstrappedAssistant, BootstrapOverrides } from "./types.ts";
import { createMaintenanceRunner } from "./maintenance.ts";

type LifecycleInputs = Pick<BootstrappedAssistant,
  "config" | "db" | "routines" | "deviceNodeHub" | "recoveryWatchdog" | "learningWorker" | "toolGateway" | "workSessions"
  | "executorRouter" | "notifications" | "sideChatState" | "personaMemory" | "browserAdapter" | "runtime" | "traceStore"
  | "forgetAndBackup" | "selfEvolution" | "dreamingService" | "autoEvolutionRunner"
> & {
  overrides: Pick<BootstrapOverrides, "disableBackgroundTimers" | "disableAutoEvolution" | "watchdogIntervalMs" | "learningIntervalMs">;
  server: RunningAssistantServer | null;
  sideEffectLedger: SideEffectLedger;
  shutdownController: AbortController;
  unsubscribeDeviceNodes: () => void;
  cancelLearningDrain: () => void;
};

export function startLifecycle({
  config, overrides, db, routines, deviceNodeHub, recoveryWatchdog, learningWorker, toolGateway, workSessions, executorRouter,
  notifications, sideChatState, personaMemory, browserAdapter, runtime, traceStore, forgetAndBackup, selfEvolution,
  dreamingService, autoEvolutionRunner, server, sideEffectLedger, shutdownController, unsubscribeDeviceNodes, cancelLearningDrain,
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
  const clearBackgroundTimers = () => {
    shutdownController.abort();
    cancelLearningDrain();
    if (routineTimer) clearInterval(routineTimer);
    if (watchdogTimer) clearInterval(watchdogTimer);
    if (learningTimer) clearInterval(learningTimer);
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    if (startupMaintenanceTimer) clearTimeout(startupMaintenanceTimer);
  };
  const shutdown = () => {
    if (shutdownComplete) return;
    shutdownComplete = true;
    clearBackgroundTimers();
    unsubscribeDeviceNodes();
    deviceNodeHub.dispose();
    void workSessions.quiesce(500);
    void executorRouter.dispose();
    notifications.dispose();
    sideChatState.dispose();
    personaMemory.dispose();
    void browserAdapter.dispose?.();
    runtime.abortAll(); server?.stop(); traceStore.close(); db.close();
  };
  const shutdownGracefully = async (timeoutMs = 2000, reason?: string) => {
    if (shutdownComplete) return;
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
    clearBackgroundTimers();
    runtime.abortAll();
    const waitMs = Math.max(100, timeoutMs);
    await Promise.race([
      Promise.allSettled([
        workSessions.quiesce(waitMs),
        personaMemory.quiesce(waitMs),
        sideChatState.quiesce(waitMs),
        executorRouter.dispose(),
        Promise.resolve(browserAdapter.dispose?.()),
        getActiveDream() ?? Promise.resolve(),
      ]),
      new Promise<void>((resolve) => setTimeout(resolve, waitMs + 250)),
    ]);
    try {
      workSessions.reconcileInterruptedRemoteWorkSessions("Hub 重启导致远程任务中断，等待设备重新上线后自动续跑。");
    } catch {
      // Ignore reconciliation failure if database already closed during shutdown.
    }
    shutdown();
  };

  return { runMaintenanceTick, shutdown, shutdownGracefully };
}
