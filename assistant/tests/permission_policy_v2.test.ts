import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyBrowserActRisk,
  isHardRedLineAllowPattern,
  isPathInsideBaseDir,
  matchPermissionPattern,
  PermissionPolicyManager,
} from "../src/agent/core/permission_policy.ts";
import {
  classifyAcpShellRisk,
} from "../src/agent/orchestration/executors/acp_executor.ts";
import type { BrowserAdapter } from "../src/agent/extensions/types.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const cleanups: Array<() => void | Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

function createScenarioAcpBinary(dir: string, logFile: string): string {
  const binPath = path.join(dir, "mock-acp-policy-v2");
  const script = `#!/usr/bin/env bun
import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const appendLog = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");

if (args.includes("--version")) { console.log("agy 2.1.0-v2-mock"); process.exit(0); }
if (args[0] === "login" && args.includes("--status")) { console.log("Logged in as test@example.com"); process.exit(0); }

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let rpcId = 700;
const pendingReplies = new Map();
const askClient = (method, params) => new Promise((resolve) => {
  const id = rpcId++;
  pendingReplies.set(String(id), resolve);
  send({ jsonrpc: "2.0", id, method, params });
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pendingReplies.get(String(msg.id));
    if (fn) { pendingReplies.delete(String(msg.id)); fn(msg.result ?? msg.error ?? null); }
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_v2_" + Math.random().toString(16).slice(2, 8) } });
    return;
  }
  if (msg.method === "session/set_mode") {
    appendLog({ event: "set_mode", modeId: msg.params?.modeId });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = String(msg.params?.sessionId ?? "");
    const promptText = (msg.params?.prompt ?? []).map((b) => b?.text ?? "").join("\\n");
    const markerIdx = promptText.indexOf("SCENARIO:");
    const results = [];
    if (markerIdx !== -1) {
      const steps = JSON.parse(promptText.slice(markerIdx + "SCENARIO:".length).split("\\n")[0].trim());
      for (const step of steps) {
        const reply = await askClient("session/request_permission", {
          sessionId: sid,
          title: step.title,
          description: step.description,
          toolCall: step.toolCall,
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
          ],
        });
        const chosen = reply?.outcome?.optionId ?? reply?.outcome?.outcome ?? "none";
        appendLog({ event: "perm_reply", stepId: step.stepId, chosen });
        results.push(step.stepId + "=" + chosen);
      }
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: results.join(",") } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

describe("Unified Permission Policy v2 (Balanced Default + Deny/Ask/Allow Rules + Risk-Tiered Personal Tools)", () => {
  test("1. Classifiers: browser risk tiers, balanced dev shell vs hard red-lines, pattern matching & path containment", () => {
    // Browser act risk classification: delete / payment / login flagged; normal actions allowed
    expect(classifyBrowserActRisk({ action: "scroll", scrollDeltaY: 400 }).highRisk).toBe(false);
    expect(classifyBrowserActRisk({ action: "wait", waitForSelector: "#done" }).highRisk).toBe(false);
    expect(classifyBrowserActRisk({ action: "click", selector: "@12", label: "查看详情" }).highRisk).toBe(false);
    expect(classifyBrowserActRisk({ action: "fill", selector: "#search", value: "Stripe payment docs how to delete branch" }).highRisk).toBe(false);

    expect(classifyBrowserActRisk({ action: "click", selector: "@3", label: "删除这条帖子" })).toMatchObject({ highRisk: true, category: "delete" });
    expect(classifyBrowserActRisk({ action: "click", selector: "button.delete-account", label: "确认" })).toMatchObject({ highRisk: true, category: "delete" });
    expect(classifyBrowserActRisk({ action: "click", selector: "@8", label: "立即支付" })).toMatchObject({ highRisk: true, category: "payment" });
    expect(classifyBrowserActRisk({ action: "click", selector: "#checkout-submit", label: "提交" })).toMatchObject({ highRisk: true, category: "payment" });
    expect(classifyBrowserActRisk({ action: "click", selector: "@5", label: "登录账号" })).toMatchObject({ highRisk: true, category: "auth" });
    expect(classifyBrowserActRisk({ action: "click", selector: "@5", label: "确认登录" })).toMatchObject({ highRisk: true, category: "auth" });
    expect(classifyBrowserActRisk({ action: "fill", selector: "input[name=password]", value: "abc" })).toMatchObject({ highRisk: true, category: "auth" });
    expect(classifyBrowserActRisk({ action: "fill", selector: "#otp", label: "输入验证码", value: "123456" })).toMatchObject({ highRisk: true, category: "auth" });
    expect(classifyBrowserActRisk({ action: "fill", selector: ".login-modal input", label: "关闭登录弹窗", value: "13800138000" })).toMatchObject({ highRisk: true, category: "auth" });
    expect(classifyBrowserActRisk({ action: "click", selector: "button.close-account", label: "close account" })).toMatchObject({ highRisk: true, category: "delete" });

    // Benign dismissal of closable login/signup overlays (clicking close/skip or pressing Escape) MUST NOT be blocked as login
    expect(classifyBrowserActRisk({ action: "click", selector: "@2", label: "关闭登录弹窗" }).highRisk).toBe(false);
    expect(classifyBrowserActRisk({ action: "click", selector: ".login-modal .close-btn", label: "dismiss login modal" }).highRisk).toBe(false);
    expect(classifyBrowserActRisk({ action: "click", selector: "@7", label: "暂不登录" }).highRisk).toBe(false);
    expect(classifyBrowserActRisk({ action: "press", value: "Escape", label: "关闭登录弹窗" }).highRisk).toBe(false);

    // Balanced dev shell commands (safe local build/test/lint/local-git & 2>&1 / 2>/dev/null)
    for (const safeCmd of [
      "bun test",
      "bun test > /tmp/out.txt",
      "cd assistant && bun run verify",
      "bun test tests/core_agent_hardening.test.ts",
      "bun run verify",
      "bun run lint 2>&1 | tail -n 20",
      "rg -n \"calendar\" src/ 2>/dev/null",
      "npm test",
      "pnpm run typecheck",
      "tsc --noEmit",
      "cargo test",
      "go test ./...",
      "pytest -q",
      "swift test",
      "git add src/app.ts && git commit -m 'fix: update'",
      "git -C /tmp/repo status 2>&1",
    ]) {
      expect({ safeCmd, red: classifyAcpShellRisk(safeCmd).level === "hard_red_line" }).toEqual({ safeCmd, red: false });
    }

    // Hard red-line commands ALWAYS rejected from auto-approve
    for (const badCmd of [
      "rm -rf /tmp/foo",
      "git push origin main",
      "git -C /tmp/repo push --force",
      "git reset --hard HEAD~1",
      "git clean -fd",
      "git branch -D feat/x",
      "sudo bun test",
      "bun publish",
      "bun test && rm -rf /tmp/foo",
      "curl -X POST https://example.com -d '{}'",
      "cat ~/.ssh/id_rsa",
      "kill -9 1234",
      "bash -c 'bun test'",
    ]) {
      expect({ badCmd, red: classifyAcpShellRisk(badCmd).level === "hard_red_line" }).toEqual({ badCmd, red: true });
    }

    // Wildcard pattern matcher & red-line allow-rule refusal
    expect(matchPermissionPattern("acp:execute:bun:*", "acp:execute:bun:test")).toBe(true);
    expect(matchPermissionPattern("acp:execute:bun:*", "acp:execute:npm:test")).toBe(false);
    expect(isHardRedLineAllowPattern("*")).toBe(true);
    expect(isHardRedLineAllowPattern("acp:execute:rm")).toBe(true);
    expect(isHardRedLineAllowPattern("acp:execute:git:push")).toBe(true);
    expect(isHardRedLineAllowPattern("acp:delete:file")).toBe(true);
    expect(isHardRedLineAllowPattern("acp:execute:mkdir")).toBe(false);
    expect(isHardRedLineAllowPattern("acp:other:run_workflow")).toBe(false);

    // Path containment
    const root = makeTempDir("pa-contain-");
    expect(isPathInsideBaseDir("src/app.ts", root)).toBe(true);
    expect(isPathInsideBaseDir(path.join(root, "nested/a.ts"), root)).toBe(true);
    expect(isPathInsideBaseDir("../outside.ts", root)).toBe(false);
    expect(isPathInsideBaseDir("/etc/hosts", root)).toBe(false);
  });

  test("2. PermissionPolicyManager enforces deny > ask > allow precedence, refuses red-line allows, and exposes REST CRUD", async () => {
    const dataDir = makeTempDir("pa-policy-rest-");
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true },
    );
    cleanups.push(async () => { await app.workSessions.quiesce().catch(() => undefined); app.shutdown(); });
    const base = app.server!.url.replace(/\/+$/, "");

    // Default profile is balanced with 0 rules
    const initialRes = await fetch(`${base}/api/permissions/policy`);
    expect(initialRes.status).toBe(200);
    const initialJson = await initialRes.json() as { policy: { profile: string; rules: unknown[]; hardRedLines: string[] } };
    expect(initialJson.policy.profile).toBe("balanced");
    expect(initialJson.policy.rules).toEqual([]);
    expect(initialJson.policy.hardRedLines.length).toBeGreaterThanOrEqual(4);

    // Switch profile via REST
    const putStrict = await fetch(`${base}/api/permissions/policy`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: "strict" }),
    });
    expect(putStrict.status).toBe(200);
    expect(((await putStrict.json()) as { policy: { profile: string } }).policy.profile).toBe("strict");

    // Reject invalid profile & red-line allow rule
    expect((await fetch(`${base}/api/permissions/policy`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ profile: "yolo" }),
    })).status).toBe(400);
    expect((await fetch(`${base}/api/permissions/rules`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "allow", pattern: "acp:execute:rm" }),
    })).status).toBe(400);

    // Add allow + ask + deny rules and verify precedence: deny > ask > allow
    const addAllow = await (await fetch(`${base}/api/permissions/rules`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "allow", pattern: "acp:execute:bun:*" }),
    })).json() as { rule: { id: string } };
    const addAsk = await (await fetch(`${base}/api/permissions/rules`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "ask", pattern: "acp:execute:bun:test" }),
    })).json() as { rule: { id: string } };
    expect(app.permissionPolicy.evaluateTargets(["acp:execute:bun:test"])?.decision).toBe("ask");
    expect(app.permissionPolicy.evaluateTargets(["acp:execute:bun:run"])?.decision).toBe("allow");

    const addDeny = await (await fetch(`${base}/api/permissions/rules`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "deny", pattern: "acp:execute:bun:test" }),
    })).json() as { rule: { id: string } };
    expect(app.permissionPolicy.evaluateTargets(["acp:execute:bun:test"])?.decision).toBe("deny");

    // Delete rules cleanly
    expect((await fetch(`${base}/api/permissions/rules/${addDeny.rule.id}`, { method: "DELETE" })).status).toBe(200);
    expect(app.permissionPolicy.evaluateTargets(["acp:execute:bun:test"])?.decision).toBe("allow");
    expect((await fetch(`${base}/api/permissions/rules/${addAllow.rule.id}`, { method: "DELETE" })).status).toBe(200);
    expect(app.permissionPolicy.evaluateTargets(["acp:execute:bun:test"])).toBeNull();
    // addAsk was replaced by addDeny (same exact pattern), so deleting addAsk returns 404
    expect((await fetch(`${base}/api/permissions/rules/${addAsk.rule.id}`, { method: "DELETE" })).status).toBe(404);
  });

  test("3. ACP balanced mode auto-approves workspace edits and gates host execution, blocks deletes/pushes/outside edits, and persists remember:true across sessions", async () => {
    const root = makeTempDir("pa-acp-v2-e2e-");
    const logFile = path.join(root, "acp-v2-log.jsonl");
    const mockBin = createScenarioAcpBinary(root, logFile);
    const dataDir = path.join(root, "data");

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, env: { ...process.env, AGY_BIN: mockBin } },
    );
    cleanups.push(async () => { await app.workSessions.quiesce().catch(() => undefined); app.shutdown(); });
    const base = app.server!.url.replace(/\/+$/, "");
    app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy", acpMode: "accept-edits", acpWorktreeIsolation: false });

    // Session 1 (balanced):
    // 1. in-cwd edit -> AUTO
    // 2. bun test 2>&1 | tail -n 10 -> PROMPT
    // 3. git commit -m "ok" -> PROMPT
    // 4. out-of-cwd edit (/etc/hosts) -> PROMPT (reject)
    // 5. delete tool (kind: delete) -> PROMPT (reject)
    // 6. git push origin main -> PROMPT (reject)
    // 7. run_workflow -> PROMPT -> approve with `{ remember: true }`!
    const s1Steps = [
      { stepId: "edit_in_cwd", toolCall: { toolCallId: "e1", title: "Edit app.ts", name: "edit_file", kind: "edit", locations: [{ path: "src/app.ts" }] } },
      { stepId: "bun_test_pipe", toolCall: { toolCallId: "e2", title: "Run tests", kind: "execute", rawInput: { command: "bun test 2>&1 | tail -n 10" } } },
      { stepId: "git_commit", toolCall: { toolCallId: "e3", title: "Commit", kind: "execute", rawInput: { command: "git commit -m 'ok'" } } },
      { stepId: "edit_outside", toolCall: { toolCallId: "e4", title: "Edit /etc/hosts", name: "edit_file", kind: "edit", locations: [{ path: "/etc/hosts" }] } },
      { stepId: "delete_file", toolCall: { toolCallId: "e5", title: "Delete file", name: "delete_file", kind: "delete", locations: [{ path: "src/app.ts" }] } },
      { stepId: "git_push", toolCall: { toolCallId: "e6", title: "Push remote", kind: "execute", rawInput: { command: "git push origin main" } } },
      { stepId: "run_workflow", toolCall: { toolCallId: "e7", title: "Run run_workflow", name: "run_workflow", kind: "other" } },
    ];

    const ws1 = app.workSessions.spawnWorkSession({
      backgroundApprovalPolicy: "wait",
      title: "Balanced ACP session 1",
      goal: `SCENARIO:${JSON.stringify(s1Steps)}`,
      profile: "coding",
    });

    const rejectNextCard = async (expectedSubstring: string, seenIds: Set<string>) => {
      const card = await waitFor(() =>
        app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === ws1.workSession.id && !seenIds.has(a.id)),
      );
      seenIds.add(card.id);
      expect(card.details.acpPermission).toMatchObject({ toolTitle: expect.stringContaining(expectedSubstring) });
      const r = await fetch(`${base}/api/inbox/${encodeURIComponent(card.id)}/reject`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ note: "denied" }),
      });
      expect(r.status).toBe(200);
      return card;
    };

    const seen = new Set<string>();
    await rejectNextCard("Run tests", seen);
    await rejectNextCard("Commit", seen);
    await rejectNextCard("Edit /etc/hosts", seen);
    await rejectNextCard("Delete file", seen);
    await rejectNextCard("Push remote", seen);

    // Approve `run_workflow` with `remember: true` so future sessions auto-allow it!
    const wfCard = await waitFor(() =>
      app.toolGateway.ledger.listApprovals("pending").find((a) => a.sessionId === ws1.workSession.id && !seen.has(a.id)),
    );
    seen.add(wfCard.id);
    expect(wfCard.details.acpPermission).toMatchObject({ toolTitle: expect.stringContaining("run_workflow") });
    expect((wfCard.details.acpPermission as { rememberablePattern?: string }).rememberablePattern).toMatch(/^acp:other:run_workflow:[a-f0-9]{32}$/);
    const approveWf = await fetch(`${base}/api/inbox/${encodeURIComponent(wfCard.id)}/approve`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ remember: true }),
    });
    expect(approveWf.status).toBe(200);
    await ws1.completion;

    // Session 1 should have created 6 cards (only the in-cwd edit was auto-approved)
    expect(app.toolGateway.ledger.listApprovals().filter((a) => a.sessionId === ws1.workSession.id)).toHaveLength(6);
    expect(app.permissionPolicy.listRules().some((r) => r.decision === "allow" && r.pattern.startsWith("acp:other:run_workflow:"))).toBe(true);

    // Session 2 (brand new work session!):
    // - `run_workflow` MUST auto-approve with ZERO popup thanks to persisted `remember: true` rule!
    // - Explicit `deny` rule on `acp:execute:bun:test` MUST override balanced auto-approve and reject immediately!
    app.permissionPolicy.addRule({ decision: "deny", pattern: "acp:execute:bun:test" });
    const s2Steps = [
      { stepId: "s2_wf", toolCall: { toolCallId: "w1", title: "Run run_workflow", name: "run_workflow", kind: "other" } },
      { stepId: "s2_denied_test", toolCall: { toolCallId: "w2", title: "Run bun test", kind: "execute", rawInput: { command: "bun test" } } },
    ];
    const ws2 = app.workSessions.spawnWorkSession({
      title: "Balanced ACP session 2",
      goal: `SCENARIO:${JSON.stringify(s2Steps)}`,
      profile: "coding",
    });
    await ws2.completion;

    // ZERO approval cards in session 2 (wf auto-allowed, bun test auto-denied by explicit deny rule!)
    expect(app.toolGateway.ledger.listApprovals().filter((a) => a.sessionId === ws2.workSession.id)).toHaveLength(0);
    const logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const s2Replies = logs.filter((e) => e.event === "perm_reply" && String(e.stepId).startsWith("s2_"));
    expect(s2Replies.map((r) => [r.stepId, r.chosen])).toEqual([
      ["s2_wf", "allow_once"],
      ["s2_denied_test", "reject_once"],
    ]);
    // Non-isolated host CWD routes through Alcor (`set_mode: "default"`) so Alcor enforces deny rules & red-lines
    // while still auto-approving in-cwd edits under balanced.
    expect(logs.some((e) => e.event === "set_mode" && e.modeId === "default")).toBe(true);
  });

  test("4. Personal tools under balanced: browser normal auto-allows & delete/pay/login asks; workspace write auto-allows & delete asks; timed reminder runs directly", async () => {
    const dataDir = makeTempDir("pa-personal-balanced-");
    const pim = new InMemoryPimBackend();
    const browserActs: unknown[] = [];
    const snapshot = '@4 button "展开评论"\n@5 button "删除账号"\n@6 button "确认支付"\n@7 textbox "密码" css:input[type=password]';
    const mockBrowser: BrowserAdapter = {
      name: "mock_browser",
      checkStatus: async () => ({ adapter: "mock_browser", available: true, detail: "ok" }),
      read: async (r) => ({ adapter: "mock_browser", spaceId: "sp_1", pageLabel: "p1", action: r.action, url: "about:blank", title: "Example", snapshot, text: "hi" }),
      act: async (r) => { browserActs.push(r); return { adapter: "mock_browser", spaceId: "sp_1", pageLabel: "p1", action: r.action, url: "about:blank", title: "Example", snapshot }; },
      handOff: async () => ({ adapter: "mock_browser", spaceId: "sp_1", pageLabel: "p1", handedOff: true, reason: "manual" }),
      dispose: () => undefined,
    };

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      {
        secretStore: new LocalFileSecretStore(dataDir),
        browserAdapter: mockBrowser,
        pimBackend: pim,
        disableBackgroundTimers: true,
        disableHttpServer: true,
      },
    );
    cleanups.push(async () => { await app.workSessions.quiesce().catch(() => undefined); app.shutdown(); });

    const session = app.db.getOrCreatePrimaryBotSession();
    const ctx = { sessionId: session.id, messageId: "m1", channel: "web" as const, contextDataClasses: ["personal" as const] };

    // Workspace write -> auto-allow; workspace delete -> approval!
    const wsWrite = await app.toolGateway.invoke("workspace_write", { action: "write", path: "notes/demo.md", content: "hello" }, ctx);
    expect(wsWrite.execution.status).toBe("completed");
    const wsDel = await app.toolGateway.invoke("workspace_write", { action: "delete", path: "notes/demo.md" }, ctx);
    expect(wsDel.execution.status).toBe("awaiting_approval");

    // Browser normal click -> auto-allow; delete / payment / login -> approval!
    await app.toolGateway.invoke("browser_read", { action: "snapshot" }, ctx);
    const bNormal = await app.toolGateway.invoke("browser_act", { action: "click", selector: "@4", label: "展开评论" }, ctx);
    expect(bNormal.execution.status).toBe("completed");
    for (const risky of [
      { action: "click", selector: "@5", label: "删除账号" },
      { action: "click", selector: "@6", label: "确认支付 99 元" },
      { action: "fill", selector: "input[type=password]", value: "secret123", label: "输入密码" },
    ]) {
      const r = await app.toolGateway.invoke("browser_act", risky, ctx);
      expect(r.execution.status).toBe(risky.action === "click" && risky.label === "删除账号" ? "awaiting_approval" : "rejected");
    }

    // Personal calendar create under balanced -> auto-allow; under strict -> approval!
    const calBalanced = await app.toolGateway.invoke("calendar_create_event", {
      calendarName: "个人", title: "产品对齐", startIso: "2026-12-22T10:00:00+08:00", endIso: "2026-12-22T11:00:00+08:00",
    }, ctx);
    expect(calBalanced.execution.status).toBe("completed");
    app.permissionPolicy.setProfile("strict");
    const calStrict = await app.toolGateway.invoke("calendar_create_event", {
      calendarName: "个人", title: "严格模式日程", startIso: "2026-12-22T14:00:00+08:00", endIso: "2026-12-22T15:00:00+08:00",
    }, ctx);
    expect(calStrict.execution.status).toBe("awaiting_approval");
    const bStrict = await app.toolGateway.invoke("browser_act", { action: "click", selector: "@4", label: "展开评论" }, ctx);
    expect(bStrict.execution.status).toBe("awaiting_approval");

    // Back to balanced: interactive timed reminder executes directly without forcing a draft confirmation card!
    app.permissionPolicy.setProfile("balanced");
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const turn = await app.runtime.sendMessage({
      sessionId: session.id,
      content: `/tool reminder_agent_inbox ${JSON.stringify({ action: "add", title: "明天复查权限", dueIso: futureIso })}`,
      chat: {},
    }).completion;
    expect(turn.assistantMessage.metadata.inlineApprovals ?? []).toHaveLength(0);
    expect(pim.reminders.some((r) => r.title === "明天复查权限")).toBe(true);
  });
});
