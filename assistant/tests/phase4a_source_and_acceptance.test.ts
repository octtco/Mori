import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { toolTaskContext } from "../src/agent/core/permission_policy.ts";
import { RemoteNodeExecutor } from "../src/agent/orchestration/executors/remote_node_executor.ts";
import { RuntimeTaskExecutor } from "../src/agent/execution/work_sessions.ts";
import { isReworkEligible, prepareReview, verifyWork } from "../src/agent/execution/work_acceptance.ts";
import { formatTaskSource, resolveAuthorizedSourceContext } from "../src/agent/execution/work_sources.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { AcpFrameRecorder } from "../src/agent/observability/acp_frame_recorder.ts";
import type { TaskExecutionRequest, TaskExecutionResult } from "../src/agent/extensions/types.ts";
import type { ModelProviderRequest, StoredDataClass } from "../src/types.ts";

const usage = { inputTokens: 10, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 };
const emptyReviewContext = { briefBlock: "", sources: () => [] };
const task = { title: "验收", goal: "提交完整报告", fromCompanionTool: true };
const rejectReview = JSON.stringify({ version: 1, summary: "缺一项", findings: [
  { id: "F2", severity: "advisory", issue: "标题偏长", evidence: "标题有两行", fix: "缩短标题" },
  { id: "F1", severity: "blocker", issue: "缺少结论", evidence: "正文没有结论段", fix: "补齐结论" },
] });
const passReview = JSON.stringify({ version: 1, summary: "符合要求", findings: [] });
const apps: BootstrappedAssistant<null>[] = [];
const output = (outputText: string, extra: Partial<TaskExecutionResult> = {}): TaskExecutionResult =>
  ({ outputText, toolExecutions: [], aborted: false, ...extra });

function setup(reply: (request: ModelProviderRequest) => Promise<string> = async () => "ok") {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "phase4a-"));
  const app = bootstrapAssistant(loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), {
    disableHttpServer: true, disableBackgroundTimers: true, secretStore: new LocalFileSecretStore(dataDir),
    pimBackend: new InMemoryPimBackend(),
    provider: { name: "test", model: "4a", isMock: true, async *stream(req) {
      yield { type: "completed", text: await reply(req), usage, finishReason: "stop" };
    } },
  });
  apps.push(app);
  const owner = app.db.getOrCreatePrimaryBotSession().id;
  const message = (content: string, dataClass: StoredDataClass = "personal", sessionId = owner, metadata = {}) =>
    app.db.insertMessage({ sessionId, role: "user", content, dataClass, status: "committed", metadata });
  const worker = (run: (request: TaskExecutionRequest) => Promise<TaskExecutionResult>, name = "runtime_worker") =>
    app.workSessions.setTaskExecutor({ name, execute: run });
  const detail = (id: string) => app.workSessions.getWorkSessionDetail(id);
  const read = (sessionId: string, toolName = "workspace_read") => app.toolGateway.ledger.createExecution({
    sessionId, toolName, args: {}, argsHash: "hash", permissionMode: "auto_allow", status: "completed",
    dataClass: "personal", sideEffect: false,
  });
  const report = (r: TaskExecutionRequest) => output("报".repeat(2500), {
    toolExecutions: Array.from({ length: 3 }, () => read(r.workSession.id)),
  });
  return { ...app, owner, message, worker, detail, read, report };
}

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.shutdownGracefully();
    fs.rmSync(app.config.dataDir, { recursive: true, force: true });
  }
});

