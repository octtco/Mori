import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { redactSecretString } from "../observability/redaction.ts";
import type { SelfEvolutionHealthCheckResult, SelfEvolutionProposal } from "./self_evolution_service.ts";

export interface EvolutionCommandResult { exitCode: number; stdout?: string; stderr?: string; }
export type EvolutionCommandRunner = (command: string, args: string[], options: { cwd?: string; env?: Record<string, string>; timeoutMs: number }) => Promise<EvolutionCommandResult>;

const MAX_COMMAND_OUTPUT_BYTES = 256 * 1024;

const defaultCommandRunner: EvolutionCommandRunner = (command, args, options) => new Promise((resolve) => {
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let settled = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const appendBounded = (current: string, chunk: unknown): string => {
    const next = `${current}${String(chunk)}`;
    return next.length <= MAX_COMMAND_OUTPUT_BYTES ? next : next.slice(0, MAX_COMMAND_OUTPUT_BYTES);
  };
  const finish = (result: EvolutionCommandResult) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    resolve(result);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      if (!settled) child.kill("SIGKILL");
    }, 2000);
    killTimer.unref?.();
  }, options.timeoutMs);
  timer.unref?.();
  child.stdout.on("data", (chunk) => { stdout = appendBounded(stdout, chunk); });
  child.stderr.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); });
  child.on("error", (error) => finish({ exitCode: timedOut ? 124 : 1, stdout, stderr: `${stderr}\n${error.message}`.slice(0, MAX_COMMAND_OUTPUT_BYTES) }));
  child.on("close", (code) => finish({ exitCode: timedOut ? 124 : (code ?? 1), stdout, stderr: timedOut ? `${stderr}\ncommand timed out after ${options.timeoutMs}ms`.slice(0, MAX_COMMAND_OUTPUT_BYTES) : stderr }));
});

function sanitizedEnv(source: Record<string, string | undefined>): Record<string, string> {
  const allowed = ["PATH", "HOME", "USER", "TMPDIR", "LANG", "LC_ALL", "NO_PROXY", "no_proxy", "BUN_INSTALL"];
  const env: Record<string, string> = {};
  for (const key of allowed) if (source[key]) env[key] = source[key]!;
  env.ASSISTANT_DISABLE_KEYCHAIN = "1";
  return env;
}

export function createDefaultPostMergeHealthCheck(params: {
  repoRoot: string;
  timeoutMs?: number;
  commandRunner?: EvolutionCommandRunner;
  env?: Record<string, string | undefined>;
}): (proposal: SelfEvolutionProposal) => Promise<SelfEvolutionHealthCheckResult> {
  const assistantDir = path.join(params.repoRoot, "assistant");
  const verifyScript = path.join(assistantDir, "scripts", "verify.ts");
  const packageJson = path.join(assistantDir, "package.json");
  const timeoutMs = Math.max(1000, Math.trunc(params.timeoutMs ?? 90_000));
  const run = params.commandRunner ?? defaultCommandRunner;
  const env = sanitizedEnv(params.env ?? process.env);
  return async () => {
    if (!fs.existsSync(verifyScript) || !fs.existsSync(packageJson)) {
      return { ok: true, detail: "Skipped assistant sanity check (no assistant/package.json in target repo)." };
    }
    const outputs: string[] = [];
    const checks: Array<[string, string[]]> = [["bun", ["run", "typecheck"]], ["bun", ["run", "lint"]], ["bun", ["test", "tests/arch_guard.test.ts"]]];
    for (const [command, args] of checks) {
      const result = await run(command, args, { cwd: assistantDir, env, timeoutMs });
      const output = redactSecretString(`${result.stdout ?? ""}\n${result.stderr ?? ""}`).value.trim();
      outputs.push(`${command} ${args.join(" ")} exit=${result.exitCode}${output ? `\n${output.slice(-4000)}` : ""}`);
      if (result.exitCode !== 0) return { ok: false, detail: outputs.join("\n\n") };
    }
    return { ok: true, detail: outputs.join("\n\n") };
  };
}

export interface EvolutionReloadBreadcrumb {
  proposalId: string;
  mergedCommitSha: string | null;
  preMergeHeadSha: string | null;
  scheduledAt: string;
}

export interface SafeDaemonReloader {
  scheduleReload(proposal: SelfEvolutionProposal): boolean;
  dispose(): void;
}

