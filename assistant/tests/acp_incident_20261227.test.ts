import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initReviewRepo } from "./fixtures/evolution_review.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { parseShellAction } from "../src/agent/execution/acp_action.ts";
import { classifyAcpShellRisk, classifyLocalShellRisk, type ExecutionBoundary } from "../src/agent/execution/execution_boundary.ts";
import { resolveExecutionPolicy } from "../src/agent/execution/execution_policy.ts";
import { deriveAcpExecutionOutcome } from "../src/agent/execution/outcome.ts";
import type { TaskExecutionRequest } from "../src/agent/extensions/types.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function fixture(fetchImpl?: typeof fetch) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-incident-"));
  const repo = path.join(root, "dirty repo");
  const dataDir = path.join(root, "data");
  const binary = path.join(root, "mock-acp");
  const log = path.join(root, "rpc.log");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  fs.writeFileSync(path.join(repo, "dirty.ts"), "uncommitted");
  fs.writeFileSync(binary, `#!/usr/bin/env bun
import fs from "node:fs";
import readline from "node:readline";
const record = data => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(data) + "\\n");
const send = data => console.log(JSON.stringify({jsonrpc:"2.0", ...data}));
const done = (id, stopReason) => send({id, result:{stopReason}});
let current;
if (process.argv.includes("--version") || process.argv.includes("login")) { console.log("mock 1.0"); process.exit(0); }
readline.createInterface({ input:process.stdin }).on("line", line => {
  const {id, method, params, result} = JSON.parse(line);
  if (method === "initialize") {
    record({pid:process.pid,args:process.argv.slice(2),cwd:process.cwd()});
    send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:false}}});
  } else if (method === "session/new") {
    const modes = ["read-only","workspace-write","auto","agent-full-access","default"];
    send({id,result:{sessionId:"incident",modes:{availableModes:modes.map(id=>({id,name:id}))}}});
  } else if (method === "session/set_mode") {
    record({mode:params.modeId}); send({id,result:{}});
  } else if (method === "session/prompt") {
    current = id;
    const text = params.prompt.map(p=>p.text).join("\\n");
    const command = JSON.parse(text.split("INCIDENT:").pop().split("\\n")[0]);
    if (command === "hang") return;
    if (command === "interrupt") return done(id,"cancelled");
    if (!command) return done(id,"end_turn");
    record({requested:Date.now()});
    send({id:999,method:"session/request_permission",params:{sessionId:"incident",
      toolCall:{kind:"execute",toolCallId:"op",title:"check .env secrets",rawInput:{command}},
      options:["allow_once","reject_once"].map(kind=>({kind,optionId:kind,name:kind}))}});
  } else if (id === 999) {
    const answer = result.outcome.optionId || "cancelled";
    record({answer});
    if (answer === "allow_once") send({method:"session/update",params:{sessionId:"incident",
      update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"done"}}}});
    done(current,answer === "allow_once" ? "end_turn" : "cancelled");
  } else if (method !== "session/cancel") send({id,result:{}});
});`, { mode: 0o755 });
  const start = () => bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--provider", "mock"], {}), {
    disableBackgroundTimers: true, disableHttpServer: true, deliveryCoalesceMs: 0, fetchImpl,
    env: { ...process.env, AGY_BIN: binary, CODEX_ACP_BIN: binary },
  });
  let app = start();
  app.executorRouter.updateSettings({ codingExecutor: "acp", acpAgentId: "agy" });
  const parentSessionId = app.db.getOrCreatePrimaryBotSession().id;
  const spawn = (command: string) => app.workSessions.spawnWorkSession({
    parentSessionId, title: "检查仓库", goal: "INCIDENT:" + JSON.stringify(command),
    cwd: repo, sourceKind: "user_turn", executor: "agy", profile: "coding",
  });
  const records = () => fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const messages = () => app.db.listMessages(parentSessionId);
  const reply = (text: string) => app.orchestrator.tryHandleControlFastPath(parentSessionId, text);
  const restart = async () => { await app.shutdownGracefully(); app = start(); return app; };
  cleanup.push(async () => { await app.shutdownGracefully(); fs.rmSync(root, { recursive: true, force: true }); });
  return { app, repo, parentSessionId, spawn, records, messages, reply, restart };
}

