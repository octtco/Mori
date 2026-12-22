import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolHandler } from "../../kernel/tool_gateway.ts";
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

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_READ_MAX_LINES = 250;
const HARD_READ_MAX_LINES = 600;
const DEFAULT_READ_MAX_CHARS = 12_000;
const HARD_READ_MAX_CHARS = 20_000;
const DEFAULT_LIST_MAX_ENTRIES = 80;
const HARD_LIST_MAX_ENTRIES = 200;
const DEFAULT_FIND_MAX_DEPTH = 4;
const HARD_FIND_MAX_DEPTH = 8;
const DEFAULT_FIND_MAX_RESULTS = 40;
const HARD_FIND_MAX_RESULTS = 100;
const DEFAULT_GREP_MAX_MATCHES = 40;
const HARD_GREP_MAX_MATCHES = 100;
const GREP_MAX_FILE_BYTES = 512 * 1024;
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
]);

const SENSITIVE_SUBPATH_RES: readonly RegExp[] = [
  /(?:^|\/)\.config\/(?:personal-agent-relay|gh|gcloud|op|1password|bitwarden)(?:$|\/)/i,
  /(?:^|\/)library\/(?:keychains|cookies|mail|messages|accounts|safari)(?:$|\/)/i,
  /(?:^|\/)library\/application support\/(?:google\/chrome|braveSoftware|firefox|arc|microsoft edge|1password|bitwarden)(?:$|\/)/i,
  /(?:^|\/)data\/assistant\/state\.json$/i,
  /^\/(?:private\/)?etc\/(?:shadow|gshadow|master\.passwd|sudoers)(?:$|\/)/i,
];

const SENSITIVE_BASENAME_RES: readonly RegExp[] = [
  /^\.env(?:\.[A-Za-z0-9_.-]+)?$/i,
  /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|authorized_keys)(?:\.[A-Za-z0-9_-]+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|token|secret|secrets)$/i,
  /^credentials?(?:\.[A-Za-z0-9_-]+)?$/i,
  /^(?:auth|token|tokens|secrets?)\.json$/i,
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

function isInsideRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

