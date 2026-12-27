import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectInlineSecretPattern } from "../../../kernel/gateway.ts";
import { redactSecretString } from "../../observability/redaction.ts";

export type AcpAgentPresetId = "agy" | "claude_code" | "codex" | "opencode" | "pi" | "custom";

export const ALL_ACP_AGENT_IDS: readonly AcpAgentPresetId[] = [
  "agy",
  "claude_code",
  "codex",
  "opencode",
  "pi",
  "custom",
];

export const DEFAULT_ACP_NODE_ID = "local";

export interface AcpAgentProfile {
  agentId: AcpAgentPresetId;
  enabled: boolean;
  nodeId: string; // default "local" (future multi-device hub-and-spoke ready)
  roleTag: string; // e.g. "general_coding", "architecture_plan", "strict_review", "fast_iteration"
  binaryPath: string;
  customArgs: string;
  mode: "default" | "accept-edits" | "auto" | "plan";
  model: string;
  effort: "" | "low" | "medium" | "high" | "xhigh" | "max";
  sandbox: boolean;
  worktreeIsolation: boolean;
  timeoutSec: number;
}

export interface AcpAgentPresetMeta {
  id: AcpAgentPresetId;
  displayName: string;
  protocol: "acp_v1";
  defaultCommand: string;
  defaultArgs: readonly string[];
  envBinKey: string | null;
  extraCandidatePaths?: readonly string[];
  supportsSandboxFlag?: boolean;
  supportsSkipPermissionsFlag?: boolean;
  supportsLoginStatusCheck?: boolean;
  /** Verified ACP mode IDs advertised for foreground `trusted` (`autonomous`) execution, in priority order. */
  trustedModeCandidates?: readonly string[];
  installCommand: string;
  description: string;
}

export interface AcpAgentCommandConfig {
  agentId: AcpAgentPresetId;
  binaryPath?: string;
  customArgs?: readonly string[];
  sandbox?: boolean;
  dangerouslySkipPermissions?: boolean;
  extraArgs?: readonly string[];
}

export type AcpAuthStatus = "verified" | "unverified_binary_only" | "unauthenticated";

export interface AcpAgentStatus {
  agentId: AcpAgentPresetId;
  displayName: string;
  protocol: "acp_v1";
  available: boolean;
  authenticated: boolean;
  authStatus: AcpAuthStatus;
  version: string | null;
  binaryPath: string | null;
  commandPreview: string;
  installCommand: string;
  detail: string;
}

export const DEFAULT_ACP_PROBE_CACHE_TTL_MS = 60_000;

export const AGY_INSTALL_COMMAND = "curl -fsSL https://antigravity.google/cli/install.sh | bash";

const DEFAULT_ROLE_TAGS: Record<AcpAgentPresetId, string> = {
  agy: "general_coding",
  claude_code: "architecture_plan",
  codex: "strict_review",
  opencode: "fast_iteration",
  pi: "fast_iteration",
  custom: "custom_coding",
};

