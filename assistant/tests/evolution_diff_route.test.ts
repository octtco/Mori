import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { newFilePatch } from "../src/agent/orchestration/evolution_diff.ts";
import { SelfEvolutionService, SELF_EVOLUTION_STATE_KEY } from "../src/agent/orchestration/self_evolution_service.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { completedReview } from "./fixtures/evolution_review.ts";

const secret = "private-canary-not-a-standard-token";
const sample = "assistant/src/agent/sample.ts";
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "evolution-diff-"));
  const repoRoot = path.join(dataDir, "repo");
  fs.mkdirSync(path.join(repoRoot, "assistant/src/agent"), { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd });
  git(repoRoot, "init", "-b", "main");
  git(repoRoot, "config", "user.email", "test@example.com");
  git(repoRoot, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repoRoot, sample), "original\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-m", "initial");
  const db = new KernelDatabase({ dataDir, migrationsDir: path.resolve(import.meta.dir, "../migrations") });
  cleanups.push(() => { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const ledger = new SideEffectLedger(db);
  const makeService = () => new SelfEvolutionService({
    db, ledger, dataDir, repoRoot, getDynamicSecrets: () => [secret],
    verifyCommandRunner: async () => ({ ok: true, exitCode: 0, output: "ok", durationMs: 1 }),
  });
  const service = makeService();
  const { id } = service.createProposal({
    title: "Review safe changes", summary: "Sample", rationale: "Test patch",
    evidenceRefs: ["trace:diff"], implementerAgentId: "codex",
  });
  const root = service.prepareWorktree(id).worktreePath!;
  const write = (file: string, value: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), value);
  };
  return { service, makeService, db, ledger, id, dataDir, git, root, write };
}

test("live patch fences paths, omits symlinks and binary files and redacts before display", () => {
  const { service, id, root, write } = fixture();
  write(sample, "changed\n" + secret + "\n");
  write("assistant/src/kernel/private.ts", "forbidden");
  write("assistant/src/agent/.env", "forbidden");
  write("assistant/src/agent/new.ts", "one\ntwo\n");
  write("assistant/src/agent/data.bin", "\0forbidden");
  write("assistant/src/agent/huge.ts", "x".repeat(262145));
  fs.symlinkSync("sample.ts", path.join(root, "assistant/src/agent/link.ts"));
  const result = service.getProposalDiff(id)!;
  expect(result).toMatchObject({ source: "worktree", totalFiles: 2, totalAdditions: 4, totalDeletions: 1 });
  expect(result.files.map(f => f.status)).toEqual(["modified", "added"]);
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(JSON.stringify(result)).not.toContain("forbidden");
});

test("newFilePatch rejects a symlinked parent without a worktree precheck", () => {
  const { root, dataDir } = fixture();
  fs.writeFileSync(path.join(dataDir, "escape.txt"), "outside\n");
  fs.symlinkSync(dataDir, path.join(root, "sub"));
  expect(newFilePatch(root, "sub/escape.txt")).toBeNull();
});

test("newFilePatch rejects symlinked leaves, roots and non-canonical paths", () => {
  const { root, write } = fixture();
  write("sub/file", "inside\n");
  fs.symlinkSync("file", path.join(root, "sub/link"));
  fs.symlinkSync("sub", path.join(root, "alias"));
  expect(newFilePatch(root, "sub/file")).toContain("+inside");
  expect(newFilePatch(path.join(root, "alias"), "file")).toBeNull();
  for (const file of ["sub/link", "", "/sub/file", "sub/file/", "sub//file", "sub/./file",
    "sub/../sub/file", "../" + path.basename(root) + "/sub/file", "sub/file\0extra", "sub\\file"]) {
    expect(newFilePatch(root, file)).toBeNull();
  }
});

