import { parseShellAction, type ShellAction } from "./acp_action.ts";
import { isPathInsideBaseDir } from "../core/permission_policy.ts";
import { isSensitiveLocalPath } from "../tools/local_paths.ts";
import type { AcpSessionModeOption } from "../orchestration/executors/acp_client.ts";

export type ExecutionModeIntent = "readonly" | "workspace_write" | "host_default" | "trusted";

export type AcpPermissionDecisionSource =
  | "host_policy"
  | "provider_native"
  | "explicit_approval"
  | "isolated_execution"
  | "unobserved";

export interface ExecutionBoundary {
  environment: "readonly" | "isolated" | "host";
  readRoots: readonly string[];
  writeRoots: readonly string[];
  network: "none" | "restricted" | "host";
  credentials: "none" | "host";
  sandboxed: boolean;
  verified: boolean;
  negotiatedMode: string | null;
  verificationDetail: string;
}

export interface NegotiatedAcpModePlan {
  matchedModeId: string | null;
  alreadyActive: boolean;
  fromAvailableModes: boolean;
  reason: string;
}

// Strictly verified read-only mode IDs only (`ask` is interactive/writable and MUST NOT satisfy readonly verification).
const READONLY_MODE_CANDIDATES = ["read-only", "readonly", "read_only"] as const;
const WORKSPACE_WRITE_MODE_CANDIDATES = ["workspace-write", "workspace_write"] as const;
const CLI_SANDBOX_WRITE_MODE_CANDIDATES = ["accept-edits", "default"] as const;
const HOST_DEFAULT_MODE_CANDIDATES = ["workspace-write", "workspace_write", "default", "agent", "ask", "accept-edits"] as const;

export function isVerifiedReadonlyModeId(modeId: string | null | undefined): boolean {
  const lower = (modeId ?? "").trim().toLowerCase();
  return (READONLY_MODE_CANDIDATES as readonly string[]).includes(lower);
}

export function isVerifiedIsolatedWriteModeId(modeId: string | null | undefined): boolean {
  const lower = (modeId ?? "").trim().toLowerCase();
  return (WORKSPACE_WRITE_MODE_CANDIDATES as readonly string[]).includes(lower);
}

function findModeCaseInsensitive(
  availableModes: readonly AcpSessionModeOption[],
  candidate: string,
): AcpSessionModeOption | undefined {
  const lower = candidate.trim().toLowerCase();
  if (!lower) return undefined;
  return availableModes.find((m) => m.id.trim().toLowerCase() === lower);
}

/**
 * Selects the best ACP session mode strictly from the agent's advertised `availableModes`
 * when present, preventing invalid `session/set_mode(accept-edits)` failures and silent
 * fallback to unrestricted `agent` mode (e.g. Codex advertising `read-only` / `workspace-write`).
 */
