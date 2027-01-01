import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { KernelToolGateway } from "../../kernel/tool_gateway.ts";
import type { SessionRecord } from "../../types.ts";
import type { CognitiveIndex } from "../cognition/cognitive_index.ts";
import type { WorkSessionManager } from "../execution/work_sessions.ts";
import type { ArtifactRecord } from "../execution/work_contracts.ts";
import { newSpanId, newTraceId } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";

export interface WatchdogSweepReport {
  vaultSynced: number;
  expiredLeasesRecovered: number;
  expiredApprovalsCleaned: number;
  orphanedAcpPermissionsCleaned: number;
  stalledActiveWorkPaused: number;
  unknownExecutionsChecked: number;
  staleWorktreesCleaned: number;
}

export interface ContinueResolution {
  found: boolean;
  ambiguous: boolean;
  workSession?: SessionRecord;
  latestArtifact?: ArtifactRecord | null;
  candidates?: SessionRecord[];
  reason?: string;
}

/**
 * L3 Recovery Watchdog & Unambiguous Session Continue Resolver (V1.3 §7.1 / C02 / C03 / D05).
 */
export class RecoveryWatchdog {
  constructor(
    private readonly db: KernelDatabase,
    private readonly toolGateway: KernelToolGateway,
    private readonly cognitiveIndex: CognitiveIndex,
    private readonly workSessions: WorkSessionManager,
    private readonly expireOrphanedAcpPermissions?: () => number,
    private readonly onApprovalExpired?: (approvalId: string) => void,
    private readonly traceStore?: TraceStore,
    private readonly worktreesBaseDir?: string,
    private readonly worktreeGraceMs = 3_600_000,
    private readonly pausedWorktreeGraceMs = 7 * 24 * 3_600_000,
  ) {}

  private collectActiveSelfEvolutionProtection(): { sessionIds: Set<string>; worktreePaths: Set<string> } {
    const sessionIds = new Set<string>();
    const worktreePaths = new Set<string>();
    const raw = this.db.getState("self_evolution_proposals_v1");
    if (!raw) return { sessionIds, worktreePaths };
    const terminalStatuses = new Set(["applied", "rejected", "rolled_back", "cancelled", "completed", "failed"]);
    try {
      const parsed = JSON.parse(raw) as { proposals?: Array<Record<string, unknown>> };
      for (const proposal of parsed.proposals ?? []) {
        if (!proposal || typeof proposal !== "object") continue;
        const status = typeof proposal.status === "string" ? proposal.status.toLowerCase() : "";
        if (terminalStatuses.has(status)) continue;
        if (typeof proposal.workSessionId === "string" && proposal.workSessionId.trim()) {
          sessionIds.add(proposal.workSessionId.trim());
        }
        if (typeof proposal.worktreePath === "string" && proposal.worktreePath.trim()) {
          worktreePaths.add(path.resolve(proposal.worktreePath.trim()));
        }
      }
    } catch {
      // Malformed proposal state is fail-open.
    }
    return { sessionIds, worktreePaths };
  }