test("openat rejects a parent replaced by a symlink after opening the root", () => {
  const { root, dataDir, write } = fixture();
  write("sub/escape.txt", "inside\n");
  fs.writeFileSync(path.join(dataDir, "escape.txt"), "outside\n");
  const sub = path.join(root, "sub");
  const open = fs.openSync;
  const spy = spyOn(fs, "openSync").mockImplementationOnce((...args) => {
    const fd = open(...args);
    fs.renameSync(sub, path.join(root, "original"));
    fs.symlinkSync(dataDir, sub);
    return fd;
  });
  try {
    expect(newFilePatch(root, "sub/escape.txt")).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toBe(fs.realpathSync(root));
  } finally {
    spy.mockRestore();
  }
});

test("live diff rejects a symlinked worktrees directory inside evolutionDir", () => {
  const { root, service, id } = fixture();
  const managed = path.dirname(root);
  fs.renameSync(managed, managed + "-original");
  fs.symlinkSync(managed + "-original", managed);
  expect(service.getProposalDiff(id)?.source).toBe("unavailable");
});

test("live diff keeps tracked changes and only scans the first 64 untracked files", () => {
  const { service, id, write } = fixture();
  write(sample, "tracked\n");
  for (let i = 0; i < 70; i++) write(`assistant/src/agent/new-${100 + i}.ts`, "new\n");
  const result = service.getProposalDiff(id)!;
  expect(result).toMatchObject({ source: "worktree", totalFiles: 65, truncated: true });
  expect(result.files[0]!.diff).toContain("+tracked");
  expect(result.files.at(-1)!.path).toBe("assistant/src/agent/new-163.ts");
});

test("untracked byte budget counts binary reads and stops before a file that would overflow", () => {
  const { service, id, write } = fixture();
  const block = "界".repeat(80 * 1024); // 240 KiB in UTF-8
  write("assistant/src/agent/0.bin", "\0" + block);
  for (let i = 1; i <= 9; i++) write(`assistant/src/agent/${i}.ts`, block);
  write("assistant/src/agent/last.ts", "must not resume\n");
  const result = service.getProposalDiff(id)!;
  expect(result).toMatchObject({ source: "worktree", totalFiles: 7, totalAdditions: 7, truncated: true });
  expect(result.files.at(-1)!.path).toBe("assistant/src/agent/7.ts");
});

test("counts survive per-file and combined limits, including a secret crossing the cut", () => {
  const { service, id, write } = fixture();
  for (let i = 0; i < 7; i++) write("assistant/src/agent/file" + i, (secret + "\n").repeat(1800));
  const result = service.getProposalDiff(id)!;
  expect(result.totalAdditions).toBe(12600);
  expect(JSON.stringify(result)).not.toContain("private-canary");
  for (let i = 0; i < 7; i++) write("assistant/src/agent/file" + i, "abcde\n".repeat(6000));
  const large = service.getProposalDiff(id)!;
  expect(large).toMatchObject({ totalFiles: 7, totalAdditions: 42000, truncated: true });
  expect(large.files[0]!.diff.length).toBe(32768);
  expect(large.files.every(f => f.truncated)).toBe(true);
  expect(large.files.reduce((n, f) => n + f.diff.length, 0)).toBe(180000);
  expect(large.files[6]).toMatchObject({ diff: "", additions: 6000, truncated: true });
});