// New ACP presets MUST follow `docs/ACP_ONBOARDING_STANDARD.md`: probe real `availableModes`,
// declare verified `trustedModeCandidates` / `supportsSandboxFlag` / `supportsSkipPermissionsFlag` here,
// keep `worktreeIsolation: false` by default, and never weaken self-evolution verified isolation.
const PRESET_MAP: Record<AcpAgentPresetId, AcpAgentPresetMeta> = {
  agy: {
    id: "agy",
    displayName: "Antigravity CLI (agy acp)",
    protocol: "acp_v1",
    defaultCommand: "agy",
    defaultArgs: ["acp", "--process-per-session"],
    envBinKey: "AGY_BIN",
    extraCandidatePaths: [
      "~/.local/bin/agy",
      "/opt/homebrew/bin/agy",
    ],
    supportsSandboxFlag: true,
    supportsSkipPermissionsFlag: true,
    supportsLoginStatusCheck: true,
    trustedModeCandidates: ["auto"],
    installCommand: AGY_INSTALL_COMMAND,
    description: "Google Antigravity 官方原生 ACP v1 服务端，支持沙箱、运行中 Steer 与权限审批回调。",
  },
  claude_code: {
    id: "claude_code",
    displayName: "Claude Code (ACP)",
    protocol: "acp_v1",
    defaultCommand: "claude-agent-acp",
    defaultArgs: [],
    envBinKey: "CLAUDE_ACP_BIN",
    extraCandidatePaths: [
      "~/.local/bin/claude-agent-acp",
      "/opt/homebrew/bin/claude-agent-acp",
      "~/.bun/bin/claude-agent-acp",
    ],
    installCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
    description: "通过官方 ACP 适配器驱动 Claude Code。",
  },
  codex: {
    id: "codex",
    displayName: "Codex CLI (ACP)",
    protocol: "acp_v1",
    defaultCommand: "codex-acp",
    defaultArgs: [],
    envBinKey: "CODEX_ACP_BIN",
    extraCandidatePaths: [
      "~/.local/bin/codex-acp",
      "/opt/homebrew/bin/codex-acp",
      "~/.bun/bin/codex-acp",
    ],
    trustedModeCandidates: ["agent-full-access"],
    installCommand: "npm install -g @agentclientprotocol/codex-acp",
    description: "通过官方 ACP 适配器驱动 OpenAI Codex CLI。",
  },
  opencode: {
    id: "opencode",
    displayName: "OpenCode (ACP)",
    protocol: "acp_v1",
    defaultCommand: "opencode",
    defaultArgs: ["acp"],
    envBinKey: "OPENCODE_BIN",
    extraCandidatePaths: [
      "~/.opencode/bin/opencode",
      "/opt/homebrew/bin/opencode",
      "~/.local/bin/opencode",
    ],
    installCommand: "brew install anomalyco/tap/opencode",
    description: "OpenCode 内置原生 ACP v1 服务端。",
  },
  pi: {
    id: "pi",
    displayName: "Pi Coding Agent (ACP)",
    protocol: "acp_v1",
    defaultCommand: "pi-acp",
    defaultArgs: [],
    envBinKey: "PI_ACP_BIN",
    extraCandidatePaths: [
      "~/.local/bin/pi-acp",
      "/opt/homebrew/bin/pi-acp",
      "~/.bun/bin/pi-acp",
    ],
    installCommand: "npm install -g pi-acp",
    description: "通过官方 ACP Registry 适配器（pi-acp）驱动 Pi 轻量编码代理。",
  },
  custom: {
    id: "custom",
    displayName: "自定义 ACP CLI",
    protocol: "acp_v1",
    defaultCommand: "",
    defaultArgs: [],
    envBinKey: "CUSTOM_ACP_BIN",
    installCommand: "在下方填入兼容 ACP v1（JSON-RPC over stdio）的命令路径与参数",
    description: "任意兼容 Agent Client Protocol v1 的自定义本地编码代理。",
  },
};

export const VALID_ACP_AGENT_IDS = new Set<AcpAgentPresetId>(ALL_ACP_AGENT_IDS);

export const DEFAULT_ACP_TIMEOUT_SEC = 1800;

export function createDefaultAcpAgentProfile(agentId: AcpAgentPresetId): AcpAgentProfile {
  return {
    agentId,
    enabled: agentId !== "custom",
    nodeId: DEFAULT_ACP_NODE_ID,
    roleTag: DEFAULT_ROLE_TAGS[agentId] ?? "general_coding",
    binaryPath: "",
    customArgs: "",
    mode: "accept-edits",
    model: "",
    effort: "",
    sandbox: true,
    worktreeIsolation: false,
    timeoutSec: DEFAULT_ACP_TIMEOUT_SEC,
  };
}

export function createDefaultAcpProfiles(): Record<AcpAgentPresetId, AcpAgentProfile> {
  return {
    agy: createDefaultAcpAgentProfile("agy"),
    claude_code: createDefaultAcpAgentProfile("claude_code"),
    codex: createDefaultAcpAgentProfile("codex"),
    opencode: createDefaultAcpAgentProfile("opencode"),
    pi: createDefaultAcpAgentProfile("pi"),
    custom: createDefaultAcpAgentProfile("custom"),
  };
}

