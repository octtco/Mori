import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecretString } from "../observability/redaction.ts";

export interface LocalFsReadOptions {
  /** Allowed read-only root directories (default: `[os.homedir(), repoRoot]`). */
  allowedRoots?: string[];
  /** Alcor's own repository root, accessible via the `"self_repo"` alias. */
  repoRoot?: string;
  /** Override home directory for testing (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Dynamic runtime secrets to scrub from returned content. */
  getDynamicSecrets?: () => readonly string[];
  /** Max single file size readable as UTF-8 text (default: 2 MiB). */
  maxFileBytes?: number;
}

const WALK_ENTRY_BUDGET = 15_000;
const WALK_SUBTREE_ENTRY_BUDGET = 2_500;
const WALK_TIME_BUDGET_MS = 2_500;

const PRIORITY_HOME_DIRS = [
  "Desktop",
  "Documents",
  "Downloads",
  "Projects",
  "Developer",
  "Code",
  "Work",
];

const SKIP_WALK_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".trash",
  "deriveddata",
  "pods",
  ".venv",
  "venv",
  "__pycache__",
  ".cargo",
  ".rustup",
  ".bun",
  ".npm",
  ".pnpm-store",
  "library",
  "applications",
]);

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".gpg",
  ".aws",
  ".kube",
  ".docker",
  ".codex",
  ".claude",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".pgpass",
  ".my.cnf",
  ".bash_history",
  ".zsh_history",
  "personal-agent-relay",
  "keychains",
  "cookies",
  "keychain",
  ".azure",
  ".password-store",
  ".alcor-undo",
  "persona_memory",
  "side_chat_images",
  "side_chat_states",
  "lorebooks",
  "persona_stages",
  "tool_replay",
  "tool_spills",
]);

const SENSITIVE_SUBPATH_RES: readonly RegExp[] = [
  /(?:^|\/)\.config\/(?:personal-agent-relay|gh|gcloud|op|1password|bitwarden)(?:$|\/)/i,
  /(?:^|\/)library\/(?:keychains|cookies|mail|messages|accounts|safari)(?:$|\/)/i,
  /(?:^|\/)library\/application support\/(?:google\/chrome|braveSoftware|firefox|arc|microsoft edge|1password|bitwarden)(?:$|\/)/i,
  /(?:^|\/)data\/assistant\/state\.json$/i,
  /^\/(?:private\/)?etc\/(?:shadow|gshadow|master\.passwd|sudoers)(?:$|\/)/i,
];

const SENSITIVE_BASENAME_RES: readonly RegExp[] = [
  /^\.env(?!\.(?:example|sample|template)$)(?:\.[A-Za-z0-9_.-]+)?$/i,
  /^(?:authstore\.enc|antigravity-oauth-token.*|antigravity-unified-session|jetski-standalone-oauth-token)$/i,
  /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|authorized_keys)(?:\.[A-Za-z0-9_-]+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|token|secret|secrets)$/i,
  /^credentials?(?:\.[A-Za-z0-9_-]+)?$/i,
  /^(?:auth|token|tokens|secrets?)\.json$/i,
  /\.keychain(?:-db)?$/i,
  /^(?:passwords?|private[_-]?key|access[_-]?token|api[_-]?key|secrets?|tokens?)(?:\.[a-z0-9_.-]+)?$/i,
  /^assistant\.token$/i,
  /^localsigning\.xcconfig$/i,
  /^(?:login\.keychain(?:-db)?|cookies\.sqlite|login data|local state)$/i,
];

/**
 * Hard security red-line check for host read-only access.
 * Blocks credentials, private keys, browser cookies/keychains, `.env*`, and signing configs.
 */
export function isSensitiveLocalPath(rawPath: string): boolean {
  const slashNorm = rawPath.trim().replace(/\\/g, "/");
  if (!slashNorm) return true;
  if (SENSITIVE_SUBPATH_RES.some((re) => re.test(slashNorm))) return true;
  const segments = slashNorm.split("/").filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(lower)) return true;
    if (SENSITIVE_BASENAME_RES.some((re) => re.test(seg))) return true;
  }
  return false;
}