test("V06.1 主聊当轮、脱敏、public_only、旁聊、restricted、系统合成、跨会话、superseded", () => {
  const { owner, db, markdownVault, message } = setup();
  const side = db.createSession({ channel: "web_sidechat" }).id;
  message("不要选中历史纠错");
  const trigger = message("导出 sk-abcdefghijklmnopqrst");
  const steer = message("补充公开材料", "public");
  const secret = message("私密记录", "restricted");
  const sideNote = message("旁聊", "personal", side);
  const ids = [trigger.id, steer.id, secret.id, sideNote.id, message("旧稿", "personal", owner, { superseded: true }).id,
    message("通知", "personal", owner, { systemContinuation: true }).id, message("[系统通知：审批通过]").id];
  const args = { parentSessionId: owner, sourceMessageIds: ids, external: true, allowRestricted: true };
  const resolve = (opts: Partial<Parameters<typeof resolveAuthorizedSourceContext>[2]>) =>
    resolveAuthorizedSourceContext(db, markdownVault, { ...args, callerScope: "full_trust", ...opts }).map((m) => m.content);
  expect(resolve({})).toEqual(["导出 [REDACTED:API_KEY]", steer.content]);
  expect(resolve({ callerScope: "public_only" })).toEqual([steer.content]);
  expect(resolve({ callerScope: undefined })).toEqual([]);
  expect(resolve({ parentSessionId: side })).toEqual([]);
  expect(resolve({ parentSessionId: side, external: false })).toEqual(["旁聊"]);
  expect(resolve({ external: false })).toContain(secret.content);
  expect(resolve({ external: false, allowRestricted: false })).not.toContain(secret.content);
});

test("绑定触发和已吸收插话，同 ID retry 复用，edit 不复用，控制按 owner 隔离并只返回 DTO", async () => {
  const { owner, db, message, worker, detail, workSessions } = setup();
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  worker(async (r) => {
    expect(toolTaskContext.getStore()).toBeUndefined();
    seen.push(r.sourceContext!(true));
    await gate.promise;
    return output("ok");
  });
  const trigger = message("第一条指令", "public"), steer = message("本轮补充"), edit = message("编辑后新指令");
  const tool = workSessions.createTools()[0]!;
  const invoke = (args: Record<string, unknown>, id: string, sessionId = owner) => toolTaskContext.run({
    sessionId, authorization: "task", interaction: "foreground", triggerUserMessageId: id,
    steeredUserMessageIds: Object.freeze([steer.id]), callerScope: "full_trust",
  }, () => tool.execute(args, { sessionId, idempotencyKey: id, contextDataClass: "public", channelDataScope: "full_trust" }));
  const spawn = async (id: string) => (await invoke({ action: "spawn", ...task }, id)).output as { workSessionId: string };
  try {
    const { workSessionId } = await spawn(trigger.id);
    expect(detail(workSessionId).session.dataClass).toBe("personal");
    expect((await spawn(trigger.id)).workSessionId).toBe(workSessionId);
    expect((await spawn(edit.id)).workSessionId).not.toBe(workSessionId);
    expect(detail(workSessionId).spec.sourceMessageIds).toEqual([trigger.id, steer.id]);
    expect(seen[0]).toContain("本轮补充");
    expect(seen[0]).not.toContain("编辑后新指令");
    const other = db.createSession().id;
    for (const action of ["update", "pause", "resume", "cancel"]) {
      await expect(invoke({ action, workSessionId }, edit.id, other)).rejects.toThrow("not visible");
    }
    const dto = await invoke({ action: "update", workSessionId, note: "说明" }, edit.id);
    expect(JSON.stringify(dto)).not.toContain("taskSpecJson");
    expect(detail(workSessionId).spec.sourceMessageIds).toEqual([trigger.id, steer.id, edit.id]);
    expect(detail(workSessionId).spec.sourceRevision).toBe(2);
  } finally { gate.resolve(); }
});