export function getAcpAgentPreset(agentId: AcpAgentPresetId): AcpAgentPresetMeta {
  return PRESET_MAP[agentId] ?? PRESET_MAP.agy;
}

export function listAcpAgentPresets(): AcpAgentPresetMeta[] {
  return ALL_ACP_AGENT_IDS.map((id) => PRESET_MAP[id]);
}

const SENSITIVE_HEADER_VALUE_RE = /^(?:authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-access-token|cookie|set-cookie)\s*:\s*\S+/i;

function isSensitiveArgFlag(flag: string): boolean {
  const normalized = flag.replace(/^-+/, "").toLowerCase();
  if (!normalized || normalized.length < 4) return false;
  if (/^(?:max|min|total|count|limit|context|output|input|prompt|budget)[-_]?tokens?$/.test(normalized)) {
    return false;
  }
  return /(?:^|[-_])(?:api[-_]?key|apikey|access[-_]?key|secret[-_]?key|private[-_]?key|auth[-_]?key|signing[-_]?key|device[-_]?key|master[-_]?key|encryption[-_]?key|token|secret|password|passwd|passphrase|authorization|bearer|credentials?)$/.test(normalized);
}

function isSensitiveKeyValue(token: string): boolean {
  const eq = token.indexOf("=");
  if (eq <= 0 || eq === token.length - 1) return false;
  const key = token.slice(0, eq).trim();
  const val = token.slice(eq + 1).trim();
  if (!val || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) return false;
  const normalized = key.toLowerCase();
  if (/^(?:max|min|total|count|limit|context|output|input|prompt|budget)[-_]?tokens?$/.test(normalized)) {
    return false;
  }
  if (/^(?:[A-Z0-9_]*_)?KEY$/.test(key)) return true;
  return /(?:^|[-_])(?:api[-_]?key|apikey|access[-_]?key|secret[-_]?key|private[-_]?key|auth[-_]?key|signing[-_]?key|device[-_]?key|master[-_]?key|encryption[-_]?key|token|secret|password|passwd|passphrase|authorization|bearer|credentials?)$/.test(normalized);
}

function tokenizeArgs(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Parses simple whitespace-delimited CLI args safely (no shell eval, supports single/double quotes). */
export function parseArgsString(raw: string | undefined): string[] {
  return tokenizeArgs(raw).slice(0, 32);
}

export function disablesAcpHostPolicy(arg: string): boolean {
  return /^--(?:dangerously-skip-permissions|dangerously-bypass-approvals-and-sandbox|yolo)(?:=|$)/.test(arg.trim());
}

/**
 * Detects inline plaintext secrets, sensitive CLI flags with literal values (e.g. `--api-key <val>`,
 * `--token=<val>`, `--secret <val>`, `--password <val>`), or env-style `KEY=secret` assignments inside `customArgs`.
 * Returns a rejection reason string when found, or `null` when clean.
 */
export function detectSensitiveAcpArgs(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  if (detectInlineSecretPattern([trimmed]) || redactSecretString(trimmed).replacedCount > 0) {
    return "Plaintext credentials or secret tokens are not allowed in customArgs; store credentials in the Secret Store instead.";
  }
  const tokens = tokenizeArgs(trimmed);
  if (tokens.some(disablesAcpHostPolicy)) return "customArgs may not disable host policy";
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.startsWith("-")) {
      const eq = tok.indexOf("=");
      if (eq > 0) {
        const flag = tok.slice(0, eq);
        const val = tok.slice(eq + 1);
        if (isSensitiveArgFlag(flag) && val.trim().length > 0) {
          return `Plaintext credential value for '${flag}' is not allowed in customArgs; store credentials in the Secret Store instead.`;
        }
        if (isSensitiveKeyValue(val) || SENSITIVE_HEADER_VALUE_RE.test(val)) {
          return "Plaintext credential assignment is not allowed in customArgs; store credentials in the Secret Store instead.";
        }
      } else if (isSensitiveArgFlag(tok)) {
        const next = tokens[i + 1];
        if (next !== undefined && next.trim().length > 0) {
          return `Plaintext credential value for '${tok}' is not allowed in customArgs; store credentials in the Secret Store instead.`;
        }
      }
      continue;
    }
    if (isSensitiveKeyValue(tok) || SENSITIVE_HEADER_VALUE_RE.test(tok)) {
      return "Plaintext credential assignment is not allowed in customArgs; store credentials in the Secret Store instead.";
    }
  }
  return null;
}

