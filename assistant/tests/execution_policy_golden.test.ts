import { expect, test } from "bun:test";
import { PermissionPolicyManager } from "../src/agent/core/permission_policy.ts";
import { resolveExecutionPolicy } from "../src/agent/execution/execution_policy.ts";
import { AcpExecutor } from "../src/agent/orchestration/executors/acp_executor.ts";

test("D003: policyRevision preserves the exact snapshot, tool and resolved agent serialization", () => {
  const now = "2026-12-31T00:00:00.000Z";
  const policy = new PermissionPolicyManager({
    getState: () => null,
    setState: () => {},
    appendAuditEvent: () => { throw new Error("Unexpected audit write"); },
  }, "autonomous");
  policy.migrateLegacyRules([{ toolName: "acp", mode: "auto_allow", scope: {}, enabled: true, updatedAt: now }]);
  const agent = new AcpExecutor({
    agentId: "codex", binaryPath: "/opt/bin/agent", customArgs: ["--stdio"],
    mode: "auto", model: "test-model", effort: "high", timeoutSec: 600,
  }).resolveAgentRuntimeConfig();
  const result = resolveExecutionPolicy({
    sourceKind: "user_turn", prompt: "review", dataClass: "personal",
    workSession: {
      id: "work", botId: "bot", kind: "work", title: "test", status: "active", channel: "local",
      dataClass: "personal", revision: 1, taskSpecJson: null, lockedSlot: null, lockedProvider: null,
      lockedModel: null, spaceId: null, isPrimary: false, createdAt: now, updatedAt: now,
    },
  }, agent, "/repo", policy);

  // Captured from Wave 1 (84b3a0a), including the production agent key order.
  expect(result.policyRevision).toBe("8d5c04c30615a18194b318f9e7513bf537c7d37fcd2e63193ea2f0892f4662a4");
});