test("Worker 原话仅存在于模型请求，ACP 帧清除注入块，蒸馏使用精确来源且撤销后不回退", async () => {
  const requests: ModelProviderRequest[] = [];
  const app = setup(async (req) => { requests.push(req); return "最终报告"; });
  const m = app.message("任务原话独特标记");
  const unrelated = app.message("时间上更近的无关消息");
  app.workSessions.setTaskExecutor(new RuntimeTaskExecutor(app.runtime));
  const { workSession, completion } = app.workSessions.spawnWorkSession({
    ...task, parentSessionId: app.owner, sourceKind: "user_turn", sourceMessageIds: [m.id], callerScope: "full_trust",
  });
  await completion;
  const id = workSession.id;
  expect(JSON.stringify(requests[0])).toContain(m.content);
  expect(JSON.stringify(requests[0])).not.toContain(unrelated.content);
  expect(JSON.stringify(app.db.listMessages(id))).not.toContain(m.content);
  expect(JSON.stringify(app.db.listWorkAttempts(id))).not.toContain(m.content);
  const recorder = new AcpFrameRecorder({ traceStore: app.traceStore, traceId: "a".repeat(32), spanId: "b".repeat(16),
    workSessionId: id, attemptId: "test", agentId: "test" });
  recorder.record({ direction: "outbound", method: "session/prompt", payload: { params: { prompt: [
    { type: "text", text: "目标" + formatTaskSource([m]) + "保留后文" },
  ] } } });
  recorder.flushBuffered();
  const frames = fs.readFileSync(recorder.filePath, "utf8");
  recorder.finalize({ status: "ok" });
  expect(frames).toContain("目标保留后文");
  expect(frames).not.toContain(m.content);
  const distill = () => app.workDistillation.distill({ workSessionId: id, callerSessionId: app.owner });
  expect((await distill()).evidenceRefs).toContain("message:" + m.id);
  app.forgetAndBackup.forget({ sourceRef: "message:" + m.id });
  const refs = (await distill()).evidenceRefs;
  expect(refs).not.toContain("message:" + m.id);
  expect(refs).not.toContain("message:" + unrelated.id);
  expect(app.detail(id).spec.lastAcceptance).toBeUndefined();
});

test("定时和 API 派发显式标记来源，蒸馏不借用邻近主聊，旧任务保持兼容", async () => {
  const app = setup();
  const nearby = app.message("无关的邻近主聊");
  app.worker(async () => output("任务结果"));
  const routine = await app.routines.runNow("rtn_morning_brief");
  const url = new URL("http://phase4a.test/api/work/spawn?sync=true");
  const unused = (): never => { throw new Error("unexpected settings access"); };
  const res = await handleApiRequest(new Request(url, { method: "POST",
    body: JSON.stringify({ ...task, parentSessionId: app.owner, sourceKind: "user_turn", sourceMessageIds: [nearby.id] }),
  }), url, { ...app, startedAt: new Date().toISOString(), getConnectionSettings: unused,
    updateConnectionSettings: unused, clearConnectionSecret: unused });
  expect(res.status).toBe(201);
  const api = await res.json() as { detail: { session: { id: string } } };
  const legacy = app.workSessions.spawnWorkSession({ ...task, parentSessionId: app.owner });
  await legacy.completion;
  for (const [id, kind] of [[routine.workSession.id, "routine"], [api.detail.session.id, "api"], [legacy.workSession.id, undefined]] as const) {
    expect(app.detail(id).spec.sourceKind).toBe(kind);
    const { evidenceRefs } = await app.workDistillation.distill({ workSessionId: id, callerSessionId: app.owner });
    expect(evidenceRefs.includes("message:" + nearby.id)).toBe(kind === undefined);
  }
});

test("磁盘计数器保留非负安全整数，非法值归零", () => {
  const app = setup();
  const cases = [[0, 0], [2, 2], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER], [-1, 0],
    [1.5, 0], [Number.MAX_SAFE_INTEGER + 1, 0], ["1", 0], [true, 0], [null, 0]] as const;
  for (const [value, count] of cases) {
    const { id } = app.db.createSession({ kind: "work", taskSpecJson: JSON.stringify({ reworkCount: value, continuationCount: value }) });
    expect(app.detail(id).spec).toMatchObject({ reworkCount: count, continuationCount: count });
  }
});

test("只失效 runToken 时归档迟到结果，保留真实账本，不更新执行器元数据", async () => {
  const app = setup();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  app.worker(async (req) => {
    started.resolve();
    await gate.promise;
    return output("迟到", { externalConversationId: "late", changedFiles: ["late.ts"], worktreePath: "/late",
      toolExecutions: [{ ...app.read(req.workSession.id), id: "late-command", toolName: "local_exec", sideEffect: true }] });
  });
  const { workSession, completion } = app.workSessions.spawnWorkSession(task);
  await started.promise;
  const idle = app.workSessions.quiesce();
  gate.resolve();
  await Promise.all([idle, completion]);
  const detail = app.detail(workSession.id);
  expect(detail.artifacts).toHaveLength(0);
  expect(detail.spec.externalConversationId).toBeNull();
  expect(detail.spec.worktreePath).toBeNull();
  expect(detail.executions.some((e) => e.toolName === "local_exec")).toBe(true);
  expect(app.db.listWorkAttempts(workSession.id)[0]?.archivedArtifactPath).toBeTruthy();
});

