import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity, type SideEffectLedger, type ToolHandler } from "../../kernel/tool_gateway.ts";
import type { ApprovalRequestRecord, StoredDataClass } from "../../types.ts";
import { redactSecretString } from "../observability/redaction.ts";

export const SELF_EVOLUTION_STATE_KEY = "self_evolution_proposals_v1";
export const SELF_EVOLUTION_APPROVAL_KIND = "self_evolution_merge";

export const SELF_EVOLUTION_STATUSES = [
  "draft",
  "implementing",
  "verifying",
  "reviewing",
  "awaiting_approval",
  "merging",
  "applied",
  "rolled_back",
  "rollback_failed",
  "rejected",
  "failed",
] as const;

export type SelfEvolutionStatus = (typeof SELF_EVOLUTION_STATUSES)[number];

export const SELF_EVOLUTION_CATEGORIES = [
  "agent_code_fix",
  "acp_routing",
  "memory_or_prompt",
] as const;

export type SelfEvolutionCategory = (typeof SELF_EVOLUTION_CATEGORIES)[number];

export function isSelfEvolutionStatus(value: unknown): value is SelfEvolutionStatus {
  return typeof value === "string" && (SELF_EVOLUTION_STATUSES as readonly string[]).includes(value);
}

export function isSelfEvolutionCategory(value: unknown): value is SelfEvolutionCategory {
  return typeof value === "string" && (SELF_EVOLUTION_CATEGORIES as readonly string[]).includes(value);
}

export type PathFenceViolationCode =
  | "empty_path"
  | "null_byte"
  | "absolute_path"
  | "path_escape"
  | "forbidden_kernel"
  | "forbidden_arch_guard"
  | "forbidden_verify_script"
  | "forbidden_signing"
  | "forbidden_docs_archive"
  | "forbidden_data"
  | "forbidden_env"
  | "forbidden_secret_segment"
  | "forbidden_git_metadata"
  | "symlink_escape"
  | "outside_allowlist";

export interface PathFenceViolation {
  rawPath: string;
  normalizedPath: string;
  code: PathFenceViolationCode;
  reason: string;
}

export interface PathFenceResult {
  allowed: boolean;
  normalizedPaths: string[];
  violations: PathFenceViolation[];
}

export interface SelfEvolutionVerifyResult {
  ok: boolean;
  exitCode: number;
  output: string;
  durationMs: number;
}

export interface SelfEvolutionHealthCheckResult {
  ok: boolean;
  detail: string;
}

export interface SelfEvolutionVerifySummary {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  outputPreview: string;
  artifactPath: string;
  ranAt: string;
}

export interface SelfEvolutionCrossReview {
  reviewerAgentId: string;
  verdict: "approved" | "changes_requested";
  summary: string;
  findings: string[];
  workSessionId: string | null;
  allowSameAgentFallback: boolean;
  reviewedAt: string;
}

export interface SelfEvolutionProposal {
  id: string;
  title: string;
  summary: string;
  rationale: string;
  category: SelfEvolutionCategory;
  status: SelfEvolutionStatus;
  evidenceRefs: string[];
  implementerAgentId: string | null;
  reviewerAgentId: string | null;
  targetFiles: string[];
  sessionId: string | null;
  baseCommitSha: string | null;
  headSha: string | null;
  patchSha256: string | null;
  branchName: string | null;
  worktreePath: string | null;
  changedFiles: string[];
  pathFencePassed: boolean;
  pathFenceViolations: PathFenceViolation[];
  verifyPassed: boolean;
  verifySummary: SelfEvolutionVerifySummary | null;
  crossReview: SelfEvolutionCrossReview | null;
  approvalId: string | null;
  preMergeHeadSha: string | null;
  mergedCommitSha: string | null;
  rollbackReason: string | null;
  rollbackBlockedReason: string | null;
  requiresManualIntervention: boolean;
  recoveryPatchPath?: string | null;
  rejectionReason: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSelfEvolutionProposalInput {
  title: string;
  summary: string;
  rationale: string;
  category?: SelfEvolutionCategory;
  evidenceRefs: string[];
  implementerAgentId?: string;
  reviewerAgentId?: string;
  targetFiles?: string[];
  sessionId?: string;
}

export interface RecordCrossReviewInput {
  reviewerAgentId: string;
  verdict: "approved" | "changes_requested";
  summary: string;
  findings?: string[];
  workSessionId?: string;
  allowSameAgentFallback?: boolean;
}

export interface SelfEvolutionDeps {
  dataDir: string;
  repoRoot: string;
  db: KernelDatabase;
  ledger: SideEffectLedger;
  onInboxUpdated?: (approvalId: string) => void;
  onProposalApplied?: (proposal: SelfEvolutionProposal) => void;
  onWorktreeCleanedUp?: (worktreePath: string, proposal: SelfEvolutionProposal) => void;
  verifyCommandRunner?: (worktreePath: string) => Promise<SelfEvolutionVerifyResult>;
  postMergeHealthCheck?: (proposal: SelfEvolutionProposal) => Promise<SelfEvolutionHealthCheckResult>;
  getDynamicSecrets?: () => readonly string[];
  now?: () => Date;
}

interface PersistedEvolutionState {
  schemaVersion: 1;
  proposals: SelfEvolutionProposal[];
}

interface GitDiffRawEntry {
  oldMode: string;
  newMode: string;
  status: string;
  filePath: string;
}

const PROPOSAL_ID_RE = /^evo_[a-z0-9_-]{4,40}$/;
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/;
const MAX_VERIFY_OUTPUT_BYTES = 64 * 1024;
const MAX_VERIFY_PREVIEW_CHARS = 4000;
const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function cloneProposal(p: SelfEvolutionProposal): SelfEvolutionProposal {
  return {
    ...p,
    evidenceRefs: [...p.evidenceRefs],
    targetFiles: [...p.targetFiles],
    changedFiles: [...p.changedFiles],
    pathFenceViolations: p.pathFenceViolations.map((v) => ({ ...v })),
    verifySummary: p.verifySummary ? { ...p.verifySummary } : null,
    crossReview: p.crossReview ? { ...p.crossReview, findings: [...p.crossReview.findings] } : null,
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(tmpPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

function truncateBoundedOutput(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  const head = Math.floor(maxChars * 0.4);
  const tail = maxChars - head - 32;
  return `${raw.slice(0, head)}\n...[truncated ${raw.length - head - tail} chars]...\n${raw.slice(-tail)}`;
}

// --- 1. Hard Immutable Red-Line Path Fence ---

function checkSingleEvolutionPath(rawPath: string): { normalizedPath: string; violation: PathFenceViolation | null } {
  if (typeof rawPath !== "string") {
    return {
      normalizedPath: "",
      violation: { rawPath: String(rawPath), normalizedPath: "", code: "empty_path", reason: "Path must be a non-empty string." },
    };
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    return {
      normalizedPath: "",
      violation: { rawPath, normalizedPath: "", code: "null_byte", reason: "Path contains forbidden control character or NUL byte." },
    };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return {
      normalizedPath: "",
      violation: { rawPath, normalizedPath: "", code: "empty_path", reason: "Path must not be empty." },
    };
  }

  const slashNormalized = trimmed.replace(/\\/g, "/");
  if (
    slashNormalized.startsWith("/")
    || slashNormalized.startsWith("~/")
    || slashNormalized === "~"
    || /^[a-zA-Z]:/.test(slashNormalized)
  ) {
    return {
      normalizedPath: slashNormalized,
      violation: {
        rawPath,
        normalizedPath: slashNormalized,
        code: "absolute_path",
        reason: `Absolute or home-relative path '${rawPath}' is forbidden in self-evolution patches.`,
      },
    };
  }

  const normalizedRaw = path.posix.normalize(slashNormalized);
  const normalized = normalizedRaw.endsWith("/") && normalizedRaw.length > 1
    ? normalizedRaw.replace(/\/+$/, "")
    : normalizedRaw;

  if (!normalized || normalized === ".") {
    return {
      normalizedPath: normalized,
      violation: { rawPath, normalizedPath: normalized, code: "empty_path", reason: "Path resolves to repository root." },
    };
  }
  if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return {
      normalizedPath: normalized,
      violation: {
        rawPath,
        normalizedPath: normalized,
        code: "path_escape",
        reason: `Path '${rawPath}' escapes repository root ('${normalized}').`,
      },
    };
  }

  // Evaluate forbidden red-lines case-insensitively (protects case-insensitive macOS APFS filesystems).
  const lower = normalized.toLowerCase();
  const lowerSegments = lower.split("/");

  for (const seg of lowerSegments) {
    if (seg === ".git" || seg === ".gitmodules") {
      return {
        normalizedPath: normalized,
        violation: {
          rawPath,
          normalizedPath: normalized,
          code: "forbidden_git_metadata",
          reason: `Git metadata path '${normalized}' is forbidden.`,
        },
      };
    }
    if (seg.startsWith(".env")) {
      return {
        normalizedPath: normalized,
        violation: {
          rawPath,
          normalizedPath: normalized,
          code: "forbidden_env",
          reason: `Environment file path '${normalized}' (.env*) is forbidden.`,
        },
      };
    }
    if (seg.includes("keychain") || seg.includes("secrets")) {
      return {
        normalizedPath: normalized,
        violation: {
          rawPath,
          normalizedPath: normalized,
          code: "forbidden_secret_segment",
          reason: `Path '${normalized}' contains forbidden credential segment ('${seg}').`,
        },
      };
    }
  }

  if (lower === "assistant/src/kernel" || lower.startsWith("assistant/src/kernel/")) {
    return {
      normalizedPath: normalized,
      violation: {
        rawPath,
        normalizedPath: normalized,
        code: "forbidden_kernel",
        reason: `Immutable kernel path '${normalized}' is protected by the hard red-line fence.`,
      },
    };
  }
  if (lower === "assistant/tests/arch_guard.test.ts") {
    return {
      normalizedPath: normalized,
      violation: {
        rawPath,
        normalizedPath: normalized,
        code: "forbidden_arch_guard",
        reason: `Architecture guard '${normalized}' is immutable and forbidden from self-evolution.`,
      },
    };
  }
  if (lower === "assistant/scripts/verify.ts") {
    return {
      normalizedPath: normalized,
      violation: {
        rawPath,
        normalizedPath: normalized,
        code: "forbidden_verify_script",
        reason: `Verification harness '${normalized}' is immutable and forbidden from self-evolution.`,
      },
    };
  }
  if (lower === "apps/localsigning.xcconfig" || lower.endsWith("/localsigning.xcconfig")) {
    return {
      normalizedPath: normalized,
      violation: {
        rawPath,
        normalizedPath: normalized,
        code: "forbidden_signing",
        reason: `Signing configuration '${normalized}' is forbidden from self-evolution.`,
      },
    };
  }
  if (lower === "docs/doc.zip" || lower === "docs/doc" || lower.startsWith("docs/doc/")) {
    return {
      normalizedPath: normalized,
      violation: {
        rawPath,
        normalizedPath: normalized,
        code: "forbidden_docs_archive",
        reason: `Protected docs archive '${normalized}' is forbidden from self-evolution.`,
      },
    };
  }
  if (lower === "data" || lower.startsWith("data/")) {
    return {
      normalizedPath: normalized,
      violation: {
        rawPath,
        normalizedPath: normalized,
        code: "forbidden_data",
        reason: `Runtime data directory '${normalized}' is forbidden from self-evolution.`,
      },
    };
  }

  // Strict allowlist check: ONLY canonical self-evolution zones are permitted.
  const inAgentZone = normalized.startsWith("assistant/src/agent/") && normalized.length > "assistant/src/agent/".length;
  const inEntryWiring = normalized === "assistant/src/main.ts" || normalized === "assistant/src/types.ts";
  const inTestsZone = normalized.startsWith("assistant/tests/") && normalized.length > "assistant/tests/".length;
  const inTopLevelDocsMd = /^docs\/[^/.][^/]*\.md$/.test(normalized);

  if (!inAgentZone && !inEntryWiring && !inTestsZone && !inTopLevelDocsMd) {
    return {
      normalizedPath: normalized,
      violation: {
        rawPath,
        normalizedPath: normalized,
        code: "outside_allowlist",
        reason: `Path '${normalized}' is outside allowlisted self-evolution zones (assistant/src/agent/**, assistant/src/main.ts, assistant/src/types.ts, assistant/tests/**, docs/*.md).`,
      },
    };
  }

  return { normalizedPath: normalized, violation: null };
}

/**
 * Validates candidate repository-relative paths against the hard immutable red-line fence
 * and strict self-evolution allowlist.
 */
export function validateEvolutionPatchPaths(paths: readonly string[]): PathFenceResult {
  const normalizedPaths: string[] = [];
  const violations: PathFenceViolation[] = [];
  const seen = new Set<string>();

  for (const rawPath of paths) {
    const check = checkSingleEvolutionPath(rawPath);
    if (check.violation) {
      violations.push(check.violation);
    } else if (!seen.has(check.normalizedPath)) {
      seen.add(check.normalizedPath);
      normalizedPaths.push(check.normalizedPath);
    }
  }

  return {
    allowed: violations.length === 0,
    normalizedPaths,
    violations,
  };
}

// --- Git & Worktree Inspection Helpers ---

function runGitText(cwd: string, args: string[], extraEnv?: Record<string, string>): { ok: boolean; status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? res.error.message : ""),
  };
}

function runGitBuffer(cwd: string, args: string[]): { ok: boolean; status: number; stdout: Buffer; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    env: process.env,
    encoding: "buffer",
    maxBuffer: GIT_MAX_BUFFER,
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status ?? (res.error ? 1 : 0),
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ""),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? (res.error ? res.error.message : "")),
  };
}

