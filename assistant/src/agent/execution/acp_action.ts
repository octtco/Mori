import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import type { AcpPermissionRequest } from "../orchestration/executors/acp_client.ts";

export const SHELL_TOOL_KINDS = new Set(["execute", "shell", "terminal", "command"]);
export const SHELL_TOOL_NAMES = new Set([
  "run_command",
  "run_shell",
  "run_shell_command",
  "shell",
  "bash",
  "zsh",
  "sh",
  "terminal",
  "execute",
  "execute_command",
  "exec_command",
  "command",
]);

export const RAW_INPUT_COMMAND_KEYS = [
  "command",
  "CommandLine",
  "commandLine",
  "command_line",
  "cmd",
  "argv",
  "shellCommand",
  "shell_command",
] as const;

const RAW_INPUT_NON_COMMAND_PAYLOAD_KEYS = new Set([
  "script",
  "code",
  "stdin",
  "content",
  "patch",
  "diff",
  "newText",
  "new_text",
  "edits",
  "file_text",
  "fileText",
  "body",
  "payload",
]);

export const RAW_INPUT_PATH_KEYS = [
  "path",
  "Path",
  "filePath",
  "file_path",
  "file",
  "filename",
  "destination",
  "source",
  "targetPath",
  "AbsolutePath",
  "TargetFile",
  "SearchPath",
  "DirectoryPath",
  "dir",
  "cwd",
  "Cwd",
  "workdir",
  "workingDirectory",
  "working_directory",
] as const;

function serializeArgvForInspection(parts: readonly string[]): string | null {
  const serialized: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string") return null;
    if (part.includes("\0")) return null;
    if (part === "") {
      serialized.push("''");
    } else if (/^[A-Za-z0-9._/:=@%+,-]+$/.test(part)) {
      serialized.push(part);
    } else {
      serialized.push(`'${part.replaceAll("'", "'\\''")}'`);
    }
  }
  return serialized.join(" ");
}

function extractCommandFromTitle(rawTitle: string | undefined): string | null {
  if (!rawTitle || typeof rawTitle !== "string") return null;
  if (/[\r\n\0]/.test(rawTitle)) return null;
  const trimmed = rawTitle.trim();
  if (!trimmed) return null;

  const backtickOnly = /^`([^`]+)`$/.exec(trimmed);
  if (backtickOnly?.[1]) return backtickOnly[1].trim() || null;

  const prefixBacktick = /^(?:run|execute|running|executing|shell|terminal|command|bash|zsh|sh|run\s+command|execute\s+command|执行|运行|运行命令|执行命令)\s*[:：]?\s*`([^`]+)`$/i.exec(trimmed);
  if (prefixBacktick?.[1]) return prefixBacktick[1].trim() || null;

  const prefixColon = /^(?:run\s+command|execute\s+command|run|execute|shell|terminal|command|bash|zsh|运行命令|执行命令|运行|执行)\s*[:：]\s*(.+)$/i.exec(trimmed);
  if (prefixColon?.[1]) return prefixColon[1].trim() || null;

  const dollarPrefix = /^\$\s+(.+)$/.exec(trimmed);
  if (dollarPrefix?.[1]) return dollarPrefix[1].trim() || null;

  const runSpacePrefix = /^(?:run|execute)\s+(.+)$/i.exec(trimmed);
  if (runSpacePrefix?.[1]) return runSpacePrefix[1].trim() || null;

  return trimmed;
}

/**
 * Extracts the real shell command from an `AcpPermissionRequest`.
 * Prefers authoritative `toolCall.rawInput` fields (`command`, `CommandLine`, `cmd`, etc.) and NEVER
 * falls back to `toolCall.title` when `rawInput` already carries a command or mutating payload.
 */
export function extractAcpPermissionCommand(req: AcpPermissionRequest): string | null {
  const rawInput = req.toolCall?.rawInput;
  if (rawInput && typeof rawInput === "object") {
    for (const key of RAW_INPUT_COMMAND_KEYS) {
      if (!(key in rawInput)) continue;
      const val = rawInput[key];
      if (typeof val === "string") {
        const base = val.trim();
        if (!base) return null;
        if ("args" in rawInput && rawInput.args !== undefined) {
          if (!Array.isArray(rawInput.args)) return null;
          if (rawInput.args.length > 0) {
            if (!rawInput.args.every((a): a is string => typeof a === "string")) return null;
            const tail = serializeArgvForInspection(rawInput.args);
            if (!tail) return null;
            return `${base} ${tail}`;
          }
        }
        return base;
      }
      if (Array.isArray(val)) {
        if (val.length === 0 || !val.every((a): a is string => typeof a === "string")) return null;
        return serializeArgvForInspection(val);
      }
      return null;
    }

    for (const key of Object.keys(rawInput)) {
      if (RAW_INPUT_NON_COMMAND_PAYLOAD_KEYS.has(key)) {
        return null;
      }
    }
  }

  return extractCommandFromTitle(req.toolCall?.title || req.title);
}

export function isShellPermissionRequest(req: AcpPermissionRequest): { isShell: boolean; toolKind: string; toolName: string } {
  const toolKind = req.toolCall?.kind?.trim().toLowerCase() || "other";
  const toolName = (req.toolCall?.name || "").trim().toLowerCase();
  const isShell = SHELL_TOOL_KINDS.has(toolKind) || SHELL_TOOL_NAMES.has(toolName);
  return { isShell, toolKind, toolName };
}

const EDIT_TOOL_KINDS = new Set(["edit", "write", "create"]);
const EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "create_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "patch_file",
  "update_file",
]);
export const DELETE_TOOL_KINDS = new Set(["delete", "remove"]);
export const DELETE_TOOL_NAME_RE = /(?:^|[_-])(?:delete|remove|rm|unlink|purge|destroy|drop|erase)(?:$|[_-])/i;

