import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MarkdownVault, parseVaultMarkdown, serializeVaultMarkdown } from "../src/agent/cognition/markdown_vault.ts";
import { sanitizeSegment } from "../src/agent/cognition/vault_identity.ts";
import { runDefaultVerifyCommand } from "../src/agent/orchestration/evolution_git.ts";
import { validateEvolutionPatchPaths } from "../src/agent/orchestration/evolution_path_fence.ts";
import { createSafeDaemonReloader } from "../src/agent/orchestration/evolution_reload.ts";
import { SELF_EVOLUTION_STATE_KEY, SelfEvolutionService } from "../src/agent/orchestration/self_evolution_service.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cross-review-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function boot() {
  const env = { ASSISTANT_DISABLE_KEYCHAIN: "1" };
  const root = tempDir();
  const config = loadConfig(["--provider=mock", "--data-dir", path.join(root, "data")], env);
  const app = bootstrapAssistant(config, { env, repoRoot: root, disableHttpServer: true, disableBackgroundTimers: true });
  cleanup.push(() => app.shutdownGracefully());
  return app;
}

const draft = {
  title: "Review regression", summary: "Test startup isolation", rationale: "Preserve paused state",
  evidenceRefs: ["trace:regression"],
};

test("P0-1: architecture helpers and boot snapshots are immutable, bootstrap stays outside the allowlist", () => {
  for (const file of [
    "arch_guard.test.ts", "bootstrap_order.test.ts", "support/architecture",
    "support/architecture/dependency_graph.ts", "support/architecture/module_boundaries.ts",
    "support/ARCHITECTURE/nested/guard.ts",
  ]) {
    const result = validateEvolutionPatchPaths([`assistant/tests/${file}`]);
    expect(result.allowed, file).toBe(false);
    expect(result.violations[0]?.code, file).toBe("forbidden_arch_guard");
  }
  expect(validateEvolutionPatchPaths(["assistant/src/bootstrap/lifecycle.ts"]).violations[0]?.code).toBe("outside_allowlist");
  expect(validateEvolutionPatchPaths(["assistant/tests/support/architecture_notes.ts"]).allowed).toBe(true);
});

test("P0-3: dot segments cannot move project or side chat documents outside their visibility roots", () => {
  expect([".", "..", "../escape", "...foo...", "rule_abc-123", "v1.2"].map(sanitizeSegment))
    .toEqual(["item", "item", "escape", "foo", "rule_abc-123", "v1.2"]);
  const vault = new MarkdownVault(tempDir());
  for (const kind of ["project", "side_chat"] as const) {
    const write = vault.upsertWikiPage({
      slug: "entry", scope: {}, visibility: { kind, id: ".." }, title: "Entry", currentSection: "Current state",
    });
    if (!write.ok) throw new Error(write.reason);
    const root = kind === "project" ? path.join(vault.wikiDir, "projects") : vault.sideChatsDir;
    expect(path.dirname(write.document.filePath)).toBe(path.join(root, "item"));
    expect(fs.existsSync(write.document.filePath)).toBe(true);
  }
});

test("P0-3: forget and restored tombstones only remove the target snapshot directory", () => {
  for (const id of [".", ".."]) {
    const vault = new MarkdownVault(tempDir());
    const outside = path.join(vault.dataDir, "keep.txt");
    const sibling = path.join(vault.historyDir, "other", "v1.md");
    fs.mkdirSync(path.dirname(sibling));
    for (const file of [outside, sibling]) fs.writeFileSync(file, "keep");
    const write = vault.upsertRule({ id, key: "rule", scope: {}, visibility: { kind: "global" }, body: "Example" });
    if (!write.ok) throw new Error(write.reason);
    const file = write.document.filePath;
    const raw = fs.readFileSync(file, "utf8");
    const snapshots = path.join(vault.historyDir, "item");
    const seedSnapshot = () => {
      fs.mkdirSync(snapshots);
      fs.writeFileSync(path.join(snapshots, "v1.md"), raw);
    };
    const checkIsolation = () => {
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(snapshots)).toBe(false);
      for (const marker of [outside, sibling]) expect(fs.readFileSync(marker, "utf8")).toBe("keep");
    };
    seedSnapshot();
    expect(vault.revokeAndForget(id).revoked).toBe(true);
    checkIsolation();
    fs.writeFileSync(file, raw);
    seedSnapshot();
    expect(vault.enforceRevocationsOnDisk()).toEqual({ scrubbedFiles: 1, scrubbedSnapshots: 1 });
    checkIsolation();
  }
});

test("P1-1: verify kills a child that ignored SIGTERM before returning exit 124", async () => {
  const root = tempDir();
  const dir = path.join(root, "assistant");
  fs.mkdirSync(dir);
  // Bun runs this file directly, so the reported PID belongs to the child being signalled.
  fs.writeFileSync(path.join(dir, "verify.js"), `
    process.on("SIGTERM", () => console.log("ignored SIGTERM"));
    console.log("pid=" + process.pid);
    setTimeout(() => process.exit(9), 6000);
  `);
  const result = await runDefaultVerifyCommand(root, 500);
  expect(result).toMatchObject({ ok: false, exitCode: 124 });
  expect(result.output).toContain("ignored SIGTERM");
  expect(result.output).toContain("[verify timed out after 500ms]");
  const pid = Number(/pid=(\d+)/.exec(result.output)?.[1]);
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH|no such process/i);
}, 8000);

