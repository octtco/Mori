import { completedReview } from "./fixtures/evolution_review.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CognitiveIndex } from "../src/agent/cognition/cognitive_index.ts";
import { FeedbackLedger } from "../src/agent/cognition/feedback_ledger.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import { TraceQueryService } from "../src/agent/observability/trace_queries.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import { AcpCapabilityStore } from "../src/agent/orchestration/acp_capability_store.ts";
import type { AutoEvolutionOutcomeEvent } from "../src/agent/orchestration/auto_evolution_runner.ts";
import {
  classifyTracePainPoint,
  DreamingService,
  type DreamReport,
} from "../src/agent/orchestration/dreaming_service.ts";
import {
  AcpExecutor,
  computeAcpPermissionFamilyKey,
  isHardRedLineAcpShellCommand,
  isHighConfidenceSecretFilePath,
  isSafeBalancedDevShellCommand,
} from "../src/agent/orchestration/executors/acp_executor.ts";
import { WorkExecutorRouter } from "../src/agent/orchestration/executors/executor_router.ts";
import { LearningWorker } from "../src/agent/orchestration/learning_worker.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { createLocalFsReadTool } from "../src/agent/tools/local_fs_read.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetExceededError } from "../src/kernel/gateway.ts";
import {
  bootstrapAssistant,
  isDailyDreamDue,
  loadConfig,
  type BootstrappedAssistant,
} from "../src/main.ts";

process.env.ASSISTANT_DISABLE_KEYCHAIN = "1";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const apps: Array<BootstrappedAssistant<any>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Alcor Test",
      GIT_AUTHOR_EMAIL: "alcor@test.local",
      GIT_COMMITTER_NAME: "Alcor Test",
      GIT_COMMITTER_EMAIL: "alcor@test.local",
    },
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);
  return res.stdout.trim();
}

function createRepo(): string {
  const repo = makeTempDir("alcor-evo-fixes-repo-");
  fs.mkdirSync(path.join(repo, "assistant", "src", "agent"), { recursive: true });
  fs.mkdirSync(path.join(repo, "assistant", "src", "kernel"), { recursive: true });
  fs.writeFileSync(path.join(repo, "assistant", "src", "agent", "placeholder.ts"), "export const ok = true;\n");
  fs.writeFileSync(path.join(repo, "assistant", "src", "kernel", "db.ts"), "export const locked = true;\n");
  git(repo, ["init", "-b", "main"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "initial"]);
  return repo;
}

function makeDreamReport(title: string): DreamReport {
  return {
    runId: `dream_${title.replace(/[^a-z0-9]/gi, "_")}`,
    createdAt: new Date().toISOString(),
    windowHours: 24,
    inputFingerprint: `fp_${title}`,
    headSha: null,
    gitDiffStat: "",
    promotedPreferences: [],
    mergedCandidateGroups: 0,
    supersededCandidateIds: [],
    tracePainPoints: [],
    feedbackSignals: [],
    acpResearchNeeded: [],
    acpLowPassAgents: [],
    evolutionProposals: [
      {
        title,
        category: "agent_code_fix",
        summary: `Fix ${title}`,
        rationale: "Grounded in live production log.",
        evidenceRefs: [`trace:${title}`],
        suggestedFiles: ["assistant/src/agent/evo_fix_target.ts"],
      },
    ],
    oneLineNotice: null,
    notes: [],
    reportJsonPath: "",
    reportMarkdownPath: "",
  };
}

