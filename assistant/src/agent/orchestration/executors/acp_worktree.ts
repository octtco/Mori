import type { AcpAgentPresetId, ResolvedAcpAgentConfig } from "../../contracts/acp.ts";
import fs from "node:fs";
import path from "node:path";
import type { WorktreeHandle, WorktreeSummary } from "../../../kernel/process_control.ts";

export interface AcpWorktreeHandoffMetadata {
  worktreePath: string;
  repoRoot: string | null;
  branch: string | null;
  headSha: string | null;
  baseCommit: string | null;
  hasChanges: boolean;
  changedFiles: string[];
  changedFilesSummary: string;
  diffStat: string;
  nodeId: string;
  agentId: AcpAgentPresetId;
  externalConversationId: string | null;
}

export async function runGitCaptureAsync(
  args: readonly string[],
  cwd: string,
  timeoutMs = 4000,
): Promise<{ ok: boolean; stdout: string }> {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    proc = Bun.spawn(["git", ...args], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    timer = setTimeout(() => {
      try { proc?.kill("SIGKILL"); } catch { /* already exited */ }
    }, timeoutMs);
    timer.unref?.();
    const stdoutPromise = proc.stdout && typeof proc.stdout !== "number"
      ? new Response(proc.stdout).text()
      : Promise.resolve("");
    const [exitCode, stdout] = await Promise.all([proc.exited, stdoutPromise]);
    return { ok: exitCode === 0, stdout };
  } catch {
    return { ok: false, stdout: "" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readWorktreeHeadCommitAsync(worktreePath: string): Promise<string | null> {
  const res = await runGitCaptureAsync(["rev-parse", "HEAD"], worktreePath, 3000);
  const sha = res.stdout.trim();
  return res.ok && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
}

async function readWorktreeBranchNameAsync(worktreePath: string): Promise<string | null> {
  const res = await runGitCaptureAsync(["symbolic-ref", "--short", "HEAD"], worktreePath, 3000);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : null;
}

export function canonicalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return trailingSegments.length > 0 ? path.join(real, ...trailingSegments.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function normalizeAcpDiffPath(rawPath: string, baseDir?: string | null): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (baseDir && path.isAbsolute(trimmed)) {
    const canonicalBase = canonicalizePathForCompare(baseDir);
    const canonicalTarget = canonicalizePathForCompare(trimmed);
    const rel = path.relative(canonicalBase, canonicalTarget);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  }
  return trimmed.replace(/\\/g, "/");
}

async function readWorktreeCommitRangeChangesAsync(
  worktreePath: string,
  baseCommit: string | null,
  headCommit: string | null,
): Promise<{ files: string[]; diffStat: string }> {
  if (!baseCommit || !headCommit || baseCommit === headCommit) {
    return { files: [], diffStat: "" };
  }
  const [namesRes, statRes] = await Promise.all([
    runGitCaptureAsync(["-c", "core.quotepath=false", "diff", "--name-only", `${baseCommit}..${headCommit}`], worktreePath, 4000),
    runGitCaptureAsync(["-c", "core.quotepath=false", "diff", "--stat", `${baseCommit}..${headCommit}`], worktreePath, 4000),
  ]);
  const files = namesRes.ok
    ? namesRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];
  const diffStat = statRes.ok ? statRes.stdout.trim() : "";
  return { files, diffStat };
}

export async function buildWorktreeHandoffMetadataAsync(params: {
  worktree: WorktreeHandle;
  wtSummary: WorktreeSummary | null;
  agentConfig: ResolvedAcpAgentConfig;
  externalConversationId: string | null;
}): Promise<AcpWorktreeHandoffMetadata> {
  const { worktree, wtSummary, agentConfig, externalConversationId } = params;
  const baseCommit = wtSummary?.baseCommit ?? worktree.baseCommit ?? null;
  const headSha = wtSummary?.headCommit ?? null;
  const exists = fs.existsSync(worktree.worktreePath);
  const [branch, committed] = exists
    ? await Promise.all([
        readWorktreeBranchNameAsync(worktree.worktreePath),
        readWorktreeCommitRangeChangesAsync(worktree.worktreePath, baseCommit, headSha),
      ])
    : [null, { files: [], diffStat: "" }];
  const mergedFiles = new Set<string>();
  for (const f of wtSummary?.changedFiles ?? []) mergedFiles.add(f);
  for (const f of committed.files) mergedFiles.add(f);
  const changedFiles = Array.from(mergedFiles);
  const diffStat = [wtSummary?.diffStat?.trim(), committed.diffStat.trim()].filter(Boolean).join("\n");
  const hasChanges = Boolean(wtSummary?.hasChanges || committed.files.length > 0 || (baseCommit && headSha && baseCommit !== headSha));
  const changedFilesSummary = changedFiles.length === 0
    ? "no file changes"
    : `${changedFiles.length} file(s): ${changedFiles.slice(0, 12).join(", ")}${changedFiles.length > 12 ? ` (+${changedFiles.length - 12} more)` : ""}`;
  return {
    worktreePath: worktree.worktreePath,
    repoRoot: worktree.repoRoot,
    branch,
    headSha,
    baseCommit,
    hasChanges,
    changedFiles,
    changedFilesSummary,
    diffStat,
    nodeId: agentConfig.nodeId,
    agentId: agentConfig.agentId,
    externalConversationId,
  };
}
