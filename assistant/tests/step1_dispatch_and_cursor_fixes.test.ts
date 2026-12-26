import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { COMPANION_ONLY_TOOLS, toolAllowedInSession } from "../src/agent/core/context_builder.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempApp() {
  const dataDir = makeTempDir("pa-step1-fixes-");
  const app = bootstrapAssistant(
    { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
    { secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true },
  );
  cleanups.push(async () => {
    await app.workSessions.quiesce().catch(() => undefined);
    app.shutdown();
  });
  return { app, dataDir };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Step 1 — Deterministic Micro-Fixes (Scoped Dedup, Single-Layer Dispatch Lock, Restart Cursor Gap)", () => {
  test("1. 180s work_session dedup distinguishes projectId, cwd, node, and file scope while still deduplicating genuine retries", async () => {
    const { app } = makeTempApp();
    const primary = app.db.getOrCreatePrimaryBotSession();
    const repoA = makeTempDir("pa-dedup-repo-a-");
    const repoB = makeTempDir("pa-dedup-repo-b-");
    const ctx = {
      sessionId: primary.id,
      messageId: null,
      channel: "cli",
      contextDataClasses: ["personal" as const],
      channelDataScope: "full_trust" as const,
    };

    const existing = app.db.createSession({
      kind: "work",
      channel: "internal",
      title: "跑回归",
      dataClass: "personal",
      taskSpecJson: JSON.stringify({
        goal: "运行后端回归测试",
        parentSessionId: primary.id,
        projectId: "project-a",
        profile: "general",
        executor: "internal",
        cwd: repoA,
        nodeId: "local",
        nodePolicy: "local",
        allowedPaths: ["src/a/"],
        pendingUpdates: [],
      }),
    });

    // Exact same scope retry within 180s -> MUST reuse existing active worker.
    const sameRetry = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "跑回归",
        goal: "运行后端回归测试",
        projectId: "project-a",
        profile: "general",
        executor: "internal",
        cwd: repoA,
        allowedPaths: ["src/a/"],
      },
      ctx,
    );
    expect(sameRetry.execution.status).toBe("completed");
    expect((sameRetry.execution.result as Record<string, unknown>).reused).toBe(true);
    expect((sameRetry.execution.result as Record<string, unknown>).workSessionId).toBe(existing.id);

    // Different projectId with identical title -> MUST NOT be swallowed.
    const diffProject = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "跑回归",
        goal: "运行后端回归测试",
        projectId: "project-b",
        profile: "general",
        executor: "internal",
        cwd: repoA,
        allowedPaths: ["src/a/"],
      },
      ctx,
    );
    expect(diffProject.execution.status).toBe("completed");
    expect((diffProject.execution.result as Record<string, unknown>).reused).toBeUndefined();
    expect((diffProject.execution.result as Record<string, unknown>).workSessionId).not.toBe(existing.id);

    // Different cwd with identical title & project -> MUST NOT be swallowed.
    const diffCwd = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "跑回归",
        goal: "运行后端回归测试",
        projectId: "project-a",
        profile: "general",
        executor: "internal",
        cwd: repoB,
        allowedPaths: ["src/a/"],
      },
      ctx,
    );
    expect(diffCwd.execution.status).toBe("completed");
    expect((diffCwd.execution.result as Record<string, unknown>).reused).toBeUndefined();
    expect((diffCwd.execution.result as Record<string, unknown>).workSessionId).not.toBe(existing.id);

    // Different allowedPaths file scope -> MUST NOT be swallowed.
    const diffScope = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "跑回归",
        goal: "运行后端回归测试",
        projectId: "project-a",
        profile: "general",
        executor: "internal",
        cwd: repoA,
        allowedPaths: ["src/b/"],
      },
      ctx,
    );
    expect(diffScope.execution.status).toBe("completed");
    expect((diffScope.execution.result as Record<string, unknown>).reused).toBeUndefined();
    expect((diffScope.execution.result as Record<string, unknown>).workSessionId).not.toBe(existing.id);

    // Different nodePolicy -> MUST NOT be swallowed (even with identical title/project/cwd).
    const diffNode = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "跑回归",
        goal: "运行后端回归测试",
        projectId: "project-a",
        profile: "general",
        executor: "internal",
        cwd: repoA,
        allowedPaths: ["src/a/"],
        nodePolicy: "any_online",
      },
      ctx,
    );
    expect(diffNode.execution.status).toBe("completed");
    expect((diffNode.execution.result as Record<string, unknown>).reused).toBeUndefined();
    expect((diffNode.execution.result as Record<string, unknown>).workSessionId).not.toBe(existing.id);

    // B7: Case-sensitive file scopes (`src/A.ts` vs `src/a.ts`) MUST NOT be merged by 180s dedup.
    const caseExisting = app.db.createSession({
      kind: "work",
      channel: "internal",
      title: "单测检查",
      dataClass: "personal",
      taskSpecJson: JSON.stringify({
        goal: "检查文件变更",
        parentSessionId: primary.id,
        projectId: "project-case",
        profile: "general",
        executor: "internal",
        cwd: repoA,
        nodeId: "local",
        nodePolicy: "local",
        allowedPaths: ["src/A.ts"],
        forbiddenPaths: ["src/Keep.ts"],
        pendingUpdates: [],
      }),
    });
    const diffCaseAllowed = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "单测检查",
        goal: "检查文件变更",
        projectId: "project-case",
        profile: "general",
        executor: "internal",
        cwd: repoA,
        allowedPaths: ["src/a.ts"],
        forbiddenPaths: ["src/Keep.ts"],
      },
      ctx,
    );
    expect(diffCaseAllowed.execution.status).toBe("completed");
    expect((diffCaseAllowed.execution.result as Record<string, unknown>).reused).toBeUndefined();
    expect((diffCaseAllowed.execution.result as Record<string, unknown>).workSessionId).not.toBe(caseExisting.id);

    const diffCaseForbidden = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "单测检查",
        goal: "检查文件变更",
        projectId: "project-case",
        profile: "general",
        executor: "internal",
        cwd: repoA,
        allowedPaths: ["src/A.ts"],
        forbiddenPaths: ["src/keep.ts"],
      },
      ctx,
    );
    expect(diffCaseForbidden.execution.status).toBe("completed");
    expect((diffCaseForbidden.execution.result as Record<string, unknown>).reused).toBeUndefined();
    expect((diffCaseForbidden.execution.result as Record<string, unknown>).workSessionId).not.toBe(caseExisting.id);

    // B8: `any_online` routed to `remote-1` (`nodeId: "remote-1"`, `requestedNodeId: null`) MUST still
    // deduplicate an identical retry within 180s where incoming `nodeId` is omitted!
    const remoteRouted = app.db.createSession({
      kind: "work",
      channel: "internal",
      title: "远端节点构建",
      dataClass: "personal",
      taskSpecJson: JSON.stringify({
        goal: "在任意在线节点执行构建",
        parentSessionId: primary.id,
        projectId: "project-remote",
        profile: "general",
        executor: "internal",
        cwd: repoA,
        nodeId: "remote-1",
        requestedNodeId: null,
        nodePolicy: "any_online",
        allowedPaths: ["src/"],
        pendingUpdates: [],
      }),
    });
    const anyOnlineRetry = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "远端节点构建",
        goal: "在任意在线节点执行构建",
        projectId: "project-remote",
        profile: "general",
        executor: "internal",
        cwd: repoA,
        allowedPaths: ["src/"],
        nodePolicy: "any_online",
      },
      ctx,
    );
    expect(anyOnlineRetry.execution.status).toBe("completed");
    expect((anyOnlineRetry.execution.result as Record<string, unknown>).reused).toBe(true);
    expect((anyOnlineRetry.execution.result as Record<string, unknown>).workSessionId).toBe(remoteRouted.id);

    // B7.2: Same worktreePath with distinct goal & allowedPaths MUST NOT be unconditionally reused!
    const wtDir = makeTempDir("pa-dedup-evo-wt-");
    const wtExisting = app.db.createSession({
      kind: "work",
      channel: "internal",
      title: "演进任务 A",
      dataClass: "personal",
      taskSpecJson: JSON.stringify({
        goal: "修改模块 A",
        parentSessionId: primary.id,
        profile: "coding",
        executor: "internal",
        cwd: wtDir,
        worktreePath: wtDir,
        nodeId: "local",
        nodePolicy: "local",
        allowedPaths: ["src/a.ts"],
        pendingUpdates: [],
      }),
    });
    const wtDistinct = await app.toolGateway.invoke(
      "work_session",
      {
        action: "spawn",
        title: "演进任务 B",
        goal: "修改模块 B",
        profile: "coding",
        executor: "internal",
        cwd: wtDir,
        allowedPaths: ["src/b.ts"],
      },
      ctx,
    );
    expect(wtDistinct.execution.status).toBe("completed");
    expect((wtDistinct.execution.result as Record<string, unknown>).reused).toBeUndefined();
    expect((wtDistinct.execution.result as Record<string, unknown>).workSessionId).not.toBe(wtExisting.id);
  });

  test("2. Single-layer worker dispatch is locked in COMPANION_ONLY_TOOLS, toolAllowedInSession, tool execute, and spawnWorkSession", async () => {
    expect(COMPANION_ONLY_TOOLS.has("work_session")).toBe(true);
    expect(toolAllowedInSession("work_session", "work")).toBe(false);
    expect(toolAllowedInSession("work_session", "bot")).toBe(true);

    const { app } = makeTempApp();
    const primary = app.db.getOrCreatePrimaryBotSession();
    const parentWork = app.workSessions.spawnWorkSession({
      parentSessionId: primary.id,
      title: "一级后台任务",
      goal: "完成单一任务",
      profile: "general",
      executor: "internal",
    });
    await parentWork.completion;

    // Direct spawnWorkSession with a work-session parent MUST throw deterministically.
    expect(() =>
      app.workSessions.spawnWorkSession({
        parentSessionId: parentWork.workSession.id,
        title: "违规二级子任务",
        goal: "试图递归派发",
        profile: "general",
        executor: "internal",
      }),
    ).toThrow(/单层派发限制/);

    // Direct tool invocation from a work session MUST also fail cleanly.
    const nested = await app.toolGateway.invoke(
      "work_session",
      { action: "spawn", title: "违规二级子任务", goal: "试图递归派发" },
      {
        sessionId: parentWork.workSession.id,
        messageId: null,
        channel: "work",
        contextDataClasses: ["personal"],
        channelDataScope: "full_trust",
      },
    );
    expect(nested.execution.status).toBe("failed");
    expect(String(nested.execution.errorText)).toContain("单层派发限制");
  });

  test("3. Cross-process-restart event cursor triggers gapDetected=true and WS sync.resync_required for ahead cursors and stale eventEpoch", async () => {
    const { app } = makeTempApp();
    const base = app.server!.url.replace(/\/+$/, "");

    // Emit 3 events so post-restart latestEventSeq === 3.
    app.runtime.emit({ type: "inbox.updated", approvalId: "a1" });
    app.runtime.emit({ type: "inbox.updated", approvalId: "a2" });
    app.runtime.emit({ type: "inbox.updated", approvalId: "a3" });
    const latest = app.runtime.getLatestEventSeq();
    const epoch = app.runtime.getEventEpoch();
    expect(latest).toBeGreaterThanOrEqual(3);
    expect(epoch.startsWith("ep_")).toBe(true);

    // 3a. Pre-restart cursor ahead of post-restart latestEventSeq (100 > 3) -> gapDetected: true!
    const ahead = app.runtime.getEventsSince(100);
    expect(ahead.gapDetected).toBe(true);
    expect(ahead.gapReason).toBe("cursor_ahead_of_server");
    expect(ahead.events).toEqual([]);
    expect(ahead.latestEventSeq).toBe(latest);

    // 3b. Stale process eventEpoch even when cursor <= latestEventSeq -> gapDetected: true!
    const staleEpoch = app.runtime.getEventsSince(1, "ep_old_process_boot");
    expect(staleEpoch.gapDetected).toBe(true);
    expect(staleEpoch.gapReason).toBe("process_restarted");
    expect(staleEpoch.events).toEqual([]);

    // 3c. Current cursor + matching epoch -> gapDetected: false, no spurious resync.
    const current = app.runtime.getEventsSince(latest, epoch);
    expect(current.gapDetected).toBe(false);
    expect(current.events).toEqual([]);

    // 3d. HTTP /api/sync/events surfaces gapDetected cleanly for both cases.
    const httpAhead = await (await fetch(`${base}/api/sync/events?afterEventSeq=100`)).json() as {
      gapDetected: boolean; gapReason?: string; eventEpoch: string;
    };
    expect(httpAhead.gapDetected).toBe(true);
    expect(httpAhead.gapReason).toBe("cursor_ahead_of_server");
    expect(httpAhead.eventEpoch).toBe(epoch);

    const httpStaleEpoch = await (await fetch(`${base}/api/sync/events?afterEventSeq=1&eventEpoch=ep_old_process_boot`)).json() as {
      gapDetected: boolean; gapReason?: string;
    };
    expect(httpStaleEpoch.gapDetected).toBe(true);
    expect(httpStaleEpoch.gapReason).toBe("process_restarted");

    // 3e. WebSocket reconnect with pre-restart cursor=100 immediately receives sync.resync_required + system.status(eventEpoch).
    const readInitialWsFrames = (query: string) => new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws?${query}`);
      const frames: Array<Record<string, unknown>> = [];
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Timed out waiting for WS frames (${query}); got ${frames.length}`));
      }, 4000);
      ws.onmessage = (ev) => {
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        frames.push(parsed);
        if (parsed.type === "system.status") {
          clearTimeout(timer);
          ws.close();
          resolve(frames);
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`WebSocket error for ${query}`));
      };
    });

    const aheadFrames = await readInitialWsFrames("afterEventSeq=100");
    expect(aheadFrames[0]?.type).toBe("sync.resync_required");
    expect(aheadFrames[0]?.reason).toBe("cursor_ahead_of_server");
    expect((aheadFrames[1]?.status as { eventEpoch?: string })?.eventEpoch).toBe(epoch);

    const epochFrames = await readInitialWsFrames("afterEventSeq=1&eventEpoch=ep_old_process_boot");
    expect(epochFrames[0]?.type).toBe("sync.resync_required");
    expect(epochFrames[0]?.reason).toBe("process_restarted");
  });
});