function parseNulSeparatedPaths(raw: string): string[] {
  if (!raw) return [];
  return raw.split("\0").filter((entry) => entry.length > 0);
}

function parseGitDiffRawZ(raw: string): GitDiffRawEntry[] {
  if (!raw) return [];
  const tokens = raw.split("\0");
  const entries: GitDiffRawEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i]!;
    if (!header) {
      i += 1;
      continue;
    }
    if (!header.startsWith(":")) {
      i += 1;
      continue;
    }
    const parts = header.slice(1).trim().split(/\s+/);
    const oldMode = parts[0] ?? "";
    const newMode = parts[1] ?? "";
    const status = parts[4] ?? "";
    const filePath = tokens[i + 1] ?? "";
    if (filePath) {
      entries.push({ oldMode, newMode, status, filePath });
    }
    // Defensive handling in case rename/copy status ever appears (consumes second path token).
    i += (status.startsWith("R") || status.startsWith("C")) ? 3 : 2;
  }
  return entries;
}

function inspectGitDiffModeViolations(gitDir: string, diffArgs: string[]): PathFenceViolation[] {
  const rawRes = runGitText(gitDir, ["diff", "-z", "--raw", "--no-renames", ...diffArgs]);
  if (!rawRes.ok) {
    return [{
      rawPath: diffArgs.join(" "),
      normalizedPath: diffArgs.join(" "),
      code: "symlink_escape",
      reason: `Failed to inspect git diff modes (${diffArgs.join(" ")}): ${rawRes.stderr.trim() || "git diff failed"}`,
    }];
  }
  const violations: PathFenceViolation[] = [];
  for (const entry of parseGitDiffRawZ(rawRes.stdout)) {
    if (entry.oldMode === "120000" || entry.newMode === "120000") {
      violations.push({
        rawPath: entry.filePath,
        normalizedPath: entry.filePath,
        code: "symlink_escape",
        reason: `Git symlink entry (mode 120000) at '${entry.filePath}' is forbidden by the self-evolution red-line fence.`,
      });
    } else if (entry.oldMode === "160000" || entry.newMode === "160000") {
      violations.push({
        rawPath: entry.filePath,
        normalizedPath: entry.filePath,
        code: "symlink_escape",
        reason: `Git submodule/gitlink entry (mode 160000) at '${entry.filePath}' is forbidden by the self-evolution red-line fence.`,
      });
    }
  }
  return violations;
}