function globToRegExp(query: string): RegExp | null {
  if (!query.includes("*") && !query.includes("?")) return null;
  const escaped = query.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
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

/**
 * Strictly read-only host filesystem tool (`local_fs_read`) for Alcor.
 * - Workspace (`data/assistant/workspace/`) remains read/write via `workspace_read`/`workspace_write`.
 * - Outside workspace: read-only (`list` / `find` / `read` / `grep`) inside allowed roots (`~` and `self_repo`),
 *   with hard red-line blocking of secret/credential paths and inline secret redaction.
 * - Never writes, modifies, deletes, or executes anything.
 */
export function createLocalFsReadTool(options: LocalFsReadOptions = {}): ToolHandler {
  const homeDir = realOrResolved(options.homeDir ?? os.homedir());
  const repoRoot = options.repoRoot ? realOrResolved(options.repoRoot) : null;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const allowedRoots = Array.from(
    new Set(
      (options.allowedRoots && options.allowedRoots.length > 0
        ? options.allowedRoots
        : [homeDir, ...(repoRoot ? [repoRoot] : [])]
      ).map(realOrResolved),
    ),
  );

  const scrub = (text: string): string =>
    redactSecretString(text, options.getDynamicSecrets ? options.getDynamicSecrets() : []).value;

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
    return { absPath: real, displayPath: formatDisplayPath(real, homeDir, repoRoot), stat };
  };

  return {
    descriptor: {
      name: "local_fs_read",
      description:
        "本机工作区外纯只读文件浏览与检索工具（永远不可写/不可删，硬拦截 .env / ~/.ssh / Keychain / 凭据文件）：支持 action=list（列目录）、find（按名称搜索目录或文件）、read（按行读取文本文件）、grep（在目录中搜索文本）。path 默认为当前用户主目录 '~'，传入 'self_repo'（或 'self_repo/assistant/src/...'）可直接只读查看 Alcor 自身代码仓库。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: {
            type: "string",
            enum: ["list", "find", "read", "grep"],
            description: "只读操作类型：list | find | read | grep。",
          },
          path: {
            type: "string",
            maxLength: 500,
            description: "目标路径：支持 '~'、'~/Documents/...'、绝对路径、相对 '~' 的路径，或 'self_repo/...'（查看 Alcor 自身源码）。list/find/grep 省略时默认 '~'。",
          },
          query: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "find 的文件名子串/通配符（如 'game' 或 '*.ts'），或 grep 的搜索关键词/正则。",
          },
          startLine: {
            type: "integer",
            minimum: 1,
            maximum: 200000,
            description: "仅 read：起始行号（1-based，默认 1）。",
          },
          endLine: {
            type: "integer",
            minimum: 1,
            maximum: 200000,
            description: "仅 read：结束行号（1-based，含）。",
          },
          maxDepth: {
            type: "integer",
            minimum: 1,
            maximum: HARD_FIND_MAX_DEPTH,
            description: "仅 find/grep：最大遍历深度（默认 4，最大 8）。",
          },
          maxResults: {
            type: "integer",
            minimum: 1,
            maximum: HARD_LIST_MAX_ENTRIES,
            description: "返回条数上限。",
          },
          includeHidden: {
            type: "boolean",
            description: "仅 list/find：是否显示非敏感隐藏文件/目录（默认 false；敏感路径无论如何都会被拦截）。",
          },
        },
      },
      defaultPermission: "auto_allow",
      sideEffect: false,
      egressTarget: "local",
      resultDataClass: "personal",
    },
    async execute(args) {
      const action = typeof args.action === "string"
        ? args.action
        : typeof args.query === "string" && args.query.trim()
          ? "find"
          : typeof args.startLine === "number" || typeof args.endLine === "number"
            ? "read"
            : "list";
      const rawPath = typeof args.path === "string" ? args.path : undefined;
      const includeHidden = args.includeHidden === true;

      if (action === "list") {
        const { absPath, displayPath, stat } = resolveReadablePath(rawPath, true);
        if (!stat.isDirectory()) {
          return {
            output: {
              action: "list",
              path: displayPath,
              absolutePath: absPath,
              isFile: true,
              sizeBytes: stat.size,
              updatedAt: stat.mtime.toISOString(),
              hint: "Target is a file; call local_fs_read(action='read', path=...) to inspect its contents.",
            },
            dataClass: "personal",
          };
        }
        const limit = clampInt(args.maxResults, DEFAULT_LIST_MAX_ENTRIES, 1, HARD_LIST_MAX_ENTRIES);
        const entries: Array<{ name: string; path: string; kind: "dir" | "file"; sizeBytes?: number; updatedAt?: string }> = [];
        let truncated = false;
        let skippedSensitive = 0;

        let dirEntries: fs.Dirent[];
        try {
          dirEntries = fs.readdirSync(absPath, { withFileTypes: true });
        } catch (err) {
          throw new Error(`Unable to read directory '${displayPath}': ${err instanceof Error ? err.message : String(err)}`);
        }

        dirEntries.sort((a, b) => {
          const ad = a.isDirectory() ? 0 : 1;
          const bd = b.isDirectory() ? 0 : 1;
          if (ad !== bd) return ad - bd;
          return a.name.localeCompare(b.name);
        });

        for (const entry of dirEntries) {
          if (!includeHidden && entry.name.startsWith(".")) continue;
          const full = path.join(absPath, entry.name);
          if (isSensitiveLocalPath(full)) {
            skippedSensitive += 1;
            continue;
          }
          let st: fs.Stats;
          try {
            const real = fs.realpathSync(full);
            if (isSensitiveLocalPath(real) || !allowedRoots.some((root) => isInsideRoot(real, root))) {
              skippedSensitive += 1;
              continue;
            }
            st = fs.statSync(real);
          } catch {
            continue;
          }
          if (entries.length >= limit) {
            truncated = true;
            break;
          }
          entries.push({
            name: entry.name,
            path: formatDisplayPath(full, homeDir, repoRoot),
            kind: st.isDirectory() ? "dir" : "file",
            ...(st.isFile() ? { sizeBytes: st.size } : {}),
            updatedAt: st.mtime.toISOString(),
          });
        }

        return {
          output: {
            action: "list",
            path: displayPath,
            absolutePath: absPath,
            count: entries.length,
            truncated,
            skippedSensitive,
            entries,
          },
          dataClass: "personal",
        };
      }

      if (action === "read") {
        const { absPath, displayPath, stat } = resolveReadablePath(rawPath, false);
        if (!stat.isFile()) {
          throw new Error(`Target '${displayPath}' is a directory; use local_fs_read(action='list', path='${displayPath}') instead.`);
        }
        if (stat.size > maxFileBytes) {
          throw new Error(`File '${displayPath}' (${stat.size} bytes) exceeds maximum readable size (${maxFileBytes} bytes).`);
        }
        const bytes = fs.readFileSync(absPath);
        const isBinary = bytes.includes(0) || !isUtf8(bytes);
        if (isBinary) {
          return {
            output: {
              action: "read",
              path: displayPath,
              absolutePath: absPath,
              isBinary: true,
              sizeBytes: stat.size,
              updatedAt: stat.mtime.toISOString(),
              note: "Binary file cannot be displayed as UTF-8 text.",
            },
            dataClass: "personal",
          };
        }
        const fullText = bytes.toString("utf8");
        const allLines = fullText.split(/\r?\n/);
        const totalLines = allLines.length;
        const startLine = clampInt(args.startLine, 1, 1, Math.max(1, totalLines));
        const defaultEnd = Math.min(totalLines, startLine + DEFAULT_READ_MAX_LINES - 1);
        const requestedEnd = typeof args.endLine === "number" ? clampInt(args.endLine, defaultEnd, startLine, totalLines) : defaultEnd;
        const boundedEnd = Math.min(requestedEnd, startLine + HARD_READ_MAX_LINES - 1);

        let content = allLines.slice(startLine - 1, boundedEnd).join("\n");
        let charTruncated = false;
        const maxChars = Math.min(HARD_READ_MAX_CHARS, DEFAULT_READ_MAX_CHARS);
        if (content.length > maxChars) {
          content = content.slice(0, maxChars);
          charTruncated = true;
        }
        const hasMore = boundedEnd < totalLines || charTruncated;
        return {
          output: {
            action: "read",
            path: displayPath,
            absolutePath: absPath,
            sizeBytes: stat.size,
            totalLines,
            startLine,
            endLine: boundedEnd,
            hasMore,
            ...(hasMore && boundedEnd < totalLines ? { nextStartLine: boundedEnd + 1 } : {}),
            content: scrub(content),
          },
          dataClass: "personal",
        };
      }

      if (action === "find") {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) throw new Error("`query` is required for local_fs_read(action=find).");
        const { absPath, displayPath, stat } = resolveReadablePath(rawPath, true);
        if (!stat.isDirectory()) {
          throw new Error(`Target '${displayPath}' must be a directory for action='find'.`);
        }
        const maxDepth = clampInt(args.maxDepth, DEFAULT_FIND_MAX_DEPTH, 1, HARD_FIND_MAX_DEPTH);
        const maxResults = clampInt(args.maxResults, DEFAULT_FIND_MAX_RESULTS, 1, HARD_FIND_MAX_RESULTS);
        const globRe = globToRegExp(query);
        const lowerQuery = query.toLowerCase();
        const matches: Array<{ name: string; path: string; absolutePath: string; kind: "dir" | "file"; sizeBytes?: number }> = [];
        const visitedRealDirs = new Set<string>();
        const subtreeVisited = new Map<string, number>();
        const cappedSubtrees = new Set<string>();
        const startedAt = Date.now();
        let visitedEntries = 0;
        let stoppedReason: "complete" | "max_results" | "entry_budget" | "time_budget" = "complete";

        const queue: Array<{ dir: string; depth: number; subtreeKey: string | null }> = [];
        visitedRealDirs.add(absPath);

        if (absPath === homeDir) {
          // Prioritize everyday user folders first when scanning `~` so finding `game` under Desktop/Documents/Projects is instant.
          const seenTop = new Set<string>();
          for (const folder of PRIORITY_HOME_DIRS) {
            if (Date.now() - startedAt > WALK_TIME_BUDGET_MS) {
              stoppedReason = "time_budget";
              break;
            }
            const p = path.join(homeDir, folder);
            if (!fs.existsSync(p) || isSensitiveLocalPath(p)) continue;
            try {
              const real = fs.realpathSync(p);
              if (fs.statSync(real).isDirectory() && !isSensitiveLocalPath(real) && isInsideRoot(real, homeDir)) {
                if (folder.toLowerCase().includes(lowerQuery) || (globRe && globRe.test(folder))) {
                  matches.push({ name: folder, path: formatDisplayPath(real, homeDir, repoRoot), absolutePath: real, kind: "dir" });
                }
                if (!visitedRealDirs.has(real)) {
                  visitedRealDirs.add(real);
                  queue.push({ dir: real, depth: 1, subtreeKey: folder });
                }
                seenTop.add(folder);
              }
            } catch (err) {
              // Skip unreadable/permission-restricted folders cleanly.
              void err;
            }
          }
          if (stoppedReason === "complete") {
            try {
              for (const entry of fs.readdirSync(homeDir, { withFileTypes: true })) {
                if (Date.now() - startedAt > WALK_TIME_BUDGET_MS) {
                  stoppedReason = "time_budget";
                  break;
                }
                if (seenTop.has(entry.name)) continue;
                if (!includeHidden && entry.name.startsWith(".")) continue;
                if (SKIP_WALK_DIRS.has(entry.name.toLowerCase())) continue;
                const full = path.join(homeDir, entry.name);
                if (isSensitiveLocalPath(full)) continue;
                let real = full;
                let isDir = false;
                let isFile = false;
                let sizeBytes: number | undefined;
                if (entry.isSymbolicLink()) {
                  try {
                    real = fs.realpathSync(full);
                    if (isSensitiveLocalPath(real) || !allowedRoots.some((root) => isInsideRoot(real, root))) continue;
                    const st = fs.statSync(real);
                    isDir = st.isDirectory();
                    isFile = st.isFile();
                    if (isFile) sizeBytes = st.size;
                  } catch (err) {
                    void err;
                    continue;
                  }
                  if (isDir && SKIP_WALK_DIRS.has(path.basename(real).toLowerCase())) continue;
                } else {
                  isDir = entry.isDirectory();
                  isFile = entry.isFile();
                }
                const hit = globRe ? globRe.test(entry.name) : entry.name.toLowerCase().includes(lowerQuery);
                if (hit && matches.length < maxResults) {
                  if (isFile && sizeBytes === undefined) {
                    try {
                      sizeBytes = fs.statSync(real).size;
                    } catch (err) {
                      void err;
                    }
                  }
                  matches.push({
                    name: entry.name,
                    path: formatDisplayPath(real, homeDir, repoRoot),
                    absolutePath: real,
                    kind: isDir ? "dir" : "file",
                    ...(isFile && sizeBytes !== undefined ? { sizeBytes } : {}),
                  });
                }
                if (isDir && !visitedRealDirs.has(real)) {
                  visitedRealDirs.add(real);
                  queue.push({ dir: real, depth: 1, subtreeKey: entry.name });
                }
              }
            } catch (err) {
              // Best-effort top-level scan.
              void err;
            }
          }
        } else {
          queue.push({ dir: absPath, depth: 0, subtreeKey: null });
        }

        while (queue.length > 0 && stoppedReason === "complete") {
          if (matches.length >= maxResults) {
            stoppedReason = "max_results";
            break;
          }
          if (visitedEntries >= WALK_ENTRY_BUDGET) {
            stoppedReason = "entry_budget";
            break;
          }
          if (Date.now() - startedAt > WALK_TIME_BUDGET_MS) {
            stoppedReason = "time_budget";
            break;
          }
          const current = queue.shift()!;
          if (current.depth >= maxDepth) continue;
          if (current.subtreeKey && (subtreeVisited.get(current.subtreeKey) ?? 0) >= WALK_SUBTREE_ENTRY_BUDGET) {
            continue;
          }
          let dirEntries: fs.Dirent[];
          try {
            dirEntries = fs.readdirSync(current.dir, { withFileTypes: true });
          } catch (err) {
            void err;
            continue;
          }
          for (const entry of dirEntries) {
            if (Date.now() - startedAt > WALK_TIME_BUDGET_MS) {
              stoppedReason = "time_budget";
              break;
            }
            visitedEntries += 1;
            if (visitedEntries >= WALK_ENTRY_BUDGET) {
              stoppedReason = "entry_budget";
              break;
            }
            if (current.subtreeKey) {
              const nextSubtreeCount = (subtreeVisited.get(current.subtreeKey) ?? 0) + 1;
              subtreeVisited.set(current.subtreeKey, nextSubtreeCount);
              if (nextSubtreeCount > WALK_SUBTREE_ENTRY_BUDGET) {
                cappedSubtrees.add(current.subtreeKey);
                break;
              }
            }
            if (!includeHidden && entry.name.startsWith(".")) continue;
            const isSymlink = entry.isSymbolicLink();
            if (!isSymlink && entry.isDirectory() && SKIP_WALK_DIRS.has(entry.name.toLowerCase())) continue;
            const full = path.join(current.dir, entry.name);
            if (isSensitiveLocalPath(full)) continue;
            let real = full;
            let isDir = false;
            let isFile = false;
            let sizeBytes: number | undefined;
            if (isSymlink) {
              try {
                real = fs.realpathSync(full);
                if (isSensitiveLocalPath(real) || !allowedRoots.some((root) => isInsideRoot(real, root))) continue;
                const st = fs.statSync(real);
                isDir = st.isDirectory();
                isFile = st.isFile();
                if (isFile) sizeBytes = st.size;
              } catch (err) {
                void err;
                continue;
              }
              if (isDir && SKIP_WALK_DIRS.has(path.basename(real).toLowerCase())) continue;
            } else {
              isDir = entry.isDirectory();
              isFile = entry.isFile();
            }
            const hit = globRe ? globRe.test(entry.name) : entry.name.toLowerCase().includes(lowerQuery);
            if (hit) {
              if (isFile && sizeBytes === undefined) {
                try {
                  sizeBytes = fs.statSync(real).size;
                } catch (err) {
                  void err;
                }
              }
              matches.push({
                name: entry.name,
                path: formatDisplayPath(real, homeDir, repoRoot),
                absolutePath: real,
                kind: isDir ? "dir" : "file",
                ...(isFile && sizeBytes !== undefined ? { sizeBytes } : {}),
              });
              if (matches.length >= maxResults) {
                stoppedReason = "max_results";
                break;
              }
            }
            if (isDir && current.depth + 1 < maxDepth && !visitedRealDirs.has(real)) {
              visitedRealDirs.add(real);
              queue.push({
                dir: real,
                depth: current.depth + 1,
                subtreeKey: current.subtreeKey ?? entry.name,
              });
            }
          }
        }

        return {
          output: {
            action: "find",
            root: displayPath,
            query,
            count: matches.length,
            stoppedReason,
            ...(cappedSubtrees.size > 0 ? { cappedSubtrees: Array.from(cappedSubtrees) } : {}),
            matches,
          },
          dataClass: "personal",
        };
      }

      if (action === "grep") {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) throw new Error("`query` is required for local_fs_read(action=grep).");
        const { absPath, displayPath, stat } = resolveReadablePath(rawPath, true);
        const maxDepth = clampInt(args.maxDepth, DEFAULT_FIND_MAX_DEPTH, 1, HARD_FIND_MAX_DEPTH);
        const maxMatches = clampInt(args.maxResults, DEFAULT_GREP_MAX_MATCHES, 1, HARD_GREP_MAX_MATCHES);
        const lowerQuery = query.toLowerCase();
        const matches: Array<{ path: string; line: number; text: string }> = [];
        const startedAt = Date.now();
        let scannedFiles = 0;
        let stoppedReason: "complete" | "max_matches" | "entry_budget" | "time_budget" = "complete";

        const scanFile = (fileAbs: string): void => {
          if (matches.length >= maxMatches) return;
          if (isSensitiveLocalPath(fileAbs)) return;
          let st: fs.Stats;
          try {
            st = fs.statSync(fileAbs);
          } catch {
            return;
          }
          if (!st.isFile() || st.size === 0 || st.size > GREP_MAX_FILE_BYTES) return;
          scannedFiles += 1;
          let buf: Buffer;
          try {
            buf = fs.readFileSync(fileAbs);
          } catch {
            return;
          }
          if (buf.includes(0) || !isUtf8(buf)) return;
          const lines = buf.toString("utf8").split(/\r?\n/);
          const disp = formatDisplayPath(fileAbs, homeDir, repoRoot);
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i]!;
            if (line.toLowerCase().includes(lowerQuery)) {
              matches.push({
                path: disp,
                line: i + 1,
                text: scrub(line.trim().slice(0, 220)),
              });
              if (matches.length >= maxMatches) {
                stoppedReason = "max_matches";
                return;
              }
            }
          }
        };

        if (stat.isFile()) {
          scanFile(absPath);
        } else {
          const visitedRealDirs = new Set<string>([absPath]);
          const queue: Array<{ dir: string; depth: number }> = [{ dir: absPath, depth: 0 }];
          let visitedEntries = 0;
          while (queue.length > 0) {
            if (matches.length >= maxMatches) {
              stoppedReason = "max_matches";
              break;
            }
            if (visitedEntries >= WALK_ENTRY_BUDGET) {
              stoppedReason = "entry_budget";
              break;
            }
            if (Date.now() - startedAt > WALK_TIME_BUDGET_MS) {
              stoppedReason = "time_budget";
              break;
            }
            const current = queue.shift()!;
            if (current.depth > maxDepth) continue;
            let dirEntries: fs.Dirent[];
            try {
              dirEntries = fs.readdirSync(current.dir, { withFileTypes: true });
            } catch {
              continue;
            }
            for (const entry of dirEntries) {
              if (Date.now() - startedAt > WALK_TIME_BUDGET_MS) {
                stoppedReason = "time_budget";
                break;
              }
              visitedEntries += 1;
              if (visitedEntries >= WALK_ENTRY_BUDGET) {
                stoppedReason = "entry_budget";
                break;
              }
              if (!includeHidden && entry.name.startsWith(".")) continue;
              const isSymlink = entry.isSymbolicLink();
              if (!isSymlink && entry.isDirectory() && SKIP_WALK_DIRS.has(entry.name.toLowerCase())) continue;
              const full = path.join(current.dir, entry.name);
              if (isSensitiveLocalPath(full)) continue;
              let real = full;
              let isFile = false;
              let isDir = false;
              if (isSymlink) {
                try {
                  real = fs.realpathSync(full);
                  if (isSensitiveLocalPath(real) || !allowedRoots.some((root) => isInsideRoot(real, root))) continue;
                  const st = fs.statSync(real);
                  isFile = st.isFile();
                  isDir = st.isDirectory();
                } catch (err) {
                  void err;
                  continue;
                }
                if (isDir && SKIP_WALK_DIRS.has(path.basename(real).toLowerCase())) continue;
              } else {
                isFile = entry.isFile();
                isDir = entry.isDirectory();
              }
              if (isFile) {
                scanFile(real);
                if (matches.length >= maxMatches) {
                  stoppedReason = "max_matches";
                  break;
                }
              } else if (isDir && current.depth < maxDepth && !visitedRealDirs.has(real)) {
                visitedRealDirs.add(real);
                queue.push({ dir: real, depth: current.depth + 1 });
              }
            }
          }
        }

        return {
          output: {
            action: "grep",
            root: displayPath,
            query,
            scannedFiles,
            count: matches.length,
            stoppedReason,
            matches,
          },
          dataClass: "personal",
        };
      }

      throw new Error(`Unsupported local_fs_read action: '${action}'. Expected list, find, read, or grep.`);
    },
  };
}
