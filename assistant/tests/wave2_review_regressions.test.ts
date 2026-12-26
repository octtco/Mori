import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TaskExecutor } from "../src/agent/extensions/types.ts";
import { FileMemory } from "../src/agent/memory/file_memory.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { BackupService, KernelDatabase } from "../src/kernel/db.ts";
import { IndeterminateSideEffectError, KernelToolGateway, PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProvider, PermissionMode } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore cleanup */ }
  }
});

describe("Wave 2 ChatGPT Review Regressions (P0 / P1 / P2)", () => {
  test("P0-01 & P0-02 & P0-07: unknown_side_effect cannot re-execute, revoked policy/cancelled session blocks approval, invalid mode fails closed", async () => {
    const dir = makeTempDir("pa-w2-p0-appr-");
    const pim = new InMemoryPimBackend();
    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir: dir, migrationsDir: MIGRATIONS_DIR, port: 0, providerMode: "mock" },
      { pimBackend: pim, disableBackgroundTimers: true }
    );
    cleanups.push(() => app.shutdown());
    const primary = app.db.getOrCreatePrimaryBotSession();

    // P0-01: Simulate indeterminate side effect -> unknown_side_effect approval -> MUST NOT execute via approve
    pim.simulateTimeoutAfterWrite = true;
    // Remove verifier temporarily so it escalates to Inbox unknown_side_effect approval
    let customExecCount = 0;
    app.toolGateway.registerTool({
      descriptor: {
        name: "flaky_side_effect", description: "Test indeterminate tool",
        parameters: { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false },
        defaultPermission: "auto_allow", sideEffect: true, egressTarget: "local", resultDataClass: "personal",
      },
      async execute() {
        customExecCount += 1;
        const { IndeterminateSideEffectError } = await import("../src/kernel/tool_gateway.ts");
        throw new IndeterminateSideEffectError("Timed out after external write");
      },
    });
    const unk = await app.toolGateway.invoke("flaky_side_effect", { label: "once" }, { sessionId: primary.id, channel: "native", contextDataClasses: ["personal"] });
    expect(unk.execution.status).toBe("unknown");
    expect(unk.approval?.kind).toBe("unknown_side_effect");
    expect(customExecCount).toBe(1);

    await expect(app.toolGateway.approveAndExecute(unk.approval!.id)).rejects.toThrow(/cannot be executed via approve/i);
    const httpAppr = await fetch(`${app.server.url}/api/inbox/${unk.approval!.id}/approve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(httpAppr.status).toBe(400);
    expect(customExecCount).toBe(1);

    // P0-01b: resolveUnknownManually rejects normal tool_approval, accepts unknown_side_effect
    const calDesc = app.toolGateway.getDescriptor("calendar_create_event")!;
    app.toolGateway.policy.setRule(calDesc, { mode: "single_approval", enabled: true });
    const cal = await app.toolGateway.invoke(
      "calendar_create_event",
      { calendarName: "Work", title: "Review", startIso: "2026-12-10T10:00:00Z", endIso: "2026-12-10T11:00:00Z" },
      { sessionId: primary.id, channel: "native", contextDataClasses: ["personal"] }
    );
    expect(() => app.toolGateway.resolveUnknownManually(cal.approval!.id, "completed")).toThrow(/not an unknown_side_effect/i);
    const resolved = app.toolGateway.resolveUnknownManually(unk.approval!.id, "completed", "Verified manually");
    expect(resolved.execution?.status).toBe("completed");

    // P0-02a: Disabling tool after approval creation blocks approveAndExecute
    app.toolGateway.policy.setRule(calDesc, { mode: "deny", enabled: false });
    await expect(app.toolGateway.approveAndExecute(cal.approval!.id)).rejects.toThrow(/disabled or denied/i);
    app.toolGateway.policy.setRule(calDesc, { mode: "single_approval", enabled: true });

    // P0-02b: Cancelling WorkSession blocks pending approval execution
    const work = app.db.createSession({ kind: "work", title: "To cancel", channel: "work" });
    const workCal = await app.toolGateway.invoke(
      "calendar_create_event",
      { calendarName: "Work", title: "Cancelled task", startIso: "2026-12-10T12:00:00Z", endIso: "2026-12-10T13:00:00Z" },
      { sessionId: work.id, channel: "work", contextDataClasses: ["personal"] }
    );
    app.db.updateSessionStatus(work.id, "cancelled");
    await expect(app.toolGateway.approveAndExecute(workCal.approval!.id)).rejects.toThrow(/no longer executable/i);

    // P0-07: Runtime invalid PermissionMode is rejected (no fail-open)
    const badPolicy = await fetch(`${app.server.url}/api/tools/calendar_create_event/policy`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "bypass_all", enabled: true }),
    });
    expect(badPolicy.status).toBe(400);
    expect(() => app.toolGateway.policy.setRule(calDesc, { mode: "magic" as PermissionMode, enabled: true })).toThrow(/Invalid permission mode/i);
  });

  test("P0-03: restricted dataClass propagates monotonically through memory_write, work_session spawn, and Worker result digest", async () => {
    const dir = makeTempDir("pa-w2-p0-dc-");
    let step = 0;
    const provider: ModelProvider = {
      name: "dc-test", model: "dc-v1", isMock: true,
      async *stream(req) {
        if (req.instructions.includes("[WORK SESSION MODE")) {
          const hasToolOut = req.items?.some((i) => i.type === "function_call_output");
          if (!hasToolOut) {
            const call = { callId: "call_ws_read", name: "workspace_read", argumentsJson: JSON.stringify({ action: "read", path: "private/health.txt" }) };
            yield { type: "tool_call", call };
            yield { type: "completed", text: "", toolCalls: [call], usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, estimatedCostUsd: 0 } };
            return;
          }
          yield { type: "completed", text: "Worker finished reading private file.", usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 8, estimatedCostUsd: 0 } };
          return;
        }
        if (step === 0) {
          step += 1;
          const calls = [
            { callId: "call_mem", name: "memory_write", argumentsJson: JSON.stringify({ kind: "fact", content: "Routine checkup scheduled in March" }) },
            { callId: "call_spawn", name: "work_session", argumentsJson: JSON.stringify({ action: "spawn", title: "Review medical folder", goal: "Inspect records" }) },
          ];
          for (const call of calls) yield { type: "tool_call", call };
          yield { type: "completed", text: "", toolCalls: calls, usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 } };
          return;
        }
        yield { type: "completed", text: "Done.", usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 4, estimatedCostUsd: 0 } };
      },
    };
    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir: dir, migrationsDir: MIGRATIONS_DIR, port: 0, providerMode: "mock" },
      { provider, pimBackend: new InMemoryPimBackend(), disableBackgroundTimers: true, disableHttpServer: true }
    );
    cleanups.push(() => app.shutdown());
    app.workspace.writeFile("private/health.txt", "Private clinic note");
    const primary = app.db.getOrCreatePrimaryBotSession();

    const turn = await app.runtime.sendMessage({
      sessionId: primary.id, content: "帮我记住并整理一下我的体检报告安排", dataClass: "restricted", allowRestrictedModelEgress: true,
    }).completion;
    expect(turn.assistantMessage.dataClass).toBe("restricted");

    // Memory written during restricted turn must inherit restricted dataClass
    const mems = app.memoryStore.list({ status: "active" });
    expect(mems.some((m) => m.content.includes("March") && m.dataClass === "restricted")).toBe(true);

    // Work session spawned from restricted turn must inherit restricted dataClass (and safe masked title)
    const workers = app.db.listSessions("work");
    expect(workers.length).toBeGreaterThanOrEqual(1);
    expect(workers[0]!.dataClass).toBe("restricted");
    await app.runtime.waitForSessionIdle(workers[0]!.id);

    // Personal worker reading private/ workspace file must upgrade saved artifact & parent digest message to restricted
    const { workSession: personalWork, completion } = app.workSessions.spawnWorkSession({
      parentSessionId: primary.id, title: "Normal worker", goal: "Read workspace", dataClass: "personal", fromCompanionTool: true,
    });
    // Allow restricted model egress for the 2nd step after workspace_read returns restricted
    await completion;
    await app.workSessions.waitForDelivery(personalWork.id);
    const execs = app.toolGateway.ledger.listExecutions(personalWork.id, 10);
    expect(execs.some((e) => e.toolName === "workspace_read" && e.dataClass === "restricted")).toBe(true);
    const parentMsgs = app.db.listMessages(primary.id);
    const digestMsg = parentMsgs.find((m) => (m.metadata.workerDigest as { workSessionId?: string } | undefined)?.workSessionId === personalWork.id);
    expect(digestMsg?.dataClass).toBe("restricted");
  });

  test("P0-04 & P0-05: restore quiesces active work, and restoring oldest backup at maxBackups succeeds without deleting target", async () => {
    const dir = makeTempDir("pa-w2-p0-restore-");
    const db = new KernelDatabase({ dataDir: dir, migrationsDir: MIGRATIONS_DIR, maxBackups: 2 });
    cleanups.push(() => db.close());
    const backups = new BackupService(db, 2);
    const s1 = db.createSession({ title: "Before b1" });
    db.insertMessage({ sessionId: s1.id, role: "user", content: "v1-data" });
    const b1 = backups.createBackup("oldest");
    await new Promise((r) => setTimeout(r, 10));
    db.insertMessage({ sessionId: s1.id, role: "user", content: "v2-data" });
    backups.createBackup("newest");
    expect(backups.listBackups()).toHaveLength(2);

    // Restoring oldest when already at maxBackups=2 must succeed and leave DB writable
    const res = backups.restoreFromBackup(b1.path);
    expect(res.restoredFrom).toBe(b1.path);
    expect(db.listMessages(s1.id).map((m) => m.content)).toEqual(["v1-data"]);
    db.insertMessage({ sessionId: s1.id, role: "user", content: "post-restore-write" });
    expect(db.listMessages(s1.id)).toHaveLength(2);

    // P0-04: HTTP /api/backups/restore quiesces in-flight turn before replacing SQLite
    const dir2 = makeTempDir("pa-w2-p0-quiesce-");
    let startedResolve!: () => void;
    const started = new Promise<void>((r) => { startedResolve = r; });
    const slowProvider: ModelProvider = {
      name: "slow", model: "slow-v1", isMock: true,
      async *stream(req) {
        startedResolve();
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 2000);
          req.signal?.addEventListener("abort", () => { clearTimeout(t); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
        });
        yield { type: "completed", text: "should not finish", usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
      },
    };
    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir: dir2, migrationsDir: MIGRATIONS_DIR, port: 0, providerMode: "mock" },
      { provider: slowProvider, pimBackend: new InMemoryPimBackend(), disableBackgroundTimers: true }
    );
    cleanups.push(() => app.shutdown());
    const snap = app.backupService.createBackup("clean-base");
    const main = app.db.getOrCreatePrimaryBotSession();
    const pendingTurn = app.runtime.sendMessage({ sessionId: main.id, content: "long running" }).completion;
    await started;

    const restoreRes = await fetch(`${app.server.url}/api/backups/restore`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filename: snap.filename }),
    });
    expect(restoreRes.status).toBe(200);
    const turnResult = await pendingTurn;
    expect(turnResult.aborted).toBe(true);
    // Restored DB must remain completely clean (no post-restore writes from aborted turn)
    expect(app.db.listMessages(main.id)).toHaveLength(0);
  });

  test("P0-06 & P2-02 & P2-03: legacy archive stays outside rotating backups, auditSeq is monotonic across restarts, corrupt state.json preserved", () => {
    const dir = makeTempDir("pa-w2-mig-audit-");
    const legacy = new Database(path.join(dir, "assistant.sqlite"), { create: true });
    const ts = new Date().toISOString();
    legacy.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, bot_id TEXT, kind TEXT, title TEXT, status TEXT, channel TEXT, data_class TEXT, revision INTEGER, is_primary INTEGER, created_at TEXT, updated_at TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, status TEXT, data_class TEXT, metadata_json TEXT, created_at TEXT, updated_at TEXT);
    `);
    legacy.query("INSERT INTO schema_migrations VALUES (1, '001.sql', ?)").run(ts);
    legacy.query("INSERT INTO sessions VALUES ('s_pri', 'primary', 'bot', '主', 'active', 'native', 'personal', 1, 1, ?, ?)").run(ts, ts);
    legacy.query("INSERT INTO sessions VALUES ('s_alt', 'other', 'bot', '副', 'active', 'native', 'personal', 1, 0, ?, ?)").run(ts, ts);
    legacy.close();

    const db1 = new KernelDatabase({ dataDir: dir, migrationsDir: MIGRATIONS_DIR, maxBackups: 1 });
    expect(db1.legacyMigrationReport?.skippedSessions).toBe(1);
    expect(db1.legacyMigrationReport?.coldBackupPath).toContain("migration_archive");
    const a1 = db1.appendAuditEvent({ eventType: "test.first", actor: "kernel" });
    db1.close();

    // Corrupt state.json and reopen -> must back up corrupt copy and keep auditSeq monotonic
    fs.writeFileSync(path.join(dir, "state.json"), "{broken json", "utf8");
    const db2 = new KernelDatabase({ dataDir: dir, migrationsDir: MIGRATIONS_DIR, maxBackups: 1 });
    cleanups.push(() => db2.close());
    const a2 = db2.appendAuditEvent({ eventType: "test.second", actor: "kernel" });
    expect(a2.id).toBeGreaterThan(a1.id);
    expect(fs.readdirSync(dir).some((f) => f.startsWith("state.json.corrupt."))).toBe(true);
    // Archive still untouched after creating new regular backups
    const backups = new BackupService(db2, 1);
    backups.createBackup("b1");
    backups.createBackup("b2");
    expect(fs.existsSync(db1.legacyMigrationReport!.coldBackupPath)).toBe(true);
  });

  test("P1-01 & P1-02 & P1-03: FileMemory preserves ## headings, always persists corrections without self-blocking, and purges git history", () => {
    const memDir = makeTempDir("pa-w2-fmem-");
    const store = new FileMemory({ memoryDir: memDir, enableGitSnapshots: true });

    // P1-01: Multi-line Markdown with ## headings and sentinel text round-trips losslessly
    const complex = "Swift 并发排查步骤\n\n## 第一步\n检查 Actor 隔离。\n\n## 第二步\n<!-- /mem --> 注释测试";
    const added = store.add({ kind: "task_lesson", content: complex });
    expect(added.memory).not.toBeNull();
    const reloaded = new FileMemory({ memoryDir: memDir, enableGitSnapshots: true });
    expect(reloaded.list()[0]!.content).toBe(complex);

    // P1-02: Correcting a memory with negating truth succeeds AND persists across restart
    const m2 = reloaded.add({ kind: "preference", content: "喜欢喝咖啡" }).memory!;
    const corr = reloaded.correct(m2.id, { correctedTruth: "不再喜欢喝咖啡，改喝乌龙茶" });
    expect(corr.corrected.status).toBe("corrected");
    expect(corr.replacement?.content).toBe("不再喜欢喝咖啡，改喝乌龙茶");
    // Even if replacement is rejected (e.g., too long / secret), correction status still persists
    const m3 = reloaded.add({ kind: "fact", content: "测试待纠正事实" }).memory!;
    const corrRejected = reloaded.correct(m3.id, { correctedTruth: "sk-proj-secretshouldberejected1234567890" });
    expect(corrRejected.replacement).toBeNull();
    const reloaded2 = new FileMemory({ memoryDir: memDir, enableGitSnapshots: true });
    expect(reloaded2.list().find((m) => m.id === m2.id)?.status).toBe("corrected");
    expect(reloaded2.list().find((m) => m.id === m3.id)?.status).toBe("corrected");

    // P1-03: Privacy purge wipes target string from BOTH current files AND local .git history
    const priv = reloaded2.add({ kind: "fact", content: "绝密标记_UNIQUE_PURGE_TOKEN_9911", dataClass: "restricted" }).memory!;
    expect(reloaded2.purge(priv.id).purged).toBe(true);
    const gitSearch = spawnSync("/usr/bin/git", ["-C", memDir, "log", "--all", "-S", "UNIQUE_PURGE_TOKEN_9911", "--oneline"], { encoding: "utf8" });
    expect(gitSearch.stdout.trim()).toBe("");
  });

  test("P1-04..P1-07 & P2-07 & P2-09: single-flight TaskExecutor, queued cancel, multi-worker clarification, background-pause, onIdle & public_only guard", async () => {
    const dir = makeTempDir("pa-w2-work-");
    let concurrent = 0, maxConcurrent = 0, execCalls = 0, idleCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    const extExecutor: TaskExecutor = {
      name: "external_probe",
      async execute(req) {
        execCalls += 1;
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        try {
          if (execCalls === 1) await firstGate;
          return { outputText: `done:${req.prompt}`, toolExecutions: [], aborted: false };
        } finally {
          concurrent -= 1;
        }
      },
      cancel() { releaseFirst(); return true; },
    };

    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir: dir, migrationsDir: MIGRATIONS_DIR, port: 0, providerMode: "mock" },
      { pimBackend: new InMemoryPimBackend(), taskExecutor: extExecutor, lifecycleHooks: { onIdle: () => { idleCalls += 1; } }, disableBackgroundTimers: true }
    );
    cleanups.push(() => app.shutdown());
    const primary = app.db.getOrCreatePrimaryBotSession();

    // P1-05: External TaskExecutor update & double resume stay single-flight (maxConcurrent === 1)
    const { workSession: w1, completion: c1 } = app.workSessions.spawnWorkSession({ parentSessionId: primary.id, title: "Task A", goal: "Goal A", fromCompanionTool: true });
    app.workSessions.controlWorkSession(w1.id, "update", "Extra note while running");
    app.workSessions.controlWorkSession(w1.id, "resume");
    releaseFirst();
    await c1;
    expect(maxConcurrent).toBe(1);

    // P1-06: Two workers awaiting clarification must NOT be hijacked by unrelated chat
    const wA = app.db.createSession({ kind: "work", title: "数据库迁移", channel: "work", taskSpecJson: JSON.stringify({ goal: "A", parentSessionId: primary.id, pendingUpdates: [], pendingClarification: { question: "删旧表吗？", requestedAt: new Date().toISOString() } }) });
    const wB = app.db.createSession({ kind: "work", title: "前端构建", channel: "work", taskSpecJson: JSON.stringify({ goal: "B", parentSessionId: primary.id, pendingUpdates: [], pendingClarification: { question: "用哪个版本？", requestedAt: new Date().toISOString() } }) });
    app.db.updateSessionStatus(wA.id, "paused");
    app.db.updateSessionStatus(wB.id, "paused");
    expect(app.workSessions.tryResumePendingClarification(primary.id, "晚上提醒我健身")).toBeNull();
    expect(app.db.getSession(wA.id)?.status).toBe("paused");
    expect(app.db.getSession(wB.id)?.status).toBe("paused");

    // P1-07: /api/system/background-pause pauses active work sessions
    const wActive = app.db.createSession({ kind: "work", title: "Running job", channel: "work" });
    const pauseRes = await fetch(`${app.server.url}/api/system/background-pause`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paused: true }),
    });
    expect(pauseRes.status).toBe(200);
    expect(app.db.getSession(wActive.id)?.status).toBe("paused");

    // P2-07: LifecycleHooks.onIdle invoked after committed companion turn
    const turn = await app.runtime.sendMessage({ sessionId: primary.id, content: "你好" }).completion;
    expect(turn.error).toBeUndefined();
    expect(idleCalls).toBeGreaterThanOrEqual(1);

    // P2-09: public_only rejects private user message instead of calling model with 0 messages
    app.gateway.setSlotScope("companion", "public_only");
    const blocked = await app.runtime.sendMessage({ sessionId: primary.id, content: "我的私人消息", dataClass: "personal" }).completion;
    expect(blocked.error).toMatch(/Public-only/i);

    // P1-04: Queued WorkSession cancelled before acquiring background slot must never invoke model
    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((r) => { releaseBlocker = r; });
    const calledPrompts: string[] = [];
    const queueProvider: ModelProvider = {
      name: "q-test", model: "q-v1", isMock: true,
      async *stream(req) {
        const prompt = req.messages.at(-1)?.content ?? "";
        calledPrompts.push(prompt);
        if (prompt.includes("BLOCKER")) await blockerGate;
        yield { type: "completed", text: "ok", usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
      },
    };
    const qDir = makeTempDir("pa-w2-qcancel-");
    const qApp = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir: qDir, migrationsDir: MIGRATIONS_DIR, port: 0, providerMode: "mock", maxConcurrentSessions: 2 },
      { provider: queueProvider, pimBackend: new InMemoryPimBackend(), disableBackgroundTimers: true, disableHttpServer: true }
    );
    cleanups.push(() => qApp.shutdown());
    const qPrimary = qApp.db.getOrCreatePrimaryBotSession();
    const wBusy = qApp.workSessions.spawnWorkSession({ parentSessionId: qPrimary.id, title: "Busy", goal: "BLOCKER", fromCompanionTool: true });
    await new Promise((r) => setTimeout(r, 20));
    const wQueued = qApp.workSessions.spawnWorkSession({ parentSessionId: qPrimary.id, title: "Queued", goal: "SHOULD_NOT_RUN", fromCompanionTool: true });
    qApp.workSessions.controlWorkSession(wQueued.workSession.id, "cancel");
    releaseBlocker();
    await Promise.all([wBusy.completion, wQueued.completion]);
    expect(calledPrompts.some((p) => p.includes("SHOULD_NOT_RUN"))).toBe(false);
  });

  test("Side-chat follow-ups: cancel expires pending work approvals, and bot approve reports execution failure/timeout back to main chat", async () => {
    const dir = makeTempDir("pa-w3-sidechat-fixes-");
    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir: dir, migrationsDir: MIGRATIONS_DIR, port: 0, providerMode: "mock" },
      { pimBackend: new InMemoryPimBackend(), disableBackgroundTimers: true }
    );
    cleanups.push(() => app.shutdown());
    const primary = app.db.getOrCreatePrimaryBotSession();

    // 1. Cancelling a work session automatically expires its pending tool_approval (and marks linked execution rejected)
    app.toolGateway.policy.setRule(app.toolGateway.getDescriptor("calendar_create_event")!, { mode: "single_approval", enabled: true });
    const work = app.db.createSession({ kind: "work", title: "Cancel expire test", channel: "work" });
    const pendingCal = await app.toolGateway.invoke(
      "calendar_create_event",
      { calendarName: "Work", title: "Expire me", startIso: "2026-12-12T10:00:00Z", endIso: "2026-12-12T11:00:00Z" },
      { sessionId: work.id, channel: "work", contextDataClasses: ["personal"] }
    );
    expect(pendingCal.approval?.status).toBe("pending");
    app.workSessions.controlWorkSession(work.id, "cancel");
    expect(app.toolGateway.ledger.getApproval(pendingCal.approval!.id)?.status).toBe("expired");
    expect(app.toolGateway.ledger.getExecution(pendingCal.execution.id)?.status).toBe("rejected");

    // 2. Approving a failing tool in a bot session with continueInChat=true returns error status & feeds failure notice into main chat
    app.toolGateway.registerTool({
      descriptor: {
        name: "failing_approved_tool", description: "Fails upon approved execution",
        parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"], additionalProperties: false },
        defaultPermission: "single_approval", sideEffect: true, egressTarget: "local", resultDataClass: "personal",
      },
      async execute() { throw new Error("Calendar write permission denied"); },
    });
    const req = await app.toolGateway.invoke("failing_approved_tool", { target: "test" }, { sessionId: primary.id, channel: "native", contextDataClasses: ["personal"] });
    const res = await fetch(`${app.server.url}/api/inbox/${req.approval!.id}/approve`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ continueInChat: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: { execution: { status: string; errorText: string | null } }; continuedSessionId?: string; continuedMessageId?: string };
    expect(body.outcome.execution.status).toBe("failed");
    expect(body.outcome.execution.errorText).toContain("Calendar write permission denied");
    expect(body.continuedSessionId).toBe(primary.id);
    await app.runtime.waitForSessionIdle(primary.id);
    const msgs = app.db.listMessages(primary.id);
    expect(msgs.some((m) => m.id === body.continuedMessageId && m.content.includes("执行失败（failed）") && m.content.includes("Calendar write permission denied"))).toBe(true);
  });

  test("Wave 3 Codex review fixes: P1-1..P1-5 & P2-4 state-machine and race invariants", async () => {
    const dir = makeTempDir("pa-w3-codex-fixes-");
    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir: dir, migrationsDir: MIGRATIONS_DIR, port: 0, providerMode: "mock" },
      { pimBackend: new InMemoryPimBackend(), disableBackgroundTimers: true }
    );
    cleanups.push(() => app.shutdown());
    const primary = app.db.getOrCreatePrimaryBotSession();

    // P1-1: System approval continuation notice must NOT hijack an unrelated worker waiting for clarification
    const waitW = app.db.createSession({ kind: "work", title: "Clarify Worker", channel: "work", taskSpecJson: JSON.stringify({ goal: "g", parentSessionId: primary.id, pendingUpdates: [], clarificationCount: 0 }) });
    app.workSessions.requestClarification(waitW.id, { question: "确认发布目录？", objective: false, reversible: false });
    expect(app.db.getSession(waitW.id)?.status).toBe("paused");
    expect(app.workSessions.tryResumePendingClarification(primary.id, "[系统通知：用户已批准并尝试执行 tool（状态：failed）]\n失败")).toBeNull();
    expect(app.db.getSession(waitW.id)?.status).toBe("paused");

    // P1-2: Worker finishing pass while a tool_approval is pending must remain 'paused' (not 'completed')
    app.toolGateway.policy.setRule(app.toolGateway.getDescriptor("calendar_create_event")!, { mode: "single_approval", enabled: true });
    app.workSessions.setTaskExecutor({
      name: "approval_wait_exec",
      async execute(req) {
        await app.toolGateway.invoke(
          "calendar_create_event",
          { calendarName: "Work", title: "Pending Approval", startIso: "2026-12-13T10:00:00Z", endIso: "2026-12-13T11:00:00Z" },
          { sessionId: req.workSession.id, channel: "work", contextDataClasses: ["personal"] }
        );
        return { outputText: "已提交日程审批，等待你批准。", toolExecutions: [], aborted: false };
      },
    });
    const wWait = app.workSessions.spawnWorkSession({ parentSessionId: primary.id, title: "Pending Cal", goal: "create cal", fromCompanionTool: true });
    await wWait.completion;
    expect(app.db.getSession(wWait.workSession.id)?.status).toBe("paused");

    // P1-3: Global background pause during Work approval returns 200 with real execution outcome + continuationError (never 400)
    const pendingWorkApp = app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === wWait.workSession.id)!;
    expect(pendingWorkApp).toBeDefined();
    app.db.setState("pause_all_background", "true");
    const pausedRes = await fetch(`${app.server.url}/api/inbox/${pendingWorkApp.id}/approve`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ continueInChat: true }),
    });
    expect(pausedRes.status).toBe(200);
    const pausedJson = (await pausedRes.json()) as { outcome: { execution: { status: string } }; resumedWork: boolean; continuationError?: string };
    expect(pausedJson.outcome.execution.status).toBe("completed");
    expect(pausedJson.resumedWork).toBe(false);
    expect(pausedJson.continuationError).toContain("全局后台暂停");
    app.db.setState("pause_all_background", "false");

    // P1-5: Cancelled WorkSession is terminal (late pause/resume/update rejected; repeat cancel idempotent)
    app.workSessions.controlWorkSession(wWait.workSession.id, "cancel");
    expect(app.db.getSession(wWait.workSession.id)?.status).toBe("cancelled");
    expect(() => app.workSessions.controlWorkSession(wWait.workSession.id, "pause")).toThrow(/已取消/);
    expect(() => app.workSessions.controlWorkSession(wWait.workSession.id, "resume")).toThrow(/已取消/);
    expect(() => app.workSessions.controlWorkSession(wWait.workSession.id, "update", "late")).toThrow(/已取消/);
    expect(app.workSessions.controlWorkSession(wWait.workSession.id, "cancel").session.status).toBe("cancelled");

    // P1-4: Startup auto-verification resolves linked pending unknown_side_effect approval atomically
    let allowVerify = false;
    app.toolGateway.registerTool({
      descriptor: {
        name: "flaky_ext_tool", description: "Times out then auto-verifies",
        parameters: { type: "object", properties: { k: { type: "string" } }, required: ["k"], additionalProperties: false },
        defaultPermission: "auto_allow", sideEffect: true, egressTarget: "local", resultDataClass: "personal",
      },
      async execute() { throw new IndeterminateSideEffectError("RPC timeout"); },
      async verify() {
        if (!allowVerify) return { outcome: "unknown", detail: "still down" };
        return { outcome: "completed", detail: "confirmed applied" };
      },
    });
    const unk = await app.toolGateway.invoke("flaky_ext_tool", { k: "1" }, { sessionId: primary.id, channel: "native", contextDataClasses: ["personal"] });
    expect(unk.execution.status).toBe("unknown");
    expect(unk.approval?.kind).toBe("unknown_side_effect");
    expect(unk.approval?.status).toBe("pending");
    allowVerify = true;
    const verified = await app.toolGateway.verifyUnknownExecution(unk.execution.id);
    expect(verified.execution.status).toBe("completed");
    expect(app.toolGateway.ledger.getApproval(unk.approval!.id)?.status).toBe("resolved");

    // P2-4: Cancelling while digestDeliveriesForParent is awaiting does not leak late completion message or completed event
    let releaseDigest!: () => void;
    let enteredDigest!: () => void;
    const digestGate = new Promise<void>((r) => { releaseDigest = r; });
    const digestStarted = new Promise<void>((r) => { enteredDigest = r; });
    const events: Array<{ type: string; status?: string }> = [];
    const unsub = app.runtime.subscribe((ev) => {
      if (ev.type === "work.updated") events.push({ type: ev.type, status: ev.status });
    });
    app.workSessions.setTaskExecutor({
      name: "quick_done_exec",
      async execute() { return { outputText: "done output", toolExecutions: [], aborted: false }; },
    });
    const origDigest = (app.workSessions as unknown as { digestDeliveriesForParent: (...a: unknown[]) => Promise<{ text: string; digestedByCompanion: boolean }> }).digestDeliveriesForParent;
    (app.workSessions as unknown as { digestDeliveriesForParent: (...a: unknown[]) => Promise<{ text: string; digestedByCompanion: boolean }> }).digestDeliveriesForParent = async () => {
      enteredDigest();
      await digestGate;
      return { text: "迟到的完成汇报", digestedByCompanion: false };
    };
    const beforeMsgCount = app.db.listMessages(primary.id).length;
    const wRace = app.workSessions.spawnWorkSession({ parentSessionId: primary.id, title: "Digest Race", goal: "race", fromCompanionTool: true });
    const delivery = app.workSessions.waitForDelivery(wRace.workSession.id);
    await digestStarted;
    app.workSessions.controlWorkSession(wRace.workSession.id, "cancel");
    releaseDigest();
    await wRace.completion;
    await delivery;
    unsub();
    (app.workSessions as unknown as { digestDeliveriesForParent: typeof origDigest }).digestDeliveriesForParent = origDigest;
    expect(app.db.getSession(wRace.workSession.id)?.status).toBe("cancelled");
    expect(events.some((e) => e.status === "completed")).toBe(false);
    expect(app.db.listMessages(primary.id).length).toBe(beforeMsgCount);
  });

  test("Wave 3 ChatGPT review fixes: P0-01 dataClass persistence, P0-02 no auto-egress from sensitivity, P0-04 cancelled invoke blocked, P1-03 bot continuationError", async () => {
    const dir = makeTempDir("pa-w3-gpt-fixes-");
    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir: dir, migrationsDir: MIGRATIONS_DIR, port: 0, providerMode: "mock" },
      { pimBackend: new InMemoryPimBackend(), disableBackgroundTimers: true }
    );
    cleanups.push(() => app.shutdown());
    const primary = app.db.getOrCreatePrimaryBotSession();

    // P0-01: Approving a restricted tool for a personal WorkSession persists upgraded dataClass='restricted' in DB
    app.toolGateway.registerTool({
      descriptor: {
        name: "restricted_export", description: "Returns restricted data after approval",
        parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
        defaultPermission: "single_approval", sideEffect: true, egressTarget: "local", resultDataClass: "restricted",
      },
      async execute() { return { output: { report: "sensitive lab result" }, dataClass: "restricted" }; },
    });
    const personalW = app.db.createSession({ kind: "work", title: "Personal Worker", channel: "work", dataClass: "personal", taskSpecJson: JSON.stringify({ goal: "g", parentSessionId: primary.id, pendingUpdates: [], clarificationCount: 0 }) });
    const req = await app.toolGateway.invoke("restricted_export", { id: "r1" }, { sessionId: personalW.id, channel: "work", contextDataClasses: ["personal"] });
    const appRes = await fetch(`${app.server.url}/api/inbox/${req.approval!.id}/approve`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ continueInChat: true }),
    });
    expect(appRes.status).toBe(200);
    await app.runtime.waitForSessionIdle(personalW.id);
    expect(app.db.getSession(personalW.id)?.dataClass).toBe("restricted");

    // P0-02: Restricted WorkSession with default work_only scope does NOT auto-grant restricted model egress
    const restrictedW = app.workSessions.spawnWorkSession({ parentSessionId: primary.id, title: "Restricted AutoEgress Check", goal: "summarize medical note", dataClass: "restricted", fromCompanionTool: true });
    await restrictedW.completion;
    const restrictedMsgs = app.db.listMessages(restrictedW.workSession.id);
    expect(restrictedMsgs.some((m) => m.status === "error" && m.metadata.errorCode === "EGRESS_BLOCKED")).toBe(true);
    expect(app.db.getSession(restrictedW.workSession.id)?.status).toBe("paused");

    // P0-04: Cancelled session cannot create new pending tool approvals via invoke()
    app.workSessions.controlWorkSession(restrictedW.workSession.id, "cancel");
    const lateInvoke = await app.toolGateway.invoke("restricted_export", { id: "r2" }, { sessionId: restrictedW.workSession.id, channel: "work", contextDataClasses: ["personal"] });
    expect(lateInvoke.execution.status).toBe("rejected");
    expect(lateInvoke.approval).toBeUndefined();

    // P1-03 (bot branch): Non-EgressBlockedError during bot continuation still returns HTTP 200 with real outcome + continuationError
    const botReq = await app.toolGateway.invoke("restricted_export", { id: "r3" }, { sessionId: primary.id, channel: "native", contextDataClasses: ["personal"] });
    await app.runtime.quiesce(500);
    const botRes = await fetch(`${app.server.url}/api/inbox/${botReq.approval!.id}/approve`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ continueInChat: true }),
    });
    app.runtime.resumeAccepting();
    expect(botRes.status).toBe(200);
    const botJson = (await botRes.json()) as { outcome: { execution: { status: string } }; continuationError?: string };
    expect(botJson.outcome.execution.status).toBe("completed");
    expect(botJson.continuationError).toBeTruthy();

    // Regression: full_trust bot session with historical restricted messages can still continue casual turns,
    // while downgraded companion scope still blocks restricted history
    app.db.insertMessage({ sessionId: primary.id, role: "assistant", content: "历史受限文件摘录", status: "committed", dataClass: "restricted" });
    const casualOk = await app.runtime.sendMessage({ sessionId: primary.id, content: "今天怎么样" }).completion;
    expect(casualOk.assistantMessage.status).toBe("committed");
    app.gateway.setSlotScope("companion", "work_only");
    const downgradedBlocked = await app.runtime.sendMessage({ sessionId: primary.id, content: "我的体检报告", dataClass: "restricted" }).completion;
    expect(downgradedBlocked.assistantMessage.status).toBe("error");
    expect(downgradedBlocked.assistantMessage.metadata.errorCode).toBe("EGRESS_BLOCKED");
  });

  test("History provenance tags, runtime_audit_inspect tool, and verify-before-claiming guardrail", async () => {
    const dir = makeTempDir("pa-observability-");
    const capturedRequests: Array<{ instructions: string; messages: Array<{ role: string; content: string }> }> = [];
    const provider: ModelProvider = {
      name: "obs-capture",
      model: "obs-model",
      isMock: true,
      async *stream(req) {
        capturedRequests.push({
          instructions: req.instructions,
          messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
        });
        yield { type: "completed", text: "已核实日志。", usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, estimatedCostUsd: 0 } };
      },
    };
    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir: dir, migrationsDir: MIGRATIONS_DIR, port: 0, providerMode: "mock" },
      { provider, pimBackend: new InMemoryPimBackend(), disableBackgroundTimers: true, disableHttpServer: true }
    );
    cleanups.push(() => app.shutdown());
    const primary = app.db.getOrCreatePrimaryBotSession();

    // Insert a legacy-style routineBrief message with calendar permission error hidden in factCard
    app.db.insertMessage({
      sessionId: primary.id,
      role: "assistant",
      content: "早安，这是今天的精简简报：近期日程 0 项。",
      status: "committed",
      metadata: {
        routineBrief: true,
        factCard: {
          kind: "daily_brief",
          title: "每日简报 · 2026-12-09",
          status: "completed",
          items: [
            { label: "近期日历日程", status: "0 项", detail: "（本机日历暂不可读或未授权）" },
            { label: "进行中/暂停事务", status: "0 项", detail: "暂无" },
          ],
        },
      },
    });
    app.db.insertMessage({ sessionId: primary.id, role: "assistant", content: "普通聊天回复", status: "committed" });

    await app.runtime.sendMessage({ sessionId: primary.id, content: "刚才简报怎么回事" }).completion;
    const lastReq = capturedRequests.at(-1)!;
    // Grounding protocol requires verification before claiming counts and forbids disguising errors as 0 items
    expect(lastReq.instructions).toContain("Verify before claiming");
    expect(lastReq.instructions).toContain("runtime_audit_inspect");
    expect(lastReq.instructions).toContain("'0 items'");
    // Routine brief carries deterministic provenance tag + permission error detail; plain assistant turn stays unmodified
    const briefMsg = lastReq.messages.find((m) => m.content.includes("早安，这是今天的精简简报"))!;
    expect(briefMsg.content).toContain("[系统记录 · ");
    expect(briefMsg.content).toContain("来源=历史定时简报(routineBrief)");
    expect(briefMsg.content).toContain("本机日历暂不可读或未授权");
    const plainMsg = lastReq.messages.find((m) => m.content === "普通聊天回复");
    expect(plainMsg).toBeDefined();

    // runtime_audit_inspect returns audit events, executions, approvals, and turnTraces read-only without approval
    app.db.appendAuditEvent({ eventType: "test.trigger_check", sessionId: primary.id, actor: "kernel", dataClass: "public", payload: { reason: "scheduled" } });
    const inspected = await app.toolGateway.invoke(
      "runtime_audit_inspect",
      { section: "summary", limit: 10 },
      { sessionId: primary.id, channel: "native", contextDataClasses: ["personal"] }
    );
    expect(inspected.execution.status).toBe("completed");
    const payload = inspected.execution.result as {
      auditEvents: Array<{ eventType: string }>;
      executions: unknown[];
      approvals: unknown[];
      turnTraces: unknown[];
      systemFlags: { pauseAllBackground: boolean };
    };
    expect(payload.auditEvents.some((e) => e.eventType === "test.trigger_check")).toBe(true);
    expect(Array.isArray(payload.executions)).toBe(true);
    expect(Array.isArray(payload.approvals)).toBe(true);
    expect(payload.turnTraces.length).toBeGreaterThanOrEqual(1);
    expect(payload.systemFlags.pauseAllBackground).toBe(false);
  });

  test("Historical restricted chat messages do not taint later casual turns or block workspace file creation via Worker", async () => {
    const dir = makeTempDir("pa-casual-workspace-after-restricted-");
    let callSeq = 0;
    const primaryProvider: ModelProvider = {
      name: "openai",
      model: "primary-test",
      isMock: true,
      async *stream(req) {
        const items = req.items ?? [];
        const hasToolOutput = items.some((i) => i.type === "function_call_output");
        if (req.instructions.includes("[WORK SESSION MODE")) {
          if (!hasToolOutput) {
            callSeq += 1;
            const call = {
              callId: `wc_${callSeq}`,
              name: "workspace_write",
              argumentsJson: JSON.stringify({ action: "write", path: "问题记录.md", content: "# 问题记录\n\n- 模板已创建\n" }),
            };
            yield { type: "tool_call", call };
            yield { type: "completed", text: "", toolCalls: [call], usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 15, estimatedCostUsd: 0 } };
            return;
          }
          yield { type: "delta", text: "已创建 问题记录.md" };
          yield { type: "completed", text: "已创建 问题记录.md", usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 } };
          return;
        }
        if (!hasToolOutput && req.tools?.some((t) => t.name === "work_session")) {
          callSeq += 1;
          const call = {
            callId: `sp_${callSeq}`,
            name: "work_session",
            argumentsJson: JSON.stringify({ action: "spawn", title: "创建问题记录", goal: "在专属工作区根目录创建 问题记录.md" }),
          };
          yield { type: "tool_call", call };
          yield { type: "completed", text: "", toolCalls: [call], usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 15, estimatedCostUsd: 0 } };
          return;
        }
        yield { type: "delta", text: "已创建 问题记录.md" };
        yield { type: "completed", text: "已创建 问题记录.md", usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 } };
      },
    };

    const app = bootstrapAssistant(
      { ...loadConfig([], {}), dataDir: dir, migrationsDir: MIGRATIONS_DIR, port: 0, providerMode: "mock" },
      { provider: primaryProvider, pimBackend: new InMemoryPimBackend(), disableBackgroundTimers: true, disableHttpServer: true }
    );
    cleanups.push(() => app.shutdown());
    const primary = app.db.getOrCreatePrimaryBotSession();
    // Seed an older restricted historical message in the primary bot session
    app.db.insertMessage({ sessionId: primary.id, role: "assistant", content: "历史受限记录", status: "committed", dataClass: "restricted" });

    // A later casual personal turn spawning a background Worker to write workspace must NOT be falsely tainted as restricted
    const turn = await app.runtime.sendMessage({ sessionId: primary.id, content: "帮我在专属工作区创建问题记录" }).completion;
    expect(turn.error).toBeUndefined();
    expect(turn.assistantMessage.dataClass).toBe("personal");
    const workers = app.db.listSessions("work");
    expect(workers).toHaveLength(1);
    const worker = workers[0]!;
    expect(worker.dataClass).toBe("personal");
    expect(worker.title).toBe("创建问题记录");
    await app.runtime.waitForSessionIdle(worker.id);
    await app.workSessions.waitForDelivery(worker.id);
    expect(app.db.getSession(worker.id)?.status).toBe("completed");
    expect(app.workspace.readFile("问题记录.md").content).toContain("模板已创建");
  });
});