export function createSafeDaemonReloader(params: {
  db: KernelDatabase;
  env: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  delayMs?: number;
  commandRunner?: EvolutionCommandRunner;
  onScheduled?: (breadcrumb: EvolutionReloadBreadcrumb) => void;
  disableBackgroundTimers?: boolean;
  allowInTests?: boolean;
}): SafeDaemonReloader {
  const platform = params.platform ?? process.platform;
  const delayMs = Math.max(0, Math.trunc(params.delayMs ?? 1500));
  const injectedCommandRunner = Boolean(params.commandRunner);
  const run = params.commandRunner ?? defaultCommandRunner;
  const inTest = params.env.BUN_TEST === "1" || params.env.NODE_ENV === "test" || params.env.ASSISTANT_DISABLE_KEYCHAIN === "1" || params.disableBackgroundTimers === true
    || process.argv.some((arg) => arg === "test" || arg.endsWith(".test.ts"));
  const managed = params.env.ASSISTANT_AUTO_RELOAD_ON_EVOLUTION === "true"
    || Boolean(params.env.INVOCATION_ID)
    || (platform === "darwin" && process.ppid === 1);
  const enabled = params.env.ASSISTANT_AUTO_RELOAD_ON_EVOLUTION !== "false" && managed && (!inTest || params.allowInTests === true);
  const pending = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;

  return {
    dispose() {
      disposed = true;
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    },
    scheduleReload(proposal) {
      if (!enabled || disposed) return false;
      const breadcrumb: EvolutionReloadBreadcrumb = {
        proposalId: proposal.id,
        mergedCommitSha: proposal.mergedCommitSha,
        preMergeHeadSha: proposal.preMergeHeadSha,
        scheduledAt: new Date().toISOString(),
      };
      params.db.setState("last_evolution_applied_reload_v1", JSON.stringify(breadcrumb));
      params.db.appendAuditEvent({ eventType: "evolution.reload_scheduled", actor: "system", dataClass: "public", payload: { ...breadcrumb } });
      const timer = setTimeout(() => {
        pending.delete(timer);
        if (!injectedCommandRunner) {
          const spawnDetached = (command: string, args: string[], onFailure?: () => void) => {
            try {
              const child = spawn(command, args, { detached: true, stdio: "ignore" });
              child.once("error", () => onFailure?.());
              child.once("close", (code) => { if ((code ?? 1) !== 0) onFailure?.(); });
              child.unref();
            } catch {
              onFailure?.();
            }
          };
          if (platform === "darwin") {
            const uid = typeof process.getuid === "function" ? process.getuid() : 0;
            spawnDetached("launchctl", ["kickstart", "-k", `gui/${uid}/com.personalagent.backend`]);
          } else {
            spawnDetached("systemctl", ["--user", "restart", "alcor-hub.service"], () => {
              try { process.kill(process.pid, "SIGTERM"); } catch {
                // Process termination is best effort during daemon reload fallback.
              }
            });
          }
          return;
        }
        void (async () => {
          if (platform === "darwin") {
            const uid = typeof process.getuid === "function" ? process.getuid() : 0;
            await run("launchctl", ["kickstart", "-k", `gui/${uid}/com.personalagent.backend`], { timeoutMs: 15_000 });
            return;
          }
          const restart = await run("systemctl", ["--user", "restart", "alcor-hub.service"], { timeoutMs: 15_000 });
          if (restart.exitCode !== 0) await run("kill", ["-TERM", String(process.pid)], { timeoutMs: 5_000 });
        })().catch(() => {
          // Reload is best effort after the HTTP response has been scheduled.
        });
      }, delayMs);
      pending.add(timer);
      timer.unref?.();
      params.onScheduled?.(breadcrumb);
      return true;
    },
  };
}

export function reconcileEvolutionReloadOnStartup(db: KernelDatabase): boolean {
  const raw = db.getState("last_evolution_applied_reload_v1");
  if (!raw) return false;
  let breadcrumb: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) breadcrumb = parsed as Record<string, unknown>;
  } catch {
    // Preserve startup resilience while still clearing the stale breadcrumb.
  }
  db.appendAuditEvent({ eventType: "evolution.reload_succeeded", actor: "system", dataClass: "public", payload: { ...breadcrumb } });
  db.deleteState("last_evolution_applied_reload_v1");
  return true;
}