test("dirty checkout and quoted git -C ls-remote stay in the original repo", async () => {
  const { app, repo, spawn, records } = fixture();
  expect(app.acpExecutor.resolveAgentRuntimeConfig("agy").worktreeIsolation).toBe(false);
  const run = spawn('git -C "' + repo + '" ls-remote origin HEAD');
  await run.completion;
  expect(records()[0].cwd).toBe(fs.realpathSync(repo));
  expect(records().at(-1).answer).toBe("allow_once");
  expect(app.workSessions.getWorkSessionDetail(run.workSession.id).spec.worktreePath).toBeNull();
  expect(fs.readFileSync(path.join(repo, "dirty.ts"), "utf8")).toBe("uncommitted");
  app.permissionPolicy.addRule({ decision: "deny", pattern: "acp:execute:git:ls-remote" });
  const denied = spawn('git -C "' + repo + '" ls-remote origin HEAD');
  await denied.completion;
  expect(records().at(-1).answer).toBe("reject_once");
});

test("permission denial and unsolicited provider cancellation reach the parent, user cancellation stays quiet", async () => {
  const { app, spawn, messages } = fixture();
  for (const [command, expected] of [
    ["cat ~/.ssh/id_rsa", { kind: "blocked", reason: "permission_denied" }],
    ["interrupt", { kind: "failed", errorCode: "acp_provider_cancelled" }],
  ] as const) {
    const run = spawn(command);
    await run.completion;
    await app.workSessions.waitForDelivery(run.workSession.id);
    expect(app.workSessions.getWorkSessionDetail(run.workSession.id).spec.lastOutcome).toMatchObject(expected);
    expect(messages().at(-1)?.metadata.workerDigest).toMatchObject({ workSessionId: run.workSession.id });
  }
  const run = spawn("hang");
  await Bun.sleep(60);
  app.workSessions.controlWorkSession(run.workSession.id, "cancel");
  await run.completion;
  expect(app.workSessions.getWorkSessionDetail(run.workSession.id).spec.lastOutcome).toMatchObject({ kind: "cancelled", reason: "user" });
  expect(messages().filter(m => m.metadata.workerDigest)).toHaveLength(2);
});

test("only path operands are checked, including script file reads and redirects", () => {
  for (const command of [
    "python3 -c 'import re; print(re.compile(\".env|secret\"))'",
    "node -e 'console.log(/.env|secret/.test(text))'", "rg -n 'secret|.env' src",
    "grep -e '.env' -e secret README.md", "cd 'my project' && git -C . ls-remote origin",
  ]) expect(classifyAcpShellRisk(command).level).not.toBe("hard_red_line");
  expect(parseShellAction("cd subdir && cat input > output", "/repo", { cwd: "src" })).toMatchObject({
    paths: ["/repo/src/subdir", "/repo/src/subdir/input"], redirects: ["/repo/src/subdir/output"],
  });
  for (const command of ["git -C 'my repo' add assistant/src/kernel/db.ts", "sed -i '' s/a/b/ assistant/src/kernel/db.ts",
    "cat ~/.ssh/id_rsa", "grep foo .env", "security dump-keychain", "cat < /etc/shadow",
    "python3 -c 'open(\".env\").read()'", "echo ok > assistant/src/kernel/db.ts", "sudo true", "rm -rf ~"]) {
    expect(classifyAcpShellRisk(command).level).toBe("hard_red_line");
  }
  const outcome = deriveAcpExecutionOutcome({ taskId: "work", taskRevision: 1, attemptId: "one", stopReason: "cancelled",
    permissionDeniedCount: 0, permissionExpiredCount: 1, toolSucceededCount: 0, toolFailedCount: 0, changedFiles: [], finalMessageText: "" });
  expect(outcome).toMatchObject({ kind: "blocked", reason: "approval_expired" });
  // Explicit user cancellation / supersede still takes precedence over an earlier denial, while denial beats background approval_required.
  expect(deriveAcpExecutionOutcome({ taskId: "work", taskRevision: 1, attemptId: "two", stopReason: "cancelled",
    cancellationSource: "user", permissionDeniedCount: 1, permissionExpiredCount: 0, toolSucceededCount: 0, toolFailedCount: 1, changedFiles: [], finalMessageText: "" }))
    .toMatchObject({ kind: "cancelled", reason: "user" });
  expect(deriveAcpExecutionOutcome({ taskId: "work", taskRevision: 1, attemptId: "three", stopReason: "cancelled",
    backgroundApprovalBlocked: { approvalId: "apr_bg", toolKind: "execute", toolTitle: "push", command: "git push" },
    permissionDeniedCount: 1, permissionExpiredCount: 0, toolSucceededCount: 0, toolFailedCount: 1, changedFiles: [], finalMessageText: "" }))
    .toMatchObject({ kind: "blocked", reason: "permission_denied" });
});

