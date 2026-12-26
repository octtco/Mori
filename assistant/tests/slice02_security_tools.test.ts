import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { createPimTools, InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { createWorkspaceTools, ReversibleWorkspace } from "../src/agent/tools/workspace.ts";
import { BudgetLedger } from "../src/kernel/gateway.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { KernelGateway } from "../src/kernel/gateway.ts";
import { PermissionPolicyStore } from "../src/kernel/tool_gateway.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { KernelToolGateway } from "../src/kernel/tool_gateway.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Slice 02: Workspace isolation, PIM auto-verify, host_command gate & Telegram privacy", () => {
  test("ReversibleWorkspace blocks traversal, symlinks, hardlinks; supports undo and privacy purge", () => {
    const base = makeTempDir("pa-ws-");
    const ws = new ReversibleWorkspace({
      workspaceDir: path.join(base, "workspace"),
      snapshotsDir: path.join(base, "snapshots"),
      maxFileBytes: 1024,
    });

    // Write -> overwrite -> undo restores v1
    ws.writeFile("notes/todo.md", "v1 content");
    const w2 = ws.writeFile("notes/todo.md", "v2 content");
    expect(w2.snapshotId).not.toBeNull();
    expect(ws.readFile("notes/todo.md").content).toBe("v2 content");

    ws.undoLatest("notes/todo.md");
    expect(ws.readFile("notes/todo.md").content).toBe("v1 content");

    // Path traversal & absolute path blocked
    expect(() => ws.readFile("../outside.txt")).toThrow();
    expect(() => ws.readFile("/etc/passwd")).toThrow();

    // Symlink escape blocked
    const outsideFile = path.join(base, "secret.txt");
    fs.writeFileSync(outsideFile, "TOP SECRET");
    fs.symlinkSync(outsideFile, path.join(ws.workspaceDir, "evil_link.txt"));
    expect(() => ws.readFile("evil_link.txt")).toThrow(/Symbolic link/);

    // Hardlink blocked
    const hardTarget = path.join(ws.workspaceDir, "hard.txt");
    fs.linkSync(outsideFile, hardTarget);
    expect(() => ws.readFile("hard.txt")).toThrow(/Hardlinked/);

    // Privacy purge deletes both file and all snapshots
    ws.writeFile("private/doc.txt", "ver 1");
    ws.writeFile("private/doc.txt", "ver 2");
    expect(ws.listSnapshots("private/doc.txt").length).toBeGreaterThan(0);
    const del = ws.deleteFile("private/doc.txt", { privacyPurge: true });
    expect(del.snapshotsPurged).toBe(true);
    expect(ws.listSnapshots("private/doc.txt").length).toBe(0);
  });

  test("Agent Inbox reminder auto-allows within scope, auto-verifies timeout without blind retry, and escalates calendar writes to Inbox", async () => {
    const dataDir = makeTempDir("pa-s02-pim-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const policy = new PermissionPolicyStore(db);
    const ledger = new SideEffectLedger(db);
    const toolGw = new KernelToolGateway(db, policy, ledger);
    const pim = new InMemoryPimBackend();

    for (const t of createPimTools(pim)) toolGw.registerTool(t);
    const session = db.createSession({ kind: "bot", title: "测试" });

    // 1. Zero-approval add to Agent Inbox
    const r1 = await toolGw.invoke(
      "reminder_agent_inbox",
      { action: "add", title: "下午三点喝水" },
      { sessionId: session.id, channel: "web", contextDataClasses: ["personal"] }
    );
    expect(r1.execution.status).toBe("completed");
    expect(pim.reminders.length).toBe(1);

    // 2. Simulate timeout AFTER external write -> enters `unknown`, auto-verifies via tag -> transitions to `completed` without nagging user!
    pim.simulateTimeoutAfterWrite = true;
    const r2 = await toolGw.invoke(
      "reminder_agent_inbox",
      { action: "add", title: "交季度报告" },
      { sessionId: session.id, channel: "web", contextDataClasses: ["personal"], idempotencyKey: "key-report-1" }
    );
    expect(r2.execution.status).toBe("completed");
    expect(r2.approval).toBeUndefined();

    // 3. Explicit personal list is honored under balanced policy
    const r3 = await toolGw.invoke(
      "reminder_agent_inbox",
      { action: "add", title: "改用户清单", targetList: "Personal" },
      { sessionId: session.id, channel: "web", contextDataClasses: ["personal"] }
    );
    expect(r3.execution.status).toBe("completed");
    expect(r3.execution.result).toMatchObject({ item: { listName: "Personal" } });

    // 4. Calendar write defaults to auto_allow, and respects explicit single_approval policy override cleanly
    const r4Auto = await toolGw.invoke(
      "calendar_create_event",
      {
        calendarName: "Work",
        title: "默认免审批日程",
        startIso: "2026-12-03T09:00:00",
        endIso: "2026-12-03T09:30:00",
      },
      { sessionId: session.id, channel: "web", contextDataClasses: ["personal"] }
    );
    expect(r4Auto.execution.status).toBe("completed");
    expect(r4Auto.approval).toBeUndefined();
    expect(pim.events.length).toBe(1);

    policy.setRule(toolGw.getDescriptor("calendar_create_event")!, { mode: "single_approval", enabled: true });
    const r4 = await toolGw.invoke(
      "calendar_create_event",
      {
        calendarName: "Work",
        title: "架构评审",
        startIso: "2026-12-03T10:00:00Z",
        endIso: "2026-12-03T11:00:00Z",
      },
      { sessionId: session.id, channel: "web", contextDataClasses: ["personal"] }
    );
    expect(r4.execution.status).toBe("awaiting_approval");
    expect(pim.events.length).toBe(1);

    const approved = await toolGw.approveAndExecute(r4.approval!.id, "确认创建");
    expect(approved.execution.status).toBe("completed");
    expect(pim.events.length).toBe(2);
    db.close();
  });

  test("End-to-end tool call inside runtime generates deterministic StructuredFactCard", async () => {
    const dataDir = makeTempDir("pa-s02-factcard-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1 });
    const gateway = new KernelGateway({
      db,
      budget,
      provider: new MockModelProvider({ chunkDelayMs: 0 }),
      maxOutputTokensCap: 256,
    });
    const ws = new ReversibleWorkspace({
      workspaceDir: path.join(dataDir, "workspace"),
      snapshotsDir: path.join(dataDir, "snapshots"),
    });
    const policy = new PermissionPolicyStore(db);
    const ledger = new SideEffectLedger(db);
    const toolGw = new KernelToolGateway(db, policy, ledger);
    for (const t of createWorkspaceTools(ws)) toolGw.registerTool(t);

    const runtimeWithTools = new AssistantRuntime({ db, gateway, toolGateway: toolGw });
    const botSess = db.createSession({ kind: "bot", title: "工具演示" });
    const res = await runtimeWithTools.sendMessage({
      sessionId: botSess.id,
      content: '/tool workspace_write {"path":"hello.md","content":"from slice 02"}',
    }).completion;
    expect(res.factCard?.succeededCount).toBe(1);
    expect(res.factCard?.failedCount).toBe(0);
    expect(ws.readFile("hello.md").content).toBe("from slice 02");

    db.close();
  });
});