  private async runGitWorktreePruneAsync(repoRoot: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const proc = Bun.spawn(["git", "-C", repoRoot, "worktree", "prune"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      await Promise.race([
        proc.exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            try { proc.kill("SIGKILL"); } catch { /* process already exited */ }
            resolve();
          }, 5_000);
          timer.unref?.();
        }),
      ]);
    } catch {
      // Best-effort git worktree prune.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async cleanupStaleTerminalWorktrees(nowMs: number): Promise<number> {
    if (!this.worktreesBaseDir || !fs.existsSync(this.worktreesBaseDir)) return 0;
    const baseDir = path.resolve(this.worktreesBaseDir);
    let cleaned = 0;
    const pruneRoots = new Set<string>();
    let pendingApprovalSessionIds: Set<string> | null = null;
    let evoProtection: { sessionIds: Set<string>; worktreePaths: Set<string> } | null = null;

    try {
      for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const full = path.join(baseDir, entry.name);
        // Directory naming convention from AcpExecutor: `<workSessionId>-<attemptId>`
        const match = /^(sess_[a-zA-Z0-9]+)-/.exec(entry.name);
        const sessionId = match?.[1] ?? null;
        let isStalePaused = false;
        if (sessionId) {
          if (this.workSessions.isRunning(sessionId)) continue;
          const sess = this.db.getSession(sessionId);
          if (sess) {
            if (sess.status === "paused") {
              isStalePaused = true;
            } else if (sess.status !== "completed" && sess.status !== "cancelled") {
              continue;
            }
          }
        }
        try {
          const stat = fs.statSync(full);
          const ageMs = nowMs - stat.mtimeMs;
          const requiredGraceMs = isStalePaused ? this.pausedWorktreeGraceMs : this.worktreeGraceMs;
          if (ageMs < requiredGraceMs) continue;

          if (isStalePaused && sessionId) {
            if (!pendingApprovalSessionIds) {
              pendingApprovalSessionIds = new Set(
                this.toolGateway.ledger
                  .listApprovals("pending")
                  .map((a) => a.sessionId)
                  .filter((id): id is string => Boolean(id)),
              );
            }
            if (pendingApprovalSessionIds.has(sessionId)) continue;
            if (!evoProtection) {
              evoProtection = this.collectActiveSelfEvolutionProtection();
            }
            if (evoProtection.sessionIds.has(sessionId) || evoProtection.worktreePaths.has(path.resolve(full))) {
              continue;
            }
          }

          // If this worktree belongs to a git repo, record its parent git dir so we can run `git worktree prune` afterward
          const gitFile = path.join(full, ".git");
          if (fs.existsSync(gitFile) && fs.lstatSync(gitFile).isFile()) {
            const gitPtr = fs.readFileSync(gitFile, "utf8").trim();
            const m = /^gitdir:\s*(.+)$/i.exec(gitPtr);
            if (m?.[1]) {
              const gitDir = path.resolve(full, m[1].trim());
              const worktreesIdx = gitDir.lastIndexOf(`${path.sep}.git${path.sep}worktrees${path.sep}`);
              if (worktreesIdx > 0) pruneRoots.add(gitDir.slice(0, worktreesIdx));
            }
          }
          fs.rmSync(full, { recursive: true, force: true });
          cleaned += 1;
          if (isStalePaused && sessionId) {
            this.db.appendAuditEvent({
              eventType: "watchdog.stale_paused_worktree_cleaned",
              actor: "system",
              sessionId,
              dataClass: "public",
              payload: { sessionId, worktreePath: full, ageMs: Math.round(ageMs) },
            });
          }
        } catch {
          // Ignore transient fs errors on individual worktree entries.
        }
      }
      for (const repoRoot of pruneRoots) {
        await this.runGitWorktreePruneAsync(repoRoot);
      }
    } catch {
      // Fail-open when worktrees base dir cannot be read.
    }
    return cleaned;
  }

  public async runSweep(nowDate = new Date()): Promise<WatchdogSweepReport> {
    if (this.db.getState("restore_paused") === "true") return {
      vaultSynced: 0, expiredLeasesRecovered: 0, expiredApprovalsCleaned: 0, orphanedAcpPermissionsCleaned: 0,
      stalledActiveWorkPaused: 0, unknownExecutionsChecked: 0, staleWorktreesCleaned: 0,
    };
    const sync = this.cognitiveIndex.syncFromVault();
    if (!this.cognitiveIndex.isMessageIndexComplete()) {
      this.cognitiveIndex.backfillMessages({ batchSize: 500 });
    }
    const hasExpiredLease = Boolean(
      this.db.raw.query<{ ok: number }, [string]>(
        "SELECT 1 AS ok FROM learning_outbox WHERE status = 'leased' AND lease_until IS NOT NULL AND lease_until <= ? LIMIT 1",
      ).get(nowDate.toISOString()),
    );
    const expiredLeasesRecovered = hasExpiredLease ? this.db.recoverExpiredLearningLeases(nowDate) : 0;
    const orphanedAcpPermissionsCleaned = this.expireOrphanedAcpPermissions ? this.expireOrphanedAcpPermissions() : 0;

    // Expire stale waiting approvals past expires_at (C02)
    let expiredApprovalsCleaned = 0;
    const nowMs = nowDate.getTime();
    for (const approval of this.toolGateway.ledger.listApprovals("pending")) {
      if (!approval.expiresAt) continue;
      const expMs = Date.parse(approval.expiresAt);
      if (Number.isFinite(expMs) && nowMs > expMs) {
        if (approval.details.acpPermission && this.workSessions.approvals) {
          this.workSessions.approvals.resolve(approval.id, "expire");
          expiredApprovalsCleaned++;
          continue;
        }
        this.toolGateway.ledger.resolveApproval(approval.id, "expired", "Approval expired during watchdog sweep", "expired");
        if (approval.toolExecutionId) {
          const ex = this.toolGateway.ledger.getExecution(approval.toolExecutionId);
          if (ex && ex.executionState === "not_started") {
            this.toolGateway.ledger.transitionExecution(ex.id, "rejected", {
              errorText: "Approval expired", approvalState: "expired", executionState: "cancelled",
            });
          }
        }
        this.onApprovalExpired?.(approval.id);
        expiredApprovalsCleaned += 1;
      }
    }

    // Detect orphaned `active` work sessions that have no live runner (e.g. after stall/crash).
    // Reconcile remote-targeted sessions into `waiting_for_device` first so they auto-resume on node reconnect.
    let stalledActiveWorkPaused = 0;
    const reconciledRemote = this.workSessions.reconcileInterruptedRemoteWorkSessions(
      "检测到远程后台任务运行异常中断，等待目标设备重新上线后自动续跑。",
    );
    stalledActiveWorkPaused += reconciledRemote.length;
    for (const w of this.db.listSessions("work")) {
      if (w.status !== "active" || this.workSessions.isRunning(w.id)) continue;
      if (this.workSessions.pauseOrphan(w.id)) stalledActiveWorkPaused += 1;
    }

    this.workSessions.approvals?.recover(nowMs);
    this.workSessions.recoverPendingDeliveries();

    // Re-verify unknown side effects without blind retries (C03)
    const unknowns = this.toolGateway.ledger.listUnknownExecutions();
    for (const ex of unknowns) {
      await this.toolGateway.verifyUnknownExecution(ex.id).catch(() => undefined);
    }

    // Sweep stale worktree directories left behind by terminal or long-abandoned paused work sessions
    const staleWorktreesCleaned = await this.cleanupStaleTerminalWorktrees(nowMs);

    const report: WatchdogSweepReport = {
      vaultSynced: sync.synced,
      expiredLeasesRecovered,
      expiredApprovalsCleaned,
      orphanedAcpPermissionsCleaned,
      stalledActiveWorkPaused,
      unknownExecutionsChecked: unknowns.length,
      staleWorktreesCleaned,
    };

    // No-op tick = 0 writes (V1.1 SSD discipline): only record a watchdog trace when actual recovery work occurred.
    const actionCount = expiredLeasesRecovered + expiredApprovalsCleaned + orphanedAcpPermissionsCleaned + stalledActiveWorkPaused + unknowns.length + staleWorktreesCleaned;
    if (actionCount > 0 && this.traceStore) {
      const traceId = newTraceId();
      const spanId = newSpanId();
      const at = nowDate.toISOString();
      this.traceStore.startRun({ traceId, rootKind: "watchdog_recovery", startedAt: at });
      this.traceStore.startSpan({
        spanId, traceId, kind: "watchdog", name: "watchdog.sweep", status: "ok", startedAt: at, endedAt: at,
        summary: { ...report },
      });
      this.traceStore.finishRun(traceId, "ok");
    }

    return report;
  }

  /**
   * D05: Deterministic resolver when user says "继续" on session resume.
   * Selects the single most recent unambiguous unfinished work task & its latest artifact version
   * strictly within the current session + current project (NEVER jumps to another project via lexical match!).
   */
  public resolveContinueTarget(sessionId: string, opts: { projectId?: string | null } = {}): ContinueResolution {
    const parent = this.db.getSession(sessionId);
    if (!parent) return { found: false, ambiguous: false, reason: "session_not_found" };
    const boundProject = (opts.projectId ?? parent.projectId)?.trim().toLowerCase() || null;

    const unfinished = this.db.listSessions("work").filter((w) => {
      if (w.status !== "active" && w.status !== "paused") return false;
      const belongsToParent = w.parentSessionId === sessionId
        || (w.taskSpecJson ? w.taskSpecJson.includes(`"parentSessionId":"${sessionId}"`) : false);
      if (!belongsToParent) return false;
      if (boundProject && w.projectId && w.projectId.toLowerCase() !== boundProject) return false;
      return true;
    });

    if (unfinished.length === 0) return { found: false, ambiguous: false, reason: "no_unfinished_task" };
    if (unfinished.length === 1) {
      const target = unfinished[0]!;
      const latestArtifact = this.workSessions.listArtifacts(target.id)[0] ?? null;
      return { found: true, ambiguous: false, workSession: target, latestArtifact };
    }

    // Multiple unfinished tasks: if the newest is clearly the latest active step and matches current project, pick it;
    // if tied across different projects with no bound project, mark ambiguous instead of guessing!
    const distinctProjects = new Set(unfinished.map((w) => w.projectId ?? ""));
    if (!boundProject && distinctProjects.size > 1) {
      return { found: false, ambiguous: true, candidates: unfinished, reason: "multiple_projects_ambiguous" };
    }

    const picked = unfinished[0]!; // listSessions orders by updated_at DESC
    const latestArtifact = this.workSessions.listArtifacts(picked.id)[0] ?? null;
    return { found: true, ambiguous: false, workSession: picked, latestArtifact, candidates: unfinished };
  }
}
