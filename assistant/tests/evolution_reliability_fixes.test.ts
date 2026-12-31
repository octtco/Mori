import { completedReview } from "./fixtures/evolution_review.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AutoEvolutionImplementerOptions } from "../src/agent/orchestration/auto_evolution_runner.ts";
import { parseStrictReviewReport } from "../src/agent/orchestration/evolution_review.ts";
import {
  classifyAcpShellRisk,
} from "../src/agent/orchestration/executors/acp_executor.ts";
import type { DreamReport } from "../src/agent/orchestration/dreaming_service.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";

process.env.ASSISTANT_DISABLE_KEYCHAIN = "1";
const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const dirs: string[] = [];
const apps: Array<BootstrappedAssistant<any>> = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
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
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

function createRepo(): string {
  const repo = tempDir("alcor-evo-rel-repo-");
  fs.mkdirSync(path.join(repo, "assistant", "src", "agent"), { recursive: true });
  fs.mkdirSync(path.join(repo, "assistant", "src", "kernel"), { recursive: true });
  fs.writeFileSync(path.join(repo, "assistant", "src", "agent", "feature.ts"), "export const v = 1;\n");
  fs.writeFileSync(path.join(repo, "assistant", "src", "kernel", "db.ts"), "export const immutable = true;\n");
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
    evolutionProposals: [{
      title,
      category: "agent_code_fix",
      summary: `Fix ${title}`,
      rationale: "Grounded trace failure.",
      evidenceRefs: [`trace:${title}`],
      suggestedFiles: ["assistant/src/agent/feature.ts"],
    }],
    oneLineNotice: null,
    notes: [],
    reportJsonPath: "",
    reportMarkdownPath: "",
  };
}

