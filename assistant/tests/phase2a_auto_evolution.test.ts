import { completedReview } from "./fixtures/evolution_review.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeWorkSessionNonCompletedReason } from "../src/agent/orchestration/auto_evolution_runner.ts";
import { createDefaultPostMergeHealthCheck, createSafeDaemonReloader, reconcileEvolutionReloadOnStartup } from "../src/agent/orchestration/evolution_reload.ts";
import { AcpExecutor } from "../src/agent/orchestration/executors/acp_executor.ts";
import { createDefaultAcpAgentProfile, DEFAULT_ACP_TIMEOUT_SEC } from "../src/agent/orchestration/executors/acp_registry.ts";
import { createSelfEvolutionTool, SelfEvolutionService } from "../src/agent/orchestration/self_evolution_service.ts";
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
  onImplement?: () => void;
} = {}): BootstrappedAssistant<any> {
  const dataDir = tempDir("alcor-auto-evo-data-");
  const config = { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR };
  const app: BootstrappedAssistant<any> = bootstrapAssistant(config, {
    repoRoot,
    disableBackgroundTimers: true,
    disableHttpServer: true,
    pimBackend: new InMemoryPimBackend(),
    secretStore: new LocalFileSecretStore(dataDir),
    selfEvolutionVerifyRunner: async () => ({ ok: true, exitCode: 0, output: "ok", durationMs: 1 }),
    selfEvolutionPostMergeHealthCheck: options.postMergeHealthCheck,
    autoEvolutionSelectAgentPair: () => ({ implementerAgentId: "codex", reviewerAgentId: "claude_code" }),
    autoEvolutionImplementerRunner: async (_proposal, worktreePath) => {
      options.onImplement?.();
      fs.writeFileSync(path.join(worktreePath, "assistant/src/agent/auto_generated.ts"), "export const generated = true;\n");
      git(worktreePath, ["add", "assistant/src/agent/auto_generated.ts"]);
      git(worktreePath, ["commit", "-m", "auto evolution change"]);
      return { ok: true, summary: "implemented" };
    },
    autoEvolutionReviewerRunner: async (proposal) => options.malformedReview
      ? ({ ok: false, verdict: "changes_requested", summary: "malformed review output", findings: ["malformed_review_output"], protocolError: true })
      : completedReview(app.db, proposal, options.reviewerVerdict === "changes_requested" ? "Needs more tests" : "Independent review passed", options.reviewerVerdict === "changes_requested"
            ? [{ id: "B1", severity: "blocker" as const, file: "assistant/src/agent/auto_generated.ts", issue: "add regression test", evidence: "missing test coverage" }]
            : []),
  });
  apps.push(app);
  return app;
}

function enableDirectRoster(app: BootstrappedAssistant<any>): void {
  app.acpCapabilityStore.getRosterSnapshot = (() => ({
    generatedAt: new Date().toISOString(), defaultNodeId: "local", defaultAgentId: "codex", codingExecutor: "acp",
    readyCount: 2, needsResearchAgents: [],
    entries: [
      { agentId: "codex", nodeId: "local", ready: true, enabled: true, roleTag: "coding", stats: { totalRuns: 0, completedRuns: 0, failedRuns: 0, pausedRuns: 0, reworkCount: 0, avgDurationMs: 0, byTaskKind: {}, lastRunAt: null } },
      { agentId: "claude_code", nodeId: "local", ready: true, enabled: true, roleTag: "review", stats: { totalRuns: 0, completedRuns: 0, failedRuns: 0, pausedRuns: 0, reworkCount: 0, avgDurationMs: 0, byTaskKind: {}, lastRunAt: null } },
    ],
  })) as any;
}

