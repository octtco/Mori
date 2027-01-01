import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { WorkSessionManager, type WorkLiveProgress } from "../src/agent/execution/work_sessions.ts";
import type { TaskExecutor } from "../src/agent/extensions/types.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function setup(executor?: TaskExecutor) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-live-"));
  const db = new KernelDatabase({ dataDir, migrationsDir: path.resolve(import.meta.dir, "../migrations") });
  const gateway = new KernelGateway({
    db, budget: new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1 }),
    provider: new MockModelProvider({ chunkDelayMs: 0 }), maxOutputTokensCap: 512,
  });
  const runtime = new AssistantRuntime({ db, gateway });
  const manager = new WorkSessionManager(db, new SideEffectLedger(db), runtime, gateway, undefined, executor);
  const events: WorkLiveProgress[] = [];
  const unsubscribe = runtime.subscribe(ev => {
    if (ev.type === "work.updated" && ev.progress) events.push(ev.progress);
  });
  cleanups.push(() => {
    unsubscribe();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { manager, runtime, events };
}

const task = { title: "Inspect files", goal: "Summarize the files", parentSessionId: null };

test("runtime worker forwards only its session's observed tool, reasoning and text events", async () => {
  const { manager, runtime, events } = setup();
  const sequences: number[] = [];
  const stopRecording = runtime.subscribeEnveloped(ev => sequences.push(ev.eventSeq!));
  const started = Promise.withResolvers<void>();
  const unsubscribe = runtime.subscribe(ev => {
    if (ev.type === "work.updated" && ev.progress?.stage === "starting") started.resolve();
  });
  const { workSession, completion } = manager.spawnWorkSession(task);
  await started.promise;
  unsubscribe();
  const sessionId = workSession.id;
  const base = { sessionId, messageId: "response", callId: "read", toolName: "workspace_read" };
  runtime.emit({ ...base, type: "tool.started", sessionId: "other", summary: "other session" });
  runtime.emit({ ...base, type: "tool.started", summary: "src/work_sessions.ts" });
  runtime.emit({ ...base, type: "tool.completed", status: "completed", detail: "read 42 lines" });
  await Promise.resolve();
  const finishedTool = manager.listLiveProgress()[sessionId];
  runtime.emit({ type: "message.reasoning_delta", sessionId, messageId: "response", delta: "checking" });
  runtime.emit({ type: "message.delta", sessionId, messageId: "response", delta: "done" });
  await completion;
  stopRecording();
  expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
  expect(events[0]).toMatchObject({ stage: "starting", agentId: "alcor", agentLabel: "Alcor", executor: "runtime_worker" });
  expect(events[1]).toMatchObject({ stage: "tool", toolName: "workspace_read", toolSummary: "src/work_sessions.ts" });
  expect(finishedTool).toMatchObject({ stepState: "completed", toolSummary: "read 42 lines" });
  expect(events.some(p => p.stage === "thinking" && p.thoughtSnippet === "checking")).toBe(true);
  expect(events.some(p => p.stage === "streaming")).toBe(true);
  expect(JSON.stringify(events)).not.toContain("other session");
  expect(manager.listLiveProgress()).toEqual({});
});

test("Codex progress preserves identity, resets stale tool targets, distinguishes waiting from stalls and redacts secrets", async () => {
  const secret = "sk-test-abcdefghijklmnopqrstuvwx";
  const { manager, events } = setup({
    name: "acp",
    async execute({ onProgress }) {
      onProgress?.({ toolName: "read", toolSummary: "src/main.ts\n  line 22", stepState: "running" });
      onProgress?.({ toolName: "edit", stepState: "running" });
      onProgress?.({ stepState: "stalled:120s" });
      onProgress?.({ stepState: "waiting_on_tools:121s" });
      onProgress?.({ toolName: "shell", toolSummary: "echo " + secret, stepState: "running" });
      onProgress?.({ thoughtDelta: secret });
      onProgress?.({ textDelta: secret });
      return { outputText: "Done", toolExecutions: [], aborted: false };
    },
  });
  await manager.spawnWorkSession({ ...task, executor: "codex", acpAgentId: "codex" }).completion;
  expect(events[0]).toMatchObject({ stage: "starting", agentId: "codex", agentLabel: "Codex", title: task.title });
  expect(events[0]?.startedAt).toBeTruthy();
  expect(events.every(p => p.startedAt === events[0]?.startedAt && p.agentId === "codex")).toBe(true);
  expect(events[1]?.toolSummary).toBe("src/main.ts line 22");
  expect(events[2]?.toolSummary).toBeNull();
  expect(events[3]).toMatchObject({ stalled: true, stage: "stalled" });
  expect(events[4]).toMatchObject({ stalled: false, stage: "tool", stepState: "waiting_on_tools:121s" });
  expect(events.at(-1)).toMatchObject({ stage: "streaming", toolSummary: "[redacted]", thoughtSnippet: "[redacted]", textSnippet: "[redacted]" });
  expect(JSON.stringify(events)).not.toContain(secret);
  expect(manager.listLiveProgress()).toEqual({});
});

test("snapshot is cloned and cancellation clears it even before executor settles", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { manager } = setup({
    name: "acp",
    async execute({ onProgress }) {
      onProgress?.({ toolName: "search", toolSummary: "main.ts" });
      started.resolve();
      await gate.promise;
      onProgress?.({ textDelta: "late" });
      return { outputText: "", toolExecutions: [], aborted: true };
    },
  });
  const { workSession: { id }, completion } = manager.spawnWorkSession({ ...task, executor: "codex" });
  await started.promise;
  const snapshot = manager.listLiveProgress();
  snapshot[id]!.toolSummary = "changed";
  expect(manager.getLiveProgress(id)?.toolSummary).toBe("main.ts");
  manager.controlWorkSession(id, "cancel");
  expect(manager.listLiveProgress()).toEqual({});
  gate.resolve();
  await completion;
  expect(manager.listLiveProgress()).toEqual({});
});