export function extractRequestPaths(req: AcpPermissionRequest): string[] {
  const paths: string[] = [];
  for (const loc of req.toolCall?.locations ?? []) {
    if (typeof loc.path === "string" && loc.path.trim()) paths.push(loc.path.trim());
  }
  const rawInput = req.toolCall?.rawInput;
  if (rawInput && typeof rawInput === "object") {
    for (const key of RAW_INPUT_PATH_KEYS) {
      const val = rawInput[key];
      if (typeof val === "string" && val.trim()) paths.push(val.trim());
    }
  }
  return paths;
}

function canonicalizeFingerprintValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (depth >= 6) return JSON.stringify(value);
  if (Array.isArray(value)) return value.map((item) => canonicalizeFingerprintValue(item, depth + 1));
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = canonicalizeFingerprintValue((value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

export function computeAcpExactActionFingerprint(params: {
  toolKind: string;
  toolName: string;
  command: string | null;
  execCwd: string;
  paths: readonly string[];
  rawInput?: Record<string, unknown>;
}): string {
  const payload = {
    toolKind: params.toolKind,
    toolName: params.toolName,
    command: params.command ? params.command.trim() : null,
    execCwd: path.resolve(params.execCwd),
    paths: [...params.paths].sort(),
    rawInput: params.rawInput ? canonicalizeFingerprintValue(params.rawInput) : null,
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);
}

export function isEditAcpRequest(toolKind: string, toolName: string): boolean {
  return EDIT_TOOL_KINDS.has(toolKind) || EDIT_TOOL_NAMES.has(toolName);
}

export interface ShellAction {
  cwd: string;
  commands: Array<{ bin: string; argv: string[] }>;
  hasUnquotedOperator: boolean;
  hasInputRedirect: boolean;
  hasOutputRedirect: boolean;
  hasHereDoc: boolean;
  hasExpansion: boolean;
  hasSearch: boolean;
  hasCommandSubstitution: boolean;
  hasGlob: boolean;
  inspectionOptionsSafe: boolean;
  hasOperand: boolean;
  paths: string[];
  redirects: string[];
  inspection: string;
  ambiguous: boolean;
}

// Only promote options whose operand semantics we understand. In particular, a pattern
// file is a read target but does not supply the directory searched by rg.
const SEARCH_BINS = new Set(["rg", "grep", "egrep", "fgrep"]);
const SEARCH_FLAGS = new Set([
  "--line-number", "--ignore-case", "--fixed-strings", "--word-regexp", "--invert-match",
  "--only-matching", "--count", "--files-with-matches", "--files-without-match", "--with-filename",
  "--no-filename", "--quiet", "--text", "--no-messages", "--recursive", "--smart-case",
  "--files", "--no-heading", "--heading", "--json", "--stats", "--column", "--no-config",
]);
const SEARCH_VALUES = new Set([
  "--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context",
  "--glob", "--iglob", "--type", "--type-not", "--max-depth", "--color", "--ignore-file",
  "--exclude", "--include", "--exclude-dir", "--exclude-from",
]);
const FILE_FLAGS: Record<string, RegExp> = {
  cat: /^-[benstuvAET]+$/,
  head: /^-(?:[qv]+|\d+|[nc]\d+)$/,
  tail: /^-(?:[qv]+|\d+|[nc]\d+)$/,
  wc: /^-[clmwL]+$/,
  stat: /^-[xrs]+$/,
  ls: /^-[aAdFhilnprStTU1]+$/,
};

// Keep shell operators distinct from quoted argv. This is a classifier, never a shell evaluator.
export function parseShellAction(command: string, cwd = process.cwd(), rawInput?: Record<string, unknown>): ShellAction {
  const paths: string[] = [], redirects: string[] = [], segments: string[] = [];
  let dir = cwd;
  let ambiguousPath = false;
  const resolve = (file: string, base = dir) => {
    // Resolving a/.. lexically can erase a symlink traversal before the realpath check.
    if (file.includes("/..")) {
      let descended = false;
      for (const part of file.split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") ambiguousPath ||= descended;
        else descended = true;
      }
    }
    if (file.startsWith("~") && file !== "~" && !file.startsWith("~/")) ambiguousPath = true;
    return path.resolve(base, file.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, os.homedir()));
  };
  const workdir = rawInput?.cwd ?? rawInput?.Cwd ?? rawInput?.workdir ?? rawInput?.workingDirectory ?? rawInput?.working_directory;
  if (typeof workdir === "string" && workdir.trim()) dir = resolve(workdir.trim());
  const action: ShellAction = {
    cwd: dir, paths, redirects, commands: [], ambiguous: false, inspection: "",
    hasUnquotedOperator: false, hasInputRedirect: false, hasOutputRedirect: false,
    hasHereDoc: false, hasExpansion: false, hasCommandSubstitution: false, hasSearch: false, hasGlob: false,
    inspectionOptionsSafe: true, hasOperand: false,
  };
  const inspect = (words: string[]) => {
    if (!words.length) return;
    action.commands.push({ bin: words[0]!, argv: words.slice(1) });
    let pos = 0;
    while (/^(?:\w+=|env$|command$|time$)/.test(words[pos] ?? "")) pos++;
    const bin = path.basename(words[pos] ?? "");
    const search = SEARCH_BINS.has(bin);
    if (search) action.hasSearch = true;
    const script = /^(?:python[23]?|node|bun)$/.test(bin);
    let pattern = false, options = true, base = dir, gitSubcommand = "";
    const fileFlags = Object.hasOwn(FILE_FLAGS, bin) ? FILE_FLAGS[bin] : undefined;
    const addOperand = (value: string) => {
      if (!value || value === "-") action.inspectionOptionsSafe = false;
      else {
        paths.push(resolve(value));
        action.hasOperand = true;
      }
    };
    for (let i = pos + 1; i < words.length; i++) {
      const arg = words[i]!;
      if (script && ["-c", "-e", "--eval"].includes(arg)) {
        const code = words[++i] ?? "";
        for (const match of code.matchAll(/\b(?:open|Path|readFile(?:Sync)?|writeFile(?:Sync)?|createReadStream)\s*\(\s*[rubf]*["']([^"']+)["']/g)) {
          paths.push(resolve(match[1]!));
        }
        // Inspect literal subprocess commands, never scan unrelated regex/string literals as filenames.
        for (const match of code.matchAll(/\b(?:system|popen|execSync|exec|subprocess\.run)\s*\(\s*["']([^"']+)["']/g)) {
          const nested = parseShellAction(match[1]!, dir);
          paths.push(...nested.paths);
          redirects.push(...nested.redirects);
          action.hasExpansion ||= nested.hasExpansion;
          action.hasCommandSubstitution ||= nested.hasCommandSubstitution;
          action.hasSearch ||= nested.hasSearch;
          segments.push(nested.inspection);
        }
        words[i] = "<script>";
        continue;
      }
      if ((search || fileFlags) && options && arg === "--") {
        options = false;
        continue;
      }
      if (search) {
        if (options && arg.startsWith("-") && arg !== "-") {
          const rg = bin === "rg";
          let flag: string | undefined, value: string | undefined;
          if (arg.startsWith("--")) {
            const eq = arg.indexOf("=");
            flag = eq < 0 ? arg : arg.slice(0, eq);
            if (eq >= 0) value = arg.slice(eq + 1);
            if (flag === "--files" && rg) pattern = true;
            if (SEARCH_FLAGS.has(flag) || (!rg && flag === "--color")) continue;
            if (!SEARCH_VALUES.has(flag)) { action.inspectionOptionsSafe = false; continue; }
          } else {
            const values = rg ? "efgmTtABC" : "efmABC";
            const flags = rg ? "nNiIsSFwvoHlhcqUaPbx" : "nriIEGFwvxoHlhcqsaPTb";
            for (let k = 1; k < arg.length; k++) {
              const key = arg[k]!;
              if (values.includes(key)) {
                flag = "-" + key;
                value = arg.slice(k + 1) || undefined;
                break;
              }
              if (!flags.includes(key)) action.inspectionOptionsSafe = false;
            }
            if (!flag) continue;
          }
          if (value === undefined) value = words[++i];
          if (flag === "-e" || flag === "--regexp" || flag === "-f" || flag === "--file") pattern = true;
          if (value === undefined) { action.inspectionOptionsSafe = false; continue; }
          if (["-f", "--file", "--ignore-file", "--exclude-from"].includes(flag)) {
            if (!value || value === "-") action.inspectionOptionsSafe = false;
            else paths.push(resolve(value));
          } else words[i] = "_";
          continue;
        }
        if (!pattern) { words[i] = "_"; pattern = true; }
        else addOperand(arg);
        continue;
      }
      if (fileFlags) {
        if (!options || !arg.startsWith("-")) addOperand(arg);
        else if ((bin === "head" || bin === "tail") && ["-n", "-c", "--lines", "--bytes"].includes(arg)) {
          if (/^[+-]?\d+$/.test(words[i + 1] ?? "")) i++;
          else action.inspectionOptionsSafe = false;
        } else if (!fileFlags.test(arg)) action.inspectionOptionsSafe = false;
        continue;
      }
      if (gitSubcommand === "commit" && (arg === "-m" || arg === "--message") && !words.slice(0, i).includes("--")) {
        i++;
        continue;
      }
      if (bin === "git" && arg === "-C") {
        base = resolve(words[++i] ?? "", base);
        paths.push(base);
        words[i] = "_";
        continue;
      }
      const pathFlag = /^(?:--(?:output|file|upload-file|git-dir|work-tree|config)|-[oTf])=(.+)$/.exec(arg);
      if (pathFlag) paths.push(resolve(pathFlag[1]!, base));
      if (arg.startsWith("-") || !arg) continue;
      if (bin === "git" && !gitSubcommand) {
        gitSubcommand = arg;
        continue;
      }
      if (bin === "cd") {
        dir = resolve(arg);
        paths.push(dir);
      } else if (/^(?:less|more|cp|mv|rm|mkdir|touch|tee|chmod|unlink|du|source|realpath|install|truncate|shred)$/.test(bin)
        || (bin === "sed" && i > pos + 1)
        || (bin === "git" && (words.includes("--") && i > words.indexOf("--")
          || ["add", "show", "diff", "restore", "checkout", "rm", "mv", "reset", "clean", "commit", "update-index", "checkout-index"].includes(gitSubcommand)))
        || /^(?:\.{1,2}\/|~\/|\/|\$HOME\/)/.test(arg)) {
        paths.push(resolve(arg, base));
      }
    }
    if (search && !pattern) action.inspectionOptionsSafe = false;
    segments.push(words.join(" "));
  };

  let words: string[] = [], token = "", quote = "", redirect = "", started = false;
  const flush = () => {
    if (!started) return;
    if (redirect) {
      if (token !== "/dev/null" && !/^&\d+$/.test(token)) {
        (redirect === "<" ? paths : redirects).push(resolve(token));
      }
      redirect = "";
    } else words.push(token);
    token = "";
    started = false;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== "'" && (ch === "$" || ch === "\x60")) {
      action.hasExpansion = true;
      if (ch === "\x60" || command[i + 1] === "(") action.hasCommandSubstitution = true;
    }
    if (!quote && "*?[]{}".includes(ch)) action.hasGlob = true;
    if (ch === "\\" && quote !== "'" && i + 1 < command.length) {
      const next = command[++i]!;
      if (next === "\n") continue;
      if (quote && !'\\$"\x60'.includes(next)) token += "\\";
      token += next; started = true;
    } else if (quote) {
      if (ch === quote) quote = "";
      else token += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch; started = true;
    } else if (ch === "<" && command[i + 1] === "<") {
      action.hasHereDoc = action.hasInputRedirect = true;
      flush(); i++;
    } else if (ch === ">" || ch === "<" || (ch === "&" && command[i + 1] === ">")) {
      if (ch === "<") action.hasInputRedirect = true;
      else action.hasOutputRedirect = true;
      if (ch === "&") action.hasUnquotedOperator = true;
      if (/^\d+$/.test(token)) { token = ""; started = false; }
      flush();
      if (ch === "&") i++;
      if (command[i + 1] === ">" || command[i + 1] === "|") i++;
      if (command[i + 1] === "&" && /\d/.test(command[i + 2] ?? "")) { i += 2; continue; }
      redirect = ch;
    } else if (/[;&|\n()]/.test(ch)) {
      action.hasUnquotedOperator = true;
      flush(); inspect(words); words = [];
    } else if (ch === " " || ch === "\t") flush();
    else { token += ch; started = true; }
  }
  flush(); inspect(words);
  action.ambiguous = ambiguousPath || !!quote || !!redirect;
  action.inspection = segments.join(" ; ");
  return action;
}