test("Stage 0 扫描完整历史，包括前序审批和第 201 条以外的外部操作", async () => {
  const app = setup();
  const id = app.db.createSession({ kind: "work" }).id;
  app.read(id, "local_exec");
  for (let i = 0; i < 210; i++) app.read(id);
  expect(isReworkEligible(app.db, id)).toBe(false);
  for (const name of ["browser_act", "macos_pim", "unknown_tool", "acp:codex:execute"]) {
    const other = app.db.createSession({ kind: "work" }).id;
    app.read(other, name);
    expect(isReworkEligible(app.db, other)).toBe(false);
  }
  let count = 0;
  app.worker(async (r) => {
    if (++count === 1) {
      const a = app.toolGateway.ledger.createApproval({ sessionId: r.workSession.id, kind: "tool_approval",
        title: "命令", summary: "执行", bindingHash: "abc", details: {} });
      app.toolGateway.ledger.resolveApproval(a.id, "approved");
      return output("", { pendingApprovalId: a.id });
    }
    return output("");
  });
  const { workSession, completion } = app.workSessions.spawnWorkSession(task);
  await completion;
  expect(count).toBe(2);
  expect(app.detail(workSession.id).spec.lastAcceptance?.status).toBe("needs_human");
  expect(app.detail(workSession.id).spec.reworkCount).toBe(0);
});

test("Stage 0 按实际只读工具名与 reminder_agent_inbox 的具体动作放行", () => {
  const app = setup();
  const id = app.db.createSession({ kind: "work" }).id;
  for (const tool of ["runtime_audit_inspect", "memory_search", "conversation_history", "context_outline"]) app.read(id, tool);
  expect(isReworkEligible(app.db, id)).toBe(true);
  app.read(id, "runtime_inspect");
  expect(isReworkEligible(app.db, id)).toBe(false);
  for (const action of ["list", "add", "complete", undefined]) {
    const sessionId = app.db.createSession({ kind: "work" }).id;
    app.toolGateway.ledger.createExecution({ sessionId, toolName: "reminder_agent_inbox", args: { action },
      argsHash: "hash", permissionMode: "auto_allow", status: "completed", dataClass: "personal", sideEffect: true });
    expect(isReworkEligible(app.db, sessionId)).toBe(action === "list");
  }
});

test("结构化长度截断只续写一次，拼接前段。过滤、步数、远程空账本不续写", async () => {
  const app = setup();
  for (const reason of ["length", "max_tokens", "max_output_tokens", "content_filter", "model_context_window_exceeded", "steps", "remote"]) {
    const prompts: string[] = [];
    app.worker(async (r) => {
      prompts.push(r.prompt);
      return prompts.length === 1 ? output("前段", { truncatedReason: reason === "remote" ? "length" : reason,
        exhaustedSteps: reason === "steps" }) : output("后段");
    }, reason === "remote" ? "remote_node_acp" : "runtime_worker");
    const { workSession, completion } = app.workSessions.spawnWorkSession(task);
    await completion;
    const d = app.detail(workSession.id);
    const allowed = ["length", "max_tokens", "max_output_tokens"].includes(reason);
    expect(prompts.length).toBe(allowed ? 2 : 1);
    expect(d.spec.continuationCount).toBe(allowed ? 1 : 0);
    expect(d.artifacts[0]?.content).toBe(allowed ? "前段后段" : "前段");
    expect(d.session.status).toBe(allowed ? "completed" : "paused");
  }
});

