import type { ApiRouterDeps } from "./contracts.ts";
import { err } from "./response.ts";

type RestoreDeps = Pick<ApiRouterDeps, "db" | "runtime" | "workSessions" | "personaMemory" | "sideChatState" | "lorebook">;

export async function withRestorePause(deps: RestoreDeps, restore: () => Response, preflight?: () => Response | undefined): Promise<Response> {
  const wasRestorePaused = deps.db.getState("restore_paused") === "true";
  deps.db.setState("restore_paused", "true");
  let started = false;
  let restoreSucceeded = false;
  try {
    const [rtIdle, wkIdle, pmIdle, stateIdle, lorebookIdle] = await Promise.all([
      deps.runtime.quiesce(5000),
      deps.workSessions.quiesce(5000),
      deps.personaMemory ? deps.personaMemory.quiesce(5000) : Promise.resolve(true),
      deps.sideChatState?.quiesce(5000) ?? true,
      deps.lorebook?.quiesce(5000) ?? true,
    ]);
    if (!rtIdle || !wkIdle || !pmIdle || !stateIdle || !lorebookIdle) return err("Active tasks did not stop in time; restore aborted.", 409);
    const rejection = preflight?.();
    if (rejection) return rejection;
    deps.personaMemory?.beginRestore();
    try { deps.sideChatState?.beginRestore(); }
    catch (error) { deps.personaMemory?.finishRestore(false); throw error; }
    try { deps.lorebook?.beginRestore(); }
    catch (error) {
      deps.sideChatState?.finishRestore(false);
      deps.personaMemory?.finishRestore(false);
      throw error;
    }
    started = true;
    const response = restore();
    restoreSucceeded = response.status >= 200 && response.status < 300;
    return response;
  } finally {
    // If restore succeeded, onArtifactsRestored already called finishRestore(true); if no forgetAndBackup was wired, ensure cleanup here.
    // If restore failed AFTER database swap, finishRestore(false) keeps .restoring fail-closed!
    if (started) {
      if (restoreSucceeded) {
        if (deps.lorebook?.isRestoring()) deps.lorebook.finishRestore(true);
        if (deps.sideChatState?.store.isRestoring()) deps.sideChatState.finishRestore(true);
        if (deps.personaMemory?.store.isRestoring()) deps.personaMemory.finishRestore(true);
      } else {
        deps.lorebook?.finishRestore(false);
        deps.sideChatState?.finishRestore(false);
        deps.personaMemory?.finishRestore(false);
      }
    }
    deps.runtime.resumeAccepting();
    if (!started && !wasRestorePaused) {
      deps.db.setState("restore_paused", "false");
      deps.workSessions.recoverPendingDeliveries();
    }
  }
}
