import fs from "node:fs";
import path from "node:path";
import { type GitDiffRawEntry, runGitText, parseGitDiffRawZ } from "./evolution_git.ts";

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

// --- Hard Immutable Red-Line Path Fence ---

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
  if (lower === "assistant/tests/arch_guard.test.ts"
    || lower === "assistant/tests/bootstrap_order.test.ts"
    || lower === "assistant/tests/support/architecture"
    || lower.startsWith("assistant/tests/support/architecture/")) {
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

export function inspectGitDiffModeViolations(gitDir: string, diffArgs: string[]): PathFenceViolation[] {
  const rawRes = runGitText(gitDir, ["diff", "-z", "--raw", "--no-renames", ...diffArgs]);
  if (!rawRes.ok) {
    return [{
      rawPath: diffArgs.join(" "),
      normalizedPath: diffArgs.join(" "),
      code: "symlink_escape",
      reason: `Failed to inspect git diff modes (${diffArgs.join(" ")}): ${rawRes.stderr.trim() || "git diff failed"}`,
    }];
  }
  return gitModeViolations(parseGitDiffRawZ(rawRes.stdout));
}

export function gitModeViolations(entries: GitDiffRawEntry[]): PathFenceViolation[] {
  const violations: PathFenceViolation[] = [];
  for (const entry of entries) {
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

export function inspectWorktreeSymlinkViolations(worktreePath: string, relPaths: readonly string[]): PathFenceViolation[] {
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
      if (realRel !== cleanRel && !realFence.allowed) {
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

export function deduplicateViolations(list: readonly PathFenceViolation[]): PathFenceViolation[] {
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