/** Defensively redacts sensitive CLI flag values, env assignments, and inline secret patterns for safe display/persistence. */
export function redactAcpArgsForPreview(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (tok.startsWith("-")) {
      const eq = tok.indexOf("=");
      if (eq > 0) {
        const flag = tok.slice(0, eq);
        const val = tok.slice(eq + 1);
        if (isSensitiveArgFlag(flag) && val.trim().length > 0) {
          out.push(`${flag}=[REDACTED]`);
        } else if (isSensitiveKeyValue(val)) {
          const innerEq = val.indexOf("=");
          out.push(`${flag}=${val.slice(0, innerEq)}=[REDACTED]`);
        } else if (SENSITIVE_HEADER_VALUE_RE.test(val)) {
          const colon = val.indexOf(":");
          out.push(`${flag}=${val.slice(0, colon)}: [REDACTED]`);
        } else {
          out.push(redactSecretString(tok).value);
        }
      } else if (isSensitiveArgFlag(tok)) {
        out.push(tok);
        if (i + 1 < args.length) {
          out.push("[REDACTED]");
          i += 1;
        }
      } else {
        out.push(redactSecretString(tok).value);
      }
      continue;
    }
    if (isSensitiveKeyValue(tok)) {
      const eq = tok.indexOf("=");
      out.push(`${tok.slice(0, eq)}=[REDACTED]`);
    } else if (SENSITIVE_HEADER_VALUE_RE.test(tok)) {
      const colon = tok.indexOf(":");
      out.push(`${tok.slice(0, colon)}: [REDACTED]`);
    } else {
      out.push(redactSecretString(tok).value);
    }
  }
  return out;
}

/** Defensively redacts sensitive tokens inside a raw `customArgs` or `commandPreview` string (preserves clean strings unchanged). */
export function redactAcpCommandPreview(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  if (!detectSensitiveAcpArgs(trimmed)) return trimmed;
  const redactedTokens = redactAcpArgsForPreview(tokenizeArgs(trimmed));
  return redactSecretString(redactedTokens.join(" ")).value;
}

function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || os.homedir();
}

function expandHomePath(rawPath: string, home: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return path.join(home, trimmed.slice(2));
  return trimmed;
}

/** Standard user & Homebrew binary search directories for macOS LaunchAgent (minimal PATH). */
export function getStandardAcpBinDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = resolveHomeDir(env);
  return [
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    path.join(home, ".opencode", "bin"),
    path.join(home, ".bun", "bin"),
    "/usr/local/bin",
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".volta", "bin"),
  ];
}

/** Augments `PATH` non-destructively (appending standard macOS CLI dirs after existing `PATH`) so `#!/usr/bin/env node|bun` CLIs work under LaunchAgent. */
export function augmentAcpLaunchEnv(
  env: NodeJS.ProcessEnv = process.env,
  binaryPath?: string | null,
): NodeJS.ProcessEnv {
  const sep = process.platform === "win32" ? ";" : ":";
  const existing = (env.PATH ?? "").split(sep).map((s) => s.trim()).filter(Boolean);
  const seen = new Set(existing);
  const extras = [
    ...(binaryPath ? [path.dirname(binaryPath)] : []),
    ...getStandardAcpBinDirs(env),
  ];
  const merged = [...existing];
  for (const dir of extras) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  return { ...env, PATH: merged.join(sep) };
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    // Candidate missing or not executable
    return false;
  }
}

interface ProbeCacheEntry {
  status: AcpAgentStatus;
  cachedAtMs: number;
  expiresAtMs: number;
}

const probeStatusCache = new Map<string, ProbeCacheEntry>();
const inFlightProbePromises = new Map<string, Promise<AcpAgentStatus>>();