test("P1-2: numeric and reserved strings retain their types in vault frontmatter", () => {
  const fields = { id: "2026", title: "404", key: "12345", entityKey: "-1", syncClock: "3.14" };
  const now = new Date().toISOString();
  for (const currentStatus of ["0", "001", "~", "null", "true", "false"]) {
    const raw = serializeVaultMarkdown({
      ...fields, currentStatus, version: 1, kind: "rule", scope: {}, visibility: { kind: "global" },
      authority: "user_explicit", state: "active", classification: null, validFrom: null, validTo: null,
      body: "Keep strings intact", sourceRefs: [], supersedes: null, promotedTo: null, lastEventKey: null,
      createdAt: now, updatedAt: now,
    });
    expect(parseVaultMarkdown(raw, "other.md")).toMatchObject({
      ...fields, currentStatus, version: 1, state: "active", diagnostic: null,
    });
  }
});

test("P1-3: concurrent shutdown stops admission immediately, drains once and closes storage last", async () => {
  const app = boot();
  const work = spyOn(app.workSessions, "quiesce");
  const executor = spyOn(app.executorRouter, "dispose");
  const close = spyOn(app.db, "close");
  const browser = Promise.withResolvers<void>();
  let disposals = 0;
  app.browserAdapter.dispose = () => {
    disposals++;
    return browser.promise;
  };
  const first = app.shutdownGracefully(1000, "signal:SIGTERM");
  try {
    expect(app.shutdownGracefully(100, "second")).toBe(first);
    expect(() => app.runtime.assertAcceptingTurns()).toThrow(/paused/);
    app.shutdown();
    await Bun.sleep(0);
    expect(close).not.toHaveBeenCalled();
    const events = app.db.listAuditEvents(100).filter(event => event.eventType === "runtime.shutdown");
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ reason: "signal:SIGTERM" });
  } finally {
    browser.resolve();
    await first;
  }
  app.shutdown();
  expect(work).toHaveBeenCalledTimes(1);
  expect(executor).toHaveBeenCalledTimes(1);
  expect(disposals).toBe(1);
  expect(close).toHaveBeenCalledTimes(1);
});

test("P1-3: disposing the daemon reloader cancels every scheduled restart and blocks late schedules", async () => {
  const app = boot();
  const proposal = app.selfEvolution.createProposal(draft);
  const commands: string[] = [];
  const reloader = createSafeDaemonReloader({
    db: app.db, env: { ASSISTANT_AUTO_RELOAD_ON_EVOLUTION: "true" }, allowInTests: true, delayMs: 10,
    commandRunner: async (command) => { commands.push(command); return { exitCode: 0 }; },
  });
  expect(reloader.scheduleReload(proposal)).toBe(true);
  expect(reloader.scheduleReload(proposal)).toBe(true);
  reloader.dispose();
  expect(reloader.scheduleReload(proposal)).toBe(false);
  await Bun.sleep(40);
  expect(commands).toEqual([]);
});

test("P1-4: restore pause leaves persisted proposals, worktrees and missing-worktree sessions untouched", () => {
  const app = boot();
  const { db, config: { dataDir }, workSessions } = app;
  const proposal = app.selfEvolution.createProposal(draft);
  const trees = path.join(dataDir, "evolution", "worktrees");
  const worktreePath = path.join(trees, proposal.id);
  fs.mkdirSync(worktreePath, { recursive: true });
  const marker = path.join(worktreePath, "unmerged.txt");
  fs.writeFileSync(marker, "keep");
  const expired = {
    ...proposal, status: "needs_attention", worktreePath, requiresManualIntervention: true,
    retentionExpiresAt: new Date(0).toISOString(),
  };
  const stale = { ...proposal, id: "evo_stale", status: "rejected", requiresManualIntervention: true };
  const raw = JSON.stringify({ schemaVersion: 1, proposals: [expired, stale] });
  db.setState(SELF_EVOLUTION_STATE_KEY, raw);
  const missing = db.createSession({
    kind: "work", channel: "work", title: "Paused", dataClass: "personal",
    taskSpecJson: JSON.stringify({ goal: "review", worktreePath: path.join(trees, "missing") }),
  });
  db.updateSessionStatus(missing.id, "paused");
  const before = db.getSession(missing.id);
  const start = () => new SelfEvolutionService({ dataDir, db, repoRoot: path.dirname(dataDir), ledger: new SideEffectLedger(db) });
  db.setState("restore_paused", "true");
  const changes = () => db.raw.query("SELECT total_changes() AS count").get();
  const original = changes();
  const service = start();
  expect(service.getProposal(proposal.id)?.status).toBe("needs_attention");
  expect(service.pruneNeedsAttentionRetention()).toEqual([]);
  expect(workSessions.reconcileDeletedEvolutionWorktreeSessions(trees)).toEqual([]);
  expect(changes()).toEqual(original);
  expect(db.getState(SELF_EVOLUTION_STATE_KEY)).toBe(raw);
  expect(db.getSession(missing.id)).toEqual(before);
  expect(fs.readFileSync(marker, "utf8")).toBe("keep");

  db.deleteState("restore_paused");
  db.setState("pause_all_background", "true");
  const paused = start();
  expect(paused.getProposal(proposal.id)?.status).toBe("needs_attention");
  expect(fs.existsSync(marker)).toBe(true);
  db.deleteState("pause_all_background");
  expect(paused.pruneNeedsAttentionRetention()).toEqual([proposal.id]);
  expect(fs.existsSync(marker)).toBe(false);
  expect(workSessions.reconcileDeletedEvolutionWorktreeSessions(trees)).toEqual([missing.id]);
});