function inspectWorktreeSymlinkViolations(worktreePath: string, relPaths: readonly string[]): PathFenceViolation[] {
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(worktreePath);
  } catch (err) {
    return [{
      rawPath: worktreePath,
      normalizedPath: worktreePath,
      code: "symlink_escape",
      reason: `Failed to resolve evolution worktree root: ${err instanceof Error ? err.message : String(err)}`,
    }];
  }

  const violations: PathFenceViolation[] = [];
  for (const relPath of relPaths) {
    const cleanRel = relPath.replace(/\\/g, "/");
    const segments = cleanRel.split("/").filter((s) => s.length > 0);
    let cursor = worktreePath;
    let sawSymlink = false;

    for (const seg of segments) {
      cursor = path.join(cursor, seg);
      try {
        const st = fs.lstatSync(cursor);
        if (st.isSymbolicLink()) {
          let linkTarget = "";
          try {
            linkTarget = fs.readlinkSync(cursor);
          } catch {
            linkTarget = "(unreadable)";
          }
          violations.push({
            rawPath: relPath,
            normalizedPath: cleanRel,
            code: "symlink_escape",
            reason: `Symbolic link '${path.relative(worktreePath, cursor)}' -> '${linkTarget}' is forbidden in self-evolution worktrees.`,
          });
          sawSymlink = true;
          break;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT") {
          // Deleted tracked file — valid as long as path itself passed red-line fence.
          break;
        }
        violations.push({
          rawPath: relPath,
          normalizedPath: cleanRel,
          code: "symlink_escape",
          reason: `Unable to stat worktree path '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
        });
        sawSymlink = true;
        break;
      }
    }

    if (sawSymlink) continue;

    const fullPath = path.join(worktreePath, ...segments);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const realFull = fs.realpathSync(fullPath);
      if (realFull !== canonicalRoot && !realFull.startsWith(`${canonicalRoot}${path.sep}`)) {
        violations.push({
          rawPath: relPath,
          normalizedPath: cleanRel,
          code: "symlink_escape",
          reason: `Resolved realpath for '${relPath}' escapes worktree root.`,
        });
        continue;
      }
      const realRel = path.relative(canonicalRoot, realFull).replace(/\\/g, "/");
      const realFence = validateEvolutionPatchPaths([realRel]);
      if (!realFence.allowed) {
        violations.push({
          rawPath: relPath,
          normalizedPath: realRel,
          code: "symlink_escape",
          reason: `Resolved realpath '${realRel}' fails evolution red-line fence: ${realFence.violations.map((v) => v.reason).join("; ")}`,
        });
      }
    } catch (err) {
      violations.push({
        rawPath: relPath,
        normalizedPath: cleanRel,
        code: "symlink_escape",
        reason: `Failed to verify realpath for '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return violations;
}

function deduplicateViolations(list: readonly PathFenceViolation[]): PathFenceViolation[] {
  const out: PathFenceViolation[] = [];
  const seen = new Set<string>();
  for (const v of list) {
    const key = `${v.code}:${v.normalizedPath}:${v.rawPath}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(v);
    }
  }
  return out;
}

function computePatchSha256(gitDir: string, baseSha: string, headSha: string): string {
  const diff = runGitBuffer(gitDir, ["diff", "--binary", "--no-renames", `${baseSha}..${headSha}`]);
  if (!diff.ok) {
    throw new Error(`Failed to compute git diff for ${baseSha}..${headSha}: ${diff.stderr.trim()}`);
  }
  return crypto.createHash("sha256").update(diff.stdout).digest("hex");
}

const VERIFY_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "BUN_INSTALL",
] as const;

const VERIFY_ENV_SECRET_KEY_RE = /(?:KEY|TOKEN|SECRET|PASS|AUTH|CRED|COOKIE|PRIVATE)/i;

/**
 * Builds a minimal, secret-stripped environment for isolated `verifyWorktree` subprocesses.
 * Host API keys, tokens, cookies, proxy credentials, and unknown env vars are never inherited.
 */
export function buildSanitizedVerifyEnv(
  sourceEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const key of VERIFY_ENV_ALLOWLIST) {
    if (VERIFY_ENV_SECRET_KEY_RE.test(key)) continue;
    const value = sourceEnv[key];
    if (typeof value === "string" && value.length > 0) {
      sanitized[key] = value;
    }
  }
  sanitized.ASSISTANT_DISABLE_KEYCHAIN = "1";
  sanitized.NODE_ENV = "test";
  sanitized.NO_PROXY = "127.0.0.1,localhost,::1";
  sanitized.no_proxy = "127.0.0.1,localhost,::1";
  return sanitized;
}

function runDefaultVerifyCommand(worktreePath: string, timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS): Promise<SelfEvolutionVerifyResult> {
  const started = performance.now();
  const assistantDir = path.join(worktreePath, "assistant");
  if (!fs.existsSync(assistantDir)) {
    return Promise.resolve({
      ok: false,
      exitCode: 1,
      output: `Missing assistant directory at ${assistantDir}`,
      durationMs: Math.round(performance.now() - started),
    });
  }

  return new Promise((resolve) => {
    let output = "";
    let truncated = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const append = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (output.length >= MAX_VERIFY_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_VERIFY_OUTPUT_BYTES - output.length;
      if (text.length > remaining) {
        output += text.slice(0, remaining);
        truncated = true;
      } else {
        output += text;
      }
    };

    const child = spawn("bun", ["run", "verify"], {
      cwd: assistantDir,
      env: buildSanitizedVerifyEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (ok: boolean, exitCode: number, extraNote?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      if (killTimer) clearTimeout(killTimer);
      const finalOut = [output, truncated ? "\n...[verify output truncated]..." : "", extraNote ?? ""]
        .filter(Boolean)
        .join("");
      resolve({
        ok,
        exitCode,
        output: finalOut,
        durationMs: Math.max(0, Math.round(performance.now() - started)),
      });
    };

    const timeoutHandle = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited before SIGTERM.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited before SIGKILL.
        }
      }, 2000);
      finish(false, 124, `\n[verify timed out after ${timeoutMs}ms]`);
    }, timeoutMs);

    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (err) => {
      finish(false, 1, `\n[verify spawn error: ${err.message}]`);
    });
    child.on("close", (code) => {
      const exitCode = code ?? 1;
      finish(exitCode === 0, exitCode);
    });
  });
}

// --- 2. SelfEvolutionService ---

export class SelfEvolutionService {
  private readonly dataDir: string;
  private readonly repoRoot: string;
  private readonly evolutionDir: string;
  private readonly worktreesDir: string;
  private readonly db: KernelDatabase;
  private readonly ledger: SideEffectLedger;
  private readonly onInboxUpdated?: (approvalId: string) => void;
  private readonly onProposalApplied?: (proposal: SelfEvolutionProposal) => void;
  private readonly onWorktreeCleanedUp?: (worktreePath: string, proposal: SelfEvolutionProposal) => void;
  private readonly verifyCommandRunner: (worktreePath: string) => Promise<SelfEvolutionVerifyResult>;
  private readonly postMergeHealthCheck?: (proposal: SelfEvolutionProposal) => Promise<SelfEvolutionHealthCheckResult>;
  private readonly getDynamicSecrets?: () => readonly string[];
  private readonly now: () => Date;
  private readonly proposals = new Map<string, SelfEvolutionProposal>();
  private readonly activeVerifyIds = new Set<string>();
  private readonly activeApplyIds = new Set<string>();

  constructor(deps: SelfEvolutionDeps) {
    this.dataDir = path.resolve(deps.dataDir);
    this.repoRoot = path.resolve(deps.repoRoot);
    this.evolutionDir = path.join(this.dataDir, "evolution");
    this.worktreesDir = path.join(this.evolutionDir, "worktrees");
    this.db = deps.db;
    this.ledger = deps.ledger;
    this.onInboxUpdated = deps.onInboxUpdated;
    this.onProposalApplied = deps.onProposalApplied;
    this.onWorktreeCleanedUp = deps.onWorktreeCleanedUp;
    this.verifyCommandRunner = deps.verifyCommandRunner ?? ((wt) => runDefaultVerifyCommand(wt));
    this.postMergeHealthCheck = deps.postMergeHealthCheck;
    this.getDynamicSecrets = deps.getDynamicSecrets;
    this.now = deps.now ?? (() => new Date());
    this.loadProposals();
  }

  private readDynamicSecrets(): readonly string[] {
    if (!this.getDynamicSecrets) return [];
    try {
      const raw = this.getDynamicSecrets();
      return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
    } catch {
      // Fail-open on dynamic secret lookup; pattern redaction still runs.
      return [];
    }
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private loadProposals(): void {
    const raw = this.db.getState(SELF_EVOLUTION_STATE_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedEvolutionState>;
      if (!Array.isArray(parsed.proposals)) return;
      for (const item of parsed.proposals) {
        if (!item || typeof item !== "object" || typeof item.id !== "string" || !PROPOSAL_ID_RE.test(item.id)) {
          continue;
        }
        const cloned = cloneProposal(item);
        cloned.rollbackBlockedReason = typeof cloned.rollbackBlockedReason === "string" ? cloned.rollbackBlockedReason : null;
        cloned.requiresManualIntervention = cloned.requiresManualIntervention === true;
        if (cloned.verifySummary?.outputPreview) {
          cloned.verifySummary.outputPreview = redactSecretString(cloned.verifySummary.outputPreview, this.readDynamicSecrets()).value;
        }
        this.proposals.set(item.id, cloned);
      }
    } catch {
      // Corrupt state entry is ignored rather than crashing assistant boot.
    }
  }

  private saveProposals(): void {
    const payload: PersistedEvolutionState = {
      schemaVersion: 1,
      proposals: Array.from(this.proposals.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    };
    this.db.setState(SELF_EVOLUTION_STATE_KEY, JSON.stringify(payload));
  }

  private requireProposal(proposalId: string): SelfEvolutionProposal {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) throw new Error(`Self-evolution proposal not found: ${proposalId}`);
    return proposal;
  }

  private emitAudit(eventType: string, payload: Record<string, unknown>, sessionId?: string | null, actor: "agent" | "user" | "system" = "system"): void {
    this.db.appendAuditEvent({
      eventType,
      sessionId: sessionId ?? null,
      actor,
      dataClass: "public",
      payload,
    });
  }

  private isManagedWorktreePath(candidate: string): boolean {
    const resolved = path.resolve(candidate);
    const base = path.resolve(this.worktreesDir);
    return resolved.startsWith(`${base}${path.sep}`);
  }

  private cleanupWorktreeAndBranch(proposal: SelfEvolutionProposal, options: { forceDeleteBranch: boolean }): void {
    const wtPath = proposal.worktreePath;
    if (wtPath && this.isManagedWorktreePath(wtPath)) {
      if (fs.existsSync(wtPath)) {
        runGitText(this.repoRoot, ["worktree", "remove", "--force", wtPath]);
      }
      runGitText(this.repoRoot, ["worktree", "prune"]);
      if (fs.existsSync(wtPath)) {
        try {
          fs.rmSync(wtPath, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup if filesystem is temporarily busy.
        }
        runGitText(this.repoRoot, ["worktree", "prune"]);
      }
    }

    if (proposal.branchName && proposal.branchName.startsWith("evo/")) {
      const checkRef = runGitText(this.repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${proposal.branchName}`]);
      if (checkRef.ok) {
        runGitText(this.repoRoot, ["branch", options.forceDeleteBranch ? "-D" : "-d", proposal.branchName]);
      }
    }

    if (wtPath && this.isManagedWorktreePath(wtPath) && this.onWorktreeCleanedUp) {
      try {
        this.onWorktreeCleanedUp(wtPath, cloneProposal(proposal));
      } catch (err) {
        // Cleanup observer is strictly fail-open so proposal state transition never fails.
        void err;
      }
    }
  }

  private buildGitMergeEnv(): Record<string, string> | undefined {
    const nameRes = runGitText(this.repoRoot, ["config", "user.name"]);
    const emailRes = runGitText(this.repoRoot, ["config", "user.email"]);
    const env: Record<string, string> = {};
    if (!nameRes.ok || !nameRes.stdout.trim()) {
      env.GIT_AUTHOR_NAME = "Alcor Self-Evolution";
      env.GIT_COMMITTER_NAME = "Alcor Self-Evolution";
    }
    if (!emailRes.ok || !emailRes.stdout.trim()) {
      env.GIT_AUTHOR_EMAIL = "alcor-self-evolution@local";
      env.GIT_COMMITTER_EMAIL = "alcor-self-evolution@local";
    }
    return Object.keys(env).length > 0 ? env : undefined;
  }

  public listProposals(filter?: { status?: SelfEvolutionStatus }): SelfEvolutionProposal[] {
    const items = Array.from(this.proposals.values());
    const filtered = filter?.status ? items.filter((p) => p.status === filter.status) : items;
    return filtered
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(cloneProposal);
  }

  public getProposal(proposalId: string): SelfEvolutionProposal | null {
    const found = this.proposals.get(proposalId);
    return found ? cloneProposal(found) : null;
  }

  public assignAgents(proposalId: string, agents: { implementerAgentId: string; reviewerAgentId: string }): SelfEvolutionProposal {
    const proposal = this.requireProposal(proposalId);
    if (proposal.status !== "draft") {
      throw new Error(`Cannot assign agents while proposal '${proposalId}' is in status '${proposal.status}' (must be 'draft').`);
    }
    const implementerAgentId = typeof agents.implementerAgentId === "string" ? agents.implementerAgentId.trim() : "";
    const reviewerAgentId = typeof agents.reviewerAgentId === "string" ? agents.reviewerAgentId.trim() : "";
    if (!implementerAgentId || !reviewerAgentId) throw new Error("Both implementerAgentId and reviewerAgentId are required.");
    if (implementerAgentId.toLowerCase() === reviewerAgentId.toLowerCase()) {
      throw new Error("implementerAgentId and reviewerAgentId must differ.");
    }
    proposal.implementerAgentId = implementerAgentId;
    proposal.reviewerAgentId = reviewerAgentId;
    proposal.updatedAt = this.nowIso();
    this.saveProposals();
    return cloneProposal(proposal);
  }

  public resolveActiveWorktreePath(proposalId: string): string | null {
    const proposal = this.proposals.get(proposalId);
    if (!proposal || (proposal.status !== "implementing" && proposal.status !== "reviewing")) return null;
    if (!proposal.worktreePath || !this.isManagedWorktreePath(proposal.worktreePath) || !fs.existsSync(proposal.worktreePath)) return null;
    return path.resolve(proposal.worktreePath);
  }

  public findProposalByApprovalId(approvalId: string): SelfEvolutionProposal | null {
    for (const proposal of this.proposals.values()) {
      if (proposal.approvalId === approvalId) return cloneProposal(proposal);
    }
    return null;
  }

  public createProposal(input: CreateSelfEvolutionProposalInput): SelfEvolutionProposal {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    const summary = typeof input.summary === "string" ? input.summary.trim() : "";
    const rationale = typeof input.rationale === "string" ? input.rationale.trim() : "";
    if (!title) throw new Error("Self-evolution proposal requires a non-empty 'title'.");
    if (!summary) throw new Error("Self-evolution proposal requires a non-empty 'summary'.");
    if (!rationale) throw new Error("Self-evolution proposal requires a non-empty 'rationale'.");

    const category: SelfEvolutionCategory = input.category ?? "agent_code_fix";
    if (!isSelfEvolutionCategory(category)) {
      throw new Error(`Invalid self-evolution category: ${String(category)}`);
    }

    if (!Array.isArray(input.evidenceRefs)) {
      throw new Error("Self-evolution proposal requires 'evidenceRefs' with at least 1 reference.");
    }
    const evidenceRefs = Array.from(
      new Set(
        input.evidenceRefs
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0),
      ),
    );
    if (evidenceRefs.length < 1) {
      throw new Error("Self-evolution proposal must include at least 1 non-empty evidenceRef; ungrounded proposals are forbidden.");
    }

    const implementerAgentId = typeof input.implementerAgentId === "string" && input.implementerAgentId.trim()
      ? input.implementerAgentId.trim()
      : null;
    const reviewerAgentId = typeof input.reviewerAgentId === "string" && input.reviewerAgentId.trim()
      ? input.reviewerAgentId.trim()
      : null;

    if (implementerAgentId && reviewerAgentId && implementerAgentId.toLowerCase() === reviewerAgentId.toLowerCase()) {
      throw new Error(
        `implementerAgentId ('${implementerAgentId}') and reviewerAgentId ('${reviewerAgentId}') must differ for cross-model blind-spot avoidance.`,
      );
    }

    let normalizedTargetFiles: string[] = [];
    if (input.targetFiles !== undefined) {
      if (!Array.isArray(input.targetFiles)) {
        throw new Error("'targetFiles' must be an array of repository-relative paths.");
      }
      if (input.targetFiles.length > 0) {
        const fence = validateEvolutionPatchPaths(input.targetFiles);
        if (!fence.allowed) {
          const detail = fence.violations.map((v) => `${v.rawPath} (${v.code}: ${v.reason})`).join("; ");
          throw new Error(`Target files violate self-evolution red-line fence: ${detail}`);
        }
        normalizedTargetFiles = fence.normalizedPaths;
      }
    }

    const sessionId = typeof input.sessionId === "string" && input.sessionId.trim()
      ? input.sessionId.trim()
      : null;
    const now = this.nowIso();
    const id = `evo_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

    const proposal: SelfEvolutionProposal = {
      id,
      title,
      summary,
      rationale,
      category,
      status: "draft",
      evidenceRefs,
      implementerAgentId,
      reviewerAgentId,
      targetFiles: normalizedTargetFiles,
      sessionId,
      baseCommitSha: null,
      headSha: null,
      patchSha256: null,
      branchName: null,
      worktreePath: null,
      changedFiles: [],
      pathFencePassed: false,
      pathFenceViolations: [],
      verifyPassed: false,
      verifySummary: null,
      crossReview: null,
      approvalId: null,
      preMergeHeadSha: null,
      mergedCommitSha: null,
      rollbackReason: null,
      rollbackBlockedReason: null,
      requiresManualIntervention: false,
      rejectionReason: null,
      failureReason: null,
      createdAt: now,
      updatedAt: now,
    };

    this.proposals.set(id, proposal);
    this.saveProposals();
    this.emitAudit("evolution.proposal_created", {
      proposalId: id,
      title,
      category,
      evidenceCount: evidenceRefs.length,
      implementerAgentId,
      reviewerAgentId,
      targetFiles: normalizedTargetFiles,
    }, sessionId, "agent");

    return cloneProposal(proposal);
  }

  public prepareWorktree(proposalId: string): SelfEvolutionProposal {
    const proposal = this.requireProposal(proposalId);
    if (proposal.status !== "draft" && proposal.status !== "failed") {
      throw new Error(`Cannot prepare worktree while proposal '${proposalId}' is in status '${proposal.status}'.`);
    }
    if (proposal.worktreePath && fs.existsSync(proposal.worktreePath)) {
      throw new Error(`Evolution worktree already exists for proposal '${proposalId}' at ${proposal.worktreePath}.`);
    }

    const headRes = runGitText(this.repoRoot, ["rev-parse", "--verify", "HEAD"]);
    if (!headRes.ok) {
      throw new Error(`Repository at '${this.repoRoot}' has no valid HEAD commit: ${headRes.stderr.trim()}`);
    }
    const baseCommitSha = headRes.stdout.trim();
    if (!GIT_SHA_RE.test(baseCommitSha)) {
      throw new Error(`Unexpected base HEAD SHA: '${baseCommitSha}'`);
    }

    const branchName = `evo/${proposal.id}`;
    const worktreePath = path.join(this.worktreesDir, proposal.id);
    if (!this.isManagedWorktreePath(worktreePath)) {
      throw new Error(`Refusing to create worktree outside managed evolution directory: ${worktreePath}`);
    }

    const branchExists = runGitText(this.repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`]);
    if (branchExists.ok) {
      throw new Error(`Evolution branch '${branchName}' already exists.`);
    }

    fs.mkdirSync(this.worktreesDir, { recursive: true, mode: 0o700 });
    const addRes = runGitText(this.repoRoot, ["worktree", "add", "-b", branchName, worktreePath, baseCommitSha]);
    if (!addRes.ok) {
      throw new Error(`Failed to create evolution worktree '${worktreePath}': ${addRes.stderr.trim() || addRes.stdout.trim()}`);
    }

    proposal.baseCommitSha = baseCommitSha;
    proposal.branchName = branchName;
    proposal.worktreePath = worktreePath;
    proposal.headSha = null;
    proposal.patchSha256 = null;
    proposal.changedFiles = [];
    proposal.pathFencePassed = false;
    proposal.pathFenceViolations = [];
    proposal.verifyPassed = false;
    proposal.verifySummary = null;
    proposal.crossReview = null;
    proposal.failureReason = null;
    proposal.status = "implementing";
    proposal.updatedAt = this.nowIso();

    this.saveProposals();
    this.emitAudit("evolution.worktree_prepared", {
      proposalId: proposal.id,
      baseCommitSha,
      branchName,
      worktreePath,
    }, proposal.sessionId, "system");

    return cloneProposal(proposal);
  }

  /**
   * Safely auto-commits clean, path-fence-verified uncommitted/untracked changes on the isolated
   * `evo/<proposalId>` worktree branch before verification so an implementer that finished editing
   * valid files without running `git commit` does not lose all its work.
   * NEVER bypasses the red-line path fence, symlink checks, or inline secret guard.
   */
  public commitIsolatedWorktreeChangesIfSafe(proposalId: string): {
    committed: boolean;
    headSha?: string;
    changedFiles: string[];
    blockedReason?: string;
  } {
    const proposal = this.requireProposal(proposalId);
    const worktreePath = proposal.worktreePath;
    const baseCommitSha = proposal.baseCommitSha;
    if (!worktreePath || !baseCommitSha || !fs.existsSync(worktreePath)) {
      return { committed: false, changedFiles: [] };
    }

    const untrackedRes = runGitText(worktreePath, ["ls-files", "-z", "--others", "--exclude-standard"]);
    const unstagedRes = runGitText(worktreePath, ["diff", "-z", "--name-only", "--no-renames"]);
    const stagedRes = runGitText(worktreePath, ["diff", "-z", "--cached", "--name-only", "--no-renames"]);
    const committedRes = runGitText(worktreePath, ["diff", "-z", "--name-only", "--no-renames", `${baseCommitSha}..HEAD`]);
    if (!untrackedRes.ok || !unstagedRes.ok || !stagedRes.ok || !committedRes.ok) {
      return { committed: false, changedFiles: [], blockedReason: "Failed to inspect git status in evolution worktree." };
    }

    const untrackedFiles = parseNulSeparatedPaths(untrackedRes.stdout);
    const unstagedFiles = parseNulSeparatedPaths(unstagedRes.stdout);
    const stagedFiles = parseNulSeparatedPaths(stagedRes.stdout);
    const committedFiles = parseNulSeparatedPaths(committedRes.stdout);
    const dirtyFiles = Array.from(new Set([...untrackedFiles, ...unstagedFiles, ...stagedFiles])).sort();
    if (dirtyFiles.length === 0) {
      return { committed: false, changedFiles: committedFiles };
    }

    const allChangedFiles = Array.from(new Set([...dirtyFiles, ...committedFiles])).sort();
    const pathFence = validateEvolutionPatchPaths(allChangedFiles);
    const gitModeViolations = [
      ...inspectGitDiffModeViolations(worktreePath, [`${baseCommitSha}..HEAD`]),
      ...inspectGitDiffModeViolations(worktreePath, [baseCommitSha]),
    ];
    const fsSymlinkViolations = inspectWorktreeSymlinkViolations(worktreePath, allChangedFiles);
    const allViolations = deduplicateViolations([
      ...pathFence.violations,
      ...gitModeViolations,
      ...fsSymlinkViolations,
    ]);
    if (allViolations.length > 0) {
      return {
        committed: false,
        changedFiles: allChangedFiles,
        blockedReason: `Path fence blocked auto-commit: ${allViolations.map((v) => `${v.rawPath} [${v.code}]`).join(", ")}`,
      };
    }

    // Refuse auto-commit if any dirty file contains inline secrets.
    for (const relPath of dirtyFiles) {
      const absPath = path.resolve(worktreePath, relPath);
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) continue;
      try {
        const content = fs.readFileSync(absPath, "utf8");
        if (detectInlineSecretPattern([content]) || classifyLocalSensitivity(content).level === "secret") {
          return {
            committed: false,
            changedFiles: allChangedFiles,
            blockedReason: `Potential secret detected in ${relPath}; refusing auto-commit.`,
          };
        }
      } catch (readErr) {
        void readErr;
      }
    }

    const stageRes = runGitText(worktreePath, ["add", "-A", "--", ...dirtyFiles]);
    if (!stageRes.ok) {
      return { committed: false, changedFiles: allChangedFiles, blockedReason: `git add failed: ${stageRes.stderr.trim()}` };
    }

    const safeTitle = proposal.title.replace(/[\r\n]+/g, " ").trim().slice(0, 72) || proposal.id;
    const commitRes = runGitText(
      worktreePath,
      ["commit", "-m", `evo(${proposal.id}): ${safeTitle}`],
      {
        GIT_AUTHOR_NAME: "Alcor Evolution",
        GIT_AUTHOR_EMAIL: "alcor-evo@local",
        GIT_COMMITTER_NAME: "Alcor Evolution",
        GIT_COMMITTER_EMAIL: "alcor-evo@local",
      },
    );
    if (!commitRes.ok) {
      return { committed: false, changedFiles: allChangedFiles, blockedReason: `git commit failed: ${commitRes.stderr.trim() || commitRes.stdout.trim()}` };
    }

    const headRes = runGitText(worktreePath, ["rev-parse", "--verify", "HEAD"]);
    const headSha = headRes.ok ? headRes.stdout.trim() : undefined;
    this.emitAudit("evolution.worktree_auto_committed", {
      proposalId: proposal.id,
      headSha: headSha ?? null,
      autoCommittedFiles: dirtyFiles,
      totalChangedFiles: allChangedFiles.length,
    }, proposal.sessionId, "system");
    return { committed: true, headSha, changedFiles: allChangedFiles };
  }

  private saveRecoveryPatchIfPresent(proposal: SelfEvolutionProposal): string | null {
    const worktreePath = proposal.worktreePath;
    const baseCommitSha = proposal.baseCommitSha;
    if (!worktreePath || !baseCommitSha || !fs.existsSync(worktreePath)) return null;
    try {
      const untrackedRes = runGitText(worktreePath, ["ls-files", "-z", "--others", "--exclude-standard"]);
      const diffFilesRes = runGitText(worktreePath, ["diff", "-z", "--name-only", "--no-renames", baseCommitSha]);
      if (!untrackedRes.ok || !diffFilesRes.ok) return null;

      const untracked = parseNulSeparatedPaths(untrackedRes.stdout);
      const trackedChanged = parseNulSeparatedPaths(diffFilesRes.stdout);
      const safeTracked = trackedChanged.filter((f) => validateEvolutionPatchPaths([f]).allowed);
      const safeUntracked = untracked.filter(
        (f) => validateEvolutionPatchPaths([f]).allowed && inspectWorktreeSymlinkViolations(worktreePath, [f]).length === 0,
      );
      if (safeTracked.length === 0 && safeUntracked.length === 0) return null;

      const sections: string[] = [];
      if (safeTracked.length > 0) {
        const diffRes = runGitText(worktreePath, ["diff", "--no-ext-diff", "--binary", baseCommitSha, "--", ...safeTracked]);
        if (diffRes.ok && diffRes.stdout.trim()) {
          sections.push(diffRes.stdout);
        }
      }
      for (const relPath of safeUntracked) {
        const absPath = path.resolve(worktreePath, relPath);
        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) continue;
        const raw = fs.readFileSync(absPath, "utf8");
        const lines = raw.split("\n");
        const body = lines.map((l) => `+${l}`).join("\n");
        sections.push([
          `diff --git a/${relPath} b/${relPath}`,
          "new file mode 100644",
          "--- /dev/null",
          `+++ b/${relPath}`,
          `@@ -0,0 +1,${lines.length} @@`,
          body,
        ].join("\n"));
      }
      if (sections.length === 0) return null;

      const dynamicSecrets = this.readDynamicSecrets();
      const rawPatch = sections.join("\n\n");
      const redacted = redactSecretString(rawPatch, dynamicSecrets).value;
      const bounded = truncateBoundedOutput(redacted, 512 * 1024);

      const proposalDir = path.join(this.evolutionDir, proposal.id);
      fs.mkdirSync(proposalDir, { recursive: true, mode: 0o700 });
      const patchPath = path.join(proposalDir, "recovery.patch");
      const tmpPath = `${patchPath}.${crypto.randomUUID()}.tmp`;
      const fd = fs.openSync(tmpPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, bounded, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, patchPath);

      atomicWriteJson(path.join(proposalDir, "recovery.json"), {
        proposalId: proposal.id,
        title: proposal.title,
        baseCommitSha,
        savedAt: this.nowIso(),
        trackedFiles: safeTracked,
        untrackedFiles: safeUntracked,
        patchPath,
      });

      this.emitAudit("evolution.recovery_patch_saved", {
        proposalId: proposal.id,
        patchPath,
        trackedCount: safeTracked.length,
        untrackedCount: safeUntracked.length,
      }, proposal.sessionId, "system");
      return patchPath;
    } catch (err) {
      // Recovery snapshot is strictly fail-open so proposal cleanup never blocks.
      void err;
      return null;
    }
  }

  public async verifyWorktree(proposalId: string): Promise<SelfEvolutionProposal> {
    if (this.activeVerifyIds.has(proposalId)) {
      throw new Error(`Verification is already running for proposal '${proposalId}'.`);
    }
    const proposal = this.requireProposal(proposalId);
    if (proposal.status !== "implementing" && proposal.status !== "reviewing" && proposal.status !== "failed") {
      throw new Error(`Cannot verify worktree while proposal '${proposalId}' is in status '${proposal.status}'.`);
    }
    if (!proposal.worktreePath || !proposal.baseCommitSha || !proposal.branchName) {
      throw new Error(`Proposal '${proposalId}' has no prepared evolution worktree.`);
    }
    if (!fs.existsSync(proposal.worktreePath)) {
      throw new Error(`Evolution worktree path does not exist: ${proposal.worktreePath}`);
    }

    const worktreePath = proposal.worktreePath;
    const baseCommitSha = proposal.baseCommitSha;
    const branchName = proposal.branchName;

    this.activeVerifyIds.add(proposalId);
    try {
      proposal.status = "verifying";
      proposal.verifyPassed = false;
      proposal.pathFencePassed = false;
      proposal.pathFenceViolations = [];
      proposal.verifySummary = null;
      proposal.crossReview = null;
      proposal.headSha = null;
      proposal.patchSha256 = null;
      proposal.failureReason = null;
      proposal.updatedAt = this.nowIso();
      this.saveProposals();

      const failVerify = (reason: string, options: {
        pathFencePassed?: boolean;
        violations?: PathFenceViolation[];
        changedFiles?: string[];
        headSha?: string | null;
        patchSha256?: string | null;
        verifySummary?: SelfEvolutionVerifySummary | null;
        eventType?: string;
      } = {}): SelfEvolutionProposal => {
        proposal.status = "failed";
        proposal.verifyPassed = false;
        proposal.pathFencePassed = options.pathFencePassed ?? false;
        proposal.pathFenceViolations = options.violations ? [...options.violations] : [];
        proposal.changedFiles = options.changedFiles ? [...options.changedFiles] : proposal.changedFiles;
        proposal.headSha = options.headSha ?? null;
        proposal.patchSha256 = options.patchSha256 ?? null;
        proposal.verifySummary = options.verifySummary ?? null;
        proposal.failureReason = reason;
        proposal.updatedAt = this.nowIso();
        this.saveProposals();
        this.emitAudit(options.eventType ?? "evolution.verify_failed", {
          proposalId: proposal.id,
          reason,
          pathFencePassed: proposal.pathFencePassed,
          violationCount: proposal.pathFenceViolations.length,
          changedFiles: proposal.changedFiles,
        }, proposal.sessionId, "system");
        return cloneProposal(proposal);
      };

      const wtHeadRes = runGitText(worktreePath, ["rev-parse", "--verify", "HEAD"]);
      if (!wtHeadRes.ok || !GIT_SHA_RE.test(wtHeadRes.stdout.trim())) {
        return failVerify(`Failed to inspect HEAD in evolution worktree: ${wtHeadRes.stderr.trim()}`);
      }
      const headSha = wtHeadRes.stdout.trim();

      const untrackedRes = runGitText(worktreePath, ["ls-files", "-z", "--others", "--exclude-standard"]);
      const unstagedRes = runGitText(worktreePath, ["diff", "-z", "--name-only", "--no-renames"]);
      const stagedRes = runGitText(worktreePath, ["diff", "-z", "--cached", "--name-only", "--no-renames"]);
      const committedRes = runGitText(worktreePath, ["diff", "-z", "--name-only", "--no-renames", `${baseCommitSha}..HEAD`]);
      const baseToWorktreeRes = runGitText(worktreePath, ["diff", "-z", "--name-only", "--no-renames", baseCommitSha]);

      if (!untrackedRes.ok || !unstagedRes.ok || !stagedRes.ok || !committedRes.ok || !baseToWorktreeRes.ok) {
        return failVerify("Failed to inspect git diff or untracked files in evolution worktree.");
      }

      const untrackedFiles = parseNulSeparatedPaths(untrackedRes.stdout);
      const unstagedFiles = parseNulSeparatedPaths(unstagedRes.stdout);
      const stagedFiles = parseNulSeparatedPaths(stagedRes.stdout);
      const committedFiles = parseNulSeparatedPaths(committedRes.stdout);
      const baseToWorktreeFiles = parseNulSeparatedPaths(baseToWorktreeRes.stdout);

      const allChangedFiles = Array.from(
        new Set([...untrackedFiles, ...unstagedFiles, ...stagedFiles, ...committedFiles, ...baseToWorktreeFiles]),
      ).sort();

      if (allChangedFiles.length === 0) {
        return failVerify("No changed files detected in evolution worktree.", { changedFiles: [] });
      }

      // Hard red-line path fence + git symlink/submodule mode check + physical worktree symlink walk.
      const pathFence = validateEvolutionPatchPaths(allChangedFiles);
      const gitModeViolations = [
        ...inspectGitDiffModeViolations(worktreePath, [`${baseCommitSha}..HEAD`]),
        ...inspectGitDiffModeViolations(worktreePath, [baseCommitSha]),
      ];
      const fsSymlinkViolations = inspectWorktreeSymlinkViolations(worktreePath, allChangedFiles);
      const allViolations = deduplicateViolations([
        ...pathFence.violations,
        ...gitModeViolations,
        ...fsSymlinkViolations,
      ]);

      if (allViolations.length > 0) {
        const summaryMsg = allViolations.map((v) => `${v.rawPath} [${v.code}]`).join(", ");
        return failVerify(`Evolution red-line path fence violated: ${summaryMsg}`, {
          pathFencePassed: false,
          violations: allViolations,
          changedFiles: allChangedFiles,
          eventType: "evolution.path_fence_blocked",
        });
      }

      // Reject uncommitted or untracked files so the exact verified/approved commit SHA is immutable.
      const porcelainRes = runGitText(worktreePath, ["status", "--porcelain=v1", "-uall"]);
      const hasDirtyFiles = untrackedFiles.length > 0
        || unstagedFiles.length > 0
        || stagedFiles.length > 0
        || (porcelainRes.ok && porcelainRes.stdout.trim().length > 0);

      if (hasDirtyFiles) {
        return failVerify(
          "Uncommitted or untracked changes exist in evolution worktree; commit all changes cleanly on the evolution branch before verification.",
          { pathFencePassed: true, changedFiles: allChangedFiles },
        );
      }

      if (headSha === baseCommitSha || committedFiles.length === 0) {
        return failVerify("Evolution branch has no committed diff against baseCommitSha.", {
          pathFencePassed: true,
          changedFiles: committedFiles,
        });
      }

      const ancestorCheck = runGitText(worktreePath, ["merge-base", "--is-ancestor", baseCommitSha, headSha]);
      if (!ancestorCheck.ok) {
        return failVerify(`Evolution HEAD (${headSha}) is not a descendant of baseCommitSha (${baseCommitSha}).`, {
          pathFencePassed: true,
          changedFiles: committedFiles,
        });
      }

      const branchRefRes = runGitText(this.repoRoot, ["rev-parse", "--verify", `refs/heads/${branchName}`]);
      if (!branchRefRes.ok || branchRefRes.stdout.trim() !== headSha) {
        return failVerify(
          `Evolution worktree HEAD (${headSha}) does not match branch '${branchName}' (${branchRefRes.stdout.trim() || "missing"}).`,
          { pathFencePassed: true, changedFiles: committedFiles },
        );
      }

      if (!proposal.implementerAgentId || !proposal.implementerAgentId.trim()) {
        return failVerify(
          "Self-evolution proposal requires a non-empty 'implementerAgentId' before verification and independent cross-review.",
          { pathFencePassed: true, changedFiles: committedFiles },
        );
      }

      const patchSha256 = computePatchSha256(worktreePath, baseCommitSha, headSha);

      let verifyResult: SelfEvolutionVerifyResult;
      const runStarted = performance.now();
      try {
        verifyResult = await this.verifyCommandRunner(worktreePath);
      } catch (err) {
        verifyResult = {
          ok: false,
          exitCode: 1,
          output: err instanceof Error ? err.message : String(err),
          durationMs: Math.max(0, Math.round(performance.now() - runStarted)),
        };
      }

      const ranAt = this.nowIso();
      const rawVerifyOutput = typeof verifyResult.output === "string" ? verifyResult.output : "";
      const redactedVerifyOutput = redactSecretString(rawVerifyOutput, this.readDynamicSecrets()).value;
      const verifyArtifactPath = path.join(this.evolutionDir, proposal.id, "verify.json");
      atomicWriteJson(verifyArtifactPath, {
        proposalId: proposal.id,
        branchName,
        baseCommitSha,
        headSha,
        patchSha256,
        changedFiles: committedFiles,
        ok: verifyResult.ok,
        exitCode: verifyResult.exitCode,
        durationMs: verifyResult.durationMs,
        output: truncateBoundedOutput(redactedVerifyOutput, MAX_VERIFY_OUTPUT_BYTES),
        ranAt,
      });

      const verifySummary: SelfEvolutionVerifySummary = {
        ok: verifyResult.ok,
        exitCode: verifyResult.exitCode,
        durationMs: verifyResult.durationMs,
        outputPreview: truncateBoundedOutput(redactedVerifyOutput, MAX_VERIFY_PREVIEW_CHARS),
        artifactPath: verifyArtifactPath,
        ranAt,
      };

      if (!verifyResult.ok) {
        return failVerify(`Verification command failed with exit code ${verifyResult.exitCode}.`, {
          pathFencePassed: true,
          changedFiles: committedFiles,
          headSha,
          patchSha256,
          verifySummary,
        });
      }

      proposal.pathFencePassed = true;
      proposal.pathFenceViolations = [];
      proposal.verifyPassed = true;
      proposal.changedFiles = committedFiles;
      proposal.headSha = headSha;
      proposal.patchSha256 = patchSha256;
      proposal.verifySummary = verifySummary;
      proposal.failureReason = null;
      proposal.status = "reviewing";
      proposal.updatedAt = this.nowIso();
      this.saveProposals();

      this.emitAudit("evolution.verify_passed", {
        proposalId: proposal.id,
        headSha,
        patchSha256,
        changedFiles: committedFiles,
        durationMs: verifyResult.durationMs,
      }, proposal.sessionId, "system");

      return cloneProposal(proposal);
    } finally {
      this.activeVerifyIds.delete(proposalId);
    }
  }

  /**
   * Computes the current committed patch identity (`baseSha`, `headSha`, `patchSha256`) and
   * working-tree cleanliness for a proposal's isolated worktree without modifying proposal state.
   * Used by `AutoEvolutionRunner` to short-circuit no-op revision rounds before wasting verify/review.
   */
  public getWorktreePatchIdentity(proposalId: string): {
    baseSha: string;
    headSha: string;
    patchSha256: string;
    hasUncommittedChanges: boolean;
  } | null {
    const proposal = this.getProposal(proposalId);
    if (!proposal?.worktreePath || !proposal.baseCommitSha) return null;
    if (!fs.existsSync(proposal.worktreePath) || !fs.statSync(proposal.worktreePath).isDirectory()) {
      return null;
    }
    const headRes = runGitText(proposal.worktreePath, ["rev-parse", "HEAD"]);
    if (!headRes.ok) return null;
    const headSha = headRes.stdout.trim();
    if (!headSha) return null;
    const statusRes = runGitText(proposal.worktreePath, ["status", "--porcelain"]);
    const hasUncommittedChanges = statusRes.ok && statusRes.stdout.trim().length > 0;
    try {
      const patchSha256 = computePatchSha256(proposal.worktreePath, proposal.baseCommitSha, headSha);
      return {
        baseSha: proposal.baseCommitSha,
        headSha,
        patchSha256,
        hasUncommittedChanges,
      };
    } catch (err) {
      void err;
      return null;
    }
  }

  public recordCrossReview(proposalId: string, review: RecordCrossReviewInput): SelfEvolutionProposal {
    const proposal = this.requireProposal(proposalId);
    if (proposal.status !== "reviewing") {
      throw new Error(`Cannot record cross-review while proposal '${proposalId}' is in status '${proposal.status}' (must be 'reviewing').`);
    }
    if (!proposal.verifyPassed || !proposal.pathFencePassed) {
      throw new Error(`Proposal '${proposalId}' must pass path fence and verification before cross-review.`);
    }

    const reviewerAgentId = typeof review.reviewerAgentId === "string" ? review.reviewerAgentId.trim() : "";
    if (!reviewerAgentId) {
      throw new Error("Cross-review requires a non-empty 'reviewerAgentId'.");
    }
    if (review.verdict !== "approved" && review.verdict !== "changes_requested") {
      throw new Error(`Invalid cross-review verdict: ${String(review.verdict)}`);
    }
    const summary = typeof review.summary === "string" ? review.summary.trim() : "";
    if (!summary) {
      throw new Error("Cross-review requires a non-empty 'summary'.");
    }

    const implementerAgentId = proposal.implementerAgentId?.trim() ?? "";
    if (!implementerAgentId) {
      throw new Error(
        `Cannot record cross-review for proposal '${proposalId}': missing non-empty 'implementerAgentId' required to verify independent cross-model review.`,
      );
    }

    if (review.allowSameAgentFallback === true) {
      throw new Error(
        "Self-review fallback ('allowSameAgentFallback') is forbidden; an independent reviewerAgentId distinct from implementerAgentId is required.",
      );
    }

    if (reviewerAgentId.toLowerCase() === implementerAgentId.toLowerCase()) {
      throw new Error(
        `Self-review rejected: reviewerAgentId ('${reviewerAgentId}') matches implementerAgentId ('${implementerAgentId}'). An independent reviewer is required.`,
      );
    }

    const allowSameAgentFallback = false;

    const findings = Array.isArray(review.findings)
      ? review.findings.filter((f): f is string => typeof f === "string").map((f) => f.trim()).filter((f) => f.length > 0)
      : [];

    const now = this.nowIso();
    proposal.reviewerAgentId = reviewerAgentId;
    proposal.crossReview = {
      reviewerAgentId,
      verdict: review.verdict,
      summary,
      findings,
      workSessionId: typeof review.workSessionId === "string" && review.workSessionId.trim() ? review.workSessionId.trim() : null,
      allowSameAgentFallback,
      reviewedAt: now,
    };

    if (review.verdict === "changes_requested") {
      proposal.status = "implementing";
      proposal.verifyPassed = false;
    }
    proposal.updatedAt = now;
    this.saveProposals();

    this.emitAudit("evolution.cross_review_recorded", {
      proposalId: proposal.id,
      reviewerAgentId,
      verdict: review.verdict,
      findingsCount: findings.length,
      allowSameAgentFallback,
    }, proposal.sessionId, "agent");

    return cloneProposal(proposal);
  }

  public requestMergeApproval(proposalId: string, sessionId?: string): { proposal: SelfEvolutionProposal; approval: ApprovalRequestRecord } {
    const proposal = this.requireProposal(proposalId);
    if (proposal.status !== "reviewing") {
      throw new Error(`Cannot request merge approval while proposal '${proposalId}' is in status '${proposal.status}' (must be 'reviewing').`);
    }
    if (!proposal.verifyPassed) {
      throw new Error(`Proposal '${proposalId}' cannot request approval: verification has not passed.`);
    }
    if (!proposal.pathFencePassed || proposal.pathFenceViolations.length > 0) {
      throw new Error(`Proposal '${proposalId}' cannot request approval: red-line path fence has not passed.`);
    }
    if (proposal.crossReview?.verdict !== "approved") {
      throw new Error(`Proposal '${proposalId}' cannot request approval without an approved cross-review.`);
    }
    const implementerAgentId = proposal.implementerAgentId?.trim() ?? "";
    if (!implementerAgentId) {
      throw new Error(`Proposal '${proposalId}' cannot request approval: missing non-empty 'implementerAgentId'.`);
    }
    const reviewerAgentId = proposal.crossReview.reviewerAgentId?.trim() ?? "";
    if (
      !reviewerAgentId
      || reviewerAgentId.toLowerCase() === implementerAgentId.toLowerCase()
      || proposal.crossReview.allowSameAgentFallback
    ) {
      throw new Error(
        `Proposal '${proposalId}' cannot request approval: independent cross-model review requires reviewerAgentId ('${reviewerAgentId}') distinct from implementerAgentId ('${implementerAgentId}').`,
      );
    }
    if (!proposal.baseCommitSha || !proposal.headSha || !proposal.patchSha256 || !proposal.branchName) {
      throw new Error(`Proposal '${proposalId}' is missing verified commit/patch metadata.`);
    }

    // Re-verify live branch commit SHA, cleanliness, patch hash, and path fence to prevent pre-approval drift.
    const liveBranchRes = runGitText(this.repoRoot, ["rev-parse", "--verify", `refs/heads/${proposal.branchName}`]);
    if (!liveBranchRes.ok) {
      throw new Error(`Evolution branch '${proposal.branchName}' no longer exists.`);
    }
    const currentHeadSha = liveBranchRes.stdout.trim();
    if (proposal.worktreePath && fs.existsSync(proposal.worktreePath)) {
      const wtHeadRes = runGitText(proposal.worktreePath, ["rev-parse", "--verify", "HEAD"]);
      const wtStatus = runGitText(proposal.worktreePath, ["status", "--porcelain=v1", "-uall"]);
      if (!wtHeadRes.ok || wtHeadRes.stdout.trim() !== currentHeadSha) {
        throw new Error("Evolution worktree HEAD drifted from evolution branch tip; re-run verifyWorktree.");
      }
      if (!wtStatus.ok || wtStatus.stdout.trim().length > 0) {
        throw new Error("Evolution worktree has uncommitted changes since verification; re-run verifyWorktree.");
      }
    }

    const currentPatchSha256 = computePatchSha256(this.repoRoot, proposal.baseCommitSha, currentHeadSha);
    if (currentHeadSha !== proposal.headSha || currentPatchSha256 !== proposal.patchSha256) {
      throw new Error(
        `Proposal '${proposalId}' drifted since verification (expected headSha=${proposal.headSha}, patchSha256=${proposal.patchSha256}; got headSha=${currentHeadSha}, patchSha256=${currentPatchSha256}). Re-run verifyWorktree.`,
      );
    }

    const commitFilesRes = runGitText(this.repoRoot, ["diff", "-z", "--name-only", "--no-renames", `${proposal.baseCommitSha}..${currentHeadSha}`]);
    const commitFiles = commitFilesRes.ok ? parseNulSeparatedPaths(commitFilesRes.stdout) : [];
    const fence = validateEvolutionPatchPaths(commitFiles);
    const modeViolations = inspectGitDiffModeViolations(this.repoRoot, [`${proposal.baseCommitSha}..${currentHeadSha}`]);
    if (commitFiles.length === 0 || !fence.allowed || modeViolations.length > 0) {
      throw new Error(`Proposal '${proposalId}' failed pre-approval path fence re-verification.`);
    }

    const explicitSessionId = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
    const candidateSessionId = explicitSessionId ?? proposal.sessionId;
    let targetSessionId: string;
    if (candidateSessionId) {
      const existing = this.db.getSession(candidateSessionId);
      if (!existing) {
        if (explicitSessionId) throw new Error(`Session not found for merge approval: ${explicitSessionId}`);
        targetSessionId = this.db.getOrCreatePrimaryBotSession().id;
      } else {
        targetSessionId = existing.id;
      }
    } else {
      targetSessionId = this.db.getOrCreatePrimaryBotSession().id;
    }

    // Immutable kernel/tool_gateway.ts restricts `kind` to "tool_approval" | "unknown_side_effect" | "confirmation",
    // and routes.ts handles non-tool confirmation approvals cleanly; mark evolution merge via details.approvalKind.
    const approval = this.ledger.createApproval({
      sessionId: targetSessionId,
      kind: "confirmation",
      title: `自进化合并审批：${proposal.title}`.slice(0, 120),
      summary: proposal.summary.slice(0, 400),
      details: {
        approvalKind: SELF_EVOLUTION_APPROVAL_KIND,
        selfEvolutionMerge: true,
        proposalId: proposal.id,
        branchName: proposal.branchName,
        baseCommitSha: proposal.baseCommitSha,
        headSha: proposal.headSha,
        patchSha256: proposal.patchSha256,
        changedFiles: proposal.changedFiles,
        implementerAgentId: proposal.implementerAgentId,
        reviewerAgentId: proposal.crossReview.reviewerAgentId,
        verifyPassed: true,
        reviewSummary: proposal.crossReview.summary,
      },
      bindingHash: proposal.patchSha256,
    });

    proposal.sessionId = targetSessionId;
    proposal.approvalId = approval.id;
    proposal.status = "awaiting_approval";
    proposal.updatedAt = this.nowIso();
    this.saveProposals();

    this.emitAudit("evolution.approval_requested", {
      proposalId: proposal.id,
      approvalId: approval.id,
      headSha: proposal.headSha,
      patchSha256: proposal.patchSha256,
    }, targetSessionId, "agent");

    try {
      this.onInboxUpdated?.(approval.id);
    } catch {
      // Observer notification is fail-open.
    }

    return { proposal: cloneProposal(proposal), approval };
  }

  public async applyApprovedProposal(proposalId: string, approvalId?: string): Promise<SelfEvolutionProposal> {
    if (this.activeApplyIds.has(proposalId)) {
      throw new Error(`Proposal '${proposalId}' is already being applied.`);
    }

    const proposal = this.requireProposal(proposalId);
    if (proposal.status !== "awaiting_approval") {
      throw new Error(`Cannot apply proposal '${proposalId}' in status '${proposal.status}' (must be 'awaiting_approval').`);
    }
    if (!proposal.verifyPassed || !proposal.pathFencePassed || proposal.crossReview?.verdict !== "approved") {
      throw new Error(`Proposal '${proposalId}' has not completed verification, path fence, and cross-review gates.`);
    }
    const implementerAgentId = proposal.implementerAgentId?.trim() ?? "";
    const reviewerAgentId = proposal.crossReview.reviewerAgentId?.trim() ?? "";
    if (
      !implementerAgentId
      || !reviewerAgentId
      || implementerAgentId.toLowerCase() === reviewerAgentId.toLowerCase()
      || proposal.crossReview.allowSameAgentFallback
    ) {
      throw new Error(
        `Proposal '${proposalId}' failed independent cross-model review verification before apply (implementer='${implementerAgentId}', reviewer='${reviewerAgentId}').`,
      );
    }
    if (!proposal.baseCommitSha || !proposal.headSha || !proposal.patchSha256 || !proposal.branchName) {
      throw new Error(`Proposal '${proposalId}' is missing required commit or patch hash metadata.`);
    }

    const effectiveApprovalId = (typeof approvalId === "string" && approvalId.trim()) ? approvalId.trim() : proposal.approvalId;
    if (!effectiveApprovalId) {
      throw new Error(`Proposal '${proposalId}' has no linked Inbox approvalId.`);
    }
    if (proposal.approvalId && effectiveApprovalId !== proposal.approvalId) {
      throw new Error(`Approval '${effectiveApprovalId}' does not match proposal '${proposalId}' linked approval '${proposal.approvalId}'.`);
    }

    const approval = this.ledger.getApproval(effectiveApprovalId);
    if (!approval) {
      throw new Error(`Linked Inbox approval not found: ${effectiveApprovalId}`);
    }
    const isSelfEvoApproval = approval.details?.selfEvolutionMerge === true
      || approval.details?.approvalKind === SELF_EVOLUTION_APPROVAL_KIND
      || (approval.kind as string) === SELF_EVOLUTION_APPROVAL_KIND;
    if (!isSelfEvoApproval || approval.details?.proposalId !== proposal.id) {
      throw new Error(`Approval '${effectiveApprovalId}' is not bound to self-evolution proposal '${proposal.id}'.`);
    }
    if (approval.status !== "approved") {
      throw new Error(`Proposal '${proposalId}' cannot be applied because approval '${effectiveApprovalId}' status is '${approval.status}' (expected 'approved').`);
    }

    // TOCTOU anti-swap defense: recompute live branch tip & patchSha256 and compare against approved bindingHash.
    const liveBranchRes = runGitText(this.repoRoot, ["rev-parse", "--verify", `refs/heads/${proposal.branchName}`]);
    if (!liveBranchRes.ok) {
      throw new Error(`Evolution branch '${proposal.branchName}' no longer exists; refusing to apply.`);
    }
    const currentHeadSha = liveBranchRes.stdout.trim();
    if (!GIT_SHA_RE.test(currentHeadSha)) {
      throw new Error(`Invalid evolution branch tip SHA: '${currentHeadSha}'`);
    }

    if (proposal.worktreePath && fs.existsSync(proposal.worktreePath)) {
      const wtHeadRes = runGitText(proposal.worktreePath, ["rev-parse", "--verify", "HEAD"]);
      const wtStatusRes = runGitText(proposal.worktreePath, ["status", "--porcelain=v1", "-uall"]);
      if (!wtHeadRes.ok || wtHeadRes.stdout.trim() !== currentHeadSha) {
        this.emitAudit("evolution.toctou_blocked", {
          proposalId: proposal.id,
          approvalId: effectiveApprovalId,
          reason: "worktree_head_mismatch",
          expectedHeadSha: proposal.headSha,
          branchHeadSha: currentHeadSha,
        }, proposal.sessionId, "system");
        throw new Error("TOCTOU guard: evolution worktree HEAD does not match branch tip (bindingHash integrity compromised).");
      }
      if (!wtStatusRes.ok || wtStatusRes.stdout.trim().length > 0) {
        this.emitAudit("evolution.toctou_blocked", {
          proposalId: proposal.id,
          approvalId: effectiveApprovalId,
          reason: "dirty_worktree_post_approval",
        }, proposal.sessionId, "system");
        throw new Error("TOCTOU guard: evolution worktree contains uncommitted files after approval (bindingHash integrity compromised).");
      }
    }

    const currentPatchSha256 = computePatchSha256(this.repoRoot, proposal.baseCommitSha, currentHeadSha);
    if (approval.bindingHash !== currentPatchSha256 || proposal.patchSha256 !== currentPatchSha256) {
      this.emitAudit("evolution.toctou_blocked", {
        proposalId: proposal.id,
        approvalId: effectiveApprovalId,
        approvedBindingHash: approval.bindingHash,
        recordedPatchSha256: proposal.patchSha256,
        currentPatchSha256,
        recordedHeadSha: proposal.headSha,
        currentHeadSha,
      }, proposal.sessionId, "system");
      throw new Error(
        `TOCTOU bindingHash mismatch: approved bindingHash '${approval.bindingHash}' does not match current commit patchSha256 '${currentPatchSha256}'. Refusing to merge.`,
      );
    }

    if (currentHeadSha !== proposal.headSha) {
      this.emitAudit("evolution.toctou_blocked", {
        proposalId: proposal.id,
        approvalId: effectiveApprovalId,
        recordedHeadSha: proposal.headSha,
        currentHeadSha,
      }, proposal.sessionId, "system");
      throw new Error(
        `TOCTOU commit drift: approved headSha '${proposal.headSha}' does not match current branch tip '${currentHeadSha}'. Refusing to merge.`,
      );
    }

    // Re-validate red-line path fence + git modes on exact commit diff BEFORE merging.
    const commitFilesRes = runGitText(this.repoRoot, ["diff", "-z", "--name-only", "--no-renames", `${proposal.baseCommitSha}..${currentHeadSha}`]);
    if (!commitFilesRes.ok) {
      throw new Error(`Failed to inspect exact commit diff before merge: ${commitFilesRes.stderr.trim()}`);
    }
    const commitFiles = parseNulSeparatedPaths(commitFilesRes.stdout);
    const fence = validateEvolutionPatchPaths(commitFiles);
    const modeViolations = inspectGitDiffModeViolations(this.repoRoot, [`${proposal.baseCommitSha}..${currentHeadSha}`]);
    const wtSymlinkViolations = proposal.worktreePath && fs.existsSync(proposal.worktreePath)
      ? inspectWorktreeSymlinkViolations(proposal.worktreePath, commitFiles)
      : [];
    const combinedViolations = deduplicateViolations([...fence.violations, ...modeViolations, ...wtSymlinkViolations]);

    if (commitFiles.length === 0 || combinedViolations.length > 0) {
      this.emitAudit("evolution.path_fence_blocked", {
        proposalId: proposal.id,
        stage: "pre_merge",
        violations: combinedViolations,
      }, proposal.sessionId, "system");
      throw new Error(
        `Pre-merge red-line path fence rejected commit ${currentHeadSha}: ${combinedViolations.map((v) => `${v.rawPath} (${v.code})`).join(", ") || "empty diff"}`,
      );
    }

    // Refuse to merge if main repoRoot has uncommitted tracked changes (or ongoing merge/rebase) without mutating repo.
    const mainStatusRes = runGitText(this.repoRoot, ["status", "--porcelain", "--untracked-files=no"]);
    if (!mainStatusRes.ok) {
      throw new Error(`Failed to check main repository status: ${mainStatusRes.stderr.trim()}`);
    }
    const mergeHeadCheck = runGitText(this.repoRoot, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
    if (mainStatusRes.stdout.trim().length > 0 || mergeHeadCheck.ok) {
      throw new Error("dirty_main_working_tree: Main repository has uncommitted tracked changes or an unfinished merge; refusing to merge without mutating repo.");
    }

    const preMergeHeadRes = runGitText(this.repoRoot, ["rev-parse", "--verify", "HEAD"]);
    if (!preMergeHeadRes.ok || !GIT_SHA_RE.test(preMergeHeadRes.stdout.trim())) {
      throw new Error(`Failed to read main repository HEAD before merge: ${preMergeHeadRes.stderr.trim()}`);
    }
    const preMergeHeadSha = preMergeHeadRes.stdout.trim();

    this.activeApplyIds.add(proposalId);
    try {
      proposal.status = "merging";
      proposal.preMergeHeadSha = preMergeHeadSha;
      proposal.updatedAt = this.nowIso();
      this.saveProposals();

      const mergeRes = runGitText(
        this.repoRoot,
        ["merge", "--no-ff", "--no-edit", currentHeadSha],
        this.buildGitMergeEnv(),
      );
      if (!mergeRes.ok) {
        // Abort conflicted merge safely without clobbering pre-existing untracked files.
        const inMerge = runGitText(this.repoRoot, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
        if (inMerge.ok) {
          runGitText(this.repoRoot, ["merge", "--abort"]);
        }
        const postFailHead = runGitText(this.repoRoot, ["rev-parse", "--verify", "HEAD"]);
        if (postFailHead.ok && postFailHead.stdout.trim() !== preMergeHeadSha) {
          runGitText(this.repoRoot, ["reset", "--hard", preMergeHeadSha]);
        }
        const mergeErr = mergeRes.stderr.trim() || mergeRes.stdout.trim() || "git merge failed";
        proposal.status = "failed";
        proposal.failureReason = `Git merge failed: ${mergeErr}`;
        proposal.updatedAt = this.nowIso();
        this.saveProposals();
        this.emitAudit("evolution.merge_failed", {
          proposalId: proposal.id,
          preMergeHeadSha,
          headSha: currentHeadSha,
          error: mergeErr,
        }, proposal.sessionId, "system");
        throw new Error(`Git merge failed for proposal '${proposal.id}': ${mergeErr}`);
      }

      const persistRollbackFailed = (params: {
        rollbackReason: string;
        failureReason: string;
        mergedSha: string | null;
        blockedReason?: string | null;
        eventType: "evolution.rollback_blocked" | "evolution.rollback_failed";
        extraAudit?: Record<string, unknown>;
      }): SelfEvolutionProposal => {
        proposal.status = "rollback_failed";
        proposal.mergedCommitSha = params.mergedSha;
        proposal.rollbackReason = params.rollbackReason;
        proposal.rollbackBlockedReason = params.blockedReason ?? null;
        proposal.requiresManualIntervention = true;
        proposal.failureReason = params.failureReason;
        proposal.updatedAt = this.nowIso();
        this.saveProposals();
        this.emitAudit(params.eventType, {
          proposalId: proposal.id,
          approvalId: effectiveApprovalId,
          preMergeHeadSha,
          failedMergedCommitSha: params.mergedSha,
          rollbackReason: params.rollbackReason,
          failureReason: params.failureReason,
          requiresManualIntervention: true,
          ...(params.extraAudit ?? {}),
        }, proposal.sessionId, "system");
        return cloneProposal(proposal);
      };

      const executeSafeRollback = (params: {
        rollbackReason: string;
        expectedPostMergeHeadSha: string | null;
        requireCleanTreeMatch: boolean;
      }): SelfEvolutionProposal => {
        if (params.requireCleanTreeMatch && params.expectedPostMergeHeadSha) {
          const liveHeadRes = runGitText(this.repoRoot, ["rev-parse", "--verify", "HEAD"]);
          const liveHeadSha = liveHeadRes.ok ? liveHeadRes.stdout.trim() : null;
          if (!liveHeadRes.ok || liveHeadSha !== params.expectedPostMergeHeadSha) {
            const blockedReason = `Automatic rollback blocked to preserve concurrent repository changes: HEAD moved from ${params.expectedPostMergeHeadSha} to ${liveHeadSha ?? "unknown"} during post-merge health check. Manual intervention required.`;
            return persistRollbackFailed({
              rollbackReason: params.rollbackReason,
              failureReason: blockedReason,
              mergedSha: liveHeadSha ?? params.expectedPostMergeHeadSha,
              blockedReason,
              eventType: "evolution.rollback_blocked",
              extraAudit: {
                expectedPostMergeHeadSha: params.expectedPostMergeHeadSha,
                liveHeadSha,
                blockCause: "head_moved",
              },
            });
          }

          const liveStatusRes = runGitText(this.repoRoot, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"]);
          const liveMergeHead = runGitText(this.repoRoot, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
          const hasDirtyTrackedFiles = !liveStatusRes.ok || liveStatusRes.stdout.trim().length > 0 || liveMergeHead.ok;
          if (hasDirtyTrackedFiles) {
            const blockedReason = "Automatic rollback blocked to preserve concurrent user edits in tracked files during post-merge health check. Manual intervention required.";
            return persistRollbackFailed({
              rollbackReason: params.rollbackReason,
              failureReason: blockedReason,
              mergedSha: params.expectedPostMergeHeadSha,
              blockedReason,
              eventType: "evolution.rollback_blocked",
              extraAudit: {
                expectedPostMergeHeadSha: params.expectedPostMergeHeadSha,
                liveHeadSha,
                hasDirtyTrackedFiles: true,
                blockCause: liveMergeHead.ok ? "concurrent_merge" : "dirty_tracked_files",
              },
            });
          }
        }

        const resetRes = runGitText(this.repoRoot, ["reset", "--hard", preMergeHeadSha]);
        if (!resetRes.ok) {
          const resetErr = resetRes.stderr.trim() || resetRes.stdout.trim() || `git reset --hard ${preMergeHeadSha} exited with status ${resetRes.status}`;
          return persistRollbackFailed({
            rollbackReason: params.rollbackReason,
            failureReason: `Automatic git reset --hard ${preMergeHeadSha} failed: ${resetErr}`,
            mergedSha: params.expectedPostMergeHeadSha,
            blockedReason: null,
            eventType: "evolution.rollback_failed",
            extraAudit: {
              resetExitCode: resetRes.status,
              resetError: resetErr,
            },
          });
        }

        proposal.status = "rolled_back";
        proposal.mergedCommitSha = null;
        proposal.rollbackReason = params.rollbackReason;
        proposal.rollbackBlockedReason = null;
        proposal.requiresManualIntervention = false;
        const savedPatch = this.saveRecoveryPatchIfPresent(proposal);
        if (savedPatch) {
          proposal.recoveryPatchPath = savedPatch;
        }
        proposal.failureReason = null;
        proposal.updatedAt = this.nowIso();
        this.saveProposals();

        // P2-1: Clean up isolated worktree and evo/* branch after successful rollback so stale refs never leak on disk.
        this.cleanupWorktreeAndBranch(proposal, { forceDeleteBranch: true });

        this.emitAudit("evolution.rolled_back", {
          proposalId: proposal.id,
          approvalId: effectiveApprovalId,
          preMergeHeadSha,
          failedMergedCommitSha: params.expectedPostMergeHeadSha,
          rollbackReason: params.rollbackReason,
        }, proposal.sessionId, "system");
        return cloneProposal(proposal);
      };

      const mergedHeadRes = runGitText(this.repoRoot, ["rev-parse", "--verify", "HEAD"]);
      if (!mergedHeadRes.ok || !GIT_SHA_RE.test(mergedHeadRes.stdout.trim())) {
        return executeSafeRollback({
          rollbackReason: "Failed to verify merged HEAD SHA after merge.",
          expectedPostMergeHeadSha: null,
          requireCleanTreeMatch: false,
        });
      }
      const postMergeHeadSha = mergedHeadRes.stdout.trim();

      // Defense-in-depth: verify the actual merged commit diff on main also obeys the red-line fence.
      const postMergeFilesRes = runGitText(this.repoRoot, ["diff", "-z", "--name-only", "--no-renames", `${preMergeHeadSha}..${postMergeHeadSha}`]);
      const postMergeFiles = postMergeFilesRes.ok ? parseNulSeparatedPaths(postMergeFilesRes.stdout) : [];
      const postMergeFence = validateEvolutionPatchPaths(postMergeFiles);
      const postMergeModeViolations = inspectGitDiffModeViolations(this.repoRoot, [`${preMergeHeadSha}..${postMergeHeadSha}`]);
      if (!postMergeFilesRes.ok || !postMergeFence.allowed || postMergeModeViolations.length > 0) {
        return executeSafeRollback({
          rollbackReason: "Post-merge red-line path fence verification failed; rolled back automatically.",
          expectedPostMergeHeadSha: postMergeHeadSha,
          requireCleanTreeMatch: false,
        });
      }

      if (this.postMergeHealthCheck) {
        // Snapshot post-merge clean tree state BEFORE awaiting async health check so we never clobber concurrent user edits.
        const preHealthStatusRes = runGitText(this.repoRoot, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"]);
        const preHealthTreeClean = preHealthStatusRes.ok && preHealthStatusRes.stdout.trim().length === 0;
        const candidate: SelfEvolutionProposal = {
          ...cloneProposal(proposal),
          mergedCommitSha: postMergeHeadSha,
          preMergeHeadSha,
        };
        let health: SelfEvolutionHealthCheckResult;
        try {
          health = await this.postMergeHealthCheck(candidate);
        } catch (err) {
          health = { ok: false, detail: err instanceof Error ? err.message : String(err) };
        }
        if (!health.ok) {
          const rollbackReason = health.detail?.trim() || "Post-merge health check failed.";
          if (!preHealthTreeClean) {
            const blockedReason = "Automatic rollback blocked: main working tree was not clean immediately after merge. Manual intervention required.";
            return persistRollbackFailed({
              rollbackReason,
              failureReason: blockedReason,
              mergedSha: postMergeHeadSha,
              blockedReason,
              eventType: "evolution.rollback_blocked",
              extraAudit: { blockCause: "pre_health_dirty_tree" },
            });
          }
          return executeSafeRollback({
            rollbackReason,
            expectedPostMergeHeadSha: postMergeHeadSha,
            requireCleanTreeMatch: true,
          });
        }
      }

      proposal.status = "applied";
      proposal.mergedCommitSha = postMergeHeadSha;
      proposal.rollbackReason = null;
      proposal.rollbackBlockedReason = null;
      proposal.requiresManualIntervention = false;
      proposal.failureReason = null;
      proposal.updatedAt = this.nowIso();
      this.saveProposals();

      this.cleanupWorktreeAndBranch(proposal, { forceDeleteBranch: false });

      this.emitAudit("evolution.applied", {
        proposalId: proposal.id,
        approvalId: effectiveApprovalId,
        baseCommitSha: proposal.baseCommitSha,
        headSha: proposal.headSha,
        preMergeHeadSha,
        mergedCommitSha: postMergeHeadSha,
        patchSha256: proposal.patchSha256,
        changedFiles: proposal.changedFiles,
      }, proposal.sessionId, "user");

      const finalSnapshot = cloneProposal(proposal);
      try {
        this.onProposalApplied?.(finalSnapshot);
      } catch {
        // Observer notification is fail-open.
      }
      return finalSnapshot;
    } finally {
      this.activeApplyIds.delete(proposalId);
    }
  }

  public rejectProposal(
    proposalId: string,
    reason?: string,
    options: { actor?: "user" | "system" } = {},
  ): SelfEvolutionProposal {
    const proposal = this.requireProposal(proposalId);
    if (proposal.status === "applied") {
      throw new Error(`Cannot reject proposal '${proposalId}' because it has already been applied.`);
    }
    if (proposal.status === "merging") {
      throw new Error(`Cannot reject proposal '${proposalId}' while merge is in progress.`);
    }

    const note = typeof reason === "string" && reason.trim() ? reason.trim() : "Rejected";
    const actor = options.actor === "system" ? "system" : "user";

    if (proposal.approvalId) {
      const linkedApproval = this.ledger.getApproval(proposal.approvalId);
      if (linkedApproval && linkedApproval.status === "pending") {
        try {
          this.ledger.resolveApproval(proposal.approvalId, "rejected", note);
          try {
            this.onInboxUpdated?.(proposal.approvalId);
          } catch (notifyErr) {
            void notifyErr;
          }
        } catch (resolveErr) {
          void resolveErr;
        }
      }
    }

    const savedPatch = this.saveRecoveryPatchIfPresent(proposal);
    if (savedPatch) {
      proposal.recoveryPatchPath = savedPatch;
    }

    this.cleanupWorktreeAndBranch(proposal, { forceDeleteBranch: true });

    if (proposal.status !== "rejected") {
      proposal.status = "rejected";
      proposal.rejectionReason = note;
      proposal.updatedAt = this.nowIso();
      this.saveProposals();
      this.emitAudit("evolution.rejected", {
        proposalId: proposal.id,
        approvalId: proposal.approvalId,
        reason: note,
      }, proposal.sessionId, actor);
    }

    return cloneProposal(proposal);
  }
}

// --- 3. LLM Tool Handler (`self_evolution_manage` — intentionally NO "apply" action) ---

const TOOL_ALLOWED_ACTIONS = [
  "list",
  "get",
  "create",
  "run",
  "prepare_worktree",
  "verify",
  "record_review",
  "request_approval",
  "reject",
] as const;

export interface DirectEvolutionRunToolInput {
  proposalId?: string;
  title?: string;
  summary?: string;
  rationale?: string;
  category?: SelfEvolutionCategory;
  targetFiles?: string[];
  evidenceRefs?: string[];
  implementerAgentId?: string;
  reviewerAgentId?: string;
  sessionId?: string;
}

export interface DirectEvolutionStartResult {
  started: boolean;
  proposal?: SelfEvolutionProposal;
  skippedReason?: string;
  error?: string;
  message?: string;
  completion?: Promise<unknown>;
}

export function createSelfEvolutionTool(
  service: SelfEvolutionService,
  options?: { startDirectProposal?: (input: DirectEvolutionRunToolInput) => DirectEvolutionStartResult },
): ToolHandler {
  return {
    descriptor: {
      name: "self_evolution_manage",
      description:
        "管理隔离的自进化代码提案。用户要求修改自身后端代码时，先用 local_fs_read(path='self_repo/...') 核实真实文件路径，再优先使用 action=run 一键在后台隔离 worktree 中完成实现、验证与独立评审，通过后自动推入 Inbox 等待人工审批。允许的具体文件路径范围：assistant/src/agent/**、assistant/src/main.ts、assistant/src/types.ts、assistant/tests/**、docs/*.md（禁止传目录路径；assistant/src/kernel/** 为不可变红线，但工具/权限/提示词/记忆/ACP 全在 assistant/src/agent/ 中）。严禁直接合入主仓库，本工具不提供 apply/merge/approve 动作。",
      parameters: {
        type: "object",
        required: ["action"],
        additionalProperties: false,
        properties: {
          action: {
            type: "string",
            enum: TOOL_ALLOWED_ACTIONS,
            description: "执行动作：list | get | create | run | prepare_worktree | verify | record_review | request_approval | reject。用户要求修改自身代码时优先使用 run。",
          },
          proposalId: {
            type: "string",
            minLength: 3,
            maxLength: 80,
            description: "提案 ID（除 list/create 外必填）。",
          },
          status: {
            type: "string",
            enum: SELF_EVOLUTION_STATUSES,
            description: "可选（action=list）：按状态过滤。",
          },
          title: {
            type: "string",
            minLength: 2,
            maxLength: 200,
            description: "提案标题（action=create 必填）。",
          },
          summary: {
            type: "string",
            minLength: 2,
            maxLength: 2000,
            description: "提案或评审摘要（action=create 或 record_review 必填）。",
          },
          rationale: {
            type: "string",
            minLength: 2,
            maxLength: 4000,
            description: "问题根因与修改依据（action=create 必填）。",
          },
          category: {
            type: "string",
            enum: SELF_EVOLUTION_CATEGORIES,
            description: "提案分类（默认 agent_code_fix）。",
          },
          evidenceRefs: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 300 },
            description: "至少 1 条一手证据引用（如 traceId、测试路径或复现日志引用；action=create 必填）。",
          },
          implementerAgentId: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "实现者代理 ID（进入校验与跨模型评审前必填，与评审者必须不同）。",
          },
          reviewerAgentId: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "独立评审代理 ID（action=record_review 必填，不得与实现者相同）。",
          },
          targetFiles: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 300 },
            description: "预期修改的仓库相对路径列表（立即执行红线围栏检查）。",
          },
          verdict: {
            type: "string",
            enum: ["approved", "changes_requested"],
            description: "评审结论（action=record_review 必填）。",
          },
          findings: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 500 },
            description: "评审发现项列表（action=record_review 可选）。",
          },
          workSessionId: {
            type: "string",
            minLength: 3,
            maxLength: 80,
            description: "关联后台工作会话 ID（action=record_review 可选）。",
          },
          reason: {
            type: "string",
            minLength: 1,
            maxLength: 1000,
            description: "驳回原因（action=reject 可选）。",
          },
        },
      },
      defaultPermission: "auto_allow",
      sideEffect: true,
      egressTarget: "local",
      resultDataClass: "personal",
    },
    async execute(args, ctx): Promise<{ output: unknown; dataClass?: StoredDataClass }> {
      const action = typeof args.action === "string" ? args.action.trim() : "";

      if (action === "apply" || action === "merge" || action === "approve") {
        throw new Error(
          `Action '${action}' is forbidden in self_evolution_manage tool; applying self-evolution patches requires human Inbox approval via the host control plane.`,
        );
      }

      if (action === "list") {
        const status = isSelfEvolutionStatus(args.status) ? args.status : undefined;
        return { output: { proposals: service.listProposals(status ? { status } : undefined) }, dataClass: "personal" };
      }

      if (action === "get") {
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        const proposal = service.getProposal(proposalId);
        if (!proposal) throw new Error(`Self-evolution proposal not found: ${proposalId}`);
        return { output: { proposal }, dataClass: "personal" };
      }

      if (action === "create") {
        const proposal = service.createProposal({
          title: typeof args.title === "string" ? args.title : "",
          summary: typeof args.summary === "string" ? args.summary : "",
          rationale: typeof args.rationale === "string" ? args.rationale : "",
          category: isSelfEvolutionCategory(args.category) ? args.category : undefined,
          evidenceRefs: Array.isArray(args.evidenceRefs) ? args.evidenceRefs.map(String) : [],
          implementerAgentId: typeof args.implementerAgentId === "string" ? args.implementerAgentId : undefined,
          reviewerAgentId: typeof args.reviewerAgentId === "string" ? args.reviewerAgentId : undefined,
          targetFiles: Array.isArray(args.targetFiles) ? args.targetFiles.map(String) : undefined,
          sessionId: ctx.sessionId,
        });
        return { output: { proposal }, dataClass: "personal" };
      }

      if (action === "run") {
        if ((args as Record<string, unknown>).allowSameAgentFallback !== undefined) {
          throw new Error("'allowSameAgentFallback' is forbidden in self_evolution_manage; an independent reviewer is required.");
        }
        if (!options?.startDirectProposal) throw new Error("Direct self-evolution runner is unavailable.");
        const proposalId = typeof args.proposalId === "string" && args.proposalId.trim() ? args.proposalId.trim() : undefined;
        const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
        const summary = typeof args.summary === "string" && args.summary.trim() ? args.summary.trim() : undefined;
        const rationale = typeof args.rationale === "string" && args.rationale.trim() ? args.rationale.trim() : undefined;
        if (!proposalId && (!title || !summary || !rationale)) {
          throw new Error("action='run' requires title, summary, and rationale when proposalId is omitted.");
        }
        const evidenceRefs = Array.isArray(args.evidenceRefs)
          ? args.evidenceRefs.map(String).map((value) => value.trim()).filter(Boolean)
          : [];
        const result = options.startDirectProposal({
          proposalId,
          title,
          summary,
          rationale,
          category: isSelfEvolutionCategory(args.category) ? args.category : undefined,
          targetFiles: Array.isArray(args.targetFiles) ? args.targetFiles.map(String) : undefined,
          evidenceRefs: evidenceRefs.length > 0 ? evidenceRefs : [`user_request:${ctx.sessionId}`],
          implementerAgentId: typeof args.implementerAgentId === "string" ? args.implementerAgentId : undefined,
          reviewerAgentId: typeof args.reviewerAgentId === "string" ? args.reviewerAgentId : undefined,
          sessionId: ctx.sessionId,
        });
        result.completion?.catch(() => undefined);
        const { completion: _completion, ...immediate } = result;
        return { output: immediate, dataClass: "personal" };
      }

      if (action === "prepare_worktree") {
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        return { output: { proposal: service.prepareWorktree(proposalId) }, dataClass: "personal" };
      }

      if (action === "verify") {
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        const proposal = await service.verifyWorktree(proposalId);
        return { output: { proposal }, dataClass: "personal" };
      }

      if (action === "record_review") {
        if ((args as Record<string, unknown>).allowSameAgentFallback !== undefined) {
          throw new Error("'allowSameAgentFallback' is forbidden in self_evolution_manage; an independent reviewer is required.");
        }
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        const verdict = args.verdict === "approved" || args.verdict === "changes_requested" ? args.verdict : null;
        if (!verdict) throw new Error("Missing or invalid parameter 'verdict' (must be 'approved' or 'changes_requested').");
        // Never allow LLM tool calls to self-grant `allowSameAgentFallback`.
        const proposal = service.recordCrossReview(proposalId, {
          reviewerAgentId: typeof args.reviewerAgentId === "string" ? args.reviewerAgentId : "",
          verdict,
          summary: typeof args.summary === "string" ? args.summary : "",
          findings: Array.isArray(args.findings) ? args.findings.map(String) : undefined,
          workSessionId: typeof args.workSessionId === "string" ? args.workSessionId : undefined,
        });
        return { output: { proposal }, dataClass: "personal" };
      }

      if (action === "request_approval") {
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        const res = service.requestMergeApproval(proposalId, ctx.sessionId);
        return { output: res, dataClass: "personal" };
      }

      if (action === "reject") {
        const proposalId = typeof args.proposalId === "string" ? args.proposalId.trim() : "";
        if (!proposalId) throw new Error("Missing required parameter 'proposalId'.");
        const reason = typeof args.reason === "string" ? args.reason : undefined;
        return { output: { proposal: service.rejectProposal(proposalId, reason) }, dataClass: "personal" };
      }

      throw new Error(`Unsupported self_evolution_manage action: '${action}'.`);
    },
  };
}
