import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CognitiveIndex } from "../src/agent/cognition/cognitive_index.ts";
import { FeedbackLedger } from "../src/agent/cognition/feedback_ledger.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import type { TaskExecutionRequest, TaskExecutionResult, TaskExecutor } from "../src/agent/extensions/types.ts";
import { AcpCapabilityStore } from "../src/agent/orchestration/acp_capability_store.ts";
import { AcpExecutor, type AcpTaskExecutionResult } from "../src/agent/orchestration/executors/acp_executor.ts";
import {
  ALL_ACP_AGENT_IDS, buildAcpLaunchSpec, createDefaultAcpAgentProfile, listAcpAgentPresets, probeAcpAgentStatus, resolveAcpBinary,
} from "../src/agent/orchestration/executors/acp_registry.ts";
import { WorkExecutorRouter } from "../src/agent/orchestration/executors/executor_router.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const assistantDir = path.resolve(import.meta.dir, "..");
const migrationsDir = path.join(assistantDir, "migrations");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeStubInternalExecutor(): TaskExecutor {
  return {
    name: "runtime_worker",
    budgetCapMode: "hard_cap",
    capabilities: { supportsSteer: true, supportsFollowUp: true },
    async execute(request: TaskExecutionRequest): Promise<TaskExecutionResult> {
      return {
        outputText: `INTERNAL_OK:${request.prompt.slice(0, 40)}`,
        toolExecutions: [],
        aborted: false,
      };
    },
  };
}

/**
 * Creates an executable mock ACP v1 stdio binary with configurable agent name,
 * dynamic version file (for version-change detection tests), optional delay, and optional file editing.
 */