export function selectNegotiatedAcpMode(params: {
  availableModes?: readonly AcpSessionModeOption[] | null;
  currentModeId?: string | null;
  intent: ExecutionModeIntent;
  configuredMode?: string | null;
  cliSandboxActive?: boolean;
  trustedModeCandidates?: readonly string[];
}): NegotiatedAcpModePlan {
  const available = (params.availableModes ?? []).filter((m) => typeof m?.id === "string" && m.id.trim().length > 0);
  const currentLower = (params.currentModeId ?? "").trim().toLowerCase();
  const configured = (params.configuredMode ?? "").trim();

  if (available.length > 0) {
    const candidates: string[] = [];
    if (params.intent === "trusted") {
      if (params.trustedModeCandidates?.length) candidates.push(...params.trustedModeCandidates);
      else if (!configured) candidates.push("auto", "agent-full-access");
      else candidates.push(configured === "auto" ? "auto" : "agent-full-access");
    } else if (params.intent === "readonly") {
      candidates.push(...READONLY_MODE_CANDIDATES);
    } else if (params.intent === "workspace_write") {
      candidates.push(...WORKSPACE_WRITE_MODE_CANDIDATES);
      // These modes retain shell permission callbacks but provide no isolation on their own.
      if (params.cliSandboxActive === true) {
        const preferred = CLI_SANDBOX_WRITE_MODE_CANDIDATES.find(mode => mode === configured.toLowerCase());
        if (preferred) candidates.push(preferred);
        candidates.push(...CLI_SANDBOX_WRITE_MODE_CANDIDATES.filter(mode => mode !== preferred));
      }
    } else {
      if (configured && ["default", "ask"].includes(configured.toLowerCase())) {
        candidates.push(configured);
      }
      candidates.push(...HOST_DEFAULT_MODE_CANDIDATES);
    }

    for (const candidate of candidates) {
      const hit = findModeCaseInsensitive(available, candidate);
      if (hit) {
        const alreadyActive = currentLower.length > 0 && hit.id.trim().toLowerCase() === currentLower;
        return {
          matchedModeId: hit.id,
          alreadyActive,
          fromAvailableModes: true,
          reason: `matched_${params.intent}_from_available_modes`,
        };
      }
    }

    return {
      matchedModeId: null,
      alreadyActive: false,
      fromAvailableModes: true,
      reason: `no_compatible_${params.intent}_mode_in_[${available.map((m) => m.id).join(",")}]`,
    };
  }

  // Older agents must still acknowledge the requested restricted mode.
  const fallback = {
    trusted: params.trustedModeCandidates?.[0] ?? (configured === "auto" ? "auto" : "agent-full-access"),
    readonly: "read-only",
    host_default: "default",
    workspace_write: "workspace-write",
  }[params.intent];
  const alreadyActive = currentLower.length > 0 && fallback.toLowerCase() === currentLower;
  return {
    matchedModeId: fallback,
    alreadyActive,
    fromAvailableModes: false,
    reason: "agent_omitted_available_modes",
  };
}

export type AcpShellRiskLevel = "read" | "unknown_syntax" | "hard_red_line";

export interface AcpShellRiskVerdict {
  level: AcpShellRiskLevel;
  confirmation?: "delete" | "external_write" | "execute";
  reason?: string;
}

