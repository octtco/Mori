import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readAppsDir } from "../src/agent/core/apps_dir.ts";
import { spawnSync } from "node:child_process";

const assistantDir = path.resolve(import.meta.dir, "..");
const repoRoot = path.resolve(assistantDir, "..");
const typecheckCacheDir = path.join(os.homedir(), ".cache", "personal-agent-typecheck");

type StepName = "typecheck" | "lint" | "test" | "swift";

function walkTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

function runCommand(cmd: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; quiet?: boolean } = {}) {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd ?? assistantDir,
    env: options.env ?? process.env,
    encoding: "utf8",
    stdio: options.quiet ? "pipe" : "inherit",
  });
  return res;
}

function ensureTypecheckToolchain(): { tscBin: string; typeRoots: string } {
  const tscBin = path.join(typecheckCacheDir, "node_modules", ".bin", "tsc");
  const bunTypesDir = path.join(typecheckCacheDir, "node_modules", "@types", "bun");
  if (!fs.existsSync(tscBin) || !fs.existsSync(bunTypesDir)) {
    fs.mkdirSync(typecheckCacheDir, { recursive: true });
    if (!fs.existsSync(path.join(typecheckCacheDir, "package.json"))) {
      fs.writeFileSync(
        path.join(typecheckCacheDir, "package.json"),
        JSON.stringify({ name: "personal-agent-typecheck-cache", private: true }, null, 2),
      );
    }
    // Keep TS compiler & @types/bun outside repo so assistant/ stays at 0 node_modules.
    const install = runCommand("bun", ["add", "typescript", "@types/bun"], { cwd: typecheckCacheDir, quiet: true });
    if (install.status !== 0) {
      throw new Error(`Failed to prepare typecheck cache in ${typecheckCacheDir}:\n${install.stderr || install.stdout}`);
    }
  }
  return { tscBin, typeRoots: path.join(typecheckCacheDir, "node_modules", "@types") };
}

function runTypecheck(): void {
  const { tscBin, typeRoots } = ensureTypecheckToolchain();
  const res = runCommand(
    tscBin,
    ["-p", path.join(assistantDir, "tsconfig.json"), "--noEmit", "--typeRoots", typeRoots, "--types", "bun"],
    { cwd: assistantDir },
  );
  if (res.status !== 0) {
    throw new Error("TypeScript typecheck failed.");
  }
}

function runLint(): void {
  const violations: string[] = [];
  const srcDir = path.join(assistantDir, "src");
  const files = [...walkTsFiles(srcDir), ...walkTsFiles(path.join(assistantDir, "scripts"))];

  for (const file of files) {
    const rel = path.relative(repoRoot, file);
    const content = fs.readFileSync(file, "utf8");
    const isSelf = file === path.join(assistantDir, "scripts", "verify.ts");

    // 1. Forbid bare empty catch blocks (silently swallowing errors with zero comment or handling).
    const emptyCatchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
    for (const match of content.matchAll(emptyCatchRe)) {
      const line = content.slice(0, match.index ?? 0).split("\n").length;
      violations.push(`${rel}:${line}: empty catch block is forbidden`);
    }

    // 2. Forbid TypeScript check suppressions.
    if (!isSelf) {
      const suppressRe = /@ts-(?:ignore|nocheck)\b/g;
      for (const match of content.matchAll(suppressRe)) {
        const line = content.slice(0, match.index ?? 0).split("\n").length;
        violations.push(`${rel}:${line}: ${match[0]} is forbidden`);
      }
    }

    // 3. Enforce 0 third-party npm runtime imports in assistant/src.
    if (file.startsWith(srcDir + path.sep)) {
      const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
      for (const match of content.matchAll(importRe)) {
        const spec = match[1]!;
        const allowed = spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun";
        if (!allowed) {
          const line = content.slice(0, match.index ?? 0).split("\n").length;
          violations.push(`${rel}:${line}: third-party runtime import "${spec}" is forbidden`);
        }
      }
    }
  }

  if (violations.length > 0) {
    console.error("Lint violations:\n" + violations.map((v) => `  - ${v}`).join("\n"));
    throw new Error(`Lint failed with ${violations.length} violation(s).`);
  }
  console.log(`Lint passed (${files.length} files checked).`);
}

