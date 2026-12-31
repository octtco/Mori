import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProvider } from "../src/types.ts";

test("loadConfig defaults, overrides and caps tool steps independently", () => {
  expect(loadConfig([], {})).toMatchObject({ maxToolSteps: 48, maxWorkerToolSteps: 80 });
  expect(loadConfig([], { ASSISTANT_MAX_TOOL_STEPS: "1" }))
    .toMatchObject({ maxToolSteps: 1, maxWorkerToolSteps: 80 });
  expect(loadConfig([], { ASSISTANT_MAX_WORKER_TOOL_STEPS: "113" }))
    .toMatchObject({ maxToolSteps: 48, maxWorkerToolSteps: 113 });
  expect(loadConfig([], { ASSISTANT_MAX_TOOL_STEPS: "201", ASSISTANT_MAX_WORKER_TOOL_STEPS: "301" }))
    .toMatchObject({ maxToolSteps: 200, maxWorkerToolSteps: 300 });
});

test.each(["0", "-5", "0.5", "1.5", "abc", ""])("loadConfig rejects invalid tool steps %j", (value) => {
  expect(loadConfig([], { ASSISTANT_MAX_TOOL_STEPS: value, ASSISTANT_MAX_WORKER_TOOL_STEPS: value }))
    .toMatchObject({ maxToolSteps: 48, maxWorkerToolSteps: 80 });
});

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function setup(env: Record<string, string> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-tool-steps-"));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const usage = { inputTokens: 20, cachedTokens: 0, outputTokens: 5, estimatedCostUsd: 0 };
  let step = 0;
  const provider: ModelProvider = {
    name: "step-test", model: "probe", isMock: true,
    async *stream(req) {
      if (!req.tools?.length || step === 14) {
        yield { type: "completed", text: req.tools?.length ? "正常完成" : "限额总结", usage };
        return;
      }
      step++;
      const call = { name: "inspect_probe", callId: `probe_${step}`, argumentsJson: JSON.stringify({ step }) };
      yield { type: "completed", text: "", toolCalls: [call], usage };
    },
  };
  const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--provider", "mock"], env), {
    provider, disableHttpServer: true, disableBackgroundTimers: true,
    secretStore: { kind: "local_file", get: () => null, set: () => {}, delete: () => {} },
  });
  cleanup.push(() => app.shutdown());
  app.toolGateway.registerTool({
    descriptor: {
      name: "inspect_probe", description: "Inspect a distinct item",
      parameters: { type: "object", properties: { step: { type: "integer" } } },
      defaultPermission: "auto_allow", sideEffect: false, egressTarget: "local", resultDataClass: "public",
    },
    execute: async (args) => ({ output: args.step }),
  });
  return app;
}

test("default interactive runtime completes 14 distinct tool steps without synthesis", async () => {
  const { db, gateway, toolGateway } = setup();
  const runtime = new AssistantRuntime({ db, gateway, toolGateway });
  const sessionId = db.getOrCreatePrimaryBotSession().id;
  const result = await runtime.sendMessage({ sessionId, content: "逐项核对 14 条记录" }).completion;
  expect(result.error).toBeUndefined();
  expect(result.toolExecutions).toHaveLength(14);
  expect(result.toolExecutions.every((execution) => execution.status === "completed")).toBe(true);
  expect(result.exhaustedSteps).toBe(false);
  expect(result.assistantMessage.content).toBe("正常完成");
});

for (const [kind, limit] of [["bot", 2], ["work", 3]] as const) {
  test(`bootstrap applies the ${kind} step limit and synthesizes at step ${limit}`, async () => {
    const { db, runtime } = setup({ ASSISTANT_MAX_TOOL_STEPS: "2", ASSISTANT_MAX_WORKER_TOOL_STEPS: "3" });
    const session = kind === "work"
      ? db.createSession({ kind, title: "核对记录", channel: "work" })
      : db.getOrCreatePrimaryBotSession();
    const result = await runtime.sendMessage({ sessionId: session.id, content: "逐项核对记录" }).completion;
    expect(result.error).toBeUndefined();
    expect(result.toolExecutions).toHaveLength(limit);
    expect(result.exhaustedSteps).toBe(true);
    expect(result.assistantMessage.metadata.stepLimitReached).toBe(true);
    expect(result.assistantMessage.content).toContain("限额总结");
  });
}
