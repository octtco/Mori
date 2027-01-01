import { dlopen, FFIType } from "bun:ffi";
import fs from "node:fs";
import path from "node:path";
import { redactSecretString } from "../observability/redaction.ts";
import type { SelfEvolutionProposal } from "./evolution_contracts.ts";
import { GIT_SHA_RE, parseNulSeparatedPaths, runGitText } from "./evolution_git.ts";
import { inspectWorktreeSymlinkViolations, validateEvolutionPatchPaths } from "./evolution_path_fence.ts";

export interface SelfEvolutionDiffFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "unknown";
  additions: number;
  deletions: number;
  diff: string;
  truncated: boolean;
}

export interface SelfEvolutionDiffSnapshot {
  proposalId: string;
  source: "worktree" | "recovery_patch" | "merged_commit" | "unavailable";
  branchName: string | null;
  baseCommitSha: string | null;
  headSha: string | null;
  totalFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  files: SelfEvolutionDiffFile[];
  unavailableReason: string | null;
}

const recoveryLimit = 512 * 1024;
const untrackedLimit = 256 * 1024;
const maxUntrackedFiles = 64;
const maxUntrackedTotalBytes = 2 * 1024 * 1024;
const liveScanBudgetMs = 4_000;
const maxDiffFiles = 100;
const rawLimit = 16 * 1024 * 1024;
const gitLimits = { maxBuffer: rawLimit, timeoutMs: 5_000 };
const gitEnv = { GIT_LITERAL_PATHSPECS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };

function allowed(file: string): boolean {
  const fence = validateEvolutionPatchPaths([file]);
  return fence.allowed && fence.normalizedPaths[0] === file;
}

function inside(root: string, file: string): boolean {
  return path.resolve(file).startsWith(path.resolve(root) + path.sep)
    && fs.realpathSync(file).startsWith(fs.realpathSync(root) + path.sep);
}

function loadOpenat() {
  try {
    return dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
      openat: { args: [FFIType.i32, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
    });
  } catch {
    return null;
  }
}

let libc: ReturnType<typeof loadOpenat> | undefined;
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_CLOEXEC } = fs.constants as
  typeof fs.constants & { O_CLOEXEC?: number };
const fileFlags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (O_CLOEXEC ?? 0);
const directoryFlags = fileFlags | O_DIRECTORY;

function openConfinedFile(root: string, relPath: string): number | null {
  const segments = relPath.split("/");
  if (relPath.includes("\0") || relPath.includes("\\")
    || segments.some(seg => !seg || seg === "." || seg === "..")) return null;
  if (libc === undefined) libc = loadOpenat();
  if (!libc) return null;
  const { openat } = libc.symbols;
  return readArtifact(() => {
    const expected = fs.lstatSync(root);
    if (!expected.isDirectory()) return null;
    let dirFd = fs.openSync(fs.realpathSync(root), directoryFlags);
    try {
      const opened = fs.fstatSync(dirFd);
      if (opened.dev !== expected.dev || opened.ino !== expected.ino) return null;
      // Resolve one component per syscall so O_NOFOLLOW applies at every level.
      for (const seg of segments.slice(0, -1)) {
        const next = openat(dirFd, Buffer.from(seg + "\0"), directoryFlags);
        if (next < 0) return null;
        const previous = dirFd;
        dirFd = next;
        fs.closeSync(previous);
      }
      const leaf = segments.at(-1)!;
      const fd = openat(dirFd, Buffer.from(leaf + "\0"), fileFlags);
      return fd < 0 ? null : fd;
    } finally {
      fs.closeSync(dirFd);
    }
  });
}

function readText(root: string, relPath: string, limit: number, allowPrefix = false, budget?: { remaining: number }) {
  const fd = openConfinedFile(root, relPath);
  if (fd === null) return null;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (!allowPrefix && stat.size > limit)) return null;
    if (budget && stat.size > budget.remaining) {
      budget.remaining = 0;
      return null;
    }
    const bytes = Buffer.alloc(Math.min(stat.size, limit));
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (budget) budget.remaining -= size; // Binary files also consume the read budget.
    if (fs.fstatSync(fd).nlink !== 1 || size !== bytes.length || bytes.includes(0)) return null;
    return { raw: bytes.toString("utf8"), truncated: stat.size > limit };
  } finally {
    fs.closeSync(fd);
  }
}

