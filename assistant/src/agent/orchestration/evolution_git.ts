import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface SelfEvolutionVerifyResult {
  ok: boolean;
  exitCode: number;
  output: string;
  durationMs: number;
}

export function inspectGit(cwd: string, args: string[]) {
  const result = runGitText(cwd, args);
  if (!result.ok) throw new Error(`Cannot inspect evolution worktree: ${result.stderr.trim() || "git inspection failed"}`);
  return result.stdout;
}

export function runtimeDeps(cwd: string, rev: string, file: string) {
  const deps = new Set<string>();
  if (!inspectGit(cwd, ["ls-tree", "-z", rev, "--", file])) return deps;
  const pkg = JSON.parse(inspectGit(cwd, ["show", `${rev}:${file}`]));
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    if (pkg[field] === undefined) continue;
    if (!pkg[field] || typeof pkg[field] !== "object" || Array.isArray(pkg[field])) throw new Error(`Invalid ${file}: ${field}`);
    for (const name of Object.keys(pkg[field])) deps.add(name);
  }
  return deps;
}

export interface GitDiffRawEntry {
  oldMode: string;
  newMode: string;
  status: string;
  filePath: string;
}

export const GIT_SHA_RE = /^[0-9a-f]{40,64}$/;
export const MAX_VERIFY_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

// --- Git & Worktree Inspection Helpers ---

export function runGitText(
  cwd: string, args: string[], extraEnv?: Record<string, string>, options?: { maxBuffer?: number; timeoutMs?: number },
) {
  const res = spawnSync("git", args, {
    cwd, env: extraEnv ? { ...process.env, ...extraEnv } : process.env, encoding: "utf8",
    maxBuffer: options?.maxBuffer ?? GIT_MAX_BUFFER, timeout: options?.timeoutMs,
  });
  const exitCode = typeof res.status === "number" ? res.status : null;
  const signal = res.signal ?? null;
  const spawnError = res.error ? res.error.message : null;
  return {
    ok: exitCode === 0 && !spawnError && !signal,
    status: exitCode ?? (spawnError || signal ? 1 : 0),
    exitCode, signal, spawnError, stdout: res.stdout ?? "",
    stderr: res.stderr || spawnError || (signal ? `git terminated by signal ${signal}` : ""),
  };
}

type MergeHeadCheck = { state: "present"; sha: string } | { state: "absent" } | { state: "error"; detail: string };

export function inspectMergeHead(cwd: string): MergeHeadCheck {
  const res = runGitText(cwd, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  if (res.ok) {
    const sha = res.stdout.trim();
    return GIT_SHA_RE.test(sha) ? { state: "present", sha } : { state: "error", detail: `invalid MERGE_HEAD output '${sha}'` };
  }
  if (!res.spawnError && !res.signal && res.exitCode === 1 && !res.stdout.trim() && !res.stderr.trim()) return { state: "absent" };
  return { state: "error", detail: res.stderr.trim() || res.stdout.trim() || res.spawnError || (res.signal ? `signal ${res.signal}` : `exit status ${res.exitCode ?? res.status}`) };
}

function runGitBuffer(cwd: string, args: string[]): { ok: boolean; status: number; stdout: Buffer; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    env: process.env,
    encoding: "buffer",
    maxBuffer: GIT_MAX_BUFFER,
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status ?? (res.error ? 1 : 0),
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ""),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? (res.error ? res.error.message : "")),
  };
}

export function parseNulSeparatedPaths(raw: string): string[] {
  if (!raw) return [];
  return raw.split("\0").filter((entry) => entry.length > 0);
}

export function parseGitDiffRawZ(raw: string): GitDiffRawEntry[] {
  if (!raw) return [];
  const tokens = raw.split("\0");
  const entries: GitDiffRawEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i]!;
    if (!header) {
      i += 1;
      continue;
    }
    if (!header.startsWith(":")) {
      i += 1;
      continue;
    }
    const parts = header.slice(1).trim().split(/\s+/);
    const oldMode = parts[0] ?? "";
    const newMode = parts[1] ?? "";
    const status = parts[4] ?? "";
    const filePath = tokens[i + 1] ?? "";
    if (filePath) {
      entries.push({ oldMode, newMode, status, filePath });
    }
    // Defensive handling in case rename/copy status ever appears (consumes second path token).
    i += (status.startsWith("R") || status.startsWith("C")) ? 3 : 2;
  }
  return entries;
}

