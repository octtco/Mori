import type { AcpSessionModeOption } from "../orchestration/executors/acp_client.ts";

export type ExecutionModeIntent = "readonly" | "workspace_write" | "host_default";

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
const READONLY_MODE_CANDIDATES = ["read-only", "readonly", "read_only", "plan"] as const;
const WORKSPACE_WRITE_MODE_CANDIDATES = [
  "workspace-write",
  "workspace_write",
  "accept-edits",
  "acceptEdits",
  "accept_edits",
  "edit",
  "code",
  "default",
] as const;
const HOST_DEFAULT_MODE_CANDIDATES = ["default", "ask", "plan", "read-only"] as const;

export function isVerifiedReadonlyModeId(modeId: string | null | undefined): boolean {
  const lower = (modeId ?? "").trim().toLowerCase();
  return (READONLY_MODE_CANDIDATES as readonly string[]).includes(lower);
}

const VERIFIED_ISOLATED_WRITE_MODE_IDS = ["workspace-write", "workspace_write"] as const;

export function isVerifiedIsolatedWriteModeId(modeId: string | null | undefined): boolean {
  const lower = (modeId ?? "").trim().toLowerCase();
  return (VERIFIED_ISOLATED_WRITE_MODE_IDS as readonly string[]).includes(lower);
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
}): NegotiatedAcpModePlan {
  const available = (params.availableModes ?? []).filter((m) => typeof m?.id === "string" && m.id.trim().length > 0);
  const currentLower = (params.currentModeId ?? "").trim().toLowerCase();
  const configured = (params.configuredMode ?? "").trim();

  if (available.length > 0) {
    const candidates: string[] = [];
    if (params.intent === "readonly") {
      candidates.push(...READONLY_MODE_CANDIDATES);
    } else if (params.intent === "workspace_write") {
      if (configured && configured.toLowerCase() !== "plan") candidates.push(configured);
      candidates.push(...WORKSPACE_WRITE_MODE_CANDIDATES);
    } else {
      if (configured && ["default", "plan", "ask", "read-only"].includes(configured.toLowerCase())) {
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

  // Agent omitted `availableModes` (older or test ACP servers): fall back to requested mode ID.
  const fallback = params.intent === "readonly"
    ? "plan"
    : params.intent === "host_default"
      ? "default"
      : (configured || "accept-edits");
  const alreadyActive = currentLower.length > 0 && fallback.toLowerCase() === currentLower;
  return {
    matchedModeId: fallback,
    alreadyActive,
    fromAvailableModes: false,
    reason: "agent_omitted_available_modes",
  };
}

export type AcpShellRiskLevel = "parsed_clean" | "unknown_syntax" | "hard_red_line";

export interface AcpShellRiskVerdict {
  level: AcpShellRiskLevel;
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
    re: /(?:^|[;&|(\s])git\s+(?:(?:-C\s+\S+|--no-pager)\s+)*(?:-c\b|push\b|reset\b|clean\b|rebase\b|restore\b|filter-branch\b|branch\s+(?:-[a-zA-Z]*[dD]|--delete)\b)/m,
    reason: "destructive_or_remote_git_command",
  },
  {
    // `git checkout` without `-b` mutates/overwrites working tree or switches branch destructively.
    re: /(?:^|[;&|(\s])git\s+(?:(?:-C\s+\S+|--no-pager)\s+)*checkout(?:\s+(?!-b(?:\s|$))[^\n;&|]+|\s*$)/m,
    reason: "destructive_git_checkout",
  },
  {
    re: /(?:^|[;&|(\s])(?:npm|pnpm|yarn|bun)\s+(?:[^\n;&|]*\s)?publish(?=$|\s|[;&|])/m,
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
    re: /(?:^|[;&|(\s])curl\b[^\n;&|]*(?:\s(?:-X|--request)\s*(?:POST|PUT|PATCH|DELETE)\b|\s(?:-d|--data|--data-raw|--data-binary|-F|--form|-T|--upload-file)\b)/mi,
    reason: "mutating_curl",
  },
  {
    re: /(?:^|[\s"'`=/(])(?:\.env(?:\.[A-Za-z0-9_.-]+)?|\.ssh(?:\/|$)|\.aws(?:\/|$)|\.gnupg(?:\/|$)|\.netrc\b|\.git-credentials\b|id_(?:rsa|dsa|ecdsa|ed25519)\b|login\.keychain(?:-db)?\b|cookies\.sqlite\b|data\/assistant\/state\.json\b|\/etc\/(?:shadow|sudoers|master\.passwd)\b|assistant\.token\b)/mi,
    reason: "sensitive_secret_path",
  },
];

const UNPARSED_MULTI_SUBCOMMAND_BINS = new Set([
  "git", "bun", "npm", "pnpm", "yarn", "cargo", "go", "docker", "kubectl", "gh", "swift", "uv",
]);

/**
 * Conservatively extracts `execute:<bin>` / `execute:<bin>:<sub>` family keys even from unparsed
 * shell commands (e.g. `bun test > /tmp/report.log`) so persistent `deny` / `ask` rules can NEVER
 * be bypassed by adding a redirection, heredoc, or newline.
 */
export function extractUnparsedCommandFamilyKeys(command: string): string[] {
  const keys = new Set<string>();
  const rawSegments = command.replace(/\$\(/g, ";").replace(/`/g, ";").split(/(?:\r?\n|&&|\|\||[;|()])/);
  const wrapperBins = new Set(["env", "command", "nice", "time", "nohup"]);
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
      if (wrapperBins.has(lowerTok)) { idx += 1; continue; }
      break;
    }
    const rawBin = tokens[idx];
    if (!rawBin) continue;
    const base = rawBin.replace(/^['"]|['"]$/g, "").split("/").pop()?.toLowerCase() ?? "";
    if (!/^[a-z0-9._-]+$/.test(base)) continue;
    keys.add(`execute:${base}`);
    if (UNPARSED_MULTI_SUBCOMMAND_BINS.has(base)) {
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

/**
 * Extracts explicit output redirection target paths (excluding `/dev/null` and fd dups like `2>&1`)
 * from a shell command so isolated execution checks redirections against `cwd` and `/tmp`.
 */
export function extractShellRedirectionTargets(command: string): string[] {
  const targets: string[] = [];
  // Match `>`, `>>`, `>|`, `&>`, `&>>`, `1>`, `2>>` with or without leading whitespace,
  // while skipping `=>`, `->`, `<<`, and fd duplicates like `2>&1`.
  const re = /(?<![=<-])(?:[0-9]*&?>>?|[0-9]*>\|)\s*(?!&\d+)(?:"([^"]+)"|'([^']+)'|([^\s;|&)'"]+))/g;
  for (const m of command.matchAll(re)) {
    const target = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!target || target === "/dev/null" || target.startsWith("&")) continue;
    targets.push(target);
  }
  return targets;
}

/**
 * Classifies a shell command when the simple single-line pipeline parser returns `null`
 * (e.g. `> /tmp/out.log`, heredoc `<<'EOF'`, multiline `python3 -c`, `for` loops, `$(...)`).
 * Separates genuine hard red-lines from benign unknown/complex shell syntax so verified
 * isolated environments (e.g. worktree + sandbox) can run complex dev commands safely
 * while un-isolated host execution keeps gating unknown syntax.
 */
export function classifyUnparsedAcpShellRisk(command: string): AcpShellRiskVerdict {
  const trimmed = command.trim();
  if (!trimmed) {
    return { level: "hard_red_line", reason: "empty_command" };
  }
  for (const rule of RAW_HARD_RED_LINE_RES) {
    if (rule.re.test(trimmed)) {
      return { level: "hard_red_line", reason: rule.reason };
    }
  }
  return { level: "unknown_syntax", reason: "complex_shell_construct" };
}