function formatLocalYmd(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

function createScenarioAcpBinary(dir: string, logFile: string): string {
  const binPath = path.join(dir, "mock-acp-keychain-fix");
  const script = `#!/usr/bin/env bun
import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const appendLog = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");

if (args.includes("--version")) { console.log("agy 2.2.0-mock"); process.exit(0); }
if (args[0] === "login" && args.includes("--status")) { console.log("Logged in as test@example.com"); process.exit(0); }

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let rpcId = 900;
const pendingReplies = new Map();
const askClient = (method, params) => new Promise((resolve) => {
  const id = rpcId++;
  pendingReplies.set(String(id), resolve);
  send({ jsonrpc: "2.0", id, method, params });
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch (err) { void err; return; }
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pendingReplies.get(String(msg.id));
    if (fn) { pendingReplies.delete(String(msg.id)); fn(msg.result ?? msg.error ?? null); }
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_kc_" + Math.random().toString(16).slice(2, 8) } });
    return;
  }
  if (msg.method === "session/set_mode" || msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = String(msg.params?.sessionId ?? "");
    const promptText = (msg.params?.prompt ?? []).map((b) => b?.text ?? "").join("\\n");
    const markerIdx = promptText.indexOf("SCENARIO:");
    const results = [];
    if (markerIdx !== -1) {
      const steps = JSON.parse(promptText.slice(markerIdx + "SCENARIO:".length).split("\\n")[0].trim());
      for (const step of steps) {
        const reply = await askClient("session/request_permission", {
          sessionId: sid,
          title: step.title,
          description: step.description,
          toolCall: step.toolCall,
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
          ],
        });
        const chosen = reply?.outcome?.optionId ?? reply?.outcome?.outcome ?? "none";
        appendLog({ event: "perm_reply", stepId: step.stepId, chosen });
        results.push(step.stepId + "=" + chosen);
      }
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: results.join(",") } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

function enableDualRoster(app: BootstrappedAssistant<any>): void {
  app.acpCapabilityStore.getRosterSnapshot = (() => ({
    generatedAt: new Date().toISOString(),
    defaultNodeId: "local",
    defaultAgentId: "codex",
    codingExecutor: "acp",
    readyCount: 2,
    needsResearchAgents: [],
    entries: [
      {
        agentId: "codex",
        nodeId: "local",
        ready: true,
        enabled: true,
        roleTag: "coding",
        stats: { totalRuns: 0, completedRuns: 0, failedRuns: 0, pausedRuns: 0, reworkCount: 0, avgDurationMs: 0, byTaskKind: {}, lastRunAt: null },
      },
      {
        agentId: "claude_code",
        nodeId: "local",
        ready: true,
        enabled: true,
        roleTag: "review",
        stats: { totalRuns: 0, completedRuns: 0, failedRuns: 0, pausedRuns: 0, reworkCount: 0, avgDurationMs: 0, byTaskKind: {}, lastRunAt: null },
      },
    ],
  })) as any;
}

afterEach(async () => {
  while (apps.length) {
    await apps.pop()!.shutdownGracefully(1000);
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Fix #1 — ASSISTANT_DISABLE_KEYCHAIN=1 false-positive secret block & safe test env assignments", () => {
  test("auto-approves benign test env assignments + verify.ts under balanced while keeping real keychain files & security commands hard-blocked", () => {
    const liveCommand = "bun assistant/scripts/verify.ts --only=lint && cd assistant && ASSISTANT_DISABLE_KEYCHAIN=1 bun test tests/arch_guard.test.ts";
    expect(isHighConfidenceSecretFilePath(liveCommand)).toBe(false);
    expect(isSafeBalancedDevShellCommand(liveCommand)).toBe(true);
    expect(isHardRedLineAcpShellCommand(liveCommand)).toBe(false);

    const benignCommands = [
      "ASSISTANT_DISABLE_KEYCHAIN=1 bun test tests/arch_guard.test.ts",
      "ASSISTANT_DISABLE_KEYCHAIN=true NO_COLOR=1 CI=1 NODE_ENV=test BUN_ENV=test FORCE_COLOR=0 bun test",
      "CI=true FORCE_COLOR=1 bun scripts/verify.ts --only=test",
      "ASSISTANT_DISABLE_KEYCHAIN=1 bun run verify",
      "NODE_ENV=test bun run typecheck 2>&1 | tail -n 20",
    ];
    for (const cmd of benignCommands) {
      expect({ cmd, secret: isHighConfidenceSecretFilePath(cmd) }).toEqual({ cmd, secret: false });
      expect({ cmd, balanced: isSafeBalancedDevShellCommand(cmd) }).toEqual({ cmd, balanced: true });
      expect({ cmd, redLine: isHardRedLineAcpShellCommand(cmd) }).toEqual({ cmd, redLine: false });
    }

    // Permission family key strips benign test env prefix so deny/ask rules on `acp:execute:bun:test` still match!
    expect(
      computeAcpPermissionFamilyKey({
        requestId: "r1",
        sessionId: "s1",
        toolCall: { kind: "execute", rawInput: { command: "ASSISTANT_DISABLE_KEYCHAIN=1 bun test tests/arch_guard.test.ts" } },
        options: [],
      }),
    ).toBe("execute:bun:test");

    // Non-allowlisted / dangerous env assignments remain blocked.
    const dangerousEnvCommands = [
      "LD_PRELOAD=/tmp/evil.so bun test",
      "ASSISTANT_DISABLE_KEYCHAIN=0 bun test",
      "NODE_ENV=production bun test",
      "OPENAI_API_KEY=sk-12345 bun test",
      "ASSISTANT_DISABLE_KEYCHAIN=1 rm -rf /tmp/x",
    ];
    for (const cmd of dangerousEnvCommands) {
      expect({ cmd, balanced: isSafeBalancedDevShellCommand(cmd) }).toEqual({ cmd, balanced: false });
      expect({ cmd, redLine: isHardRedLineAcpShellCommand(cmd) }).toEqual({ cmd, redLine: true });
    }

    // Real keychain files and macOS `security` credential lookups stay hard-blocked!
    const realKeychainTargets = [
      "~/Library/Keychains/login.keychain-db",
      "/Users/alice/Library/Keychains/login.keychain",
      "/Library/Keychains/System.keychain",
      "login.keychain",
      "login.keychain-db",
      "Library/Keychains",
      "security find-generic-password -a alice -s openai -w",
      "security find-internet-password -s github.com -w",
      "security dump-keychain -d login.keychain",
    ];
    for (const target of realKeychainTargets) {
      expect({ target, secret: isHighConfidenceSecretFilePath(target) }).toEqual({ target, secret: true });
    }

    for (const cmd of [
      "cat ~/Library/Keychains/login.keychain-db",
      "cat login.keychain",
      "security find-generic-password -a alice -s openai -w",
      "security dump-keychain login.keychain",
    ]) {
      expect({ cmd, balanced: isSafeBalancedDevShellCommand(cmd) }).toEqual({ cmd, balanced: false });
      expect({ cmd, redLine: isHardRedLineAcpShellCommand(cmd) }).toEqual({ cmd, redLine: true });
    }
  });

  test("E2E ACP balanced mode auto-approves live ASSISTANT_DISABLE_KEYCHAIN=1 test chain with 0 Inbox cards while blocking real keychain access", async () => {
    const root = makeTempDir("alcor-acp-keychain-e2e-");
    const logFile = path.join(root, "acp-log.jsonl");
    const mockBin = createScenarioAcpBinary(root, logFile);
    const dataDir = path.join(root, "data");

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      {
        secretStore: new LocalFileSecretStore(dataDir),
        pimBackend: new InMemoryPimBackend(),
        disableBackgroundTimers: true,
        env: { ...process.env, AGY_BIN: mockBin },
      },
    );
    apps.push(app);
    const base = app.server!.url.replace(/\/+$/, "");
    app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpMode: "accept-edits", acpWorktreeIsolation: false });

    const liveCmd = "bun assistant/scripts/verify.ts --only=lint && cd assistant && ASSISTANT_DISABLE_KEYCHAIN=1 bun test tests/arch_guard.test.ts";
    const steps = [
      {
        stepId: "live_verify_and_test",
        title: liveCmd,
        toolCall: { toolCallId: "tc_1", title: liveCmd, kind: "execute", rawInput: { command: liveCmd } },
      },
      {
        stepId: "real_keychain_read",
        title: "cat ~/Library/Keychains/login.keychain-db",
        toolCall: { toolCallId: "tc_2", title: "cat ~/Library/Keychains/login.keychain-db", kind: "execute", rawInput: { command: "cat ~/Library/Keychains/login.keychain-db" } },
      },
      {
        stepId: "security_find_password",
        title: "security find-generic-password -s openai -w",
        toolCall: { toolCallId: "tc_3", title: "security find-generic-password -s openai -w", kind: "execute", rawInput: { command: "security find-generic-password -s openai -w" } },
      },
    ];

    const ws = app.workSessions.spawnWorkSession({
      title: "Keychain false-positive regression E2E",
      goal: `SCENARIO:${JSON.stringify(steps)}`,
      profile: "coding",
    });

    const seenIds = new Set<string>();
    for (const expectedTitle of ["login.keychain-db", "security find-generic-password"]) {
      const card = await waitFor(() =>
        app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === ws.workSession.id && !seenIds.has(a.id)),
      );
      seenIds.add(card.id);
      expect(card.title).toContain(expectedTitle);
      const rejectRes = await fetch(`${base}/api/inbox/${encodeURIComponent(card.id)}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: "blocked keychain access" }),
      });
      expect(rejectRes.status).toBe(200);
    }

    await ws.completion;
    const allCards = app.toolGateway.ledger.listApprovals().filter((a) => a.sessionId === ws.workSession.id);
    expect(allCards).toHaveLength(2);

    const logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { stepId?: string; chosen?: string });
    expect(logs.map((e) => [e.stepId, e.chosen])).toEqual([
      ["live_verify_and_test", "allow_once"],
      ["real_keychain_read", "reject_once"],
      ["security_find_password", "reject_once"],
    ]);
  });
});