function runTests(): void {
  const res = runCommand("bun", ["test"], {
    cwd: assistantDir,
    env: {
      ...process.env,
      ASSISTANT_DISABLE_KEYCHAIN: "1",
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
    },
  });
  if (res.status !== 0) {
    throw new Error("bun test failed.");
  }
}

function resolveSwiftXcodeProject(allowSiblingLookup: boolean): string | null {
  const envDir = readAppsDir();
  const bases: string[] = [];
  if (envDir && envDir !== "none") {
    bases.push(path.resolve(envDir));
  } else {
    bases.push(path.join(repoRoot, "apps"));
    if (allowSiblingLookup) {
      bases.push(path.resolve(repoRoot, "..", "personal-agent-apps"));
    }
  }
  for (const base of bases) {
    for (const candidate of [
      path.join(base, "PersonalAgentCapture.xcodeproj"),
      path.join(base, "apps", "PersonalAgentCapture.xcodeproj"),
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function runSwiftBuild(): void {
  if (process.platform !== "darwin") {
    console.log("Skipping Swift macOS build (non-macOS host).");
    return;
  }
  const explicitSwift = onlyArg === "swift" || process.env.ALCOR_VERIFY_SWIFT === "1" || process.env.MORI_VERIFY_SWIFT === "1";
  const xcodeproj = resolveSwiftXcodeProject(explicitSwift);
  if (!xcodeproj) {
    if (explicitSwift) {
      throw new Error("Swift Xcode project not found. Set ALCOR_APPS_DIR to your personal-agent-apps directory.");
    }
    console.log("Skipping Swift build (standalone backend repo; verify clients in personal-agent-apps or pass ALCOR_APPS_DIR=... with --only=swift).");
    return;
  }
  const res = runCommand(
    "xcodebuild",
    [
      "-project",
      xcodeproj,
      "-scheme",
      "PersonalAgentMac",
      "-configuration",
      "Debug",
      "-destination",
      "platform=macOS",
      "CODE_SIGNING_ALLOWED=NO",
      "build",
    ],
    { cwd: path.dirname(xcodeproj), quiet: true },
  );
  if (res.status !== 0) {
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const errorLines = output
      .split("\n")
      .filter((line) => /\berror:|BUILD FAILED|fatal error:/i.test(line))
      .slice(-40);
    console.error(errorLines.length > 0 ? errorLines.join("\n") : output.slice(-4000));
    throw new Error("Swift PersonalAgentMac build failed.");
  }
  console.log(`Swift PersonalAgentMac build succeeded (${xcodeproj}).`);
}

const steps: Array<{ name: StepName; label: string; run: () => void }> = [
  { name: "typecheck", label: "TypeScript typecheck (tsc --noEmit)", run: runTypecheck },
  { name: "lint", label: "Lightweight lint (empty catch / zero runtime deps)", run: runLint },
  { name: "test", label: "Bun test suite (including arch_guard)", run: runTests },
  { name: "swift", label: "Swift PersonalAgentMac build", run: runSwiftBuild },
];

const onlyArg = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length) as StepName | undefined;
const selected = onlyArg ? steps.filter((step) => step.name === onlyArg) : steps;
if (selected.length === 0) {
  console.error(`Unknown --only step "${onlyArg}". Expected one of: ${steps.map((s) => s.name).join(", ")}`);
  process.exit(1);
}

const started = performance.now();
for (const step of selected) {
  const stepStart = performance.now();
  console.log(`\n=== [verify] ${step.label} ===`);
  try {
    step.run();
    const elapsed = ((performance.now() - stepStart) / 1000).toFixed(2);
    console.log(`PASS ${step.name} (${elapsed}s)`);
  } catch (error) {
    console.error(`FAIL ${step.name}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const totalSec = ((performance.now() - started) / 1000).toFixed(2);
console.log(`\nALL VERIFY GATES PASSED (${selected.map((s) => s.name).join(", ")}) in ${totalSec}s`);