function buildProbeCacheKey(config: AcpAgentCommandConfig, env: NodeJS.ProcessEnv): string {
  const preset = getAcpAgentPreset(config.agentId);
  const envBin = preset.envBinKey ? (env[preset.envBinKey] ?? "") : "";
  return JSON.stringify([
    config.agentId,
    config.binaryPath?.trim() ?? "",
    (config.customArgs ?? []).map((a) => a.trim()).filter(Boolean),
    Boolean(config.sandbox),
    Boolean(config.dangerouslySkipPermissions),
    (config.extraArgs ?? []).map((a) => a.trim()).filter(Boolean),
    env.HOME ?? "",
    env.PATH ?? "",
    envBin,
  ]);
}

export function clearAcpProbeCache(agentId?: AcpAgentPresetId): void {
  if (!agentId) {
    probeStatusCache.clear();
    return;
  }
  const prefix = JSON.stringify([agentId]).slice(0, -1);
  for (const key of Array.from(probeStatusCache.keys())) {
    if (key.startsWith(prefix)) probeStatusCache.delete(key);
  }
}

export function getCachedAcpAgentStatus(
  config: AcpAgentCommandConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: { allowStale?: boolean } = {},
): { status: AcpAgentStatus; stale: boolean } | null {
  const entry = probeStatusCache.get(buildProbeCacheKey(config, env));
  if (!entry) return null;
  const stale = Date.now() >= entry.expiresAtMs;
  if (stale && !options.allowStale) return null;
  return { status: { ...entry.status }, stale };
}

function storeProbeCache(
  config: AcpAgentCommandConfig,
  env: NodeJS.ProcessEnv,
  status: AcpAgentStatus,
  cacheTtlMs = DEFAULT_ACP_PROBE_CACHE_TTL_MS,
): void {
  const now = Date.now();
  const ttl = Math.max(0, Number.isFinite(cacheTtlMs) ? cacheTtlMs : DEFAULT_ACP_PROBE_CACHE_TTL_MS);
  if (ttl <= 0) return;
  probeStatusCache.set(buildProbeCacheKey(config, env), {
    status: { ...status },
    cachedAtMs: now,
    expiresAtMs: now + ttl,
  });
}

async function spawnCaptureAsync(
  cmd: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  try {
    proc = Bun.spawn([...cmd], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: options.env as Record<string, string | undefined>,
    });
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc?.kill("SIGKILL");
      } catch {
        // Process already exited before timeout kill
      }
    }, Math.max(100, options.timeoutMs));
    timer.unref?.();
    const stdoutPromise = proc.stdout && typeof proc.stdout !== "number"
      ? new Response(proc.stdout).text().catch(() => "")
      : Promise.resolve("");
    const stderrPromise = proc.stderr && typeof proc.stderr !== "number"
      ? new Response(proc.stderr).text().catch(() => "")
      : Promise.resolve("");
    const [exitCode, stdout, stderr] = await Promise.all([proc.exited, stdoutPromise, stderrPromise]);
    return { exitCode, stdout, stderr, timedOut };
  } catch (err) {
    return {
      exitCode: null,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      timedOut,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function collectAcpBinaryCandidates(
  agentId: AcpAgentPresetId,
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): { preset: AcpAgentPresetMeta; candidates: string[] } {
  const preset = getAcpAgentPreset(agentId);
  const home = resolveHomeDir(env);
  const candidates: string[] = [];
  const pushCandidate = (p: string | undefined) => {
    const expanded = p?.trim() ? expandHomePath(p, home) : "";
    if (expanded && !candidates.includes(expanded)) candidates.push(expanded);
  };

  if (explicitPath?.trim()) pushCandidate(explicitPath);
  if (preset.envBinKey && env[preset.envBinKey]?.trim()) pushCandidate(env[preset.envBinKey]);

  if (preset.defaultCommand) {
    const sep = process.platform === "win32" ? ";" : ":";
    for (const dir of (env.PATH ?? "").split(sep)) {
      const trimmed = dir.trim();
      if (trimmed) pushCandidate(path.join(trimmed, preset.defaultCommand));
    }
    for (const dir of getStandardAcpBinDirs(env)) {
      pushCandidate(path.join(dir, preset.defaultCommand));
    }
  }

  for (const p of preset.extraCandidatePaths ?? []) pushCandidate(p);
  return { preset, candidates };
}

/** Resolves an executable binary path via explicit path -> env override -> PATH -> known LaunchAgent install dirs -> which lookup. */
export function resolveAcpBinary(
  agentId: AcpAgentPresetId,
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const { preset, candidates } = collectAcpBinaryCandidates(agentId, explicitPath, env);
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }

  if (!preset.defaultCommand) return null;
  const which = spawnSync(process.platform === "win32" ? "where" : "which", [preset.defaultCommand], {
    env: augmentAcpLaunchEnv(env),
    encoding: "utf8",
    timeout: 2500,
  });
  if (which.status === 0) {
    const first = which.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first && isExecutableFile(first)) return first;
  }
  return null;
}