test("structured inspections bind all targets and distinguish regex literals from executable syntax", () => {
  const { repo } = fixture();
  const boundary: ExecutionBoundary = {
    environment: "isolated", readRoots: [repo], writeRoots: [repo], verified: true, sandboxed: true,
    network: "none", credentials: "none", negotiatedMode: "workspace-write", verificationDetail: "fixture",
  };
  const risk = (command: string, context = boundary) => classifyAcpShellRisk(command, repo, context.writeRoots, context);
  const kernel = "assistant/src/kernel/db.ts";
  expect(parseShellAction('rg "a|b" src | head -n 2', repo)).toMatchObject({
    commands: [{ bin: "rg", argv: ["a|b", "src"] }, { bin: "head", argv: ["-n", "2"] }],
    hasUnquotedOperator: true, hasExpansion: false,
  });
  expect(parseShellAction("cat <<EOF\nok\nEOF")).toMatchObject({ hasInputRedirect: true, hasHereDoc: true });
  expect(parseShellAction("cat < input")).toMatchObject({ hasInputRedirect: true, hasHereDoc: false });
  expect(parseShellAction("cat *.ts").hasGlob).toBe(true);
  expect(parseShellAction('rg -m5 -Tjs --max-depth 3 --iglob "*.ts" --color never --ignore-file=ignore -fpatterns -- src', repo))
    .toMatchObject({ hasGlob: false, paths: ["ignore", "patterns", "src"].map(file => path.join(repo, file)) });
  for (const cmd of [
    "rg -n 'a|b'", "rg -n --max-count 5 --type-not js -- 'a|b' src", "rg --files src",
    "rg -n -fpatterns src", "grep -rin --exclude-from=exclude -e '.env' src", "grep -- -R src",
    "rg '$(literal)' src", 'rg "\\$literal" src', "cat " + kernel, "wc -l src/file.ts", "ls -la src",
    "tail -n 4 file", "head -20 file", "stat src", "egrep -i 'a|b' src", "fgrep x src",
  ]) expect({ cmd, level: risk(cmd).level }).toEqual({ cmd, level: "read" });
  for (const flag of ["--pre sh", "--pre-glob x", "--hostname-bin=x", "-z", "--search-zip", "--hidden", "-.",
    "--no-ignore", "-u", "-uu", "--unrestricted", "-L", "-rnL", "-nz", "--follow"]) {
    expect(risk("rg " + flag + " foo src").level).not.toBe("read");
  }
  for (const cmd of ["grep -R foo src", "grep -inR foo src", "grep --dereference-recursive foo src", "tail -f file",
    "tail -F file", "tail -zf file", "tail --follow=name file", "cat *", "cat < /etc/passwd", "cat file >/dev/null",
    "cat file 2>&1", "rg foo src > /tmp/out", "rg foo src | sh", "rg foo src && pwd", "cat", "grep foo", "sed -n 1p src",
    "find src", "awk 1 src", "./cat src", "env cat src", "cat 'unterminated"]) expect(risk(cmd).level).not.toBe("read");
  for (const cmd of ["echo x > " + kernel, "tee " + kernel, "git add " + kernel, "git checkout -- " + kernel,
    "git reset " + kernel, "git commit " + kernel, "sed -i '' s/a/b/ " + kernel + " README.md",
    "sed -i '' s/a/b/ " + kernel, "cat " + kernel + " | sh", "rg foo " + kernel + " > /tmp/out",
    "rg --pre sh x " + kernel, "rg --ignore-file .env x src", "grep --exclude-from=.env x src", "rg -f.env src",
    "cat .env", "cat ~/.ssh/id_rsa", "cat data/assistant/state.json", "cat ~/Library/Keychains/login.keychain-db"]) {
    expect(risk(cmd)).toEqual({ level: "hard_red_line", reason: "sensitive_path" });
  }
  for (const cmd of ['rg -n "$(cat ~/.ssh/id_rsa)" assistant/src/types.ts', 'grep "${OPENAI_API_KEY}" README.md',
    'rg "\x60cat .env\x60" src', 'rg "$VAR" src', 'env rg "$(cat .env)" src']) {
    expect(parseShellAction(cmd).hasExpansion).toBe(true);
    expect(risk(cmd)).toMatchObject({ level: "hard_red_line" });
    expect(risk(cmd).confirmation).toBeUndefined();
  }
  const host = { ...boundary, environment: "host" as const, verified: false, sandboxed: false };
  expect(risk("cat /etc/passwd", host).level).not.toBe("read");
  expect(risk("rg foo", host).level).not.toBe("read");
  expect(risk("rg -fpatterns", host).level).not.toBe("read");
  expect(risk("rg foo", { ...boundary, verified: false }).level).not.toBe("read");
  expect(risk("cat " + kernel, host).level).toBe("read");
  expect(classifyLocalShellRisk("cat " + kernel).level).toBe("hard_red_line");
  fs.symlinkSync("/etc/passwd", path.join(repo, "escape"));
  fs.symlinkSync("/etc", path.join(repo, "escapedir"));
  fs.linkSync(path.join(repo, "dirty.ts"), path.join(repo, "hardlink"));
  for (const cmd of ["cat escape", "cat escapedir/../outside", "cat ~root/file", "cat hardlink", "rg --ignore-file escape foo src", "grep -fescape src"]) {
    expect(risk(cmd, host).level).not.toBe("read");
  }
});