function realOrResolved(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isInsideRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function formatDisplayPath(absPath: string, homeReal: string, repoReal: string | null): string {
  if (repoReal && isInsideRoot(absPath, repoReal)) {
    const rel = path.relative(repoReal, absPath);
    return rel ? `self_repo/${rel.replace(/\\/g, "/")}` : "self_repo";
  }
  if (isInsideRoot(absPath, homeReal)) {
    const rel = path.relative(homeReal, absPath);
    return rel ? `~/${rel.replace(/\\/g, "/")}` : "~";
  }
  return absPath;
}


export function scrubLocal(text: string, secrets?: () => readonly string[]) {
  return redactSecretString(text, secrets?.() ?? []).value;
}

export function resolveWritePath(raw: unknown, home: string, roots: readonly string[]): string {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0") || raw.split("/").includes("..")) {
    throw new Error("Invalid write path");
  }
  const file = path.resolve(home, raw.startsWith("~/") ? raw.slice(2) : raw);
  if (!roots.some(root => file !== root && isInsideRoot(file, root)) || isSensitiveLocalPath(file)
    || /(?:^|\/)(?:\.git|assistant\/src\/kernel|data\/assistant)(?:\/|$)/i.test(file)
    || /^\/(?:System|Library|Applications|usr|bin|sbin|dev|etc|private\/etc|var\/db|private\/var\/db)(?:\/|$)/i.test(file)) {
    throw new Error("Access denied: protected path or outside write roots");
  }
  // Resolve even non-existent destinations from the nearest existing parent, including dangling links.
  for (let probe = file; ; probe = path.dirname(probe)) {
    const st = fs.lstatSync(probe, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || fs.realpathSync(probe) !== probe || (st.isFile() && st.nlink > 1)) {
      throw new Error("Access denied: symlink or hardlink");
    }
    if (probe !== file && !st.isDirectory()) throw new Error("Not a directory");
    return file;
  }
}