afterEach(async () => {
  while (apps.length) await apps.pop()!.shutdownGracefully(1000);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Self-Evolution Reliability Fixes", () => {
  test("ACP shell classifier auto-allows safe test env prefixes (NO_PROXY/no_proxy/TZ/ASSISTANT_DISABLE_KEYCHAIN) while blocking injection env vars", () => {
    const exactDec24Cmd =
      "cd assistant && NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 bun test tests/acp_permission_policy.test.ts tests/phase2_acp_orchestration.test.ts";
    const exactDec22Cmd =
      "bun assistant/scripts/verify.ts --only=lint && cd assistant && ASSISTANT_DISABLE_KEYCHAIN=1 bun test tests/arch_guard.test.ts";
    const tzCmd = "cd assistant && TZ=Asia/Shanghai ALCOR_APPS_DIR=none bun run verify";

    expect(classifyAcpShellRisk(exactDec24Cmd).level === "hard_red_line").toBe(false);
    expect(classifyAcpShellRisk(exactDec22Cmd).level === "hard_red_line").toBe(false);
    expect(classifyAcpShellRisk(tzCmd).level === "hard_red_line").toBe(false);

    // Security negative controls MUST remain hard red-lines!
    for (const unsafe of [
      "LD_PRELOAD=/tmp/evil.so bun test",
      "DYLD_INSERT_LIBRARIES=/tmp/evil.dylib bun test",
      "PATH=/tmp/evil bun test",
      "NODE_OPTIONS=--require=/tmp/evil.js bun test",
      "ALCOR_APPS_DIR=../../etc bun test",
      "NO_PROXY=127.0.0.1 rm -rf /tmp/x",
    ]) {
      expect(classifyAcpShellRisk(unsafe).level === "hard_red_line").toBe(true);
    }
  });

  test("AutoEvolutionRunner safely auto-commits clean isolated edits when implementer forgets git commit, and blocks red-line / secret auto-commits", async () => {
    const repo = createRepo();
    const dataDir = tempDir("alcor-evo-autocommit-");
    const cfg = { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR };
    const app: BootstrappedAssistant<any> = bootstrapAssistant(cfg, {
      repoRoot: repo,
      disableBackgroundTimers: true,
      disableHttpServer: true,
      pimBackend: new InMemoryPimBackend(),
      secretStore: new LocalFileSecretStore(dataDir),
      selfEvolutionVerifyRunner: async () => ({ ok: true, exitCode: 0, output: "verify ok", durationMs: 5 }),
      autoEvolutionSelectAgentPair: () => ({ implementerAgentId: "agy", reviewerAgentId: "codex" }),
      autoEvolutionImplementerRunner: async (_proposal, worktreePath) => {
        // Deliberately write modified + untracked files WITHOUT calling git commit!
        fs.writeFileSync(path.join(worktreePath, "assistant/src/agent/feature.ts"), "export const v = 2;\n");
        fs.writeFileSync(path.join(worktreePath, "assistant/src/agent/new_helper.ts"), "export const ok = true;\n");
        return { ok: true, summary: "edited without commit" };
      },
      autoEvolutionReviewerRunner: async (proposal) => completedReview(app.db, proposal, "Clean auto-committed patch"),
    });
    apps.push(app);

    const res = await app.autoEvolutionRunner.processDreamReport(makeDreamReport("forgot_commit"));
    expect(res.processed).toBe(true);
    const prop = app.selfEvolution.listProposals()[0]!;
    expect(prop.status).toBe("awaiting_approval");
    expect(prop.verifyPassed).toBe(true);
    expect(prop.changedFiles).toEqual([
      "assistant/src/agent/feature.ts",
      "assistant/src/agent/new_helper.ts",
    ]);

    // Negative control: forbidden path must NOT be auto-committed!
    const badDraft = app.selfEvolution.createProposal({
      title: "Bad kernel edit",
      summary: "Should fail fence",
      rationale: "test",
      evidenceRefs: ["trace:bad"],
      implementerAgentId: "agy",
      reviewerAgentId: "codex",
    });
    const preparedBad = app.selfEvolution.prepareWorktree(badDraft.id);
    fs.writeFileSync(path.join(preparedBad.worktreePath!, "assistant/src/kernel/db.ts"), "// tampered\n");
    const blockedRes = app.selfEvolution.commitIsolatedWorktreeChangesIfSafe(badDraft.id);
    expect(blockedRes.committed).toBe(false);
    expect(blockedRes.blockedReason).toContain("Path fence blocked");
  });

  test("AutoEvolutionRunner runs bounded verify self-repair and review revision loops in the same worktree and reaches Inbox approval", async () => {
    const repo = createRepo();
    const dataDir = tempDir("alcor-evo-repair-");
    const cfg = { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR };

    const seenFeedbacks: Array<AutoEvolutionImplementerOptions["feedback"]> = [];
    let verifyAttempt = 0;
    let reviewAttempt = 0;

    const app: BootstrappedAssistant<any> = bootstrapAssistant(cfg, {
      repoRoot: repo,
      disableBackgroundTimers: true,
      disableHttpServer: true,
      pimBackend: new InMemoryPimBackend(),
      secretStore: new LocalFileSecretStore(dataDir),
      selfEvolutionVerifyRunner: async (wt) => {
        verifyAttempt += 1;
        const content = fs.readFileSync(path.join(wt, "assistant/src/agent/feature.ts"), "utf8");
        if (content.includes("BROKEN_TYPE")) {
          return { ok: false, exitCode: 1, output: "TS2322: BROKEN_TYPE error in feature.ts", durationMs: 5 };
        }
        return { ok: true, exitCode: 0, output: "all tests passed", durationMs: 5 };
      },
      autoEvolutionSelectAgentPair: () => ({ implementerAgentId: "agy", reviewerAgentId: "codex" }),
      autoEvolutionImplementerRunner: async (_proposal, worktreePath, options) => {
        seenFeedbacks.push(options?.feedback);
        if (!options?.feedback) {
          fs.writeFileSync(path.join(worktreePath, "assistant/src/agent/feature.ts"), "export const v = 'BROKEN_TYPE';\n");
        } else if (options.feedback.kind === "verify_failed") {
          fs.writeFileSync(path.join(worktreePath, "assistant/src/agent/feature.ts"), "export const v = 2;\n");
        } else if (options.feedback.kind === "review_changes_requested") {
          fs.writeFileSync(path.join(worktreePath, "assistant/src/agent/feature.ts"), "export const v = 3; // reviewed\n");
        }
        return { ok: true, summary: "updated" };
      },
      autoEvolutionReviewerRunner: async (proposal, worktreePath) => {
        reviewAttempt += 1;
        const content = fs.readFileSync(path.join(worktreePath, "assistant/src/agent/feature.ts"), "utf8");
        if (!content.includes("// reviewed")) {
          return completedReview(app.db, proposal, "请补齐评审标注与边界处理", [{
              id: "B1",
              severity: "blocker",
              file: "assistant/src/agent/feature.ts",
              issue: "feature.ts 缺少 // reviewed 边界处理",
              evidence: "missing // reviewed",
            }]);
        }
        return completedReview(app.db, proposal, "修订后验证与评审全部通过");
      },
    });
    apps.push(app);

    const res = await app.autoEvolutionRunner.processDreamReport(makeDreamReport("repair_and_revise"));
    expect(res.processed).toBe(true);
    const prop = app.selfEvolution.listProposals()[0]!;
    expect(prop.status).toBe("awaiting_approval");
    expect(verifyAttempt).toBe(3); // initial fail -> repair pass -> post-review pass
    expect(reviewAttempt).toBe(2); // changes_requested -> approved
    expect(seenFeedbacks).toHaveLength(3);
    expect(seenFeedbacks[0]).toBeUndefined();
    expect(seenFeedbacks[1]?.kind).toBe("verify_failed");
    expect(seenFeedbacks[1]?.details).toContain("BROKEN_TYPE");
    expect(seenFeedbacks[2]?.kind).toBe("review_changes_requested");
    expect(seenFeedbacks[2]?.details).toContain("// reviewed");
  });

  test("rejectProposal preserves secret-redacted recovery.patch for path-fence-valid changes before cleaning worktree", () => {
    const repo = createRepo();
    const dataDir = tempDir("alcor-evo-recovery-");
    const cfg = { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR };
    const app = bootstrapAssistant(cfg, {
      repoRoot: repo,
      disableBackgroundTimers: true,
      disableHttpServer: true,
      pimBackend: new InMemoryPimBackend(),
      secretStore: new LocalFileSecretStore(dataDir),
    });
    apps.push(app);

    const draft = app.selfEvolution.createProposal({
      title: "Preserve recovery patch",
      summary: "Save work before cleanup",
      rationale: "Never lose finished edits",
      evidenceRefs: ["trace:rec_1"],
      implementerAgentId: "agy",
      reviewerAgentId: "codex",
    });
    const prepared = app.selfEvolution.prepareWorktree(draft.id);
    fs.writeFileSync(path.join(prepared.worktreePath!, "assistant/src/agent/feature.ts"), "export const v = 99;\n");
    fs.writeFileSync(
      path.join(prepared.worktreePath!, "assistant/src/agent/recovered_new.ts"),
      "export const hint = 'sk-proj-supersecretkey1234567890abcdef';\n",
    );
    // Forbidden file MUST NOT appear in recovery.patch!
    fs.writeFileSync(path.join(prepared.worktreePath!, "assistant/src/kernel/db.ts"), "export const FORBIDDEN_CANARY = 1;\n");

    const rejected = app.selfEvolution.rejectProposal(draft.id, "Simulated timeout after edits");
    expect(rejected.status).toBe("rejected");
    expect(rejected.recoveryPatchPath).toBeTruthy();
    expect(fs.existsSync(rejected.recoveryPatchPath!)).toBe(true);
    expect(fs.existsSync(prepared.worktreePath!)).toBe(false);

    const patchContent = fs.readFileSync(rejected.recoveryPatchPath!, "utf8");
    expect(patchContent).toContain("assistant/src/agent/feature.ts");
    expect(patchContent).toContain("assistant/src/agent/recovered_new.ts");
    expect(patchContent).not.toContain("sk-proj-supersecretkey1234567890abcdef");
    expect(patchContent).not.toContain("FORBIDDEN_CANARY");
  });

  test("parseStrictReviewReport accepts only strict versioned JSON without verdict and rejects prose/fenced wrappers", () => {
    const pure = parseStrictReviewReport('{"version":1,"summary":"LGTM","findings":[]}', { requireFile: true });
    expect(pure).toEqual({ ok: true, report: { version: 1, summary: "LGTM", findings: [] } });

    const withProseAndFence = parseStrictReviewReport(
      '已完成只读评审，未发现红线或回归问题。\n\n```json\n{"version":1,"summary":"通过评审","findings":[]}\n```\n祝好。',
      { requireFile: true },
    );
    expect(withProseAndFence.ok).toBe(false);

    const withProseRawJson = parseStrictReviewReport(
      '评审结论如下：{"version":1,"summary":"需补测试","findings":[]}',
      { requireFile: true },
    );
    expect(withProseRawJson.ok).toBe(false);

    const withVerdictField = parseStrictReviewReport(
      '{"version":1,"verdict":"approved","summary":"bad","findings":[]}',
      { requireFile: true },
    );
    expect(withVerdictField.ok).toBe(false);

    const broken = parseStrictReviewReport("评审失败，没有任何结构化内容", { requireFile: true });
    expect(broken.ok).toBe(false);
  });

  test("AutoEvolutionRunner defaults to maxReviewRevisions=2 and passes round & previousFindings to re-review", async () => {
    const repo = createRepo();
    const dataDir = tempDir("alcor-evo-2rounds-");
    const cfg = { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR };

    const seenReviewContexts: Array<{ round: number; maxRevisions: number; previousFindings?: string[] } | undefined> = [];
    let reviewCalls = 0;

    const app: BootstrappedAssistant<any> = bootstrapAssistant(cfg, {
      repoRoot: repo,
      disableBackgroundTimers: true,
      disableHttpServer: true,
      pimBackend: new InMemoryPimBackend(),
      secretStore: new LocalFileSecretStore(dataDir),
      selfEvolutionVerifyRunner: async () => ({ ok: true, exitCode: 0, output: "ok", durationMs: 2 }),
      autoEvolutionSelectAgentPair: () => ({ implementerAgentId: "agy", reviewerAgentId: "codex" }),
      autoEvolutionImplementerRunner: async (_proposal, worktreePath, options) => {
        const round = options?.feedback?.round ?? 0;
        fs.writeFileSync(path.join(worktreePath, "assistant/src/agent/feature.ts"), `export const v = ${round + 10};\n`);
        return { ok: true, summary: `round ${round}` };
      },
      autoEvolutionReviewerRunner: async (proposal, _wt, options) => {
        reviewCalls += 1;
        seenReviewContexts.push(options?.reviewContext);
        if (reviewCalls === 1) {
          return completedReview(app.db, proposal, "第1轮待修", [{ id: "B1", severity: "blocker", file: "assistant/src/agent/feature.ts", issue: "fix_issue_1", evidence: "round 1" }]);
        }
        if (reviewCalls === 2) {
          return completedReview(app.db, proposal, "第2轮边界待修", [{ id: "B2", severity: "blocker", file: "assistant/src/agent/feature.ts", issue: "fix_edge_2", evidence: "round 2" }]);
        }
        return completedReview(app.db, proposal, "第3轮复审全部收敛通过");
      },
    });
    apps.push(app);

    const res = await app.autoEvolutionRunner.processDreamReport(makeDreamReport("two_revision_rounds"));
    expect(res.processed).toBe(true);
    const prop = app.selfEvolution.listProposals()[0]!;
    expect(prop.status).toBe("awaiting_approval");
    expect(reviewCalls).toBe(3);
    expect(seenReviewContexts).toHaveLength(3);
    expect(seenReviewContexts[0]).toEqual({ round: 1, maxRevisions: 2 });
    expect(seenReviewContexts[1]?.round).toBe(2);
    expect(seenReviewContexts[1]?.maxRevisions).toBe(2);
    expect(seenReviewContexts[1]?.previousFindings?.[0]).toContain("fix_issue_1");
    expect(seenReviewContexts[2]?.round).toBe(3);
    expect(seenReviewContexts[2]?.maxRevisions).toBe(2);
    expect(seenReviewContexts[2]?.previousFindings?.[0]).toContain("fix_edge_2");
  });

  test("rejectProposal auto-cancels lingering paused work sessions bound to the cleaned evolution worktree, startup reconciles deleted ones, and missing worktree gives clear Chinese error", async () => {
    const repo = createRepo();
    const dataDir = tempDir("alcor-evo-zombie-wt-");
    const cfg = { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR };
    const app = bootstrapAssistant(cfg, {
      repoRoot: repo,
      disableBackgroundTimers: true,
      disableHttpServer: true,
      pimBackend: new InMemoryPimBackend(),
      secretStore: new LocalFileSecretStore(dataDir),
    });
    apps.push(app);

    const draft = app.selfEvolution.createProposal({
      title: "Zombie paused task cleanup",
      summary: "Cancel bound work sessions when worktree is removed",
      rationale: "Avoid dead resume clicks",
      evidenceRefs: ["trace:zombie_1"],
      implementerAgentId: "agy",
      reviewerAgentId: "codex",
    });
    const prepared = app.selfEvolution.prepareWorktree(draft.id);
    const wtPath = prepared.worktreePath!;

    // Seed a paused work session bound to that evolution worktree
    const boundWork = app.db.createSession({
      kind: "work",
      channel: "work",
      title: "实现自进化提案：Zombie paused task cleanup",
      dataClass: "personal",
      taskSpecJson: JSON.stringify({
        goal: "implement",
        profile: "coding",
        executor: "agy",
        acpAgentId: "agy",
        cwd: wtPath,
        worktreePath: wtPath,
        pauseReason: "denied",
        lastOutcome: { kind: "blocked", reason: "permission_denied", detail: "denied", approvalId: "approval_1" },
      }),
    });
    app.db.updateSessionStatus(boundWork.id, "paused");

    // Rejecting proposal cleans worktree AND automatically cancels the bound paused work session!
    app.selfEvolution.rejectProposal(draft.id, "timeout");
    expect(fs.existsSync(wtPath)).toBe(false);
    expect(app.db.getSession(boundWork.id)?.status).toBe("cancelled");

    // Startup reconciliation also auto-cancels pre-existing zombie paused evolution work sessions whose worktree dir is already gone
    const deletedWt = path.join(dataDir, "evolution", "worktrees", "evo_deleted_legacy");
    const legacyZombie = app.db.createSession({
      kind: "work",
      channel: "work",
      title: "遗留僵尸任务",
      dataClass: "personal",
      taskSpecJson: JSON.stringify({
        goal: "legacy",
        cwd: deletedWt,
        worktreePath: deletedWt,
        pauseReason: "expired",
        lastOutcome: { kind: "blocked", reason: "approval_expired", detail: "expired", approvalId: "approval_2" },
      }),
    });
    app.db.updateSessionStatus(legacyZombie.id, "paused");
    const cleaned = app.workSessions.reconcileDeletedEvolutionWorktreeSessions(path.join(dataDir, "evolution", "worktrees"));
    expect(cleaned).toContain(legacyZombie.id);
    expect(app.db.getSession(legacyZombie.id)?.status).toBe("cancelled");

    const failed = app.db.createSession({
      kind: "work", channel: "work", title: "failed", dataClass: "personal",
      taskSpecJson: JSON.stringify({ goal: "failed", cwd: deletedWt, lastOutcome: { kind: "failed", reason: "crash", retryable: false } }),
    });
    app.db.updateSessionStatus(failed.id, "paused");
    expect(app.workSessions.cancelWorkSessionsForWorktree(deletedWt)).toEqual([failed.id]);
    for (const work of [boundWork, legacyZombie, failed]) {
      const after = app.workSessions.getWorkSessionDetail(work.id);
      expect(after.session.status).toBe("cancelled");
      expect(after.spec.lastOutcome).toEqual(JSON.parse(work.taskSpecJson!).lastOutcome);
      expect(app.db.listAuditEvents(50).find(e => e.eventType === "work.control_cancel" && e.sessionId === work.id)?.actor).toBe("system");
      expect(() => app.workSessions.controlWorkSession(work.id, "resume")).toThrow(/已取消/);
    }

    // Direct ACP execution against a missing explicit worktreePath surfaces clear Chinese error (never cryptic initialize failure)
    const acpRes = await app.acpExecutor.execute({
      workSession: { ...legacyZombie, status: "active" },
      prompt: "resume test",
      dataClass: "personal",
      agentId: "agy",
      cwd: deletedWt,
      worktreePath: deletedWt,
    });
    expect(acpRes.error).toContain("隔离工作树目录已不存在");
    expect(acpRes.error).toContain("重试");
  });
});
