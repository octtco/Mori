import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import type { ToolHandler } from "../../kernel/tool_gateway.ts";
import { createLocalPaths, scrubLocal, type LocalFsReadOptions } from "./local_paths.ts";
export { isSensitiveLocalPath, type LocalFsReadOptions } from "./local_paths.ts";

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_READ_MAX_LINES = 250;
const HARD_READ_MAX_LINES = 600;
const DEFAULT_READ_MAX_CHARS = 12_000;
const HARD_READ_MAX_CHARS = 20_000;
const DEFAULT_LIST_MAX_ENTRIES = 80;
const HARD_LIST_MAX_ENTRIES = 200;
const DEFAULT_FIND_MAX_DEPTH = 8;
const HARD_FIND_MAX_DEPTH = 16;
const DEFAULT_FIND_MAX_RESULTS = 40;
const HARD_FIND_MAX_RESULTS = 100;
const DEFAULT_GREP_MAX_MATCHES = 40;
const HARD_GREP_MAX_MATCHES = 100;
const GREP_MAX_FILE_BYTES = 512 * 1024;

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

function globToRegExp(query: string): RegExp | null {
  if (!query.includes("*") && !query.includes("?")) return null;
  const escaped = query.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

/**
 * Strictly read-only host filesystem tool (`local_fs_read`) for Alcor.
 * - Workspace (`data/assistant/workspace/`) remains read/write via `workspace_read`/`workspace_write`.
 * - Outside workspace: read-only (`list` / `find` / `read` / `grep`) inside allowed roots (`~` and `self_repo`),
 *   with hard red-line blocking of secret/credential paths and inline secret redaction.
 * - Never writes, modifies, deletes, or executes anything.
 */
export function createLocalFsReadTool(options: LocalFsReadOptions = {}): ToolHandler {
  const { resolveReadablePath, walk, display } = createLocalPaths(options);
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const scrub = (text: string) => scrubLocal(text, options.getDynamicSecrets);

  return {
    descriptor: {
      name: "local_fs_read",
      description:
        "本机与自身目录纯只读文件浏览与检索工具（永远不可写/不可删，硬拦截 .env / ~/.ssh / Keychain / 凭据文件）：支持 action=list（列目录）、find（按名称或最近修改时间 sortBy='mtime' 递归搜索目录或文件，省略 query 可查全部/最近修改文件）、read（按行读取文本文件）、grep（在目录中搜索文本）。path 默认为当前用户主目录 '~'，传入 'self_repo' 可只读查看 Alcor 自身源码（assistant/）与运行数据目录（self_repo/data/assistant/）。返回含 truncated/stoppedReason（如 max_depth/time_budget/entry_budget），未搜完不等价于文件不存在。",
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
            description: "目标路径：支持 '~'、'~/Documents/...'、绝对路径、相对 '~' 的路径，或 'self_repo/...'（涵盖 Alcor 源码与 data/assistant/）。list/find/grep 省略时默认 '~'。",
          },
          query: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "find 的文件名/相对路径子串或通配符（如 'game'、'2026-12-23'、'*.md'；find 省略时默认匹配全部，可配合 sortBy='mtime' 查最近文件），或 grep 的搜索关键词。",
          },
          sortBy: {
            type: "string",
            enum: ["name", "mtime"],
            description: "仅 list/find：排序方式，默认 'name'；传 'mtime' 按修改时间排序（find 会在遍历预算内维护真正的最近/最旧 top-K）。",
          },
          sortOrder: {
            type: "string",
            enum: ["asc", "desc"],
            description: "仅 list/find：排序方向；sortBy='mtime' 时默认 'desc'（最新在前），sortBy='name' 时默认 'asc'。",
          },
          kind: {
            type: "string",
            enum: ["all", "file", "dir"],
            description: "仅 find：限定返回条目的类型（all | file | dir，默认 all）。",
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
            description: "仅 find/grep：最大遍历深度（相对根目录，1=直接子项，默认 8，最大 16）。",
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

      const { absPath, displayPath, stat } = resolveReadablePath(rawPath);
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const maxDepth = clampInt(args.maxDepth, DEFAULT_FIND_MAX_DEPTH, 1, HARD_FIND_MAX_DEPTH);
      if (action === "list" || action === "find") {
        const list = action === "list";
        if (!stat.isDirectory()) {
          if (!list) throw new Error(`Target '${displayPath}' must be a directory for action='find'.`);
          return { output: { action, path: displayPath, absolutePath: absPath, isFile: true,
            sizeBytes: stat.size, updatedAt: stat.mtime.toISOString(), hint: "Use local_fs_read(action='read') to inspect contents." },
            dataClass: "personal" };
        }
        const limit = list ? clampInt(args.maxResults, DEFAULT_LIST_MAX_ENTRIES, 1, HARD_LIST_MAX_ENTRIES)
          : clampInt(args.maxResults, DEFAULT_FIND_MAX_RESULTS, 1, HARD_FIND_MAX_RESULTS);
        const sortBy = args.sortBy === "mtime" ? "mtime" : "name";
        const sortOrder = args.sortOrder === "asc" || args.sortOrder === "desc" ? args.sortOrder : sortBy === "mtime" ? "desc" : "asc";
        const glob = globToRegExp(query);
        const lower = query.toLowerCase();
        const match = (name: string) => glob ? glob.test(name) : name.toLowerCase().includes(lower);
        type Entry = { name: string; path: string; kind: "dir" | "file"; updatedAt: string; mtimeMs: number };
        const entries: Entry[] = [];
        const compare = (a: Entry, b: Entry) => (sortOrder === "desc" ? -1 : 1) * (a.mtimeMs - b.mtimeMs)
          || a.path.localeCompare(b.path);
        let totalMatched = 0;
        const scan = walk(absPath, includeHidden, maxDepth, (name, file, kind, known) => {
          if (!list && ((args.kind && args.kind !== "all" && args.kind !== kind)
            || (!match(name) && !(query.includes("/") && match(path.relative(absPath, file)))))) return false;
          const st = known ?? fs.statSync(file, { throwIfNoEntry: false });
          if (!st || (st.isFile() && st.nlink > 1)) return false;
          totalMatched++;
          const entry = { name, path: display(file), kind, updatedAt: st.mtime.toISOString(), mtimeMs: st.mtimeMs,
            ...(!list ? { absolutePath: file } : {}), ...(kind === "file" ? { sizeBytes: st.size } : {}) };
          if (sortBy === "name") {
            if (entries.length === limit) return true;
            entries.push(entry);
          } else if (entries.length < limit || compare(entry, entries.at(-1)!) < 0) {
            entries.push(entry);
            entries.sort(compare);
            if (entries.length > limit) entries.pop();
          }
          return false;
        }, list, sortOrder === "desc");
        if (!list && sortBy === "name") entries.sort((a, b) => (sortOrder === "asc" ? 1 : -1) * a.path.localeCompare(b.path));
        const items = entries.map(({ mtimeMs: _ignored, ...rest }) => rest);
        if (totalMatched > limit) {
          scan.truncated = true;
          if (list && scan.stoppedReason === "complete") scan.stoppedReason = "max_results";
        }
        return { output: { action, sortBy, sortOrder, count: items.length, ...scan,
          ...(list ? { path: displayPath, absolutePath: absPath, entries: items, skippedSensitive: scan.skippedSensitive ?? 0 }
            : { root: displayPath, query: query || "*", maxDepth, matches: items,
              ...(args.kind && args.kind !== "all" ? { kind: args.kind } : {}),
              ...(totalMatched > limit ? { totalMatched } : {}) }) }, dataClass: "personal" };
      }
      if (action === "grep") {
        if (!query) throw new Error("`query` is required for local_fs_read(action=grep).");
        const maxMatches = clampInt(args.maxResults, DEFAULT_GREP_MAX_MATCHES, 1, HARD_GREP_MAX_MATCHES);
        const lower = query.toLowerCase();
        const matches: Array<{ path: string; line: number; text: string }> = [];
        let scannedFiles = 0;
        const scanFile = (file: string) => {
          try {
            const st = fs.statSync(file);
            if (!st.isFile() || st.nlink > 1 || !st.size || st.size > GREP_MAX_FILE_BYTES) return false;
            scannedFiles++;
            const buf = fs.readFileSync(file);
            if (buf.includes(0) || !isUtf8(buf)) return false;
            const lines = buf.toString("utf8").split(/\r?\n/);
            for (const [i, line] of lines.entries()) {
              if (!line.toLowerCase().includes(lower)) continue;
              matches.push({ path: display(file), line: i + 1, text: scrub(line.trim()).slice(0, 220) });
              if (matches.length >= maxMatches) return true;
            }
          } catch {
            return false;
          }
          return false;
        };
        const scan = stat.isFile() ? { truncated: scanFile(absPath), stoppedReason: "complete" }
          : walk(absPath, includeHidden, maxDepth, (_, file, kind) => kind === "file" && scanFile(file));
        if (matches.length === maxMatches) scan.stoppedReason = "max_matches";
        return { output: { action, root: displayPath, query, maxDepth, scannedFiles, count: matches.length, matches, ...scan },
          dataClass: "personal" };
      }

      throw new Error(`Unsupported local_fs_read action: '${action}'. Expected list, find, read, or grep.`);
    },
  };
}
