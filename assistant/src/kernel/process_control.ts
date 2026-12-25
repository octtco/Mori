import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface SanitizedEnvOptions {
  baseEnv?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string | undefined>;
  allowGeminiApiKey?: boolean;
}

export interface WorktreeHandle {
  isolated: boolean;
  repoRoot: string | null;
  worktreePath: string;
  baseCommit: string | null;
  reason?: string;
}

export interface WorktreeSummary {
  hasChanges: boolean;
  changedFiles: string[];
  diffStat: string;
  baseCommit?: string | null;
  headCommit?: string | null;
}

const ALLOWED_BASE_ENV_KEYS = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSH_AUTH_SOCK", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
]);

const FORBIDDEN_SECRET_PATTERNS = [
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^CUSTOM_RELAY_/i,
  /^BARK_/i,
  /^ASSISTANT_API_TOKEN$/i,
  /^AWS_SECRET/i,
];

/**
 * V06 Credential Isolation: builds a clean child process environment that preserves OS/toolchain
 * essentials without leaking Mori's managed provider/Bark/API keys into external coding agents.
 */
export function buildSanitizedChildEnv(options: SanitizedEnvOptions = {}): NodeJS.ProcessEnv {
  const source = options.baseEnv ?? process.env;
  const out: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_BASE_ENV_KEYS) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  if (options.allowGeminiApiKey && source.GEMINI_API_KEY) {
    out.GEMINI_API_KEY = source.GEMINI_API_KEY;
  }
  if (options.extraEnv) {
    for (const [key, val] of Object.entries(options.extraEnv)) {
      if (val === undefined) continue;
      if (FORBIDDEN_SECRET_PATTERNS.some((re) => re.test(key))) continue;
      out[key] = val;
    }
  }
  return out;
}

/**
 * Spawns a subprocess in its own detached POSIX process group (`pgid === child.pid`)
 * so cancellation/shutdown can reliably terminate the entire process tree with zero orphans (C06).
 */
export function spawnManagedProcess(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): ChildProcess {
  return spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    if (process.platform !== "win32") process.kill(-pid, signal);
    else process.kill(pid, signal);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
    try { process.kill(pid, signal); return true; } catch { return false; }
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Escalating process-group termination (`SIGINT` -> `SIGTERM` -> `SIGKILL`) guaranteeing
 * no surviving grandchild shells or helper daemons after cancel, timeout, or sleep/shutdown.
 */
export async function terminateProcessGroup(child: ChildProcess, graceMs = 1500): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;

  const waitExit = (ms: number) => new Promise<boolean>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null || !isProcessAlive(pid)) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(child.exitCode !== null || child.signalCode !== null || !isProcessAlive(pid));
    }, Math.max(50, ms));
    const onExit = () => { clearTimeout(timer); resolve(true); };
    child.once("exit", onExit);
  });

  const stepMs = Math.max(100, Math.floor(graceMs / 2));
  signalProcessGroup(pid, "SIGINT");
  if (await waitExit(stepMs)) return;

  signalProcessGroup(pid, "SIGTERM");
  if (await waitExit(stepMs)) return;

  signalProcessGroup(pid, "SIGKILL");
  try { child.kill("SIGKILL"); } catch { /* already dead */ }
  await waitExit(300);
}

function runGit(cwd: string, args: string[], timeoutMs = 10_000) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: timeoutMs });
}

/**
 * Phase 2 Git Worktree Isolation (V1.3 §08):
 * If `targetDir` is inside a Git repository with at least one commit, creates an isolated detached
 * worktree under `<worktreesBaseDir>/<safeLabel>` so the external coding agent NEVER dirties or
 * destructively rewinds the user's active working tree.
 */