export function createLocalPaths(options: LocalFsReadOptions) {
  const homeDir = realOrResolved(options.homeDir ?? os.homedir());
  const repoRoot = options.repoRoot ? realOrResolved(options.repoRoot) : null;
  const allowedRoots = Array.from(
    new Set(
      (options.allowedRoots && options.allowedRoots.length > 0
        ? options.allowedRoots
        : [homeDir, ...(repoRoot ? [repoRoot] : [])]
      ).map(realOrResolved),
    ),
  );

  const resolveReadablePath = (rawInput: string | undefined, defaultToHome = true): {
    absPath: string;
    displayPath: string;
    stat: fs.Stats;
  } => {
    const raw = (rawInput ?? "").trim();
    if (raw.includes("\0")) {
      throw new Error("Invalid path: NUL byte is forbidden.");
    }
    let expanded: string;
    if (!raw || raw === "~" || raw === "~/") {
      if (!defaultToHome) throw new Error("`path` is required for local_fs_read(action=read).");
      expanded = homeDir;
    } else if (raw === "self_repo" || raw === "self_repo/") {
      if (!repoRoot) throw new Error("self_repo root is not configured.");
      expanded = repoRoot;
    } else if (raw.startsWith("self_repo/")) {
      if (!repoRoot) throw new Error("self_repo root is not configured.");
      expanded = path.resolve(repoRoot, raw.slice("self_repo/".length));
    } else if (raw.startsWith("~/")) {
      expanded = path.resolve(homeDir, raw.slice(2));
    } else if (path.isAbsolute(raw)) {
      expanded = path.resolve(raw);
    } else {
      expanded = path.resolve(homeDir, raw);
    }

    if (isSensitiveLocalPath(expanded)) {
      throw new Error(`Access denied: '${raw || "~"}' touches a protected sensitive or credential path.`);
    }
    if (!fs.existsSync(expanded)) {
      throw new Error(`Path not found: ${raw || "~"}`);
    }
    const real = fs.realpathSync(expanded);
    if (isSensitiveLocalPath(real)) {
      throw new Error(`Access denied: resolved target of '${raw || "~"}' touches a protected sensitive or credential path.`);
    }
    if (!allowedRoots.some((root) => isInsideRoot(real, root))) {
      throw new Error(`Access denied: '${raw || "~"}' resolves outside read-only allowed roots (${allowedRoots.map((r) => formatDisplayPath(r, homeDir, repoRoot)).join(", ")}).`);
    }
    const stat = fs.statSync(real);
    if (stat.isFile() && stat.nlink > 1) throw new Error("Access denied: hardlinked file");
    return { absPath: real, displayPath: formatDisplayPath(real, homeDir, repoRoot), stat };
  };

  function walk(root: string, includeHidden: boolean, maxDepth: number, visit: (
    name: string, file: string, kind: "dir" | "file", stat?: fs.Stats,
  ) => boolean, listOnly = false, descending = false) {
    const seen = new Set([root]);
    const queue = [{ dir: root, depth: 0, subtree: "" }];
    const counts = new Map<string, number>();
    const capped = new Set<string>();
    const skipped = new Set<string>();
    const deadline = Date.now() + WALK_TIME_BUDGET_MS;
    let remaining = WALK_ENTRY_BUDGET;
    let skippedSensitive = 0;
    let depthTruncated = false;
    let stoppedReason = "complete";
    outer: for (const { dir, depth, subtree } of queue) {
      if (capped.has(subtree)) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        if (dir === root) throw error;
        skipped.add(path.basename(dir));
        continue;
      }
      if (listOnly) {
        entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory())
          || (descending ? -1 : 1) * a.name.localeCompare(b.name));
      } else if (dir === homeDir) {
        const rank = (e: fs.Dirent) => (PRIORITY_HOME_DIRS.indexOf(e.name) + 1) || 100;
        entries.sort((a, b) => rank(a) - rank(b));
      }
      for (const entry of entries) {
        if (Date.now() > deadline) { stoppedReason = "time_budget"; break outer; }
        if (--remaining < 0) { stoppedReason = "entry_budget"; break outer; }
        if (subtree) {
          const count = (counts.get(subtree) ?? 0) + 1;
          if (count > WALK_SUBTREE_ENTRY_BUDGET) { capped.add(subtree); break; }
          counts.set(subtree, count);
        }
        if (!includeHidden && entry.name.startsWith(".")) continue;
        let file = path.join(dir, entry.name);
        let stat: fs.Stats | undefined;
        if (isSensitiveLocalPath(file)) { skippedSensitive++; continue; }
        if (entry.isSymbolicLink()) {
          try {
            file = fs.realpathSync(file);
            if (isSensitiveLocalPath(file) || !allowedRoots.some(r => isInsideRoot(file, r))) {
              skippedSensitive++;
              continue;
            }
            stat = fs.statSync(file);
          } catch {
            continue;
          }
        }
        const item = stat ?? entry;
        const directory = item.isDirectory();
        if (!directory && !item.isFile()) continue;
        if (!listOnly && directory && SKIP_WALK_DIRS.has(path.basename(file).toLowerCase())) {
          skipped.add(path.basename(file));
          continue;
        }
        if (depth >= maxDepth) { depthTruncated = true; break; }
        if (visit(entry.name, file, directory ? "dir" : "file", stat)) { stoppedReason = "max_results"; break outer; }
        if (directory && !listOnly && !seen.has(file) && (depth + 1 < maxDepth || !depthTruncated)) {
          seen.add(file);
          queue.push({ dir: file, depth: depth + 1, subtree: subtree || entry.name });
        }
      }
    }
    if (stoppedReason === "complete" && depthTruncated) stoppedReason = "max_depth";
    return {
      stoppedReason, truncated: stoppedReason !== "complete" || capped.size > 0,
      ...(depthTruncated ? { depthTruncated } : {}),
      ...(skippedSensitive ? { skippedSensitive } : {}),
      ...(capped.size ? { cappedSubtrees: [...capped] } : {}),
      ...(skipped.size ? { skippedByPolicy: [...skipped].slice(0, 12) } : {}),
    };
  }
  return { resolveReadablePath, walk, display: (file: string) => formatDisplayPath(file, homeDir, repoRoot) };
}