export function computePatchSha256(gitDir: string, baseSha: string, headSha: string): string {
  const diff = runGitBuffer(gitDir, ["diff", "--binary", "--no-renames", `${baseSha}..${headSha}`]);
  if (!diff.ok) {
    throw new Error(`Failed to compute git diff for ${baseSha}..${headSha}: ${diff.stderr.trim()}`);
  }
  return crypto.createHash("sha256").update(diff.stdout).digest("hex");
}

const VERIFY_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "BUN_INSTALL",
] as const;

const VERIFY_ENV_SECRET_KEY_RE = /(?:KEY|TOKEN|SECRET|PASS|AUTH|CRED|COOKIE|PRIVATE)/i;

/**
 * Builds a minimal, secret-stripped environment for isolated `verifyWorktree` subprocesses.
 * Host API keys, tokens, cookies, proxy credentials, and unknown env vars are never inherited.
 */
export function buildSanitizedVerifyEnv(
  sourceEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const key of VERIFY_ENV_ALLOWLIST) {
    if (VERIFY_ENV_SECRET_KEY_RE.test(key)) continue;
    const value = sourceEnv[key];
    if (typeof value === "string" && value.length > 0) {
      sanitized[key] = value;
    }
  }
  sanitized.ASSISTANT_DISABLE_KEYCHAIN = "1";
  sanitized.NODE_ENV = "test";
  sanitized.NO_PROXY = "127.0.0.1,localhost,::1";
  sanitized.no_proxy = "127.0.0.1,localhost,::1";
  return sanitized;
}

export function runDefaultVerifyCommand(worktreePath: string, timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS): Promise<SelfEvolutionVerifyResult> {
  const started = performance.now();
  const assistantDir = path.join(worktreePath, "assistant");
  if (!fs.existsSync(assistantDir)) {
    return Promise.resolve({
      ok: false,
      exitCode: 1,
      output: `Missing assistant directory at ${assistantDir}`,
      durationMs: Math.round(performance.now() - started),
    });
  }

  return new Promise((resolve) => {
    let output = "";
    let truncated = false;
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;

    const append = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (output.length >= MAX_VERIFY_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_VERIFY_OUTPUT_BYTES - output.length;
      if (text.length > remaining) {
        output += text.slice(0, remaining);
        truncated = true;
      } else {
        output += text;
      }
    };

    const child = spawn("bun", ["run", "verify"], {
      cwd: assistantDir,
      env: buildSanitizedVerifyEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (ok: boolean, exitCode: number, extraNote?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      if (killTimer) clearTimeout(killTimer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      const finalOut = [output, truncated ? "\n...[verify output truncated]..." : "", extraNote ?? ""]
        .filter(Boolean)
        .join("");
      resolve({
        ok,
        exitCode,
        output: finalOut,
        durationMs: Math.max(0, Math.round(performance.now() - started)),
      });
    };

    const finishTimeout = () => finish(false, 124, `\n[verify timed out after ${timeoutMs}ms]`);
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      clearTimeout(timeoutHandle);
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited before SIGTERM.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited before SIGKILL.
        }
      }, 2000);
      killTimer.unref?.();
      forceSettleTimer = setTimeout(finishTimeout, 2500);
      forceSettleTimer.unref?.();
    }, timeoutMs);
    timeoutHandle.unref?.();

    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (err) => {
      if (!timedOut) finish(false, 1, `\n[verify spawn error: ${err.message}]`);
    });
    child.on("close", (code) => {
      if (timedOut) return finishTimeout();
      const exitCode = code ?? 1;
      finish(exitCode === 0, exitCode);
    });
  });
}