export function prepareWorktreeIsolation(params: {
  targetDir: string;
  worktreesBaseDir: string;
  label: string;
}): WorktreeHandle {
  const resolvedTarget = path.resolve(params.targetDir);
  const top = runGit(resolvedTarget, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || !top.stdout.trim()) {
    return { isolated: false, repoRoot: null, worktreePath: resolvedTarget, baseCommit: null, reason: "not_a_git_repo" };
  }
  const repoRoot = top.stdout.trim();
  const resolvedRepoRoot = path.resolve(repoRoot);
  const canonicalTarget = (() => { try { return fs.realpathSync(resolvedTarget); } catch { return resolvedTarget; } })();
  const canonicalRepoRoot = (() => { try { return fs.realpathSync(resolvedRepoRoot); } catch { return resolvedRepoRoot; } })();
  let relPosix: string | null = null;
  if (canonicalTarget !== canonicalRepoRoot) {
    const relTarget = path.relative(canonicalRepoRoot, canonicalTarget);
    if (relTarget && !relTarget.startsWith("..") && !path.isAbsolute(relTarget)) {
      relPosix = relTarget.split(path.sep).join("/");
      const ignored =
        runGit(canonicalRepoRoot, ["check-ignore", "-q", "--", relPosix]).status === 0
        || runGit(canonicalRepoRoot, ["check-ignore", "-q", "--", `${relPosix}/`]).status === 0;
      if (ignored) {
        return {
          isolated: false,
          repoRoot: null,
          worktreePath: resolvedTarget,
          baseCommit: null,
          reason: "target_dir_gitignored",
        };
      }
    }
  }
  const head = runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (head.status !== 0 || !head.stdout.trim()) {
    return { isolated: false, repoRoot, worktreePath: resolvedTarget, baseCommit: null, reason: "no_head_commit" };
  }
  const baseCommit = head.stdout.trim();
  if (relPosix) {
    const inHeadTree = runGit(canonicalRepoRoot, ["ls-tree", "--name-only", baseCommit, "--", relPosix]);
    if (inHeadTree.status === 0 && !inHeadTree.stdout.trim()) {
      return {
        isolated: false,
        repoRoot: null,
        worktreePath: resolvedTarget,
        baseCommit: null,
        reason: "target_dir_untracked",
      };
    }
  }
  const safeLabel = params.label.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64) || "work";
  const worktreePath = path.join(path.resolve(params.worktreesBaseDir), safeLabel);

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(worktreePath)) {
    return { isolated: true, repoRoot, worktreePath, baseCommit, reason: "reused_existing_worktree" };
  }

  const add = runGit(repoRoot, ["worktree", "add", "--detach", worktreePath, baseCommit], 15_000);
  if (add.status !== 0) {
    return {
      isolated: false,
      repoRoot,
      worktreePath: resolvedTarget,
      baseCommit,
      reason: `worktree_add_failed: ${(add.stderr || add.stdout).trim().slice(0, 200)}`,
    };
  }
  return { isolated: true, repoRoot, worktreePath, baseCommit };
}

export function inspectWorktreeChanges(handle: WorktreeHandle): WorktreeSummary {
  if (!handle.isolated || !fs.existsSync(handle.worktreePath)) {
    return { hasChanges: false, changedFiles: [], diffStat: "", baseCommit: handle.baseCommit ?? null, headCommit: null };
  }
  const status = runGit(handle.worktreePath, ["-c", "core.quotepath=false", "status", "--short", "-uall"]);
  const changedFiles = (status.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const diff = runGit(handle.worktreePath, ["-c", "core.quotepath=false", "diff", "--stat"]);
  const head = runGit(handle.worktreePath, ["rev-parse", "--verify", "HEAD"]);
  const headCommit = head.status === 0 && head.stdout.trim() ? head.stdout.trim() : null;
  return {
    hasChanges: changedFiles.length > 0,
    changedFiles,
    diffStat: (diff.stdout ?? "").trim(),
    baseCommit: handle.baseCommit ?? null,
    headCommit,
  };
}

/** Removes an isolated worktree ONLY if clean (or `force: true`), never deleting unreviewed user/agent edits by default. */
export function cleanupWorktreeIsolation(handle: WorktreeHandle, options: { force?: boolean } = {}): { removed: boolean; reason?: string } {
  if (!handle.isolated || !handle.repoRoot || !fs.existsSync(handle.worktreePath)) {
    return { removed: false, reason: "not_isolated_or_missing" };
  }
  const summary = inspectWorktreeChanges(handle);
  if (summary.hasChanges && !options.force) {
    return { removed: false, reason: "preserved_uncommitted_changes" };
  }
  const args = ["worktree", "remove", ...(options.force ? ["--force"] : []), handle.worktreePath];
  const res = runGit(handle.repoRoot, args, 15_000);
  if (res.status !== 0) {
    return { removed: false, reason: (res.stderr || res.stdout).trim().slice(0, 200) };
  }
  return { removed: true };
}