function gitDiff(root: string, revision: string, files?: string[]) {
  if (files?.length === 0) return "";
  const result = runGitText(root, [
    "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color",
    "--src-prefix=a/", "--dst-prefix=b/", revision, "--", ...(files ?? []),
  ], gitEnv, gitLimits);
  return result.ok && Buffer.byteLength(result.stdout) <= rawLimit ? result.stdout : null;
}

export function safeWorktreeFile(root: string, file: string): boolean {
  if (!allowed(file) || inspectWorktreeSymlinkViolations(root, [file]).length) return false;
  const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
  return !stat || (stat.isFile() && stat.nlink === 1); // Tracked deletions have no inode.
}

export function newFilePatch(root: string, file: string, limit = Infinity, budget?: { remaining: number }): string | null {
  const text = readText(root, file, limit, false, budget);
  if (!text) return null;
  const { raw } = text;
  const quote = (name: string) => name.includes('"') ? JSON.stringify(name) : name;
  const target = quote("b/" + file);
  const header = "diff --git " + quote("a/" + file) + " " + target + "\nnew file mode 100644\n";
  if (!raw) return header;
  const lines = raw.replace(/\n$/, "").split("\n");
  return header + "--- /dev/null\n+++ " + target + "\n@@ -0,0 +1," + lines.length + " @@\n"
    + "+" + lines.join("\n+") + "\n" + (raw.endsWith("\n") ? "" : "\\ No newline at end of file\n");
}

function livePatch(proposal: SelfEvolutionProposal, evolutionDir: string) {
  const { worktreePath: root, baseCommitSha: base } = proposal;
  if (!root || !base || !GIT_SHA_RE.test(base) || !fs.existsSync(root)) return null;
  const managed = path.join(evolutionDir, "worktrees");
  if (path.resolve(root) !== path.resolve(managed, proposal.id) || !inside(evolutionDir, root)
    || !inside(managed, root) || fs.lstatSync(managed).isSymbolicLink() || fs.lstatSync(root).isSymbolicLink()) return null;
  const tracked = runGitText(root, ["diff", "-z", "--name-only", "--no-renames", base], gitEnv, gitLimits);
  if (!tracked.ok) return null;
  const others = runGitText(root, ["ls-files", "-z", "--others", "--exclude-standard"], gitEnv, gitLimits);
  let truncated = !others.ok;
  const safe = (file: string) => {
    const ok = safeWorktreeFile(root, file);
    if (!ok) truncated = true;
    return ok;
  };
  const diff = gitDiff(root, base, parseNulSeparatedPaths(tracked.stdout).filter(safe));
  if (diff === null) return null;
  let raw = diff;
  let rawBytes = Buffer.byteLength(diff);
  const budget = { remaining: maxUntrackedTotalBytes };
  const deadline = performance.now() + liveScanBudgetMs;
  const paths = others.ok ? others.stdout.split("\0", maxUntrackedFiles + 1) : [];
  for (const [index, file] of paths.entries()) {
    if (!file) continue;
    if (index >= maxUntrackedFiles || budget.remaining === 0 || performance.now() >= deadline) {
      truncated = true;
      break;
    }
    if (!safe(file)) continue;
    const patch = newFilePatch(root, file, untrackedLimit, budget);
    if (!patch) {
      truncated = true;
      continue;
    }
    rawBytes += Buffer.byteLength(patch);
    if (rawBytes > rawLimit || performance.now() >= deadline) {
      truncated = true;
      break;
    }
    raw += patch;
  }
  const head = runGitText(root, ["rev-parse", "--verify", "HEAD"], gitEnv, gitLimits);
  return { raw, truncated, head: head.ok ? head.stdout.trim() : proposal.headSha };
}

function recoveryPatch(proposal: SelfEvolutionProposal, evolutionDir: string) {
  const file = proposal.recoveryPatchPath || path.join(evolutionDir, proposal.id, "recovery.patch");
  const rel = path.relative(path.resolve(evolutionDir), path.resolve(file));
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return readText(evolutionDir, rel, recoveryLimit, true);
}