// Explicit high-risk / destructive / credential / remote-mutation patterns checked even inside
// unparsed or multiline shell scripts (heredocs, loops, redirections) so complex syntax never
// smuggles a hard red-line operation into verified isolated execution.
const RAW_HARD_RED_LINE_RES: ReadonlyArray<{ re: RegExp; reason: string }> = [
  {
    re: /(?:^|[;&|(\s])(?:\/(?:usr\/local\/|opt\/homebrew\/|usr\/)?s?bin\/)?(?:rm|rmdir|unlink|srm|shred|dd|mkfs(?:\.[a-z0-9]+)?|fdisk|truncate|sudo|su|doas|pkexec|shutdown|reboot|halt|poweroff|chmod|chown|kill|killall|pkill|osascript|sh|bash|zsh|dash|ksh|fish|csh|tcsh|eval|exec)(?=$|\s|[;&|)])/m,
    reason: "destructive_or_privileged_command",
  },
  {
    re: /(?:^|[;&|(\s/])git\s+(?:(?:-C\s+\S+|--no-pager)\s+)*(?:-c\b|push\b|reset\b|clean\b|rebase\b|restore\b|filter-branch\b|branch\s+(?:-[a-zA-Z]*[dD]|--delete)\b)/m,
    reason: "destructive_or_remote_git_command",
  },
  {
    // `git checkout` without `-b` mutates/overwrites working tree or switches branch destructively.
    re: /(?:^|[;&|(\s/])git\s+(?:(?:-C\s+\S+|--no-pager)\s+)*checkout(?:\s+(?!-b(?:\s|$))[^\n;&|]+|\s*$)/m,
    reason: "destructive_git_checkout",
  },
  {
    re: /(?:^|[;&|(\s/])(?:npm|pnpm|yarn|bun)\s+(?:[^\n;&|]*\s)?publish(?=$|\s|[;&|])/m,
    reason: "package_publish",
  },
  {
    re: /(?:^|[;&|(\s])(?:docker\s+(?:rm|rmi|prune|kill|system\s+prune)|kubectl\s+(?:delete|apply|patch|exec)|gh\s+(?:delete|merge|auth)|launchctl\s+(?:unload|bootout|remove|kill|disable)|diskutil\s+(?:erase|partition|zero)|security\s+(?:delete|add|dump|unlock|set-|find-generic-password|find-internet-password|find-key|find-certificate|export|import|show-keychain))\b/mi,
    reason: "system_or_remote_mutation",
  },
  {
    re: /(?:^|[;&|(\s])find\b[^\n;&|]*\s(?:-(?:delete|exec|execdir|ok|okdir))\b/m,
    reason: "find_destructive_action",
  },
  {
    re: /(?:^|[;&|(\s/])curl\b[^\n;&|]*(?:\s(?:-X|--request)\s*(?:POST|PUT|PATCH|DELETE)\b|\s(?:-d|--data|--data-raw|--data-binary|-F|--form|-T|--upload-file)\b)/mi,
    reason: "mutating_curl",
  },
  {
    re: /(?:^|[\s"'`=/(])(?:\.env(?:\.[A-Za-z0-9_.-]+)?|\.ssh(?:\/|$)|\.aws(?:\/|$)|\.gnupg(?:\/|$)|\.netrc\b|\.git-credentials\b|id_(?:rsa|dsa|ecdsa|ed25519)\b|login\.keychain(?:-db)?\b|cookies\.sqlite\b|data\/assistant\/state\.json\b|\/etc\/(?:shadow|sudoers|master\.passwd)\b|assistant\.token\b)/mi,
    reason: "sensitive_secret_path",
  },
];

const MULTI_SUBCOMMAND_BINS = new Set([
  "git", "bun", "npm", "pnpm", "yarn", "cargo", "go", "docker", "kubectl", "gh", "swift", "uv",
]);

/**
 * Conservatively extracts `execute:<bin>` / `execute:<bin>:<sub>` family keys even from unparsed
 * shell commands (e.g. `bun test > /tmp/report.log`) so persistent `deny` / `ask` rules can NEVER
 * be bypassed by adding a redirection, heredoc, or newline.
 */
export function extractUnparsedCommandFamilyKeys(command: string): string[] {
  const keys = new Set<string>();
  const rawSegments = command.replace(/['"\\]/g, "").split(/[\r\n;&|()`]/);
  const wrapperBins = new Set(["env", "command", "nice", "time", "nohup", "do", "then", "if", "else", "while", "!"]);
  for (const rawSeg of rawSegments) {
    // Strip both spaced (`bun test > /tmp/a`) and compact (`bun test>/tmp/a`) redirections.
    const cleaned = rawSeg
      .replace(/(?<![=<-])(?:[0-9]*&?>>?|[0-9]*>\|)\s*(?:&\d+|"[^"]*"|'[^']*'|\S+)/g, " ")
      .trim();
    if (!cleaned) continue;
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx]!.replace(/^['"]|['"]$/g, "");
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx += 1; continue; }
      const lowerTok = tok.split("/").pop()?.toLowerCase() ?? "";
      if (wrapperBins.has(lowerTok)) {
        idx += 1;
        while (tokens[idx]?.startsWith("-")) {
          idx += ["-u", "-C", "-n", "--unset", "--chdir"].includes(tokens[idx]!) ? 2 : 1;
        }
        continue;
      }
      break;
    }
    const rawBin = tokens[idx];
    if (!rawBin) continue;
    const base = rawBin.replace(/^['"]|['"]$/g, "").split("/").pop()?.toLowerCase() ?? "";
    if (!/^[a-z0-9._-]+$/.test(base)) continue;
    keys.add(`execute:${base}`);
    if (MULTI_SUBCOMMAND_BINS.has(base)) {
      let subIdx = idx + 1;
      while (subIdx < tokens.length) {
        const tok = tokens[subIdx]!.replace(/^['"]|['"]$/g, "");
        if (base === "git" && tok === "-C") { subIdx += 2; continue; }
        if (tok.startsWith("-")) { subIdx += 1; continue; }
        if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(tok)) {
          keys.add(`execute:${base}:${tok.toLowerCase()}`);
        }
        break;
      }
    }
  }
  return Array.from(keys);
}

/** High-confidence secret paths (used to guard even `read`/`search` auto-approval). */
export function isHighConfidenceSecretFilePath(rawPath: string): boolean {
  const p = rawPath.trim();
  if (!p) return false;
  if (/(?:^|[\\/])\.env(?:\.[A-Za-z0-9_.-]+)?$/i.test(p)) return true;
  if (/(?:^|[\\/])\.(?:ssh|gnupg|gpg|aws|kube|netrc|npmrc|pypirc|git-credentials|pgpass|my\.cnf)(?:$|[\\/])/i.test(p)) {
    return true;
  }
  if (/^\/(?:private\/)?etc\/(?:shadow|gshadow|master\.passwd|sudoers)(?:$|[\\/])/i.test(p)) return true;
  if (
    /(?:^|[\\/\s"'=])(?:library[\\/])?keychains?(?:$|[\\/\s"'])|(?:^|[\\/\s"'=])[^\s/\\"']*\.keychain(?:-db)?(?:$|[\\/\s"'])|\bsecurity\s+(?:find-(?:generic|internet)-password|find-key|find-certificate|dump-keychain|unlock-keychain|delete-(?:generic|internet)-password|add-(?:generic|internet)-password|set-keychain|export|import|show-keychain)\b|cookies\.sqlite|login data|personal-agent-relay/i.test(p)
  ) {
    return true;
  }
  if (/(?:^|[\\/])(?:id_(?:rsa|dsa|ecdsa|ed25519)|authorized_keys)(?:\.[A-Za-z0-9_-]+)?$/i.test(p)) return true;
  if (/\.(?:pem|key|p12|pfx|jks|keystore|kdbx|token|secret|secrets)$/i.test(p)) return true;
  if (/(?:^|[\\/])credentials?(?:\.[A-Za-z0-9_-]+)?$/i.test(p)) return true;
  return false;
}


// Only exact, fixed diagnostics are eligible for unattended host execution.
export const READ_DIAGNOSTICS = new Set([
  "uptime", "df -h", "df -h /", "vm_stat", "uname -a", "sw_vers", "sysctl vm.swapusage",
  "memory_pressure", "ps -arcwwwxo pid,pcpu,pmem,comm", "ps -axo pid,ppid,pcpu,pmem,comm",
  "iostat -c 2 -w 1", "scutil --nwi", "scutil --dns", "pmset -g batt", "pmset -g therm",
  "ifconfig en0", "ifconfig -a", "netstat -rn", "pwd", "whoami",
]);

const ENV_INJECTION = /(?:^|[\s;|&(])(?:LD_\w+|DYLD_\w+|NODE_OPTIONS|PATH|PYTHONPATH|BASH_ENV|ENV|GIT_CONFIG\w*|\w*(?:API_KEY|PASSWORD|SECRET|TOKEN))\s*=|\b(?:NODE_ENV=production|ASSISTANT_DISABLE_KEYCHAIN=(?:0|false)|(?:ALCOR|MORI)_APPS_DIR=[^\s]*\.\.)/i;

function unsafeEnvEntry(key: string, value: unknown): boolean {
  if (!/^[A-Za-z_]\w*$/.test(key) || !["string", "number", "boolean"].includes(typeof value)) return true;
  const text = String(value);
  return /[\0\r\n]/.test(text) || ENV_INJECTION.test(key + "=" + text.replace(/\s/g, ""));
}

export function hasAcpEnvInjection(env: unknown): boolean {
  if (env == null) return false;
  if (Array.isArray(env)) {
    for (const entry of env) {
      const sep = typeof entry === "string" ? entry.indexOf("=") : -1;
      if (sep < 1 || unsafeEnvEntry(entry.slice(0, sep), entry.slice(sep + 1))) return true;
    }
    return false;
  }
  if (typeof env !== "object") return true;
  const proto = Object.getPrototypeOf(env);
  return (proto !== null && proto !== Object.prototype) || Object.entries(env).some(([k, v]) => unsafeEnvEntry(k, v));
}

function isReadonlyGitInspection(raw: string): boolean {
  const [git, sub, ...args] = raw.split(/[ \t]+/);
  if (git !== "git") return false;
  if (sub === "branch") return args.length === 1 && (args[0] === "--list" || args[0] === "--show-current");
  if (!sub || !["diff", "log", "show", "rev-parse", "status"].includes(sub)) return false;
  return args.every(arg => {
    if (!arg.startsWith("-")) return /^[\w.][\w./~^-]*$/.test(arg) && !arg.split("/").includes("..");
    if (sub === "status") return /^(?:-s|-b|--short|--branch|--porcelain(?:=v[12])?|--)$/.test(arg);
    if (sub === "rev-parse") return /^--(?:verify|short|abbrev-ref|show-toplevel|git-dir|is-inside-work-tree)$/.test(arg);
    if (/^(?:--(?:stat|shortstat|numstat|name-only|name-status|patch|no-patch|no-color|no-ext-diff|no-textconv)?|-[ps]|-U\d+)$/.test(arg)) return true;
    return sub === "diff" ? /^--(?:check|cached|staged)$/.test(arg)
      : /^(?:--(?:oneline|decorate|graph)|-n\d*|-\d+|--max-count=\d+)$/.test(arg);
  });
}

const READONLY_INSPECTIONS = new Set(["rg", "grep", "egrep", "fgrep", "cat", "head", "tail", "wc", "stat", "ls"]);

function sensitiveTarget(file: string): boolean {
  return isSensitiveLocalPath(file) || isHighConfidenceSecretFilePath(file);
}

function isPermittedReadonlyShellInspection(action: ShellAction, cwd?: string, boundary?: ExecutionBoundary): boolean {
  if (action.ambiguous || action.hasUnquotedOperator || action.hasInputRedirect || action.hasHereDoc
    || action.hasOutputRedirect || action.redirects.length || action.hasExpansion || action.hasGlob
    || !action.inspectionOptionsSafe || action.commands.length !== 1) return false;
  const { bin } = action.commands[0]!;
  if (!READONLY_INSPECTIONS.has(bin)) return false;
  const roots = boundary?.readRoots?.length ? boundary.readRoots : cwd ? [cwd] : [];
  const permitted = (file: string) => !sensitiveTarget(file) && roots.some(root => isPathInsideBaseDir(file, root));
  if (!action.hasOperand && !(bin === "rg" && boundary?.verified && boundary.sandboxed
    && boundary.environment !== "host" && permitted(action.cwd))) return false;
  return action.paths.every(permitted);
}

export function classifyLocalShellRisk(command: string) {
  return classifyAcpShellRisk(command, undefined, undefined, undefined, null);
}

export function classifyAcpShellRisk(command: string, cwd?: string, writeRoots?: readonly string[], boundary?: ExecutionBoundary,
  action: ShellAction | null = parseShellAction(command, cwd)): AcpShellRiskVerdict {
  const raw = command.trim();
  const block = (reason: string): AcpShellRiskVerdict => ({ level: "hard_red_line", reason });
  if (!raw || raw.includes("\0")) return block("invalid_command");
  const plain = (action?.inspection ?? raw).replace(/['"\\]/g, "");
  if (ENV_INJECTION.test(plain)) {
    return block("environment_injection");
  }
  if (/(?:^|[\s;|&(/])(?:sudo|su|doas|pkexec|mkfs|fdisk|shutdown|reboot|poweroff|security|printenv)(?:$|\s)|(?:^|[;&|]\s*)env\s*$|\$(?:\{)?\w*(?:API_KEY|PASSWORD|TOKEN|SECRET)\b/im.test(plain)
    || /\bmkfs(?:\.\w+)?\b/.test(plain)
    || /\brm\s+(?:-\S+\s+)*(?:\/(?:\*|(?:usr|etc|var|Users|Library|System|bin|sbin|private|Applications)\/?\*?)?|~\/?\*?|\$HOME\/?\*?)(?:$|[\s;&|])/im.test(plain)) {
    return block("privileged_or_critical_target");
  }
  if (/\brm\s+(?:[^;&|\n]*\s)?(?:\/(?:Users|home)\/[^/\s]+(?:\/(?:Desktop|Downloads|Documents|Library))?|(?:~|\$HOME|\$\{HOME\})\/(?:Desktop|Downloads|Documents|Library)|\$\{HOME\})(?:\/\*?)?(?=$|[\s;&|])/im.test(plain)) {
    return block("critical_home_target");
  }
  const inspection = action && isPermittedReadonlyShellInspection(action, cwd, boundary);
  if (!action) {
    // Host local_exec receives flattened argv and retains the original conservative checks.
    if (isHighConfidenceSecretFilePath(plain) || plain.split(/[\s|;&=<>()[\]]+/).some(t => t && isSensitiveLocalPath(t))
      || /(?:^|[\s/])assistant\/src\/kernel(?:\/|\b)|(?:^|[\s/])\.git\/(?:config|hooks|objects)\b/i.test(plain)) return block("sensitive_path");
  } else {
    const targets = [...action.paths, ...action.redirects];
    if (targets.some(file => sensitiveTarget(file) || (!inspection && /\/assistant\/src\/kernel(?:\/|$)/i.test(file)))) {
      return block("sensitive_path");
    }
    // Search patterns are masked in inspection. Never interpret dynamic argv as literal data.
    if ((action.hasSearch && action.hasExpansion)
      || (action.hasCommandSubstitution && action.commands.some(({ bin }) => READONLY_INSPECTIONS.has(bin)))) {
      return block("unsafe_expansion");
    }
    if (action.ambiguous) return { ...block("unparsed_command"), confirmation: "execute" };
    if (cwd && action.redirects.some(file => /[$\x60*?{}]/.test(file) || file.split("/").includes(".git")
      || !(writeRoots ?? [cwd, "/tmp", "/private/tmp"]).some(root => isPathInsideBaseDir(file, root)))) {
      return boundary?.environment === "host" ? { ...block("outside_boundary"), confirmation: "execute" } : block("unsafe_redirection");
    }
  }
  if (/\b(?:curl|wget)\b[^\n;&|]*(?:--(?:upload-file|data(?:-binary|-raw)?|form|post-file|post-data|request)=|-[dFT][^\s])/i.test(plain)
    || /\b(?:git|npm|bun|pnpm|yarn)\s+[^\n;&|]*\b(?:push|publish)\b/.test(plain)) {
    return { ...block("external_write"), confirmation: "external_write" };
  }
  for (const rule of RAW_HARD_RED_LINE_RES) {
    if (!rule.re.test(plain)) continue;
    if (rule.reason === "sensitive_secret_path") {
      if (!action || /<<|\b(?:sh|bash|zsh)\s+-\w*c/.test(raw)) return block(rule.reason);
      continue;
    }
    const remote = /\b(?:push|publish|curl|kubectl|gh)\b/.test(plain);
    return { ...block(rule.reason), confirmation: remote ? "external_write" : "delete" };
  }
  if (/\b(?:scp|sftp|rsync|sendmail|ssh)\s|\bgh\s+(?:pr|issue|release)\s+(?:create|edit|merge|delete)/.test(plain)) {
    return { ...block("external_write"), confirmation: "external_write" };
  }
  const remoteInspection = action && !action.redirects.length && !/[;&|$\x60<>\n]/.test(raw)
    && /^git\s+(?:-C\s+(?:"[^"]+"|'[^']+'|[^\s]+)\s+)?ls-remote(?:\s+(?:--(?:heads|tags|refs|symref|exit-code)|[a-zA-Z0-9_./:@*-]+))*$/.test(raw)
    && !/\s(?:--?upload-pack|--?exec|ext::)/.test(raw) && boundary?.environment !== "readonly";
  return inspection || remoteInspection || READ_DIAGNOSTICS.has(raw) || /^ping -c [1-5] -t [1-5] [0-9.]+$/.test(raw) || /^git status(?: --short)?$/.test(raw)
    || (boundary?.environment === "readonly" && boundary.verified && boundary.sandboxed && isReadonlyGitInspection(raw))
    ? { level: "read" }
    : { level: "unknown_syntax" };
}