test("续写抛错或中止时，第一轮的版本化前段产物仍可读取", async () => {
  const app = setup();
  for (const failure of ["throw", "abort"]) {
    let calls = 0;
    app.worker(async (r) => {
      if (++calls === 1) return output("应保留的前段", { truncatedReason: "length" });
      expect(app.detail(r.workSession.id).artifacts[0]?.content).toBe("应保留的前段");
      if (failure === "throw") throw new Error("续写异常");
      return output("", { aborted: true });
    });
    const { workSession, completion } = app.workSessions.spawnWorkSession(task);
    if (failure === "throw") await expect(completion).rejects.toThrow("续写异常");
    else await completion;
    const d = app.detail(workSession.id);
    expect(calls).toBe(2);
    expect(d.spec.continuationCount).toBe(1);
    expect(d.artifacts).toHaveLength(1);
    expect(d.artifacts[0]).toMatchObject({ title: task.title + " · 截断前产物", content: "应保留的前段", version: 1 });
    const saved = app.db.listWorkAttempts(workSession.id).find((a) => a.artifactId === d.artifacts[0]!.id);
    expect(fs.readFileSync(saved!.artifactPath!, "utf8")).toBe("应保留的前段");
  }
});

test("Stage 1 空交付仅返工一次，resume 不重置，新 revision 重置，自进化豁免", async () => {
  const app = setup();
  const prompts: string[] = [];
  app.worker(async (r) => { prompts.push(r.prompt); return output(""); });
  const { workSession, completion } = app.workSessions.spawnWorkSession(task);
  await completion;
  const id = workSession.id;
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("empty_deliverable");
  expect(app.detail(id).session.status).toBe("paused");
  expect(app.detail(id).spec.confirmedNotes).toEqual([]);
  expect(app.detail(id).spec.lastOutcome).toMatchObject({ kind: "blocked", reason: "needs_human" });
  for (const bumpTaskRevision of [false, true]) {
    app.workSessions.controlWorkSession(id, "resume", undefined, { bumpTaskRevision });
    while (app.workSessions.isRunning(id)) await Bun.sleep(1);
    expect(prompts).toHaveLength(bumpTaskRevision ? 5 : 3);
  }
  const evo = app.workSessions.spawnWorkSession({ ...task, sourceKind: "evolution" });
  await evo.completion;
  expect(app.detail(evo.workSession.id).spec.lastAcceptance).toBeUndefined();
  expect(prompts).toHaveLength(6);
});

test("Verifier 对照绑定原话与本次生效规则，Trace 剥离完整及截断的原话块", async () => {
  const inputs: string[] = [];
  const app = setup(async (req) => {
    if (req.instructions.includes("独立验收")) inputs.push(req.messages[0]!.content);
    return passReview;
  });
  const m = app.message("原话独有标记 sk-abcdefghijklmnopqrst");
  const unrelated = app.message("无关历史标记");
  app.db.setState("work_acceptance_verifier_mode", "enforce");
  app.worker(async (r) => app.report(r));
  const params = { ...task, parentSessionId: app.owner, sourceKind: "user_turn" as const,
    sourceMessageIds: [m.id], callerScope: "full_trust" as const, temporaryOverrides: [{ instruction: "本次必须列出风险" }] };
  await app.workSessions.spawnWorkSession(params).completion;
  expect(inputs).toHaveLength(1);
  const body = inputs[0]!;
  expect(body).toContain("本次必须列出风险");
  expect(body).toContain("[ALCOR_TASK_SOURCE]\n[\"原话独有标记 [REDACTED:API_KEY]\"]\n[/ALCOR_TASK_SOURCE]");
  expect(body).not.toContain("abcdefghijklmnopqrst");
  expect(body).not.toContain(unrelated.content);

  const { traceId } = app.traceStore.startRun({ rootKind: "user_turn", sessionId: app.owner });
  const spanId = app.traceStore.startSpan({ traceId, kind: "model", name: "verifier" });
  const clipped = ("前缀" + formatTaskSource([{ ...m, content: m.content.repeat(100) }])).slice(0, 1500);
  app.traceStore.storeComponentWireCapture({ traceId, spanId, captureMode: "24h", trigger: "debug_24h", wireCapture: {
    instructionsHash: "instructions", instructionsPreview: "", toolsHash: "tools", toolNames: [], recalledMemoryIds: [],
    dataClass: "personal", messages: [body, clipped, "正文" + formatTaskSource([m]) + "尾注"].map((content) =>
      ({ role: "user", content, dataClass: "personal" })),
  } });
  const blobs = app.traceQueries.getTimeline(traceId, { includePayloads: true })!.blobs
    .filter((b) => b.role === "wire_message_component").map((b) => (b.payload as { data: { content: string } }).data.content);
  expect(blobs).toHaveLength(3);
  expect(blobs).toContain("前缀");
  expect(blobs).toContain("正文尾注");
  expect(blobs.join("")).not.toContain("原话独有标记");
  expect(blobs.join("")).not.toContain("ALCOR_TASK_SOURCE");
  app.gateway.setSlotScope("companion", "public_only");
  await app.workSessions.spawnWorkSession(params).completion;
  expect(inputs).toHaveLength(1);
});

