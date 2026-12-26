import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  cleanupWorktreeIsolation, inspectWorktreeChanges, prepareWorktreeIsolation, type WorktreeHandle, type WorktreeSummary,
} from "../../../kernel/process_control.ts";
import { classifyLocalSensitivity, type SideEffectLedger } from "../../../kernel/tool_gateway.ts";
import type { BudgetCapMode, ExecutionState, ExecutorCapabilities, ToolExecutionRecord, ToolExecutionStatus, TraceRootKind } from "../../../types.ts";
import type { ExternalExecutorUsage, TaskExecutionRequest, TaskExecutionResult, TaskExecutor } from "../../extensions/types.ts";
import { prependAcpAgentsContract } from "../../identity/identity_store.ts";
import {
  AcpPromptStallError, AcpPromptTimeoutError, AcpRpcError, AcpStdioClient,
  type AcpMcpServerConfig, type AcpPermissionOption, type AcpPermissionRequest,
  type AcpPermissionResponse, type AcpSessionNewResult, type AcpSessionUpdateEvent, type AcpSessionUpdatePayload, type AcpToolCallInfo,
  type AcpUsageMetrics,
} from "./acp_client.ts";
import {
  classifyUnparsedAcpShellRisk, extractShellRedirectionTargets, extractUnparsedCommandFamilyKeys,
  isVerifiedIsolatedWriteModeId, isVerifiedReadonlyModeId, selectNegotiatedAcpMode,
  type AcpPermissionDecisionSource, type AcpShellRiskVerdict, type ExecutionBoundary, type ExecutionModeIntent,
} from "../../execution/execution_boundary.ts";
import { deriveAcpExecutionOutcome } from "../../execution/outcome.ts";
import { AcpFrameRecorder, type AcpRawFrameEvent } from "../../observability/acp_frame_recorder.ts";
import { buildTraceCarrier, getCurrentTraceContext, newSpanId } from "../../observability/trace_context.ts";
import type { TraceStore } from "../../observability/trace_store.ts";
import {
  DEFAULT_TRUST_PROFILE, isHardRedLineAllowPattern, isPathInsideBaseDir, type PermissionPolicyManager, type TrustProfile,
} from "../../core/permission_policy.ts";
import {
  ALL_ACP_AGENT_IDS, augmentAcpLaunchEnv, buildAcpLaunchSpec, createDefaultAcpAgentProfile, DEFAULT_ACP_NODE_ID,
  DEFAULT_ACP_TIMEOUT_SEC, parseArgsString, probeAcpAgentStatus, probeAgentAsync, probeAgentsAsync, VALID_ACP_AGENT_IDS,
  type AcpAgentPresetId, type AcpAgentProfile, type AcpAgentStatus,
} from "./acp_registry.ts";

export type AcpExecutionMode = "default" | "accept-edits" | "auto" | "plan";
export type AcpEffortLevel = "" | "low" | "medium" | "high" | "xhigh" | "max";

export interface AcpPermissionBridge {
  ledger: SideEffectLedger;
  onInboxUpdated?: (approvalId: string) => void;
  approvalTtlMs?: number;
}

export interface AcpExecutorConfig {
  agentId?: AcpAgentPresetId;
  binaryPath?: string;
  customArgs?: string[];
  mode?: AcpExecutionMode;
  model?: string;
  effort?: AcpEffortLevel;
  sandbox?: boolean;
  worktreeIsolation?: boolean;
  timeoutSec?: number;
  /** Two-tier ACP idle stall thresholds (seconds or ms overrides; default 90s soft / 180s hard). */
  softStallSec?: number;
  hardStallSec?: number;
  softStallMs?: number;
  hardStallMs?: number;
  idleTtlMs?: number;
  dangerouslySkipPermissions?: boolean;
  defaultCwd?: string;
  worktreesBaseDir?: string;
  mcpServers?: AcpMcpServerConfig[];
  env?: NodeJS.ProcessEnv;
  /** Per-agent profile overrides so concurrent runs for distinct ACP agents never clobber shared config. */
  profiles?: Partial<Record<AcpAgentPresetId, AcpAgentProfile>>;
}

export interface ResolvedAcpAgentConfig {
  agentId: AcpAgentPresetId;
  enabled: boolean;
  nodeId: string;
  roleTag: string;
  binaryPath?: string;
  customArgs: string[];
  mode: AcpExecutionMode;
  model?: string;
  effort: AcpEffortLevel;
  sandbox: boolean;
  worktreeIsolation: boolean;
  timeoutSec: number;
  dangerouslySkipPermissions: boolean;
}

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

export interface AcpTaskExecutionResult extends TaskExecutionResult {
  agentId?: AcpAgentPresetId;
  nodeId?: string;
  branch?: string | null;
  worktreeBranch?: string | null;
  headSha?: string | null;
  handoffMetadata?: AcpWorktreeHandoffMetadata;
  configWarnings?: string[];
}

interface StartingAcpAttempt {
  workSessionId: string;
  attemptId: string;
  cancelled: boolean;
  client: AcpStdioClient | null;
  worktree: WorktreeHandle | null;
  externallyManagedWorktree: boolean;
}

interface PooledAcpSession {
  workSessionId: string;
  agentId: AcpAgentPresetId;
  agentConfig: ResolvedAcpAgentConfig;
  client: AcpStdioClient;
  acpSessionId: string;
  cwd: string;
  worktree: WorktreeHandle | null;
  externallyManagedWorktree: boolean;
  executionIntent: ExecutionModeIntent;
  negotiatedMode: string | null;
  boundary: ExecutionBoundary;
  busy: boolean;
  cancelled: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  configWarnings?: string[];
}

interface AcpTurnPermissionTracker {
  expiredCount: number;
  deniedCount: number;
  recoveredAfterFailure: boolean;
  deniedToolCallIds: Set<string>;
  lastFailure: { kind: "expired" | "denied"; toolTitle: string; approvalId?: string | null } | null;
  backgroundBlocked: { approvalId: string; toolTitle: string } | null;
  backgroundReleaseTimer: ReturnType<typeof setTimeout> | null;
  decisionSourceByToolCallId: Map<string, AcpPermissionDecisionSource>;
}

interface PendingPermissionEntry {
  approvalId: string;
  workSessionId: string;
  agentId: AcpAgentPresetId;
  toolTitle: string;
  toolCallId?: string | null;
  options: AcpPermissionOption[];
  permissionFamilyKey: string | null;
  resolve: (response: AcpPermissionResponse) => void;
  traceId?: string | null;
  spanId?: string | null;
  requestedAtMs?: number;
  expiresAtMs: number;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  acpRequestId?: string | number;
}

interface ParsedShellToken {
  value: string;
  wasQuoted: boolean;
}

interface ParsedShellSegment {
  tokens: string[];
  rawTokens: ParsedShellToken[];
}

const MAX_SAFE_SHELL_COMMAND_LENGTH = 2048;
const MAX_SAFE_SHELL_SEGMENTS = 12;

const SHELL_TOOL_KINDS = new Set(["execute", "shell", "terminal", "command"]);
const SHELL_TOOL_NAMES = new Set([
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

const RAW_INPUT_COMMAND_KEYS = [
  "command",
  "CommandLine",
  "commandLine",
  "command_line",
  "cmd",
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

const RAW_INPUT_PATH_KEYS = [
  "path",
  "Path",
  "filePath",
  "file_path",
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

const IFCONFIG_MUTATING_WORDS = new Set([
  "up",
  "down",
  "inet",
  "inet6",
  "ether",
  "lladdr",
  "link",
  "alias",
  "-alias",
  "delete",
  "destroy",
  "create",
  "mtu",
  "media",
  "mediaopt",
  "-mediaopt",
  "promisc",
  "-promisc",
  "arp",
  "-arp",
  "netmask",
  "broadcast",
  "add",
  "remove",
  "metric",
  "vlan",
  "vlandev",
  "tunnel",
  "deletetunnel",
  "bonddev",
  "name",
  "description",
  "group",
  "wol",
  "-wol",
  "tso",
  "-tso",
  "rxcsum",
  "-rxcsum",
  "txcsum",
  "-txcsum",
]);

const NON_GENERALIZABLE_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "eval",
  "exec",
  "source",
  ".",
  "sudo",
  "su",
  "doas",
  "pkexec",
  "xargs",
  "env",
  "nohup",
  "osascript",
]);

const INLINE_CODE_INTERPRETERS = new Set([
  "python",
  "python3",
  "node",
  "bun",
  "ruby",
  "perl",
  "php",
  "lua",
]);

const MULTI_SUBCOMMAND_BINARIES = new Set([
  "git",
  "docker",
  "kubectl",
  "brew",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "cargo",
  "go",
  "swift",
  "xcodebuild",
  "diskutil",
  "launchctl",
  "defaults",
  "pmset",
  "scutil",
  "networksetup",
  "systemctl",
  "gh",
  "aws",
  "gcloud",
  "uv",
  "pip",
  "pip3",
  "pod",
  "fastlane",
]);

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

/** Conservative secret path/filename guard for shell file-reading tools (`cat`, `head`, `tail`, etc.). */
function hasSensitivePathArg(arg: string): boolean {
  const trimmed = arg.trim();
  if (!trimmed) return false;
  if (isHighConfidenceSecretFilePath(trimmed)) return true;
  if (/(?:^|[\\/])\.env(?:$|[\\/.])/i.test(trimmed)) return true;
  if (/(?:^|[\\/])\.(?:bash_history|zsh_history|docker)(?:$|[\\/])/i.test(trimmed)) return true;
  if (/(?:^|[\\/._-])(?:secret|secrets|token|tokens|apikey|api_key|api-key|private_key|private-key|access_key|access-key|auth_key|auth-key|passwd|password|passwords|shadow|keystore|keyfile|credential|credentials)(?:$|[\\/._-])/i.test(trimmed)) {
    return true;
  }
  if (/(?:^|[\\/._-])keys?(?:$|[\\/._-])/i.test(trimmed)) return true;
  return false;
}

/** Sensitive file-target check for search commands (`grep`/`rg`) so patterns like `grep token src/app.ts` still work. */
function hasSensitiveSearchTargetArg(arg: string): boolean {
  const trimmed = arg.trim();
  if (!trimmed) return false;
  if (isHighConfidenceSecretFilePath(trimmed)) return true;
  if ((trimmed.includes("/") || trimmed.includes("\\") || trimmed.startsWith("~") || trimmed.startsWith(".")) && hasSensitivePathArg(trimmed)) {
    return true;
  }
  return false;
}

function hasGlobMeta(arg: string): boolean {
  return /[*?[\]]/.test(arg);
}

/** Allows bare binary names or standard trusted POSIX/Homebrew binary directories (never relative `./foo` or `/tmp/foo`). */
function extractTrustedBinaryName(token: string): string | null {
  if (!token || token.includes("..")) return null;
  if (!token.includes("/")) {
    return /^[A-Za-z0-9._-]+$/.test(token) ? token : null;
  }
  const match = /^\/(?:bin|sbin|usr\/bin|usr\/sbin|usr\/local\/bin|opt\/homebrew\/bin)\/([A-Za-z0-9._-]+)$/.exec(token);
  return match ? match[1]! : null;
}

/**
 * Conservative, zero-dependency POSIX shell pipeline parser for permission auditing.
 * Immediately rejects control chars/newlines, unclosed quotes, redirections (`>`, `<`),
 * command substitutions (`` ` ``, `$(`, `${`, unquoted/double-quoted `$`), subshells `( )`,
 * unquoted braces `{ }`, unquoted backslashes, background `&`, and empty/trailing pipeline segments.
 * Allows safe segment chaining via `|`, `&&`, `||`, `;` so every segment is validated independently.
 */
function parseSafeShellPipeline(command: string): ParsedShellSegment[] | null {
  if (!command || typeof command !== "string") return null;
  // Reject newlines, carriage returns, NUL, and other control chars (except space and tab).
  if (/[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command)) return null;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > MAX_SAFE_SHELL_COMMAND_LENGTH) return null;

  const segments: ParsedShellSegment[] = [];
  let currentTokens: ParsedShellToken[] = [];
  let buf = "";
  let hasToken = false;
  let tokenWasQuoted = false;
  let quote: "'" | '"' | null = null;

  const flushToken = (): void => {
    if (!hasToken) return;
    currentTokens.push({ value: buf, wasQuoted: tokenWasQuoted });
    buf = "";
    hasToken = false;
    tokenWasQuoted = false;
  };

  const flushSegment = (): boolean => {
    flushToken();
    if (currentTokens.length === 0) return false;
    segments.push({
      tokens: currentTokens.map((t) => t.value),
      rawTokens: currentTokens,
    });
    currentTokens = [];
    return true;
  };

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else if (ch === "`") {
        return null;
      } else {
        buf += ch;
        hasToken = true;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "$" || ch === "`") {
        return null;
      } else if (ch === "\\") {
        if (i + 1 >= trimmed.length) return null;
        const next = trimmed[i + 1]!;
        if (next === "$" || next === "`") return null;
        if (next === '"' || next === "\\") {
          buf += next;
        } else {
          buf += `\\${next}`;
        }
        hasToken = true;
        i += 1;
      } else {
        buf += ch;
        hasToken = true;
      }
      continue;
    }

    // Unquoted mode
    if (ch === " " || ch === "\t") {
      flushToken();
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      tokenWasQuoted = true;
      continue;
    }

    // POSIX escaped literal parentheses `\(` / `\)` (e.g. `find dir \( -name "*.ts" -o -name "*.json" \)`)
    // are strictly literal single-char arguments, NEVER subshells.
    if (ch === "\\" && (trimmed[i + 1] === "(" || trimmed[i + 1] === ")")) {
      buf += trimmed[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }

    // Dangerous unquoted metacharacters / redirections / substitutions / subshells / escapes
    if (
      ch === ">"
      || ch === "<"
      || ch === "`"
      || ch === "$"
      || ch === "("
      || ch === ")"
      || ch === "{"
      || ch === "}"
      || ch === "\\"
    ) {
      return null;
    }
    if ((ch === "#" || ch === "!") && !hasToken) {
      return null;
    }

    if (ch === ";") {
      if (!flushSegment()) return null;
      continue;
    }
    if (ch === "|") {
      if (!flushSegment()) return null;
      const next = trimmed[i + 1];
      if (next === "|") {
        i += 1;
      } else if (next === "&") {
        return null;
      }
      continue;
    }
    if (ch === "&") {
      if (trimmed[i + 1] === "&") {
        if (!flushSegment()) return null;
        i += 1;
        continue;
      }
      return null;
    }

    buf += ch;
    hasToken = true;
  }

  if (quote !== null) return null;
  if (!flushSegment()) return null;
  if (segments.length === 0 || segments.length > MAX_SAFE_SHELL_SEGMENTS) return null;
  return segments;
}

function isSafeSedArgs(args: readonly string[]): boolean {
  let expectScript = false;
  let hasExplicitScriptFlag = false;
  let positionalIndex = 0;

  const isSafeSedScript = (script: string): boolean => {
    // Reject GNU `e` command or file-write `w`/`W` commands or `s/.../.../e` or `s/.../.../w` flags.
    if (/(?:^|[;\n])\s*(?:\d+|\$|\/[^/]*\/)?(?:,\s*(?:\d+|\$|\/[^/]*\/))?\s*[wW]\s+\S/.test(script)) return false;
    if (/(?:^|[;\n])\s*(?:\d+|\$|\/[^/]*\/)?\s*e(?:\s|$|;)/.test(script)) return false;
    if (/s([^\s\\])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[a-zA-Z0-9]*[ewEW]/.test(script)) return false;
    return true;
  };

  for (const arg of args) {
    if (expectScript) {
      if (!isSafeSedScript(arg)) return false;
      expectScript = false;
      continue;
    }
    if (arg === "--in-place" || arg.startsWith("--in-place=") || arg === "-i" || arg.startsWith("-i") || arg === "-I" || arg.startsWith("-I")) {
      return false;
    }
    if (arg === "-f" || arg.startsWith("-f") || arg === "--file" || arg.startsWith("--file=")) {
      return false;
    }
    if (arg === "-e" || arg === "--expression") {
      hasExplicitScriptFlag = true;
      expectScript = true;
      continue;
    }
    if (arg.startsWith("-e") && arg.length > 2) {
      hasExplicitScriptFlag = true;
      if (!isSafeSedScript(arg.slice(2))) return false;
      continue;
    }
    if (arg.startsWith("--expression=")) {
      hasExplicitScriptFlag = true;
      if (!isSafeSedScript(arg.slice("--expression=".length))) return false;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-" && !arg.startsWith("--")) {
      const flags = arg.slice(1);
      if (/[iIf]/.test(flags)) return false;
      if (!/^[nErglp]+$/.test(flags)) return false;
      continue;
    }
    if (arg.startsWith("--")) {
      if (!["--quiet", "--silent", "--regexp-extended", "--posix", "--unbuffered"].includes(arg)) return false;
      continue;
    }
    if (!hasExplicitScriptFlag && positionalIndex === 0) {
      if (!isSafeSedScript(arg)) return false;
    } else if (hasSensitivePathArg(arg)) {
      return false;
    }
    positionalIndex += 1;
  }

  return !expectScript && (hasExplicitScriptFlag || positionalIndex >= 1);
}