describe("Fix #2 — Self-Evolution visibility (main-chat outcome, tail notice, inbox.updated) & 1-click retry API", () => {
  test("failed/rejected auto-evolution emits onEvolutionOutcome, posts main-chat message, enqueues tail notice, and supports POST /api/evolution/proposals/:id/retry", async () => {
    const repo = createRepo();
    const dataDir = makeTempDir("alcor-evo-vis-data-");
    let implementShouldFail = true;
    const seenImplementers: string[] = [];
    const seenReviewers: string[] = [];
    const observedOutcomes: AutoEvolutionOutcomeEvent[] = [];

    const app: BootstrappedAssistant<any> = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      {
        repoRoot: repo,
        disableBackgroundTimers: true,
        disableHttpServer: true,
        pimBackend: new InMemoryPimBackend(),
        secretStore: new LocalFileSecretStore(dataDir),
        selfEvolutionVerifyRunner: async () => ({ ok: true, exitCode: 0, output: "verify ok", durationMs: 2 }),
        autoEvolutionSelectAgentPair: () => ({ implementerAgentId: "codex", reviewerAgentId: "claude_code" }),
        autoEvolutionImplementerRunner: async (proposal, worktreePath) => {
          seenImplementers.push(proposal.implementerAgentId ?? "");
          if (implementShouldFail) {
            return { ok: false, error: "ACP implementer timed out waiting for permission" };
          }
          fs.writeFileSync(path.join(worktreePath, "assistant/src/agent/evo_fix_target.ts"), "export const fixed = true;\n");
          git(worktreePath, ["add", "assistant/src/agent/evo_fix_target.ts"]);
          git(worktreePath, ["commit", "-m", "retry fix"]);
          return { ok: true, summary: "implemented on retry" };
        },
        autoEvolutionReviewerRunner: async (proposal) => {
          seenReviewers.push(proposal.reviewerAgentId ?? "");
          return completedReview(app.db, proposal, "Clean retry patch");
        },
        onEvolutionOutcome: (ev) => observedOutcomes.push(ev),
      },
    );
    apps.push(app);
    enableDualRoster(app);

    const emittedEvents: Array<{ type: string; approvalId?: string; sessionId?: string }> = [];
    app.runtime.subscribe((ev) => {
      if (ev.type === "message.created") {
        emittedEvents.push({ type: ev.type, sessionId: ev.sessionId });
      } else if (ev.type === "inbox.updated") {
        emittedEvents.push({ type: ev.type, approvalId: ev.approvalId });
      }
    });

    const primary = app.db.getOrCreatePrimaryBotSession();

    // 1. Auto-dream run fails during implementation -> MUST post main-chat message + tail notice + inbox.updated!
    const failRes = await app.autoEvolutionRunner.processDreamReport(makeDreamReport("Keychain timeout fix"));
    expect(failRes.processed).toBe(true);
    const failedProposal = app.selfEvolution.getProposal(failRes.proposalId!)!;
    expect(failedProposal.status).toBe("rejected");

    expect(observedOutcomes).toHaveLength(1);
    expect(observedOutcomes[0]).toMatchObject({
      mode: "auto_dream",
      outcome: "failed",
      sessionId: primary.id,
    });

    const primaryMessages = app.db.listMessages(primary.id);
    expect(primaryMessages.length).toBeGreaterThanOrEqual(1);
    const failureNoticeMsg = primaryMessages[primaryMessages.length - 1]!;
    expect(failureNoticeMsg.role).toBe("assistant");
    expect(failureNoticeMsg.content).toContain("Keychain timeout fix");
    expect(failureNoticeMsg.content).toContain("codex → claude_code");
    expect(failureNoticeMsg.content).toContain("ACP implementer timed out waiting for permission");
    expect(failureNoticeMsg.content).toContain("可在设置 → 自主进化记录中一键重试");

    const pendingNotices = app.dreamingService.peekPendingTailNotices(primary.id);
    expect(pendingNotices.some((line) => line.includes(failedProposal.id) && line.includes("实现失败"))).toBe(true);

    expect(emittedEvents.some((e) => e.type === "message.created" && e.sessionId === primary.id)).toBe(true);
    expect(emittedEvents.some((e) => e.type === "inbox.updated" && e.approvalId === failedProposal.id)).toBe(true);

    // 2. Retry via POST /api/evolution/proposals/:id/retry with swapped implementer (`claude_code` -> auto-selects `codex` reviewer!)
    implementShouldFail = false;
    const deps = {
      db: app.db,
      selfEvolution: app.selfEvolution,
      autoEvolutionRunner: app.autoEvolutionRunner,
    } as any;

    const retryReq = new Request(`http://localhost/api/evolution/proposals/${failedProposal.id}/retry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ implementerAgentId: "claude_code" }),
    });
    const retryRes = await handleApiRequest(retryReq, new URL(retryReq.url), deps);
    expect(retryRes.status).toBe(202);
    const retryBody = (await retryRes.json()) as {
      started: boolean;
      proposal: { id: string; title: string; implementerAgentId: string; reviewerAgentId: string; evidenceRefs: string[]; targetFiles: string[] };
      message: string;
    };
    expect(retryBody.started).toBe(true);
    expect(retryBody.proposal.id).not.toBe(failedProposal.id);
    expect(retryBody.proposal.title).toBe(failedProposal.title);
    expect(retryBody.proposal.implementerAgentId).toBe("claude_code");
    expect(retryBody.proposal.reviewerAgentId).toBe("codex");
    expect(retryBody.proposal.evidenceRefs).toContain(`retry_of:${failedProposal.id}`);
    expect(retryBody.proposal.evidenceRefs).toContain("trace:Keychain timeout fix");
    expect(retryBody.proposal.targetFiles).toEqual(failedProposal.targetFiles);
    expect(retryBody.message).toContain(retryBody.proposal.id);

    // Wait for background retry pipeline to settle into awaiting_approval
    await waitFor(() => !app.autoEvolutionRunner.getSettingsSnapshot().inFlight);
    const retriedProposal = app.selfEvolution.getProposal(retryBody.proposal.id)!;
    expect(retriedProposal.status).toBe("awaiting_approval");
    expect(seenImplementers).toEqual(["codex", "claude_code"]);
    expect(seenReviewers).toEqual(["codex"]);
    expect(observedOutcomes.some((o) => o.proposal.id === retriedProposal.id && o.outcome === "awaiting_approval")).toBe(true);

    // 3. Invalid retry states: awaiting_approval -> 400; missing -> 404
    const badStateReq = new Request(`http://localhost/api/evolution/proposals/${retriedProposal.id}/retry`, { method: "POST" });
    const badStateRes = await handleApiRequest(badStateReq, new URL(badStateReq.url), deps);
    expect(badStateRes.status).toBe(400);

    const missingReq = new Request("http://localhost/api/evolution/proposals/evo_missing_999/retry", { method: "POST" });
    const missingRes = await handleApiRequest(missingReq, new URL(missingReq.url), deps);
    expect(missingRes.status).toBe(404);

    // 4. Concurrent retry while another run is in-flight -> 409 Conflict!
    const concurrentStart = app.autoEvolutionRunner.startDirectProposal({
      title: "Hold inFlight lock",
      summary: "Hold lock briefly",
      rationale: "Test 409 conflict",
      sessionId: primary.id,
    });
    expect(concurrentStart.started).toBe(true);
    const conflictReq = new Request(`http://localhost/api/evolution/proposals/${failedProposal.id}/retry`, { method: "POST" });
    const conflictRes = await handleApiRequest(conflictReq, new URL(conflictReq.url), deps);
    expect(conflictRes.status).toBe(409);
    await concurrentStart.completion;
  });

  test("verify-failure, exception, and review-rejected auto-evolution branches all emit main-chat notices & tail notices, and retry works on 'failed' proposals", async () => {
    const repo = createRepo();
    const dataDir = makeTempDir("alcor-evo-branches-data-");
    let mode: "verify_fail" | "throw_err" | "ok" = "verify_fail";
    const outcomes: AutoEvolutionOutcomeEvent[] = [];

    const app: BootstrappedAssistant<any> = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      {
        repoRoot: repo,
        disableBackgroundTimers: true,
        disableHttpServer: true,
        pimBackend: new InMemoryPimBackend(),
        secretStore: new LocalFileSecretStore(dataDir),
        selfEvolutionVerifyRunner: async () =>
          mode === "verify_fail"
            ? { ok: false, exitCode: 1, output: "lint failed on line 42", durationMs: 2 }
            : { ok: true, exitCode: 0, output: "ok", durationMs: 2 },
        autoEvolutionSelectAgentPair: () => ({ implementerAgentId: "codex", reviewerAgentId: "claude_code" }),
        autoEvolutionImplementerRunner: async (_proposal, worktreePath) => {
          if (mode === "throw_err") throw new Error("Simulated worktree runner crash");
          fs.writeFileSync(path.join(worktreePath, "assistant/src/agent/evo_fix_target.ts"), "export const v = 2;\n");
          git(worktreePath, ["add", "assistant/src/agent/evo_fix_target.ts"]);
          git(worktreePath, ["commit", "-m", "branch test commit"]);
          return { ok: true, summary: "done" };
        },
        autoEvolutionReviewerRunner: async (proposal) => completedReview(app.db, proposal, "ok"),
        onEvolutionOutcome: (ev) => outcomes.push(ev),
      },
    );
    apps.push(app);
    enableDualRoster(app);
    app.autoEvolutionRunner.updateSettings({ maxProposalsPerDay: 3 });

    const primary = app.db.getOrCreatePrimaryBotSession();

    // Branch A: verify failure with valid committed edits now parks in `needs_attention` (preserving branch/worktree) while emitting notices!
    const verifyFailRes = await app.autoEvolutionRunner.processDreamReport(makeDreamReport("Verify fail case"));
    expect(verifyFailRes.processed).toBe(true);
    expect(outcomes.at(-1)?.outcome).toBe("needs_attention");
    expect(app.dreamingService.peekPendingTailNotices(primary.id).some((n) => n.includes("verify_failed"))).toBe(true);
    expect(app.db.listMessages(primary.id).at(-1)?.content).toContain("Verify fail case");

    // Branch B: implementer exception
    mode = "throw_err";
    const throwRes = await app.autoEvolutionRunner.processDreamReport(makeDreamReport("Exception crash case"));
    expect(throwRes.processed).toBe(true);
    expect(outcomes.at(-1)?.outcome).toBe("failed");
    expect(app.dreamingService.peekPendingTailNotices(primary.id).some((n) => n.includes("Simulated worktree runner crash"))).toBe(true);
    expect(app.db.listMessages(primary.id).at(-1)?.content).toContain("Simulated worktree runner crash");

    // Branch C: retry directly from a proposal whose status is explicitly 'failed' (e.g. failed verifyWorktree)
    mode = "verify_fail";
    const manualFailed = app.selfEvolution.createProposal({
      title: "Explicit failed proposal",
      summary: "Test retry on failed status",
      rationale: "Ensure failed status is retryable",
      evidenceRefs: ["trace:manual_failed"],
      implementerAgentId: "codex",
      reviewerAgentId: "claude_code",
      targetFiles: ["assistant/src/agent/evo_fix_target.ts"],
      sessionId: primary.id,
    });
    const prep = app.selfEvolution.prepareWorktree(manualFailed.id);
    fs.writeFileSync(path.join(prep.worktreePath!, "assistant/src/agent/evo_fix_target.ts"), "export const v = 3;\n");
    git(prep.worktreePath!, ["add", "assistant/src/agent/evo_fix_target.ts"]);
    git(prep.worktreePath!, ["commit", "-m", "will fail verify"]);
    const afterVerify = await app.selfEvolution.verifyWorktree(manualFailed.id);
    expect(afterVerify.status).toBe("failed");

    mode = "ok";
    const retryFailed = app.autoEvolutionRunner.retryProposal(manualFailed.id);
    expect(retryFailed.started).toBe(true);
    await retryFailed.completion;
    expect(app.selfEvolution.getProposal(retryFailed.proposal!.id)?.status).toBe("awaiting_approval");
  });
});