test("Verifier 期间无 note 的 override 使旧 attempt 归档，并立即按新修订继续", async () => {
  const gate = Promise.withResolvers<string>(), started = Promise.withResolvers<void>();
  const app = setup(async (req) => {
    expect(req.messages).toHaveLength(1);
    expect(req.tools).toBeUndefined();
    started.resolve();
    return gate.promise;
  });
  app.db.setState("work_acceptance_verifier_mode", "enforce");
  app.worker(async (r) => r.workSession.taskRevision === 1 ? app.report(r) : output("新版"));
  const { workSession, completion } = app.workSessions.spawnWorkSession(task);
  await started.promise;
  app.workSessions.controlWorkSession(workSession.id, "update", undefined, { temporaryOverride: { instruction: "新版规则" } });
  gate.resolve(rejectReview);
  await completion;
  const d = app.detail(workSession.id);
  expect(d.session.taskRevision).toBe(2);
  expect(d.artifacts.map((a) => a.content)).toEqual(["新版"]);
  expect(d.spec.reworkCount).toBe(0);
  expect(app.db.listWorkAttempts(workSession.id).some((a) => a.status === "superseded")).toBe(true);
});

test("Shadow 迟到不能覆盖新 attempt，正常回写只修改 shadowReview", async () => {
  const gate = Promise.withResolvers<string>();
  let calls = 0;
  const app = setup(async () => ++calls === 1 ? gate.promise : passReview);
  app.worker(async (r) => app.report(r));
  const { workSession, completion } = app.workSessions.spawnWorkSession(task);
  await completion;
  const id = workSession.id;
  const first = app.detail(id).spec.lastAcceptance;
  expect(first?.status).toBe("passed");
  app.workSessions.controlWorkSession(id, "resume", undefined, { allowCompletedFollowUp: true });
  while (app.workSessions.isRunning(id)) await Bun.sleep(1);
  await Bun.sleep(5);
  const before = app.detail(id).spec;
  expect(before.shadowReview?.verdict).toBe("passed");
  expect(before.lastAcceptance?.attemptId).not.toBe(first?.attemptId);
  gate.resolve(rejectReview);
  await Bun.sleep(10);
  expect(app.detail(id).spec).toEqual(before);
  expect(app.detail(id).session.status).toBe("completed");
});

test("enforce 阻断保留全部版本；协议错误为 inconclusive，off 不发请求", async () => {
  let calls = 0;
  const app = setup(async () => { calls++; return calls <= 2 ? rejectReview : "invalid"; });
  const instructions: string[] = [];
  app.worker(async (r) => {
    const instruction = app.detail(r.workSession.id).spec.internalReworkInstruction;
    if (instruction) instructions.push(instruction);
    return app.report(r);
  });
  app.db.setState("work_acceptance_verifier_mode", "enforce");
  const { workSession, completion } = app.workSessions.spawnWorkSession(task);
  await completion;
  const d = app.detail(workSession.id);
  expect(d.session.status).toBe("paused");
  const acceptance = d.spec.lastAcceptance!;
  expect(acceptance.review?.verdict).toBe("failed");
  expect(acceptance.review?.advisories[0]).toContain("标题偏长");
  expect(acceptance.defects).toEqual(acceptance.review!.blockers);
  expect(acceptance.defects).toHaveLength(1);
  expect(instructions).toHaveLength(1);
  expect(instructions[0]).toContain("缺少结论");
  expect(instructions[0]).not.toContain("标题偏长");
  expect(d.spec.reworkCount).toBe(1);
  expect(d.spec.confirmedNotes).toEqual([]);
  expect(d.artifacts).toHaveLength(2);
  expect(calls).toBe(2);
  const review = await verifyWork(app.gateway, app.owner, "a", "personal", "report", new AbortController().signal);
  expect(review.verdict).toBe("inconclusive");
  app.db.setState("work_acceptance_verifier_mode", "off");
  await app.workSessions.spawnWorkSession(task).completion;
  expect(calls).toBe(3);
});