test("paused evolution keeps its original diagnostic through system cleanup", async () => {
  const { app, repo } = fixture();
  initReviewRepo(repo);
  const command = "tee assistant/src/kernel/db.ts";
  const run = app.workSessions.spawnWorkSession({
    sourceKind: "evolution", parentSessionId: null, executor: "agy", profile: "coding",
    title: "权限暂停", goal: "INCIDENT:" + JSON.stringify(command), cwd: repo, worktreePath: repo,
    executionModeIntent: "workspace_write", requireVerifiedBoundary: true, backgroundApprovalPolicy: "pause_and_release",
  });
  await run.completion;
  const id = run.workSession.id;
  const before = app.workSessions.getWorkSessionDetail(id);
  expect(before.session.status).toBe("paused");
  expect(before.spec.lastOutcome).toMatchObject({ kind: "blocked", reason: "permission_denied" });
  const diagnosticId = before.spec.lastOutcome!.notice!.diagnosticId!;
  expect(app.workSessions.cancelWorkSessionsForWorktree(repo)).toEqual([id]);
  const after = app.workSessions.getWorkSessionDetail(id);
  expect(after.session.status).toBe("cancelled");
  expect(after.spec.lastOutcome).toEqual(before.spec.lastOutcome);
  expect(app.workSessions.diagnostics.readForWork(id, diagnosticId)).toMatchObject({ command, code: "permission_denied" });
  expect(app.db.listWorkAttempts(id)).toHaveLength(1);
});