function commitPatch(root: string, base: string | null, head: string | null, files?: string[]) {
  if (!base || !head || files?.length === 0) return null;
  for (const sha of [base, head]) {
    if (!GIT_SHA_RE.test(sha) || !runGitText(root, ["cat-file", "-e", sha + "^{commit}"], gitEnv, gitLimits).ok) return null;
  }
  const raw = gitDiff(root, base + ".." + head, files);
  return raw === null ? null : { raw, base, head };
}

// Git escapes UTF-8 bytes individually, so decode octal escapes before converting back to text.
function gitPath(token: string): string | null {
  if (!token.startsWith('"')) return token.includes('"') ? null : token;
  if (!/^"(?:[^"\\]|\\(?:["\\abfnrtv]|[0-3][0-7]{2}))*"$/.test(token)) return null;
  const bytes = Buffer.from(token.slice(1, -1)).toString("latin1").replace(/\\([0-3][0-7]{2}|.)/g, (_, code: string) => {
    if (code.length === 3) return String.fromCharCode(parseInt(code, 8));
    // All named escapes except quote and backslash are forbidden control characters.
    return code === '"' || code === "\\" ? code : "\0";
  });
  const buffer = Buffer.from(bytes, "latin1");
  const decoded = buffer.toString("utf8");
  return Buffer.from(decoded).equals(buffer) ? decoded : null;
}

function sectionPaths(header: string, metadata: string[], secrets: readonly string[]) {
  if (!header.startsWith("diff --git ")) return null;
  const pair = header.slice("diff --git ".length);
  // An unquoted filename may itself contain " b/". Renames and copies supply the old name.
  const from = metadata.find(line => /^(rename|copy) from /.test(line));
  const oldName = from && gitPath(from.replace(/^(rename|copy) from /, ""));
  const middle = (pair.length - 1) / 2;
  let separator: number;
  if (pair.startsWith('"')) {
    separator = /^"(?:[^"\\]|\\.)*"/.exec(pair)?.[0].length ?? -1;
  } else if (oldName) {
    separator = oldName.length + 2;
  } else if (Number.isInteger(middle) && pair.slice(2, middle) === pair.slice(middle + 3)) {
    separator = middle;
  } else {
    separator = pair.search(/ "?b\//);
  }
  if (pair[separator] !== " ") return null;
  const left = gitPath(pair.slice(0, separator));
  const right = gitPath(pair.slice(separator + 1));
  if (!left?.startsWith("a/") || !right?.startsWith("b/")) return null;
  const oldPath = left.slice(2), newPath = right.slice(2);
  for (const file of [oldPath, newPath]) {
    if (!allowed(file) || redactSecretString(file, secrets).replacedCount) return null;
  }

  const seen = new Set<string>();
  let added = false, deleted = false;
  for (const line of metadata) {
    if (/^(?:(?:old|new|new file|deleted file) mode |index \S+ )(?:120000|160000)$/.test(line)) return null;
    if (line.startsWith("new file mode ")) added = true;
    if (line.startsWith("deleted file mode ")) deleted = true;
    const field = /^(---|\+\+\+|(?:rename|copy) (?:from|to)) (.*)$/.exec(line);
    if (!field) {
      if (/^(?:---|\+\+\+|(?:rename|copy)\b)/.test(line)) return null;
      continue;
    }
    const key = field[1]!;
    if (seen.has(key)) return null;
    seen.add(key);
    const marker = key === "---" || key === "+++";
    const name = gitPath(marker ? field[2]!.replace(/\t$/, "") : field[2]!);
    if (marker && name === "/dev/null") {
      if (key === "---") added = true;
      else deleted = true;
      continue;
    }
    // Matching the decoded, fenced header also validates every metadata path.
    const expected = marker ? (key === "---" ? left : right) : (key.endsWith("from") ? oldPath : newPath);
    if (name !== expected) return null;
  }
  if ((added && deleted) || seen.has("---") !== seen.has("+++")
    || seen.has("rename from") !== seen.has("rename to") || seen.has("copy from") !== seen.has("copy to")) return null;
  const renamed = seen.has("rename from"), copied = seen.has("copy from");
  if ((renamed && copied) || (oldPath !== newPath && !renamed && !copied)) return null;
  const status: SelfEvolutionDiffFile["status"] = added || copied ? "added" : deleted ? "deleted" : renamed ? "renamed" : "modified";
  return { path: newPath, status };
}