test("远程、无可信基线和越界路径只记 evidenceUnverified", async () => {
  const app = setup();
  const spec = { ...task, profile: "coding" as const, parentSessionId: null, pendingUpdates: [], executionModeIntent: "workspace_write" as const };
  const result = output("完成", { gitChangedFiles: ["a.ts"] });
  expect(prepareReview(spec, result, [], app.config.dataDir, false, emptyReviewContext)?.body).toBeNull();
  result.localBaseline = { root: "/tmp", baseSha: "a".repeat(40), headSha: "b".repeat(40) };
  expect(prepareReview(spec, result, ["a.ts"], app.config.dataDir, false, emptyReviewContext)?.body).toBeNull();
  expect(prepareReview(spec, result, ["a.ts"], app.config.dataDir, true, emptyReviewContext)?.body).toBeNull();
  app.worker(async () => result);
  const { workSession, completion } = app.workSessions.spawnWorkSession(spec);
  await completion;
  expect(app.detail(workSession.id).spec.shadowReview).toMatchObject({ verdict: "inconclusive", evidenceUnverified: true });
});

test("T5 message/session/item 派生墓碑、在途 Shadow 失效，T6 双路径均保持暂停", async () => {
  const gate = Promise.withResolvers<string>();
  const app = setup(async (req) => req.instructions.includes("独立验收") ? gate.promise : "摘要");
  const m = app.message("目标"), other = app.message("其它");
  app.worker(async (r) => app.report(r));
  const { workSession, completion } = app.workSessions.spawnWorkSession({ ...task, parentSessionId: app.owner,
    sourceKind: "user_turn", sourceMessageIds: [m.id], callerScope: "full_trust" });
  await completion;
  const id = workSession.id;
  const gen = () => app.workSessions.getOwnerGeneration();
  const generation = gen();
  const snapshot = app.forgetAndBackup.createManifestBackup("4a");
  const backup = app.backupService.createBackup("4a");
  app.markdownVault.appendRevocation({ itemId: "item-test", sourceRefs: ["message:" + other.id, "session:" + app.owner],
    scopeKind: "item", contentHash: "hash", reason: "test", revokedAt: new Date().toISOString() });
  const sources = () => app.workSessions.authorizedSources(app.owner, [m.id, other.id], "full_trust", true);
  expect(sources().map((s) => s.id)).toEqual([m.id]);
  app.forgetAndBackup.forget({ sourceRef: "session:" + app.owner });
  expect(gen()).toBeGreaterThan(generation);
  gate.resolve(rejectReview);
  await Bun.sleep(5);
  expect(sources()).toHaveLength(0);
  expect(app.detail(id).spec.lastAcceptance).toBeUndefined();
  expect(app.detail(id).spec.shadowReview).toBeUndefined();
  const afterForget = gen();
  app.backupService.restoreFromBackup(backup.path);
  app.forgetAndBackup.reconcileAfterSqliteRestore();
  expect(gen()).toBeGreaterThan(afterForget);
  expect(app.detail(id).spec.lastAcceptance).toBeUndefined();
  const beforeManifest = gen();
  expect(app.forgetAndBackup.restoreFromManifestBackup(snapshot.snapshotDir).ok).toBe(true);
  expect(gen()).toBeGreaterThan(beforeManifest);
  expect(app.db.getState("restore_paused")).toBe("true");
  expect(app.detail(id).spec.lastAcceptance).toBeUndefined();
  expect(() => app.workSessions.controlWorkSession(id, "resume")).toThrow("暂停");
  expect(() => app.workSessions.spawnWorkSession(task)).toThrow("暂停");
});