test("host inspection outside read roots still requires explicit approval", async () => {
  const { app, spawn } = fixture();
  const run = spawn("cat /etc/passwd");
  await run.completion;
  const spec = app.workSessions.getWorkSessionDetail(run.workSession.id).spec;
  expect(spec.lastOutcome).toMatchObject({ kind: "blocked", reason: "approval_required" });
  expect(app.toolGateway.ledger.getApproval(spec.pendingApprovalId!)?.status).toBe("pending");
});

test("native trust follows user provenance and policy changes replace pooled processes", async () => {
  const { app, repo, records } = fixture();
  const workSession = app.db.createSession({ kind: "work", channel: "work", title: "trust", dataClass: "personal", taskSpecJson: "{}" });
  const req: TaskExecutionRequest = { workSession, sourceKind: "user_turn", dataClass: "personal", cwd: repo, prompt: 'INCIDENT:""' };
  app.permissionPolicy.setProfile("autonomous");
  for (const customArgs of ["--dangerously-skip-permissions", "--yolo"]) {
    expect(() => app.executorRouter.updateProfile("agy", { customArgs })).toThrow();
  }
  const run = (agentId: string) => app.acpExecutor.execute({ ...req, agentId });
  expect((await run("agy")).executionBoundary).toMatchObject({ negotiatedMode: "auto", verified: false });
  expect(records()[0].args).toContain("--dangerously-skip-permissions");
  expect(records()[0].args).not.toContain("--sandbox");
  await run("agy");
  expect(records().filter(r => r.pid)).toHaveLength(1);
  app.permissionPolicy.setProfile("balanced");
  expect((await run("agy")).executionBoundary?.negotiatedMode).toBe("default");
  expect(records().filter(r => r.pid)).toHaveLength(2);
  app.permissionPolicy.setProfile("autonomous");
  expect((await run("codex")).executionBoundary).toMatchObject({ negotiatedMode: "agent-full-access", verified: false });
  app.permissionPolicy.addRule({ decision: "ask", pattern: "acp:execute:git:push" });
  expect((await run("codex")).executionBoundary?.negotiatedMode).toBe("default");
  app.permissionPolicy.addRule({ decision: "deny", pattern: "acp:execute:git:push" });
  await run("agy");
  expect(records().filter(r => r.pid).at(-1).args).not.toContain("--dangerously-skip-permissions");
  expect(records().filter(r => r.pid)).toHaveLength(5);
});

test("evolution and review cannot inherit native trust on follow-up or worktree reuse", async () => {
  const { app, repo, parentSessionId } = fixture();
  app.permissionPolicy.setProfile("autonomous");
  const agent = app.acpExecutor.resolveAgentRuntimeConfig("agy");
  const user = app.db.insertMessage({ sessionId: parentSessionId, role: "user", status: "committed", dataClass: "personal", content: "继续" });
  for (const sourceKind of ["evolution", "evolution_review", "routine", "api"] as const) {
    const workSession = app.db.createSession({ kind: "work", channel: "work", title: "background", dataClass: "personal",
      parentSessionId, taskSpecJson: JSON.stringify({ sourceKind, parentSessionId, goal: "review", pendingUpdates: [] }) });
    app.db.updateSessionStatus(workSession.id, "paused");
    app.workSessions.controlWorkSession(workSession.id, "update", "继续", { sourceMessageIds: [user.id], callerScope: "full_trust" });
    const spec = app.workSessions.getWorkSessionDetail(workSession.id).spec;
    expect(spec.sourceKind).toBe(sourceKind);
    const req = { workSession, sourceKind: spec.sourceKind, dataClass: "personal" as const, prompt: "test" };
    const plan = resolveExecutionPolicy(req, agent, repo, app.permissionPolicy);
    expect(plan.dangerouslySkipPermissions).toBe(false);
    if (sourceKind.startsWith("evolution")) {
      const reused = resolveExecutionPolicy({ ...req, worktreePath: repo }, agent, repo, app.permissionPolicy);
      expect(reused).toMatchObject({ requireVerifiedBoundary: true, sandbox: true, dangerouslySkipPermissions: false,
        executionMode: sourceKind === "evolution_review" ? "readonly" : "workspace_write" });
    }
  }
});