/** Non-blocking binary resolution using fast local stat checks and async `Bun.spawn` for `which`/`where` fallback. */
export async function resolveAcpBinaryAsync(
  agentId: AcpAgentPresetId,
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const { preset, candidates } = collectAcpBinaryCandidates(agentId, explicitPath, env);
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  if (!preset.defaultCommand) return null;
  const which = await spawnCaptureAsync(
    [process.platform === "win32" ? "where" : "which", preset.defaultCommand],
    { env: augmentAcpLaunchEnv(env), timeoutMs: 2500 },
  );
  if (which.exitCode === 0) {
    const first = which.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first && isExecutableFile(first)) return first;
  }
  return null;
}

function formatLaunchSpec(
  config: AcpAgentCommandConfig,
  preset: AcpAgentPresetMeta,
  binaryPath: string | null,
): { preset: AcpAgentPresetMeta; binaryPath: string | null; args: string[]; commandPreview: string } {
  const args: string[] = [...preset.defaultArgs];

  for (const a of config.customArgs ?? []) {
    if (a.trim()) args.push(a.trim());
  }

  if (preset.supportsSandboxFlag && config.sandbox && !args.includes("--sandbox")) {
    args.push("--sandbox");
  }
  if (preset.supportsSkipPermissionsFlag && config.dangerouslySkipPermissions && !args.includes("--dangerously-skip-permissions")) {
    args.push("--dangerously-skip-permissions");
  }
  for (const a of config.extraArgs ?? []) {
    if (a.trim()) args.push(a.trim());
  }

  const displayBin = binaryPath ?? (config.binaryPath?.trim() || preset.defaultCommand || "<未配置命令>");
  const previewArgs = redactAcpArgsForPreview(args);
  const commandPreview = redactSecretString([displayBin, ...previewArgs].join(" ").trim()).value;
  return { preset, binaryPath, args, commandPreview };
}

export function buildAcpLaunchSpec(
  config: AcpAgentCommandConfig,
  env: NodeJS.ProcessEnv = process.env,
): { preset: AcpAgentPresetMeta; binaryPath: string | null; args: string[]; commandPreview: string } {
  const preset = getAcpAgentPreset(config.agentId);
  const binaryPath = resolveAcpBinary(config.agentId, config.binaryPath, env);
  return formatLaunchSpec(config, preset, binaryPath);
}

export async function buildAcpLaunchSpecAsync(
  config: AcpAgentCommandConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ preset: AcpAgentPresetMeta; binaryPath: string | null; args: string[]; commandPreview: string }> {
  const preset = getAcpAgentPreset(config.agentId);
  const binaryPath = await resolveAcpBinaryAsync(config.agentId, config.binaryPath, env);
  return formatLaunchSpec(config, preset, binaryPath);
}

/**
 * Fallback version detector for Node-based ACP adapters (e.g. `pi-acp`) whose CLI ignores `--version`.
 * Resolves symlinks and inspects up to 3 parent directories for a sibling `package.json`.
 */