test("真实工具批次固定 trigger 与已吸收 steer，审批系统消息不绑定", async () => {
  const app = setup();
  const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  let step = 0;
  const snapshots: string[][] = [];
  app.worker(async (req) => {
    snapshots.push(app.detail(req.workSession.id).spec.sourceMessageIds ?? []);
    return output("已处理");
  });
  app.gateway.setProvider({ name: "snapshot", model: "test", isMock: true, async *stream(req) {
    if (!req.tools?.length) {
      yield { type: "completed", text: "汇报", usage };
      return;
    }
    step++;
    if (step === 1) {
      started.resolve();
      await gate.promise;
    }
    if (step === 2 || step === 4) {
      const call = { callId: "s" + step, name: "work_session", argumentsJson: JSON.stringify({
        action: "spawn", title: "报告" + step, goal: "提交报告" + step,
      }) };
      yield { type: "tool_call", call };
      yield { type: "completed", text: "", usage, toolCalls: [call] };
      return;
    }
    yield { type: "completed", text: "收到", usage };
  } });
  const turn = app.runtime.sendMessage({ sessionId: app.owner, content: "请准备报告" });
  await started.promise;
  const steer = app.runtime.steerSession({ sessionId: app.owner, content: "报告请使用中文" });
  gate.resolve();
  await turn.completion;
  expect(snapshots).toEqual([[turn.userMessage.id, steer.userMessage.id]]);
  await app.runtime.sendMessage({ sessionId: app.owner, content: "[系统通知：工具获批]", systemContinuation: true }).completion;
  expect(snapshots[1]).toEqual([]);
});

test("受管 Git 基线只读预取本次变更，拒绝目录逃逸、符号链接与错误 HEAD", () => {
  const app = setup();
  const base = path.join(app.config.dataDir, "worktrees");
  const root = path.join(base, "isolated");
  fs.mkdirSync(base, { recursive: true });
  const git = (...args: string[]) => {
    const process = Bun.spawnSync(["git", ...args], { cwd: base });
    if (process.exitCode !== 0) throw new Error(process.stderr.toString());
    return process.stdout.toString().trim();
  };
  git("clone", "--no-checkout", "--shared", path.resolve(import.meta.dir, "../.."), root);
  const sha = git("-C", root, "rev-parse", "HEAD");
  const spec = { ...task, profile: "coding" as const, parentSessionId: null, pendingUpdates: [] };
  const result = output("已完成", { localBaseline: { root, baseSha: sha, headSha: sha } });
  fs.writeFileSync(path.join(root, "example.ts"), "const value = 123;");
  const project = (file: string) => prepareReview(spec, result, [file], base, false, emptyReviewContext)?.body;
  expect(project("example.ts")).toContain("const value = 123;");
  expect(project("../outside")).toBeNull();
  fs.symlinkSync(path.join(root, "example.ts"), path.join(root, "other.ts"));
  expect(project("other.ts")).toBeNull();
  result.localBaseline!.headSha = "0".repeat(40);
  expect(project("example.ts")).toBeNull();
});

test("远程派发按外部权限重验，侧聊原话不出站，空账本不触发 L0", async () => {
  const app = setup();
  const prompts: string[] = [];
  app.deviceNodeHub.resolveTargetNode = () => ({ status: "ready", targetNodeId: "mac", isLocal: false });
  app.deviceNodeHub.dispatchTask = async (nodeId, dispatch) => {
    prompts.push(dispatch.prompt);
    return { ok: true, outputText: "", aborted: false, disconnected: false, nodeId };
  };
  app.workSessions.setTaskExecutor(new RemoteNodeExecutor(app.deviceNodeHub));
  const side = app.db.createSession({ channel: "web_sidechat" }).id;
  for (const parentSessionId of [app.owner, side]) {
    const m = app.message("本轮指令 password=abcdefgh", "personal", parentSessionId);
    const { workSession, completion } = app.workSessions.spawnWorkSession({
      ...task, parentSessionId, nodeId: "mac", sourceKind: "user_turn", sourceMessageIds: [m.id], callerScope: "full_trust",
    });
    await completion;
    const d = app.detail(workSession.id);
    expect(d.spec.reworkCount).toBe(0);
    expect(d.spec.lastAcceptance?.status).toBe("needs_human");
  }
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain("本轮指令");
  expect(prompts[0]).not.toContain("abcdefgh");
  expect(prompts[1]).not.toContain("本轮指令");
});