test("scheduled review is read-only and routes its approval only to primary chat", async () => {
  const { app, repo, records, messages, reply } = fixture();
  app.permissionPolicy.setProfile("autonomous");
  app.permissionPolicy.addRule({ decision: "ask", pattern: "acp:execute:git:status" });
  const run = app.workSessions.spawnWorkSession({
    parentSessionId: null, sourceKind: "evolution_review", executor: "agy", profile: "coding",
    title: "独立评审", goal: 'INCIDENT:"git status"', cwd: repo, worktreePath: repo, requireVerifiedBoundary: true,
  });
  await run.completion;
  expect(records().find(r => r.mode)?.mode).toBe("read-only");
  expect(records()[0].args).toContain("--sandbox");
  expect(records()[0].args).not.toContain("--dangerously-skip-permissions");
  const approvalId = app.workSessions.getWorkSessionDetail(run.workSession.id).spec.pendingApprovalId!;
  expect(approvalId).toBeTruthy();
  expect(messages().at(-1)?.metadata.inlineApprovals?.[0]?.id).toBe(approvalId);
  const other = app.db.createSession({ kind: "bot", channel: "native", title: "其他会话", dataClass: "personal" });
  expect((await app.orchestrator.tryHandleControlFastPath(other.id, "批准")).handled).toBe(false);
  expect(await reply("拒绝")).toMatchObject({ action: "rejected" });
});

test("inline approval commits during streaming, chat grants once and duplicate approval cannot replay", async () => {
  const { app, parentSessionId, spawn, records, messages, reply } = fixture();
  app.db.insertMessage({ sessionId: parentSessionId, role: "assistant", content: "流式输出", status: "streaming", dataClass: "personal" });
  const events: string[] = [];
  app.runtime.subscribe(e => { if (e.type.startsWith("message.") || e.type === "inbox.updated") events.push(e.type); });
  const run = spawn("git push origin main");
  await run.completion;
  const id = app.workSessions.getWorkSessionDetail(run.workSession.id).spec.pendingApprovalId!;
  const cards = () => messages().filter(m => m.metadata.inlineApprovals?.[0]?.id === id);
  expect(cards()).toHaveLength(1);
  const card = cards()[0]!;
  expect(Date.parse(card.createdAt) - records().find(r => r.requested).requested).toBeLessThan(1000);
  expect(card.status).toBe("committed");
  expect(card.metadata.workerDigest).toMatchObject({ approvalId: id });
  expect(card.metadata.workSessionCard).toMatchObject({ workSessionId: run.workSession.id });
  expect(JSON.stringify(card.metadata)).not.toContain("git push");
  expect(card.metadata.inlineApprovals![0]!.details.acpPermission).toMatchObject({ canRemember: false, rememberablePattern: null });
  expect(events).toContain("message.completed");
  expect(app.acpExecutor.getActiveSessionIds()).not.toContain(run.workSession.id);
  await app.recoveryWatchdog.runSweep();
  expect(cards()).toHaveLength(1);
  expect((await reply("解释一下「批准」")).handled).toBe(false);
  expect(await reply("批准")).toMatchObject({ action: "approved" });
  expect(() => app.workSessions.approvals!.resolve(id, "approve")).toThrow();
  await app.workSessions.waitForDelivery(run.workSession.id);
  expect(records().filter(r => r.answer === "allow_once")).toHaveLength(1);
  expect(app.toolGateway.ledger.getApproval(id)?.details.acpPermission).toMatchObject({ grantConsumedAt: expect.any(String) });
});

