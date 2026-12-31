import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentPolicyStore, PermissionPolicyManager, toolTaskContext, type ActionIntent } from "../src/agent/core/permission_policy.ts";
import { AcpExecutor } from "../src/agent/orchestration/executors/acp_executor.ts";
import type { AcpToolCallInfo } from "../src/agent/orchestration/executors/acp_client.ts";
import { type ExecutionBoundary, classifyAcpShellRisk, extractUnparsedCommandFamilyKeys } from "../src/agent/execution/execution_boundary.ts";
import { authoritativeChanges, evaluateFileScopeGuard } from "../src/agent/execution/work_sessions.ts";
import { createLocalExecTool } from "../src/agent/tools/local_exec.ts";
import { createLocalFsTool } from "../src/agent/tools/local_fs.ts";
import { createLocalFsReadTool } from "../src/agent/tools/local_fs_read.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelToolGateway, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const migrationsDir = path.resolve(import.meta.dir, "../migrations");
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wave3a-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture() {
  const homeDir = tempDir();
  for (const name of ["Desktop", "Downloads", "Documents"]) fs.mkdirSync(path.join(homeDir, name));
  const db = new KernelDatabase({ dataDir: path.join(homeDir, "state"), migrationsDir });
  cleanup.push(() => db.close());
  const policy = new PermissionPolicyManager(db);
  const store = new AgentPolicyStore(db, policy);
  const gateway = new KernelToolGateway(db, store, new SideEffectLedger(db));
  gateway.registerTool(createLocalFsTool({ homeDir, policy }));
  gateway.registerTool(createLocalFsReadTool({ homeDir }));
  gateway.registerTool(createLocalExecTool({ policy, disableSandbox: true, tempDir: homeDir, maxOutputBytes: 256,
    getDynamicSecrets: () => ["fixture-secret-value"] }));
  const sessionId = db.getOrCreatePrimaryBotSession().id;
  const call = (name: string, args: Record<string, unknown>) => toolTaskContext.run(
    { authorization: "task", interaction: "foreground" },
    () => gateway.invoke(name, args, { sessionId, channel: "companion", contextDataClasses: ["personal"] }),
  );
  return { homeDir, db, policy, store, gateway, call };
}

function acpFixture() {
  const { db, policy, gateway, homeDir } = fixture();
  const sessionId = db.getOrCreatePrimaryBotSession().id;
  const executor = new AcpExecutor({}, { ledger: gateway.ledger }, undefined, policy);
  const options = ["allow_once", "reject_once"].map(kind => ({ kind, name: kind, optionId: kind }));
  let requestId = 0;
  const request = async (environment: ExecutionBoundary["environment"], toolCall: AcpToolCallInfo, verified = true) => {
    const boundary: ExecutionBoundary = { environment, verified, sandboxed: verified, readRoots: [homeDir], writeRoots: [],
      credentials: "none", network: "none", negotiatedMode: null, verificationDetail: "fixture" };
    const { outcome } = await executor["handlePermissionRequest"](sessionId, "codex", 1, undefined, "personal",
      { sessionId, requestId: ++requestId, toolCall, options }, undefined,
      { cwd: homeDir, effectiveMode: "default", boundary, backgroundApprovalPolicy: "pause_and_release" });
    return outcome.outcome === "selected" ? outcome.optionId : "cancelled";
  };
  return { request, policy, executor, sessionId, ledger: gateway.ledger };
}