afterEach(async () => {
  while (apps.length) await apps.pop()!.shutdownGracefully(1000);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Phase 2A autonomous overnight evolution", () => {
  test("direct self-evolution run starts without blocking, defaults evidence, normalizes agents, ignores nightly caps, and reaches Inbox approval", async () => {
    const app = makeApp(createRepo());
    enableDirectRoster(app);
    app.autoEvolutionRunner.updateSettings({ enabled: false, maxProposalsPerDay: 1 });
    const today = new Date().toISOString().slice(0, 10);
    const current = JSON.parse(app.db.getState("auto_evolution_state_v1") ?? "{}");
    current.dailyCounts = { [today]: 1 };
    app.db.setState("auto_evolution_state_v1", JSON.stringify(current));
    const session = app.db.getOrCreatePrimaryBotSession();
    const started = app.autoEvolutionRunner.startDirectProposal({
      title: "Direct run",
      summary: "Run a direct proposal",
      rationale: "User requested a backend change",
      implementerAgentId: "Codex",
      sessionId: session.id,
    });
    expect(started.started).toBe(true);
    expect(started.message).toContain("Inbox");
    const proposal = started.proposal!;
    expect(proposal.implementerAgentId).toBe("codex");
    expect(proposal.reviewerAgentId).toBe("claude_code");
    expect(proposal.evidenceRefs).toContain(`user_request:${session.id}`);
    await started.completion;
    expect(app.selfEvolution.getProposal(proposal.id)?.status).toBe("awaiting_approval");
    const state = JSON.parse(app.db.getState("auto_evolution_state_v1")!);
    expect(state.dailyCounts[today]).toBe(1);
  });

  test("direct run rejects red-line paths, concurrent runs, insufficient/same ACPs, and forbidden fallback", async () => {
    const app = makeApp(createRepo());
    enableDirectRoster(app);
    const session = app.db.getOrCreatePrimaryBotSession();
    const blocked = app.autoEvolutionRunner.startDirectProposal({ title: "Fence", summary: "Fence", rationale: "Fence", targetFiles: ["assistant/src/kernel/db.ts"], sessionId: session.id });
    expect(blocked.started).toBe(false);
    expect(blocked.skippedReason).toBe("path_fence_violation");
    expect(app.selfEvolution.listProposals()).toHaveLength(0);

    const sameAgent = app.autoEvolutionRunner.startDirectProposal({
      title: "Same agent", summary: "Same", rationale: "Same",
      implementerAgentId: "codex", reviewerAgentId: "CODEX", sessionId: session.id,
    });
    expect(sameAgent.started).toBe(false);
    expect(sameAgent.skippedReason).toBe("insufficient_distinct_agents");

    const direct = app.autoEvolutionRunner.startDirectProposal({ title: "One", summary: "One", rationale: "One", sessionId: session.id });
    expect(direct.started).toBe(true);
    const second = app.autoEvolutionRunner.startDirectProposal({ title: "Two", summary: "Two", rationale: "Two", sessionId: session.id });
    expect(second.skippedReason).toBe("in_flight");
    await direct.completion;

    // Only 1 ready local agent -> insufficient_distinct_agents with zero new proposal writes
    const countBefore = app.selfEvolution.listProposals().length;
    app.acpCapabilityStore.getRosterSnapshot = (() => ({
      generatedAt: new Date().toISOString(), defaultNodeId: "local", defaultAgentId: "codex", codingExecutor: "acp",
      readyCount: 1, needsResearchAgents: [],
      entries: [
        { agentId: "codex", nodeId: "local", ready: true, enabled: true, roleTag: "coding", stats: { totalRuns: 0, completedRuns: 0, failedRuns: 0, pausedRuns: 0, reworkCount: 0, avgDurationMs: 0, byTaskKind: {}, lastRunAt: null } },
      ],
    })) as any;
    const singleAgent = app.autoEvolutionRunner.startDirectProposal({ title: "Only one", summary: "One", rationale: "One", sessionId: session.id });
    expect(singleAgent.started).toBe(false);
    expect(singleAgent.skippedReason).toBe("insufficient_distinct_agents");
    expect(app.selfEvolution.listProposals().length).toBe(countBefore);

    await expect(app.toolGateway.invoke("self_evolution_manage", { action: "run", title: "Bad", summary: "Bad", rationale: "Bad", allowSameAgentFallback: false }, { sessionId: session.id, channel: "native", contextDataClasses: ["personal"] })).resolves.toMatchObject({ execution: { status: "failed" } });
  });

  test("self_evolution_manage run works via ToolGateway and returns immediately while background pipeline reaches Inbox", async () => {
    const app = makeApp(createRepo());
    enableDirectRoster(app);
    const session = app.db.getOrCreatePrimaryBotSession();
    const invoked = await app.toolGateway.invoke(
      "self_evolution_manage",
      { action: "run", title: "Gateway direct", summary: "Gateway direct", rationale: "User requested directly in chat" },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(invoked.execution.status).toBe("completed");
    const out = invoked.execution.result as { started: boolean; proposal?: { id: string }; message?: string };
    expect(out.started).toBe(true);
    expect(out.proposal?.id).toBeTruthy();
    expect(out.message).toContain("Inbox");

    // Wait deterministically for inFlight pipeline to settle
    while (app.autoEvolutionRunner.getSettingsSnapshot().inFlight) {
      await Bun.sleep(10);
    }
    expect(app.selfEvolution.getProposal(out.proposal!.id)?.status).toBe("awaiting_approval");

    let captured: any = null;
    const tool = createSelfEvolutionTool(app.selfEvolution, {
      startDirectProposal: (input) => {
        captured = input;
        return { started: true, message: "started", completion: Promise.resolve({ started: true }) };
      },
    });
    const result = await tool.execute({ action: "run", title: "Tool direct", summary: "Tool direct", rationale: "Tool direct" }, { sessionId: session.id, idempotencyKey: "direct-tool" });
    expect((result.output as { started: boolean }).started).toBe(true);
    expect(captured.evidenceRefs).toEqual([`user_request:${session.id}`]);
    expect(captured.sessionId).toBe(session.id);
  });

  test("existing draft auto-run REST endpoint returns 202 by default, 200 when awaited, and rejects non-draft or missing proposals", async () => {
    const app = makeApp(createRepo());
    enableDirectRoster(app);
    const session = app.db.getOrCreatePrimaryBotSession();
    const deps = { db: app.db, selfEvolution: app.selfEvolution, autoEvolutionRunner: app.autoEvolutionRunner } as any;

    const draftAsync = app.selfEvolution.createProposal({ title: "REST async", summary: "REST async", rationale: "REST async", evidenceRefs: ["trace:rest_async"], sessionId: session.id });
    const res202 = await handleApiRequest(new Request(`http://localhost/api/evolution/proposals/${draftAsync.id}/auto-run`, { method: "POST" }), new URL(`http://localhost/api/evolution/proposals/${draftAsync.id}/auto-run`), deps);
    expect(res202.status).toBe(202);
    while (app.autoEvolutionRunner.getSettingsSnapshot().inFlight) {
      await Bun.sleep(10);
    }
    expect(app.selfEvolution.getProposal(draftAsync.id)?.status).toBe("awaiting_approval");

    // Non-draft proposal must be rejected with 400
    const nonDraft = await handleApiRequest(new Request(`http://localhost/api/evolution/proposals/${draftAsync.id}/auto-run`, { method: "POST" }), new URL(`http://localhost/api/evolution/proposals/${draftAsync.id}/auto-run`), deps);
    expect(nonDraft.status).toBe(400);

    const draftSync = app.selfEvolution.createProposal({ title: "REST sync", summary: "REST sync", rationale: "REST sync", evidenceRefs: ["trace:rest_sync"], sessionId: session.id });
    const res200 = await handleApiRequest(new Request(`http://localhost/api/evolution/proposals/${draftSync.id}/auto-run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ awaitCompletion: true }) }), new URL(`http://localhost/api/evolution/proposals/${draftSync.id}/auto-run`), deps);
    expect(res200.status).toBe(200);
    expect(app.selfEvolution.getProposal(draftSync.id)?.status).toBe("awaiting_approval");

    const missing = await handleApiRequest(new Request("http://localhost/api/evolution/proposals/evo_missing/auto-run", { method: "POST" }), new URL("http://localhost/api/evolution/proposals/evo_missing/auto-run"), deps);
    expect(missing.status).toBe(404);
  });

  test("work_session spawn with evolutionProposalId binds managed evo worktree, pins local node, and rejects invalid/unprepared/remote targets", async () => {
    const app = makeApp(createRepo());
    const session = app.db.getOrCreatePrimaryBotSession();
    const draft = app.selfEvolution.createProposal({
      title: "Manual evo worktree",
      summary: "Bind worktree cleanly",
      rationale: "Avoid nested worktrees",
      evidenceRefs: ["trace:manual_wt"],
      implementerAgentId: "codex",
      sessionId: session.id,
    });

    // Draft (not yet prepared) must be rejected
    const unprepared = await app.toolGateway.invoke(
      "work_session",
      { action: "spawn", title: "Edit evo", goal: "Edit", profile: "coding", evolutionProposalId: draft.id },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(unprepared.execution.status).toBe("failed");

    // Prepare worktree -> binding succeeds and sets taskSpec.worktreePath + cwd to managed evo worktree
    const prepared = app.selfEvolution.prepareWorktree(draft.id);
    const remoteAttempt = await app.toolGateway.invoke(
      "work_session",
      { action: "spawn", title: "Remote evo", goal: "Edit", profile: "coding", evolutionProposalId: draft.id, nodeId: "mac-studio", nodePolicy: "pinned_node" },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(remoteAttempt.execution.status).toBe("failed");

    const bound = await app.toolGateway.invoke(
      "work_session",
      { action: "spawn", title: "Edit evo", goal: "Edit", profile: "coding", evolutionProposalId: draft.id },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(bound.execution.status).toBe("completed");
    const workSessionId = (bound.execution.result as { workSessionId: string }).workSessionId;
    const detail = app.workSessions.getWorkSessionDetail(workSessionId);
    const taskSpec = JSON.parse(detail.session.taskSpecJson ?? "{}") as { cwd?: string; worktreePath?: string; nodeId?: string; nodePolicy?: string };
    expect(taskSpec.worktreePath).toBe(path.resolve(prepared.worktreePath!));
    expect(taskSpec.cwd).toBe(path.resolve(prepared.worktreePath!));
    expect(taskSpec.nodeId).toBe("local");
    expect(taskSpec.nodePolicy).toBe("local");
  });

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

  test("parks malformed review output safely in needs_attention after protocol retry, preserving branch/worktree until rejected", async () => {
    const repo = createRepo();
    const app = makeApp(repo, { malformedReview: true });
    app.autoEvolutionRunner.updateSettings({ maxProposalsPerDay: 3 });
    const result = await app.autoEvolutionRunner.processDreamReport(report("malformed"));
    expect(result.processed).toBe(true);
    const proposal = app.selfEvolution.listProposals()[0]!;
    expect(proposal.status).toBe("needs_attention");
    expect(proposal.attentionCode).toBe("review_protocol_error");
    expect(proposal.approvalId).toBeNull();
    expect(proposal.worktreePath).toBeTruthy();
    // Phase 2 preserves verified worktree & branch on protocol error rather than destroying work!
    expect(fs.existsSync(proposal.worktreePath!)).toBe(true);
    expect(git(repo, ["branch", "--list", proposal.branchName!])).toContain(proposal.branchName!);
    // Explicit human rejection cleans up worktree and branch cleanly.
    const discarded = app.selfEvolution.rejectProposal(proposal.id, "human discard", { actor: "user" });
    expect(discarded.status).toBe("rejected");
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
    const verified = await app.selfEvolution.verifyWorktree(proposal.id);
    app.selfEvolution.recordCrossReview(proposal.id, completedReview(app.db, verified, "ok", [], "claude_code"));
    const approval = app.selfEvolution.requestMergeApproval(proposal.id).approval;
    app.db.raw.query("UPDATE approvals_executions SET status = 'approved', resolved_at = datetime('now') WHERE id = ?").run(approval.id);
    const applied = await app.selfEvolution.applyApprovedProposal(proposal.id, approval.id);
    expect(applied.status).toBe("rolled_back");
    expect(app.db.getState("last_evolution_applied_reload_v1")).toBeNull();
    expect(fs.existsSync(path.join(repo, "assistant/src/agent/rollback.ts"))).toBe(false);
  });

  test("approval with applyNow=true persists apply_blocked on dirty main, returns applyPath, blocks /retry re-dispatch, and recovers via safe /apply", async () => {
    const repo = createRepo();
    let implementCalls = 0;
    const app = makeApp(repo, { onImplement: () => { implementCalls += 1; } });
    enableDirectRoster(app);
    const session = app.db.getOrCreatePrimaryBotSession();
    const deps = {
      db: app.db,
      toolGateway: app.toolGateway,
      runtime: app.runtime,
      workSessions: app.workSessions,
      selfEvolution: app.selfEvolution,
      autoEvolutionRunner: app.autoEvolutionRunner,
      traceStore: app.traceStore,
    } as any;

    const started = app.autoEvolutionRunner.startDirectProposal({
      title: "Approve applyNow dirty main recovery",
      summary: "Persist apply_blocked and reuse applyPath",
      rationale: "Trace recorded approved with dirty_main_working_tree",
      sessionId: session.id,
    });
    expect(started.started).toBe(true);
    await started.completion;
    expect(implementCalls).toBe(1);

    const awaiting = app.selfEvolution.getProposal(started.proposal!.id)!;
    expect(awaiting.status).toBe("awaiting_approval");
    const approvalId = awaiting.approvalId!;
    const expectedApplyPath = `/api/evolution/proposals/${encodeURIComponent(awaiting.id)}/apply`;

    // Dirty a tracked file in main repo before approving with applyNow=true.
    fs.writeFileSync(path.join(repo, "assistant/src/agent/placeholder.ts"), "export const placeholder = false;\n");

    const approveUrl = `http://localhost/api/approvals/${encodeURIComponent(approvalId)}/resolve`;
    const approveRes = await handleApiRequest(
      new Request(approveUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve", applyNow: true }),
      }),
      new URL(approveUrl),
      deps,
    );
    expect(approveRes.status).toBe(400);
    const approveBody = await approveRes.json() as any;
    expect(approveBody.approval.status).toBe("approved");
    expect(approveBody.applied).toBe(false);
    expect(approveBody.retryable).toBe(true);
    expect(approveBody.applyPath).toBe(expectedApplyPath);
    expect(approveBody.applyBlock).toMatchObject({ code: "dirty_main_working_tree", retryable: true });
    expect(approveBody.proposal).toMatchObject({
      id: awaiting.id,
      status: "apply_blocked",
      requiresManualIntervention: true,
      applyBlock: { code: "dirty_main_working_tree", retryable: true },
    });

    // Listing by status=apply_blocked surfaces the persisted proposal.
    const listUrl = "http://localhost/api/evolution/proposals?status=apply_blocked";
    const listRes = await handleApiRequest(new Request(listUrl, { method: "GET" }), new URL(listUrl), deps);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    expect(listBody.proposals.map((p: any) => p.id)).toContain(awaiting.id);

    // Duplicate approve returns 409 and still exposes recovery applyPath without re-approving.
    const dupRes = await handleApiRequest(
      new Request(approveUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve", applyNow: true }),
      }),
      new URL(approveUrl),
      deps,
    );
    expect(dupRes.status).toBe(409);
    const dupBody = await dupRes.json() as any;
    expect(dupBody.applyPath).toBe(expectedApplyPath);
    expect(dupBody.proposal.status).toBe("apply_blocked");

    // Calling /retry must NOT re-dispatch an implementation task and points back to applyPath.
    const retryUrl = `http://localhost/api/evolution/proposals/${encodeURIComponent(awaiting.id)}/retry`;
    const retryRes = await handleApiRequest(new Request(retryUrl, { method: "POST" }), new URL(retryUrl), deps);
    expect(retryRes.status).toBe(400);
    const retryBody = await retryRes.json() as any;
    expect(retryBody).toMatchObject({
      started: false,
      skippedReason: "invalid_proposal_state",
      retryable: true,
      applyPath: expectedApplyPath,
    });
    expect(implementCalls).toBe(1);

    // Retrying applyPath while main is still dirty stays apply_blocked and returns structured block info.
    const applyUrl = `http://localhost${expectedApplyPath}`;
    const stillDirtyRes = await handleApiRequest(new Request(applyUrl, { method: "POST" }), new URL(applyUrl), deps);
    expect(stillDirtyRes.status).toBe(400);
    const stillDirtyBody = await stillDirtyRes.json() as any;
    expect(stillDirtyBody).toMatchObject({
      applied: false,
      retryable: true,
      applyPath: expectedApplyPath,
      applyBlock: { code: "dirty_main_working_tree", retryable: true },
    });

    // Clean main working tree and retry via applyPath -> succeeds without re-running implementer!
    git(repo, ["checkout", "--", "assistant/src/agent/placeholder.ts"]);
    const recoveredRes = await handleApiRequest(new Request(applyUrl, { method: "POST" }), new URL(applyUrl), deps);
    expect(recoveredRes.status).toBe(200);
    const recoveredBody = await recoveredRes.json() as any;
    expect(recoveredBody.proposal).toMatchObject({
      id: awaiting.id,
      status: "applied",
      applyBlock: null,
      failureReason: null,
      requiresManualIntervention: false,
    });
    expect(fs.existsSync(path.join(repo, "assistant/src/agent/auto_generated.ts"))).toBe(true);
    expect(implementCalls).toBe(1);
  });

  test("F1/F2/F5 routes: first applyNow gate failure persists non-retryable apply_blocked across restart, blocks /apply & /retry, and redacts dynamic secrets", async () => {
    const postApi = (url: string, deps: any, body?: unknown) => handleApiRequest(
      new Request(url, { method: "POST", ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) }),
      new URL(url), deps,
    );
    const makeDeps = (app: BootstrappedAssistant<any>, selfEvolution = app.selfEvolution) => ({
      db: app.db, toolGateway: app.toolGateway, runtime: app.runtime, workSessions: app.workSessions,
      selfEvolution, autoEvolutionRunner: app.autoEvolutionRunner, traceStore: app.traceStore,
    }) as any;

    // 1. F1 + F2 on routes: first applyNow=true cross-review gate failure persists non-retryable apply_blocked across restart.
    const repo1 = createRepo();
    const app1 = makeApp(repo1);
    enableDirectRoster(app1);
    const deps1 = makeDeps(app1);
    const started1 = app1.autoEvolutionRunner.startDirectProposal({
      title: "Route F1/F2 applyNow block", summary: "Invalidate review before first applyNow", rationale: "F1/F2 route regression",
      sessionId: app1.db.getOrCreatePrimaryBotSession().id,
    });
    await started1.completion;
    const awaiting1 = app1.selfEvolution.getProposal(started1.proposal!.id)!;
    const headBefore1 = git(repo1, ["rev-parse", "HEAD"]);
    const revSessId = awaiting1.crossReview!.workSessionId!;
    const tampered = JSON.parse(app1.db.getSession(revSessId)!.taskSpecJson!);
    tampered.lastFinalMessageText = JSON.stringify({ version: 1, summary: "bad", findings: [{ id: "B1", severity: "blocker", file: "x.ts", issue: "bad", evidence: "x" }] });
    app1.db.updateSessionTaskSpec(revSessId, JSON.stringify(tampered));

    const approveUrl1 = `http://localhost/api/approvals/${encodeURIComponent(awaiting1.approvalId!)}/resolve`;
    const approveRes1 = await postApi(approveUrl1, deps1, { action: "approve", applyNow: true });
    expect(approveRes1.status).toBe(400);
    const approveBody1 = await approveRes1.json() as any;
    expect(approveBody1).toMatchObject({
      approval: { status: "approved" }, applied: false, retryable: false,
      applyBlock: { code: "cross_review_invalid", retryable: false },
      proposal: { status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "cross_review_invalid", retryable: false } },
    });
    expect(approveBody1.applyPath).toBeUndefined();

    const dupRes1 = await postApi(approveUrl1, deps1, { action: "approve", applyNow: true });
    expect(dupRes1.status).toBe(409);
    const dupBody1 = await dupRes1.json() as any;
    expect(dupBody1.retryable).toBe(false);
    expect(dupBody1.applyPath).toBeUndefined();

    const retryRes1 = await postApi(`http://localhost/api/evolution/proposals/${encodeURIComponent(awaiting1.id)}/retry`, deps1);
    expect(retryRes1.status).toBe(400);
    const retryBody1 = await retryRes1.json() as any;
    expect(retryBody1).toMatchObject({ started: false, skippedReason: "invalid_proposal_state", retryable: false });
    expect(retryBody1.applyPath).toBeUndefined();
    expect(String(retryBody1.error)).toMatch(/manual intervention/i);
    expect(String(retryBody1.error)).not.toMatch(/retry via '\/api\/evolution\/proposals\//i);

    const applyUrl1 = `http://localhost/api/evolution/proposals/${encodeURIComponent(awaiting1.id)}/apply`;
    const directRes1 = await postApi(applyUrl1, deps1);
    expect(directRes1.status).toBe(400);
    const directBody1 = await directRes1.json() as any;
    expect(directBody1).toMatchObject({ applied: false, retryable: false, applyBlock: { code: "cross_review_invalid", retryable: false } });
    expect(directBody1.applyPath).toBeUndefined();
    expect(git(repo1, ["rev-parse", "HEAD"])).toBe(headBefore1);

    const reloaded1 = new SelfEvolutionService({ dataDir: app1.config.dataDir, repoRoot: repo1, db: app1.db, ledger: app1.toolGateway.ledger });
    expect(reloaded1.getProposal(awaiting1.id)).toMatchObject({ status: "apply_blocked", applyBlock: { code: "cross_review_invalid", retryable: false } });
    const reloadedRes1 = await postApi(applyUrl1, makeDeps(app1, reloaded1));
    expect(reloadedRes1.status).toBe(400);
    expect((await reloadedRes1.json() as any).retryable).toBe(false);

    // 2. F5 on routes: dynamic secret in Git merge stderr is redacted across HTTP response and audit events.
    const canary = "route-dyn-canary-secret-441209";
    const repo2 = createRepo();
    const app2 = makeApp(repo2);
    enableDirectRoster(app2);
    (app2.selfEvolution as any).getDynamicSecrets = () => [canary];
    const started2 = app2.autoEvolutionRunner.startDirectProposal({
      title: "Route F5 dynamic secret", summary: "Verify HTTP and audit redaction", rationale: "F5 route regression",
      sessionId: app2.db.getOrCreatePrimaryBotSession().id,
    });
    await started2.completion;
    const awaiting2 = app2.selfEvolution.getProposal(started2.proposal!.id)!;
    fs.writeFileSync(path.join(repo2, ".git/hooks/pre-merge-commit"), `#!/bin/sh\necho "fatal: leaked ${canary}" >&2\nexit 1\n`, { mode: 0o755 });
    const approveRes2 = await postApi(`http://localhost/api/approvals/${encodeURIComponent(awaiting2.approvalId!)}/resolve`, makeDeps(app2), { action: "approve", applyNow: true });
    expect(approveRes2.status).toBe(400);
    const bodyText2 = await approveRes2.text();
    expect(bodyText2).toContain("[REDACTED:LIVE_SECRET]");
    expect(bodyText2).not.toContain(canary);
    const audits2 = app2.db.listAuditEvents(50);
    for (const type of ["evolution.merge_failed", "evolution.apply_blocked"]) {
      const ev = audits2.find((item) => item.eventType === type);
      expect(ev).toBeTruthy();
      expect(JSON.stringify(ev)).not.toContain(canary);
    }
  });

  test("default ACP timeout is 1800s and non-completed evolution sessions surface underlying failure reasons", () => {
    expect(DEFAULT_ACP_TIMEOUT_SEC).toBe(1800);
    expect(createDefaultAcpAgentProfile("codex").timeoutSec).toBe(1800);
    expect(createDefaultAcpAgentProfile("agy").timeoutSec).toBe(1800);
    const exec = new AcpExecutor();
    expect(exec.resolveAgentRuntimeConfig("agy").timeoutSec).toBe(1800);

    expect(
      describeWorkSessionNonCompletedReason({
        role: "implementer",
        status: "paused",
        pauseReason: "ACP request 'session/prompt' timed out after 1800123ms active execution (limit 1800000ms).",
      }),
    ).toBe("Implementer work session ended with status paused: ACP request 'session/prompt' timed out after 1800123ms active execution (limit 1800000ms).");

    expect(
      describeWorkSessionNonCompletedReason({
        role: "implementer",
        status: "paused",
        attemptErrorText: "ACP stdin is closed.",
      }),
    ).toBe("Implementer work session ended with status paused: ACP stdin is closed.");

    expect(
      describeWorkSessionNonCompletedReason({
        role: "reviewer",
        status: "paused",
        scopeViolationReason: "Modified forbidden path assistant/src/kernel/db.ts",
        pauseReason: "ignored lower priority",
      }),
    ).toBe("评审工作会话未完成（paused）：Modified forbidden path assistant/src/kernel/db.ts");

    expect(
      describeWorkSessionNonCompletedReason({
        role: "implementer",
        status: "paused",
      }),
    ).toBe("Implementer work session ended with status paused.");
  });
});