test("post-budget sections retain counts and path fences, with at most 100 visible files", () => {
  const { service, id, dataDir, root } = fixture();
  fs.rmSync(root, { recursive: true });
  const patch = path.join(dataDir, "evolution", id, "recovery.patch");
  fs.mkdirSync(path.dirname(patch), { recursive: true });
  const section = (name: string, line = "new") =>
    `diff --git a/${name} b/${name}\n@@ -1 +1 @@\n-old\n+${line}\n`;
  const small = Array.from({ length: 101 }, (_, i) => section(`assistant/src/agent/small-${i}.ts`));
  fs.writeFileSync(patch, small.join(""));
  expect(service.getProposalDiff(id)).toMatchObject({ totalFiles: 100, truncated: true, totalAdditions: 100 });
  const large = Array.from({ length: 6 }, (_, i) => section(`assistant/src/agent/big-${i}.ts`, "x".repeat(33_000)));
  fs.writeFileSync(patch, large.join("") + section("assistant/src/kernel/db.ts")
    + section("assistant/src/agent/" + secret) + small.join(""));
  const result = service.getProposalDiff(id)!;
  expect(result).toMatchObject({ totalFiles: 100, totalAdditions: 100, totalDeletions: 100, truncated: true });
  expect(result.files[6]).toMatchObject({ path: "assistant/src/agent/small-0.ts", diff: "", truncated: true });
  expect(result.files.at(-1)).toMatchObject({ path: "assistant/src/agent/small-93.ts", diff: "", additions: 1, deletions: 1 });
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(JSON.stringify(result)).not.toContain("kernel");
});

test("recovery patch rechecks both paths and refuses traversal and symlink escape", () => {
  const { service, id, dataDir, root, db, makeService } = fixture();
  fs.rmSync(root, { recursive: true });
  const patch = path.join(dataDir, "evolution", id, "recovery.patch");
  fs.mkdirSync(path.dirname(patch), { recursive: true });
  fs.writeFileSync(patch, "diff --git a/" + sample + " b/" + sample + "\n@@ -0,0 +1 @@\n+" + secret
    + "\ndiff --git a/assistant/src/kernel/db.ts b/" + sample + "\n+forbidden\n");
  const saved = service.getProposalDiff(id)!;
  expect(saved).toMatchObject({ source: "recovery_patch", totalFiles: 1, totalAdditions: 1 });
  expect(JSON.stringify(saved)).not.toContain("forbidden");
  expect(JSON.stringify(saved)).not.toContain(secret);
  const outside = path.join(dataDir, "outside.patch");
  fs.renameSync(patch, outside);
  fs.symlinkSync(outside, patch);
  expect(service.getProposalDiff(id)?.source).toBe("unavailable");
  const state = JSON.parse(db.getState(SELF_EVOLUTION_STATE_KEY)!);
  state.proposals[0].recoveryPatchPath = outside;
  db.setState(SELF_EVOLUTION_STATE_KEY, JSON.stringify(state));
  expect(makeService().getProposalDiff(id)?.source).toBe("unavailable");
});

test("recovery rejects a symlinked parent even when its target is inside evolutionDir", () => {
  const { service, id, dataDir, root } = fixture();
  fs.rmSync(root, { recursive: true });
  const evolutionDir = path.join(dataDir, "evolution");
  const target = path.join(evolutionDir, "other-proposal");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "recovery.patch"), "diff --git a/" + sample + " b/" + sample + "\n");
  fs.symlinkSync(target, path.join(evolutionDir, id));
  expect(service.getProposalDiff(id)).toMatchObject({ source: "unavailable", files: [] });
});

test("recovery prefix marks a cut file and never displays partial final lines or unsafe metadata", () => {
  const { service, id, dataDir, root } = fixture();
  fs.rmSync(root, { recursive: true });
  const file = path.join(dataDir, "evolution", id, "recovery.patch");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = "diff --git a/" + sample + " b/" + sample + "\n";
  const patch = header + "new file mode 120000\n+unsafe-link\n"
    + header + "rename from assistant/src/kernel/db.ts\n+unsafe-rename\n"
    + header + "@@ -0,0 +1,2 @@\n+ok\n+partial" + "x".repeat(512 * 1024);
  fs.writeFileSync(file, patch);
  const result = service.getProposalDiff(id)!;
  expect(result).toMatchObject({ source: "recovery_patch", totalFiles: 1, truncated: true });
  expect(result.files[0]).toMatchObject({ diff: header + "@@ -0,0 +1,2 @@\n+ok\n", additions: 1, truncated: true });
});

