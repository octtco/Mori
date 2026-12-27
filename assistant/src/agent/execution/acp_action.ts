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
  return EDIT_TOOL_KINDS.has(toolKind) || (toolKind === "other" && EDIT_TOOL_NAMES.has(toolName));
}

export interface ShellAction {
  paths: string[];
  redirects: string[];
  inspection: string;
  ambiguous: boolean;
}

// Keep shell operators distinct from quoted argv. This is a classifier, never a shell evaluator.
export function parseShellAction(command: string, cwd = process.cwd(), rawInput?: Record<string, unknown>): ShellAction {
  const paths: string[] = [], redirects: string[] = [], segments: string[] = [];
  let dir = cwd;
  const resolve = (file: string, base = dir) => path.resolve(base, file.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, os.homedir()));
  const workdir = rawInput?.cwd ?? rawInput?.Cwd ?? rawInput?.workdir ?? rawInput?.workingDirectory ?? rawInput?.working_directory;
  if (typeof workdir === "string" && workdir.trim()) dir = resolve(workdir.trim());
  const inspect = (words: string[]) => {
    if (!words.length) return;
    let pos = 0;
    while (/^(?:\w+=|env$|command$|time$)/.test(words[pos] ?? "")) pos++;
    const bin = path.basename(words[pos] ?? "");
    const search = /^(?:rg|grep|egrep|fgrep)$/.test(bin);
    const script = /^(?:python[23]?|node|bun)$/.test(bin);
    let pattern = false, base = dir, gitSubcommand = "";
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
          segments.push(nested.inspection);
        }
        words[i] = "<script>";
        continue;
      }
      if (search) {
        if (/^(?:-g|--glob|--type|-t|-A|-B|-C|--exclude|--include)$/.test(arg)) { words[++i] = "_"; continue; }
        if (/^(?:-e|--regexp)$/.test(arg)) { words[++i] = "_"; pattern = true; continue; }
        if (/^(?:-e.+|--regexp=)/.test(arg)) { words[i] = "_"; pattern = true; continue; }
        if (arg === "-f" || arg === "--file") { pattern = true; continue; }
        if (arg.startsWith("-")) continue;
        if (!pattern) { words[i] = "_"; pattern = true; continue; }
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
      } else if (search || /^(?:cat|head|tail|less|more|wc|stat|cp|mv|rm|mkdir|touch|tee|chmod|unlink|ls|du|source|realpath|install|truncate|shred)$/.test(bin)
        || (bin === "sed" && i === words.length - 1 && i > pos + 1)
        || (bin === "git" && (words.includes("--") && i > words.indexOf("--")
          || ["add", "show", "diff", "restore", "checkout", "rm", "mv"].includes(gitSubcommand)))
        || /^(?:\.{1,2}\/|~\/|\/|\$HOME\/)/.test(arg)) {
        paths.push(resolve(arg, base));
      }
    }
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
    if (ch === "\\" && quote !== "'" && i + 1 < command.length) {
      token += command[++i]; started = true;
    } else if (quote) {
      if (ch === quote) quote = "";
      else token += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch; started = true;
    } else if (ch === "<" && command[i + 1] === "<") {
      flush(); i++;
    } else if (ch === ">" || ch === "<" || (ch === "&" && command[i + 1] === ">")) {
      if (/^\d+$/.test(token)) { token = ""; started = false; }
      flush();
      if (ch === "&") i++;
      if (command[i + 1] === ">" || command[i + 1] === "|") i++;
      if (command[i + 1] === "&" && /\d/.test(command[i + 2] ?? "")) { i += 2; continue; }
      redirect = ch;
    } else if (/[;&|\n()]/.test(ch)) {
      flush(); inspect(words); words = [];
    } else if (/\s/.test(ch)) flush();
    else { token += ch; started = true; }
  }
  flush(); inspect(words);
  return { paths, redirects, inspection: segments.join(" ; "), ambiguous: !!quote || !!redirect };
}