test("ordinal replies select just one pending child and rejection never resumes it", async () => {
  const { app, spawn, reply } = fixture();
  const runs = [spawn("git push origin A"), spawn("git push origin B")];
  await Promise.all(runs.map(r => r.completion));
  expect(await reply("同意")).toMatchObject({ action: "disambiguation_needed" });
  const selected = app.db.getOrCreatePrimaryBotSession().lastPresentedTaskList![1]!.taskId;
  expect(await reply("拒绝第二个")).toMatchObject({ action: "rejected" });
  const rejected = app.toolGateway.ledger.getApproval(selected)!;
  expect(rejected.status).toBe("rejected");
  expect(() => app.workSessions.controlWorkSession(rejected.sessionId, "resume", undefined, { approvalGrantId: selected })).toThrow(/审批/);
  expect(app.db.listWorkAttempts(rejected.sessionId)).toHaveLength(1);
  expect(app.workSessions.getWorkSessionDetail(rejected.sessionId).spec.lastOutcome).toMatchObject({ reason: "permission_denied" });
  expect(app.toolGateway.ledger.listApprovals("pending")).toHaveLength(1);
  expect(await reply("拒绝")).toMatchObject({ action: "rejected" });
});

test("restart between durable approval and dispatch recovers exactly one matching grant", async () => {
  const { app, spawn, records, restart } = fixture();
  const run = spawn("git push origin release");
  await run.completion;
  const id = app.workSessions.getWorkSessionDetail(run.workSession.id).spec.pendingApprovalId!;
  app.toolGateway.ledger.resolveApproval(id, "approved");
  const next = await restart();
  await next.workSessions.waitForDelivery(run.workSession.id);
  await next.recoveryWatchdog.runSweep();
  expect(next.toolGateway.ledger.getApproval(id)?.details.acpPermission).toMatchObject({
    taskRevision: 1, attemptId: expect.any(String), exactActionFingerprint: expect.any(String), grantConsumedAt: expect.any(String),
  });
  expect(records().filter(r => r.answer === "allow_once")).toHaveLength(1);
  expect(next.db.listWorkAttempts(run.workSession.id)).toHaveLength(2);
});

test("failed Bark delivery cannot suppress or duplicate the chat card, watchdog expires it", async () => {
  let pushes = 0;
  const { app, messages, spawn } = fixture(Object.assign(async () => { pushes++; throw new Error("offline"); }, { preconnect: fetch.preconnect }));
  app.notifications.updateSettings({ enabled: true, deviceKey: "incident_fixture_key" });
  const command = 'git commit -m "更新\n- Playground: ' + "修复".repeat(400) + '\n" && git push origin release';
  const run = spawn(command);
  await run.completion;
  const id = app.workSessions.getWorkSessionDetail(run.workSession.id).spec.pendingApprovalId!;
  expect(pushes).toBe(1);
  expect(messages().filter(m => m.metadata.inlineApprovals?.[0]?.id === id)).toHaveLength(1);
  await app.recoveryWatchdog.runSweep(new Date(Date.now() + 3_600_000));
  expect(app.toolGateway.ledger.getApproval(id)?.status).toBe("expired");
  expect(() => app.workSessions.controlWorkSession(run.workSession.id, "resume", undefined, { approvalGrantId: id })).toThrow(/审批/);
  expect(app.db.listWorkAttempts(run.workSession.id)).toHaveLength(1);
  expect(app.workSessions.getWorkSessionDetail(run.workSession.id).spec.lastOutcome).toMatchObject({ reason: "approval_expired" });
  expect(messages().at(-1)?.content).toBe("提交并推送的审批已过期，任务已暂停。");
  const { notice } = messages().at(-1)!.metadata.workerDigest as { notice: { diagnosticId: string } };
  expect(app.workSessions.diagnostics.readForWork(run.workSession.id, notice.diagnosticId))
    .toMatchObject({ command, actionKind: "git_commit_push", code: "approval_expired" });
  expect(pushes).toBe(1);
});