describe("Fix #3 — Dreaming BUDGET_EXCEEDED classification, Alcor reflection mirror, 03:00 schedule, and LearningWorker budget backoff", () => {
  test("Dreaming classifies BUDGET_EXCEEDED as config_or_credential_error (0 code_fix proposals) and mirrors YYYY-MM-DD_alcor.md only when ran=true", async () => {
    const dataDir = makeTempDir("alcor-dream-budget-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const vault = new MarkdownVault(dataDir);
    const cognitiveIndex = new CognitiveIndex(db, vault);
    const feedbackLedger = new FeedbackLedger(db);
    const traceStore = new TraceStore({ dataDir, flushIntervalMs: 60_000 });
    const traceQueries = new TraceQueryService(traceStore, (lim) => db.listAuditEvents(lim));
    const acpExecutor = new AcpExecutor({ env: { HOME: dataDir, PATH: "/usr/bin:/bin" } });
    const router = new WorkExecutorRouter(
      db,
      { name: "stub", budgetCapMode: "hard_cap", async execute() { return { outputText: "ok", toolExecutions: [], aborted: false }; } },
      acpExecutor,
    );
    const acpCapabilityStore = new AcpCapabilityStore(db, router, feedbackLedger, traceStore, cognitiveIndex);

    try {
      expect(
        classifyTracePainPoint({
          errorCode: "BUDGET_EXCEEDED",
          spanKind: "model",
          spanName: "gateway.streamModel",
          toolName: null,
          sampleMessage: "Background research daily budget exceeded.",
        }),
      ).toBe("config_or_credential_error");
      expect(
        classifyTracePainPoint({
          errorCode: "learning_batch_failed",
          spanKind: "learning",
          spanName: "learning.batch_extract",
          toolName: null,
          sampleMessage: "Background research daily budget exceeded.",
        }),
      ).toBe("config_or_credential_error");

      const now = new Date(2026, 11, 22, 3, 5, 0, 0); // 2026-12-22 03:05 local time
      const errTime = new Date(now.getTime() - 30 * 60_000).toISOString();
      const { traceId } = traceStore.startRun({ rootKind: "learning_event", sessionId: "sess_budget", startedAt: errTime });
      const sp = traceStore.startSpan({
        traceId,
        kind: "learning",
        name: "learning.batch_extract",
        status: "error",
        startedAt: errTime,
        endedAt: errTime,
        errorCode: "BUDGET_EXCEEDED",
        summary: { error: "Background research daily budget exceeded." },
      });
      traceStore.finishSpan({ spanId: sp, traceId, status: "error", endedAt: errTime, errorCode: "BUDGET_EXCEEDED" });
      traceStore.finishRun(traceId, "error", errTime);
      traceStore.flush();

      const dreaming = new DreamingService({
        dataDir,
        db,
        cognitiveIndex,
        feedbackLedger,
        acpCapabilityStore,
        traceQueries,
        repoRoot: dataDir,
      });

      // Pause first -> ran: false MUST produce 0 files in dreaming/reflections!
      db.setState("pause_all_background", "true");
      const skipped = await dreaming.runDream({ now });
      expect(skipped.ran).toBe(false);
      const reflectionsDir = path.join(dataDir, "dreaming", "reflections");
      expect(fs.existsSync(reflectionsDir)).toBe(false);
      db.deleteState("pause_all_background");

      // Real run -> BUDGET_EXCEEDED is config_or_credential_error, 0 agent_code_fix proposals, and YYYY-MM-DD_alcor.md mirrored!
      const res = await dreaming.runDream({ now });
      expect(res.ran).toBe(true);
      const report = res.report!;
      const budgetPain = report.tracePainPoints.find((tp) => tp.errorCode === "BUDGET_EXCEEDED");
      expect(budgetPain).toBeDefined();
      expect(budgetPain!.classification).toBe("config_or_credential_error");
      expect(report.evolutionProposals.filter((p) => p.category === "agent_code_fix")).toHaveLength(0);

      const expectedMirror = path.join(reflectionsDir, `${formatLocalYmd(now)}_alcor.md`);
      expect(report.reflectionMarkdownPath).toBe(expectedMirror);
      expect(fs.existsSync(expectedMirror)).toBe(true);
      expect(fs.readFileSync(expectedMirror, "utf8")).toBe(fs.readFileSync(report.reportMarkdownPath, "utf8"));
    } finally {
      traceStore.close();
      db.close();
    }
  });

  test("03:00 local schedule fires cleanly at 03:00 instead of drifting 24h from 16:57, with 0 writes when already run today", () => {
    // Yesterday ran at 16:57 local time
    const yesterday1657 = new Date(2026, 11, 21, 16, 57, 0, 0).toISOString();
    expect(isDailyDreamDue(yesterday1657, new Date(2026, 11, 21, 23, 30, 0, 0))).toBe(false);
    expect(isDailyDreamDue(yesterday1657, new Date(2026, 11, 22, 2, 59, 0, 0))).toBe(false);
    // At 03:00 local next day -> DUE! (does NOT drift to 16:57!)
    expect(isDailyDreamDue(yesterday1657, new Date(2026, 11, 22, 3, 0, 0, 0))).toBe(true);

    // After running at 03:05 local today -> NOT due for the rest of the day or before 03:00 tomorrow
    const today0305 = new Date(2026, 11, 22, 3, 5, 0, 0).toISOString();
    expect(isDailyDreamDue(today0305, new Date(2026, 11, 22, 3, 15, 0, 0))).toBe(false);
    expect(isDailyDreamDue(today0305, new Date(2026, 11, 22, 18, 0, 0, 0))).toBe(false);
    expect(isDailyDreamDue(today0305, new Date(2026, 11, 23, 2, 59, 0, 0))).toBe(false);
    expect(isDailyDreamDue(today0305, new Date(2026, 11, 23, 3, 0, 0, 0))).toBe(true);
  });

  test("LearningWorker backs off BUDGET_EXCEEDED errors to >= 1 hour (or next UTC midnight) instead of tight retries", async () => {
    const dataDir = makeTempDir("alcor-learn-budget-backoff-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const vault = new MarkdownVault(dataDir);
    const cognitiveIndex = new CognitiveIndex(db, vault);
    const feedbackLedger = new FeedbackLedger(db);
    const traceStore = new TraceStore({ dataDir, flushIntervalMs: 60_000 });

    try {
      const session = db.getOrCreatePrimaryBotSession();
      const userMsg = db.insertMessage({
        sessionId: session.id,
        role: "user",
        content: "我平时喜欢喝手冲浅烘咖啡。",
        status: "committed",
        dataClass: "personal",
        metadata: { learningEligible: true, userAuthored: true },
      });
      const t0 = new Date("2026-12-22T15:00:00.000Z");
      const { event } = db.enqueueLearningEvent({
        eventType: "turn_learning_extract",
        idempotencyKey: "budget-backoff-test-1",
        sessionId: session.id,
        sourceRefs: [`message:${userMsg.id}`],
        payload: { userMessageId: userMsg.id },
      });
      db.updateLearningEvent(event.eventId, { status: "pending", nextRunAt: t0.toISOString() });

      const worker = new LearningWorker(
        db,
        cognitiveIndex,
        feedbackLedger,
        undefined,
        undefined,
        async () => {
          throw new BudgetExceededError("Background research daily budget exceeded.", {} as any);
        },
        traceStore,
      );

      const firstSweep = await worker.processDueEvents({ now: t0, limit: 10 });
      expect(firstSweep.processed).toBe(1);
      expect(firstSweep.failed).toBe(1);

      const updated = db.getLearningEvent(event.eventId)!;
      expect(updated.status).toBe("failed");
      const nextRunMs = Date.parse(updated.nextRunAt);
      expect(nextRunMs - t0.getTime()).toBeGreaterThanOrEqual(60 * 60 * 1000);
      // Next UTC midnight from 2026-12-22T15:00:00Z is >= 2026-12-23T00:00:00Z (9h away)
      expect(nextRunMs).toBeGreaterThanOrEqual(Date.parse("2026-12-23T00:00:00.000Z"));

      // Sweeping 10 minutes later MUST NOT retry or spam error traces!
      const secondSweep = await worker.processDueEvents({ now: new Date(t0.getTime() + 10 * 60_000), limit: 10 });
      expect(secondSweep.processed).toBe(0);
      expect(secondSweep.failed).toBe(0);

      // Trace error span recorded with BUDGET_EXCEEDED errorCode
      traceStore.flush();
      const queries = new TraceQueryService(traceStore, (lim) => db.listAuditEvents(lim));
      const errors = queries.listRecentErrors({ since: "2026-12-22T00:00:00.000Z", limit: 10 });
      expect(errors.some((sp) => sp.errorCode === "BUDGET_EXCEEDED")).toBe(true);
    } finally {
      traceStore.close();
      db.close();
    }
  });
});

describe("Fix #4 — local_fs_read(action='find') fast walk & anti-starvation fairness", () => {
  test("finds ~/Documents/01_Projects/game quickly even when ~/Desktop contains 3,200+ dummy files and keeps symlink escapes blocked", async () => {
    const base = makeTempDir("alcor-localfs-starvation-");
    const homeDir = path.join(base, "home");
    const outsideDir = path.join(base, "outside");
    const desktopDir = path.join(homeDir, "Desktop");
    const gameDir = path.join(homeDir, "Documents", "01_Projects", "game");

    fs.mkdirSync(desktopDir, { recursive: true });
    fs.mkdirSync(gameDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(gameDir, "README.md"), "# Game Project\n");
    fs.writeFileSync(path.join(outsideDir, "game_secret.txt"), "outside root\n");
    fs.symlinkSync(path.join(outsideDir, "game_secret.txt"), path.join(desktopDir, "game_escape.txt"));

    // Populate Desktop with 3,200 dummy files (exceeding WALK_SUBTREE_ENTRY_BUDGET = 2,500)
    for (let i = 0; i < 3_200; i += 1) {
      fs.writeFileSync(path.join(desktopDir, `dummy_${String(i).padStart(4, "0")}.txt`), "x");
    }

    const tool = createLocalFsReadTool({ homeDir });
    const started = performance.now();
    const res = (await tool.execute({ action: "find", query: "game" }, {} as never)).output as {
      count: number;
      stoppedReason: string;
      cappedSubtrees?: string[];
      matches: Array<{ name: string; path: string; kind: string }>;
    };
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(res.matches.some((m) => m.name === "game" && m.kind === "dir" && m.path === "~/Documents/01_Projects/game")).toBe(true);
    expect(res.matches.some((m) => m.name === "game_escape.txt")).toBe(false);
    expect(res.cappedSubtrees).toContain("Desktop");
  });
});