function readNpmPackageVersionFallback(binaryPath: string): string | null {
  let resolved = binaryPath;
  try {
    resolved = fs.realpathSync(binaryPath);
  } catch {
    // Keep original path if symlink resolution fails
  }
  let dir = path.dirname(resolved);
  for (let depth = 0; depth < 3; depth += 1) {
    const pkgPath = path.join(dir, "package.json");
    try {
      if (fs.existsSync(pkgPath)) {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
        if (typeof parsed.version === "string" && parsed.version.trim()) {
          return parsed.version.trim();
        }
      }
    } catch {
      // Ignore unreadable or non-JSON package manifests
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function buildProbedStatusResult(params: {
  preset: AcpAgentPresetMeta;
  binaryPath: string | null;
  commandPreview: string;
  version: string | null;
  loginChecked?: { ok: boolean; authDetail: string };
}): AcpAgentStatus {
  const { preset, binaryPath, commandPreview, version, loginChecked } = params;
  if (!binaryPath) {
    return {
      agentId: preset.id,
      displayName: preset.displayName,
      protocol: "acp_v1",
      available: false,
      authenticated: false,
      authStatus: "unauthenticated",
      version: null,
      binaryPath: null,
      commandPreview,
      installCommand: preset.installCommand,
      detail: preset.id === "custom"
        ? "未配置可执行文件路径，请在下方填写自定义 ACP 命令路径。"
        : `未检测到 ${preset.defaultCommand} 可执行文件，请先安装后再开启。`,
    };
  }

  if (preset.supportsLoginStatusCheck) {
    const verified = Boolean(loginChecked?.ok);
    const authStatus: AcpAuthStatus = verified ? "verified" : "unauthenticated";
    return {
      agentId: preset.id,
      displayName: preset.displayName,
      protocol: "acp_v1",
      available: true,
      authenticated: verified,
      authStatus,
      version,
      binaryPath,
      commandPreview,
      installCommand: preset.installCommand,
      detail: verified
        ? `${preset.displayName} 已就绪${version ? ` (${version})` : ""} · ACP v1`
        : (loginChecked?.authDetail || "已安装但尚未登录（可运行 `agy login` 或 `agy acp --login` 完成登录）。"),
    };
  }

  // Honest auth reporting: never fake `authenticated: true` purely from binary existence.
  return {
    agentId: preset.id,
    displayName: preset.displayName,
    protocol: "acp_v1",
    available: true,
    authenticated: false,
    authStatus: "unverified_binary_only",
    version,
    binaryPath,
    commandPreview,
    installCommand: preset.installCommand,
    detail: `${preset.displayName} 已检测到二进制${version ? ` (${version})` : ""}（未验证登录态/额度）· ACP v1`,
  };
}

/** Probes installation, version, and (where supported) login status synchronously (legacy/test compatibility). */
export function probeAcpAgentStatus(
  config: AcpAgentCommandConfig,
  env: NodeJS.ProcessEnv = process.env,
): AcpAgentStatus {
  const { preset, binaryPath, commandPreview } = buildAcpLaunchSpec(config, env);
  if (!binaryPath) {
    const missing = buildProbedStatusResult({ preset, binaryPath: null, commandPreview, version: null });
    storeProbeCache(config, env, missing);
    return missing;
  }

  const probeEnv = augmentAcpLaunchEnv(env, binaryPath);
  let version: string | null = null;
  const ver = spawnSync(binaryPath, ["--version"], {
    env: probeEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 4000,
  });
  if (ver.status === 0) {
    version = (ver.stdout || ver.stderr || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null;
  }
  if (!version) {
    version = readNpmPackageVersionFallback(binaryPath);
  }

  let loginChecked: { ok: boolean; authDetail: string } | undefined;
  if (preset.supportsLoginStatusCheck) {
    const auth = spawnSync(binaryPath, ["login", "--status"], {
      env: probeEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 4000,
    });
    const text = `${auth.stdout ?? ""}\n${auth.stderr ?? ""}`.trim();
    const ok = auth.status === 0 && !/not\s+logged\s+in|unauthenticated|signed\s+out/i.test(text);
    loginChecked = {
      ok,
      authDetail: ok ? "" : "已安装但尚未登录（可运行 `agy login` 或 `agy acp --login` 完成登录）。",
    };
  }

  const result = buildProbedStatusResult({ preset, binaryPath, commandPreview, version, loginChecked });
  storeProbeCache(config, env, result);
  return result;
}

/**
 * Non-blocking async ACP agent probe powered by `Bun.spawn` + 60s in-memory TTL cache.
 * Deduplicates concurrent probes for identical launch configurations and never freezes the event loop.
 */
export async function probeAgentAsync(
  config: AcpAgentCommandConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: { forceRefresh?: boolean; cacheTtlMs?: number } = {},
): Promise<AcpAgentStatus> {
  const cacheKey = buildProbeCacheKey(config, env);
  const ttlMs = options.cacheTtlMs ?? DEFAULT_ACP_PROBE_CACHE_TTL_MS;
  if (!options.forceRefresh) {
    const cached = probeStatusCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAtMs) {
      return { ...cached.status };
    }
    const existingInFlight = inFlightProbePromises.get(cacheKey);
    if (existingInFlight) {
      return { ...(await existingInFlight) };
    }
  }

  const runProbe = (async (): Promise<AcpAgentStatus> => {
    const { preset, binaryPath, commandPreview } = await buildAcpLaunchSpecAsync(config, env);
    if (!binaryPath) {
      const missing = buildProbedStatusResult({ preset, binaryPath: null, commandPreview, version: null });
      storeProbeCache(config, env, missing, ttlMs);
      return missing;
    }

    const probeEnv = augmentAcpLaunchEnv(env, binaryPath);
    const versionPromise = spawnCaptureAsync([binaryPath, "--version"], { env: probeEnv, timeoutMs: 4000 });
    const loginPromise = preset.supportsLoginStatusCheck
      ? spawnCaptureAsync([binaryPath, "login", "--status"], { env: probeEnv, timeoutMs: 4000 })
      : Promise.resolve(null);

    const [ver, auth] = await Promise.all([versionPromise, loginPromise]);
    let version: string | null = null;
    if (ver.exitCode === 0) {
      version = (ver.stdout || ver.stderr || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null;
    }
    if (!version) {
      version = readNpmPackageVersionFallback(binaryPath);
    }

    let loginChecked: { ok: boolean; authDetail: string } | undefined;
    if (preset.supportsLoginStatusCheck && auth) {
      const text = `${auth.stdout}\n${auth.stderr}`.trim();
      const ok = !auth.timedOut && auth.exitCode === 0 && !/not\s+logged\s+in|unauthenticated|signed\s+out/i.test(text);
      loginChecked = {
        ok,
        authDetail: ok ? "" : "已安装但尚未登录（可运行 `agy login` 或 `agy acp --login` 完成登录）。",
      };
    }

    const result = buildProbedStatusResult({ preset, binaryPath, commandPreview, version, loginChecked });
    storeProbeCache(config, env, result, ttlMs);
    return result;
  })();

  inFlightProbePromises.set(cacheKey, runProbe);
  try {
    return { ...(await runProbe) };
  } finally {
    if (inFlightProbePromises.get(cacheKey) === runProbe) {
      inFlightProbePromises.delete(cacheKey);
    }
  }
}

export const probeAcpAgentStatusAsync = probeAgentAsync;

/** Probes multiple ACP agent configurations concurrently via non-blocking `Bun.spawn` + 60s TTL cache. */
export async function probeAgentsAsync(
  configs: readonly AcpAgentCommandConfig[],
  env: NodeJS.ProcessEnv = process.env,
  options: { forceRefresh?: boolean; cacheTtlMs?: number } = {},
): Promise<Record<AcpAgentPresetId, AcpAgentStatus>> {
  const results = await Promise.all(
    configs.map(async (cfg) => [cfg.agentId, await probeAgentAsync(cfg, env, options)] as const),
  );
  const out = {} as Record<AcpAgentPresetId, AcpAgentStatus>;
  for (const [id, status] of results) {
    out[id] = status;
  }
  return out;
}
