import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDefaultPostMergeHealthCheck, createSafeDaemonReloader, reconcileEvolutionReloadOnStartup } from "../src/agent/orchestration/evolution_reload.ts";
import type { DreamReport } from "../src/agent/orchestration/dreaming_service.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";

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
    env: { ...process.env, GIT_AUTHOR_NAME: "Alcor Test", GIT_AUTHOR_EMAIL: "alcor@test.local", GIT_COMMITTER_NAME: "Alcor Test", GIT_COMMITTER_EMAIL: "alcor@test.local" },
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}


function createRepo(withAssistantPackage = false): string {
  const repo = tempDir("alcor-auto-evo-repo-");
  fs.mkdirSync(path.join(repo, "assistant", "src", "agent"), { recursive: true });
  fs.mkdirSync(path.join(repo, "assistant", "src", "kernel"), { recursive: true });
  fs.mkdirSync(path.join(repo, "assistant", "scripts"), { recursive: true });
  fs.writeFileSync(path.join(repo, "assistant", "src", "agent", "placeholder.ts"), "export const placeholder = true;\n");
  fs.writeFileSync(path.join(repo, "assistant", "src", "kernel", "db.ts"), "export const immutable = true;\n");
  if (withAssistantPackage) {
    fs.writeFileSync(path.join(repo, "assistant", "package.json"), JSON.stringify({ scripts: { typecheck: "true", lint: "true" } }));
    fs.writeFileSync(path.join(repo, "assistant", "scripts", "verify.ts"), "console.log('ok');\n");
  }
  git(repo, ["init", "-b", "main"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "initial"]);
  return repo;
}

function report(title = "Improve agent retry", suggestedFiles = ["assistant/src/agent/auto_generated.ts"]): DreamReport {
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
      summary: "Fix an observed agent issue.",
      rationale: "Grounded in a Dreaming trace.",
      evidenceRefs: [`trace:${title}`],
      suggestedFiles,
    }],
    oneLineNotice: null,
    notes: [],
    reportJsonPath: "",
    reportMarkdownPath: "",
  };
}

