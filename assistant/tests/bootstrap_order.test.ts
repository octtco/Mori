import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, getLatestDailyDreamSlotStart, isDailyDreamDue, loadConfig } from "../src/main.ts";

test("loadConfig keeps CLI defaults and roots relative to the assistant entrypoint", () => {
  expect(loadConfig([], {})).toEqual({
    dataDir: path.resolve(import.meta.dir, "../../data/assistant"),
    migrationsDir: path.resolve(import.meta.dir, "../migrations"),
    host: "127.0.0.1",
    port: 3789,
    providerMode: "auto",
    acpHardStallSec: 420,
    acpSoftStallSec: 180,
    openaiModel: "gpt-4.1",
    openaiBaseUrl: "https://api.openai.com/v1",
    dailyBudgetUsd: Infinity,
    researchDailyBudgetUsd: Infinity,
    turnBudgetUsd: Infinity,
    maxOutputTokens: 16384,
    maxToolSteps: 48,
    maxWorkerToolSteps: 80,
    maxBackups: 10,
    maxConcurrentSessions: 3,
    backupOnly: false,
  });
});

test("daily dreams become due at 03:00 local time and run once per slot", () => {
  const previous = new Date(2025, 11, 31, 3);
  const slot = new Date(2026, 0, 1, 3);
  const before = new Date(slot.getTime() - 1);
  expect(getLatestDailyDreamSlotStart(before)).toEqual(previous);
  expect(getLatestDailyDreamSlotStart(slot)).toEqual(slot);
  expect(isDailyDreamDue(null, before)).toBe(true);
  expect(isDailyDreamDue("invalid", before)).toBe(true);
  expect(isDailyDreamDue(previous.toISOString(), before)).toBe(false);
  expect(isDailyDreamDue(before.toISOString(), slot)).toBe(true);
  expect(isDailyDreamDue(slot.toISOString(), slot)).toBe(false);
});

test("bootstrap preserves tool, alias and runtime contributor order", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-bootstrap-"));
  const env = { ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" };
  try {
    const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--provider=mock"], env), {
      env,
      disableHttpServer: true,
      disableBackgroundTimers: true,
      contextContributors: ["override_1", "override_2"].map(name => ({ name, contribute: () => null })),
    });
    try {
      expect(app.server).toBeNull();
      expect(app.toolGateway.listDescriptors(true).map(t => t.name)).toEqual([
        "workspace_read", "workspace_write", "local_fs_read", "local_fs", "local_exec", "spill_read",
        "browser_read", "browser_act", "calendar_list_events", "reminder_agent_inbox", "calendar_create_event",
        "runtime_audit_inspect", "card_authoring_guide", "web_fetch", "web_search", "rule_write", "rule_revoke",
        "memory_search", "memory_write", "memory_forget", "conversation_history", "compress_context",
        "working_state_update", "context_outline", "context_read_range", "identity_write", "work_distill",
        "acp_agent_manage", "self_evolution_manage", "work_session", "work_request_clarification",
      ]);

      // Inspect the installed pipeline and alias transforms without exposing test-only production APIs.
      const args = { action: "original", id: 3 };
      expect(Array.from(app.toolGateway["aliases"], ([name, alias]) => [
        name, alias.targetName, alias.transformArgs({ ...args }),
      ])).toEqual([
        ["workspace_list", "workspace_read", { ...args, action: "list" }],
        ["workspace_delete", "workspace_write", { ...args, action: "delete" }],
        ["workspace_undo", "workspace_write", { ...args, action: "undo" }],
        ["memory_record", "memory_write", args],
        ["work_session_spawn", "work_session", { ...args, action: "spawn" }],
        ["work_session_control", "work_session", args],
      ]);
      expect(app.runtime["opts"].contextContributors?.map(c => c.name)).toEqual([
        "working_state", "device_nodes", "acp_roster", "cognitive_constraints", "cognitive_wiki_recall",
        "vault_memory_v1", "retired_session_history", "override_1", "override_2", "runtime_health_pulse", "dream_notices",
      ]);
    } finally {
      app.shutdown();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