function parsePatch(snapshot: SelfEvolutionDiffSnapshot, patch: string, secrets: readonly string[], incompleteTail = false) {
  let remaining = 180_000;
  const sections = patch.split(/(?=^diff --git\b)/m);
  for (const [index, section] of sections.entries()) {
    if (!section) continue;
    if (snapshot.files.length >= maxDiffFiles) {
      snapshot.truncated = true;
      break;
    }
    const lines = section.split("\n");
    const hunk = lines.findIndex(line => line.startsWith("@@ "));
    const file = sectionPaths(lines[0]!, lines.slice(1, hunk < 0 ? lines.length : hunk), secrets);
    if (!file) {
      snapshot.truncated = true;
      continue;
    }
    const binary = /^(?:GIT binary patch|Binary files .* differ)\r?$/m.test(section);
    let additions = 0, deletions = 0;
    if (!binary && hunk >= 0) {
      for (let i = hunk + 1; i < lines.length; i++) {
        if (lines[i]!.startsWith("+")) additions++;
        if (lines[i]!.startsWith("-")) deletions++;
      }
    }
    const omitted = binary || remaining <= 0;
    const redacted = omitted ? "" : redactSecretString(section, secrets).value;
    const diff = redacted.slice(0, Math.min(32_768, remaining));
    remaining -= diff.length;
    const truncated = omitted || diff.length < redacted.length || (incompleteTail && index === sections.length - 1)
      || /^\.\.\.\[truncated \d+ chars\]\.\.\.$/m.test(section);
    snapshot.files.push({ ...file, additions, deletions, diff, truncated });
    snapshot.truncated ||= truncated;
    snapshot.totalAdditions += additions;
    snapshot.totalDeletions += deletions;
  }
  snapshot.totalFiles = snapshot.files.length;
  return snapshot;
}

// Cleanup may remove a worktree or artifact between inspection and open.
function readArtifact<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) return null;
    throw error;
  }
}

export function proposalDiff(
  proposal: SelfEvolutionProposal, evolutionDir: string, repoRoot: string, secrets: readonly string[],
): SelfEvolutionDiffSnapshot {
  const snapshot: SelfEvolutionDiffSnapshot = {
    proposalId: proposal.id, branchName: proposal.branchName, baseCommitSha: proposal.baseCommitSha,
    headSha: proposal.headSha, source: "unavailable", totalFiles: 0, totalAdditions: 0, totalDeletions: 0,
    truncated: false, files: [], unavailableReason: null,
  };
  if (["awaiting_approval", "apply_blocked", "merging"].includes(proposal.status)) {
    // Managed worktrees share the repository object database. Never substitute a dirty or saved patch.
    const verified = commitPatch(repoRoot, proposal.baseCommitSha, proposal.headSha);
    if (!verified) {
      snapshot.unavailableReason = "无法读取已验证的提交范围。";
      return snapshot;
    }
    snapshot.source = "worktree";
    return parsePatch(snapshot, verified.raw, secrets);
  }
  const active = ["draft", "implementing", "verifying", "reviewing", "needs_attention", "failed"].includes(proposal.status);
  const live = active && readArtifact(() => livePatch(proposal, evolutionDir));
  if (live) {
    snapshot.source = "worktree";
    snapshot.headSha = live.head;
    snapshot.truncated = live.truncated;
    return parsePatch(snapshot, live.raw, secrets);
  }
  const saved = readArtifact(() => recoveryPatch(proposal, evolutionDir));
  if (saved) {
    snapshot.source = "recovery_patch";
    snapshot.truncated = saved.truncated;
    const patch = saved.raw;
    const completeLines = saved.truncated ? patch.slice(0, patch.lastIndexOf("\n") + 1) : patch;
    return parsePatch(snapshot, completeLines, secrets, saved.truncated);
  }
  const changed = proposal.changedFiles ?? [];
  const files = changed.filter(allowed);
  const merged = commitPatch(repoRoot, proposal.preMergeHeadSha ?? proposal.baseCommitSha, proposal.mergedCommitSha, files);
  if (merged) {
    snapshot.source = "merged_commit";
    snapshot.truncated = files.length !== changed.length;
    snapshot.baseCommitSha = merged.base;
    snapshot.headSha = merged.head;
    return parsePatch(snapshot, merged.raw, secrets);
  }
  snapshot.unavailableReason = "当前提案没有可读取的分支或补丁快照。";
  return snapshot;
}