function isSafeAwkArgs(args: readonly string[]): boolean {
  let expectValueFlag = false;
  let sawProgram = false;

  const isSafeAwkProgram = (prog: string): boolean => {
    if (/\bsystem\s*\(/.test(prog)) return false;
    if (/\bgetline\b/.test(prog)) return false;
    if (/\bclose\s*\(/.test(prog)) return false;
    if (/>>/.test(prog)) return false;
    // Reject single `|` (pipe to external command) while preserving logical OR `||`.
    if (/(?<!\|)\|(?!\|)/.test(prog)) return false;
    // Reject output redirection after print/printf or into a string/path literal while preserving numeric comparisons like `$2 > 10`.
    if (/\bprintf?\b[^;}\n]*>/.test(prog)) return false;
    if (/>\s*["'/~]/.test(prog)) return false;
    return true;
  };

  for (const arg of args) {
    if (expectValueFlag) {
      expectValueFlag = false;
      continue;
    }
    if (arg === "-F" || arg === "-v") {
      expectValueFlag = true;
      continue;
    }
    if (arg.startsWith("-F") || arg.startsWith("-v")) {
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      // Reject `-f` (external script), `-i` (in-place/include), `-l`/`--load`, `-o`, `-E`, etc.
      return false;
    }
    if (!sawProgram) {
      if (!isSafeAwkProgram(arg)) return false;
      sawProgram = true;
    } else if (hasSensitivePathArg(arg)) {
      return false;
    }
  }
  return !expectValueFlag && sawProgram;
}

function isSafeCurlArgs(args: readonly string[]): boolean {
  const allowedBoolShort = new Set(["I", "s", "S", "L", "f", "v", "i", "4", "6", "G", "k", "g", "N"]);
  const allowedLongBool = new Set([
    "--head",
    "--silent",
    "--show-error",
    "--location",
    "--fail",
    "--verbose",
    "--include",
    "--ipv4",
    "--ipv6",
    "--http1.1",
    "--http2",
    "--get",
    "--no-progress-meter",
  ]);
  const allowedNumericLong = new Set(["--max-time", "--connect-timeout", "--retry", "--max-redirs"]);

  let urlCount = 0;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") continue;
    if (!arg.startsWith("-")) {
      if (!/^https?:\/\/\S+$/i.test(arg)) return false;
      urlCount += 1;
      continue;
    }
    if (allowedLongBool.has(arg)) continue;

    if (arg === "-X" || arg === "--request") {
      const method = args[i + 1]?.toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      i += 1;
      continue;
    }
    if (arg.startsWith("--request=")) {
      const method = arg.slice("--request=".length).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      continue;
    }
    if (arg.startsWith("-X") && arg.length > 2) {
      const method = arg.slice(2).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      continue;
    }

    if (arg === "-o" || arg === "--output") {
      if (args[i + 1] !== "/dev/null") return false;
      i += 1;
      continue;
    }
    if (arg.startsWith("--output=")) {
      if (arg.slice("--output=".length) !== "/dev/null") return false;
      continue;
    }

    if (arg === "-w" || arg === "--write-out") {
      const val = args[i + 1];
      if (!val || val.startsWith("@")) return false;
      i += 1;
      continue;
    }
    if (arg.startsWith("--write-out=")) {
      const val = arg.slice("--write-out=".length);
      if (!val || val.startsWith("@")) return false;
      continue;
    }

    if (arg === "-m" || allowedNumericLong.has(arg)) {
      const val = args[i + 1];
      if (!val || !/^\d+(?:\.\d+)?$/.test(val)) return false;
      i += 1;
      continue;
    }
    if (arg.startsWith("--max-time=") || arg.startsWith("--connect-timeout=")) {
      const val = arg.slice(arg.indexOf("=") + 1);
      if (!/^\d+(?:\.\d+)?$/.test(val)) return false;
      continue;
    }

    if (arg === "-A" || arg === "--user-agent") {
      const val = args[i + 1];
      if (!val || val.startsWith("@")) return false;
      i += 1;
      continue;
    }

    // Combined short flags like `-sS`, `-fsSL`, `-sSo /dev/null`, `-sSw "%{http_code}"`
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length >= 2) {
      const cluster = arg.slice(1);
      for (let j = 0; j < cluster.length; j += 1) {
        const flag = cluster[j]!;
        if (allowedBoolShort.has(flag)) continue;
        const remainder = cluster.slice(j + 1);
        if (flag === "o") {
          const target = remainder || args[i + 1];
          if (target !== "/dev/null") return false;
          if (!remainder) i += 1;
          break;
        }
        if (flag === "w") {
          const fmt = remainder || args[i + 1];
          if (!fmt || fmt.startsWith("@")) return false;
          if (!remainder) i += 1;
          break;
        }
        if (flag === "m") {
          const num = remainder || args[i + 1];
          if (!num || !/^\d+(?:\.\d+)?$/.test(num)) return false;
          if (!remainder) i += 1;
          break;
        }
        return false;
      }
      continue;
    }

    return false;
  }
  return urlCount >= 1;
}

function isSafeGitArgs(args: readonly string[]): boolean {
  let idx = 0;
  // Allow only strictly read-only global options (`-C <dir>`, `--no-pager`); reject `-c`, `--exec-path`, etc.
  while (idx < args.length) {
    const cur = args[idx]!;
    if (cur === "--version" || cur === "-v") {
      return args.length === 1;
    }
    if (cur === "--no-pager") {
      idx += 1;
      continue;
    }
    if (cur === "-C") {
      if (idx + 1 >= args.length || hasSensitivePathArg(args[idx + 1]!)) return false;
      idx += 2;
      continue;
    }
    if (cur.startsWith("-")) return false;
    break;
  }

  const sub = args[idx];
  if (!sub) return false;
  const rest = args.slice(idx + 1);

  if (sub === "status" || sub === "rev-parse") {
    return !rest.some((a) => hasSensitivePathArg(a));
  }
  if (sub === "log" || sub === "diff" || sub === "show") {
    for (const a of rest) {
      if (a === "--ext-diff" || a === "--output" || a.startsWith("--output=")) return false;
      if (hasSensitivePathArg(a)) return false;
    }
    return true;
  }
  if (sub === "branch") {
    let sawListMode = false;
    let expectFlagValue = false;
    for (const a of rest) {
      if (expectFlagValue) {
        expectFlagValue = false;
        continue;
      }
      if (
        a === "-d" || a === "-D" || a === "-m" || a === "-M" || a === "-c" || a === "-C"
        || a === "-f" || a === "-u" || a === "--delete" || a === "--move" || a === "--copy"
        || a === "--force" || a === "--set-upstream-to" || a.startsWith("--set-upstream-to=")
        || a === "--unset-upstream" || a === "--edit-description" || a === "--create-reflog"
      ) {
        return false;
      }
      if (a === "-l" || a === "--list") {
        sawListMode = true;
        continue;
      }
      if (a === "--contains" || a === "--no-contains" || a === "--merged" || a === "--no-merged" || a === "--sort" || a === "--format") {
        expectFlagValue = true;
        continue;
      }
      if (a.startsWith("-")) {
        if (a.startsWith("--")) {
          if (
            a === "--all" || a === "--remotes" || a === "--verbose" || a === "--show-current"
            || a === "--color" || a === "--no-color" || a === "--abbrev" || a === "--no-abbrev"
            || a.startsWith("--sort=") || a.startsWith("--format=") || a.startsWith("--contains=")
            || a.startsWith("--merged=") || a.startsWith("--no-merged=") || a.startsWith("--color=")
          ) {
            continue;
          }
          return false;
        }
        // Short flag bundle: only read-only listing letters (`a`, `r`, `v`, `l`, `q`).
        if (!/^-[arvlq]+$/.test(a)) return false;
        if (a.includes("l")) sawListMode = true;
        continue;
      }
      // Positional arg is only safe in explicit `-l` / `--list` filter mode; otherwise `git branch <name>` creates a branch!
      if (!sawListMode) return false;
    }
    return !expectFlagValue;
  }
  if (sub === "remote") {
    if (rest.length === 0) return true;
    if (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")) return true;
    if (rest.length === 2 && (rest[0] === "show" || rest[0] === "get-url") && /^[A-Za-z0-9._-]+$/.test(rest[1]!)) {
      return true;
    }
    return false;
  }
  if (sub === "tag") {
    if (rest.length === 0) return true;
    let sawList = false;
    for (const a of rest) {
      if (a === "-l" || a === "--list") {
        sawList = true;
        continue;
      }
      if (a === "-n" || /^-\d+$/.test(a) || a.startsWith("--sort=") || a === "--merged" || a === "--no-merged" || a === "--contains") {
        continue;
      }
      if (a.startsWith("-")) return false;
      if (!sawList) return false;
    }
    return sawList;
  }
  return false;
}

function isSafeReadOnlySegment(segment: ParsedShellSegment): boolean {
  const [rawCmd, ...args] = segment.tokens;
  if (!rawCmd) return false;
  // Reject inline env assignments (`FOO=bar cmd`) or untrusted relative/tmp binary paths.
  if (rawCmd.includes("=")) return false;
  const bin = extractTrustedBinaryName(rawCmd);
  if (!bin) return false;

  switch (bin) {
    // Strictly read-only macOS / POSIX diagnostics
    case "vm_stat":
      return args.every((a) => a === "-c" || /^\d+$/.test(a));
    case "df":
    case "du":
    case "iostat":
    case "ps":
    case "lsof":
    case "netstat":
    case "traceroute":
    case "traceroute6":
      return !args.some((a) => hasSensitivePathArg(a));
    case "uptime":
    case "whoami":
      return args.length === 0;
    case "pwd":
      return args.every((a) => a === "-L" || a === "-P");
    case "uname":
      return args.every((a) => /^-[asnrvmpio]+$/.test(a));
    case "sw_vers":
      return args.every((a) => ["-productName", "-productVersion", "-productVersionExtra", "-buildVersion"].includes(a));
    case "hostname":
      // Reject positional args since `hostname <new>` mutates hostname!
      return args.every((a) => a === "-s" || a === "-f" || a === "-d");
    case "id":
      return args.every((a) => /^-[ugGnPrapF]+$/.test(a) || /^[A-Za-z0-9._-]+$/.test(a));
    case "date": {
      let expectVal = false;
      for (const a of args) {
        if (expectVal) { expectVal = false; continue; }
        if (a === "-r") { expectVal = true; continue; }
        if (a === "-u" || a === "-R" || a === "-j" || a === "-I" || /^--iso-8601(?:=\w+)?$/.test(a) || /^-I\w*$/.test(a)) {
          continue;
        }
        if (a.startsWith("+")) continue;
        return false;
      }
      return !expectVal;
    }
    case "memory_pressure":
      // Reject `-l`, `-p`, `-S`, `-w`, or numeric pages which allocate memory / simulate pressure!
      return args.length === 0 || (args.length === 1 && args[0] === "-Q");
    case "top":
      // Require `-l` (macOS bounded logging sample mode) so `top` never hangs interactively.
      return args.some((a) => a === "-l" || /^-l\d+$/.test(a));
    case "sysctl":
      for (const a of args) {
        if (a.includes("=")) return false;
        if (a === "-w" || a === "-f" || a === "--write" || a === "--load") return false;
        if (a.startsWith("-") && !a.startsWith("--") && /[wf]/.test(a.slice(1))) return false;
      }
      return args.length >= 1;
    case "pmset":
      if (args.length < 1 || args.length > 2 || args[0] !== "-g") return false;
      return args.length === 1 || /^[a-zA-Z0-9_-]+$/.test(args[1]!);
    case "ifconfig": {
      let positionalCount = 0;
      for (const a of args) {
        if (IFCONFIG_MUTATING_WORDS.has(a.toLowerCase())) return false;
        if (a.startsWith("-")) {
          if (!/^-[aludvmLr]+$/.test(a)) return false;
          continue;
        }
        positionalCount += 1;
        if (positionalCount > 1) return false;
        if (!/^[A-Za-z][A-Za-z0-9._-]{0,31}$/.test(a)) return false;
      }
      return true;
    }
    case "scutil":
      if (args.length === 1 && (args[0] === "--nwi" || args[0] === "--dns" || args[0] === "--proxy")) return true;
      if (args.length === 2 && args[0] === "--get" && /^[A-Za-z0-9._-]+$/.test(args[1]!)) return true;
      return false;
    case "system_profiler":
      return !args.some((a) => hasSensitivePathArg(a));
    case "diskutil":
      if (args[0] === "list" || args[0] === "info") return !args.some((a) => hasSensitivePathArg(a));
      if (args[0] === "apfs" && args[1] === "list") return !args.some((a) => hasSensitivePathArg(a));
      return false;
    case "launchctl":
      return args.length >= 1 && args.length <= 2 && args[0] === "list"
        && (args.length === 1 || /^[A-Za-z0-9._-]+$/.test(args[1]!));
    case "defaults":
      return args.length >= 1 && args[0] === "read" && !args.some((a) => hasSensitivePathArg(a));
    case "networksetup":
      return args.length >= 1
        && /^-(?:list|get)[a-zA-Z]+$/.test(args[0]!)
        && args.slice(1).every((a) => !a.startsWith("-") && !hasSensitivePathArg(a));
    case "which":
    case "type":
      return args.length >= 1 && args.every((a) => a === "-a" || a === "-s" || a === "-p" || a === "-t" || /^[A-Za-z0-9._/-]+$/.test(a));
    case "file":
    case "stat":
    case "wc":
      return !args.some((a) => a === "--files0-from" || a.startsWith("--files0-from=") || hasSensitivePathArg(a));
    case "ls":
      return !args.some((a) => hasSensitivePathArg(a));
    case "cat":
    case "head":
      return args.every((a) => a.startsWith("-") || (!hasSensitivePathArg(a) && !hasGlobMeta(a)));
    case "tail":
      for (const a of args) {
        if (a === "-f" || a === "-F" || a === "--follow" || a.startsWith("--follow=")) return false;
        if (a.startsWith("-") && !a.startsWith("--") && /[fF]/.test(a.slice(1))) return false;
        if (!a.startsWith("-") && (hasSensitivePathArg(a) || hasGlobMeta(a))) return false;
      }
      return true;
    case "grep":
    case "egrep":
    case "fgrep":
    case "rg":
      for (const a of args) {
        if (a === "--pre" || a.startsWith("--pre=") || a === "--pre-glob" || a.startsWith("--pre-glob=")) return false;
        if (!a.startsWith("-") && hasSensitiveSearchTargetArg(a)) return false;
      }
      return true;
    case "awk":
      return isSafeAwkArgs(args);
    case "sed":
      return isSafeSedArgs(args);
    case "sort":
      for (const a of args) {
        if (
          a === "-o" || a.startsWith("-o") || a === "--output" || a.startsWith("--output=")
          || a === "--compress-program" || a.startsWith("--compress-program=")
        ) {
          return false;
        }
        if (!a.startsWith("-") && hasSensitivePathArg(a)) return false;
      }
      return true;
    case "uniq": {
      // `uniq input output` overwrites `output`; permit at most 1 non-flag file argument!
      let files = 0;
      let expectVal = false;
      for (const a of args) {
        if (expectVal) { expectVal = false; continue; }
        if (a === "-f" || a === "-s" || a === "-w") { expectVal = true; continue; }
        if (a.startsWith("-")) continue;
        if (hasSensitivePathArg(a)) return false;
        files += 1;
        if (files > 1) return false;
      }
      return !expectVal;
    }
    case "cut":
    case "tr":
      return !args.some((a) => !a.startsWith("-") && hasSensitivePathArg(a));
    case "find":
      for (const a of args) {
        const lower = a.toLowerCase();
        if (
          lower === "-delete" || lower === "-exec" || lower === "-execdir"
          || lower === "-ok" || lower === "-okdir"
          || lower === "-fls" || lower === "-fprint" || lower === "-fprint0" || lower === "-fprintf"
        ) {
          return false;
        }
        if (!a.startsWith("-") && hasSensitivePathArg(a)) return false;
      }
      return true;
    case "ping":
    case "ping6": {
      let targetCount = 0;
      let expectVal = false;
      const valFlags = new Set(["-c", "-t", "-W", "-i", "-s", "-S", "-I", "-m", "-p", "-z", "-g", "-G", "-h", "-l", "-T", "-b"]);
      for (const a of args) {
        if (expectVal) { expectVal = false; continue; }
        if (a === "-f" || a === "-A" || (a.startsWith("-") && !a.startsWith("--") && /[fA]/.test(a.slice(1)))) {
          return false;
        }
        if (valFlags.has(a)) { expectVal = true; continue; }
        if (a.startsWith("-")) continue;
        targetCount += 1;
      }
      return !expectVal && targetCount >= 1;
    }
    case "dig":
    case "host":
    case "nslookup":
      return args.length >= 1 && !args.some((a) => hasSensitivePathArg(a));
    case "curl":
      return isSafeCurlArgs(args);
    case "git":
      return isSafeGitArgs(args);
    // Strict version / read-only tooling inspection
    case "node":
    case "bun":
      return args.length === 1 && (args[0] === "--version" || args[0] === "-v");
    case "python":
    case "python3":
      return args.length === 1 && (args[0] === "--version" || args[0] === "-V");
    case "swift":
      return args.length === 1 && args[0] === "--version";
    case "rustc":
    case "cargo":
    case "npm":
    case "pnpm":
    case "uv":
      return args.length === 1 && (args[0] === "--version" || args[0] === "-V" || args[0] === "-v");
    case "go":
      return args.length === 1 && args[0] === "version";
    case "xcodebuild":
      return args.length === 1 && args[0] === "-version";
    case "docker":
      if (args.length === 1 && (args[0] === "--version" || args[0] === "-v" || args[0] === "version")) return true;
      if (args[0] === "info" || args[0] === "ps") return !args.some((a) => hasSensitivePathArg(a));
      return false;
    case "brew":
      if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) return true;
      if (args[0] === "list" || args[0] === "info" || args[0] === "outdated" || args[0] === "--prefix") {
        return !args.some((a) => hasSensitivePathArg(a));
      }
      return false;
    default:
      return false;
  }
}

/**
 * Strict, conservative, auditable classifier for read-only diagnostic shell commands.
 * Returns `true` ONLY when every chained/piped segment is provably read-only and free of
 * shell injection, redirections, command substitutions, secret-file access, or mutating flags.
 */
export function isSafeReadOnlyShellCommand(command: string): boolean {
  const segments = parseSafeShellPipeline(command);
  if (!segments) return false;
  return segments.every((seg) => isSafeReadOnlySegment(seg));
}

function serializeArgvForInspection(parts: readonly string[]): string | null {
  const serialized: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string") return null;
    if (/[\r\n\0`]/.test(part)) return null;
    if (part === "") {
      serialized.push("''");
    } else if (/^[A-Za-z0-9._/:=@%+,-]+$/.test(part)) {
      serialized.push(part);
    } else if (!part.includes("'")) {
      serialized.push(`'${part}'`);
    } else {
      return null;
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

function isShellPermissionRequest(req: AcpPermissionRequest): { isShell: boolean; toolKind: string; toolName: string } {
  const toolKind = (req.toolCall?.kind || "execute").trim().toLowerCase();
  const toolName = (req.toolCall?.name || "").trim().toLowerCase();
  const isShell = SHELL_TOOL_KINDS.has(toolKind) || (toolKind === "other" && SHELL_TOOL_NAMES.has(toolName));
  return { isShell, toolKind, toolName };
}

function hasSecretTargetInReadRequest(req: AcpPermissionRequest): boolean {
  for (const loc of req.toolCall?.locations ?? []) {
    if (typeof loc.path === "string" && isHighConfidenceSecretFilePath(loc.path)) return true;
  }
  const rawInput = req.toolCall?.rawInput;
  if (rawInput && typeof rawInput === "object") {
    for (const key of RAW_INPUT_PATH_KEYS) {
      const val = rawInput[key];
      if (typeof val === "string" && isHighConfidenceSecretFilePath(val)) return true;
    }
  }
  const title = req.toolCall?.title || req.title;
  if (typeof title === "string" && isHighConfidenceSecretFilePath(title)) return true;
  return false;
}

const SAFE_TEST_ENV_ASSIGNMENTS: Readonly<Record<string, RegExp>> = {
  ASSISTANT_DISABLE_KEYCHAIN: /^(?:1|true)$/i,
  ASSISTANT_HOST: /^(?:127\.0\.0\.1|localhost|::1)$/i,
  ASSISTANT_PORT: /^[0-9]{1,5}$/,
  NO_PROXY: /^[a-zA-Z0-9._:,*-]+$/,
  no_proxy: /^[a-zA-Z0-9._:,*-]+$/,
  NO_COLOR: /^(?:1|true)$/i,
  CI: /^(?:1|true)$/i,
  NODE_ENV: /^test$/i,
  BUN_ENV: /^test$/i,
  BUN_TEST_TIMEOUT: /^[0-9]{1,7}$/,
  FORCE_COLOR: /^(?:0|1)$/i,
  TZ: /^[A-Za-z0-9/_+-]{1,64}$/,
  LANG: /^[A-Za-z0-9._-]{1,48}$/,
  LC_ALL: /^[A-Za-z0-9._-]{1,48}$/,
  LC_CTYPE: /^[A-Za-z0-9._-]{1,48}$/,
  TERM: /^[A-Za-z0-9._-]{1,48}$/,
  DEBUG: /^[A-Za-z0-9._,:/*-]{0,128}$/,
  LOG_LEVEL: /^(?:trace|debug|info|warn|error|silent)$/i,
  MORI_APPS_DIR: /^(?:none|[A-Za-z0-9._/-]{1,240})$/,
};

function isSafeLeadingTestEnvAssignment(token: string): boolean {
  const eqIdx = token.indexOf("=");
  if (eqIdx <= 0) return false;
  const key = token.slice(0, eqIdx);
  const val = token.slice(eqIdx + 1);
  if (val.includes("..")) return false;
  const re = SAFE_TEST_ENV_ASSIGNMENTS[key];
  return Boolean(re && re.test(val));
}

function stripLeadingSafeTestEnvAssignments(tokens: readonly string[]): {
  envAssignments: string[];
  rest: string[];
} {
  let idx = 0;
  while (idx < tokens.length && isSafeLeadingTestEnvAssignment(tokens[idx]!)) {
    idx += 1;
  }
  return {
    envAssignments: tokens.slice(0, idx),
    rest: tokens.slice(idx),
  };
}

function computeSegmentFamilyKey(segment: ParsedShellSegment): string | null {
  const { rest } = stripLeadingSafeTestEnvAssignments(segment.tokens);
  const [rawCmd, ...args] = rest;
  if (!rawCmd || rawCmd.includes("=")) return null;
  const bin = extractTrustedBinaryName(rawCmd);
  if (!bin) return null;
  const lowerBin = bin.toLowerCase();
  if (NON_GENERALIZABLE_BINARIES.has(lowerBin)) return null;

  if (INLINE_CODE_INTERPRETERS.has(lowerBin)) {
    const hasInlineCodeFlag = args.some((a) =>
      a === "-c" || a === "-e" || a === "--eval" || a === "-p" || a === "-r"
      || (a.startsWith("-") && !a.startsWith("--") && /[ce]/.test(a.slice(1))),
    );
    if (hasInlineCodeFlag) return null;
  }

  if (MULTI_SUBCOMMAND_BINARIES.has(lowerBin)) {
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx]!;
      if (lowerBin === "git" && a === "-C") {
        idx += 2;
        continue;
      }
      if (lowerBin === "git" && a === "-c") return null;
      if (a.startsWith("-")) {
        idx += 1;
        continue;
      }
      if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(a)) {
        return `execute:${lowerBin}:${a.toLowerCase()}`;
      }
      return null;
    }
    return null;
  }

  return `execute:${lowerBin}`;
}

/**
 * Computes a conservative per-work-session permission family key (`(toolKind, commandBase)` or
 * `(toolKind, toolName)`) for "Allow Similar" memory. Returns `null` when a request cannot be
 * safely generalized (e.g. shell redirections/substitutions, meta-shells, multi-mutation chains,
 * or sensitive secret file reads).
 */
export function computeAcpPermissionFamilyKey(req: AcpPermissionRequest): string | null {
  const { isShell, toolKind, toolName } = isShellPermissionRequest(req);
  if (toolKind === "read" || toolKind === "search") {
    // Only reaches manual approval when targeting a high-confidence secret file; never generalize.
    return null;
  }
  if (isShell) {
    const cmd = extractAcpPermissionCommand(req);
    if (!cmd) return null;
    const segments = parseSafeShellPipeline(cmd);
    if (!segments) return null;
    const nonReadOnlyKeys = new Set<string>();
    for (const seg of segments) {
      if (isSafeReadOnlySegment(seg)) continue;
      const key = computeSegmentFamilyKey(seg);
      if (!key) return null;
      nonReadOnlyKeys.add(key);
    }
    if (nonReadOnlyKeys.size !== 1) return null;
    return Array.from(nonReadOnlyKeys)[0]!;
  }
  const safeName = toolName.replace(/[^a-z0-9._-]/g, "") || "default";
  return `${toolKind}:${safeName}`;
}

function isCommandAllowedBySessionKeys(command: string | null, allowedKeys: ReadonlySet<string>): boolean {
  if (!command || allowedKeys.size === 0) return false;
  const segments = parseSafeShellPipeline(command);
  if (!segments) return false;
  return segments.every((seg) => {
    if (isSafeReadOnlySegment(seg)) return true;
    const key = computeSegmentFamilyKey(seg);
    return key !== null && allowedKeys.has(key);
  });
}

function evaluateAcpAutoApprovePolicy(req: AcpPermissionRequest): {
  autoApproved: boolean;
  extractedCommand: string | null;
  isShell: boolean;
  toolKind: string;
} {
  const { isShell, toolKind } = isShellPermissionRequest(req);
  if (toolKind === "read" || toolKind === "search" || toolKind === "think") {
    return {
      autoApproved: !hasSecretTargetInReadRequest(req),
      extractedCommand: null,
      isShell: false,
      toolKind,
    };
  }
  if (isShell) {
    const extractedCommand = extractAcpPermissionCommand(req);
    return {
      autoApproved: extractedCommand !== null && isSafeReadOnlyShellCommand(extractedCommand),
      extractedCommand,
      isShell: true,
      toolKind,
    };
  }
  return { autoApproved: false, extractedCommand: null, isShell: false, toolKind };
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
const DELETE_TOOL_KINDS = new Set(["delete", "remove"]);
const DELETE_TOOL_NAME_RE = /(?:^|[_-])(?:delete|remove|rm|unlink|purge|destroy|drop|erase)(?:$|[_-])/i;

const SAFE_DEV_SCRIPT_RE = /^(?:test|verify|lint|typecheck|check|build|compile|format|fmt|dev|preview|start|clean:build)(?:[:._-][a-z0-9._-]+)?$/i;
const SAFE_VERIFY_SCRIPT_RE = /^(?:\.\/)?(?:assistant\/)?scripts\/verify\.ts$/;
const SAFE_DEV_TOOL_BINS = new Set(["tsc", "eslint", "prettier", "biome", "oxlint", "vitest", "jest", "pytest", "mypy", "ruff"]);

const HARD_RED_LINE_SHELL_BINS = new Set([
  "rm", "rmdir", "unlink", "srm", "shred", "dd", "mkfs", "fdisk", "truncate",
  "sudo", "su", "doas", "pkexec", "shutdown", "reboot", "halt", "poweroff",
  "chmod", "chown", "kill", "killall", "pkill",
  "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "eval", "exec", "osascript",
]);

function extractRequestPaths(req: AcpPermissionRequest): string[] {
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

/**
 * Strips ONLY strictly harmless stderr/dev-null redirections (`2>&1`, `2>/dev/null`, `>/dev/null`, `1>/dev/null`)
 * outside quotes so balanced dev/diagnostic commands like `bun test 2>&1 | tail -n 20` parse cleanly,
 * while leaving all other redirections intact to be rejected by `parseSafeShellPipeline`.
 */
function stripHarmlessDevNullRedirects(command: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i += 1;
        out += command[i]!;
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    const rest = command.slice(i);
    const match = /^(?:2>&1|[12]?>\s*\/dev\/null)(?=$|[\s;|&])/.exec(rest);
    if (match && (i === 0 || /[\s;|&]/.test(command[i - 1]!))) {
      i += match[0].length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.trim();
}

function isSafeBalancedDevSegment(segment: ParsedShellSegment): boolean {
  const { rest } = stripLeadingSafeTestEnvAssignments(segment.tokens);
  const [rawCmd, ...args] = rest;
  if (!rawCmd || rawCmd.includes("=")) return false;
  const bin = extractTrustedBinaryName(rawCmd);
  if (!bin) return false;
  if (args.some((a) => hasSensitivePathArg(a))) return false;
  const lowerBin = bin.toLowerCase();

  switch (lowerBin) {
    case "bun": {
      if (args[0] === "test") return true;
      if (args[0] === "run" && args[1] && (SAFE_DEV_SCRIPT_RE.test(args[1]) || SAFE_VERIFY_SCRIPT_RE.test(args[1]))) return true;
      if (args[0] && SAFE_VERIFY_SCRIPT_RE.test(args[0]) && args.slice(1).every((a) => /^--only=(?:typecheck|lint|test|swift)$/.test(a))) return true;
      if ((args[0] === "x" || args[0] === "--bun") && args[1] && SAFE_DEV_TOOL_BINS.has(args[1].toLowerCase())) return true;
      return false;
    }
    case "bunx":
    case "npx": {
      const tool = args.find((a) => !a.startsWith("-"));
      return Boolean(tool && SAFE_DEV_TOOL_BINS.has(tool.toLowerCase()));
    }
    case "npm":
    case "pnpm":
    case "yarn": {
      if (args[0] === "test" || args[0] === "t") return true;
      if (args[0] === "run" && args[1] && SAFE_DEV_SCRIPT_RE.test(args[1])) return true;
      if (lowerBin === "yarn" && args[0] && SAFE_DEV_SCRIPT_RE.test(args[0])) return true;
      if (args[0] === "exec" && args[1] && SAFE_DEV_TOOL_BINS.has(args[1].toLowerCase())) return true;
      return false;
    }
    case "tsc":
    case "eslint":
    case "prettier":
    case "biome":
    case "oxlint":
    case "vitest":
    case "jest":
    case "pytest":
    case "mypy":
      return true;
    case "ruff":
      return args[0] === "check" || args[0] === "format" || args[0] === "version";
    case "cargo":
      return ["test", "check", "clippy", "build", "fmt", "doc"].includes(args[0] ?? "");
    case "go":
      return ["test", "vet", "build", "fmt"].includes(args[0] ?? "");
    case "cd":
      return args.length === 1 && !args[0]!.startsWith("-") && !hasSensitivePathArg(args[0]!);
    case "swift":
      return args[0] === "build"
        || args[0] === "test"
        || (args[0] === "package" && ["resolve", "describe", "dump-package", "show-dependencies"].includes(args[1] ?? ""));
    case "xcodebuild":
      return args.some((a) => ["build", "test", "build-for-testing", "-list", "-showBuildSettings"].includes(a))
        && !args.includes("archive");
    case "uv":
      return args[0] === "run" && Boolean(args[1] && SAFE_DEV_TOOL_BINS.has(args[1].toLowerCase()));
    case "python3":
    case "python":
      return args[0] === "-m" && Boolean(args[1] && ["pytest", "unittest", "mypy", "ruff", "compileall"].includes(args[1].toLowerCase()));
    case "git": {
      // Allow strictly local, reversible repo state operations (`add`, `commit`, `stash push/list`, `switch -c`).
      // NEVER allow `git -c` config injection, `push`, `reset`, `clean`, `branch -D`, `checkout --`, or `restore`.
      let i = 0;
      while (i < args.length && args[i]!.startsWith("-")) {
        const flag = args[i]!;
        if (flag === "-C") { i += 2; continue; }
        if (flag === "--no-pager") { i += 1; continue; }
        return false;
      }
      const sub = args[i];
      const rest = args.slice(i + 1);
      if (sub === "add" || sub === "commit") return true;
      if (sub === "stash") return rest.length === 0 || ["push", "list", "show", "save"].includes(rest[0]!);
      if (sub === "switch" && (rest[0] === "-c" || rest[0] === "--create")) return rest.length >= 2;
      if (sub === "checkout" && rest[0] === "-b") return rest.length >= 2;
      return false;
    }
    default:
      return false;
  }
}

/**
 * Classifies safe, reversible local dev/build/test/diagnostic commands permitted automatically under `balanced` mode.
 * Kept strictly separate from `isSafeReadOnlyShellCommand` so read-only unit invariants stay untouched.
 */
export function isSafeBalancedDevShellCommand(command: string): boolean {
  const cleaned = stripHarmlessDevNullRedirects(command);
  const segments = parseSafeShellPipeline(cleaned);
  if (!segments) return false;
  return segments.every((seg) => isSafeReadOnlySegment(seg) || isSafeBalancedDevSegment(seg));
}

/**
 * Detects hard red-line destructive, remote-mutating, credential-touching, or privilege-escalating shell commands
 * that MUST NEVER be auto-approved under `balanced` or `autonomous` trust profiles.
 */
export function isHardRedLineAcpShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return true;
  if (/[`]|\$\(/.test(trimmed)) return true;
  const cleaned = stripHarmlessDevNullRedirects(trimmed);
  const segments = parseSafeShellPipeline(cleaned);
  if (!segments) {
    // Unparseable shell constructs (redirections to files, subshells, multiline, control chars) stay non-auto-approvable.
    return true;
  }
  for (const seg of segments) {
    const { rest } = stripLeadingSafeTestEnvAssignments(seg.tokens);
    const [rawCmd, ...args] = rest;
    if (!rawCmd) return true;
    const bin = extractTrustedBinaryName(rawCmd);
    if (!bin) return true;
    const lowerBin = bin.toLowerCase();
    if (HARD_RED_LINE_SHELL_BINS.has(lowerBin)) return true;
    if (args.some((a) => hasSensitivePathArg(a))) return true;
    if (lowerBin === "find" && args.some((a) => ["-delete", "-exec", "-execdir", "-ok", "-okdir"].includes(a.toLowerCase()))) return true;
    if (lowerBin === "git") {
      let gitIdx = 0;
      while (gitIdx < args.length && args[gitIdx]!.startsWith("-")) {
        const flag = args[gitIdx]!;
        if (flag === "-c") return true;
        if (flag === "-C") { gitIdx += 2; continue; }
        gitIdx += 1;
      }
      const sub = (args[gitIdx] ?? "").toLowerCase();
      const rest = args.slice(gitIdx + 1);
      if (["push", "reset", "clean", "rebase", "restore", "filter-branch"].includes(sub)) return true;
      if (sub === "branch" && rest.some((a) => a === "-D" || a === "-d" || a === "--delete")) return true;
      if (sub === "checkout" && !rest.includes("-b")) return true;
    }
    if ((lowerBin === "npm" || lowerBin === "pnpm" || lowerBin === "yarn" || lowerBin === "bun") && args.includes("publish")) return true;
    if (lowerBin === "diskutil" && args.some((a) => /^erase|^partition|^zero/i.test(a))) return true;
    if (lowerBin === "launchctl" && args.some((a) => ["unload", "bootout", "remove", "kill", "disable"].includes(a.toLowerCase()))) return true;
    if (lowerBin === "docker" && args.some((a) => ["rm", "rmi", "prune", "kill"].includes(a.toLowerCase()))) return true;
    if (lowerBin === "kubectl" && args.some((a) => ["delete", "apply", "patch", "exec"].includes(a.toLowerCase()))) return true;
    if (lowerBin === "gh" && args.some((a) => ["delete", "merge", "auth"].includes(a.toLowerCase()))) return true;
    if (lowerBin === "security" && args.some((a) => /delete|add|dump|unlock|set-|find-generic-password|find-internet-password|find-key|find-certificate|export|import|show-keychain/i.test(a))) return true;
    if (lowerBin === "curl" && !isSafeCurlArgs(args)) return true;
    if (INLINE_CODE_INTERPRETERS.has(lowerBin) && args.some((a) => a === "-c" || a === "-e" || a === "--eval")) return true;
  }
  return false;
}

/**
 * Classifies an ACP shell command into 3 distinct tiers:
 * - `parsed_clean`: cleanly parsed single-line pipeline with no hard red-line commands/paths;
 * - `unknown_syntax`: complex shell syntax (heredocs, redirects, loops, `$(...)`, multiline scripts)
 *   containing NO explicit destructive/privileged/secret-path red-line indicators;
 * - `hard_red_line`: explicit destructive, remote-mutating, privileged, or secret-touching command.
 *
 * Verified isolated boundaries (e.g. isolated git worktree + negotiated mode) may auto-approve
 * `unknown_syntax` without ever weakening `hard_red_line` protection, while un-isolated host
 * execution continues gating `unknown_syntax`.
 */
export function classifyAcpShellRisk(command: string): AcpShellRiskVerdict {
  const trimmed = command.trim();
  if (!trimmed) return { level: "hard_red_line", reason: "empty_command" };
  const cleaned = stripHarmlessDevNullRedirects(trimmed);
  const segments = parseSafeShellPipeline(cleaned);
  if (!segments) {
    return classifyUnparsedAcpShellRisk(trimmed);
  }
  return isHardRedLineAcpShellCommand(trimmed)
    ? { level: "hard_red_line", reason: "parsed_hard_red_line" }
    : { level: "parsed_clean" };
}

function isTempOrInsideCwd(rawPath: string, execCwd: string): boolean {
  // Reject unexpanded shell variables or command substitutions in redirection/file paths.
  if (rawPath.includes("$") || rawPath.includes("`")) return false;
  return isPathInsideBaseDir(rawPath, execCwd)
    || isPathInsideBaseDir(rawPath, "/tmp")
    || isPathInsideBaseDir(rawPath, "/private/tmp");
}

function canonicalizeFingerprintValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (depth >= 6) return String(value);
  if (Array.isArray(value)) return value.map((item) => canonicalizeFingerprintValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = canonicalizeFingerprintValue((value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

function computeAcpExactActionFingerprint(params: {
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

function isDeleteAcpRequest(req: AcpPermissionRequest, toolKind: string, toolName: string): boolean {
  if (DELETE_TOOL_KINDS.has(toolKind)) return true;
  if (DELETE_TOOL_NAME_RE.test(toolName)) return true;
  return false;
}

function isEditAcpRequest(toolKind: string, toolName: string): boolean {
  return EDIT_TOOL_KINDS.has(toolKind) || (toolKind === "other" && EDIT_TOOL_NAMES.has(toolName));
}

function isBalancedSafeEditRequest(req: AcpPermissionRequest, cwd: string, worktreeIsolated: boolean): boolean {
  if (hasSecretTargetInReadRequest(req)) return false;
  const paths = extractRequestPaths(req);
  if (paths.length === 0) return worktreeIsolated;
  return paths.every((p) => isPathInsideBaseDir(p, cwd));
}

const MAX_ACP_RESULT_PREVIEW_CHARS = 800;

/**
 * Redacts credentials/secrets and bounds text previews persisted for ACP tool execution details.
 * Defense-in-depth: runs regex scrubbers first, then verifies via kernel `classifyLocalSensitivity`.
 */
export function redactAcpPreviewText(raw: string, maxChars = MAX_ACP_RESULT_PREVIEW_CHARS): string {
  let text = raw.replace(/\r\n/g, "\n").trim();
  if (!text) return "";

  text = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]")
    .replace(/\bAIza[0-9A-Za-z_-]{25,}\b/g, "[REDACTED_KEY]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_KEY]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi, "$1[REDACTED]")
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer[_-]?token|assistant[_-]?api[_-]?token|bark[_-]?key|secret[_-]?key|client[_-]?secret|password|passwd|passcode|token|secret)\b\s*[:=]\s*["']?)([^\s"',;}\n]{6,})(["']?)/gi,
      "$1[REDACTED]$3",
    );

  if (classifyLocalSensitivity(text).level === "secret") {
    return "[已脱敏：检测到疑似敏感凭证，已隐藏输出预览]";
  }

  if (text.length > maxChars) {
    return `${text.slice(0, Math.max(16, maxChars - 3)).trimEnd()}...`;
  }
  return text;
}

function normalizeAcpToolStatus(rawStatus: string | undefined, prevStatus: ToolExecutionStatus | undefined): ToolExecutionStatus {
  const s = (rawStatus ?? "").trim().toLowerCase();
  if (s === "failed" || s === "error") return "failed";
  if (s === "rejected" || s === "denied" || s === "cancelled" || s === "canceled") return "rejected";
  if (s === "completed" || s === "done" || s === "succeeded" || s === "success" || s === "ok") return "completed";
  if (s === "awaiting_approval" || s === "waiting") return "awaiting_approval";
  if (s === "pending" || s === "running" || s === "in_progress" || s === "started" || s === "queued") {
    if (prevStatus === "completed" || prevStatus === "failed" || prevStatus === "rejected") return prevStatus;
    return "pending";
  }
  return prevStatus ?? "pending";
}

function statusToExecutionState(status: ToolExecutionStatus): ExecutionState {
  if (status === "completed") return "succeeded";
  if (status === "failed") return "failed";
  if (status === "rejected") return "cancelled";
  if (status === "unknown") return "unknown";
  if (status === "pending") return "dispatching";
  return "not_started";
}

function extractAcpResultPreview(u: AcpSessionUpdatePayload): string | null {
  let rawText = "";
  if (typeof u.rawOutput === "string") {
    rawText = u.rawOutput;
  } else if (u.rawOutput && typeof u.rawOutput === "object" && !Array.isArray(u.rawOutput)) {
    const obj = u.rawOutput as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ["stdout", "output", "text", "result", "message"] as const) {
      if (typeof obj[key] === "string" && obj[key].trim()) parts.push(obj[key].trim());
    }
    if (typeof obj.stderr === "string" && obj.stderr.trim()) {
      parts.push(parts.length > 0 ? `[stderr] ${obj.stderr.trim()}` : obj.stderr.trim());
    }
    rawText = parts.length > 0 ? parts.join("\n") : JSON.stringify(obj);
  } else if (u.rawOutput !== undefined && u.rawOutput !== null) {
    rawText = String(u.rawOutput);
  }

  if (!rawText.trim() && u.content) {
    if (!Array.isArray(u.content)) {
      if (typeof u.content.text === "string") rawText = u.content.text;
    } else {
      const blocks: string[] = [];
      for (const b of u.content) {
        if (!b || typeof b !== "object") continue;
        if (typeof b.text === "string" && b.text.trim()) {
          blocks.push(b.text.trim());
        } else if (b.content && typeof b.content.text === "string" && b.content.text.trim()) {
          blocks.push(b.content.text.trim());
        } else if (b.type === "diff" && typeof b.path === "string" && b.path.trim()) {
          blocks.push(`diff: ${b.path.trim()}`);
        }
      }
      rawText = blocks.join("\n");
    }
  }

  const preview = redactAcpPreviewText(rawText, MAX_ACP_RESULT_PREVIEW_CHARS);
  return preview || null;
}

function sanitizeRawInputObject(rawInput: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return {};
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(rawInput)) {
    if (count >= 12) break;
    if (v === undefined || v === null) continue;
    if (typeof v === "string") {
      out[k] = redactAcpPreviewText(v, 300);
      count += 1;
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
      count += 1;
    } else if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean")) {
      out[k] = v.slice(0, 8).map((x) => (typeof x === "string" ? redactAcpPreviewText(x, 120) : x));
      count += 1;
    }
  }
  return out;
}

function buildStructuredAcpToolArgs(
  u: AcpSessionUpdatePayload,
  prevArgs: Record<string, unknown> | undefined,
  hint: AcpToolCallInfo | undefined,
): { args: Record<string, unknown>; extractedCommand: string | null; toolKind: string } {
  const args: Record<string, unknown> = {
    ...(prevArgs ?? {}),
    ...sanitizeRawInputObject(hint?.rawInput),
    ...sanitizeRawInputObject(u.rawInput),
  };

  const prevKind = typeof prevArgs?.kind === "string" ? prevArgs.kind : "";
  const toolKind = (u.kind || hint?.kind || prevKind || "other").trim().toLowerCase();
  const toolName = (u.name || hint?.name || "").trim().toLowerCase();
  const rawTitle = (u.title || hint?.title || u.name || hint?.name || (typeof prevArgs?.title === "string" ? prevArgs.title : "")).trim();

  const syntheticReq: AcpPermissionRequest = {
    requestId: u.toolCallId ?? "update",
    sessionId: "",
    title: rawTitle || undefined,
    toolCall: {
      toolCallId: u.toolCallId,
      title: u.title || hint?.title,
      name: u.name || hint?.name,
      kind: toolKind,
      rawInput: u.rawInput ?? hint?.rawInput,
      locations: u.locations ?? hint?.locations,
    },
    options: [],
  };

  const hasRawCommandKey = Boolean(
    (u.rawInput && RAW_INPUT_COMMAND_KEYS.some((k) => k in u.rawInput!))
    || (hint?.rawInput && RAW_INPUT_COMMAND_KEYS.some((k) => k in hint.rawInput!)),
  );
  const isShellLike = SHELL_TOOL_KINDS.has(toolKind) || SHELL_TOOL_NAMES.has(toolName);
  let extractedCommand: string | null = null;
  if (hasRawCommandKey || isShellLike) {
    extractedCommand = extractAcpPermissionCommand(syntheticReq);
  }
  if (!extractedCommand && typeof prevArgs?.command === "string" && prevArgs.command.trim()) {
    extractedCommand = prevArgs.command.trim();
  }

  const pathSet = new Set<string>();
  const addPath = (val: unknown): void => {
    if (typeof val === "string" && val.trim()) {
      const cleaned = redactAcpPreviewText(val.trim(), 240);
      if (cleaned) pathSet.add(cleaned);
    }
  };
  if (Array.isArray(prevArgs?.paths)) for (const p of prevArgs.paths) addPath(p);
  addPath(prevArgs?.path);
  for (const loc of hint?.locations ?? []) addPath(loc?.path);
  for (const loc of u.locations ?? []) addPath(loc?.path);
  if (Array.isArray(u.content)) {
    for (const block of u.content) {
      if (block?.type === "diff") addPath(block.path);
    }
  }
  for (const inputObj of [hint?.rawInput, u.rawInput]) {
    if (!inputObj || typeof inputObj !== "object") continue;
    for (const key of [...RAW_INPUT_PATH_KEYS, "file", "filename"]) {
      addPath(inputObj[key]);
    }
    if (typeof inputObj.url === "string" && inputObj.url.trim()) {
      args.url = redactAcpPreviewText(inputObj.url.trim(), 300);
    } else if (typeof inputObj.Url === "string" && inputObj.Url.trim()) {
      args.url = redactAcpPreviewText(inputObj.Url.trim(), 300);
    }
    for (const qKey of ["query", "Query", "pattern", "Pattern"] as const) {
      if (typeof inputObj[qKey] === "string" && inputObj[qKey].trim()) {
        args.query = redactAcpPreviewText(inputObj[qKey].trim(), 240);
        break;
      }
    }
  }

  const paths = Array.from(pathSet).slice(0, 8);
  if (paths.length > 0) {
    args.paths = paths;
    args.path = paths[0]!;
  }
  if (extractedCommand) {
    args.command = redactAcpPreviewText(extractedCommand, 400);
  }
  if (rawTitle) {
    args.title = redactAcpPreviewText(rawTitle, 200);
  }
  if (toolKind) {
    args.kind = toolKind;
  }

  return { args, extractedCommand, toolKind };
}

const EFFORT_TO_THOUGHT_LEVEL: Record<Exclude<AcpEffortLevel, "">, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

function normalizeUsage(raw?: AcpUsageMetrics): ExternalExecutorUsage | undefined {
  if (!raw) return undefined;
  return {
    inputTokens: Number(raw.inputTokens ?? 0),
    outputTokens: Number(raw.outputTokens ?? 0),
    thinkingTokens: Number(raw.thinkingTokens ?? 0),
    cacheReadTokens: Number(raw.cacheReadTokens ?? 0),
    totalTokens: Number(raw.totalTokens ?? 0),
  };
}

function choosePermissionResponse(
  options: readonly AcpPermissionOption[],
  decision: "approved" | "rejected" | "cancelled",
  preferredOptionId?: string,
  preferAllowAlways = false,
  disallowAllowAlways = false,
): AcpPermissionResponse {
  if (decision === "cancelled") {
    return { outcome: { outcome: "cancelled" } };
  }
  if (preferredOptionId && options.some((o) => o.optionId === preferredOptionId)) {
    const explicit = options.find((o) => o.optionId === preferredOptionId)!;
    // B10-a: Explicit optionId MUST strictly satisfy kind safety (never select `unknown` or escalate).
    const explicitAllowed = decision === "approved"
      ? (disallowAllowAlways
          ? explicit.kind === "allow_once"
          : (explicit.kind === "allow_once" || explicit.kind === "allow_always"))
      : (explicit.kind === "reject_once" || explicit.kind === "reject_always");
    if (explicitAllowed) {
      return { outcome: { outcome: "selected", optionId: preferredOptionId } };
    }
  }
  if (decision === "approved") {
    if (disallowAllowAlways || !preferAllowAlways) {
      // B4 / B10-a: Strictly match `kind === "allow_once"` only — never match by optionId text,
      // `unknown`, `allow_always`, or fallback `options[0]` on auto or single approvals.
      const once = options.find((o) => o.kind === "allow_once");
      return once
        ? { outcome: { outcome: "selected", optionId: once.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }
    const picked = options.find((o) => o.kind === "allow_always")
      ?? options.find((o) => o.kind === "allow_once");
    return picked
      ? { outcome: { outcome: "selected", optionId: picked.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }
  // B10-a: Reject branch strictly matches `reject_once` / `reject_always` kind only — never match
  // by optionId text so `{ optionId: "reject_once", kind: "allow_always" }` returns `cancelled`.
  const rejected = options.find((o) => o.kind === "reject_once")
    ?? options.find((o) => o.kind === "reject_always");
  return rejected
    ? { outcome: { outcome: "selected", optionId: rejected.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

function formatArgsForProfile(args: readonly string[]): string {
  return args
    .map((a) => a.trim())
    .filter(Boolean)
    .map((a) => (/[\s'"]/.test(a) ? JSON.stringify(a) : a))
    .join(" ");
}

function cloneProfilesMap(
  profiles?: Partial<Record<AcpAgentPresetId, AcpAgentProfile>>,
): Partial<Record<AcpAgentPresetId, AcpAgentProfile>> | undefined {
  if (!profiles) return undefined;
  const copy: Partial<Record<AcpAgentPresetId, AcpAgentProfile>> = {};
  for (const [k, v] of Object.entries(profiles)) {
    if (v && VALID_ACP_AGENT_IDS.has(k as AcpAgentPresetId)) {
      copy[k as AcpAgentPresetId] = { ...v };
    }
  }
  return copy;
}

async function runGitCaptureAsync(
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
      ? new Response(proc.stdout).text().catch(() => "")
      : Promise.resolve("");
    const [exitCode, stdout] = await Promise.all([proc.exited, stdoutPromise]);
    return { ok: exitCode === 0, stdout };
  } catch {
    return { ok: false, stdout: "" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readWorktreeHeadCommitAsync(worktreePath: string): Promise<string | null> {
  const res = await runGitCaptureAsync(["rev-parse", "HEAD"], worktreePath, 3000);
  const sha = res.stdout.trim();
  return res.ok && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
}

async function readWorktreeBranchNameAsync(worktreePath: string): Promise<string | null> {
  const res = await runGitCaptureAsync(["symbolic-ref", "--short", "HEAD"], worktreePath, 3000);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : null;
}

function canonicalizePathForCompare(targetPath: string): string {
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

async function buildWorktreeHandoffMetadataAsync(params: {
  worktree: WorktreeHandle;
  wtSummary: WorktreeSummary | null;
  agentConfig: ResolvedAcpAgentConfig;
  externalConversationId: string | null;
  extraDiffPaths?: ReadonlySet<string>;
}): Promise<AcpWorktreeHandoffMetadata> {
  const { worktree, wtSummary, agentConfig, externalConversationId, extraDiffPaths } = params;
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
  for (const f of extraDiffPaths ?? []) mergedFiles.add(f);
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

function isRecoverableSessionLoadError(err: unknown): boolean {
  if (!(err instanceof AcpRpcError)) return false;
  if (err.code === -32002 || err.code === -32601 || err.code === -32602 || err.code === -32000) {
    return true;
  }
  return /(?:session\s*(?:not\s*found|missing|expired|invalid|unknown|does\s*not\s*exist)|unknown\s*session|invalid\s*session|no\s*such\s*session|loadSession\s*not\s*supported|conversation\s*not\s*found)/i.test(err.message);
}

/**
 * Standard Agent Client Protocol (ACP v1) external coding executor.
 * Drives `agy acp --process-per-session` by default and supports any registered ACP CLI
 * (`claude-agent-acp`, `codex-acp`, `opencode acp`, `pi-acp`, or custom ACP command) with:
 * - L0 `process_control.ts` detached process-group kill (C06) + V06 credential scrubbing + Git Worktree isolation
 * - Per-agent profile isolation so concurrent runs for distinct ACP agents never clobber shared config
 * - Pre-await cancellable startup tracking (zero prompt dispatch if cancelled during initialize/session setup!)
 * - Per-task warm session pool with idle TTL eviction + cross-restart `session/load` resume
 * - Real-time in-flight `steer()` returning true ONLY after the ACP agent genuinely accepts the steer RPC
 * - Explicit `stopReason` mapping (`end_turn` vs `max_tokens` / `max_turn_requests` / `refusal` / unknown)
 * - `session/request_permission` bridged directly to Mori Inbox approval cards (zero DB locks held)
 */
export class AcpExecutor implements TaskExecutor {
  public readonly name = "acp_orchestrator";
  public readonly budgetCapMode: BudgetCapMode = "observable";
  public readonly capabilities: ExecutorCapabilities = {
    supportsSteer: true,
    supportsFollowUp: true,
    supportsWorktreeIsolation: true,
    supportsReadOnlyMcp: true,
  };

  private config: AcpExecutorConfig;
  private permissionBridge?: AcpPermissionBridge;
  private permissionPolicy?: PermissionPolicyManager;
  private readonly starting = new Map<string, StartingAcpAttempt>();
  private readonly pool = new Map<string, PooledAcpSession>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly sessionAllowedKeys = new Map<string, Set<string>>();
  private readonly oneShotApprovalFingerprints = new Map<string, Set<string>>();
  private readonly activeTurnTrackers = new Map<string, AcpTurnPermissionTracker>();

  constructor(
    config: AcpExecutorConfig = {},
    permissionBridge?: AcpPermissionBridge,
    private readonly traceStore?: TraceStore,
    permissionPolicy?: PermissionPolicyManager,
  ) {
    this.config = {
      agentId: "agy",
      mode: "accept-edits",
      sandbox: true,
      worktreeIsolation: true,
      timeoutSec: DEFAULT_ACP_TIMEOUT_SEC,
      idleTtlMs: 10 * 60_000,
      ...config,
      profiles: cloneProfilesMap(config.profiles),
    };
    this.permissionBridge = permissionBridge;
    this.permissionPolicy = permissionPolicy;
  }

  public setPermissionBridge(bridge: AcpPermissionBridge): void {
    this.permissionBridge = bridge;
  }

  public setPermissionPolicy(policy: PermissionPolicyManager | undefined): void {
    this.permissionPolicy = policy;
  }

  private getTrustProfile(): TrustProfile {
    return this.permissionPolicy?.getProfile() ?? DEFAULT_TRUST_PROFILE;
  }

  public updateConfig(patch: Partial<AcpExecutorConfig>): void {
    const nextAgentId = patch.agentId ?? this.config.agentId ?? "agy";
    const nextProfiles = "profiles" in patch
      ? cloneProfilesMap(patch.profiles)
      : cloneProfilesMap(this.config.profiles);

    // Keep direct single-slot `acpExecutor.updateConfig({ binaryPath, model, ... })` callers effective
    // even when `this.config.profiles` is already populated (e.g. by WorkExecutorRouter).
    if (!("profiles" in patch) && nextProfiles) {
      const hasLegacyOverride =
        patch.binaryPath !== undefined
        || patch.customArgs !== undefined
        || patch.mode !== undefined
        || patch.model !== undefined
        || patch.effort !== undefined
        || patch.sandbox !== undefined
        || patch.worktreeIsolation !== undefined
        || patch.timeoutSec !== undefined;
      if (hasLegacyOverride) {
        const current = nextProfiles[nextAgentId] ?? createDefaultAcpAgentProfile(nextAgentId);
        const updated: AcpAgentProfile = { ...current, agentId: nextAgentId };
        if (patch.binaryPath !== undefined) updated.binaryPath = patch.binaryPath.trim();
        if (patch.customArgs !== undefined) updated.customArgs = formatArgsForProfile(patch.customArgs);
        if (patch.mode !== undefined) updated.mode = patch.mode;
        if (patch.model !== undefined) updated.model = patch.model.trim();
        if (patch.effort !== undefined) updated.effort = patch.effort;
        if (patch.sandbox !== undefined) updated.sandbox = patch.sandbox;
        if (patch.worktreeIsolation !== undefined) updated.worktreeIsolation = patch.worktreeIsolation;
        if (patch.timeoutSec !== undefined) updated.timeoutSec = patch.timeoutSec;
        nextProfiles[nextAgentId] = updated;
      }
    }

    this.config = {
      ...this.config,
      ...patch,
      profiles: nextProfiles,
    };
  }

  public getConfig(): AcpExecutorConfig {
    return {
      ...this.config,
      profiles: cloneProfilesMap(this.config.profiles),
    };
  }

  /** Resolves an immutable per-agent execution snapshot without mutating shared executor config. */
  public resolveAgentRuntimeConfig(overrideAgentId?: AcpAgentPresetId): ResolvedAcpAgentConfig {
    const agentId = overrideAgentId ?? this.config.agentId ?? "agy";
    const profile = this.config.profiles?.[agentId];
    if (profile) {
      return {
        agentId,
        enabled: profile.enabled !== false,
        nodeId: profile.nodeId?.trim() || DEFAULT_ACP_NODE_ID,
        roleTag: profile.roleTag?.trim() || createDefaultAcpAgentProfile(agentId).roleTag,
        binaryPath: profile.binaryPath?.trim() || undefined,
        customArgs: parseArgsString(profile.customArgs),
        mode: profile.mode ?? "accept-edits",
        model: profile.model?.trim() || undefined,
        effort: profile.effort ?? "",
        sandbox: profile.sandbox !== false,
        worktreeIsolation: profile.worktreeIsolation !== false,
        timeoutSec: Number.isFinite(profile.timeoutSec) && profile.timeoutSec >= 30 ? Math.floor(profile.timeoutSec) : DEFAULT_ACP_TIMEOUT_SEC,
        dangerouslySkipPermissions: this.config.dangerouslySkipPermissions === true,
      };
    }

    const isCurrentAgent = agentId === (this.config.agentId ?? "agy");
    return {
      agentId,
      enabled: true,
      nodeId: DEFAULT_ACP_NODE_ID,
      roleTag: createDefaultAcpAgentProfile(agentId).roleTag,
      binaryPath: isCurrentAgent ? (this.config.binaryPath?.trim() || undefined) : undefined,
      customArgs: isCurrentAgent ? [...(this.config.customArgs ?? [])] : [],
      mode: this.config.mode ?? "accept-edits",
      model: isCurrentAgent ? (this.config.model?.trim() || undefined) : undefined,
      effort: isCurrentAgent ? (this.config.effort ?? "") : "",
      sandbox: this.config.sandbox !== false,
      worktreeIsolation: this.config.worktreeIsolation !== false,
      timeoutSec: Number.isFinite(this.config.timeoutSec) && (this.config.timeoutSec ?? 0) >= 30
        ? Math.floor(this.config.timeoutSec!)
        : DEFAULT_ACP_TIMEOUT_SEC,
      dangerouslySkipPermissions: this.config.dangerouslySkipPermissions === true,
    };
  }

  public getTraceStore(): TraceStore | undefined {
    return this.traceStore;
  }

  public checkStatus(overrideAgentId?: AcpAgentPresetId): AcpAgentStatus {
    const resolved = this.resolveAgentRuntimeConfig(overrideAgentId);
    return probeAcpAgentStatus(
      {
        agentId: resolved.agentId,
        binaryPath: resolved.binaryPath,
        customArgs: resolved.customArgs,
        sandbox: resolved.sandbox,
        dangerouslySkipPermissions: resolved.dangerouslySkipPermissions,
      },
      this.config.env ?? process.env,
    );
  }

  public async checkStatusAsync(
    overrideAgentId?: AcpAgentPresetId,
    options: { forceRefresh?: boolean; cacheTtlMs?: number } = {},
  ): Promise<AcpAgentStatus> {
    const resolved = this.resolveAgentRuntimeConfig(overrideAgentId);
    return probeAgentAsync(
      {
        agentId: resolved.agentId,
        binaryPath: resolved.binaryPath,
        customArgs: resolved.customArgs,
        sandbox: resolved.sandbox,
        dangerouslySkipPermissions: resolved.dangerouslySkipPermissions,
      },
      this.config.env ?? process.env,
      options,
    );
  }

  public async checkAllStatusesAsync(
    options: { forceRefresh?: boolean; cacheTtlMs?: number } = {},
  ): Promise<Record<AcpAgentPresetId, AcpAgentStatus>> {
    const configs = ALL_ACP_AGENT_IDS.map((id) => {
      const resolved = this.resolveAgentRuntimeConfig(id);
      return {
        agentId: resolved.agentId,
        binaryPath: resolved.binaryPath,
        customArgs: resolved.customArgs,
        sandbox: resolved.sandbox,
        dangerouslySkipPermissions: resolved.dangerouslySkipPermissions,
      };
    });
    return probeAgentsAsync(configs, this.config.env ?? process.env, options);
  }

  public getActiveSessionIds(): string[] {
    return Array.from(new Set([...this.starting.keys(), ...this.pool.keys()]));
  }

  public hasPendingPermission(approvalId: string): boolean {
    return this.pendingPermissions.has(approvalId);
  }

  public hasPendingPermissionForSession(workSessionId: string): boolean {
    for (const entry of this.pendingPermissions.values()) {
      if (entry.workSessionId === workSessionId) return true;
    }
    return false;
  }

  public getPendingPermissionCount(): number {
    return this.pendingPermissions.size;
  }

  public getSessionAllowedKeys(workSessionId: string): string[] {
    return Array.from(this.sessionAllowedKeys.get(workSessionId) ?? []);
  }

  public grantSessionApprovalKey(workSessionId: string, permissionFamilyKey: string): void {
    const key = permissionFamilyKey.trim();
    if (!key || isHardRedLineAllowPattern(`acp:${key}`)) return;
    let allowed = this.sessionAllowedKeys.get(workSessionId);
    if (!allowed) {
      allowed = new Set<string>();
      this.sessionAllowedKeys.set(workSessionId, allowed);
    }
    allowed.add(key);
  }

  public grantOneShotApproval(workSessionId: string, exactActionFingerprint: string, taskRevision?: number | null): void {
    const fp = exactActionFingerprint.trim();
    if (!fp) return;
    const token = taskRevision != null ? `rev:${taskRevision}:${fp}` : fp;
    let set = this.oneShotApprovalFingerprints.get(workSessionId);
    if (!set) {
      set = new Set<string>();
      this.oneShotApprovalFingerprints.set(workSessionId, set);
    }
    set.add(token);
  }

  public resolvePermission(
    approvalId: string,
    decision: "approved" | "rejected" | "cancelled",
    optionId?: string,
    options?: { allowSimilar?: boolean; remember?: boolean },
  ): boolean {
    const entry = this.pendingPermissions.get(approvalId);
    if (!entry) return false;
    this.pendingPermissions.delete(approvalId);
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
    this.pool.get(entry.workSessionId)?.client.recordActivity();

    const selectedOption = optionId ? entry.options.find((o) => o.optionId === optionId) : undefined;
    const requestedAllowAlways = options?.allowSimilar === true || selectedOption?.kind === "allow_always";
    if (
      decision === "approved"
      && requestedAllowAlways
      && entry.permissionFamilyKey
      && !isHardRedLineAllowPattern(`acp:${entry.permissionFamilyKey}`)
    ) {
      let allowed = this.sessionAllowedKeys.get(entry.workSessionId);
      if (!allowed) {
        allowed = new Set<string>();
        this.sessionAllowedKeys.set(entry.workSessionId, allowed);
      }
      allowed.add(entry.permissionFamilyKey);
    }

    let persistedRuleId: string | null = null;
    if (options?.remember === true && entry.permissionFamilyKey && this.permissionPolicy) {
      const pattern = `acp:${entry.permissionFamilyKey}`;
      if (decision === "approved" && !isHardRedLineAllowPattern(pattern)) {
        try {
          persistedRuleId = this.permissionPolicy.addRule({
            decision: "allow",
            pattern,
            source: "approval_remember",
            note: `来自 ACP (${entry.agentId}) 审批卡永久记住同类`,
          }).id;
        } catch {
          // Ignore rule persistence failure (e.g. cap reached or red-line guard); single approval still succeeds.
        }
      } else if (decision === "rejected") {
        try {
          persistedRuleId = this.permissionPolicy.addRule({
            decision: "deny",
            pattern,
            source: "approval_remember",
            note: `来自 ACP (${entry.agentId}) 审批卡永久记住拒绝同类`,
          }).id;
        } catch {
          // Ignore rule persistence failure; single rejection still succeeds.
        }
      }
    }

    const preferAllowAlways = decision === "approved"
      && (options?.allowSimilar === true || options?.remember === true)
      && Boolean(entry.permissionFamilyKey)
      && !isHardRedLineAllowPattern(`acp:${entry.permissionFamilyKey}`);
    const disallowAllowAlways = decision === "approved" && !requestedAllowAlways;
    const chosen = choosePermissionResponse(entry.options, decision, optionId, preferAllowAlways, disallowAllowAlways);
    const actuallyApproved = decision === "approved" && chosen.outcome.outcome === "selected";
    const tracker = this.activeTurnTrackers.get(entry.workSessionId);
    if (!actuallyApproved && tracker) {
      // B10: When a live permission response resolves to `rejected` OR `cancelled` (e.g. single approval
      // refused escalation because ACP omitted `kind: "allow_once"`), record permission failure in tracker
      // so the turn can NEVER falsely complete as `succeeded`.
      // Note: Do NOT set `recoveredAfterFailure = true` upon approval selection alone — ONLY a verified
      // subsequent non-read-only tool `completed` event (in `onUpdate`) proves recovery succeeded.
      tracker.deniedCount += 1;
      tracker.recoveredAfterFailure = false;
      if (entry.toolCallId) tracker.deniedToolCallIds.add(entry.toolCallId);
      tracker.lastFailure = { kind: "denied", toolTitle: entry.toolTitle, approvalId };
    }
    if (this.traceStore && entry.traceId && entry.spanId) {
      this.traceStore.finishSpan({
        spanId: entry.spanId,
        traceId: entry.traceId,
        status: actuallyApproved ? "ok" : "aborted",
        summaryPatch: {
          decision: actuallyApproved ? "approved" : (decision === "approved" ? "cancelled_no_allow_once" : decision),
          selectedOptionId: chosen.outcome.outcome === "selected" ? chosen.outcome.optionId : null,
          allowSimilar: options?.allowSimilar === true,
          remember: options?.remember === true,
          persistedRuleId,
          waitMs: entry.requestedAtMs != null ? Math.max(0, Date.now() - entry.requestedAtMs) : null,
        },
      });
    }
    entry.resolve(chosen);
    return true;
  }

  public expireOrphanedPermissions(): number {
    if (!this.permissionBridge) return 0;
    let cleaned = 0;
    const nowMs = Date.now();
    for (const approval of this.permissionBridge.ledger.listApprovals("pending")) {
      const acpMeta = approval.details?.acpPermission as { workSessionId?: string; resumableBackground?: boolean } | undefined;
      if (!acpMeta) continue;
      if (this.pendingPermissions.has(approval.id)) continue;
      // Background pause-and-release approvals intentionally release the child process immediately;
      // keep them pending until the user resolves them or `expiresAt` actually elapses.
      if (acpMeta.resumableBackground === true) {
        const expMs = approval.expiresAt ? Date.parse(approval.expiresAt) : NaN;
        if (Number.isFinite(expMs) && expMs > nowMs) continue;
      }
      this.permissionBridge.ledger.resolveApproval(
        approval.id,
        "expired",
        "ACP permission expired because backing agent process is no longer active.",
        "expired",
      );
      this.permissionBridge.onInboxUpdated?.(approval.id);
      cleaned += 1;
    }
    return cleaned;
  }

  private expirePendingPermission(approvalId: string): void {
    const entry = this.pendingPermissions.get(approvalId);
    if (!entry) return;
    this.pendingPermissions.delete(approvalId);
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
    this.pool.get(entry.workSessionId)?.client.recordActivity();
    const tracker = this.activeTurnTrackers.get(entry.workSessionId);
    if (tracker) {
      tracker.expiredCount += 1;
      tracker.recoveredAfterFailure = false;
      if (entry.toolCallId) tracker.deniedToolCallIds.add(entry.toolCallId);
      tracker.lastFailure = { kind: "expired", toolTitle: entry.toolTitle, approvalId };
    }
    if (this.traceStore && entry.traceId && entry.spanId) {
      this.traceStore.finishSpan({
        spanId: entry.spanId,
        traceId: entry.traceId,
        status: "aborted",
        errorCode: "acp_permission_expired",
        summaryPatch: {
          decision: "expired",
          reason: "Approval request expired past expiresAt.",
          waitMs: entry.requestedAtMs != null ? Math.max(0, Date.now() - entry.requestedAtMs) : null,
        },
      });
    }
    if (this.permissionBridge) {
      try {
        const cur = this.permissionBridge.ledger.getApproval(approvalId);
        if (cur && cur.status === "pending") {
          this.permissionBridge.ledger.resolveApproval(
            approvalId,
            "expired",
            "ACP permission request expired past expiresAt.",
            "expired",
          );
          this.permissionBridge.onInboxUpdated?.(approvalId);
        }
      } catch {
        // Approval may have been resolved concurrently
      }
    }
    entry.resolve({ outcome: { outcome: "cancelled" } });
  }

  private cancelPendingPermissionsForSession(workSessionId: string, reason: string): void {
    for (const [approvalId, entry] of Array.from(this.pendingPermissions.entries())) {
      if (entry.workSessionId !== workSessionId) continue;
      this.pendingPermissions.delete(approvalId);
      if (entry.expiryTimer) {
        clearTimeout(entry.expiryTimer);
        entry.expiryTimer = null;
      }
      if (this.traceStore && entry.traceId && entry.spanId) {
        this.traceStore.finishSpan({
          spanId: entry.spanId,
          traceId: entry.traceId,
          status: "aborted",
          errorCode: "acp_permission_cancelled",
          summaryPatch: {
            decision: "cancelled",
            reason,
            waitMs: entry.requestedAtMs != null ? Math.max(0, Date.now() - entry.requestedAtMs) : null,
          },
        });
      }
      entry.resolve({ outcome: { outcome: "cancelled" } });
      if (this.permissionBridge) {
        try {
          const cur = this.permissionBridge.ledger.getApproval(approvalId);
          if (cur && cur.status === "pending") {
            this.permissionBridge.ledger.resolveApproval(approvalId, "expired", reason, "revoked");
            this.permissionBridge.onInboxUpdated?.(approvalId);
          }
        } catch { /* already resolved */ }
      }
    }
  }

  private scheduleIdleEviction(pooled: PooledAcpSession): void {
    if (pooled.idleTimer) { clearTimeout(pooled.idleTimer); pooled.idleTimer = null; }
    const ttl = this.config.idleTtlMs ?? 10 * 60_000;
    if (ttl <= 0) {
      void this.evictSession(pooled.workSessionId, true);
      return;
    }
    pooled.idleTimer = setTimeout(() => {
      if (!pooled.busy) void this.evictSession(pooled.workSessionId, true);
    }, ttl);
    pooled.idleTimer.unref?.();
  }

  private async evictSession(
    workSessionId: string,
    preserveDirtyWorktree = true,
    preserveWorktreeForResume = false,
  ): Promise<void> {
    if (!preserveWorktreeForResume) {
      this.sessionAllowedKeys.delete(workSessionId);
    }
    const pooled = this.pool.get(workSessionId);
    if (!pooled) return;
    this.pool.delete(workSessionId);
    if (pooled.idleTimer) { clearTimeout(pooled.idleTimer); pooled.idleTimer = null; }
    this.cancelPendingPermissionsForSession(workSessionId, "ACP session closed.");
    await pooled.client.close(1500);
    if (!preserveWorktreeForResume && pooled.worktree?.isolated && !pooled.externallyManagedWorktree) {
      cleanupWorktreeIsolation(pooled.worktree, { force: !preserveDirtyWorktree });
    }
  }

  /**
   * Real-time in-flight Steering (ACP native): awaits the actual ACP RPC verdict and returns
   * `true` ONLY when `stopReason === "end_turn"`; returns `false` if busy/rejected/cancelled/refusal,
   * or `{ accepted: false, truncated: true, stopReason }` when the steer itself was truncated
   * (e.g. `max_tokens` / `max_turn_requests`) so the caller preserves intent and pauses for verification
   * instead of dropping the update or blindly repeating partial side effects.
   */
  public async steer(workSessionId: string, note: string): Promise<boolean | { accepted: boolean; truncated?: boolean; stopReason?: string }> {
    const pooled = this.pool.get(workSessionId);
    if (!pooled || !pooled.busy || pooled.cancelled || !pooled.client.isAlive()) return false;
    const text = note.trim();
    if (!text) return false;
    try {
      const res = await pooled.client.prompt(pooled.acpSessionId, [{ type: "text", text }], {
        timeoutMs: Math.min(30_000, Math.max(5_000, pooled.agentConfig.timeoutSec * 1000)),
        softStallMs: 0,
        hardStallMs: 0,
        isPaused: () => this.hasPendingPermissionForSession(workSessionId),
      });
      if (!res || res.stopReason === "cancelled" || res.stopReason === "refusal") return false;
      if (res.stopReason === "end_turn") return true;
      return { accepted: false, truncated: true, stopReason: res.stopReason || "unknown" };
    } catch {
      return false;
    }
  }

  public cancel(workSessionId: string): boolean {
    let matched = false;
    this.sessionAllowedKeys.delete(workSessionId);
    this.oneShotApprovalFingerprints.delete(workSessionId);
    const starting = this.starting.get(workSessionId);
    if (starting) {
      matched = true;
      starting.cancelled = true;
      this.starting.delete(workSessionId);
      this.cancelPendingPermissionsForSession(workSessionId, "Work session cancelled during ACP startup.");
      if (starting.client) {
        void starting.client.close(1000);
      }
      if (starting.worktree?.isolated && !starting.externallyManagedWorktree) {
        cleanupWorktreeIsolation(starting.worktree, { force: false });
      }
    }

    const pooled = this.pool.get(workSessionId);
    if (pooled) {
      matched = true;
      pooled.cancelled = true;
      this.cancelPendingPermissionsForSession(workSessionId, "Work session cancelled by user.");
      try { pooled.client.cancel(pooled.acpSessionId); } catch { /* ignore */ }
      void this.evictSession(workSessionId, true);
    }
    return matched;
  }

  public async dispose(): Promise<void> {
    this.sessionAllowedKeys.clear();
    this.oneShotApprovalFingerprints.clear();
    for (const [id, starting] of Array.from(this.starting.entries())) {
      starting.cancelled = true;
      this.starting.delete(id);
      if (starting.client) await starting.client.close(1000);
      if (starting.worktree?.isolated && !starting.externallyManagedWorktree) cleanupWorktreeIsolation(starting.worktree, { force: false });
    }
    const ids = Array.from(this.pool.keys());
    await Promise.allSettled(ids.map((id) => this.evictSession(id, true)));
  }

  private resolveAgentId(requested?: string): AcpAgentPresetId {
    if (requested && VALID_ACP_AGENT_IDS.has(requested as AcpAgentPresetId)) {
      return requested as AcpAgentPresetId;
    }
    return this.config.agentId ?? "agy";
  }

  private async handlePermissionRequest(
    workSessionId: string,
    agentId: AcpAgentPresetId,
    taskRevision: number,
    attemptId: string | undefined,
    dataClass: TaskExecutionRequest["dataClass"],
    req: AcpPermissionRequest,
    traceInfo?: { traceId: string | null; parentSpanId: string | null; rootKind?: TraceRootKind },
    dangerouslySkipPermissions = this.config.dangerouslySkipPermissions === true,
    runtimeContext?: {
      effectiveMode: AcpExecutionMode;
      cwd: string;
      worktreeIsolated: boolean;
      worktreePath?: string | null;
      boundary?: ExecutionBoundary;
      backgroundApprovalPolicy?: "wait" | "pause_and_release";
      tracker?: AcpTurnPermissionTracker;
    },
  ): Promise<AcpPermissionResponse> {
    const traceId = traceInfo?.traceId ?? null;
    const parentSpanId = traceInfo?.parentSpanId ?? null;
    const toolTitle = req.toolCall?.title || req.toolCall?.name || req.title || "外部代理操作";
    const { isShell, toolKind, toolName } = isShellPermissionRequest(req);
    const policy = evaluateAcpAutoApprovePolicy(req);
    const effectiveMode = runtimeContext?.effectiveMode ?? "accept-edits";
    const execCwd = runtimeContext?.cwd ?? this.config.defaultCwd ?? process.cwd();
    const worktreeIsolated = runtimeContext?.worktreeIsolated === true;
    const boundary = runtimeContext?.boundary;
    const backgroundApprovalPolicy = runtimeContext?.backgroundApprovalPolicy ?? "wait";
    const tracker = runtimeContext?.tracker ?? this.activeTurnTrackers.get(workSessionId);
    const trustProfile = this.getTrustProfile();
    const permissionFamilyKey = computeAcpPermissionFamilyKey(req);
    const rememberablePattern = permissionFamilyKey && !isHardRedLineAllowPattern(`acp:${permissionFamilyKey}`)
      ? `acp:${permissionFamilyKey}`
      : null;

    const recordDecisionSource = (source: AcpPermissionDecisionSource) => {
      if (tracker && req.toolCall?.toolCallId) {
        tracker.decisionSourceByToolCallId.set(req.toolCall.toolCallId, source);
      }
    };

    const recordImmediatePerm = (decisionSource: string, decision: "approved" | "cancelled") => {
      if (!this.traceStore || !traceId) return;
      const now = new Date().toISOString();
      const sp = this.traceStore.startSpan({
        traceId,
        parentSpanId,
        kind: "acp_permission",
        name: `acp.permission.${decisionSource}`,
        status: decision === "approved" ? "ok" : "aborted",
        startedAt: now,
        endedAt: now,
        sessionId: workSessionId,
        taskId: workSessionId,
        taskRevision,
        attemptId: attemptId ?? null,
        summary: {
          agentId,
          acpRequestId: req.requestId,
          toolTitle,
          toolKind,
          trustProfile,
          effectiveMode,
          decisionSource,
          decision,
        },
      });
      this.traceStore.addRef(traceId, sp, "acp_request", String(req.requestId));
    };

    // 1. Evaluate persistent user rules FIRST (deny > ask > allow) — NEVER bypassed by dangerouslySkipPermissions.
    // For chained shell commands, inspect EVERY non-read-only segment so a safe prefix never masks a denied/red-line suffix.
    const ruleTargets: string[] = [];
    const safeToolName = toolName.replace(/[^a-z0-9._-]/g, "") || "default";
    ruleTargets.push(`acp:${toolKind}:${safeToolName}`);
    if (permissionFamilyKey) ruleTargets.push(`acp:${permissionFamilyKey}`);
    const shellSegments = isShell && policy.extractedCommand
      ? parseSafeShellPipeline(stripHarmlessDevNullRedirects(policy.extractedCommand))
      : null;
    if (shellSegments) {
      for (const seg of shellSegments) {
        const segKey = computeSegmentFamilyKey(seg);
        if (segKey) ruleTargets.push(`acp:${segKey}`);
      }
    } else if (isShell && policy.extractedCommand) {
      // B2: Complex/unparsed shell commands (e.g. `bun test > /tmp/log`) MUST still evaluate
      // persistent `deny` / `ask` command-family rules so redirections never bypass user policy.
      for (const fallbackKey of extractUnparsedCommandFamilyKeys(policy.extractedCommand)) {
        ruleTargets.push(`acp:${fallbackKey}`);
      }
    }
    const persistentVerdict = this.permissionPolicy?.evaluateTargets(ruleTargets) ?? null;
    if (persistentVerdict?.decision === "deny") {
      recordDecisionSource("host_policy");
      if (tracker) {
        tracker.deniedCount += 1;
        tracker.recoveredAfterFailure = false;
        if (req.toolCall?.toolCallId) tracker.deniedToolCallIds.add(req.toolCall.toolCallId);
        tracker.lastFailure = { kind: "denied", toolTitle };
      }
      recordImmediatePerm("persistent_deny", "cancelled");
      return choosePermissionResponse(req.options, "rejected");
    }

    // B3: Readonly execution boundaries enforce a strict fail-closed read-only whitelist BEFORE
    // dangerouslySkipPermissions, one-shot grants, persistent allow rules, or session grants.
    if (boundary?.environment === "readonly" && !policy.autoApproved) {
      recordDecisionSource("host_policy");
      if (tracker) {
        tracker.deniedCount += 1;
        tracker.recoveredAfterFailure = false;
        if (req.toolCall?.toolCallId) tracker.deniedToolCallIds.add(req.toolCall.toolCallId);
        tracker.lastFailure = { kind: "denied", toolTitle };
      }
      recordImmediatePerm("readonly_write_blocked", "cancelled");
      return choosePermissionResponse(req.options, "rejected");
    }

    const requestPaths = extractRequestPaths(req);
    const redirectTargets = isShell && policy.extractedCommand
      ? extractShellRedirectionTargets(policy.extractedCommand)
      : [];
    const hasUnsafeShellRedirection = redirectTargets.some((p) => hasSensitivePathArg(p) || !isTempOrInsideCwd(p, execCwd));
    const hasUnsafeTargetPath = requestPaths.some((p) => hasSensitivePathArg(p))
      || (Boolean(boundary?.environment === "isolated") && requestPaths.some((p) => !isTempOrInsideCwd(p, execCwd)));
    const exactActionFingerprint = computeAcpExactActionFingerprint({
      toolKind,
      toolName,
      command: policy.extractedCommand,
      execCwd,
      paths: requestPaths,
      rawInput: req.toolCall?.rawInput,
    });

    const shellRisk: AcpShellRiskVerdict | null = isShell
      ? (policy.extractedCommand !== null
        ? classifyAcpShellRisk(policy.extractedCommand)
        : { level: "hard_red_line", reason: "unextractable_command" })
      : null;
    const isHardRedLine = hasSecretTargetInReadRequest(req)
      || isDeleteAcpRequest(req, toolKind, toolName)
      || (isShell && shellRisk?.level === "hard_red_line");
    const isUnknownShellSyntax = Boolean(isShell && shellRisk?.level === "unknown_syntax");
    // On un-isolated host, unknown syntax stays gated; only explicit hard red-lines block verified isolation.
    const isRedLine = isHardRedLine || isUnknownShellSyntax;

    const approveOnce = (decisionSource: AcpPermissionDecisionSource, permLabel: string): AcpPermissionResponse => {
      const resp = choosePermissionResponse(req.options, "approved", undefined, false, true);
      if (resp.outcome.outcome === "selected") {
        recordDecisionSource(decisionSource);
        recordImmediatePerm(permLabel, "approved");
        return resp;
      }
      // B10-a: ACP server offered no `kind: "allow_once"` option; refuse silent escalation and track denial.
      recordDecisionSource("host_policy");
      if (tracker) {
        tracker.deniedCount += 1;
        tracker.recoveredAfterFailure = false;
        if (req.toolCall?.toolCallId) tracker.deniedToolCallIds.add(req.toolCall.toolCallId);
        tracker.lastFailure = { kind: "denied", toolTitle };
      }
      recordImmediatePerm(`${permLabel}_no_allow_once`, "cancelled");
      return resp;
    };

    // B2: Path/redirection boundary checks MUST run BEFORE dangerouslySkipPermissions.
    if (
      dangerouslySkipPermissions
      && !isHardRedLine
      && !hasUnsafeShellRedirection
      && !hasUnsafeTargetPath
      && boundary?.environment !== "readonly"
    ) {
      return approveOnce("host_policy", "dangerously_skip");
    }

    // 1.5 One-shot exact-action grant from an explicit prior single human approval (B4):
    // Bound to workSessionId + taskRevision + exactActionFingerprint (incl. execCwd & rawInput),
    // consumed ONCE, and STRICTLY requires an `allow_once` option (NEVER escalates to `allow_always`).
    const oneShotSet = this.oneShotApprovalFingerprints.get(workSessionId);
    if (oneShotSet && oneShotSet.size > 0) {
      const revScopedToken = `rev:${taskRevision}:${exactActionFingerprint}`;
      const matchedToken = oneShotSet.has(revScopedToken)
        ? revScopedToken
        : (oneShotSet.has(exactActionFingerprint) ? exactActionFingerprint : null);
      if (matchedToken) {
        const allowOnceResp = choosePermissionResponse(req.options, "approved", undefined, false, true);
        if (allowOnceResp.outcome.outcome === "selected") {
          oneShotSet.delete(matchedToken);
          if (oneShotSet.size === 0) this.oneShotApprovalFingerprints.delete(workSessionId);
          recordDecisionSource("explicit_approval");
          recordImmediatePerm("one_shot_approved", "approved");
          return allowOnceResp;
        }
      }
    }

    const forcedAsk = persistentVerdict?.decision === "ask";

    // 2. Auto-approve only when NOT forced to ask by an explicit `ask` rule.
    if (!forcedAsk) {
      // 2a. Strict read-only baseline (non-secret read/search + provably read-only shell diagnostics)
      if (policy.autoApproved) {
        return approveOnce("host_policy", "auto_approved");
      }

      // 2b. Persistent user `allow` rule (never bypasses hard red-lines or unparsed/multi-segment injections)
      if (!isRedLine && this.permissionPolicy) {
        const allowedByPersistent = isShell
          ? Boolean(
              shellSegments
              && shellSegments.every((seg) => {
                if (isSafeReadOnlySegment(seg)) return true;
                const segKey = computeSegmentFamilyKey(seg);
                return segKey !== null && this.permissionPolicy!.evaluateTargets([`acp:${segKey}`])?.decision === "allow";
              }),
            )
          : persistentVerdict?.decision === "allow";
        if (allowedByPersistent) {
          return approveOnce("host_policy", "persistent_allow");
        }
      }

      // 2c. Per-work-session `allowSimilar` memory (B4: NEVER bypasses hard red-lines)
      const sessionSet = this.sessionAllowedKeys.get(workSessionId);
      if (!isHardRedLine && sessionSet && sessionSet.size > 0) {
        const allowedBySession = policy.isShell
          ? isCommandAllowedBySessionKeys(policy.extractedCommand, sessionSet)
          : (permissionFamilyKey !== null && sessionSet.has(permissionFamilyKey));
        if (allowedBySession) {
          return approveOnce("explicit_approval", "session_allowed");
        }
      }

      // 2d. Verified isolated execution boundary: complex/unknown non-red-line shell syntax
      // (heredocs, /tmp redirects, multiline scripts, loops, $(...)) executes cleanly inside a
      // verified isolated worktree boundary without falsely tripping host syntax red-lines.
      if (
        !isHardRedLine
        && !hasUnsafeShellRedirection
        && !hasUnsafeTargetPath
        && isUnknownShellSyntax
        && boundary?.verified
        && boundary.environment === "isolated"
        && trustProfile !== "strict"
        && effectiveMode !== "plan"
      ) {
        const allPaths = [...requestPaths, ...redirectTargets];
        const pathsSafe = allPaths.length === 0
          || allPaths.every((p) => !hasSensitivePathArg(p) && isTempOrInsideCwd(p, execCwd));
        if (pathsSafe) {
          return approveOnce("isolated_execution", "isolated_execution");
        }
      }

      // 2e. Trust Profile + ACP Effective Mode policy (`balanced` / `autonomous`)
      if (!isRedLine && trustProfile !== "strict" && effectiveMode !== "plan") {
        // Workspace/worktree file edits & creations (never deletes, never secrets, never outside cwd)
        if (isEditAcpRequest(toolKind, toolName) && isBalancedSafeEditRequest(req, execCwd, worktreeIsolated)) {
          return approveOnce(boundary?.verified && boundary.environment === "isolated" ? "isolated_execution" : "host_policy", "balanced_edit_auto");
        }
        // Safe local dev/test/build/local-git shell commands (and read-only diagnostics with 2>&1 / 2>/dev/null)
        if (isShell && policy.extractedCommand && isSafeBalancedDevShellCommand(policy.extractedCommand)) {
          return approveOnce(boundary?.verified && boundary.environment === "isolated" ? "isolated_execution" : "host_policy", "balanced_dev_auto");
        }
        // Autonomous profile: auto-approve remaining non-red-line local tools/commands
        if (trustProfile === "autonomous") {
          const pathsSafe = requestPaths.length === 0 || requestPaths.every((p) => isPathInsideBaseDir(p, execCwd));
          if (pathsSafe) {
            return approveOnce(boundary?.verified && boundary.environment === "isolated" ? "isolated_execution" : "host_policy", "autonomous_auto");
          }
        }
      }
    }

    if (!this.permissionBridge) {
      recordDecisionSource("host_policy");
      if (tracker) {
        tracker.deniedCount += 1;
        tracker.recoveredAfterFailure = false;
        if (req.toolCall?.toolCallId) tracker.deniedToolCallIds.add(req.toolCall.toolCallId);
        tracker.lastFailure = { kind: "denied", toolTitle };
      }
      recordImmediatePerm("no_bridge", "cancelled");
      return { outcome: { outcome: "cancelled" } };
    }

    const summaryParts = [
      req.description || `外部编码代理（${agentId}）请求执行「${toolTitle}」（${toolKind}）。`,
      req.toolCall?.locations?.length
        ? `涉及路径：${req.toolCall.locations.map((l) => l.path).filter(Boolean).slice(0, 4).join(", ")}`
        : "",
    ].filter(Boolean);

    const ttlMs = this.permissionBridge.approvalTtlMs ?? 30 * 60_000;
    const requestedAtMs = Date.now();
    const expiresAtMs = requestedAtMs + Math.max(10, ttlMs);
    const bindingHash = crypto.createHash("sha256")
      .update(JSON.stringify({ workSessionId, agentId, requestId: req.requestId, toolTitle, toolKind }))
      .digest("hex");
    const permSpanId = this.traceStore && traceId ? newSpanId() : null;
    const permCarrier = traceId && permSpanId
      ? buildTraceCarrier({ traceId, originSpanId: permSpanId, rootKind: traceInfo?.rootKind ?? "user_turn" })
      : undefined;
    const isBackgroundPauseRelease = backgroundApprovalPolicy === "pause_and_release";
    const approval = this.permissionBridge.ledger.createApproval({
      kind: "confirmation",
      sessionId: workSessionId,
      title: `ACP 权限审批 · ${toolTitle}`.slice(0, 120),
      summary: summaryParts.join(" ").slice(0, 400),
      bindingHash,
      taskId: workSessionId,
      taskRevision,
      attemptId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      details: {
        dataClass,
        ...(permCarrier ? { _trace: permCarrier } : {}),
        acpPermission: {
          requestId: req.requestId,
          workSessionId,
          agentId,
          acpSessionId: req.sessionId,
          toolCallId: req.toolCall?.toolCallId ?? null,
          toolTitle,
          toolKind,
          command: policy.extractedCommand,
          cwd: execCwd,
          worktreePath: runtimeContext?.worktreePath ?? null,
          permissionFamilyKey,
          rememberablePattern,
          exactActionFingerprint,
          trustProfile,
          effectiveMode,
          resumableBackground: isBackgroundPauseRelease,
          options: req.options,
        },
      },
    });
    recordDecisionSource("explicit_approval");
    if (this.traceStore && traceId && permSpanId) {
      this.traceStore.startSpan({
        spanId: permSpanId,
        traceId,
        parentSpanId,
        kind: "acp_permission",
        name: "acp.permission.inbox_approval",
        status: "running",
        sessionId: workSessionId,
        taskId: workSessionId,
        taskRevision,
        attemptId: attemptId ?? null,
        approvalId: approval.id,
        summary: {
          agentId,
          approvalId: approval.id,
          acpRequestId: req.requestId,
          toolCallId: req.toolCall?.toolCallId ?? null,
          toolTitle,
          toolKind,
          decisionSource: isBackgroundPauseRelease ? "background_pause_release" : "inbox_approval",
        },
      });
      this.traceStore.addRef(traceId, permSpanId, "approval", approval.id);
      this.traceStore.addRef(traceId, permSpanId, "acp_request", String(req.requestId));
    }

    // Background unattended tasks MUST release the live child process immediately instead of
    // holding a live RPC / child process hostage for 30 minutes. The approval remains persisted
    // in Inbox so approving later spawns a fresh Attempt with the approved rule/key.
    if (isBackgroundPauseRelease) {
      if (this.traceStore && traceId && permSpanId) {
        this.traceStore.finishSpan({
          spanId: permSpanId,
          traceId,
          status: "aborted",
          errorCode: "acp_background_approval_required",
          summaryPatch: {
            decision: "paused_for_approval",
            resumableBackground: true,
            waitMs: 0,
          },
        });
      }
      if (tracker) {
        tracker.backgroundBlocked = { approvalId: approval.id, toolTitle };
      }
      this.permissionBridge.onInboxUpdated?.(approval.id);
      const pooled = this.pool.get(workSessionId);
      if (pooled && pooled.client.isAlive()) {
        try {
          pooled.client.cancel(req.sessionId);
        } catch (cancelErr) {
          void cancelErr;
        }
        // B5: Guarantee bounded child-process release even if an agent ignores `session/cancel`.
        if (tracker && !tracker.backgroundReleaseTimer) {
          tracker.backgroundReleaseTimer = setTimeout(() => {
            if (pooled.client.isAlive()) {
              void pooled.client.close(500);
            }
          }, 1500);
          tracker.backgroundReleaseTimer.unref?.();
        }
      }
      return { outcome: { outcome: "cancelled" } };
    }

    return new Promise<AcpPermissionResponse>((resolve) => {
      const expiryTimer = setTimeout(() => {
        this.expirePendingPermission(approval.id);
      }, Math.max(10, ttlMs));
      expiryTimer.unref?.();
      this.pendingPermissions.set(approval.id, {
        approvalId: approval.id,
        workSessionId,
        agentId,
        toolTitle,
        toolCallId: req.toolCall?.toolCallId ?? null,
        options: req.options,
        permissionFamilyKey,
        resolve,
        traceId,
        spanId: permSpanId,
        requestedAtMs,
        expiresAtMs,
        expiryTimer,
        acpRequestId: req.requestId,
      });
      this.permissionBridge!.onInboxUpdated?.(approval.id);
    });
  }

  private isAttemptStillAuthorized(starting: StartingAcpAttempt, request: TaskExecutionRequest): boolean {
    if (starting.cancelled) return false;
    if (request.isAuthorized && !request.isAuthorized()) return false;
    return true;
  }

  private async acquireOrCreateSession(
    request: TaskExecutionRequest,
    agentConfig: ResolvedAcpAgentConfig,
    starting: StartingAcpAttempt,
    onFrame?: (event: AcpRawFrameEvent) => void,
  ): Promise<{ pooled: PooledAcpSession; effectiveMode: AcpExecutionMode; isNewSession: boolean } | { aborted: true }> {
    const workSessionId = request.workSession.id;
    const agentId = agentConfig.agentId;
    const configured = agentConfig.mode ?? "accept-edits";
    const inferIntent = (worktreeIsolated: boolean): ExecutionModeIntent => {
      if (request.executionModeIntent) return request.executionModeIntent;
      if (configured === "plan") return "readonly";
      if (!worktreeIsolated && this.getTrustProfile() !== "autonomous" && !agentConfig.dangerouslySkipPermissions) {
        return "host_default";
      }
      return "workspace_write";
    };
    const existing = this.pool.get(workSessionId);
    if (existing && existing.agentId === agentId && existing.client.isAlive() && !existing.cancelled) {
      const desiredIntent = inferIntent(Boolean(existing.worktree?.isolated));
      const boundaryMatches = existing.executionIntent === desiredIntent
        && (!request.requireVerifiedBoundary || existing.boundary.verified);
      if (boundaryMatches) {
        if (existing.idleTimer) { clearTimeout(existing.idleTimer); existing.idleTimer = null; }
        if (!this.isAttemptStillAuthorized(starting, request)) return { aborted: true };
        if (onFrame) existing.client.setHandlers({ onFrame });
        const effectiveMode = this.computeEffectiveMode(Boolean(existing.worktree?.isolated), existing.agentConfig, desiredIntent);
        return { pooled: existing, effectiveMode, isNewSession: false };
      }
    }
    if (existing) {
      await this.evictSession(workSessionId, true);
    }
    if (!this.isAttemptStillAuthorized(starting, request)) return { aborted: true };

    const baseEnv = this.config.env ?? process.env;
    const launch = buildAcpLaunchSpec(
      {
        agentId,
        binaryPath: agentConfig.binaryPath,
        customArgs: agentConfig.customArgs,
        sandbox: agentConfig.sandbox,
        dangerouslySkipPermissions: agentConfig.dangerouslySkipPermissions,
      },
      baseEnv,
    );
    if (!launch.binaryPath) {
      throw new Error(`${launch.preset.displayName} 未安装或路径无效。安装方式：${launch.preset.installCommand}`);
    }

    const requestedCwd = request.cwd || this.config.defaultCwd || process.cwd();
    const explicitWorktreePath = request.worktreePath?.trim() || "";
    let worktree: WorktreeHandle | null = null;
    let execCwd = requestedCwd;

    if (explicitWorktreePath) {
      if (!fs.existsSync(explicitWorktreePath) || !fs.statSync(explicitWorktreePath).isDirectory()) {
        throw new Error(
          `隔离工作树目录已不存在（可能已在提案结束或驳回后清理）：${explicitWorktreePath}。无法原地继续，请在「自主进化记录」中点击「重试」或重新发起任务。`,
        );
      }
      execCwd = explicitWorktreePath;
      starting.externallyManagedWorktree = true;
      const isActualGitWorktree = fs.existsSync(path.join(explicitWorktreePath, ".git"));
      const reusedBaseCommit = isActualGitWorktree ? await readWorktreeHeadCommitAsync(explicitWorktreePath) : null;
      worktree = {
        isolated: isActualGitWorktree,
        repoRoot: requestedCwd,
        worktreePath: explicitWorktreePath,
        baseCommit: reusedBaseCommit,
      };
    } else if (agentConfig.worktreeIsolation) {
      if (!fs.existsSync(requestedCwd) || !fs.statSync(requestedCwd).isDirectory()) {
        throw new Error(`工作目录不存在，无法创建隔离工作树：${requestedCwd}。`);
      }
      const wtBase = this.config.worktreesBaseDir ?? path.join(path.dirname(requestedCwd), "worktrees");
      const wtId = `${workSessionId}-${request.attemptId ?? crypto.randomUUID().slice(0, 8)}`;
      worktree = prepareWorktreeIsolation({ targetDir: requestedCwd, worktreesBaseDir: wtBase, label: wtId });
      execCwd = worktree.worktreePath;
    }
    if (!fs.existsSync(execCwd) || !fs.statSync(execCwd).isDirectory()) {
      throw new Error(`工作目录不存在，无法启动外部代理（${agentId}）：${execCwd}。`);
    }
    starting.worktree = worktree;

    if (!this.isAttemptStillAuthorized(starting, request)) {
      if (worktree?.isolated && !starting.externallyManagedWorktree) cleanupWorktreeIsolation(worktree, { force: false });
      return { aborted: true };
    }

    const client = new AcpStdioClient({
      command: launch.binaryPath,
      args: launch.args,
      cwd: execCwd,
      baseEnv: augmentAcpLaunchEnv(baseEnv, launch.binaryPath),
      allowGeminiApiKey: agentId === "agy",
      onFrame,
      onExit: () => {
        const cur = this.pool.get(workSessionId);
        if (cur?.client === client) {
          this.sessionAllowedKeys.delete(workSessionId);
          this.cancelPendingPermissionsForSession(workSessionId, "ACP child process exited unexpectedly.");
          if (cur.idleTimer) clearTimeout(cur.idleTimer);
          this.pool.delete(workSessionId);
        }
      },
    });
    starting.client = client;

    const abortStartup = async () => {
      await client.close(1000);
      if (worktree?.isolated && !starting.externallyManagedWorktree) cleanupWorktreeIsolation(worktree, { force: false });
      return { aborted: true as const };
    };

    try {
      const init = await client.initialize();
      if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();

      const mcpServers = this.config.mcpServers ?? [];
      let acpSessionId: string | null = null;
      let sessionModes: AcpSessionNewResult["modes"] | undefined;
      let isNewSession = false;

      if (request.externalConversationId && init.agentCapabilities?.loadSession !== false) {
        try {
          const loaded = await client.loadSession({
            sessionId: request.externalConversationId,
            cwd: execCwd,
            mcpServers,
          });
          acpSessionId = loaded.sessionId || request.externalConversationId;
          sessionModes = loaded.modes;
        } catch (err) {
          if (isRecoverableSessionLoadError(err)) {
            onFrame?.({
              direction: "meta",
              eventKind: "session_load_fallback",
              method: "session/load",
              payload: {
                previousSessionId: request.externalConversationId,
                code: err instanceof AcpRpcError ? err.code : null,
                message: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
              },
            });
            acpSessionId = null;
          } else {
            throw err;
          }
        }
        if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();
      }

      if (!acpSessionId) {
        const created = await client.newSession({ cwd: execCwd, mcpServers });
        acpSessionId = created.sessionId;
        sessionModes = created.modes;
        isNewSession = true;
        if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();
      }

      const configWarnings: string[] = [];
      const recordConfigWarning = (label: string, err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        const entry = `${label}: ${msg.slice(0, 200)}`;
        configWarnings.push(entry);
        onFrame?.({
          direction: "meta",
          eventKind: "config_warning",
          method: label,
          payload: { warning: entry },
        });
      };

      const executionIntent = inferIntent(Boolean(worktree?.isolated));
      const effectiveMode = this.computeEffectiveMode(Boolean(worktree?.isolated), agentConfig, executionIntent);
      const modePlan = selectNegotiatedAcpMode({
        availableModes: sessionModes?.availableModes,
        currentModeId: sessionModes?.currentModeId,
        intent: executionIntent,
        configuredMode: effectiveMode,
      });

      let negotiatedMode: string | null = modePlan.matchedModeId;
      let modeSetFailed = false;
      let modeErrorDetail: string | null = null;
      if (!modePlan.matchedModeId) {
        modeSetFailed = true;
        modeErrorDetail = modePlan.reason;
        recordConfigWarning(`session/set_mode(${executionIntent})`, new Error(modePlan.reason));
      } else if (!modePlan.alreadyActive) {
        try {
          await client.setMode(acpSessionId, modePlan.matchedModeId);
        } catch (err) {
          modeSetFailed = true;
          modeErrorDetail = err instanceof Error ? err.message : String(err);
          negotiatedMode = sessionModes?.currentModeId ?? null;
          recordConfigWarning(`session/set_mode(${modePlan.matchedModeId})`, err);
        }
      }
      if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();

      const boundaryEnv: ExecutionBoundary["environment"] = executionIntent === "readonly"
        ? "readonly"
        : (worktree?.isolated ? "isolated" : "host");
      const modeVerified = Boolean(modePlan.matchedModeId) && !modeSetFailed;
      const hasGitBoundary = Boolean(worktree?.isolated) && fs.existsSync(path.join(execCwd, ".git"));
      // B3: Sandbox is only verified when either the CLI actually received `--sandbox`
      // (`preset.supportsSandboxFlag && agentConfig.sandbox`) OR the agent negotiated a true
      // provider-sandboxed mode (`workspace-write` / verified readonly mode) from `availableModes`.
      const cliSandboxActive = launch.args.includes("--sandbox");
      const modeSandboxActive = modeVerified && modePlan.fromAvailableModes && isVerifiedIsolatedWriteModeId(negotiatedMode);
      const readonlyModeVerified = modeVerified && isVerifiedReadonlyModeId(negotiatedMode);
      const effectiveSandboxed = boundaryEnv === "readonly"
        ? readonlyModeVerified
        : (cliSandboxActive || modeSandboxActive);
      const boundaryVerified = boundaryEnv === "readonly"
        ? readonlyModeVerified
        : boundaryEnv === "isolated"
          ? (hasGitBoundary && modeVerified && (cliSandboxActive || modeSandboxActive))
          : false;
      const verificationDetail = modeSetFailed
        ? `mode_negotiation_failed:${modeErrorDetail ?? modePlan.reason}`
        : boundaryEnv === "isolated" && !hasGitBoundary
          ? "git_boundary_missing"
          : boundaryEnv === "isolated" && !cliSandboxActive && !modeSandboxActive
            ? `sandbox_unverified:${negotiatedMode ?? "none"}`
            : `${modePlan.reason}:${negotiatedMode ?? "none"}`;
      const boundary: ExecutionBoundary = {
        environment: boundaryEnv,
        readRoots: [execCwd],
        writeRoots: boundaryEnv === "readonly" ? [] : [execCwd, "/tmp", "/private/tmp"],
        network: "restricted",
        credentials: "none",
        sandboxed: effectiveSandboxed,
        verified: boundaryVerified,
        negotiatedMode,
        verificationDetail,
      };

      if (request.requireVerifiedBoundary === true && !boundary.verified) {
        const isolationErr = new Error(
          `ACP 代理（${agentId}）无法建立所需的「${boundaryEnv}」验证隔离边界（${boundary.verificationDetail}），已中止以防止静默降级。`,
        ) as Error & { code?: string };
        isolationErr.code = "isolation_unavailable";
        throw isolationErr;
      }

      if (agentConfig.model?.trim()) {
        try {
          await client.setConfigOption(acpSessionId, "model", agentConfig.model.trim());
        } catch (err) {
          recordConfigWarning(`session/set_config_option(model=${agentConfig.model.trim()})`, err);
        }
        if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();
      }
      if (agentConfig.effort && EFFORT_TO_THOUGHT_LEVEL[agentConfig.effort]) {
        try {
          await client.setConfigOption(acpSessionId, "thought_level", EFFORT_TO_THOUGHT_LEVEL[agentConfig.effort]);
        } catch (err) {
          recordConfigWarning(`session/set_config_option(thought_level=${EFFORT_TO_THOUGHT_LEVEL[agentConfig.effort]})`, err);
        }
        if (!this.isAttemptStillAuthorized(starting, request)) return await abortStartup();
      }

      const pooled: PooledAcpSession = {
        workSessionId,
        agentId,
        agentConfig,
        client,
        acpSessionId,
        cwd: execCwd,
        worktree,
        externallyManagedWorktree: starting.externallyManagedWorktree,
        executionIntent,
        negotiatedMode,
        boundary,
        busy: false,
        cancelled: false,
        idleTimer: null,
        ...(configWarnings.length > 0 ? { configWarnings } : {}),
      };
      this.pool.set(workSessionId, pooled);
      return { pooled, effectiveMode, isNewSession };
    } catch (err) {
      if (!this.isAttemptStillAuthorized(starting, request)) {
        return await abortStartup();
      }
      await client.close(1000);
      if (worktree?.isolated && !starting.externallyManagedWorktree) cleanupWorktreeIsolation(worktree, { force: false });
      throw err;
    }
  }

  private computeEffectiveMode(
    isWorktreeIsolated: boolean,
    agentConfig: ResolvedAcpAgentConfig,
    executionIntent?: ExecutionModeIntent,
  ): AcpExecutionMode {
    if (executionIntent === "readonly") return "plan";
    if (executionIntent === "host_default") return "default";
    const configured = agentConfig.mode ?? "accept-edits";
    if (agentConfig.dangerouslySkipPermissions) return configured;
    if (configured === "plan") return "plan";
    // Outside an isolated Git worktree, keep non-autonomous subprocesses in `default` so tool calls route through
    // Mori's unified permission policy (`deny > ask > allow`, hard red-lines, and `balanced` auto-approvals).
    if (!isWorktreeIsolated && this.getTrustProfile() !== "autonomous") return "default";
    return configured;
  }

  public async execute(request: TaskExecutionRequest): Promise<AcpTaskExecutionResult> {
    // C08 Hard-budget gate
    if (request.requireHardBudgetCap) {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        error: "Hard budget cap requested (C08), but external ACP executor only supports observable usage (budgetCapMode='observable').",
      };
    }
    // V05 Restricted data isolation
    if (request.dataClass === "restricted" && !request.allowRestrictedModelEgress) {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        error: "Restricted data cannot be dispatched to external ACP agent without explicit user opt-in (V05).",
      };
    }

    const workSessionId = request.workSession.id;
    const taskRevision = request.workSession.taskRevision ?? 1;
    const agentId = this.resolveAgentId(request.agentId);
    const agentConfig = this.resolveAgentRuntimeConfig(agentId);
    if (!agentConfig.enabled) {
      return {
        outputText: "",
        toolExecutions: [],
        aborted: false,
        agentId,
        nodeId: agentConfig.nodeId,
        error: `ACP agent '${agentId}' is disabled in executor settings.`,
      };
    }
    const attemptId = request.attemptId ?? crypto.randomUUID().slice(0, 10);

    const activeTrace = getCurrentTraceContext();
    let traceId = activeTrace?.traceId ?? null;
    const parentSpanId = activeTrace?.spanId ?? null;
    let ownsRun = false;
    if (this.traceStore && !traceId) {
      traceId = this.traceStore.startRun({ rootKind: "user_turn", sessionId: workSessionId, taskId: workSessionId, taskRevision }).traceId;
      ownsRun = true;
    }
    const acpSpanId = this.traceStore && traceId ? newSpanId() : null;
    if (this.traceStore && traceId && acpSpanId) {
      this.traceStore.startSpan({
        spanId: acpSpanId,
        traceId,
        parentSpanId,
        kind: "acp_execute",
        name: `acp.execute.${agentId}`,
        status: "running",
        sessionId: workSessionId,
        taskId: workSessionId,
        taskRevision,
        attemptId,
        summary: { agentId, workSessionId, attemptId },
      });
    }
    const frameRecorder = this.traceStore && traceId && acpSpanId
      ? new AcpFrameRecorder({
          traceStore: this.traceStore,
          traceId,
          spanId: acpSpanId,
          workSessionId,
          attemptId,
          agentId,
        })
      : null;
    const onFrame = frameRecorder ? (ev: AcpRawFrameEvent) => frameRecorder.record(ev) : undefined;
    let acpAgentsContractInjected = false;
    let acpAgentsContractHash: string | null = null;
    const finalizeAcpTrace = (info: {
      status: "ok" | "error" | "aborted" | "paused";
      stopReason?: string | null;
      error?: string | null;
      errorCode?: string | null;
      pooled?: PooledAcpSession | null;
      wtSummary?: ReturnType<typeof inspectWorktreeChanges> | null;
    }) => {
      const client = info.pooled?.client ?? starting.client ?? null;
      const exitInfo = client?.getExitInfo() ?? null;
      const stderrTail = client?.getStderrTail() ?? "";
      const stderrHash = stderrTail ? crypto.createHash("sha256").update(stderrTail, "utf8").digest("hex").slice(0, 16) : null;
      if (stderrTail && frameRecorder) {
        frameRecorder.record({
          direction: "meta",
          eventKind: "stderr",
          method: "process/stderr",
          payload: { stderrHash, tail: stderrTail.slice(-1500) },
        });
      }
      const wtInfo = info.pooled?.worktree
        ? {
            isolated: info.pooled.worktree.isolated,
            nodeId: agentConfig.nodeId,
            agentId,
            baseCommit: info.wtSummary?.baseCommit ?? info.pooled.worktree.baseCommit ?? null,
            headCommit: info.wtSummary?.headCommit ?? null,
            changedFilesCount: info.wtSummary?.changedFiles.length ?? 0,
            diffStat: (info.wtSummary?.diffStat ?? "").slice(0, 1000),
          }
        : null;
      if (wtInfo && frameRecorder) {
        frameRecorder.record({
          direction: "meta",
          eventKind: "worktree_snapshot",
          method: "worktree/snapshot",
          payload: wtInfo,
        });
      }
      const recSummary = frameRecorder?.finalize({
        status: info.status,
        stopReason: info.stopReason ?? null,
        error: info.error ?? null,
        exitCode: exitInfo?.code ?? null,
        exitSignal: exitInfo?.signal ?? null,
        worktree: wtInfo,
      });
      if (this.traceStore && traceId && acpSpanId) {
        const spanStatus = info.status === "ok" ? "ok" : info.status === "aborted" ? "aborted" : info.status === "paused" ? "ok" : "error";
        const resolvedErrorCode = info.errorCode !== undefined
          ? info.errorCode
          : (info.status === "error" ? "acp_execution_error" : info.status === "paused" ? `acp_${info.stopReason ?? "paused"}` : null);
        this.traceStore.finishSpan({
          spanId: acpSpanId,
          traceId,
          status: spanStatus,
          errorCode: resolvedErrorCode,
          summaryPatch: {
            agentId,
            acpSessionId: info.pooled?.acpSessionId ?? null,
            childPid: client?.pid ?? null,
            exitCode: exitInfo?.code ?? null,
            exitSignal: exitInfo?.signal ?? null,
            stderrHash,
            stopReason: info.stopReason ?? null,
            error: info.error ? info.error.slice(0, 300) : null,
            ...(info.pooled?.configWarnings?.length ? { configWarnings: info.pooled.configWarnings } : {}),
            agentsContractInjected: acpAgentsContractInjected,
            ...(acpAgentsContractHash ? { agentsContractHash: acpAgentsContractHash } : {}),
            worktree: wtInfo,
            ...(recSummary
              ? {
                  frameCount: recSummary.frameCount,
                  criticalFrameCount: recSummary.criticalFrameCount,
                  coalescedFrameCount: recSummary.coalescedFrameCount,
                  lastFrameSeq: recSummary.lastFrameSeq,
                  lastFrameMethod: recSummary.lastFrameMethod,
                  lastFrameEventKind: recSummary.lastFrameEventKind,
                  framesBlobHash: recSummary.framesBlobHash,
                }
              : {}),
          },
        });
        if (ownsRun) this.traceStore.finishRun(traceId, spanStatus === "ok" ? "ok" : spanStatus);
      }
    };

    // Register cancellable startup record BEFORE the very first await so cancel() during initialize ALWAYS wins!
    const starting: StartingAcpAttempt = {
      workSessionId,
      attemptId,
      cancelled: false,
      client: null,
      worktree: null,
      externallyManagedWorktree: false,
    };
    this.starting.set(workSessionId, starting);

    let pooled: PooledAcpSession;
    let effectiveMode: AcpExecutionMode;
    let isNewSession = false;
    try {
      const acquired = await this.acquireOrCreateSession(request, agentConfig, starting, onFrame);
      if ("aborted" in acquired) {
        finalizeAcpTrace({ status: "aborted", stopReason: "cancelled_during_startup" });
        return { outputText: "", toolExecutions: [], aborted: true, agentId, nodeId: agentConfig.nodeId };
      }
      pooled = acquired.pooled;
      effectiveMode = acquired.effectiveMode;
      isNewSession = acquired.isNewSession;
    } catch (err) {
      if (starting.cancelled || (request.isAuthorized && !request.isAuthorized())) {
        finalizeAcpTrace({ status: "aborted", stopReason: "cancelled_during_startup" });
        return { outputText: "", toolExecutions: [], aborted: true, agentId, nodeId: agentConfig.nodeId };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const errCode = (err as Error & { code?: string })?.code === "isolation_unavailable"
        ? "isolation_unavailable"
        : "acp_startup_error";
      finalizeAcpTrace({ status: "error", error: errMsg, errorCode: errCode });
      return {
        outputText: "",
        finalMessageText: "",
        toolExecutions: [],
        aborted: false,
        error: errMsg,
        outcome: deriveAcpExecutionOutcome({
          taskId: workSessionId,
          attemptId,
          taskRevision,
          stopReason: errCode,
          cancelled: false,
          promptError: errMsg,
          promptErrorCode: errCode,
          permissionExpiredCount: 0,
          permissionDeniedCount: 0,
          changedFiles: [],
          toolSucceededCount: 0,
          toolFailedCount: 0,
          finalMessageText: "",
        }),
        agentId,
        nodeId: agentConfig.nodeId,
      };
    } finally {
      if (this.starting.get(workSessionId) === starting) {
        this.starting.delete(workSessionId);
      }
    }

    // Final synchronous fence RIGHT BEFORE sending `session/prompt` (never dispatch after cancel/supersede!)
    if (starting.cancelled || pooled.cancelled || (request.isAuthorized && !request.isAuthorized())) {
      finalizeAcpTrace({ status: "aborted", stopReason: "cancelled_before_prompt", pooled });
      await this.evictSession(workSessionId, true);
      return { outputText: "", finalMessageText: "", toolExecutions: [], aborted: true, agentId, nodeId: agentConfig.nodeId };
    }

    pooled.busy = true;
    const turnTracker: AcpTurnPermissionTracker = {
      expiredCount: 0,
      deniedCount: 0,
      recoveredAfterFailure: false,
      deniedToolCallIds: new Set(),
      lastFailure: null,
      backgroundBlocked: null,
      backgroundReleaseTimer: null,
      decisionSourceByToolCallId: new Map(),
    };
    this.activeTurnTrackers.set(workSessionId, turnTracker);
    const textParts: string[] = [];
    const finalTurnTextParts: string[] = [];
    const diffPaths = new Set<string>();
    const pendingMutatingPathsByToolCall = new Map<string, Set<string>>();
    const toolMap = new Map<string, ToolExecutionRecord>();
    const toolCallHints = new Map<string, AcpToolCallInfo>();
    const toolSpans = new Map<string, { spanId: string; finished: boolean; toolName: string; toolKind: string }>();
    const persistedExecutionIds = new Map<string, string>();
    const persistedSnapshots = new Map<string, { status: ToolExecutionStatus; result: string | null; errorText: string | null }>();
    const startedAt = new Date().toISOString();

    const resolveToolDecisionSource = (tcId: string, hadStatusUpdate: boolean): AcpPermissionDecisionSource => {
      const recorded = turnTracker.decisionSourceByToolCallId.get(tcId);
      if (recorded) return recorded;
      return hadStatusUpdate ? "provider_native" : "unobserved";
    };
    const decisionSourceToPermissionMode = (source: AcpPermissionDecisionSource): ToolExecutionRecord["permissionMode"] => {
      if (source === "explicit_approval") return "single_approval";
      if (source === "isolated_execution") return "scoped";
      return "auto_allow";
    };

    const syncAcpToolSpan = (
      tcId: string,
      record: ToolExecutionRecord,
      toolKind: string,
    ) => {
      if (!this.traceStore || !traceId || !acpSpanId) return;
      let entry = toolSpans.get(tcId);
      if (!entry) {
        const spanId = newSpanId();
        entry = { spanId, finished: false, toolName: record.toolName, toolKind };
        toolSpans.set(tcId, entry);
        this.traceStore.startSpan({
          spanId,
          traceId,
          parentSpanId: acpSpanId,
          kind: "acp_tool",
          name: record.toolName,
          status: "running",
          sessionId: workSessionId,
          taskId: workSessionId,
          taskRevision,
          attemptId,
          summary: {
            agentId,
            toolCallId: tcId,
            toolName: record.toolName,
            toolKind,
            sideEffect: record.sideEffect,
            args: record.args,
          },
        });
      } else {
        entry.toolName = record.toolName;
        entry.toolKind = toolKind;
      }

      if (!entry.finished && (record.status === "completed" || record.status === "failed" || record.status === "rejected")) {
        entry.finished = true;
        const preview = typeof record.result === "string"
          ? record.result.slice(0, 300)
          : (record.result == null ? null : redactAcpPreviewText(JSON.stringify(record.result), 300));
        const decisionSource = resolveToolDecisionSource(tcId, true);
        this.traceStore.finishSpan({
          spanId: entry.spanId,
          traceId,
          status: record.status === "completed" ? "ok" : record.status === "rejected" ? "aborted" : "error",
          errorCode: record.status === "failed" ? "acp_tool_failed" : record.status === "rejected" ? "acp_tool_rejected" : null,
          summaryPatch: {
            toolName: record.toolName,
            toolKind,
            status: record.status,
            executionId: record.id,
            decisionSource,
            resultPreview: preview,
            errorText: record.errorText ? record.errorText.slice(0, 300) : null,
          },
        });
      }
    };

    const syncExecutionToLedger = (
      tcId: string,
      record: ToolExecutionRecord,
    ): string => {
      const ledger = this.permissionBridge?.ledger;
      if (!ledger) return record.id;
      const existingId = persistedExecutionIds.get(tcId);
      const previewResult = typeof record.result === "string" ? record.result : (record.result == null ? null : redactAcpPreviewText(JSON.stringify(record.result), MAX_ACP_RESULT_PREVIEW_CHARS));
      const nextSnap = { status: record.status, result: previewResult, errorText: record.errorText };
      try {
        if (!existingId) {
          const created = ledger.createExecution({
            sessionId: workSessionId,
            messageId: null,
            toolName: record.toolName,
            args: record.args,
            argsHash: record.argsHash,
            idempotencyKey: record.idempotencyKey,
            taskId: workSessionId,
            taskRevision,
            attemptId,
            permissionMode: record.permissionMode,
            status: "pending",
            approvalState: "not_required",
            executionState: "dispatching",
            sideEffect: record.sideEffect,
            dataClass: request.dataClass,
          });
          persistedExecutionIds.set(tcId, created.id);
          persistedSnapshots.set(tcId, { status: "pending", result: null, errorText: null });
          if (record.status !== "pending" || previewResult !== null || record.errorText !== null) {
            ledger.transitionExecution(created.id, record.status, {
              result: previewResult,
              errorText: record.errorText,
              approvalState: record.status === "rejected" ? "rejected" : "not_required",
              executionState: statusToExecutionState(record.status),
            });
            persistedSnapshots.set(tcId, nextSnap);
          }
          return created.id;
        }
        const prevSnap = persistedSnapshots.get(tcId);
        if (
          !prevSnap
          || prevSnap.status !== nextSnap.status
          || prevSnap.result !== nextSnap.result
          || prevSnap.errorText !== nextSnap.errorText
        ) {
          ledger.transitionExecution(existingId, record.status, {
            result: previewResult,
            errorText: record.errorText,
            approvalState: record.status === "rejected" ? "rejected" : "not_required",
            executionState: statusToExecutionState(record.status),
          });
          persistedSnapshots.set(tcId, nextSnap);
        }
        return existingId;
      } catch {
        // Best-effort live persistence; WorkSessionManager also persists any unrecorded executions on turn completion.
        return existingId ?? record.id;
      }
    };

    const onUpdate = (event: AcpSessionUpdateEvent) => {
      if (event.sessionId && event.sessionId !== pooled.acpSessionId) return;
      const u = event.update;
      const kind = u.sessionUpdate;
      if (kind === "agent_message_chunk") {
        const text = !Array.isArray(u.content) && typeof u.content?.text === "string" ? u.content.text : "";
        if (text) {
          textParts.push(text);
          finalTurnTextParts.push(text);
          request.onProgress?.({ textDelta: text, conversationId: pooled.acpSessionId });
        }
        return;
      }
      if (kind === "agent_thought_chunk") {
        const thought = !Array.isArray(u.content) && typeof u.content?.text === "string" ? u.content.text : "";
        if (thought) {
          request.onProgress?.({ thoughtDelta: thought, conversationId: pooled.acpSessionId });
        }
        return;
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        if (kind === "tool_call") {
          // Reset final turn buffer whenever a new tool call begins so pre-tool narration
          // never pollutes `finalMessageText`.
          finalTurnTextParts.length = 0;
        }
        const tcId = u.toolCallId || `acp_tc_${toolMap.size + 1}`;
        const prev = toolMap.get(tcId);
        const hint = u.toolCallId ? toolCallHints.get(u.toolCallId) : undefined;
        const looksLikeRawShellTitle = (val: string | undefined): boolean =>
          Boolean(val && (val.length > 48 || /(?:^|[\s"'`])(?:cd|python3?|curl|bun|npm|npx|git|sh|bash|zsh|rg|grep|sed|awk|ls|cat|find)\s/i.test(val)));
        const sanitizedTitle = looksLikeRawShellTitle(u.title) ? (u.kind || "exec_command") : u.title;
        const sanitizedHintTitle = looksLikeRawShellTitle(hint?.title) ? (hint?.kind || "exec_command") : hint?.title;
        const explicitLabel = u.name || sanitizedTitle || u.kind;
        const rawLabel = explicitLabel || (prev ? "" : (hint?.name || sanitizedHintTitle || hint?.kind || "tool"));
        const toolName = rawLabel
          ? `acp:${agentId}:${rawLabel.trim().slice(0, 80)}`
          : (prev?.toolName ?? `acp:${agentId}:tool`);

        const { args, extractedCommand, toolKind } = buildStructuredAcpToolArgs(u, prev?.args, hint);
        const status = normalizeAcpToolStatus(u.status, prev?.status);

        const freshPreview = extractAcpResultPreview(u);
        const resultPreview = freshPreview ?? (typeof prev?.result === "string" ? prev.result : prev?.result ?? null);
        const errorText = status === "failed" || status === "rejected"
          ? (freshPreview || (typeof prev?.errorText === "string" && prev.errorText ? prev.errorText : (status === "rejected" ? "ACP tool rejected" : "ACP tool failed")))
          : null;
        const isReadOnly = toolKind === "read"
          || toolKind === "search"
          || toolKind === "think"
          || (extractedCommand !== null && isSafeReadOnlyShellCommand(extractedCommand));
        const sideEffect = prev ? (prev.sideEffect && !isReadOnly) : !isReadOnly;

        const prevShortName = prev?.toolName ? prev.toolName.replace(/^acp:[^:]+:/, "") : "";
        const effectiveToolName = (u.name || hint?.name || rawLabel || prevShortName).trim().toLowerCase();
        const isMutatingFileTool = !isReadOnly && (
          isEditAcpRequest(toolKind, effectiveToolName)
          || DELETE_TOOL_KINDS.has(toolKind)
          || DELETE_TOOL_NAME_RE.test(effectiveToolName)
        );
        // B1 + B9: Stage mutating paths by toolCallId while pending/running so locations emitted
        // on `tool_call` (pending) are preserved when `tool_call_update` (completed) omits locations,
        // while failed/rejected/denied tools discard staged paths and NEVER pollute `changedFiles`.
        const observedMutatingPaths: string[] = [];
        if (isMutatingFileTool) {
          if (Array.isArray(u.locations)) {
            for (const loc of u.locations) {
              if (!loc.path) continue;
              const normalized = normalizeAcpDiffPath(loc.path, pooled.cwd);
              if (normalized) observedMutatingPaths.push(normalized);
            }
          }
          if (Array.isArray(hint?.locations)) {
            for (const loc of hint.locations) {
              if (!loc.path) continue;
              const normalized = normalizeAcpDiffPath(loc.path, pooled.cwd);
              if (normalized) observedMutatingPaths.push(normalized);
            }
          }
        }
        if (Array.isArray(u.content)) {
          for (const block of u.content) {
            if (block.type === "diff" && block.path) {
              const normalized = normalizeAcpDiffPath(block.path, pooled.cwd);
              if (normalized) observedMutatingPaths.push(normalized);
            }
          }
        }
        if (status === "failed" || status === "rejected") {
          pendingMutatingPathsByToolCall.delete(tcId);
        } else if (status === "completed") {
          const staged = pendingMutatingPathsByToolCall.get(tcId);
          if (staged) {
            for (const p of staged) diffPaths.add(p);
            pendingMutatingPathsByToolCall.delete(tcId);
          }
          for (const p of observedMutatingPaths) diffPaths.add(p);
          if (
            prev?.status !== "completed"
            && (turnTracker.deniedCount > 0 || turnTracker.expiredCount > 0)
            && !turnTracker.deniedToolCallIds.has(tcId)
            && !isReadOnly
          ) {
            turnTracker.recoveredAfterFailure = true;
          }
        } else if (observedMutatingPaths.length > 0) {
          let staged = pendingMutatingPathsByToolCall.get(tcId);
          if (!staged) {
            staged = new Set<string>();
            pendingMutatingPathsByToolCall.set(tcId, staged);
          }
          for (const p of observedMutatingPaths) staged.add(p);
        }

        const decisionSource = resolveToolDecisionSource(tcId, status !== "pending");
        const now = new Date().toISOString();
        const draftRecord: ToolExecutionRecord = {
          id: persistedExecutionIds.get(tcId) ?? prev?.id ?? tcId,
          sessionId: workSessionId,
          messageId: null,
          toolName,
          args,
          argsHash: crypto.createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 16),
          idempotencyKey: `${workSessionId}:${attemptId}:${tcId}`,
          taskId: workSessionId,
          taskRevision,
          attemptId,
          permissionMode: decisionSourceToPermissionMode(decisionSource),
          sideEffect,
          status,
          approvalState: status === "rejected" ? "rejected" : "not_required",
          executionState: statusToExecutionState(status),
          dataClass: request.dataClass,
          result: resultPreview,
          errorText,
          createdAt: prev?.createdAt ?? now ?? startedAt,
          updatedAt: now,
        };
        const persistedId = syncExecutionToLedger(tcId, draftRecord);
        const finalRecord: ToolExecutionRecord = persistedId !== draftRecord.id
          ? { ...draftRecord, id: persistedId }
          : draftRecord;
        toolMap.set(tcId, finalRecord);
        syncAcpToolSpan(tcId, finalRecord, toolKind);
        request.onProgress?.({ toolName, stepState: status, conversationId: pooled.acpSessionId });
      }
    };

    pooled.client.setHandlers({
      onSessionUpdate: onUpdate,
      onFrame,
      onPermissionRequest: (permReq) => {
        if (permReq.toolCall?.toolCallId) {
          toolCallHints.set(permReq.toolCall.toolCallId, permReq.toolCall);
        }
        return this.handlePermissionRequest(
          workSessionId,
          agentId,
          taskRevision,
          attemptId,
          request.dataClass,
          permReq,
          { traceId, parentSpanId: acpSpanId, rootKind: activeTrace?.rootKind ?? "user_turn" },
          agentConfig.dangerouslySkipPermissions,
          {
            effectiveMode,
            cwd: pooled.cwd,
            worktreeIsolated: Boolean(pooled.worktree?.isolated),
            worktreePath: pooled.worktree?.worktreePath ?? null,
            boundary: pooled.boundary,
            backgroundApprovalPolicy: request.backgroundApprovalPolicy ?? "wait",
            tracker: turnTracker,
          },
        );
      },
    });

    const timeoutMs = Math.max(30, agentConfig.timeoutSec) * 1000;
    const hardStallMs = this.config.hardStallMs !== undefined
      ? this.config.hardStallMs
      : (this.config.hardStallSec !== undefined ? this.config.hardStallSec * 1000 : 180_000);
    const softStallMs = this.config.softStallMs !== undefined
      ? this.config.softStallMs
      : (this.config.softStallSec !== undefined
          ? this.config.softStallSec * 1000
          : (hardStallMs > 0 ? Math.min(90_000, Math.floor(hardStallMs / 2)) : 0));
    let promptError: string | undefined;
    let promptErrorCode: string | null = null;
    let stallPauseDetail: string | undefined;
    let stopReason = "unknown";
    let usage: ExternalExecutorUsage | undefined;

    const acpPrompt = isNewSession
      ? prependAcpAgentsContract(request.prompt, request.agentsContract)
      : { prompt: request.prompt, injected: false, contractHash: null };
    acpAgentsContractInjected = acpPrompt.injected;
    acpAgentsContractHash = acpPrompt.contractHash;
    if (acpPrompt.injected) {
      onFrame?.({
        direction: "meta",
        eventKind: "agents_contract_injected",
        method: "session/prompt",
        payload: { contractHash: acpPrompt.contractHash },
      });
    }

    try {
      const promptRes = await pooled.client.prompt(
        pooled.acpSessionId,
        [{ type: "text", text: acpPrompt.prompt }],
        {
          timeoutMs,
          softStallMs,
          hardStallMs,
          isPaused: () => this.hasPendingPermissionForSession(workSessionId),
          onSoftStall: ({ idleMs }) => {
            request.onProgress?.({
              stepState: `stalled:${Math.round(idleMs / 1000)}s`,
              conversationId: pooled.acpSessionId,
            });
          },
        },
      );
      stopReason = typeof promptRes?.stopReason === "string" && promptRes.stopReason.trim()
        ? promptRes.stopReason.trim()
        : "unknown";
      usage = normalizeUsage(promptRes?.usage);
    } catch (err) {
      if (!pooled.cancelled) {
        if (err instanceof AcpPromptStallError) {
          stopReason = "acp_idle_stall";
          promptErrorCode = "acp_idle_stall";
          promptError = err.message;
          stallPauseDetail = `外部编码代理（${agentId}）连续 ${Math.max(1, Math.round(err.idleMs / 1000))} 秒无响应（acp_idle_stall），已中止并保留工作区与会话 ID 以便恢复。`;
        } else if (err instanceof AcpPromptTimeoutError) {
          stopReason = "acp_execution_timeout";
          promptErrorCode = "acp_execution_timeout";
          promptError = err.message;
        } else {
          promptError = err instanceof Error ? err.message : String(err);
        }
      }
    } finally {
      pooled.busy = false;
      if (turnTracker.backgroundReleaseTimer) {
        clearTimeout(turnTracker.backgroundReleaseTimer);
        turnTracker.backgroundReleaseTimer = null;
      }
      this.activeTurnTrackers.delete(workSessionId);
      this.cancelPendingPermissionsForSession(workSessionId, "ACP turn ended.");
    }

    // Finalize any tool calls that emitted only an initial `pending` event before turn completion.
    // B1: Never auto-upgrade a pending tool to `completed` if its permission was denied/expired
    // or if the turn suffered an unrecovered permission denial/expiry.
    const defaultFinalizePendingStatus: ToolExecutionStatus = (
      !promptError
      && !pooled.cancelled
      && !turnTracker.backgroundBlocked
      && stopReason === "end_turn"
      && turnTracker.deniedCount === 0
      && turnTracker.expiredCount === 0
    )
      ? "completed"
      : "failed";
    for (const [tcId, rec] of toolMap.entries()) {
      if (rec.status !== "pending") continue;
      const toolWasDenied = turnTracker.deniedToolCallIds.has(tcId);
      const finalizePendingStatus: ToolExecutionStatus = toolWasDenied ? "rejected" : defaultFinalizePendingStatus;
      const finalizeErrorText = finalizePendingStatus !== "completed"
        ? redactAcpPreviewText(
            toolWasDenied
              ? "ACP tool permission was denied or expired."
              : (promptError || (pooled.cancelled ? "ACP session cancelled." : `ACP turn ended (${stopReason}).`)),
            MAX_ACP_RESULT_PREVIEW_CHARS,
          )
        : null;
      const finalized: ToolExecutionRecord = {
        ...rec,
        status: finalizePendingStatus,
        executionState: statusToExecutionState(finalizePendingStatus),
        errorText: rec.errorText ?? finalizeErrorText,
        updatedAt: new Date().toISOString(),
      };
      const persistedId = syncExecutionToLedger(tcId, finalized);
      const updatedRec = persistedId !== finalized.id ? { ...finalized, id: persistedId } : finalized;
      toolMap.set(tcId, updatedRec);
      const stagedPendingPaths = pendingMutatingPathsByToolCall.get(tcId);
      if (stagedPendingPaths) {
        if (finalizePendingStatus === "completed") {
          for (const p of stagedPendingPaths) diffPaths.add(p);
        }
        pendingMutatingPathsByToolCall.delete(tcId);
      }
      const spanInfo = toolSpans.get(tcId);
      syncAcpToolSpan(tcId, updatedRec, spanInfo?.toolKind ?? "other");
    }
    for (const [tcId, spanInfo] of toolSpans.entries()) {
      if (!spanInfo.finished && this.traceStore && traceId) {
        spanInfo.finished = true;
        const toolWasDenied = turnTracker.deniedToolCallIds.has(tcId);
        const finalStatus = toolWasDenied ? "rejected" : defaultFinalizePendingStatus;
        this.traceStore.finishSpan({
          spanId: spanInfo.spanId,
          traceId,
          status: finalStatus === "completed" ? "ok" : finalStatus === "rejected" ? "aborted" : "error",
          errorCode: finalStatus === "completed" ? null : (toolWasDenied ? "acp_tool_rejected" : "acp_tool_incomplete"),
          summaryPatch: { status: finalStatus, decisionSource: resolveToolDecisionSource(tcId, false) },
        });
      }
    }

    const wtSummary = pooled.worktree ? inspectWorktreeChanges(pooled.worktree) : null;
    for (const f of wtSummary?.changedFiles ?? []) diffPaths.add(f);
    const handoffMetadata = pooled.worktree?.isolated
      ? await buildWorktreeHandoffMetadataAsync({
          worktree: pooled.worktree,
          wtSummary,
          agentConfig: pooled.agentConfig,
          externalConversationId: pooled.acpSessionId,
          extraDiffPaths: diffPaths,
        })
      : undefined;
    const configWarnings = pooled.configWarnings?.length ? [...pooled.configWarnings] : undefined;
    const changedFiles = handoffMetadata ? handoffMetadata.changedFiles : Array.from(diffPaths);
    const diffSummary = (handoffMetadata?.diffStat || wtSummary?.diffStat) || undefined;
    // B5: Preserve auto-managed worktree path when pausing for background approval even if still clean!
    const resolvedWorktreePath = pooled.worktree?.isolated
      && (handoffMetadata?.hasChanges || wtSummary?.hasChanges || Boolean(turnTracker.backgroundBlocked))
      ? pooled.worktree.worktreePath
      : null;
    const resolvedBranch = handoffMetadata?.branch ?? null;
    const resolvedHeadSha = handoffMetadata?.headSha ?? null;
    const toolExecutions = Array.from(toolMap.values());
    const toolSucceededCount = toolExecutions.filter((t) => t.status === "completed").length;
    const toolFailedCount = toolExecutions.filter((t) => t.status === "failed" || t.status === "rejected").length;
    // A2 / Phase 2: Keep `finalMessageText` strictly bound to text emitted after the last tool call
    // (never fall back to earlier process narration `textParts`), so structured consumers never parse narration.
    const finalMessageText = finalTurnTextParts.join("").trim();
    const effectivePromptError = promptError || (!pooled.cancelled && !turnTracker.backgroundBlocked && !pooled.client.isAlive()
      ? "ACP agent exited before completing turn."
      : undefined);

    const outcome = deriveAcpExecutionOutcome({
      taskId: workSessionId,
      attemptId,
      taskRevision,
      stopReason,
      cancelled: pooled.cancelled,
      promptError: effectivePromptError,
      promptErrorCode,
      pauseDetail: stallPauseDetail,
      backgroundApprovalBlocked: turnTracker.backgroundBlocked,
      permissionExpiredCount: turnTracker.expiredCount,
      permissionDeniedCount: turnTracker.deniedCount,
      lastPermissionFailure: turnTracker.lastFailure,
      changedFiles,
      headSha: resolvedHeadSha,
      toolSucceededCount,
      toolFailedCount,
      recoveredAfterPermissionFailure: turnTracker.recoveredAfterFailure,
      finalMessageText,
      negotiatedMode: pooled.negotiatedMode,
      isolationVerified: pooled.boundary.verified,
    });

    const commonMeta = {
      toolExecutions,
      finalMessageText,
      outcome,
      executionBoundary: pooled.boundary,
      pendingApprovalId: turnTracker.backgroundBlocked?.approvalId ?? null,
      stopReason,
      agentId,
      nodeId: pooled.agentConfig.nodeId,
      branch: resolvedBranch,
      worktreeBranch: resolvedBranch,
      headSha: resolvedHeadSha,
      externalConversationId: pooled.acpSessionId,
      worktreePath: resolvedWorktreePath,
      changedFiles: changedFiles.length ? changedFiles : undefined,
      diffSummary,
      handoffMetadata,
      externalUsage: usage,
      ...(configWarnings ? { configWarnings } : {}),
    };

    if (turnTracker.backgroundBlocked) {
      const blockedDetail = outcome.kind === "blocked" ? outcome.detail : "后台任务等待人工审批，已释放执行进程。";
      finalizeAcpTrace({
        status: "paused",
        stopReason: "background_approval_required",
        error: blockedDetail,
        errorCode: "acp_background_approval_required",
        pooled,
        wtSummary,
      });
      // B5: Release the child process cleanly right away while preserving any auto-managed worktree
      // (and any early session/one-shot approvals) so resuming after approval finds the workspace intact.
      await this.evictSession(workSessionId, true, true);
      return {
        ...commonMeta,
        outputText: textParts.join("").trim(),
        aborted: false,
        pauseDetail: blockedDetail,
      };
    }

    if (outcome.kind === "cancelled") {
      finalizeAcpTrace({ status: "aborted", stopReason, pooled, wtSummary });
      return {
        ...commonMeta,
        outputText: textParts.join("").trim(),
        aborted: true,
      };
    }

    if (effectivePromptError || !pooled.client.isAlive()) {
      const errText = effectivePromptError || "ACP agent exited before completing turn.";
      finalizeAcpTrace({
        status: "error",
        stopReason,
        error: errText,
        errorCode: promptErrorCode ?? "acp_execution_error",
        pooled,
        wtSummary,
      });
      await this.evictSession(workSessionId, true);
      return {
        ...commonMeta,
        outputText: textParts.join("").trim(),
        aborted: false,
        error: errText,
        ...(stallPauseDetail ? { pauseDetail: stallPauseDetail } : {}),
      };
    }

    this.scheduleIdleEviction(pooled);

    let finalText = textParts.join("").trim();
    if (handoffMetadata?.hasChanges && pooled.worktree?.isolated) {
      const wtFooterLines = [
        "---",
        "[Git Worktree 隔离改动]",
        `路径：${handoffMetadata.worktreePath}`,
        `节点：${handoffMetadata.nodeId}`,
        `代理：${handoffMetadata.agentId}`,
        `分支：${handoffMetadata.branch ?? "(detached HEAD)"}`,
        handoffMetadata.headSha ? `提交：${handoffMetadata.headSha}` : "",
        `变更文件：${handoffMetadata.changedFiles.join(", ") || "（无）"}`,
        handoffMetadata.diffStat || "",
      ].filter(Boolean);
      finalText = `${finalText}\n\n${wtFooterLines.join("\n")}`.trim();
    }

    if (outcome.kind === "failed") {
      finalizeAcpTrace({ status: "error", stopReason, error: outcome.reason, errorCode: outcome.errorCode ?? "acp_execution_error", pooled, wtSummary });
      return {
        ...commonMeta,
        outputText: finalText,
        aborted: false,
        error: outcome.reason,
      };
    }

    if (outcome.kind === "blocked") {
      const pauseDetail = stopReason === "max_tokens"
        ? "外部编码代理因输出 token 上限（max_tokens）截断，任务未完整交付，已保留部分产物，可恢复继续。"
        : stopReason === "max_turn_requests"
          ? "外部编码代理达到单轮请求上限（max_turn_requests），任务未完成，已保留进度，可恢复继续。"
          : outcome.detail;
      const traceStatus = outcome.reason === "approval_expired" || outcome.reason === "permission_denied" ? "error" : "paused";
      const traceErrorCode = outcome.reason === "approval_expired"
        ? "acp_permission_expired"
        : outcome.reason === "permission_denied"
          ? "acp_permission_denied"
          : `acp_${stopReason}`;
      finalizeAcpTrace({ status: traceStatus, stopReason, error: pauseDetail, errorCode: traceErrorCode, pooled, wtSummary });
      return {
        ...commonMeta,
        outputText: finalText,
        aborted: false,
        exhaustedSteps: outcome.reason === "exhausted_steps",
        pauseDetail,
      };
    }

    finalizeAcpTrace({ status: "ok", stopReason, pooled, wtSummary });
    return {
      ...commonMeta,
      outputText: finalText,
      aborted: false,
    };
  }
}