test("approval and blocked apply stay pinned to the verified commits despite worktree drift", async () => {
  const { service, id, write, root, git, db, ledger, dataDir, makeService } = fixture();
  write(sample, "verified\n");
  git(root, "commit", "-am", "verified change");
  const verified = await service.verifyWorktree(id);
  service.recordCrossReview(id, completedReview(db, verified, "Approved", [], "claude-code"));
  const { approval } = service.requestMergeApproval(id);
  write(sample, "dirty\n");
  write("assistant/src/agent/new.ts", "untracked\n");
  const snapshot = service.getProposalDiff(id)!;
  expect(snapshot).toMatchObject({ source: "worktree", headSha: verified.headSha, totalFiles: 1, truncated: false });
  expect(snapshot.files[0]!.diff).toContain("+verified");
  expect(JSON.stringify(snapshot)).not.toContain("dirty");
  git(root, "commit", "-am", "drift");
  ledger.resolveApproval(approval.id, "approved", "OK");
  await expect(service.applyApprovedProposal(id, approval.id)).rejects.toThrow();
  expect(service.getProposal(id)?.status).toBe("apply_blocked");
  expect(service.getProposalDiff(id)).toEqual(snapshot);
  const patch = path.join(dataDir, "evolution", id, "recovery.patch");
  fs.mkdirSync(path.dirname(patch), { recursive: true });
  fs.writeFileSync(patch, "diff --git a/" + sample + " b/" + sample + "\n@@ -0,0 +1 @@\n+stale\n");
  const state = JSON.parse(db.getState(SELF_EVOLUTION_STATE_KEY)!);
  state.proposals[0].headSha = "invalid";
  db.setState(SELF_EVOLUTION_STATE_KEY, JSON.stringify(state));
  expect(makeService().getProposalDiff(id)).toMatchObject({ source: "unavailable", files: [] });
});

test("hardlinks are excluded from both tracked and untracked previews", () => {
  const { service, id, root, write } = fixture();
  write(sample, "hardlinked\n");
  fs.linkSync(path.join(root, sample), path.join(root, "assistant/src/agent/link.ts"));
  expect(service.getProposalDiff(id)).toMatchObject({ source: "worktree", files: [], truncated: true });
  write("assistant/src/agent/other.ts", "safe\n");
  service.rejectProposal(id);
  const saved = service.getProposalDiff(id)!;
  expect(saved).toMatchObject({ source: "recovery_patch", totalFiles: 1, truncated: true });
  expect(JSON.stringify(saved)).not.toContain("hardlinked");
});

test("recovery rejects forbidden, inconsistent or malformed paths and decodes Git quoting", () => {
  const { service, id, root, dataDir } = fixture();
  fs.rmSync(root, { recursive: true });
  const file = path.join(dataDir, "evolution", id, "recovery.patch");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = "diff --git a/" + sample + " b/" + sample + "\n";
  for (const meta of [
    '--- "a/assistant/src/kernel/db.ts"\n+++ "b/' + sample + '"',
    '--- "a/' + sample + '"\n+++ "b/assistant/src/\\153ernel/db.ts"',
    "--- a/" + sample + "\n+++ b/assistant/src/agent/other.ts",
    'rename from "' + sample + '"\nrename to "assistant/src/agent/other.ts"',
    'copy from "assistant/src/kernel/db.ts"\ncopy to "' + sample + '"',
    '--- "a/' + sample + '"\n+++ "b/unterminated',
  ]) {
    fs.writeFileSync(file, header + meta + "\n@@ -0,0 +1 @@\n+forbidden\n");
    expect(service.getProposalDiff(id)).toMatchObject({ source: "recovery_patch", files: [], truncated: true });
  }
  const encoded = "assistant/src/agent/\\160rivate-canary-not-a-standard-token";
  fs.writeFileSync(file, 'diff --git "a/' + encoded + '" "b/' + encoded + '"\nnew file mode 100644\n');
  expect(service.getProposalDiff(id)).toMatchObject({ files: [], truncated: true });
  const old = "assistant/src/agent/old name.ts";
  const next = 'assistant/src/agent/\\346\\226\\260 \\"name\\".ts';
  for (const op of ["rename", "copy"]) {
    fs.writeFileSync(file, 'diff --git a/' + old + ' "b/' + next + '"\n'
      + op + ' from ' + old + '\n' + op + ' to "' + next + '"\n'
      + '--- a/' + old + '\t\n+++ "b/' + next + '"\n@@ -1 +1 @@\n-old\n+new\n');
    expect(service.getProposalDiff(id)).toMatchObject({
      truncated: false, files: [{ path: 'assistant/src/agent/新 "name".ts', additions: 1, deletions: 1 }],
    });
  }
});