function createConfigurableMockAcpBinary(options: {
  dir: string;
  filename: string;
  agentLabel: string;
  versionFile: string;
  logFile: string;
  delayMs?: number;
  ignoreVersionFlag?: boolean;
  supportsLoginStatus?: boolean;
}): string {
  fs.mkdirSync(options.dir, { recursive: true });
  const binPath = path.join(options.dir, options.filename);
  const script = `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(options.logFile)};
const versionFile = ${JSON.stringify(options.versionFile)};
const agentLabel = ${JSON.stringify(options.agentLabel)};
const delayMs = ${Number(options.delayMs ?? 0)};
const ignoreVersionFlag = ${Boolean(options.ignoreVersionFlag)};
const supportsLoginStatus = ${Boolean(options.supportsLoginStatus)};
const appendLog = (entry) => fs.appendFileSync(logFile, JSON.stringify({ agentLabel, pid: process.pid, ts: Date.now(), ...entry }) + "\\n");

if (args.includes("--version")) {
  if (!ignoreVersionFlag) {
    const ver = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, "utf8").trim() : "1.0.0";
    console.log(ver);
  }
  process.exit(0);
}
if (supportsLoginStatus && args[0] === "login" && args.includes("--status")) {
  console.log("Logged in as mock-user@example.com");
  process.exit(0);
}

appendLog({ event: "boot", args, cwd: process.cwd() });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sessionMeta = new Map();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === "initialize") {
    appendLog({ event: "initialize" });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: agentLabel, version: fs.existsSync(versionFile) ? fs.readFileSync(versionFile, "utf8").trim() : "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sid = agentLabel + "_" + Math.random().toString(16).slice(2, 8);
    sessionMeta.set(sid, { cwd: msg.params?.cwd ?? process.cwd(), mode: null, configs: {} });
    appendLog({ event: "session/new", sessionId: sid, cwd: msg.params?.cwd });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/set_mode") {
    const meta = sessionMeta.get(msg.params?.sessionId);
    if (meta) meta.mode = msg.params?.modeId;
    appendLog({ event: "session/set_mode", sessionId: msg.params?.sessionId, modeId: msg.params?.modeId });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const meta = sessionMeta.get(msg.params?.sessionId);
    if (meta) meta.configs[msg.params?.configId] = msg.params?.value;
    appendLog({ event: "session/set_config_option", sessionId: msg.params?.sessionId, configId: msg.params?.configId, value: msg.params?.value });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = String(msg.params?.sessionId ?? "");
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const promptText = blocks.map((b) => b?.text ?? "").join("\\n");
    const meta = sessionMeta.get(sid) ?? { cwd: process.cwd(), mode: null, configs: {} };
    appendLog({ event: "prompt_start", sessionId: sid, promptText, mode: meta.mode, configs: meta.configs });

    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }

    if (promptText.includes("[WRITE_HANDOFF_EDIT]")) {
      fs.writeFileSync(path.join(process.cwd(), "feature.ts"), "export const impl = '" + agentLabel + "';\\n");
    }

    appendLog({ event: "prompt_end", sessionId: sid });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "DONE:" + agentLabel + "|args=" + args.join(",") + "|mode=" + (meta.mode ?? "") + "|model=" + (meta.configs.model ?? "") + "|thought=" + (meta.configs.thought_level ?? ""),
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

function readJsonl(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (args: string[]) => spawnSync("/usr/bin/git", ["-C", repoDir, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local",
    },
    encoding: "utf8",
  });
  git(["init", "-q"]);
  fs.writeFileSync(path.join(repoDir, "index.ts"), "export const base = 1;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial commit"]);
}

describe("Phase 1 — Multi-ACP Orchestration Pool & Capability Registry", () => {
  test("discovers all presets including pi under minimal LaunchAgent PATH and detects pi-acp package.json version fallback", () => {
    const root = makeTempDir("alcor-acp-registry-");
    const fakeHome = path.join(root, "home");
    const logFile = path.join(root, "probe.jsonl");

    try {
      const presets = listAcpAgentPresets();
      expect(presets.map((p) => p.id)).toEqual([...ALL_ACP_AGENT_IDS]);
      expect(presets.map((p) => p.id)).toContain("pi");

      // Simulate LaunchAgent minimal PATH: only /usr/bin:/bin, CLIs live in ~/.opencode/bin, ~/.local/bin, ~/.bun/bin
      const opencodeVer = path.join(root, "opencode.ver");
      fs.writeFileSync(opencodeVer, "1.17.8\n");
      createConfigurableMockAcpBinary({
        dir: path.join(fakeHome, ".opencode", "bin"),
        filename: "opencode",
        agentLabel: "opencode",
        versionFile: opencodeVer,
        logFile,
      });

      const claudeVer = path.join(root, "claude.ver");
      fs.writeFileSync(claudeVer, "0.118.1\n");
      createConfigurableMockAcpBinary({
        dir: path.join(fakeHome, ".local", "bin"),
        filename: "claude-agent-acp",
        agentLabel: "claude",
        versionFile: claudeVer,
        logFile,
      });

      // Simulate pi-acp symlink whose `--version` prints nothing -> fallback reads ../../package.json
      const piPkgRoot = path.join(root, "pkg", "pi-acp");
      fs.mkdirSync(path.join(piPkgRoot, "dist"), { recursive: true });
      fs.writeFileSync(path.join(piPkgRoot, "package.json"), JSON.stringify({ name: "pi-acp", version: "0.0.36" }));
      const piRealBin = createConfigurableMockAcpBinary({
        dir: path.join(piPkgRoot, "dist"),
        filename: "index.js",
        agentLabel: "pi",
        versionFile: path.join(root, "pi.ver"),
        logFile,
        ignoreVersionFlag: true,
      });
      fs.mkdirSync(path.join(fakeHome, ".bun", "bin"), { recursive: true });
      const piSymlink = path.join(fakeHome, ".bun", "bin", "pi-acp");
      fs.symlinkSync(piRealBin, piSymlink);

      const minimalLaunchAgentEnv: NodeJS.ProcessEnv = {
        HOME: fakeHome,
        PATH: "/usr/bin:/bin",
      };

      expect(resolveAcpBinary("opencode", undefined, minimalLaunchAgentEnv)).toBe(path.join(fakeHome, ".opencode", "bin", "opencode"));
      expect(resolveAcpBinary("claude_code", undefined, minimalLaunchAgentEnv)).toBe(path.join(fakeHome, ".local", "bin", "claude-agent-acp"));
      expect(resolveAcpBinary("pi", undefined, minimalLaunchAgentEnv)).toBe(piSymlink);

      const opencodeStatus = probeAcpAgentStatus({ agentId: "opencode" }, minimalLaunchAgentEnv);
      expect(opencodeStatus.available).toBe(true);
      expect(opencodeStatus.version).toBe("1.17.8");
      expect(opencodeStatus.commandPreview).toContain("opencode acp");

      const piStatus = probeAcpAgentStatus({ agentId: "pi" }, minimalLaunchAgentEnv);
      expect(piStatus.available).toBe(true);
      expect(piStatus.authenticated).toBe(false);
      expect(piStatus.authStatus).toBe("unverified_binary_only");
      expect(piStatus.version).toBe("0.0.36");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("migrates legacy single-slot settings losslessly into multi-profile v2 settings and persists per-agent profiles", () => {
    const root = makeTempDir("alcor-acp-profiles-");
    const dataDir = path.join(root, "data");
    const fakeHome = path.join(root, "empty-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    const isolatedEnv: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: "/usr/bin:/bin" };

    const db = new KernelDatabase({ dataDir, migrationsDir });
    try {
      // Seed legacy single-slot v1 settings in state.json (pre-multi-profile)
      db.setState("external_executor_settings_v1", JSON.stringify({
        codingExecutor: "agy_cli",
        acpAgentId: "codex",
        acpBinaryPath: "/opt/custom/codex-acp",
        acpCustomArgs: "--fast-review",
        acpMode: "plan",
        acpModel: "o3-mini",
        acpEffort: "high",
        acpSandbox: false,
        acpWorktreeIsolation: false,
        acpTimeoutSec: 420,
        acpIdleTtlSec: 180,
      }));

      const acpExecutor = new AcpExecutor({ env: isolatedEnv });
      const router = new WorkExecutorRouter(db, makeStubInternalExecutor(), acpExecutor);

      // 1. Seamless migration populates acpProfiles.codex while keeping all legacy top-level fields intact
      const migrated = router.getSettings();
      expect(migrated.codingExecutor).toBe("acp");
      expect(migrated.acpAgentId).toBe("codex");
      expect(migrated.acpBinaryPath).toBe("/opt/custom/codex-acp");
      expect(migrated.acpCustomArgs).toBe("--fast-review");
      expect(migrated.acpMode).toBe("plan");
      expect(migrated.acpModel).toBe("o3-mini");
      expect(migrated.acpEffort).toBe("high");
      expect(migrated.acpSandbox).toBe(false);
      expect(migrated.acpWorktreeIsolation).toBe(false);
      expect(migrated.acpTimeoutSec).toBe(420);
      expect(migrated.acpIdleTtlSec).toBe(180);

      expect(migrated.acpProfiles.codex.binaryPath).toBe("/opt/custom/codex-acp");
      expect(migrated.acpProfiles.codex.customArgs).toBe("--fast-review");
      expect(migrated.acpProfiles.codex.mode).toBe("plan");
      expect(migrated.acpProfiles.codex.model).toBe("o3-mini");
      expect(migrated.acpProfiles.codex.effort).toBe("high");
      expect(migrated.acpProfiles.codex.sandbox).toBe(false);
      expect(migrated.acpProfiles.codex.worktreeIsolation).toBe(false);
      expect(migrated.acpProfiles.codex.timeoutSec).toBe(420);
      expect(migrated.acpProfiles.codex.nodeId).toBe("local");

      // Unrelated presets retain clean defaults
      expect(migrated.acpProfiles.claude_code.worktreeIsolation).toBe(false);
      expect(migrated.acpProfiles.claude_code.roleTag).toBe("architecture_plan");
      expect(migrated.acpProfiles.pi.agentId).toBe("pi");

      // 2. Update claude_code profile independently without clobbering codex
      const snapAfterProfile = router.updateProfile("claude_code", {
        enabled: true,
        nodeId: "mac-studio",
        roleTag: "backend_architect",
        binaryPath: "/custom/claude-agent-acp",
        customArgs: "--verbose",
        mode: "accept-edits",
        model: "claude-sonnet-4-5",
        effort: "xhigh",
        sandbox: true,
        worktreeIsolation: true,
        timeoutSec: 720,
      });
      expect(snapAfterProfile.settings.acpAgentId).toBe("codex");
      expect(snapAfterProfile.settings.acpModel).toBe("o3-mini"); // active top-level stays codex
      expect(router.getProfile("claude_code")).toMatchObject({
        agentId: "claude_code",
        enabled: true,
        nodeId: "mac-studio",
        roleTag: "backend_architect",
        binaryPath: "/custom/claude-agent-acp",
        customArgs: "--verbose",
        mode: "accept-edits",
        model: "claude-sonnet-4-5",
        effort: "xhigh",
        sandbox: true,
        worktreeIsolation: true,
        timeoutSec: 720,
      });
      expect(router.getProfile("codex").model).toBe("o3-mini");

      // 3. Re-instantiate from disk -> multi-profile v2 state persists cleanly
      const routerReloaded = new WorkExecutorRouter(db, makeStubInternalExecutor(), new AcpExecutor({ env: isolatedEnv }));
      expect(routerReloaded.getProfile("claude_code").model).toBe("claude-sonnet-4-5");
      expect(routerReloaded.getProfile("claude_code").nodeId).toBe("mac-studio");
      expect(routerReloaded.getProfile("codex").model).toBe("o3-mini");

      // 4. Switching active acpAgentId mirrors the selected profile's fields into top-level legacy keys
      const switchedSnap = routerReloaded.updateSettings({ acpAgentId: "claude_code" });
      expect(switchedSnap.settings.acpAgentId).toBe("claude_code");
      expect(switchedSnap.settings.acpModel).toBe("claude-sonnet-4-5");
      expect(switchedSnap.settings.acpEffort).toBe("xhigh");
      expect(switchedSnap.settings.acpTimeoutSec).toBe(720);
      // And codex profile remains completely intact
      expect(switchedSnap.settings.acpProfiles.codex.model).toBe("o3-mini");

      // 5. Round-trip getSettings() -> edit active acpProfiles entry -> updateSettings(s) MUST NOT revert to stale top-level fields
      const roundTrip = routerReloaded.getSettings();
      roundTrip.acpProfiles[roundTrip.acpAgentId].model = "claude-opus-4-6";
      roundTrip.acpProfiles[roundTrip.acpAgentId].timeoutSec = 333;
      const afterRoundTrip = routerReloaded.updateSettings(roundTrip as unknown as Record<string, unknown>);
      expect(afterRoundTrip.settings.acpProfiles.claude_code.model).toBe("claude-opus-4-6");
      expect(afterRoundTrip.settings.acpModel).toBe("claude-opus-4-6");
      expect(afterRoundTrip.settings.acpProfiles.claude_code.timeoutSec).toBe(333);
      expect(afterRoundTrip.settings.acpTimeoutSec).toBe(333);

      // 6. Direct acpExecutor.updateConfig(...) without `profiles` still overrides even after router populated `profiles`
      routerReloaded.acpExecutor.updateConfig({
        binaryPath: "/direct/override/claude",
        customArgs: ["--direct-flag", "two words"],
        model: "direct-override-model",
        mode: "plan",
        effort: "low",
        sandbox: false,
        worktreeIsolation: false,
        timeoutSec: 240,
      });
      const directResolved = routerReloaded.acpExecutor.resolveAgentRuntimeConfig("claude_code");
      expect(directResolved.binaryPath).toBe("/direct/override/claude");
      expect(directResolved.customArgs).toEqual(["--direct-flag", "two words"]);
      expect(directResolved.model).toBe("direct-override-model");
      expect(directResolved.mode).toBe("plan");
      expect(directResolved.effort).toBe("low");
      expect(directResolved.sandbox).toBe(false);
      expect(directResolved.worktreeIsolation).toBe(false);
      expect(directResolved.timeoutSec).toBe(240);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("executes 2 distinct mock ACP agents concurrently with isolated per-agent profiles and structured worktree handoff metadata", async () => {
    const root = makeTempDir("alcor-acp-concurrent-");
    const dataDir = path.join(root, "data");
    const repoDir = path.join(root, "repo");
    const worktreesBaseDir = path.join(root, "worktrees");
    const logFile = path.join(root, "concurrent-acp.jsonl");
    const fakeHome = path.join(root, "empty-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    initGitRepo(repoDir);

    const claudeVer = path.join(root, "claude.ver");
    const codexVer = path.join(root, "codex.ver");
    fs.writeFileSync(claudeVer, "claude-acp 1.0.0\n");
    fs.writeFileSync(codexVer, "codex-acp 2.0.0\n");

    const mockClaude = createConfigurableMockAcpBinary({
      dir: path.join(root, "bins"),
      filename: "mock-claude-acp",
      agentLabel: "claude_worker",
      versionFile: claudeVer,
      logFile,
      delayMs: 180,
    });
    const mockCodex = createConfigurableMockAcpBinary({
      dir: path.join(root, "bins"),
      filename: "mock-codex-acp",
      agentLabel: "codex_worker",
      versionFile: codexVer,
      logFile,
      delayMs: 180,
    });

    const isolatedEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome };
    const db = new KernelDatabase({ dataDir, migrationsDir });
    const acpExecutor = new AcpExecutor({ defaultCwd: repoDir, worktreesBaseDir, env: isolatedEnv });
    const router = new WorkExecutorRouter(db, makeStubInternalExecutor(), acpExecutor);

    try {
      router.updateSettings({ codingExecutor: "acp", acpAgentId: "agy" });
      router.updateProfile("claude_code", {
        enabled: true,
        nodeId: "local",
        roleTag: "architecture_plan",
        binaryPath: mockClaude,
        customArgs: "--claude-only-flag",
        mode: "accept-edits",
        model: "claude-opus-4",
        effort: "high",
        sandbox: true,
        worktreeIsolation: true,
        timeoutSec: 180,
      });
      router.updateProfile("codex", {
        enabled: true,
        nodeId: "local-reviewer",
        roleTag: "strict_review",
        binaryPath: mockCodex,
        customArgs: "--codex-only-flag",
        mode: "plan",
        model: "gpt-5-codex",
        effort: "low",
        sandbox: false,
        worktreeIsolation: false,
        timeoutSec: 120,
      });

      const sessClaude = db.createSession({
        kind: "work",
        title: "Claude implement",
        channel: "work",
        dataClass: "personal",
        taskSpecJson: JSON.stringify({ profile: "coding", executor: "claude_code", acpAgentId: "claude_code", cwd: repoDir }),
      });
      const sessCodex = db.createSession({
        kind: "work",
        title: "Codex review",
        channel: "work",
        dataClass: "personal",
        taskSpecJson: JSON.stringify({ profile: "coding", executor: "codex", acpAgentId: "codex", cwd: repoDir }),
      });

      const [resClaude, resCodex] = await Promise.all([
        router.execute({
          workSession: sessClaude,
          prompt: "[WRITE_HANDOFF_EDIT] Implement feature in isolated worktree",
          dataClass: "personal",
          cwd: repoDir,
          agentId: "claude_code",
          attemptId: "att_claude_1",
        }) as Promise<AcpTaskExecutionResult>,
        router.execute({
          workSession: sessCodex,
          prompt: "Perform strict architectural review in plan mode",
          dataClass: "personal",
          cwd: repoDir,
          agentId: "codex",
          attemptId: "att_codex_1",
        }) as Promise<AcpTaskExecutionResult>,
      ]);

      // Verify zero config bleed between concurrent claude_code and codex executions!
      expect(resClaude.error).toBeUndefined();
      expect(resClaude.agentId).toBe("claude_code");
      expect(resClaude.nodeId).toBe("local");
      expect(resClaude.outputText).toContain("DONE:claude_worker");
      expect(resClaude.outputText).toContain("args=--claude-only-flag");
      expect(resClaude.outputText).toContain("mode=workspace-write");
      expect(resClaude.outputText).toContain("model=claude-opus-4");
      expect(resClaude.outputText).toContain("thought=High");

      expect(resCodex.error).toBeUndefined();
      expect(resCodex.agentId).toBe("codex");
      expect(resCodex.nodeId).toBe("local-reviewer");
      expect(resCodex.outputText).toContain("DONE:codex_worker");
      expect(resCodex.outputText).toContain("args=--codex-only-flag");
      expect(resCodex.outputText).toContain("mode=read-only");
      expect(resCodex.outputText).toContain("model=gpt-5-codex");
      expect(resCodex.outputText).toContain("thought=Low");
      expect(resCodex.worktreePath).toBeNull();
      expect(resCodex.handoffMetadata).toBeUndefined();

      // Verify structured worktree handoff metadata & artifact footer on claude_code
      expect(resClaude.worktreePath).toBeTruthy();
      expect(resClaude.worktreePath).not.toBe(repoDir);
      expect(resClaude.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(resClaude.handoffMetadata).toBeDefined();
      expect(resClaude.handoffMetadata!.agentId).toBe("claude_code");
      expect(resClaude.handoffMetadata!.nodeId).toBe("local");
      expect(resClaude.handoffMetadata!.worktreePath).toBe(resClaude.worktreePath!);
      expect(resClaude.handoffMetadata!.headSha).toBe(resClaude.headSha!);
      expect(resClaude.handoffMetadata!.hasChanges).toBe(true);
      expect(resClaude.handoffMetadata!.changedFiles.some((f) => f.includes("feature.ts"))).toBe(true);
      expect(resClaude.handoffMetadata!.changedFilesSummary).toContain("feature.ts");
      expect(resClaude.outputText).toContain("[Git Worktree 隔离改动]");
      expect(resClaude.outputText).toContain("节点：local");
      expect(resClaude.outputText).toContain("代理：claude_code");
      expect(resClaude.outputText).toContain(`提交：${resClaude.headSha}`);
      // Main repo untouched!
      expect(fs.existsSync(path.join(repoDir, "feature.ts"))).toBe(false);

      // Verify genuine temporal overlap (both started before either finished)
      const events = readJsonl(logFile);
      const claudeStart = events.find((e) => e.agentLabel === "claude_worker" && e.event === "prompt_start") as { ts: number };
      const claudeEnd = events.find((e) => e.agentLabel === "claude_worker" && e.event === "prompt_end") as { ts: number };
      const codexStart = events.find((e) => e.agentLabel === "codex_worker" && e.event === "prompt_start") as { ts: number };
      const codexEnd = events.find((e) => e.agentLabel === "codex_worker" && e.event === "prompt_end") as { ts: number };
      expect(claudeStart.ts).toBeLessThan(codexEnd.ts);
      expect(codexStart.ts).toBeLessThan(claudeEnd.ts);
    } finally {
      await router.dispose();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("tracks empirical scoreboard (work_attempts + delivery_feedback + recordWorkOutcome without double-counting), detects version changes, renders prompt roster & writes valid Wiki cards", () => {
    const root = makeTempDir("alcor-acp-capstore-");
    const dataDir = path.join(root, "data");
    const fakeHome = path.join(root, "empty-home");
    const logFile = path.join(root, "cap.jsonl");
    fs.mkdirSync(fakeHome, { recursive: true });

    const claudeVer = path.join(root, "claude.ver");
    const codexVer = path.join(root, "codex.ver");
    fs.writeFileSync(claudeVer, "claude-agent-acp 0.118.1\n");
    fs.writeFileSync(codexVer, "codex-acp 2.16.1\n");

    const mockClaude = createConfigurableMockAcpBinary({
      dir: path.join(root, "bins"),
      filename: "claude-agent-acp",
      agentLabel: "claude",
      versionFile: claudeVer,
      logFile,
    });
    const mockCodex = createConfigurableMockAcpBinary({
      dir: path.join(root, "bins"),
      filename: "codex-acp",
      agentLabel: "codex",
      versionFile: codexVer,
      logFile,
    });

    // Explicitly use LocalFileSecretStore so macOS Keychain is never touched even in full bootstrap
    const secretStore = new LocalFileSecretStore(dataDir);
    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir, providerMode: "mock" },
      {
        disableHttpServer: true,
        disableBackgroundTimers: true,
        secretStore,
        env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
        acpConfig: { env: { HOME: fakeHome, PATH: "/usr/bin:/bin" } },
      },
    );

    try {
      expect(app.credBroker.getStoreKind()).toBe("local_file");

      const store = new AcpCapabilityStore(
        app.db,
        app.executorRouter,
        app.feedbackLedger,
        app.traceStore,
        app.cognitiveIndex,
      );

      // Before probing, no ACP agents are marked ready -> renderRosterForPrompt returns empty string!
      expect(store.renderRosterForPrompt()).toBe("");

      // Configure two ready agents with distinct models/roles
      app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "claude_code" });
      app.executorRouter.updateProfile("claude_code", {
        enabled: true,
        nodeId: "local",
        roleTag: "architecture_plan",
        binaryPath: mockClaude,
        model: "claude-sonnet-4-5",
      });
      app.executorRouter.updateProfile("codex", {
        enabled: true,
        nodeId: "local",
        roleTag: "strict_review",
        binaryPath: mockCodex,
        model: "gpt-5-codex",
      });

      // 1. Initial refresh establishes baseline versions (needsResearch === false)
      const snap1 = store.refreshStatuses();
      expect(snap1.readyCount).toBe(2);
      expect(snap1.needsResearchAgents).toEqual([]);
      const claudeCard1 = snap1.entries.find((e) => e.agentId === "claude_code")!;
      const codexCard1 = snap1.entries.find((e) => e.agentId === "codex")!;
      expect(claudeCard1.available).toBe(true);
      expect(claudeCard1.authenticated).toBe(false);
      expect(claudeCard1.authStatus).toBe("unverified_binary_only");
      expect(claudeCard1.ready).toBe(true);
      expect(claudeCard1.version).toBe("claude-agent-acp 0.118.1");
      expect(claudeCard1.needsResearch).toBe(false);
      expect(codexCard1.version).toBe("codex-acp 2.16.1");
      expect(codexCard1.needsResearch).toBe(false);

      // Passive snapshot / refresh without writeWiki does NOT write wiki files under memory/wiki/global/agents/
      const agentsWikiDir = path.join(dataDir, "memory", "wiki", "global", "agents");
      expect(fs.existsSync(agentsWikiDir)).toBe(false);

      // 2. Simulate CLI version upgrade on codex -> refreshStatuses detects version change and flags needsResearch!
      fs.writeFileSync(codexVer, "codex-acp 2.17.0\n");
      const snap2 = store.refreshStatuses();
      const codexCard2 = snap2.entries.find((e) => e.agentId === "codex")!;
      expect(codexCard2.version).toBe("codex-acp 2.17.0");
      expect(codexCard2.previousVersion).toBe("codex-acp 2.16.1");
      expect(codexCard2.needsResearch).toBe(true);
      expect(codexCard2.versionChangedAt).toBeTruthy();
      expect(snap2.needsResearchAgents).toEqual(["codex"]);

      // 3. Empirical scoring: DB work_attempts + delivery_feedback + recordWorkOutcome (zero double-counting!)
      const dbSess1 = app.db.createSession({
        kind: "work",
        title: "Design auth module",
        channel: "work",
        dataClass: "personal",
        taskKind: "architecture_plan",
        taskSpecJson: JSON.stringify({ profile: "coding", executor: "claude_code", acpAgentId: "claude_code", taskKind: "architecture_plan" }),
      });
      const att1 = app.db.createWorkAttempt({
        taskId: dbSess1.id,
        taskRevision: 1,
        ownerGeneration: 1,
        executorName: "acp_orchestrator",
        budgetCapMode: "observable",
        briefJson: JSON.stringify({ agentId: "claude_code", nodeId: "local", taskKind: "architecture_plan" }),
      });
      app.db.updateWorkAttempt(att1.id, {
        status: "completed",
        finishedAt: new Date(Date.parse(att1.startedAt) + 4000).toISOString(),
      });
      // Record user correction feedback -> increments reworkCount!
      app.feedbackLedger.appendArtifactFeedback({
        taskId: dbSess1.id,
        taskRevision: 1,
        artifactId: "art_auth_1",
        artifactVersion: 1,
        userFeedback: "corrected",
        feedbackNote: "Need refresh token rotation too",
      });
      // Also invoke recordWorkOutcome for the SAME session (as main.ts onWorkCompleted does) -> MUST NOT double-count!
      store.recordWorkOutcome({
        workSessionId: dbSess1.id,
        status: "completed",
        executor: "acp_orchestrator",
        agentId: "claude_code",
        nodeId: "local",
        taskKind: "architecture_plan",
        durationMs: 4000,
      });

      // Record additional direct outcomes without DB rows (one completed, one failed, one paused, plus ignored internal run)
      store.recordWorkOutcome({
        workSessionId: "direct_claude_2",
        status: "completed",
        executor: "claude_code",
        agentId: "claude_code",
        nodeId: "local",
        taskKind: "backend_refactor",
        durationMs: 2000,
      });
      store.recordWorkOutcome({
        workSessionId: "direct_claude_3",
        status: "failed",
        executor: "claude_code",
        agentId: "claude_code",
        nodeId: "local",
        taskKind: "backend_refactor",
        durationMs: 6000,
        errorText: "compile error",
      });
      store.recordWorkOutcome({
        workSessionId: "direct_codex_1",
        status: "paused",
        executor: "codex",
        agentId: "codex",
        nodeId: "local",
        taskKind: "code_review",
        durationMs: 1500,
        errorText: "awaiting user approval",
      });
      // Internal runtime_worker outcome must be ignored by ACP scoreboard
      expect(store.recordWorkOutcome({
        workSessionId: "internal_run_1",
        status: "completed",
        executor: "internal",
        agentId: null,
        nodeId: "local",
        taskKind: "general",
        durationMs: 500,
      })).toBeNull();

      // DB work_attempts row written by WorkSessionManager on failure (`status="paused"` + non-empty `error_text`)
      // MUST count as `failedRuns` (NOT `pausedRuns`), even when recordWorkOutcome also fires!
      const failedDbSess = app.db.createSession({
        kind: "work",
        title: "Failing codex review",
        channel: "work",
        dataClass: "personal",
        taskKind: "code_review",
        taskSpecJson: JSON.stringify({ profile: "coding", executor: "codex", acpAgentId: "codex", taskKind: "code_review" }),
      });
      const failedAtt = app.db.createWorkAttempt({
        taskId: failedDbSess.id,
        taskRevision: 1,
        ownerGeneration: 1,
        executorName: "acp_orchestrator",
        budgetCapMode: "observable",
        briefJson: JSON.stringify({ agentId: "codex", nodeId: "local", taskKind: "code_review" }),
      });
      app.db.updateWorkAttempt(failedAtt.id, {
        status: "paused",
        errorText: "boom: acp child crashed",
        finishedAt: new Date(Date.parse(failedAtt.startedAt) + 2500).toISOString(),
      });
      store.recordWorkOutcome({
        workSessionId: failedDbSess.id,
        status: "failed",
        executor: "acp_orchestrator",
        agentId: "codex",
        nodeId: "local",
        taskKind: "code_review",
        durationMs: 2500,
        errorText: "boom: acp child crashed",
      });

      // DB work_attempts row for internal runtime_worker carrying a stale `spec.acpAgentId` MUST be excluded!
      const staleInternalSess = app.db.createSession({
        kind: "work",
        title: "Internal run with stale acpAgentId",
        channel: "work",
        dataClass: "personal",
        taskKind: "general",
        taskSpecJson: JSON.stringify({ profile: "general", executor: "internal", acpAgentId: "claude_code" }),
      });
      const internalAtt = app.db.createWorkAttempt({
        taskId: staleInternalSess.id,
        taskRevision: 1,
        ownerGeneration: 1,
        executorName: "runtime_worker",
        budgetCapMode: "hard_cap",
        briefJson: JSON.stringify({ taskKind: "general" }),
      });
      app.db.updateWorkAttempt(internalAtt.id, {
        status: "completed",
        finishedAt: new Date(Date.parse(internalAtt.startedAt) + 1000).toISOString(),
      });

      // Re-instantiate store from persisted state.json to verify durability!
      const reloadedStore = new AcpCapabilityStore(
        app.db,
        app.executorRouter,
        app.feedbackLedger,
        app.traceStore,
        app.cognitiveIndex,
      );
      const snap3 = reloadedStore.getRosterSnapshot();
      const claudeStats = snap3.entries.find((e) => e.agentId === "claude_code")!.stats;
      expect(claudeStats.totalRuns).toBe(3); // 1 DB + 2 direct (ZERO double-count on dbSess1; stale internal run excluded!)
      expect(claudeStats.completedRuns).toBe(2);
      expect(claudeStats.failedRuns).toBe(1);
      expect(claudeStats.pausedRuns).toBe(0);
      expect(claudeStats.reworkCount).toBe(1);
      expect(claudeStats.avgDurationMs).toBe(4000); // (4000 + 2000 + 6000) / 3
      expect(claudeStats.lastRunAt).toBeTruthy();
      expect(claudeStats.byTaskKind.architecture_plan).toEqual({
        totalRuns: 1,
        completedRuns: 1,
        failedRuns: 0,
        pausedRuns: 0,
        reworkCount: 1,
        avgDurationMs: 4000,
      });
      expect(claudeStats.byTaskKind.backend_refactor).toEqual({
        totalRuns: 2,
        completedRuns: 1,
        failedRuns: 1,
        pausedRuns: 0,
        reworkCount: 0,
        avgDurationMs: 4000,
      });

      const codexStats = snap3.entries.find((e) => e.agentId === "codex")!.stats;
      expect(codexStats.totalRuns).toBe(2); // 1 genuine non-error pause + 1 error-paused DB attempt classified as failed!
      expect(codexStats.pausedRuns).toBe(1);
      expect(codexStats.failedRuns).toBe(1);
      expect(codexStats.avgDurationMs).toBe(2000); // (1500 + 2500) / 2

      // 4. Prompt roster rendering includes ready agents, stats, version, and needsResearch flag; respects maxChars
      const promptBlock = reloadedStore.renderRosterForPrompt({ maxChars: 1200 });
      expect(promptBlock.startsWith("[AVAILABLE ACP ROSTER]")).toBe(true);
      expect(promptBlock.endsWith("[/AVAILABLE ACP ROSTER]")).toBe(true);
      expect(promptBlock).toContain("claude_code");
      expect(promptBlock).toContain("node=local");
      expect(promptBlock).toContain("role=architecture_plan");
      expect(promptBlock).toContain("model=claude-sonnet-4-5");
      expect(promptBlock).toContain("ver=claude-agent-acp 0.118.1");
      expect(promptBlock).toContain("2/3 ok (67%), rework=1");
      expect(promptBlock).toContain("codex");
      expect(promptBlock).toContain("ver=codex-acp 2.17.0");
      expect(promptBlock).toContain("needsResearch=true");
      // Unready presets (agy/opencode/pi/custom) are omitted
      expect(promptBlock).not.toContain("- agy [");
      expect(promptBlock).not.toContain("- pi [");

      const compactBlock = reloadedStore.renderRosterForPrompt({ maxChars: 280 });
      expect(compactBlock.length).toBeLessThanOrEqual(280);
      expect(compactBlock.startsWith("[AVAILABLE ACP ROSTER]")).toBe(true);
      expect(compactBlock.endsWith("[/AVAILABLE ACP ROSTER]")).toBe(true);

      // Clearing research flag removes needsResearch from roster
      reloadedStore.markResearchCompleted("codex", "local");
      expect(reloadedStore.getRosterSnapshot().needsResearchAgents).toEqual([]);
      expect(reloadedStore.renderRosterForPrompt()).not.toContain("needsResearch=true");

      // 5. Explicit Wiki sync writes Vault-valid Markdown files under memory/wiki/global/agents/
      const writtenWiki = reloadedStore.syncWikiSummaries();
      expect(writtenWiki.length).toBeGreaterThanOrEqual(2);
      expect(writtenWiki.every((p) => p.startsWith(agentsWikiDir))).toBe(true);
      const vault = new MarkdownVault(dataDir);
      const scanned = vault.scanAll();
      expect(scanned.filter((d) => d.state === "malformed")).toEqual([]);
      const claudeWiki = scanned.find((d) => d.entityKey === "acp_agent:local:claude_code");
      expect(claudeWiki).toBeDefined();
      expect(claudeWiki!.body).toContain("claude-sonnet-4-5");
      expect(claudeWiki!.body).toContain("2/3 completed");

      // 6. Zero new SQLite tables added (strict 12 SoT + 2 derived index tables preserved!)
      expect(app.db.getTableNames()).toHaveLength(14);
      // Verify CognitiveIndex synced cleanly
      const idx = new CognitiveIndex(app.db, vault);
      idx.syncFromVault();
      expect(app.db.getTableNames()).toHaveLength(14);
    } finally {
      app.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("P1-1: enforces profile.enabled on resolveExecutionTarget, router.execute, and direct AcpExecutor.execute without spawning disabled agents", async () => {
    const root = makeTempDir("alcor-acp-disabled-");
    const dataDir = path.join(root, "data");
    const logFile = path.join(root, "disabled-acp.jsonl");
    const verFile = path.join(root, "codex.ver");
    fs.writeFileSync(verFile, "codex-acp 2.0.0\n");
    const mockCodex = createConfigurableMockAcpBinary({
      dir: path.join(root, "bins"),
      filename: "mock-codex-acp",
      agentLabel: "codex_worker",
      versionFile: verFile,
      logFile,
    });
    const fakeHome = path.join(root, "empty-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    const isolatedEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome };
    const db = new KernelDatabase({ dataDir, migrationsDir });
    const acpExecutor = new AcpExecutor({ defaultCwd: root, env: isolatedEnv });
    const router = new WorkExecutorRouter(db, makeStubInternalExecutor(), acpExecutor);

    try {
      router.updateSettings({ codingExecutor: "acp", acpAgentId: "codex" });
      router.updateProfile("codex", {
        enabled: false,
        binaryPath: mockCodex,
        worktreeIsolation: false,
      });

      expect(() => router.resolveExecutionTarget({ profile: "coding", explicitExecutor: "codex" }))
        .toThrow("ACP agent 'codex' is disabled in executor settings.");
      expect(() => router.resolveExecutionTarget({ profile: "coding", acpAgentId: "codex" }))
        .toThrow("ACP agent 'codex' is disabled in executor settings.");
      expect(() => router.resolveExecutionTarget({ profile: "coding", explicitExecutor: "acp", acpAgentId: "codex" }))
        .toThrow("ACP agent 'codex' is disabled in executor settings.");
      expect(() => router.resolveExecutionTarget({ profile: "coding" }))
        .toThrow("ACP agent 'codex' is disabled in executor settings.");
      // Explicit internal executor remains usable even when active ACP agent is disabled.
      expect(router.resolveExecutionTarget({ profile: "coding", explicitExecutor: "internal" }).isExternal).toBe(false);

      const sess = db.createSession({
        kind: "work",
        title: "Disabled Codex Run",
        channel: "work",
        dataClass: "personal",
        taskSpecJson: JSON.stringify({ profile: "coding", executor: "codex", acpAgentId: "codex", cwd: root }),
      });

      const routerRes = await router.execute({
        workSession: sess,
        prompt: "Do not spawn",
        dataClass: "personal",
        cwd: root,
        agentId: "codex",
      });
      expect(routerRes.error).toBe("ACP agent 'codex' is disabled in executor settings.");
      expect(readJsonl(logFile)).toEqual([]);

      // Direct AcpExecutor.execute() also hard-rejects disabled profiles.
      const directRes = await acpExecutor.execute({
        workSession: sess,
        prompt: "Do not spawn directly",
        dataClass: "personal",
        cwd: root,
        agentId: "codex",
      });
      expect(directRes.error).toBe("ACP agent 'codex' is disabled in executor settings.");
      expect(readJsonl(logFile)).toEqual([]);

      // Re-enabling allows execution cleanly.
      router.updateProfile("codex", { enabled: true });
      const enabledRes = await router.execute({
        workSession: sess,
        prompt: "Now spawn cleanly",
        dataClass: "personal",
        cwd: root,
        agentId: "codex",
      });
      expect(enabledRes.error).toBeUndefined();
      expect(enabledRes.outputText).toContain("DONE:codex_worker");

      // Legacy updateSettings configuring `custom` with binaryPath auto-enables `custom`.
      router.updateSettings({
        codingExecutor: "acp",
        acpAgentId: "custom",
        acpBinaryPath: mockCodex,
        acpWorktreeIsolation: false,
      });
      expect(router.getProfile("custom").enabled).toBe(true);
      expect(router.resolveExecutionTarget({ profile: "coding", explicitExecutor: "custom" }).isExternal).toBe(true);
    } finally {
      await router.dispose();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("P1-2 & P2-2: rejects inline secrets in customArgs, redacts commandPreview & legacy state, and enforces strict boolean types", () => {
    const root = makeTempDir("alcor-acp-secrets-bools-");
    const dataDir = path.join(root, "data");
    const fakeHome = path.join(root, "empty-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    const isolatedEnv: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: "/usr/bin:/bin" };
    const db = new KernelDatabase({ dataDir, migrationsDir });
    const feedbackLedger = new FeedbackLedger(db);
    const acpExecutor = new AcpExecutor({ env: isolatedEnv });
    const router = new WorkExecutorRouter(db, makeStubInternalExecutor(), acpExecutor);
    const capStore = new AcpCapabilityStore(db, router, feedbackLedger);

    try {
      // P1-2: Reject inline secrets and credential CLI flags/env patterns in customArgs.
      const forbiddenCustomArgs = [
        "--api-key sk-proj-1234567890abcdef1234567890abcdef",
        "--api_key literal-key-value",
        "--token my-secret-token",
        "--access-token=tok_abc123",
        "--secret supersecret",
        "--password hunter2",
        "OPENAI_API_KEY=literal-env-secret",
        "KEY=secret",
      ];
      for (const badArgs of forbiddenCustomArgs) {
        expect(() => router.updateProfile("codex", { customArgs: badArgs })).toThrow(/customArgs|credential|secret/i);
        expect(() => router.updateSettings({ acpAgentId: "codex", acpCustomArgs: badArgs })).toThrow(/acpCustomArgs|credential|secret/i);
      }

      // Clean flags including --max-tokens remain allowed!
      router.updateProfile("codex", { customArgs: "--verbose --max-tokens 4096 --profile review" });
      expect(router.getProfile("codex").customArgs).toBe("--verbose --max-tokens 4096 --profile review");

      // Defensive commandPreview redaction in buildAcpLaunchSpec.
      const spec = buildAcpLaunchSpec(
        {
          agentId: "codex",
          binaryPath: "/opt/bin/codex-acp",
          customArgs: ["--api-key", "sk-proj-1234567890abcdef1234567890", "--token=literal_tok", "KEY=secret_val", "--verbose"],
        },
        isolatedEnv,
      );
      expect(spec.commandPreview).toContain("--api-key [REDACTED]");
      expect(spec.commandPreview).toContain("--token=[REDACTED]");
      expect(spec.commandPreview).toContain("KEY=[REDACTED]");
      expect(spec.commandPreview).toContain("--verbose");
      expect(spec.commandPreview).not.toContain("sk-proj-1234567890abcdef1234567890");
      expect(spec.commandPreview).not.toContain("literal_tok");
      expect(spec.commandPreview).not.toContain("secret_val");

      // Legacy persisted state.json containing raw secrets must never leak via getSettings() or getRosterSnapshot().
      const rawSettings = router.getSettings();
      rawSettings.acpProfiles.codex.customArgs = "--api-key legacy-secret-999 --verbose";
      rawSettings.acpCustomArgs = "--api-key legacy-secret-999 --verbose";
      db.setState("external_executor_settings_v2", JSON.stringify(rawSettings));
      db.setState("acp_capability_cards_v1", JSON.stringify({
        schemaVersion: 1,
        cards: {
          "local::codex": {
            nodeId: "local",
            agentId: "codex",
            available: true,
            authenticated: true,
            version: "1.0.0",
            lastKnownVersion: "1.0.0",
            previousVersion: null,
            binaryPath: "/opt/bin/codex-acp",
            commandPreview: "/opt/bin/codex-acp --api-key legacy-secret-999 --token=legacy-tok-888",
            detail: "ok",
            needsResearch: false,
            versionChangedAt: null,
            lastProbedAt: new Date().toISOString(),
          },
        },
        outcomes: [],
        updatedAt: new Date().toISOString(),
      }));

      const loadedSettings = router.getSettings();
      expect(loadedSettings.acpProfiles.codex.customArgs).not.toContain("legacy-secret-999");
      expect(loadedSettings.acpProfiles.codex.customArgs).toContain("[REDACTED]");

      const roster = capStore.getRosterSnapshot();
      const codexCard = roster.entries.find((e) => e.agentId === "codex")!;
      expect(codexCard.commandPreview).not.toContain("legacy-secret-999");
      expect(codexCard.commandPreview).not.toContain("legacy-tok-888");
      expect(codexCard.commandPreview).toContain("[REDACTED]");

      // P2-2: Strict boolean validation rejects "false", 1, null for all boolean profile/settings fields.
      for (const badVal of ["false", "true", 1, 0, null] as unknown[]) {
        expect(() => router.updateProfile("codex", { enabled: badVal as boolean })).toThrow(/boolean/i);
        expect(() => router.updateProfile("codex", { sandbox: badVal as boolean })).toThrow(/boolean/i);
        expect(() => router.updateProfile("codex", { worktreeIsolation: badVal as boolean })).toThrow(/boolean/i);
        expect(() => router.updateSettings({ acpSandbox: badVal })).toThrow(/boolean/i);
        expect(() => router.updateSettings({ acpWorktreeIsolation: badVal })).toThrow(/boolean/i);
        expect(() => router.updateSettings({ acpProfiles: { codex: { enabled: badVal } } })).toThrow(/boolean/i);
      }
      // Valid booleans still succeed cleanly.
      router.updateProfile("codex", { enabled: false, sandbox: false, worktreeIsolation: false });
      expect(router.getProfile("codex")).toMatchObject({ enabled: false, sandbox: false, worktreeIsolation: false });
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("P2-1: cleans up and deactivates stale nodeId capability cards when a profile migrates to another node", () => {
    const root = makeTempDir("alcor-acp-node-migrate-");
    const dataDir = path.join(root, "data");
    const fakeHome = path.join(root, "empty-home");
    const logFile = path.join(root, "node-migrate.jsonl");
    const verFile = path.join(root, "codex.ver");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.writeFileSync(verFile, "codex-acp 3.0.0\n");

    const mockCodex = createConfigurableMockAcpBinary({
      dir: path.join(root, "bins"),
      filename: "codex-acp",
      agentLabel: "codex",
      versionFile: verFile,
      logFile,
    });
    const isolatedEnv: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: "/usr/bin:/bin" };
    const db = new KernelDatabase({ dataDir, migrationsDir });
    const feedbackLedger = new FeedbackLedger(db);
    const acpExecutor = new AcpExecutor({ env: isolatedEnv });
    const router = new WorkExecutorRouter(db, makeStubInternalExecutor(), acpExecutor);
    const store = new AcpCapabilityStore(db, router, feedbackLedger);

    try {
      router.updateProfile("codex", {
        enabled: true,
        nodeId: "local",
        binaryPath: mockCodex,
        model: "gpt-5-codex",
      });

      const initialSnap = store.refreshStatuses();
      expect(initialSnap.readyCount).toBe(1);
      expect(initialSnap.entries.filter((e) => e.agentId === "codex")).toHaveLength(1);
      expect(initialSnap.entries.find((e) => e.agentId === "codex" && e.nodeId === "local")?.ready).toBe(true);

      // Migrate codex from "local" -> "mac-mini"
      router.updateProfile("codex", { nodeId: "mac-mini" });

      // Even BEFORE refreshStatuses(), stale local::codex MUST NOT be treated as ready/enabled!
      const beforeRefresh = store.getRosterSnapshot();
      const staleLocalBefore = beforeRefresh.entries.find((e) => e.agentId === "codex" && e.nodeId === "local");
      expect(staleLocalBefore).toBeDefined();
      expect(staleLocalBefore!.enabled).toBe(false);
      expect(staleLocalBefore!.ready).toBe(false);
      expect(beforeRefresh.readyCount).toBe(0);
      expect(store.renderRosterForPrompt()).toBe("");

      // After refreshStatuses(), stale local::codex card is removed completely and only mac-mini::codex remains.
      const afterRefresh = store.refreshStatuses();
      const codexEntries = afterRefresh.entries.filter((e) => e.agentId === "codex");
      expect(codexEntries).toHaveLength(1);
      expect(codexEntries[0]!.nodeId).toBe("mac-mini");
      expect(codexEntries[0]!.ready).toBe(true);
      expect(afterRefresh.readyCount).toBe(1);
      const rosterPrompt = store.renderRosterForPrompt();
      expect(rosterPrompt).toContain("node=mac-mini");
      expect(rosterPrompt).not.toContain("node=local");
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("AcpExecutor injects Alcor AGENTS.md contract on fresh session/new and skips duplication on reused pooled session", async () => {
    const root = makeTempDir("pa-acp-agents-contract-");
    const dataDir = path.join(root, "data");
    const fakeHome = path.join(root, "home");
    const logFile = path.join(root, "acp.jsonl");
    const verFile = path.join(root, "codex.ver");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.writeFileSync(verFile, "codex-acp 3.1.0\n");

    const mockCodex = createConfigurableMockAcpBinary({
      dir: path.join(root, "bins"),
      filename: "codex-acp",
      agentLabel: "codex",
      versionFile: verFile,
      logFile,
    });
    const isolatedEnv: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: "/usr/bin:/bin" };
    const db = new KernelDatabase({ dataDir, migrationsDir });
    const acpExecutor = new AcpExecutor({
      env: isolatedEnv,
      defaultCwd: root,
      profiles: {
        codex: {
          ...createDefaultAcpAgentProfile("codex"),
          binaryPath: mockCodex,
          worktreeIsolation: false,
          mode: "auto",
        },
      },
    });
    const workSession = db.createSession({ kind: "work", title: "ACP 契约注入测试" });
    const agentsContract = "# Alcor ACP 覆盖契约\n- 先查证再改代码\n- 必须跑完单测再交付";

    try {
      const turn1 = await acpExecutor.execute({
        workSession,
        prompt: "任务目标：第一轮分析",
        agentsContract,
        dataClass: "public",
        agentId: "codex",
        cwd: root,
      }) as AcpTaskExecutionResult;
      expect(turn1.error).toBeUndefined();
      expect(turn1.externalConversationId).toBeTruthy();

      const turn2 = await acpExecutor.execute({
        workSession,
        prompt: "任务目标：第二轮跟进",
        agentsContract,
        dataClass: "public",
        agentId: "codex",
        cwd: root,
        externalConversationId: turn1.externalConversationId,
      }) as AcpTaskExecutionResult;
      expect(turn2.error).toBeUndefined();
      expect(turn2.externalConversationId).toBe(turn1.externalConversationId);

      const prompts = readJsonl(logFile).filter((e) => e.event === "prompt_start");
      expect(prompts).toHaveLength(2);
      const p1 = String(prompts[0]!.promptText ?? "");
      const p2 = String(prompts[1]!.promptText ?? "");
      expect(p1).toContain("[ALCOR HOST EXECUTION CONTRACT — AGENTS.md]");
      expect(p1).toContain("先查证再改代码");
      expect(p1).toContain("任务目标：第一轮分析");
      expect(p2).not.toContain("[ALCOR HOST EXECUTION CONTRACT — AGENTS.md]");
      expect(p2).toBe("任务目标：第二轮跟进");
    } finally {
      await acpExecutor.dispose();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
