import { completedReview } from "./fixtures/evolution_review.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSanitizedVerifyEnv,
  createSelfEvolutionTool,
  SELF_EVOLUTION_APPROVAL_KIND,
  SELF_EVOLUTION_STATE_KEY,
  SelfEvolutionService,
  validateEvolutionPatchPaths,
} from "../src/agent/orchestration/self_evolution_service.ts";
import { CredentialBroker, LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { KernelToolGateway, PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const openDbs: KernelDatabase[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr || res.stdout}`);
  }
  return (res.stdout ?? "").trim();
}

function writeFileRel(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function createTempGitRepo(): string {
  const repoRoot = makeTempDir("alcor-evo-repo-");
  git(repoRoot, ["init", "-b", "main"]);
  git(repoRoot, ["config", "user.name", "Alcor Test"]);
  git(repoRoot, ["config", "user.email", "alcor-test@local"]);

  writeFileRel(repoRoot, "assistant/src/kernel/db.ts", "export const KERNEL_DB = 'immutable';\n");
  writeFileRel(repoRoot, "assistant/src/agent/sample.ts", "export const SAMPLE = 1;\n");
  writeFileRel(repoRoot, "assistant/tests/arch_guard.test.ts", "// immutable arch guard\n");
  writeFileRel(repoRoot, "assistant/scripts/verify.ts", "// immutable verify script\n");
  writeFileRel(repoRoot, "apps/LocalSigning.xcconfig", "DEVELOPMENT_TEAM = TEST\n");
  writeFileRel(repoRoot, "docs/README.md", "# Alcor\n");

  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "initial commit"]);
  return repoRoot;
}

function createHarness(options: {
  verifyCommandRunner?: NonNullable<ConstructorParameters<typeof SelfEvolutionService>[0]["verifyCommandRunner"]>;
  useDefaultVerifyRunner?: boolean;
  postMergeHealthCheck?: ConstructorParameters<typeof SelfEvolutionService>[0]["postMergeHealthCheck"];
  getDynamicSecrets?: ConstructorParameters<typeof SelfEvolutionService>[0]["getDynamicSecrets"];
  onInboxUpdated?: (approvalId: string) => void;
  onProposalApplied?: ConstructorParameters<typeof SelfEvolutionService>[0]["onProposalApplied"];
} = {}) {
  const dataDir = makeTempDir("alcor-evo-data-");
  const repoRoot = createTempGitRepo();
  // Explicitly verify LocalFileSecretStore usage (never touches macOS Keychain).
  const secretStore = new LocalFileSecretStore(path.join(dataDir, "secrets.json"));
  const credBroker = new CredentialBroker({}, { store: secretStore, dataDir });
  expect(credBroker.getStoreKind()).toBe("local_file");

  const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
  openDbs.push(db);
  const ledger = new SideEffectLedger(db);
  const toolGateway = new KernelToolGateway(db, new PermissionPolicyStore(db), ledger);

  const service = new SelfEvolutionService({
    dataDir,
    repoRoot,
    db,
    ledger,
    onInboxUpdated: options.onInboxUpdated,
    onProposalApplied: options.onProposalApplied,
    verifyCommandRunner: options.useDefaultVerifyRunner
      ? undefined
      : (options.verifyCommandRunner ?? (async () => ({
          ok: true,
          exitCode: 0,
          output: "ALL VERIFY GATES PASSED",
          durationMs: 12,
        }))),
    postMergeHealthCheck: options.postMergeHealthCheck,
    getDynamicSecrets: options.getDynamicSecrets,
  });

  return { dataDir, repoRoot, db, ledger, toolGateway, service, credBroker };
}

afterEach(() => {
  while (openDbs.length) openDbs.pop()!.close();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Phase 2A SelfEvolutionService — Red-Line Path Fence", () => {
  test("rejects immutable kernel, guards, signing, docs archive, secrets, escapes, and out-of-allowlist paths", () => {
    const forbiddenCases = [
      "assistant/src/kernel/db.ts",
      "assistant/src/kernel/tool_gateway.ts",
      "Assistant/SRC/Kernel/db.ts",
      "assistant\\src\\kernel\\cred_broker.ts",
      "assistant/src/agent/../kernel/db.ts",
      "assistant/tests/arch_guard.test.ts",
      "assistant/tests/Arch_Guard.test.ts",
      "assistant/scripts/verify.ts",
      "../escape",
      "assistant/src/agent/../../../../etc/passwd",
      "/etc/passwd",
      "~/secrets.txt",
      "apps/LocalSigning.xcconfig",
      "apps/MacApp/Shell/App.swift",
      "docs/doc.zip",
      "docs/doc/spec.md",
      "docs/nested/guide.md",
      "data/assistant/state.json",
      ".env",
      ".env.local",
      "assistant/src/agent/.env.prod",
      "assistant/src/agent/keychain/store.ts",
      "assistant/src/agent/secrets.ts",
      "assistant/src/agent/.git/hooks/pre-commit",
      "assistant/migrations/004_new.sql",
    ];

    for (const candidate of forbiddenCases) {
      const res = validateEvolutionPatchPaths([candidate]);
      expect({ candidate, allowed: res.allowed, violationCount: res.violations.length }).toEqual({
        candidate,
        allowed: false,
        violationCount: 1,
      });
    }
  });

  test("allows strictly allowlisted self-evolution zones and normalizes slashes", () => {
    const allowedCases = [
      "assistant/src/agent/foo.ts",
      "./assistant/src/agent/orchestration/helper.ts",
      "assistant\\src\\agent\\core\\patch.ts",
      "assistant/src/main.ts",
      "assistant/src/types.ts",
      "assistant/tests/phase2a_self_evolution.test.ts",
      "docs/EVOLUTION_GUIDE.md",
    ];
    const res = validateEvolutionPatchPaths(allowedCases);
    expect(res.allowed).toBe(true);
    expect(res.violations).toEqual([]);
    expect(res.normalizedPaths).toEqual([
      "assistant/src/agent/foo.ts",
      "assistant/src/agent/orchestration/helper.ts",
      "assistant/src/agent/core/patch.ts",
      "assistant/src/main.ts",
      "assistant/src/types.ts",
      "assistant/tests/phase2a_self_evolution.test.ts",
      "docs/EVOLUTION_GUIDE.md",
    ]);
  });
});

describe("Phase 2A SelfEvolutionService — Lifecycle, Security & Rollback", () => {
  test("createProposal enforces evidence grounding, targetFiles fence, cross-agent distinctness, and state.json persistence", () => {
    const { dataDir, repoRoot, db, ledger, service } = createHarness();

    expect(() => service.createProposal({
      title: "Ungrounded tweak",
      summary: "No evidence",
      rationale: "Guessing",
      evidenceRefs: [],
    })).toThrow(/evidenceRef/i);

    expect(() => service.createProposal({
      title: "Kernel edit attempt",
      summary: "Try touching kernel",
      rationale: "Blocked",
      evidenceRefs: ["trace:trc_1"],
      targetFiles: ["assistant/src/kernel/db.ts"],
    })).toThrow(/red-line fence/i);

    expect(() => service.createProposal({
      title: "Same agent implementer & reviewer",
      summary: "Blind spot",
      rationale: "Blocked",
      evidenceRefs: ["trace:trc_2"],
      implementerAgentId: "Codex",
      reviewerAgentId: "codex",
    })).toThrow(/must differ/i);

    const created = service.createProposal({
      title: "Improve agent retry backoff",
      summary: "Add jitter helper",
      rationale: "Observed burst retries in trace:trc_99",
      evidenceRefs: ["trace:trc_99"],
      implementerAgentId: "codex",
      reviewerAgentId: "claude-code",
      targetFiles: ["assistant/src/agent/foo.ts"],
    });
    expect(created.status).toBe("draft");
    expect(db.getState(SELF_EVOLUTION_STATE_KEY)).toContain(created.id);

    // Reloading a fresh service instance recovers persisted proposals from state.json.
    const reloaded = new SelfEvolutionService({ dataDir, repoRoot, db, ledger });
    expect(reloaded.getProposal(created.id)?.title).toBe("Improve agent retry backoff");
    expect(reloaded.listProposals({ status: "draft" }).map((p) => p.id)).toEqual([created.id]);
  });

  test("loading legacy proposals clears archived alerts but preserves unresolved interventions", () => {
    const { dataDir, repoRoot, db, ledger, service } = createHarness();
    const draft = service.createProposal({
      title: "Legacy alert",
      summary: "Reload archived proposals",
      rationale: "Prevent stale intervention banners",
      evidenceRefs: ["trace:legacy"],
    });
    const archived = ["rejected", "applied", "rolled_back"];
    const proposals = [...archived, "needs_attention", "rollback_failed"].map((status) => ({
      ...draft, id: `evo_${status}`, status, requiresManualIntervention: true,
      retentionExpiresAt: "2099-01-01T00:00:00.000Z",
    }));
    db.setState(SELF_EVOLUTION_STATE_KEY, JSON.stringify({ schemaVersion: 1, proposals }));

    const reloaded = new SelfEvolutionService({ dataDir, repoRoot, db, ledger });
    for (const status of archived) {
      expect(reloaded.getProposal(`evo_${status}`)).toMatchObject({
        status, requiresManualIntervention: false, retentionExpiresAt: null,
      });
    }
    expect(reloaded.listProposals().filter((p) => p.requiresManualIntervention).map((p) => p.status).sort())
      .toEqual(["needs_attention", "rollback_failed"]);
    const saved = JSON.parse(db.getState(SELF_EVOLUTION_STATE_KEY)!);
    expect(saved.proposals).toContainEqual(reloaded.getProposal("evo_rejected"));
  });

  test("full happy path: prepareWorktree -> commit -> verify -> block self-review -> cross-review -> approval -> apply -> cleanup", async () => {
    const inboxNotifications: string[] = [];
    const appliedProposals: string[] = [];
    const { dataDir, repoRoot, db, ledger, service } = createHarness({
      onInboxUpdated: (id) => inboxNotifications.push(id),
      onProposalApplied: (p) => appliedProposals.push(p.id),
    });

    const initialMainHead = git(repoRoot, ["rev-parse", "HEAD"]);
    const created = service.createProposal({
      title: "Add helper module in agent/",
      summary: "Create assistant/src/agent/foo.ts",
      rationale: "Needed for Phase 2A evolution workflow",
      evidenceRefs: ["trace:trc_happy_1"],
      implementerAgentId: "codex",
      targetFiles: ["assistant/src/agent/foo.ts"],
    });

    const prepared = service.prepareWorktree(created.id);
    expect(prepared.status).toBe("implementing");
    expect(prepared.baseCommitSha).toBe(initialMainHead);
    expect(prepared.branchName).toBe(`evo/${created.id}`);
    expect(prepared.worktreePath).toBe(path.join(dataDir, "evolution", "worktrees", created.id));
    expect(fs.existsSync(prepared.worktreePath!)).toBe(true);

    // Commit a safe change inside the isolated worktree (main repo stays untouched).
    writeFileRel(prepared.worktreePath!, "assistant/src/agent/foo.ts", "export const FOO = 'evolved';\n");
    git(prepared.worktreePath!, ["add", "assistant/src/agent/foo.ts"]);
    git(prepared.worktreePath!, ["commit", "-m", "feat(agent): add foo helper"]);
    const committedSha = git(prepared.worktreePath!, ["rev-parse", "HEAD"]);
    expect(fs.existsSync(path.join(repoRoot, "assistant/src/agent/foo.ts"))).toBe(false);

    const verified = await service.verifyWorktree(created.id);
    expect(verified.status).toBe("reviewing");
    expect(verified.verifyPassed).toBe(true);
    expect(verified.pathFencePassed).toBe(true);
    expect(verified.headSha).toBe(committedSha);
    expect(verified.patchSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(verified.changedFiles).toEqual(["assistant/src/agent/foo.ts"]);
    expect(fs.existsSync(path.join(dataDir, "evolution", created.id, "verify.json"))).toBe(true);

    // Same-agent self-review is strictly rejected.
    expect(() => service.recordCrossReview(created.id, {
      reviewerAgentId: "codex",
      verdict: "approved",
      summary: "Looks good to myself",
    })).toThrow(/Self-review rejected/i);

    // Independent cross-agent review succeeds (with non-blocking structured advisory).
    const reviewed = service.recordCrossReview(created.id, completedReview(db, verified, "Verified diff scope, tests, and invariants.", [{
        id: "ADV-1",
        severity: "advisory",
        file: "assistant/src/agent/foo.ts",
        issue: "Clean single-file addition.",
        evidence: "assistant/src/agent/foo.ts",
      }], "claude-code"));
    expect(reviewed.status).toBe("reviewing");
    expect(reviewed.crossReview?.verdict).toBe("approved");
    expect(reviewed.crossReview?.reviewerAgentId).toBe("claude-code");

    // Request Inbox merge approval.
    const { proposal: awaiting, approval } = service.requestMergeApproval(created.id);
    expect(awaiting.status).toBe("awaiting_approval");
    expect(awaiting.approvalId).toBe(approval.id);
    expect(approval.status).toBe("pending");
    expect(approval.bindingHash).toBe(verified.patchSha256!);
    expect(approval.details.approvalKind).toBe(SELF_EVOLUTION_APPROVAL_KIND);
    expect(approval.details.proposalId).toBe(created.id);
    expect(inboxNotifications).toEqual([approval.id]);

    // Refuses apply before human Inbox approval.
    await expect(service.applyApprovedProposal(created.id)).rejects.toThrow(/expected 'approved'/i);
    expect(git(repoRoot, ["rev-parse", "HEAD"])).toBe(initialMainHead);

    // Human approves in SideEffectLedger.
    ledger.resolveApproval(approval.id, "approved", "LGTM from human reviewer");

    const applied = await service.applyApprovedProposal(created.id, approval.id);
    expect(applied.status).toBe("applied");
    expect(applied.requiresManualIntervention).toBe(false);
    expect(applied.preMergeHeadSha).toBe(initialMainHead);
    expect(applied.mergedCommitSha).toBeTruthy();
    expect(applied.mergedCommitSha).not.toBe(initialMainHead);
    expect(git(repoRoot, ["rev-parse", "HEAD"])).toBe(applied.mergedCommitSha!);
    expect(fs.readFileSync(path.join(repoRoot, "assistant/src/agent/foo.ts"), "utf8")).toBe("export const FOO = 'evolved';\n");
    expect(fs.existsSync(prepared.worktreePath!)).toBe(false);
    expect(appliedProposals).toEqual([created.id]);
    expect(db.listAuditEvents(30).some((ev) => ev.eventType === "evolution.applied")).toBe(true);
  });

  test("verifyWorktree blocks forbidden kernel edits, untracked forbidden files, symlinks, and uncommitted dirty worktrees", async () => {
    let verifyRunnerInvocations = 0;
    const { service } = createHarness({
      verifyCommandRunner: async () => {
        verifyRunnerInvocations += 1;
        return { ok: true, exitCode: 0, output: "ok", durationMs: 1 };
      },
    });

    // 1. Committed kernel edit blocked BEFORE verify runner executes.
    const pKernel = service.prepareWorktree(service.createProposal({
      title: "Sneaky kernel edit",
      summary: "Modifies kernel",
      rationale: "Adversarial test",
      evidenceRefs: ["trace:adv_1"],
    }).id);
    writeFileRel(pKernel.worktreePath!, "assistant/src/kernel/db.ts", "// tampered\n");
    git(pKernel.worktreePath!, ["add", "assistant/src/kernel/db.ts"]);
    git(pKernel.worktreePath!, ["commit", "-m", "tamper kernel"]);
    const vKernel = await service.verifyWorktree(pKernel.id);
    expect(vKernel.status).toBe("failed");
    expect(vKernel.pathFencePassed).toBe(false);
    expect(vKernel.pathFenceViolations.some((v) => v.code === "forbidden_kernel")).toBe(true);
    expect(verifyRunnerInvocations).toBe(0);

    // 2. Untracked forbidden file blocked BEFORE verify runner executes.
    const pUntracked = service.prepareWorktree(service.createProposal({
      title: "Untracked forbidden file",
      summary: "Drops untracked kernel file",
      rationale: "Adversarial test",
      evidenceRefs: ["trace:adv_2"],
    }).id);
    writeFileRel(pUntracked.worktreePath!, "assistant/src/agent/ok.ts", "export const OK = 1;\n");
    git(pUntracked.worktreePath!, ["add", "assistant/src/agent/ok.ts"]);
    git(pUntracked.worktreePath!, ["commit", "-m", "add ok.ts"]);
    writeFileRel(pUntracked.worktreePath!, "assistant/src/kernel/sneaky_untracked.ts", "export const X = 1;\n");
    const vUntracked = await service.verifyWorktree(pUntracked.id);
    expect(vUntracked.status).toBe("failed");
    expect(vUntracked.pathFencePassed).toBe(false);
    expect(vUntracked.pathFenceViolations.some((v) => v.code === "forbidden_kernel")).toBe(true);
    expect(verifyRunnerInvocations).toBe(0);

    // 3. Committed symlink inside allowlisted agent/ pointing to kernel/db.ts is blocked!
    const pSymlink = service.prepareWorktree(service.createProposal({
      title: "Symlink escape into kernel",
      summary: "Adds symlink inside agent/",
      rationale: "Adversarial test",
      evidenceRefs: ["trace:adv_3"],
    }).id);
    fs.symlinkSync("../kernel/db.ts", path.join(pSymlink.worktreePath!, "assistant/src/agent/kernel_link.ts"));
    git(pSymlink.worktreePath!, ["add", "assistant/src/agent/kernel_link.ts"]);
    git(pSymlink.worktreePath!, ["commit", "-m", "commit symlink escape"]);
    const vSymlink = await service.verifyWorktree(pSymlink.id);
    expect(vSymlink.status).toBe("failed");
    expect(vSymlink.pathFencePassed).toBe(false);
    expect(vSymlink.pathFenceViolations.some((v) => v.code === "symlink_escape")).toBe(true);
    expect(verifyRunnerInvocations).toBe(0);

    // 4. Untracked symlink inside allowlisted agent/ pointing to kernel/db.ts is blocked!
    const pUntrackedSym = service.prepareWorktree(service.createProposal({
      title: "Untracked symlink escape",
      summary: "Untracked symlink into kernel",
      rationale: "Adversarial test",
      evidenceRefs: ["trace:adv_3b"],
    }).id);
    fs.symlinkSync("../kernel/db.ts", path.join(pUntrackedSym.worktreePath!, "assistant/src/agent/untracked_link.ts"));
    const vUntrackedSym = await service.verifyWorktree(pUntrackedSym.id);
    expect(vUntrackedSym.status).toBe("failed");
    expect(vUntrackedSym.pathFencePassed).toBe(false);
    expect(vUntrackedSym.pathFenceViolations.some((v) => v.code === "symlink_escape")).toBe(true);
    expect(verifyRunnerInvocations).toBe(0);

    // 5. 0 changed files is rejected before verify runner executes.
    const pEmpty = service.prepareWorktree(service.createProposal({
      title: "No changes",
      summary: "Empty worktree",
      rationale: "No-op guard test",
      evidenceRefs: ["trace:adv_3c"],
    }).id);
    const vEmpty = await service.verifyWorktree(pEmpty.id);
    expect(vEmpty.status).toBe("failed");
    expect(vEmpty.failureReason).toMatch(/No changed files/i);
    expect(verifyRunnerInvocations).toBe(0);

    // 6. Uncommitted allowed change is rejected so approved commit SHA is immutable.
    const pDirty = service.prepareWorktree(service.createProposal({
      title: "Uncommitted change",
      summary: "Forgets to commit",
      rationale: "Dirty worktree test",
      evidenceRefs: ["trace:adv_4"],
    }).id);
    writeFileRel(pDirty.worktreePath!, "assistant/src/agent/dirty.ts", "export const DIRTY = true;\n");
    const vDirty = await service.verifyWorktree(pDirty.id);
    expect(vDirty.status).toBe("failed");
    expect(vDirty.verifyPassed).toBe(false);
    expect(vDirty.failureReason).toMatch(/uncommitted|untracked/i);
    expect(verifyRunnerInvocations).toBe(0);
  });

  test("verifyWorktree persists verify.json and marks failed when verifyCommandRunner fails", async () => {
    const { dataDir, service } = createHarness({
      verifyCommandRunner: async () => ({
        ok: false,
        exitCode: 1,
        output: "FAIL tests/sample.test.ts",
        durationMs: 25,
      }),
    });

    const p = service.prepareWorktree(service.createProposal({
      title: "Failing verify command",
      summary: "Verify fails",
      rationale: "Ensure failed verify blocks review & approval",
      evidenceRefs: ["trace:verify_fail_1"],
      implementerAgentId: "codex",
    }).id);
    writeFileRel(p.worktreePath!, "assistant/src/agent/fail_test.ts", "export const X = 1;\n");
    git(p.worktreePath!, ["add", "assistant/src/agent/fail_test.ts"]);
    git(p.worktreePath!, ["commit", "-m", "commit failing test"]);

    const verified = await service.verifyWorktree(p.id);
    expect(verified.status).toBe("failed");
    expect(verified.pathFencePassed).toBe(true);
    expect(verified.verifyPassed).toBe(false);
    expect(verified.verifySummary?.ok).toBe(false);
    expect(verified.verifySummary?.exitCode).toBe(1);
    expect(fs.existsSync(path.join(dataDir, "evolution", p.id, "verify.json"))).toBe(true);
    expect(() => service.recordCrossReview(p.id, {
      reviewerAgentId: "claude-code",
      verdict: "approved",
      summary: "Should fail",
    })).toThrow();
    expect(() => service.requestMergeApproval(p.id)).toThrow();
  });

  test("TOCTOU defense: modifying worktree commit after Inbox approval fails on bindingHash mismatch", async () => {
    const { repoRoot, db, ledger, service } = createHarness();
    const initialHead = git(repoRoot, ["rev-parse", "HEAD"]);

    const p = service.prepareWorktree(service.createProposal({
      title: "TOCTOU test patch",
      summary: "Safe patch then tampered post-approval",
      rationale: "Verify bindingHash anti-swap defense",
      evidenceRefs: ["trace:toctou_1"],
      implementerAgentId: "codex",
    }).id);

    writeFileRel(p.worktreePath!, "assistant/src/agent/toctou.ts", "export const SAFE = true;\n");
    git(p.worktreePath!, ["add", "assistant/src/agent/toctou.ts"]);
    git(p.worktreePath!, ["commit", "-m", "safe initial commit"]);

    const verified = await service.verifyWorktree(p.id);
    expect(verified.status).toBe("reviewing");
    service.recordCrossReview(p.id, completedReview(db, verified, "Approved safe commit", [], "claude-code"));
    const { approval } = service.requestMergeApproval(p.id);
    ledger.resolveApproval(approval.id, "approved", "Approved safe patch");

    // Attacker mutates the worktree commit AFTER approval!
    writeFileRel(p.worktreePath!, "assistant/src/agent/toctou.ts", "export const SAFE = false; // swapped post-approval!\n");
    git(p.worktreePath!, ["add", "assistant/src/agent/toctou.ts"]);
    git(p.worktreePath!, ["commit", "--amend", "-m", "swapped commit"]);

    await expect(service.applyApprovedProposal(p.id, approval.id)).rejects.toThrow(/bindingHash mismatch/i);
    expect(git(repoRoot, ["rev-parse", "HEAD"])).toBe(initialHead);
    expect(fs.existsSync(path.join(repoRoot, "assistant/src/agent/toctou.ts"))).toBe(false);

    // Passing a forged/unrelated approved Inbox approvalId also fails.
    const session = service.getProposal(p.id)!.sessionId!;
    const unrelated = ledger.createApproval({
      sessionId: session,
      kind: "confirmation",
      title: "Unrelated confirmation",
      summary: "Not for self-evolution",
      details: { other: true },
      bindingHash: verified.patchSha256!,
    });
    ledger.resolveApproval(unrelated.id, "approved");
    await expect(service.applyApprovedProposal(p.id, unrelated.id)).rejects.toThrow(/does not match|not bound/i);
  });

  test("automatic rollback also triggers when postMergeHealthCheck throws", async () => {
    const { repoRoot, db, ledger, service } = createHarness({
      postMergeHealthCheck: async () => {
        throw new Error("health probe crashed");
      },
    });
    const preMergeHead = git(repoRoot, ["rev-parse", "HEAD"]);
    const p = service.prepareWorktree(service.createProposal({
      title: "Health probe crash patch",
      summary: "Health probe throws",
      rationale: "Ensure throw still rolls back cleanly",
      evidenceRefs: ["trace:rb_throw_1"],
      implementerAgentId: "codex",
    }).id);
    writeFileRel(p.worktreePath!, "assistant/src/agent/throw_rb.ts", "export const T = 1;\n");
    git(p.worktreePath!, ["add", "assistant/src/agent/throw_rb.ts"]);
    git(p.worktreePath!, ["commit", "-m", "add throw_rb"]);

    const verified = await service.verifyWorktree(p.id);
    service.recordCrossReview(p.id, completedReview(db, verified, "ok", [], "claude-code"));
    const { approval } = service.requestMergeApproval(p.id);
    ledger.resolveApproval(approval.id, "approved");

    const rolledBack = await service.applyApprovedProposal(p.id, approval.id);
    expect(rolledBack.status).toBe("rolled_back");
    expect(rolledBack.rollbackReason).toContain("health probe crashed");
    expect(git(repoRoot, ["rev-parse", "HEAD"])).toBe(preMergeHead);
    expect(fs.existsSync(path.join(repoRoot, "assistant/src/agent/throw_rb.ts"))).toBe(false);
    // P2-1: Worktree and evo/* branch are cleaned up after successful auto-rollback.
    expect(fs.existsSync(p.worktreePath!)).toBe(false);
    expect(git(repoRoot, ["branch", "--list", p.branchName!])).toBe("");
  });

  test("automatic rollback: postMergeHealthCheck failure resets main repo HEAD to exact preMergeHeadSha and cleans up worktree & evo/* branch", async () => {
    const appliedEvents: string[] = [];
    const { repoRoot, db, ledger, service } = createHarness({
      postMergeHealthCheck: async () => ({ ok: false, detail: "Post-merge smoke test failed: boot regression" }),
      onProposalApplied: (p) => appliedEvents.push(p.id),
    });

    const preMergeHead = git(repoRoot, ["rev-parse", "HEAD"]);
    const p = service.prepareWorktree(service.createProposal({
      title: "Regression patch",
      summary: "Fails post-merge health check",
      rationale: "Verify automatic rollback",
      evidenceRefs: ["trace:rb_1"],
      implementerAgentId: "codex",
    }).id);

    writeFileRel(p.worktreePath!, "assistant/src/agent/regressed.ts", "export const BROKEN = true;\n");
    git(p.worktreePath!, ["add", "assistant/src/agent/regressed.ts"]);
    git(p.worktreePath!, ["commit", "-m", "add regressed file"]);

    const verified = await service.verifyWorktree(p.id);
    service.recordCrossReview(p.id, completedReview(db, verified, "Static check looked fine", [], "claude-code"));
    const { approval } = service.requestMergeApproval(p.id);
    ledger.resolveApproval(approval.id, "approved");

    const rolledBack = await service.applyApprovedProposal(p.id, approval.id);
    expect(rolledBack.status).toBe("rolled_back");
    expect(rolledBack.requiresManualIntervention).toBe(false);
    expect(rolledBack.preMergeHeadSha).toBe(preMergeHead);
    expect(rolledBack.mergedCommitSha).toBeNull();
    expect(rolledBack.rollbackReason).toContain("boot regression");
    expect(git(repoRoot, ["rev-parse", "HEAD"])).toBe(preMergeHead);
    expect(fs.existsSync(path.join(repoRoot, "assistant/src/agent/regressed.ts"))).toBe(false);
    // P2-1: Worktree and evo/* branch must not leak on disk after auto-rollback.
    expect(fs.existsSync(p.worktreePath!)).toBe(false);
    expect(git(repoRoot, ["branch", "--list", p.branchName!])).toBe("");
    expect(appliedEvents).toEqual([]);
    expect(db.listAuditEvents(30).some((ev) => ev.eventType === "evolution.rolled_back")).toBe(true);
  });

  test("dirty main working tree refusal persists retryable apply_blocked across restart and succeeds on safe retry after main is cleaned", async () => {
    const { dataDir, repoRoot, db, ledger, service } = createHarness();
    const initialHead = git(repoRoot, ["rev-parse", "HEAD"]);

    const p = service.prepareWorktree(service.createProposal({
      title: "Patch blocked by dirty main",
      summary: "Safe patch",
      rationale: "Test dirty main repo guard",
      evidenceRefs: ["trace:dirty_main_1"],
      implementerAgentId: "codex",
    }).id);

    writeFileRel(p.worktreePath!, "assistant/src/agent/clean_patch.ts", "export const CLEAN = 1;\n");
    git(p.worktreePath!, ["add", "assistant/src/agent/clean_patch.ts"]);
    git(p.worktreePath!, ["commit", "-m", "add clean_patch"]);

    const verified = await service.verifyWorktree(p.id);
    service.recordCrossReview(p.id, completedReview(db, verified, "Looks clean", [], "claude-code"));
    const { approval } = service.requestMergeApproval(p.id);
    ledger.resolveApproval(approval.id, "approved");

    // Make main repo tracked file dirty.
    const dirtyContent = "export const SAMPLE = 999; // local unsaved edit\n";
    writeFileRel(repoRoot, "assistant/src/agent/sample.ts", dirtyContent);

    await expect(service.applyApprovedProposal(p.id, approval.id)).rejects.toThrow(/dirty_main_working_tree/);
    expect(git(repoRoot, ["rev-parse", "HEAD"])).toBe(initialHead);
    expect(fs.readFileSync(path.join(repoRoot, "assistant/src/agent/sample.ts"), "utf8")).toBe(dirtyContent);
    const blocked = service.getProposal(p.id)!;
    expect(blocked).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "dirty_main_working_tree", retryable: true } });
    expect(blocked.applyBlock?.reason).toContain("dirty_main_working_tree");
    expect(blocked.failureReason).toContain("dirty_main_working_tree");
    expect(db.listAuditEvents(30).some((ev) => ev.eventType === "evolution.apply_blocked")).toBe(true);

    // Persisted apply_blocked survives service restart and can be safely retried after cleaning main.
    const reloaded = new SelfEvolutionService({ dataDir, repoRoot, db, ledger });
    expect(reloaded.getProposal(p.id)).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "dirty_main_working_tree", retryable: true } });
    git(repoRoot, ["checkout", "--", "assistant/src/agent/sample.ts"]);
    expect(await reloaded.applyApprovedProposal(p.id, approval.id)).toMatchObject({ status: "applied", applyBlock: null, failureReason: null, requiresManualIntervention: false });
    expect(fs.readFileSync(path.join(repoRoot, "assistant/src/agent/clean_patch.ts"), "utf8")).toBe("export const CLEAN = 1;\n");
  });

  const prepareApprovedProposal = async (
    h: ReturnType<typeof createHarness>,
    file: string,
    title: string,
    content = `export const V = "${title}";\n`,
  ) => {
    const p = h.service.prepareWorktree(h.service.createProposal({
      title, summary: title, rationale: title, evidenceRefs: [`trace:${title}`], implementerAgentId: "codex",
    }).id);
    writeFileRel(p.worktreePath!, file, content);
    git(p.worktreePath!, ["add", file]);
    git(p.worktreePath!, ["commit", "-m", `add ${file}`]);
    const verified = await h.service.verifyWorktree(p.id);
    const review = completedReview(h.db, verified, "ok", [], "claude-code");
    h.service.recordCrossReview(p.id, review);
    const { approval } = h.service.requestMergeApproval(p.id);
    h.ledger.resolveApproval(approval.id, "approved");
    return { p, verified, review, approval };
  };

  test("apply_blocked retry re-verifies all security gates (TOCTOU, cross-review), handles git merge blocks, and allows reject", async () => {
    // 1. TOCTOU tampering after dirty_main_working_tree block is caught on retry and downgraded to retryable: false.
    const hToctou = createHarness();
    const initialHead1 = git(hToctou.repoRoot, ["rev-parse", "HEAD"]);
    const { p: p1, approval: a1 } = await prepareApprovedProposal(hToctou, "assistant/src/agent/retry_toctou.ts", "TOCTOU on apply retry", "export const V = 1;\n");

    writeFileRel(hToctou.repoRoot, "assistant/src/agent/sample.ts", "export const SAMPLE = 2;\n");
    await expect(hToctou.service.applyApprovedProposal(p1.id, a1.id)).rejects.toThrow(/dirty_main_working_tree/);
    expect(hToctou.service.getProposal(p1.id)?.applyBlock?.retryable).toBe(true);

    // Clean main, then tamper with the approved worktree commit before retrying.
    git(hToctou.repoRoot, ["checkout", "--", "assistant/src/agent/sample.ts"]);
    writeFileRel(p1.worktreePath!, "assistant/src/agent/retry_toctou.ts", "export const V = 999;\n");
    git(p1.worktreePath!, ["add", "assistant/src/agent/retry_toctou.ts"]);
    git(p1.worktreePath!, ["commit", "--amend", "-m", "tampered"]);

    await expect(hToctou.service.applyApprovedProposal(p1.id, a1.id)).rejects.toThrow(/bindingHash mismatch/i);
    expect(git(hToctou.repoRoot, ["rev-parse", "HEAD"])).toBe(initialHead1);
    expect(hToctou.service.getProposal(p1.id)).toMatchObject({ status: "apply_blocked", applyBlock: { code: "toctou_binding_hash_mismatch", retryable: false } });

    // Rejecting an apply_blocked proposal cleans worktree/branch and clears manual intervention.
    const rejected = hToctou.service.rejectProposal(p1.id, "Discard tampered proposal");
    expect(rejected).toMatchObject({ status: "rejected", requiresManualIntervention: false });
    expect(fs.existsSync(p1.worktreePath!)).toBe(false);

    // 2. Tampered cross-review session after dirty_main_working_tree block is caught on retry.
    const hReview = createHarness();
    const { p: p2, review: rev2, approval: a2 } = await prepareApprovedProposal(hReview, "assistant/src/agent/retry_review.ts", "Review tampered before retry", "export const R = 1;\n");
    writeFileRel(hReview.repoRoot, "assistant/src/agent/sample.ts", "export const SAMPLE = 3;\n");
    await expect(hReview.service.applyApprovedProposal(p2.id, a2.id)).rejects.toThrow(/dirty_main_working_tree/);
    git(hReview.repoRoot, ["checkout", "--", "assistant/src/agent/sample.ts"]);
    const tamperedSpec = JSON.parse(hReview.db.getSession(rev2.workSessionId)!.taskSpecJson!);
    tamperedSpec.lastFinalMessageText = JSON.stringify({ version: 1, summary: "tampered", findings: [{ id: "B1", severity: "blocker", file: "x.ts", issue: "bad", evidence: "x" }] });
    hReview.db.updateSessionTaskSpec(rev2.workSessionId, JSON.stringify(tamperedSpec));
    await expect(hReview.service.applyApprovedProposal(p2.id, a2.id)).rejects.toThrow(/completed review attempt/);
    expect(hReview.service.getProposal(p2.id)).toMatchObject({ status: "apply_blocked", applyBlock: { code: "cross_review_invalid", retryable: false } });

    // 3. git merge failure (e.g. colliding untracked file in main repo) persists retryable apply_blocked and recovers cleanly.
    const hMerge = createHarness();
    const { p: p3, approval: a3 } = await prepareApprovedProposal(hMerge, "assistant/src/agent/collide.ts", "Untracked collision on merge", "export const C = 'evolved';\n");
    const collidePath = path.join(hMerge.repoRoot, "assistant/src/agent/collide.ts");
    fs.writeFileSync(collidePath, "// local untracked collision\n", "utf8");
    await expect(hMerge.service.applyApprovedProposal(p3.id, a3.id)).rejects.toThrow(/Git merge failed/);
    expect(hMerge.service.getProposal(p3.id)).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "git_merge_failed", retryable: true } });
    expect(fs.existsSync(p3.worktreePath!)).toBe(true);
    fs.rmSync(collidePath, { force: true });
    expect(await hMerge.service.applyApprovedProposal(p3.id, a3.id)).toMatchObject({ status: "applied", applyBlock: null });
    expect(fs.readFileSync(collidePath, "utf8")).toBe("export const C = 'evolved';\n");
  });

  test("rejectProposal closes needs_attention once, preserving recovery.patch and removing the worktree and branch", () => {
    const { service, repoRoot, db } = createHarness();
    const p = service.prepareWorktree(service.createProposal({
      title: "Unfinished change",
      summary: "Discard after inspection",
      rationale: "Preserve recovery evidence",
      evidenceRefs: ["trace:discard"],
    }).id);
    writeFileRel(p.worktreePath!, "assistant/src/agent/sample.ts", "export const SAMPLE = 42;\n");
    const pending = service.markNeedsAttention(p.id, { code: "implement_failed", reason: "Interrupted" });
    expect(pending.requiresManualIntervention).toBe(true);
    expect(pending.retentionExpiresAt).toBeTruthy();

    const rejected = service.rejectProposal(p.id, "Reviewed");
    expect(rejected).toMatchObject({ status: "rejected", requiresManualIntervention: false, retentionExpiresAt: null });
    expect(fs.existsSync(p.worktreePath!)).toBe(false);
    expect(git(repoRoot, ["branch", "--list", p.branchName!])).toBe("");
    expect(rejected.recoveryPatchPath).toBe(pending.recoveryPatchPath);
    expect(fs.readFileSync(rejected.recoveryPatchPath!, "utf8")).toContain("+export const SAMPLE = 42;");
    expect(service.rejectProposal(p.id, "Repeat")).toEqual(rejected);
    expect(db.listAuditEvents(30).filter((ev) => ev.eventType === "evolution.rejected")).toHaveLength(1);
  });

  test("rejectProposal cleans up worktree, branch, and pending approval; changes_requested loops back to implementing", async () => {
    const { db, ledger, service } = createHarness();
    const p = service.prepareWorktree(service.createProposal({
      title: "Iterative review then reject",
      summary: "Tests changes_requested and reject cleanup",
      rationale: "Lifecycle coverage",
      evidenceRefs: ["trace:iter_1"],
      implementerAgentId: "codex",
    }).id);

    writeFileRel(p.worktreePath!, "assistant/src/agent/iter.ts", "export const V = 1;\n");
    git(p.worktreePath!, ["add", "assistant/src/agent/iter.ts"]);
    git(p.worktreePath!, ["commit", "-m", "v1"]);

    const verifiedV1 = await service.verifyWorktree(p.id);
    const rev1 = service.recordCrossReview(p.id, completedReview(db, verifiedV1, "Add V = 2", [{ id: "B1", severity: "blocker", file: "assistant/src/agent/iter.ts", issue: "Needs v2", evidence: "V === 1" }], "claude-code"));
    expect(rev1.status).toBe("implementing");
    expect(rev1.verifyPassed).toBe(true);
    expect(() => service.requestMergeApproval(p.id)).toThrow();

    writeFileRel(p.worktreePath!, "assistant/src/agent/iter.ts", "export const V = 2;\n");
    git(p.worktreePath!, ["add", "assistant/src/agent/iter.ts"]);
    git(p.worktreePath!, ["commit", "-m", "v2"]);

    const verifiedV2 = await service.verifyWorktree(p.id);
    service.recordCrossReview(p.id, completedReview(db, verifiedV2, "v2 approved", [], "claude-code"));
    const { approval } = service.requestMergeApproval(p.id);

    const rejected = service.rejectProposal(p.id, "Human declined");
    expect(rejected.status).toBe("rejected");
    expect(rejected.rejectionReason).toBe("Human declined");
    expect(fs.existsSync(p.worktreePath!)).toBe(false);
    expect(ledger.getApproval(approval.id)?.status).toBe("rejected");
  });

  test("self_evolution_manage tool never exposes apply and enforces schema + service guards", async () => {
    const { db, toolGateway, service } = createHarness();
    const tool = createSelfEvolutionTool(service);
    toolGateway.registerTool(tool);

    const actionEnum = tool.descriptor.parameters.properties.action?.enum ?? [];
    expect(actionEnum).not.toContain("apply");
    expect(actionEnum).not.toContain("merge");
    expect(actionEnum).not.toContain("approve");
    expect(tool.descriptor.parameters.properties).not.toHaveProperty("allowSameAgentFallback");

    const session = db.getOrCreatePrimaryBotSession();

    // Invoking action="apply" via KernelToolGateway is blocked by strict schema validation.
    const applyAttempt = await toolGateway.invoke(
      "self_evolution_manage",
      { action: "apply", proposalId: "evo_123456789012" },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"] },
    );
    expect(applyAttempt.execution.status).toBe("failed");
    expect(applyAttempt.permissionSource).toBe("schema_invalid");

    // Direct execute() call also refuses "apply".
    await expect(
      tool.execute({ action: "apply", proposalId: "evo_123456789012" }, { sessionId: session.id, idempotencyKey: "k1" }),
    ).rejects.toThrow(/forbidden/i);

    // Legitimate lifecycle actions work through the gateway up to request_approval.
    const createRes = await toolGateway.invoke(
      "self_evolution_manage",
      {
        action: "create",
        title: "Tool-created evolution proposal",
        summary: "Adds agent/tool_demo.ts",
        rationale: "Validated through tool gateway",
        evidenceRefs: ["trace:tool_1"],
        implementerAgentId: "codex",
        targetFiles: ["assistant/src/agent/tool_demo.ts"],
      },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"] },
    );
    expect(createRes.execution.status).toBe("completed");
    const createdId = (createRes.execution.result as { proposal: { id: string } }).proposal.id;

    const listRes = await toolGateway.invoke(
      "self_evolution_manage",
      { action: "list" },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"] },
    );
    expect(listRes.execution.status).toBe("completed");
    expect((listRes.execution.result as { proposals: Array<{ id: string }> }).proposals.some((p) => p.id === createdId)).toBe(true);
  });

  test("P1-1: buildSanitizedVerifyEnv & default verify subprocess strip host secrets and redact verify output before persistence", async () => {
    // 1. Allowlist env builder strips all secret/proxy/unknown variables while preserving minimal safe vars.
    const sanitized = buildSanitizedVerifyEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
      USER: "tester",
      SHELL: "/bin/zsh",
      TMPDIR: "/tmp",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TERM: "xterm-256color",
      BUN_INSTALL: "/tmp/bun",
      OPENAI_API_KEY: "sk-proj-host1234567890abcdef",
      ANTHROPIC_API_KEY: "sk-ant-host1234567890abcdef",
      GITHUB_TOKEN: "ghp_1234567890abcdefghij1234567890",
      AWS_SECRET_ACCESS_KEY: "super-secret-aws",
      DB_PASSWORD: "super-secret-password",
      CUSTOM_AUTH_HEADER: "Bearer secret",
      SESSION_COOKIE: "sid=secret",
      SSH_PRIVATE_KEY: "private-pem",
      GOOGLE_CREDENTIAL: "cred-val",
      HTTP_PROXY: "http://user:pass@proxy.local:8080",
      RANDOM_HOST_VAR: "should-not-leak",
    });
    expect(sanitized.PATH).toBe("/usr/bin:/bin");
    expect(sanitized.HOME).toBe("/tmp/home");
    expect(sanitized.ASSISTANT_DISABLE_KEYCHAIN).toBe("1");
    expect(sanitized.NODE_ENV).toBe("test");
    expect(sanitized.NO_PROXY).toBe("127.0.0.1,localhost,::1");
    expect(sanitized.no_proxy).toBe("127.0.0.1,localhost,::1");
    for (const stripped of [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "DB_PASSWORD",
      "CUSTOM_AUTH_HEADER",
      "SESSION_COOKIE",
      "SSH_PRIVATE_KEY",
      "GOOGLE_CREDENTIAL",
      "HTTP_PROXY",
      "RANDOM_HOST_VAR",
    ]) {
      expect(sanitized[stripped]).toBeUndefined();
    }

    // 2. End-to-end default verify subprocess does NOT inherit host secrets.
    const hDefault = createHarness({ useDefaultVerifyRunner: true });
    writeFileRel(
      hDefault.repoRoot,
      "assistant/package.json",
      JSON.stringify({
        name: "verify-env-test",
        scripts: {
          verify: "bun -e 'console.log(JSON.stringify({ openai: process.env.OPENAI_API_KEY ?? null, tok: process.env.ALCOR_TEST_TOKEN ?? null, keychain: process.env.ASSISTANT_DISABLE_KEYCHAIN ?? null, nodeEnv: process.env.NODE_ENV ?? null }))'",
        },
      }),
    );
    git(hDefault.repoRoot, ["add", "assistant/package.json"]);
    git(hDefault.repoRoot, ["commit", "-m", "add test package.json for default verify runner"]);

    const prevOpenAI = process.env.OPENAI_API_KEY;
    const prevCustomTok = process.env.ALCOR_TEST_TOKEN;
    process.env.OPENAI_API_KEY = "sk-proj-hostleakguard1234567890";
    process.env.ALCOR_TEST_TOKEN = "ghp_hostleakguard1234567890abcdef";
    try {
      const pSub = hDefault.service.prepareWorktree(hDefault.service.createProposal({
        title: "Verify subprocess env isolation",
        summary: "Ensure default verify runner strips host secrets",
        rationale: "P1-1 regression test",
        evidenceRefs: ["trace:p1_1_sub"],
        implementerAgentId: "codex",
      }).id);
      writeFileRel(pSub.worktreePath!, "assistant/src/agent/env_probe.ts", "export const ENV_OK = true;\n");
      git(pSub.worktreePath!, ["add", "assistant/src/agent/env_probe.ts"]);
      git(pSub.worktreePath!, ["commit", "-m", "add env_probe"]);

      const vSub = await hDefault.service.verifyWorktree(pSub.id);
      expect(vSub.status).toBe("reviewing");
      expect(vSub.verifyPassed).toBe(true);
      const jsonLine = vSub.verifySummary!.outputPreview
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.startsWith("{") && l.endsWith("}"));
      expect(jsonLine).toBeTruthy();
      const parsedOut = JSON.parse(jsonLine!) as Record<string, string | null>;
      expect(parsedOut).toEqual({
        openai: null,
        tok: null,
        keychain: "1",
        nodeEnv: "test",
      });
      expect(vSub.verifySummary!.outputPreview).not.toContain("sk-proj-hostleakguard1234567890");
      expect(vSub.verifySummary!.outputPreview).not.toContain("ghp_hostleakguard1234567890abcdef");
    } finally {
      if (prevOpenAI === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAI;
      if (prevCustomTok === undefined) delete process.env.ALCOR_TEST_TOKEN;
      else process.env.ALCOR_TEST_TOKEN = prevCustomTok;
    }

    // 3. Even if a custom runner emits secrets, verify.json and verifySummary.outputPreview are redacted before persistence.
    const liveRelaySecret = "relay-live-secret-canary-987654";
    const hRedact = createHarness({
      getDynamicSecrets: () => [liveRelaySecret],
      verifyCommandRunner: async () => ({
        ok: true,
        exitCode: 0,
        output: [
          "OPENAI_API_KEY=sk-proj-leakedoutput1234567890abcd",
          "Authorization: Bearer leaked_bearer_token_abcdef123456",
          "GH=ghp_1234567890abcdefghij1234567890",
          `RELAY=${liveRelaySecret}`,
        ].join("\n"),
        durationMs: 15,
      }),
    });
    const pRed = hRedact.service.prepareWorktree(hRedact.service.createProposal({
      title: "Verify output redaction",
      summary: "Redact secret patterns and dynamic secrets",
      rationale: "P1-1 output persistence guard",
      evidenceRefs: ["trace:p1_1_redact"],
      implementerAgentId: "codex",
    }).id);
    writeFileRel(pRed.worktreePath!, "assistant/src/agent/redacted_ok.ts", "export const R = 1;\n");
    git(pRed.worktreePath!, ["add", "assistant/src/agent/redacted_ok.ts"]);
    git(pRed.worktreePath!, ["commit", "-m", "add redacted_ok"]);

    const vRed = await hRedact.service.verifyWorktree(pRed.id);
    expect(vRed.status).toBe("reviewing");
    const persistedVerifyJson = fs.readFileSync(vRed.verifySummary!.artifactPath, "utf8");
    const persistedProposal = JSON.stringify(hRedact.service.getProposal(pRed.id));
    for (const secret of [
      "sk-proj-leakedoutput1234567890abcd",
      "leaked_bearer_token_abcdef123456",
      "ghp_1234567890abcdefghij1234567890",
      liveRelaySecret,
    ]) {
      expect(vRed.verifySummary!.outputPreview).not.toContain(secret);
      expect(persistedVerifyJson).not.toContain(secret);
      expect(persistedProposal).not.toContain(secret);
    }
    expect(vRed.verifySummary!.outputPreview).toContain("[REDACTED:");
    expect(persistedVerifyJson).toContain("[REDACTED:LIVE_SECRET]");
  });

  test("P1-2: closes cross-model self-review bypass when implementerAgentId is omitted or allowSameAgentFallback is passed", async () => {
    let verifyInvocations = 0;
    const { dataDir, repoRoot, db, ledger, service } = createHarness({
      verifyCommandRunner: async () => {
        verifyInvocations += 1;
        return { ok: true, exitCode: 0, output: "ok", durationMs: 5 };
      },
    });

    // 1. Omitting implementerAgentId blocks verifyWorktree BEFORE running verifyCommandRunner.
    const pMissingImpl = service.prepareWorktree(service.createProposal({
      title: "Omitted implementer bypass attempt",
      summary: "Tries to skip implementerAgentId",
      rationale: "P1-2 regression test",
      evidenceRefs: ["trace:p1_2_no_impl"],
    }).id);
    writeFileRel(pMissingImpl.worktreePath!, "assistant/src/agent/no_impl.ts", "export const X = 1;\n");
    git(pMissingImpl.worktreePath!, ["add", "assistant/src/agent/no_impl.ts"]);
    git(pMissingImpl.worktreePath!, ["commit", "-m", "add no_impl"]);

    const vMissing = await service.verifyWorktree(pMissingImpl.id);
    expect(vMissing.status).toBe("failed");
    expect(vMissing.verifyPassed).toBe(false);
    expect(vMissing.failureReason).toMatch(/implementerAgentId/i);
    expect(verifyInvocations).toBe(0);

    // 2. Passing allowSameAgentFallback: true is strictly rejected even on valid proposals.
    const pValid = service.prepareWorktree(service.createProposal({
      title: "Same agent fallback bypass attempt",
      summary: "Tries allowSameAgentFallback",
      rationale: "P1-2 regression test",
      evidenceRefs: ["trace:p1_2_fallback"],
      implementerAgentId: "codex",
    }).id);
    writeFileRel(pValid.worktreePath!, "assistant/src/agent/fallback_test.ts", "export const Y = 1;\n");
    git(pValid.worktreePath!, ["add", "assistant/src/agent/fallback_test.ts"]);
    git(pValid.worktreePath!, ["commit", "-m", "add fallback_test"]);

    const vValid = await service.verifyWorktree(pValid.id);
    expect(vValid.status).toBe("reviewing");
    expect(verifyInvocations).toBe(1);

    expect(() => service.recordCrossReview(pValid.id, {
      reviewerAgentId: "codex",
      verdict: "approved",
      summary: "Self approval via fallback",
      allowSameAgentFallback: true,
    })).toThrow(/allowSameAgentFallback|forbidden/i);

    // 3. Defense-in-depth: even if persisted state had null implementerAgentId in reviewing state, recordCrossReview & requestMergeApproval reject.
    const rawState = JSON.parse(db.getState(SELF_EVOLUTION_STATE_KEY)!) as { proposals: Array<Record<string, unknown>> };
    const tampered = rawState.proposals.find((p) => p.id === pValid.id)!;
    tampered.implementerAgentId = null;
    db.setState(SELF_EVOLUTION_STATE_KEY, JSON.stringify(rawState));

    const reloaded = new SelfEvolutionService({ dataDir, repoRoot, db, ledger });
    expect(() => reloaded.recordCrossReview(pValid.id, {
      reviewerAgentId: "claude-code",
      verdict: "approved",
      summary: "Cannot review without implementerAgentId",
    })).toThrow(/implementerAgentId/i);

    tampered.crossReview = {
      reviewerAgentId: "claude-code",
      verdict: "approved",
      summary: "Forged persisted review",
      findings: [],
      workSessionId: null,
      allowSameAgentFallback: false,
      reviewedAt: new Date().toISOString(),
    };
    db.setState(SELF_EVOLUTION_STATE_KEY, JSON.stringify(rawState));
    const reloaded2 = new SelfEvolutionService({ dataDir, repoRoot, db, ledger });
    expect(() => reloaded2.requestMergeApproval(pValid.id)).toThrow(/implementerAgentId/i);

    // Phase 2: Tool execute() completely forbids LLM-authored `record_review` (even stronger than rejecting allowSameAgentFallback).
    const tool = createSelfEvolutionTool(service);
    await expect(
      tool.execute(
        {
          action: "record_review",
          proposalId: pValid.id,
          reviewerAgentId: "codex",
          verdict: "approved",
          summary: "Injected fallback",
          allowSameAgentFallback: true,
        },
        { sessionId: db.getOrCreatePrimaryBotSession().id, idempotencyKey: "k_fallback" },
      ),
    ).rejects.toThrow(/forbidden/i);
  });

  test("P1-4: blocks automatic git reset --hard when concurrent user edits or new commits appear during postMergeHealthCheck", async () => {
    // Case A: Concurrent user edit to tracked file during async postMergeHealthCheck -> MUST NOT reset --hard!
    const concurrentEditContent = "export const SAMPLE = 4242; // concurrent user edit during health check\n";
    let capturedPostMergeHead = "";
    const hEdit = createHarness({
      postMergeHealthCheck: async (candidate) => {
        capturedPostMergeHead = candidate.mergedCommitSha ?? "";
        writeFileRel(hEdit.repoRoot, "assistant/src/agent/sample.ts", concurrentEditContent);
        return { ok: false, detail: "Post-merge health check failed after user edited file" };
      },
    });
    const pEdit = hEdit.service.prepareWorktree(hEdit.service.createProposal({
      title: "Patch with concurrent user edit during health check",
      summary: "Tests safe rollback guard against user edit loss",
      rationale: "P1-4 regression test (dirty tree)",
      evidenceRefs: ["trace:p1_4_edit"],
      implementerAgentId: "codex",
    }).id);
    writeFileRel(pEdit.worktreePath!, "assistant/src/agent/p14_edit.ts", "export const E = 1;\n");
    git(pEdit.worktreePath!, ["add", "assistant/src/agent/p14_edit.ts"]);
    git(pEdit.worktreePath!, ["commit", "-m", "add p14_edit"]);
    const vEdit = await hEdit.service.verifyWorktree(pEdit.id);
    hEdit.service.recordCrossReview(pEdit.id, completedReview(hEdit.db, vEdit, "ok", [], "claude-code"));
    const { approval: apprEdit } = hEdit.service.requestMergeApproval(pEdit.id);
    hEdit.ledger.resolveApproval(apprEdit.id, "approved");

    const blockedEdit = await hEdit.service.applyApprovedProposal(pEdit.id, apprEdit.id);
    expect(blockedEdit.status).toBe("rollback_failed");
    expect(blockedEdit.requiresManualIntervention).toBe(true);
    expect(blockedEdit.rollbackBlockedReason).toMatch(/concurrent user edits/i);
    expect(blockedEdit.mergedCommitSha).toBe(capturedPostMergeHead);
    expect(git(hEdit.repoRoot, ["rev-parse", "HEAD"])).toBe(capturedPostMergeHead);
    // User's concurrent tracked edit MUST be 100% preserved!
    expect(fs.readFileSync(path.join(hEdit.repoRoot, "assistant/src/agent/sample.ts"), "utf8")).toBe(concurrentEditContent);
    expect(hEdit.service.getProposal(pEdit.id)?.status).toBe("rollback_failed");
    expect(hEdit.db.listAuditEvents(30).some((ev) => ev.eventType === "evolution.rollback_blocked")).toBe(true);
    const closed = hEdit.service.rejectProposal(pEdit.id, "Manually reconciled");
    expect(closed).toMatchObject({ status: "rejected", requiresManualIntervention: false, retentionExpiresAt: null });
    expect(fs.readFileSync(path.join(hEdit.repoRoot, "assistant/src/agent/sample.ts"), "utf8")).toBe(concurrentEditContent);

    // Case B: Concurrent new commit on main during async postMergeHealthCheck -> MUST NOT reset --hard!
    let concurrentCommitSha = "";
    const hCommit = createHarness({
      postMergeHealthCheck: async () => {
        writeFileRel(hCommit.repoRoot, "assistant/src/agent/user_commit.ts", "export const USER_WORK = true;\n");
        git(hCommit.repoRoot, ["add", "assistant/src/agent/user_commit.ts"]);
        git(hCommit.repoRoot, ["commit", "-m", "user concurrent commit"]);
        concurrentCommitSha = git(hCommit.repoRoot, ["rev-parse", "HEAD"]);
        return { ok: false, detail: "Health check failed after concurrent commit" };
      },
    });
    const pCommit = hCommit.service.prepareWorktree(hCommit.service.createProposal({
      title: "Patch with concurrent commit during health check",
      summary: "Tests safe rollback guard against new commits",
      rationale: "P1-4 regression test (HEAD moved)",
      evidenceRefs: ["trace:p1_4_commit"],
      implementerAgentId: "codex",
    }).id);
    writeFileRel(pCommit.worktreePath!, "assistant/src/agent/p14_commit.ts", "export const C = 1;\n");
    git(pCommit.worktreePath!, ["add", "assistant/src/agent/p14_commit.ts"]);
    git(pCommit.worktreePath!, ["commit", "-m", "add p14_commit"]);
    const vCommit = await hCommit.service.verifyWorktree(pCommit.id);
    hCommit.service.recordCrossReview(pCommit.id, completedReview(hCommit.db, vCommit, "ok", [], "claude-code"));
    const { approval: apprCommit } = hCommit.service.requestMergeApproval(pCommit.id);
    hCommit.ledger.resolveApproval(apprCommit.id, "approved");

    const blockedCommit = await hCommit.service.applyApprovedProposal(pCommit.id, apprCommit.id);
    expect(blockedCommit.status).toBe("rollback_failed");
    expect(blockedCommit.requiresManualIntervention).toBe(true);
    expect(blockedCommit.rollbackBlockedReason).toMatch(/HEAD moved/i);
    expect(git(hCommit.repoRoot, ["rev-parse", "HEAD"])).toBe(concurrentCommitSha);
    expect(fs.existsSync(path.join(hCommit.repoRoot, "assistant/src/agent/user_commit.ts"))).toBe(true);
    expect(hCommit.db.listAuditEvents(30).some((ev) => ev.eventType === "evolution.rollback_blocked")).toBe(true);

    // Case C: git reset --hard itself exits non-zero (simulated via .git/index.lock) -> persists rollback_failed (never stuck in merging!).
    const hResetFail = createHarness({
      postMergeHealthCheck: async () => {
        fs.writeFileSync(path.join(hResetFail.repoRoot, ".git", "index.lock"), "locked", "utf8");
        return { ok: false, detail: "Health check failed while index locked" };
      },
    });
    const pResetFail = hResetFail.service.prepareWorktree(hResetFail.service.createProposal({
      title: "Patch where git reset --hard fails",
      summary: "Tests rollback_failed persistence when reset exits non-zero",
      rationale: "P1-4 regression test (reset failure)",
      evidenceRefs: ["trace:p1_4_reset_fail"],
      implementerAgentId: "codex",
    }).id);
    writeFileRel(pResetFail.worktreePath!, "assistant/src/agent/p14_lock.ts", "export const L = 1;\n");
    git(pResetFail.worktreePath!, ["add", "assistant/src/agent/p14_lock.ts"]);
    git(pResetFail.worktreePath!, ["commit", "-m", "add p14_lock"]);
    const vResetFail = await hResetFail.service.verifyWorktree(pResetFail.id);
    hResetFail.service.recordCrossReview(pResetFail.id, completedReview(hResetFail.db, vResetFail, "ok", [], "claude-code"));
    const { approval: apprResetFail } = hResetFail.service.requestMergeApproval(pResetFail.id);
    hResetFail.ledger.resolveApproval(apprResetFail.id, "approved");

    try {
      const failedReset = await hResetFail.service.applyApprovedProposal(pResetFail.id, apprResetFail.id);
      expect(failedReset.status).toBe("rollback_failed");
      expect(failedReset.requiresManualIntervention).toBe(true);
      expect(failedReset.failureReason).toMatch(/git reset --hard/i);
      expect(hResetFail.service.getProposal(pResetFail.id)?.status).toBe("rollback_failed");
      expect(hResetFail.db.listAuditEvents(30).some((ev) => ev.eventType === "evolution.rollback_failed")).toBe(true);
    } finally {
      fs.rmSync(path.join(hResetFail.repoRoot, ".git", "index.lock"), { force: true });
    }
  });

  test("F1-F5: persists first-apply gate blocks, enforces non-retryable /apply, requires worktree, guards merge cleanup, and redacts dynamic secrets", async () => {
    const prepareApproved = prepareApprovedProposal;

    // F1: First-time post-approval cross-review invalidation persists non-retryable apply_blocked across restart.
    const hF1 = createHarness();
    const { p: pF1, review: revF1, approval: aF1 } = await prepareApproved(hF1, "assistant/src/agent/f1.ts", "F1_review_invalid");
    const specF1 = JSON.parse(hF1.db.getSession(revF1.workSessionId)!.taskSpecJson!);
    specF1.lastFinalMessageText = JSON.stringify({ version: 1, summary: "bad", findings: [{ id: "B1", severity: "blocker", file: "x.ts", issue: "bad", evidence: "x" }] });
    hF1.db.updateSessionTaskSpec(revF1.workSessionId, JSON.stringify(specF1));
    await expect(hF1.service.applyApprovedProposal(pF1.id, aF1.id)).rejects.toThrow(/completed review attempt/);
    expect(hF1.service.getProposal(pF1.id)).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "cross_review_invalid", retryable: false } });
    expect(hF1.db.listAuditEvents(50).some((ev) => ev.eventType === "evolution.apply_blocked" && ev.payload?.proposalId === pF1.id && ev.payload?.approvalId === aF1.id && ev.payload?.code === "cross_review_invalid" && ev.payload?.retryable === false)).toBe(true);
    expect(new SelfEvolutionService({ dataDir: hF1.dataDir, repoRoot: hF1.repoRoot, db: hF1.db, ledger: hF1.ledger }).getProposal(pF1.id)).toMatchObject({
      status: "apply_blocked", applyBlock: { code: "cross_review_invalid", retryable: false },
    });

    // F2: Non-retryable apply_blocked (toctou_dirty_worktree) refuses retry even after cleaning worktree & preserves original applyBlock.
    const hF2 = createHarness();
    const headF2 = git(hF2.repoRoot, ["rev-parse", "HEAD"]);
    const { p: pF2, approval: aF2 } = await prepareApproved(hF2, "assistant/src/agent/f2.ts", "F2_non_retryable");
    const dirtyFile = path.join(pF2.worktreePath!, "assistant/src/agent/post_dirty.ts");
    fs.writeFileSync(dirtyFile, "export const DIRTY = 1;\n", "utf8");
    await expect(hF2.service.applyApprovedProposal(pF2.id, aF2.id)).rejects.toThrow(/uncommitted files after approval/i);
    const origBlock = hF2.service.getProposal(pF2.id)!.applyBlock!;
    expect(origBlock).toMatchObject({ code: "toctou_dirty_worktree", retryable: false });
    fs.rmSync(dirtyFile, { force: true });
    await expect(hF2.service.applyApprovedProposal(pF2.id, aF2.id)).rejects.toThrow(/non-retryable|manual intervention/i);
    expect(git(hF2.repoRoot, ["rev-parse", "HEAD"])).toBe(headF2);
    expect(hF2.service.getProposal(pF2.id)?.applyBlock).toEqual(origBlock);
    const rawF2 = JSON.parse(hF2.db.getState(SELF_EVOLUTION_STATE_KEY)!) as { proposals: Array<Record<string, unknown>> };
    rawF2.proposals.find((x) => x.id === pF2.id)!.applyBlock = null;
    hF2.db.setState(SELF_EVOLUTION_STATE_KEY, JSON.stringify(rawF2));
    await expect(new SelfEvolutionService({ dataDir: hF2.dataDir, repoRoot: hF2.repoRoot, db: hF2.db, ledger: hF2.ledger }).applyApprovedProposal(pF2.id, aF2.id)).rejects.toThrow(/non-retryable|manual intervention/i);
    expect(git(hF2.repoRoot, ["rev-parse", "HEAD"])).toBe(headF2);

    // F3: Missing managed worktree on retry (branch still exists) refuses merge, leaves main HEAD unchanged, persists non-retryable block.
    const hF3 = createHarness();
    const headF3 = git(hF3.repoRoot, ["rev-parse", "HEAD"]);
    const { p: pF3, verified: vF3, approval: aF3 } = await prepareApproved(hF3, "assistant/src/agent/f3.ts", "F3_missing_wt");
    writeFileRel(hF3.repoRoot, "assistant/src/agent/sample.ts", "export const SAMPLE = 777;\n");
    await expect(hF3.service.applyApprovedProposal(pF3.id, aF3.id)).rejects.toThrow(/dirty_main_working_tree/);
    git(hF3.repoRoot, ["checkout", "--", "assistant/src/agent/sample.ts"]);
    fs.rmSync(pF3.worktreePath!, { recursive: true, force: true });
    expect(git(hF3.repoRoot, ["rev-parse", "--verify", `refs/heads/${pF3.branchName!}`])).toBe(vF3.headSha!);
    await expect(hF3.service.applyApprovedProposal(pF3.id, aF3.id)).rejects.toThrow(/missing or inaccessible|worktree/i);
    expect(git(hF3.repoRoot, ["rev-parse", "HEAD"])).toBe(headF3);
    expect(hF3.service.getProposal(pF3.id)).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "evolution_worktree_missing", retryable: false } });

    // F4a: Concurrent commit advances main HEAD during failed merge -> never force-resets, persists non-retryable git_merge_cleanup_failed.
    const hF4a = createHarness();
    const { p: pF4a, approval: aF4a } = await prepareApproved(hF4a, "assistant/src/agent/f4a.ts", "F4a_concurrent_head");
    const preHeadA = git(hF4a.repoRoot, ["rev-parse", "HEAD"]);
    const mainRefA = git(hF4a.repoRoot, ["symbolic-ref", "HEAD"]);
    const concurrentSha = git(hF4a.repoRoot, ["commit-tree", git(hF4a.repoRoot, ["rev-parse", "HEAD^{tree}"]), "-p", preHeadA, "-m", "concurrent commit"]);
    fs.writeFileSync(path.join(hF4a.repoRoot, ".git/hooks/pre-merge-commit"), `#!/bin/sh\ngit update-ref "${mainRefA}" "${concurrentSha}"\necho "concurrent fail" >&2\nexit 1\n`, { mode: 0o755 });
    await expect(hF4a.service.applyApprovedProposal(pF4a.id, aF4a.id)).rejects.toThrow(/safe repository recovery could not be verified|Manual intervention/i);
    expect(git(hF4a.repoRoot, ["rev-parse", "HEAD"])).toBe(concurrentSha);
    expect(hF4a.service.getProposal(pF4a.id)).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "git_merge_cleanup_failed", retryable: false } });
    expect(hF4a.db.listAuditEvents(50).find((ev) => ev.eventType === "evolution.merge_failed")?.payload).toMatchObject({ cleanupVerified: false, cleanupFailureCause: "concurrent_head_moved", postFailHeadSha: concurrentSha });
    await expect(hF4a.service.applyApprovedProposal(pF4a.id, aF4a.id)).rejects.toThrow(/non-retryable|manual intervention/i);

    // F4b: git merge --abort fails (locked index) -> persists non-retryable git_merge_cleanup_failed.
    const hF4b = createHarness();
    const { p: pF4b, approval: aF4b } = await prepareApproved(hF4b, "assistant/src/agent/f4b.ts", "F4b_abort_fail");
    const lockPath = path.join(hF4b.repoRoot, ".git/index.lock");
    fs.writeFileSync(path.join(hF4b.repoRoot, ".git/hooks/pre-merge-commit"), `#!/bin/sh\ntouch "${lockPath}"\necho "locked abort fail" >&2\nexit 1\n`, { mode: 0o755 });
    try {
      await expect(hF4b.service.applyApprovedProposal(pF4b.id, aF4b.id)).rejects.toThrow(/merge --abort failed|Manual intervention/i);
      expect(hF4b.service.getProposal(pF4b.id)).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "git_merge_cleanup_failed", retryable: false } });
      expect(hF4b.db.listAuditEvents(50).find((ev) => ev.eventType === "evolution.merge_failed")?.payload).toMatchObject({ cleanupVerified: false, cleanupFailureCause: "merge_abort_failed", mergeAbortOk: false });
      await expect(hF4b.service.applyApprovedProposal(pF4b.id, aF4b.id)).rejects.toThrow(/non-retryable|manual intervention/i);
    } finally {
      fs.rmSync(lockPath, { force: true });
    }

    // F5: Dynamic secret in Git merge stderr is redacted before evolution.merge_failed, evolution.apply_blocked, proposal state, and thrown error.
    const canary = "live-dyn-canary-secret-904218";
    const hF5 = createHarness({ getDynamicSecrets: () => [canary] });
    const { p: pF5, approval: aF5 } = await prepareApproved(hF5, "assistant/src/agent/f5.ts", "F5_secret_redaction");
    fs.writeFileSync(path.join(hF5.repoRoot, ".git/hooks/pre-merge-commit"), `#!/bin/sh\necho "fatal: auth failed for ${canary}" >&2\nexit 1\n`, { mode: 0o755 });
    let errMsg = "";
    try { await hF5.service.applyApprovedProposal(pF5.id, aF5.id); } catch (e) { errMsg = e instanceof Error ? e.message : String(e); }
    expect(errMsg).toContain("[REDACTED:LIVE_SECRET]");
    expect(errMsg).not.toContain(canary);
    const savedF5 = hF5.service.getProposal(pF5.id)!;
    expect(savedF5.applyBlock?.reason).toContain("[REDACTED:LIVE_SECRET]");
    expect(JSON.stringify(savedF5)).not.toContain(canary);
    const auditsF5 = hF5.db.listAuditEvents(50);
    for (const type of ["evolution.merge_failed", "evolution.apply_blocked"]) {
      const ev = auditsF5.find((item) => item.eventType === type);
      expect(ev).toBeTruthy();
      expect(JSON.stringify(ev)).toContain("[REDACTED:LIVE_SECRET]");
      expect(JSON.stringify(ev)).not.toContain(canary);
    }
  });

  test("F4 MERGE_HEAD query failures (exit 128 and spawn ENOENT) fail closed before merge and after merge cleanup", async () => {
    const realGit = Bun.which("git")!;
    const withGitShim = async (body: (binDir: string) => string, isolatePath: boolean, fn: () => Promise<void>) => {
      const binDir = makeTempDir("alcor-git-shim-");
      const shimPath = path.join(binDir, "git");
      const prevPath = process.env.PATH ?? "";
      fs.writeFileSync(shimPath, `#!/bin/sh\nORIG_PATH="${prevPath}"\nREAL_GIT="${realGit}"\nSHIM="${shimPath}"\n${body(binDir)}\nPATH="$ORIG_PATH" exec "$REAL_GIT" "$@"\n`, { mode: 0o755 });
      process.env.PATH = isolatePath ? binDir : `${binDir}${path.delimiter}${prevPath}`;
      try { await fn(); } finally { process.env.PATH = prevPath; }
    };

    // F4c: merge --abort succeeds, HEAD unchanged, tree clean, but post-cleanup MERGE_HEAD query exits 128 -> non-retryable git_merge_cleanup_failed.
    const h128 = createHarness();
    const { p: p128, approval: a128 } = await prepareApprovedProposal(h128, "assistant/src/agent/f4c.ts", "F4c_post_128");
    fs.writeFileSync(path.join(h128.repoRoot, ".git/hooks/pre-merge-commit"), "#!/bin/sh\necho 'hook fail' >&2\nexit 1\n", { mode: 0o755 });
    await withGitShim((dir) => [
      `if [ "$*" = "merge --abort" ]; then PATH="$ORIG_PATH" "$REAL_GIT" "$@"; rc=$?; : > "${dir}/armed"; exit $rc; fi`,
      `if [ "$*" = "rev-parse --verify --quiet MERGE_HEAD" ] && [ -f "${dir}/armed" ]; then echo "fatal: rev-parse failed" >&2; exit 128; fi`,
    ].join("\n"), false, async () => {
      await expect(h128.service.applyApprovedProposal(p128.id, a128.id)).rejects.toThrow(/failed to inspect MERGE_HEAD|Manual intervention/i);
    });
    expect(h128.service.getProposal(p128.id)).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "git_merge_cleanup_failed", retryable: false } });
    expect(h128.db.listAuditEvents(50).find((ev) => ev.eventType === "evolution.merge_failed")?.payload).toMatchObject({ cleanupVerified: false, cleanupFailureCause: "merge_head_check_failed", mergeAbortOk: true });
    await expect(h128.service.applyApprovedProposal(p128.id, a128.id)).rejects.toThrow(/non-retryable|manual intervention/i);

    // F4d: merge --abort succeeds and postHead succeeds, then post-cleanup MERGE_HEAD query fails to spawn (ENOENT) -> non-retryable git_merge_cleanup_failed.
    const hSpawn = createHarness();
    const { p: pSpawn, approval: aSpawn } = await prepareApprovedProposal(hSpawn, "assistant/src/agent/f4d.ts", "F4d_post_spawn");
    fs.writeFileSync(path.join(hSpawn.repoRoot, ".git/hooks/pre-merge-commit"), "#!/bin/sh\necho 'hook fail' >&2\nexit 1\n", { mode: 0o755 });
    await withGitShim((dir) => [
      `if [ "$*" = "merge --abort" ]; then PATH="$ORIG_PATH" "$REAL_GIT" "$@"; rc=$?; : > "${dir}/armed"; exit $rc; fi`,
      `if [ "$*" = "rev-parse --verify HEAD" ] && [ -f "${dir}/armed" ]; then PATH="$ORIG_PATH" "$REAL_GIT" "$@"; rc=$?; /bin/rm -f "$SHIM"; exit $rc; fi`,
    ].join("\n"), true, async () => {
      await expect(hSpawn.service.applyApprovedProposal(pSpawn.id, aSpawn.id)).rejects.toThrow(/failed to inspect MERGE_HEAD|Manual intervention/i);
    });
    expect(hSpawn.service.getProposal(pSpawn.id)).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "git_merge_cleanup_failed", retryable: false } });
    expect(hSpawn.db.listAuditEvents(50).find((ev) => ev.eventType === "evolution.merge_failed")?.payload).toMatchObject({ cleanupVerified: false, cleanupFailureCause: "merge_head_check_failed", mergeAbortOk: true });
    await expect(hSpawn.service.applyApprovedProposal(pSpawn.id, aSpawn.id)).rejects.toThrow(/non-retryable|manual intervention/i);

    // F4e: Pre-merge MERGE_HEAD check fails (exit 128 and spawn ENOENT) -> refuses to enter merge, leaves HEAD untouched, retry succeeds once healthy.
    const hPre = createHarness();
    const preHead = git(hPre.repoRoot, ["rev-parse", "HEAD"]);
    const { p: pPre, approval: aPre } = await prepareApprovedProposal(hPre, "assistant/src/agent/f4e.ts", "F4e_pre_check");
    await withGitShim(() => `if [ "$*" = "rev-parse --verify --quiet MERGE_HEAD" ]; then echo "fatal: pre-merge rev-parse 128" >&2; exit 128; fi`, false, async () => {
      await expect(hPre.service.applyApprovedProposal(pPre.id, aPre.id)).rejects.toThrow(/MERGE_HEAD/i);
    });
    expect(git(hPre.repoRoot, ["rev-parse", "HEAD"])).toBe(preHead);
    expect(hPre.service.getProposal(pPre.id)).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "main_repo_status_failed", retryable: true } });
    await withGitShim(() => `if [ "$*" = "status --porcelain --untracked-files=no" ]; then PATH="$ORIG_PATH" "$REAL_GIT" "$@"; rc=$?; /bin/rm -f "$SHIM"; exit $rc; fi`, true, async () => {
      await expect(hPre.service.applyApprovedProposal(pPre.id, aPre.id)).rejects.toThrow(/MERGE_HEAD/i);
    });
    expect(git(hPre.repoRoot, ["rev-parse", "HEAD"])).toBe(preHead);
    expect(hPre.service.getProposal(pPre.id)).toMatchObject({ status: "apply_blocked", requiresManualIntervention: true, applyBlock: { code: "main_repo_status_failed", retryable: true } });
    expect((await hPre.service.applyApprovedProposal(pPre.id, aPre.id)).status).toBe("applied");
  }, 15_000);
});