test("binary patch bodies are omitted and hunk lines resembling metadata count", () => {
  const { service, id, root, dataDir } = fixture();
  fs.rmSync(root, { recursive: true });
  const file = path.join(dataDir, "evolution", id, "recovery.patch");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = "diff --git a/" + sample + " b/" + sample + "\n";
  for (const marker of ["GIT binary patch", "Binary files a/" + sample + " and b/" + sample + " differ"]) {
    fs.writeFileSync(file, header + marker + "\nliteral 9\n+encodedBytes\n");
    expect(service.getProposalDiff(id)).toMatchObject({
      truncated: true, files: [{ diff: "", truncated: true, additions: 0, deletions: 0 }],
    });
  }
  fs.writeFileSync(file, header + "--- a/" + sample + "\n+++ b/" + sample + "\n@@ -1 +1 @@\n--- old\n+++ new\n");
  expect(service.getProposalDiff(id)).toMatchObject({ totalAdditions: 1, totalDeletions: 1, truncated: false });
});

test("recovered new files preserve empty content and final newline semantics", () => {
  const { service, id, write } = fixture();
  write("assistant/src/agent/empty.ts", "");
  write("assistant/src/agent/end.ts", "one\n");
  write('assistant/src/agent/no "newline".ts', "two");
  const live = service.getProposalDiff(id)!;
  service.rejectProposal(id);
  const saved = service.getProposalDiff(id)!;
  expect(saved).toMatchObject({ source: "recovery_patch", totalFiles: 3, totalAdditions: 2, truncated: false });
  expect(saved.files).toEqual(live.files);
  expect(saved.files[0]!.diff).not.toContain("@@");
  expect(saved.files[2]!.diff).toContain("\\ No newline at end of file");
});

test("applied proposal reads its merged commit after cleanup", async () => {
  const { service, id, db, ledger, git, root, write } = fixture();
  write(sample, "fixed\n");
  git(root, "commit", "-am", "change");
  const verified = await service.verifyWorktree(id);
  service.recordCrossReview(id, completedReview(db, verified, "Approved", [], "claude-code"));
  const { approval } = service.requestMergeApproval(id);
  ledger.resolveApproval(approval.id, "approved", "OK");
  await service.applyApprovedProposal(id, approval.id);
  expect(fs.existsSync(root)).toBe(false);
  expect(service.getProposalDiff(id)).toMatchObject({ source: "merged_commit", totalAdditions: 1, totalDeletions: 1 });
});

test("GET diff disables caches and distinguishes missing resources and service", async () => {
  const { service, id } = fixture();
  const get = (key: string, selfEvolution?: SelfEvolutionService) => {
    const url = new URL("http://localhost/api/evolution/proposals/" + key + "/diff");
    return handleApiRequest(new Request(url), url, { selfEvolution } as Parameters<typeof handleApiRequest>[2]);
  };
  const response = await get(id, service);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("vary")).toContain("Authorization");
  expect(await response.json()).toMatchObject({ diff: { proposalId: id } });
  expect((await get("missing", service)).status).toBe(404);
  expect((await get(id)).status).toBe(503);
});