test("watchdog expiry of a live wait is reported as approval_expired", async () => {
  const { app, parentSessionId, repo } = fixture();
  const pending = new Promise<void>(resolve => app.runtime.subscribe(event => {
    if (event.type === "inbox.updated") resolve();
  }));
  const run = app.workSessions.spawnWorkSession({
    parentSessionId, title: "等待审批", goal: 'INCIDENT:"git push"', cwd: repo,
    sourceKind: "user_turn", executor: "agy", profile: "coding", backgroundApprovalPolicy: "wait",
  });
  await pending;
  await app.recoveryWatchdog.runSweep(new Date(Date.now() + 3_600_000));
  await run.completion;
  expect(app.workSessions.getWorkSessionDetail(run.workSession.id).spec.lastOutcome).toMatchObject({
    kind: "blocked", reason: "approval_expired",
  });
});

test("watchdog repairs an undelivered card once, a later deny prevents approval and resume", async () => {
  const { app, messages, spawn, reply } = fixture();
  const run = spawn("git push origin fix");
  await run.completion;
  const id = app.workSessions.getWorkSessionDetail(run.workSession.id).spec.pendingApprovalId!;
  const ledger = app.toolGateway.ledger;
  const { chatMessageId, ...details } = ledger.getApproval(id)!.details;
  app.db.raw.query("DELETE FROM messages WHERE id=?").run(String(chatMessageId));
  ledger.updateApprovalDetails(id, { ...details, barkNotified: true });
  await app.recoveryWatchdog.runSweep();
  await app.recoveryWatchdog.runSweep();
  expect(messages().filter(m => m.metadata.inlineApprovals?.[0]?.id === id)).toHaveLength(1);
  app.permissionPolicy.addRule({ decision: "deny", pattern: "acp:execute:git:push" });
  expect(await reply("批准并继续")).toMatchObject({ action: "approval_failed" });
  expect(ledger.getApproval(id)?.status).toBe("expired");
  expect(app.db.listWorkAttempts(run.workSession.id)).toHaveLength(1);
});

test("permission bridge exceptions and refusal to resume are reported in the parent", async () => {
  const { app, messages, spawn } = fixture();
  const coordinator = app.workSessions.approvals!;
  const create = coordinator.create;
  coordinator.create = () => { throw new Error("bridge failed"); };
  const broken = spawn("git push origin fail");
  await broken.completion;
  coordinator.create = create;
  await app.workSessions.waitForDelivery(broken.workSession.id);
  expect(app.workSessions.getWorkSessionDetail(broken.workSession.id).spec.lastOutcome).toMatchObject({
    kind: "failed", errorCode: "acp_permission_bridge_error",
  });
  expect(messages().at(-1)?.content).toContain("权限请求处理失败");
  const failure = app.workSessions.getWorkSessionDetail(broken.workSession.id).spec.lastOutcome!.notice!;
  expect(app.workSessions.diagnostics.readForWork(broken.workSession.id, failure.diagnosticId!))
    .toMatchObject({ command: "git push origin fail", errorMessage: expect.stringContaining("bridge failed") });
  const run = spawn("git push origin resume");
  await run.completion;
  const approval = app.toolGateway.ledger.listApprovals("pending")[0]!;
  const control = app.workSessions.controlWorkSession;
  app.workSessions.controlWorkSession = () => { throw new Error("executor disabled"); };
  try {
    expect(coordinator.resolve(approval.id, "approve")).toMatchObject({ resumeBlockedReason: "executor disabled" });
  } finally {
    app.workSessions.controlWorkSession = control;
  }
  expect(messages().at(-1)?.content).toContain("任务恢复失败");
  const { notice } = messages().at(-1)!.metadata.workerDigest as { notice: { diagnosticId: string } };
  expect(app.workSessions.diagnostics.readForWork(run.workSession.id, notice.diagnosticId))
    .toMatchObject({ command: "git push origin resume", errorMessage: "executor disabled" });
});