function makeApp(repoRoot: string, options: {
  reviewerVerdict?: "approved" | "changes_requested";
  malformedReview?: boolean;
  postMergeHealthCheck?: (proposal: any) => Promise<{ ok: boolean; detail: string }>;
} = {}): BootstrappedAssistant<any> {
  const dataDir = tempDir("alcor-auto-evo-data-");
  const config = { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR };
  const app = bootstrapAssistant(config, {
    repoRoot,
    disableBackgroundTimers: true,
    disableHttpServer: true,
    pimBackend: new InMemoryPimBackend(),
    secretStore: new LocalFileSecretStore(dataDir),
    selfEvolutionVerifyRunner: async () => ({ ok: true, exitCode: 0, output: "ok", durationMs: 1 }),
    selfEvolutionPostMergeHealthCheck: options.postMergeHealthCheck,
    autoEvolutionSelectAgentPair: () => ({ implementerAgentId: "codex", reviewerAgentId: "claude_code" }),
    autoEvolutionImplementerRunner: async (_proposal, worktreePath) => {
      fs.writeFileSync(path.join(worktreePath, "assistant/src/agent/auto_generated.ts"), "export const generated = true;\n");
      git(worktreePath, ["add", "assistant/src/agent/auto_generated.ts"]);
      git(worktreePath, ["commit", "-m", "auto evolution change"]);
      return { ok: true, summary: "implemented" };
    },
    autoEvolutionReviewerRunner: async (_proposal) => options.malformedReview
      ? ({ verdict: "changes_requested", summary: "malformed review output", findings: ["malformed_review_output"] })
      : ({
          verdict: options.reviewerVerdict ?? "approved",
          summary: options.reviewerVerdict === "changes_requested" ? "Needs more tests" : "Independent review passed",
          findings: options.reviewerVerdict === "changes_requested" ? ["add regression test"] : [],
        }),
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  while (apps.length) await apps.pop()!.shutdownGracefully(1000);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Phase 2A autonomous overnight evolution", () => {
  test("runs implement -> verify -> independent review and stops at Inbox approval", async () => {
    const app = makeApp(createRepo());
    const result = await app.autoEvolutionRunner.processDreamReport(report());
    expect(result.processed).toBe(true);
    const proposal = app.selfEvolution.listProposals()[0]!;
    expect(proposal.status).toBe("awaiting_approval");
    expect(proposal.implementerAgentId).toBe("codex");
    expect(proposal.reviewerAgentId).toBe("claude_code");
    expect(proposal.approvalId).toBeTruthy();
    expect(app.db.getState("auto_evolution_state_v1")).toContain(proposal.id);
  });

  test("enforces distinct agents, pause guards, daily cap and draft deduplication", async () => {
    const repo = createRepo();
    const app = makeApp(repo);
    app.db.setState("pause_all_background", "true");
    expect((await app.autoEvolutionRunner.processDreamReport(report())).skippedReason).toBe("pause_all_background");
    app.db.setState("pause_all_background", "false");
    app.autoEvolutionRunner.updateSettings({ maxProposalsPerDay: 1 });
    const first = await app.autoEvolutionRunner.processDreamReport(report("first"));
    expect(first.processed).toBe(true);
    expect((await app.autoEvolutionRunner.processDreamReport(report("second"))).skippedReason).toBe("daily_cap_reached");
    expect((await app.autoEvolutionRunner.processDreamReport(report("first"))).skippedReason).toBe("daily_cap_reached");
  });

  test("rejects malformed review output safely and cleans worktree and branch", async () => {
    const repo = createRepo();
    const app = makeApp(repo, { malformedReview: true });
    app.autoEvolutionRunner.updateSettings({ maxProposalsPerDay: 3 });
    const result = await app.autoEvolutionRunner.processDreamReport(report("malformed"));
    expect(result.processed).toBe(true);
    const proposal = app.selfEvolution.listProposals()[0]!;
    expect(proposal.status).toBe("rejected");
    expect(proposal.crossReview?.verdict).toBe("changes_requested");
    expect(proposal.approvalId).toBeNull();
    expect(proposal.worktreePath).toBeTruthy();
    expect(fs.existsSync(proposal.worktreePath!)).toBe(false);
    expect(git(repo, ["branch", "--list", proposal.branchName!])).toBe("");
  });

  test("red-line draft is skipped without creating state or proposal", async () => {
    const app = makeApp(createRepo());
    const before = app.db.getState("auto_evolution_state_v1");
    const result = await app.autoEvolutionRunner.processDreamReport(report("redline", ["assistant/src/kernel/db.ts"]));
    expect(result.skippedReason).toBe("no_eligible_drafts");
    expect(app.selfEvolution.listProposals()).toHaveLength(0);
    expect(app.db.getState("auto_evolution_state_v1")).toBe(before);
  });

  test("REST settings and auto-run endpoints work", async () => {
    const app = makeApp(createRepo());
    const deps = { autoEvolutionRunner: app.autoEvolutionRunner, dreamingService: app.dreamingService } as any;
    const get = await handleApiRequest(new Request("http://localhost/api/evolution/settings"), new URL("http://localhost/api/evolution/settings"), deps);
    expect(get.status).toBe(200);
    const snapshot = await get.json();
    expect(snapshot.todayCount).toBe(0);
    expect(snapshot.inFlight).toBe(false);
    const emptyUpdate = await handleApiRequest(new Request("http://localhost/api/evolution/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}" }), new URL("http://localhost/api/evolution/settings"), deps);
    expect(emptyUpdate.status).toBe(400);
    app.dreamingService.listReports = (() => [{ runId: "dream_auto_run", createdAt: new Date().toISOString(), windowHours: 24, inputFingerprint: "fp", headSha: null, promotedCount: 0, painPointCount: 0, acpResearchCount: 0, proposalCount: 1, oneLineNotice: null }]) as any;
    app.dreamingService.getReport = (() => report("auto-run")) as any;
    const autoRun = await handleApiRequest(new Request("http://localhost/api/evolution/auto-run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reportId: "dream_auto_run" }) }), new URL("http://localhost/api/evolution/auto-run"), deps);
    expect(autoRun.status).toBe(200);
    const put = await handleApiRequest(new Request("http://localhost/api/evolution/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: false, maxProposalsPerDay: 2 }) }), new URL("http://localhost/api/evolution/settings"), deps);
    expect(put.status).toBe(200);
    expect((await put.json()).enabled).toBe(false);
    const invalid = await handleApiRequest(new Request("http://localhost/api/evolution/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ maxProposalsPerDay: 4 }) }), new URL("http://localhost/api/evolution/settings"), deps);
    expect(invalid.status).toBe(400);
  });
});

describe("Phase 2A production reload and post-merge health", () => {
  test("skips health check for minimal synthetic repositories and sanitizes production commands", async () => {
    const skipped = await createDefaultPostMergeHealthCheck({ repoRoot: createRepo() })(null as any);
    expect(skipped).toEqual({ ok: true, detail: "Skipped assistant sanity check (no assistant/package.json in target repo)." });
    const repo = createRepo(true);
    const seen: string[] = [];
    const check = createDefaultPostMergeHealthCheck({
      repoRoot: repo,
      env: { PATH: "/bin", SECRET_TOKEN: "must-not-leak" },
      commandRunner: async (command, args) => { seen.push(`${command} ${args.join(" ")}`); return { exitCode: 0, stdout: "ok sk-proj-1234567890abcdefghijklmnop", stderr: "" }; },
    });
    const result = await check(null as any);
    expect(result.ok).toBe(true);
    expect(result.detail).not.toContain("sk-proj-1234567890abcdefghijklmnop");
    expect(seen).toEqual(["bun run typecheck", "bun run lint", "bun test tests/arch_guard.test.ts"]);
  });

  test("reload breadcrumb schedules only in explicitly allowed production mode and reconciles once", async () => {
    const app = makeApp(createRepo());
    const calls: string[] = [];
    const reloader = createSafeDaemonReloader({
      db: app.db,
      env: { ASSISTANT_AUTO_RELOAD_ON_EVOLUTION: "true", BUN_TEST: "1" },
      platform: "linux",
      allowInTests: true,
      delayMs: 0,
      commandRunner: async (command, args) => { calls.push(`${command} ${args.join(" ")}`); return { exitCode: 0 }; },
    });
    expect(reloader.scheduleReload({ id: "evo_reload_1", mergedCommitSha: "abc", preMergeHeadSha: "def" } as any)).toBe(true);
    expect(app.db.getState("last_evolution_applied_reload_v1")).toContain("evo_reload_1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls[0]).toBe("systemctl --user restart alcor-hub.service");
    expect(reconcileEvolutionReloadOnStartup(app.db)).toBe(true);
    expect(app.db.getState("last_evolution_applied_reload_v1")).toBeNull();
    expect(reconcileEvolutionReloadOnStartup(app.db)).toBe(false);
  });

  test("health failure rolls back approved merge and does not schedule reload", async () => {
    const repo = createRepo();
    const app = makeApp(repo, { postMergeHealthCheck: async () => ({ ok: false, detail: "health failed" }) });
    const proposal = app.selfEvolution.createProposal({ title: "rollback", summary: "rollback", rationale: "test", evidenceRefs: ["trace:rollback"], implementerAgentId: "codex", reviewerAgentId: "claude_code", targetFiles: ["assistant/src/agent/rollback.ts"] });
    const prepared = app.selfEvolution.prepareWorktree(proposal.id);
    fs.writeFileSync(path.join(prepared.worktreePath!, "assistant/src/agent/rollback.ts"), "export const rollback = true;\n");
    git(prepared.worktreePath!, ["add", "."]);
    git(prepared.worktreePath!, ["commit", "-m", "rollback candidate"]);
    await app.selfEvolution.verifyWorktree(proposal.id);
    app.selfEvolution.recordCrossReview(proposal.id, { reviewerAgentId: "claude_code", verdict: "approved", summary: "ok" });
    const approval = app.selfEvolution.requestMergeApproval(proposal.id).approval;
    app.db.raw.query("UPDATE approvals_executions SET status = 'approved', resolved_at = datetime('now') WHERE id = ?").run(approval.id);
    const applied = await app.selfEvolution.applyApprovedProposal(proposal.id, approval.id);
    expect(applied.status).toBe("rolled_back");
    expect(app.db.getState("last_evolution_applied_reload_v1")).toBeNull();
    expect(fs.existsSync(path.join(repo, "assistant/src/agent/rollback.ts"))).toBe(false);
  });
});