describe("Wave 3A computer operations", () => {
  test("ACP checks structured env even for fixed host diagnostics", async () => {
    const { request, ledger } = acpFixture();
    const pwd = (env: unknown) => request("host", { kind: "execute", rawInput: { command: "pwd", env } });
    for (const key of ["PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "PYTHONPATH", "BASH_ENV",
      "ENV", "GIT_CONFIG_COUNT", "API_KEY", "DB_PASSWORD", "ACCESS_TOKEN", "CLIENT_SECRET"]) {
      expect(await pwd({ [key]: "fixture" })).toBe("reject_once");
    }
    for (const env of [{ NODE_ENV: "production" }, { ASSISTANT_DISABLE_KEYCHAIN: 0 }, { ASSISTANT_DISABLE_KEYCHAIN: "false" },
      { ALCOR_APPS_DIR: "dir with spaces/../apps" }, { MORI_APPS_DIR: "dir with spaces/../apps" }]) expect(await pwd(env)).toBe("reject_once");
    for (const env of [["PATH=fixture"], ["CI=1", "NODE_ENV=production"], ["BAD"], ["=x"], [123], "PATH=fixture", false, 0, new Date()]) {
      expect(await pwd(env)).toBe("reject_once");
    }
    expect(await pwd(["CI=1", "LABEL=a=b"])).toBe("allow_once");
    expect(await pwd({ CI: "1", NODE_ENV: "test", ASSISTANT_DISABLE_KEYCHAIN: "1" })).toBe("allow_once");
    expect(ledger.listApprovals("pending")).toHaveLength(0);
  });

  test("ACP workflow needs exact authorization even inside a verified workspace", async () => {
    const { request, policy, executor, sessionId, ledger } = acpFixture();
    const workflow = { kind: "other", name: "run_workflow" };
    for (const profile of ["balanced", "autonomous"] as const) {
      policy.setProfile(profile);
      expect(await request("isolated", workflow)).toBe("cancelled");
    }
    const pending = ledger.listApprovals("pending");
    expect(pending).toHaveLength(2);
    const { permissionFamilyKey } = pending[0]!.details.acpPermission as { permissionFamilyKey: string };
    executor.grantSessionApprovalKey(sessionId, permissionFamilyKey);
    expect(await request("isolated", workflow)).toBe("allow_once");
    expect(await request("isolated", { ...workflow, rawInput: { command: "pwd" } })).toBe("cancelled");
    expect(await request("isolated", { name: "run_workflow", rawInput: { command: "pwd" } })).toBe("cancelled");
    expect(await request("host", { kind: "other", name: "run_shell", rawInput: { command: "pwd" } })).toBe("allow_once");
    expect(await request("isolated", { ...workflow, rawInput: { id: 2 } })).toBe("cancelled");
    expect(await request("readonly", workflow)).toBe("reject_once");
  });

  test("ACP git inspections require a verified readonly sandbox and read-only arguments", async () => {
    const { request } = acpFixture();
    const shell = (command: string) => ({ kind: "execute", rawInput: { command } });
    for (const cmd of ["git diff --stat", "git diff --cached -- src/code.ts", "git log -n 5 --oneline",
      "git show HEAD", "git rev-parse --show-toplevel", "git status --porcelain", "git branch --list", "git branch --show-current"]) {
      expect(await request("readonly", shell(cmd))).toBe("allow_once");
      expect(await request("host", shell(cmd))).toBe("cancelled");
    }
    expect(await request("readonly", shell("git diff --stat"), false)).toBe("reject_once");
    for (const cmd of ["git diff >out", "git log --output=out", "git diff --ext-diff", "git -c x=y diff",
      "git diff -c", "git branch --list -D work", "git show .env", "git diff && pwd", "git push", "touch out"]) {
      expect(await request("readonly", shell(cmd))).toBe("reject_once");
    }
    for (const name of ["move_file", "send_message", "write_file"]) {
      expect(await request("readonly", { kind: "other", name })).toBe("reject_once");
    }
  });

  test("profile matrix, hard boundaries, human handoff and exact rule precedence", () => {
    const { policy } = fixture();
    const intent: ActionIntent = { capability: "fs", effect: "read", targets: ["Documents/notes.md"],
      environment: "host", authorization: "none", interaction: "foreground" };
    const decide = (patch: Partial<ActionIntent>) => policy.evaluateIntent({ ...intent, ...patch }).decision;
    for (const profile of ["strict", "balanced", "autonomous"] as const) {
      policy.setProfile(profile);
      const ordinary = profile === "strict" ? "ask" : "allow";
      expect(decide({})).toBe("allow");
      expect(decide({ capability: "process" })).toBe("allow");
      expect(decide({ effect: "write" })).toBe(profile === "autonomous" ? "allow" : "ask");
      expect(decide({ effect: "write", authorization: "task" })).toBe(ordinary);
      expect(decide({ effect: "write", toolName: "workspace_write" })).toBe(ordinary);
      expect(decide({ effect: "write", capability: "browser" })).toBe(ordinary);
      expect(decide({ effect: "write", capability: "pim" })).toBe(ordinary);
      expect(decide({ effect: "execute", capability: "process" })).toBe("ask");
      expect(decide({ effect: "execute", capability: "acp", environment: "isolated" })).toBe(ordinary);
      expect(decide({ effect: "execute", environment: "readonly", authorization: "explicit" })).toBe("deny");
      expect(decide({ effect: "credential", capability: "browser" })).toBe("handoff");
      expect(decide({ targets: ["~/.ssh/id_rsa"], authorization: "explicit" })).toBe("deny");
      expect(decide({ effect: "privileged", authorization: "explicit" })).toBe("deny");
      for (const effect of ["delete", "external_write"] as const) expect(decide({ effect, authorization: "explicit" })).toBe("ask");
    }
    policy.addRule({ decision: "ask", pattern: "Documents/*" });
    expect(decide({ authorization: "explicit" })).toBe("ask");
    const rule = policy.addRule({ decision: "deny", pattern: "Documents/notes.md" });
    expect(policy.evaluateIntent({ ...intent, effect: "delete" }).ruleId).toBe(rule.id);
    expect(decide({ authorization: "explicit", effect: "delete" })).toBe("deny");
  });

  test("legacy import preserves disabled/deny beyond 200 entries, single write and scoped auto_allow", async () => {
    const { db, gateway, policy, call } = fixture();
    const legacy = Array.from({ length: 205 }, (_, i) => ({ toolName: `disabled_${i}`, enabled: i % 2 === 0,
      mode: "deny" as const, scope: { i }, updatedAt: "2026-12-26" }));
    legacy.push({ ...legacy[0]!, toolName: "local_fs" });
    policy.migrateLegacyRules(legacy);
    const first = db.getState("permission_policy_tools");
    policy.migrateLegacyRules(legacy);
    expect(db.getState("permission_policy_tools")).toBe(first);
    expect(policy.toolRules()).toEqual(legacy);
    expect((await call("local_fs", { action: "mkdir", path: "Desktop/new" })).execution.status).toBe("rejected");
    const descriptor = gateway.getDescriptor("local_fs")!;
    gateway.policy.setRule(descriptor, { mode: "auto_allow", enabled: true });
    const restarted = new AgentPolicyStore(db, new PermissionPolicyManager(db));
    expect(restarted.resolveEffectivePermission(descriptor).mode).toBe("scoped");
    expect(db.listPermissionRules()).toHaveLength(0);
    policy.setProfile("strict");
    expect((await call("local_fs", { action: "mkdir", path: "Desktop/new" })).execution.status).toBe("awaiting_approval");
    expect((await call("local_exec", { argv: ["echo", "x"], environment: "isolated" })).execution.status).toBe("failed");
  });

  test("unknown syntax, family denies and deterministic hard fences", () => {
    const root = tempDir();
    for (const cmd of ["find . \\( -name '*.ts' \\)", "cat <<EOF\nok\nEOF", "echo a >/tmp/log",
      "python3 -c 'import json\nprint(1)'", "echo $(pwd)", "for i in a; do echo $i; done", "rg foo ../../workspace"]) {
      expect(classifyAcpShellRisk(cmd, root).level).toBe("unknown_syntax");
    }
    fs.writeFileSync(path.join(root, ".env"), "fixture");
    fs.symlinkSync(".env", path.join(root, "alias"));
    fs.linkSync(path.join(root, ".env"), path.join(root, "second"));
    for (const cmd of ["echo unsafe >alias", "echo unsafe >second", "LD_PRELOAD=x bun test", "DYLD_INSERT_LIBRARIES=x bun test", "PATH=/x bun test", "NODE_OPTIONS=x bun test",
      "rm -rf /", "rm -rf ~/Documents", "rm -rf /Users/example", "cat ~/.ssh/id_rsa", "echo hi >~/file", "echo x >/etc/out", "echo hi > $HOME/x", "cat .env", "sudo whoami"]) {
      const risk = classifyAcpShellRisk(cmd, root);
      expect(risk.level).toBe("hard_red_line");
      expect(risk.confirmation).toBeUndefined();
    }
    expect(extractUnparsedCommandFamilyKeys("echo a && env CI=1 bun test>/tmp/log")).toContain("execute:bun:test");
  });

  test("local_fs defers home and backup resolution until use and fails closed on inaccessible paths", async () => {
    const missing = "/nonexistent/sandbox-blocked-home";
    const args = { action: "mkdir", path: "Desktop/new" };
    for (const options of [{ homeDir: missing }, { homeDir: tempDir(), backupDir: path.join(missing, "undo") }]) {
      const tool = createLocalFsTool(options);
      expect(tool.checkScope!(args, {})).toMatchObject({ allowed: false, reason: expect.stringMatching(/ENOENT|EPERM|EACCES/) });
      await expect(tool.execute(args, {} as never)).rejects.toThrow(/ENOENT|EPERM|EACCES/);
    }
  });

  test("personal roots, batch movement, copy, manifest, rollback and ledger scope", async () => {
    const { call, homeDir, gateway } = fixture();
    fs.writeFileSync(path.join(homeDir, "Downloads/note"), "hello");
    const args = { action: "batch", operations: [
      { action: "mkdir", path: "~/Documents/archive" },
      { action: "move", path: "Downloads/note", to: "Documents/archive/note" },
      { action: "write", path: "Desktop/new", content: "new" },
    ] };
    const result = await call("local_fs", args);
    expect(result.execution.status).toBe("completed");
    const { undoId, operations } = result.execution.result as { undoId: string; operations: unknown[] };
    expect(operations).toHaveLength(3);
    const files = authoritativeChanges({ outputText: "", aborted: false, toolExecutions: [result.execution] })!;
    expect(evaluateFileScopeGuard(files, undefined, ["note"])).toBeTruthy();
    expect((await call("local_fs_read", { action: "read", path: "Documents/archive/note" })).execution.result).toMatchObject({ content: "hello" });
    expect((await call("local_fs", { action: "copy", path: "Desktop/new", to: "Downloads/copy" })).execution.status).toBe("completed");
    expect((await call("local_fs", { action: "write", path: "Desktop/new", content: "lost" })).execution.status).toBe("rejected");
    expect((await call("local_fs", { action: "undo", undoId })).execution.status).toBe("completed");
    expect(fs.readFileSync(path.join(homeDir, "Downloads/note"), "utf8")).toBe("hello");
    expect(fs.existsSync(path.join(homeDir, "Documents/archive"))).toBe(false);
    const overwrite = await call("local_fs", { action: "write", overwrite: true, path: "Downloads/note", content: "updated" });
    expect(overwrite.execution.status).toBe("awaiting_approval");
    const approved = await gateway.approveAndExecute(overwrite.approval!.id);
    expect(approved.execution.status).toBe("completed");
    const restore = await call("local_fs", { action: "undo", undoId: (approved.execution.result as { undoId: string }).undoId });
    expect(restore.execution.status).toBe("completed");
    expect(fs.readFileSync(path.join(homeDir, "Downloads/note"), "utf8")).toBe("hello");
    const failed = await call("local_fs", { action: "batch", operations: [
      { action: "write", path: "Desktop/partial", content: "a" }, { action: "mkdir", path: "Documents/missing/child" },
    ] });
    expect(failed.execution.status).toBe("failed");
    expect(fs.existsSync(path.join(homeDir, "Desktop/partial"))).toBe(false);
  });

  test("protected paths, symlinks including dangling parents, stale undo and concurrent no-clobber", async () => {
    const { homeDir, call } = fixture();
    fs.symlinkSync(homeDir, path.join(homeDir, "Desktop/link"));
    fs.symlinkSync(path.join(homeDir, "missing"), path.join(homeDir, "Desktop/dangling"));
    for (const file of ["Desktop/link/file", "Desktop/dangling/a", "Desktop/../file", "Documents/assistant/src/kernel/a",
      "Desktop/.env", "Desktop/.aws/a", "Desktop/.ssh/key", "Desktop/.gnupg/a", "Downloads/Keychains/a", "other/file"]) {
      expect((await call("local_fs", { action: "write", path: file, content: "x" })).execution.status).toBe("rejected");
    }
    const write = (content: string) => call("local_fs", { action: "write", path: "Desktop/a", content });
    const [a, b] = await Promise.all([write("a"), write("b")]);
    expect(a.execution.status).toBe("completed");
    expect(b.execution.status).not.toBe("completed");
    fs.writeFileSync(path.join(homeDir, "Desktop/a"), "later edit");
    expect((await call("local_fs", { action: "undo", undoId: (a.execution.result as { undoId: string }).undoId })).execution.status).toBe("rejected");
    expect(fs.readFileSync(path.join(homeDir, "Desktop/a"), "utf8")).toBe("later edit");
  });

  test("approval cannot overwrite a changed target or override a later deny, and deletes are reversible", async () => {
    const { gateway, call, homeDir, policy } = fixture();
    const file = path.join(homeDir, "Documents/report");
    fs.writeFileSync(file, "original");
    const write = { action: "write", path: file, overwrite: true, content: "replace" };
    const pending = await call("local_fs", write);
    const raced = await gateway.approveAndExecute(pending.approval!.id, undefined, {
      afterClaimBeforeIo: () => fs.writeFileSync(file, "concurrent change"),
    });
    expect(raced.execution.status).toBe("failed");
    expect(fs.readFileSync(file, "utf8")).toBe("concurrent change");
    const again = await call("local_fs", write);
    const deny = policy.addRule({ decision: "deny", pattern: fs.realpathSync(file) });
    expect((await gateway.approveAndExecute(again.approval!.id)).execution.status).toBe("failed");
    policy.removeRule(deny.id);
    const deletion = await call("local_fs", { action: "delete", path: file });
    expect(deletion.execution.status).toBe("awaiting_approval");
    const deleted = await gateway.approveAndExecute(deletion.approval!.id);
    expect(fs.existsSync(file)).toBe(false);
    const undoId = (deleted.execution.result as { undoId: string }).undoId;
    expect((await call("local_fs", { action: "undo", undoId })).execution.status).toBe("completed");
    expect(fs.readFileSync(file, "utf8")).toBe("concurrent change");
  });

  test("argv, stripped host environment, output cap, redaction and hard timeout", async () => {
    const { gateway, call } = fixture();
    expect((await call("local_exec", { diagnostic: "system" })).execution.result).toMatchObject({ kind: "succeeded", environment: "host" });
    expect((await call("local_exec", { argv: ["sh", "-c", "echo bypass"] })).execution.status).toBe("rejected");
    const approve = async (argv: string[], timeoutMs = 5000) => {
      const pending = await call("local_exec", { argv, timeoutMs });
      expect(pending.execution.status).toBe("awaiting_approval");
      return (await gateway.approveAndExecute(pending.approval!.id)).execution;
    };
    const result = await approve(["python3", "-I", "-c", "import os; print(sorted(os.environ)); print('fixture-secret-value'); print('a'*2048)"]);
    expect(result.result).toMatchObject({ environment: "host", truncated: true, exitCode: 0 });
    const stdout = (result.result as { stdout: string }).stdout;
    expect(stdout).toContain("TMPDIR");
    expect(stdout).not.toMatch(/SSH_AUTH_SOCK|KEYCHAIN|API_KEY|TOKEN|fixture-secret-value/);
    expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(256);
    const utf8 = await approve(["python3", "-I", "-c", "import sys; print('文'*100); print('字'*100, file=sys.stderr)"]);
    const streams = utf8.result as { stdout: string; stderr: string };
    expect(Buffer.byteLength(streams.stdout + streams.stderr)).toBeLessThanOrEqual(256);
    expect(streams.stdout + streams.stderr).not.toContain("�");
    const secret = await approve(["echo", "a".repeat(248) + "fixture-secret-value"]);
    expect((secret.result as { stdout: string }).stdout).not.toContain("fixture");
    const timeout = await approve(["sleep", "5"], 40);
    expect(timeout.status).toBe("failed");
    expect(timeout.errorText).toContain('"timedOut":true');
  });

  test("real native sandbox probe never silently falls back after admission", async () => {
    const { policy, gateway, call } = fixture();
    gateway.registerTool(createLocalExecTool({ policy }));
    const res = await call("local_exec", { argv: ["echo", "native"] });
    if (res.approval) {
      expect(res.execution.targetVersion).toBe("host");
      expect((await gateway.approveAndExecute(res.approval.id)).execution.result).toMatchObject({ environment: "host" });
    } else {
      expect(res.execution.result).toMatchObject({ environment: "isolated", stdout: "native\n" });
    }
  });

  test("computer_ops remains internal with ACP enabled, external hints cannot invent a scope violation", async () => {
    const dataDir = tempDir();
    const app = bootstrapAssistant({ ...loadConfig([], {}), dataDir, migrationsDir, providerMode: "mock" },
      { disableHttpServer: true, disableBackgroundTimers: true, secretStore: new LocalFileSecretStore(dataDir) });
    cleanup.push(() => app.shutdown());
    app.executorRouter.updateSettings({ codingExecutor: "acp" });
    expect(app.executorRouter.resolveExecutionTarget({ taskKind: "computer_ops", profile: "coding" }).isExternal).toBe(false);
    expect(app.executorRouter.resolveExecutionTarget({ profile: "coding", allowDisabled: true }).isExternal).toBe(true);
    for (const gitChangedFiles of [undefined, [], ["outside.md"]]) {
      app.workSessions.setTaskExecutor({ name: "external", execute: async () => ({
        outputText: "changed outside.md", changedFiles: ["outside.md"], locationHints: ["outside.md"],
        toolExecutions: [], aborted: false, gitChangedFiles,
      }) });
      const job = app.workSessions.spawnWorkSession({ title: "scope", goal: "check", allowedPaths: ["inside.md"] });
      await job.completion;
      const detail = app.workSessions.getWorkSessionDetail(job.workSession.id);
      expect(detail.spec.scopeStatus).toBe(!gitChangedFiles ? "scope_unverified" : gitChangedFiles.length ? "scope_violation" : "scope_verified");
      expect(detail.session.status).toBe(gitChangedFiles?.length ? "paused" : "completed");
    }
  });
});
