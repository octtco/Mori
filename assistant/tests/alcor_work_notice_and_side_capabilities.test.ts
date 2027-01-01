import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { newTraceId } from "../src/agent/observability/trace_context.ts";
import { handleApiRequest, type ApiRouterDeps } from "../src/agent/server/routes.ts";
import { deriveAcpExecutionOutcome, reduceExecutionOutcome } from "../src/agent/execution/outcome.ts";
import { buildWorkNotice, classifyWorkAction, sanitizePauseSummary, type WorkNotice } from "../src/agent/execution/work_notice.ts";
import { LiveSlotDescriptorRegistry } from "../src/agent/execution/side_chat_model.ts";
import { deliveryIntent } from "../src/agent/execution/work_delivery.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const token = "managed-token-canary-123456";
function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-notice-"));
  const app = bootstrapAssistant({ ...loadConfig([], {}), dataDir, providerMode: "mock" }, {
    disableHttpServer: true, disableBackgroundTimers: true,
    env: { ASSISTANT_API_TOKEN: token, ASSISTANT_DISABLE_KEYCHAIN: "1" },
  });
  cleanups.push(async () => { await app.shutdownGracefully(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const parent = app.db.getOrCreatePrimaryBotSession().id;
  const api = (route: string, method = "GET", body?: unknown, headers: HeadersInit = { "X-Alcor-Capabilities": "side_chat_v2" }) => {
    const url = new URL("/api/" + route, "http://localhost");
    return handleApiRequest(new Request(url, { method, body: JSON.stringify(body), headers }), url, app as unknown as ApiRouterDeps);
  };
  return { ...app, api, parent, dataDir };
}

test("capability negotiation honors legacy clients and never merges conflicting headers", async () => {
  const { api } = fixture();
  const legacy = { "X-Mori-Capabilities": "side_chat_v2, persona_memory" };
  const old = await api("side-chats/capabilities", "GET", undefined, legacy);
  expect(old.headers.get("Vary")).toBe("X-Alcor-Capabilities, X-Mori-Capabilities");
  expect((await old.json()).features.personaMemory).toBe(true);
  const both = await api("side-chats/capabilities", "GET", undefined, { ...legacy, "X-Alcor-Capabilities": "side_chat_v2" });
  expect(both.status).toBe(200);
  expect((await both.json()).features).toEqual({ sideChatState: true, lorebook: true });
  const noV2 = await api("side-chats/capabilities", "GET", undefined, {});
  expect((await noV2.json()).features).toBeUndefined();
});

test("diagnostics prefer Alcor over legacy headers and query parameters, keeping trace IDs server-owned", async () => {
  const { api, traceQueries } = fixture();
  const legacy = {
    "X-Mori-Device-Id": "legacy_device",
    "X-Mori-Device-Name": "Old phone",
    "X-Mori-Platform": "ios",
    "X-Mori-Client-Version": "1.0",
    "X-Mori-Client-Request-Id": "legacy_request",
    "X-Mori-Trace-Id": newTraceId(),
  };
  const standard = { ...legacy, "X-Trace-Id": newTraceId() };
  const both = {
    ...standard,
    "X-Alcor-Device-Id": "current_device",
    "X-Alcor-Device-Name": "New Mac",
    "X-Alcor-Platform": "macos",
    "X-Alcor-Client-Version": "2.0",
    "X-Alcor-Client-Request-Id": "current_request",
    "X-Alcor-Trace-Id": newTraceId(),
  };
  const queryDevice = { deviceId: "q", platform: "web", label: "query", clientVersion: "0" };
  const legacyDevice = { deviceId: "legacy_device", platform: "ios", label: "Old phone", clientVersion: "1.0" };
  const currentDevice = { deviceId: "current_device", platform: "macos", label: "New Mac", clientVersion: "2.0" };
  for (const [headers, device, requestId, reference] of [
    [{}, queryDevice, null, null],
    [legacy, legacyDevice, "legacy_request", legacy["X-Mori-Trace-Id"]],
    [standard, legacyDevice, "legacy_request", standard["X-Trace-Id"]],
    [both, currentDevice, "current_request", both["X-Alcor-Trace-Id"]],
  ] as const) {
    const res = await api("client-diagnostics?deviceId=q&deviceName=query&platform=web&clientVersion=0",
      "POST", { errorKind: "decode_error", summary: "compat" }, headers);
    expect(res.status).toBe(202);
    const id = res.headers.get("X-Trace-Id")!;
    expect(res.headers.get("X-Alcor-Trace-Id")).toBe(id);
    expect(id).not.toBe(reference);
    const timeline = traceQueries.getTimeline(id)!;
    expect(timeline.run.clientRequestId).toBe(requestId);
    expect(timeline.spans[0]?.summary).toMatchObject({ device, referencedTraceId: reference });
  }
});

const secret = "sk-proj-" + "x".repeat(32);
const git = 'git commit -m "修复\n- Playground: ' + "修改".repeat(400) + '\n" && git push origin main';
const python = "python3 -c 'import re\n" + 'print(re.compile(r"\\.env|secret"))\n'.repeat(60)
  + 'print("' + secret + '", "' + token + '")' + "'";

for (const [kind, command, code, actionKind, summary] of [
  ["expired", git, "approval_expired", "git_commit_push", "提交并推送的审批已过期，任务已暂停。"],
  ["denied", python, "permission_denied", "script", "脚本执行被权限拦截，任务已暂停。"],
] as const) {
  test(code + " delivers only the notice and retrieves scoped, redacted diagnostics", async () => {
    const { workSessions, db, parent, api, dataDir } = fixture();
    workSessions.setTaskExecutor({ name: "acp-test", async execute({ workSession }) {
      const outcome = deriveAcpExecutionOutcome({
        taskId: workSession.id, taskRevision: 1, attemptId: "test", stopReason: "end_turn",
        lastPermissionFailure: { kind, command, toolTitle: "short unrelated title", toolKind: "execute", approvalId: "apr_private" },
        permissionDeniedCount: Number(kind === "denied"), permissionExpiredCount: Number(kind === "expired"),
        toolSucceededCount: 1, toolFailedCount: 1, changedFiles: [], finalMessageText: "不能继续",
        promptError: "Error: " + secret + "\n    at /private/example.ts:32",
      });
      expect(outcome).toMatchObject({ kind: "blocked", reason: code, approvalId: "apr_private", detail: summary });
      expect(reduceExecutionOutcome(outcome)).toMatchObject({ pauseReason: summary, errorText: summary, traceErrorCode: "work_blocked_" + code });
      return { outcome, outputText: "", toolExecutions: [], aborted: false, pauseDetail: command, error: "raw\n" + command };
    } });
    const { workSession: { id }, completion } = workSessions.spawnWorkSession({
      title: "仓库检查", goal: "处理工作", parentSessionId: parent, fromCompanionTool: true,
    });
    await completion;
    await workSessions.waitForDelivery(id);
    const message = db.listMessages(parent).at(-1)!;
    const digest = message.metadata.workerDigest as { pauseReason: string; notice: WorkNotice };
    expect(message.content).toBe(summary);
    expect(digest.pauseReason).toBe(summary);
    expect([...summary].length).toBeLessThanOrEqual(48);
    expect(JSON.stringify(message)).not.toMatch(/Playground|git commit|python3|\.env|apr_private|example\.ts/);
    expect(digest.notice).toMatchObject({ version: 1, code, actionKind, summary, nextAction: "review" });
    expect(digest.notice.diagnosticId).toMatch(/^[a-f0-9]{32}$/);
    const spec = workSessions.getWorkSessionDetail(id).spec;
    expect(spec.pauseReason).toBe(summary);
    expect(spec.lastOutcome).not.toHaveProperty("diagnostic");
    expect(db.listWorkAttempts(id)[0]?.errorText).toBe(summary);
    const did = digest.notice.diagnosticId!;
    const route = (owner: string) => "work/" + owner + "/diagnostics/" + did;
    const response = await api(route(id));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toMatchObject({
      code, actionKind, stopReason: "end_turn", errorMessage: expect.stringContaining("[REDACTED:API_KEY]"),
      command: command.replace(secret, "[REDACTED:API_KEY]").replace(token, "[REDACTED:LIVE_SECRET]"),
    });
    const file = path.join(dataDir, "work-diagnostics", id, did + ".json");
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(token);
    const other = db.createSession({ kind: "work" }).id;
    expect((await api(route(other))).status).toBe(404);
    const duplicate = path.join(dataDir, "work-diagnostics", other, did + ".json");
    fs.mkdirSync(path.dirname(duplicate));
    fs.copyFileSync(file, duplicate);
    expect((await api(route(other))).status).toBe(404);
    expect((await api(route(parent))).status).toBe(404);
    expect((await api(route("missing"))).status).toBe(404);
  });
}

test("diagnostic boundaries reject traversal and symlinks and gate restricted data", async () => {
  const { workSessions: { diagnostics }, db, api, gateway, dataDir } = fixture();
  const work = db.createSession({ kind: "work", dataClass: "restricted" });
  const id = diagnostics.write(work.id, { command: "x".repeat(32_760) + secret, stack: secret, exitCode: 2 });
  const route = "work/" + work.id + "/diagnostics/" + id;
  expect((await api(route)).status).toBe(404);
  const allowed = await api(route + "?allowRestricted=true");
  expect(await allowed.json()).toMatchObject({ truncated: true, stack: "[REDACTED:API_KEY]", exitCode: 2 });
  gateway.setSlotScope("companion", "public_only");
  expect((await api(route + "?allowRestricted=true")).status).toBe(403);
  expect(diagnostics.readForWork("../" + work.id, id)).toBeNull();
  expect(diagnostics.readForWork(work.id, "../" + id)).toBeNull();
  expect(() => diagnostics.write("../bad", {})).toThrow();
  const file = path.join(dataDir, "work-diagnostics", work.id, id + ".json");
  fs.renameSync(file, file + ".old");
  fs.symlinkSync(file + ".old", file);
  expect(diagnostics.readForWork(work.id, id)).toBeNull();
});

test("legacy pending delivery never echoes technical text", async () => {
  const { db, parent, workSessions } = fixture();
  const work = db.createSession({ kind: "work", parentSessionId: parent });
  db.updateSessionStatus(work.id, "paused");
  db.updateSessionTaskSpec(work.id, JSON.stringify({ goal: "test", parentSessionId: parent,
    pauseReason: "权限审批「" + git + "」已过期", deliveryIntent: deliveryIntent(work, "paused") }));
  await workSessions.flushPendingDeliveries();
  const msg = db.listMessages(parent).at(-1)!;
  expect(msg.content).toContain("审批已过期");
  expect(JSON.stringify(msg)).not.toContain("Playground");
  expect(msg.metadata.workerDigest).toMatchObject({ pauseReason: msg.content });
});

test("ACP idle stalls are resumable and take precedence over timeout wording in legacy summaries", () => {
  const stall = buildWorkNotice("acp_idle_stall");
  expect(stall).toMatchObject({
    summary: "外部代理长时间无输出（可能正在生成大文件或上游卡顿），已暂停并保留进度，可直接恢复。",
    nextAction: "resume",
  });
  const timeout = buildWorkNotice("acp_execution_timeout");
  expect(timeout).toMatchObject({ summary: "任务执行超时，请先核对已完成的操作。", nextAction: "open_work" });
  expect(sanitizePauseSummary("acp_idle_stall")).toBe(stall.summary);
  expect(sanitizePauseSummary("连续 180 秒无响应，已超时")).toBe(stall.summary);
  expect(sanitizePauseSummary(stall.summary)).toBe(stall.summary);
  expect(sanitizePauseSummary("session/prompt timed out")).toBe(timeout.summary);
});

test("classification respects quoted argv and summaries use fixed, safe copy", () => {
  expect(classifyWorkAction("git commit -m '&& git push'")).toBe("git_commit");
  expect(classifyWorkAction("git -C /repo push")).toBe("git_push");
  expect(classifyWorkAction("run task " + git)).toBe("unknown");
  expect(classifyWorkAction("git push", "edit")).toBe("file_write");
  expect(classifyWorkAction("ls", "execute")).toBe("command");
  expect(sanitizePauseSummary("Error:\n" + python)).not.toMatch(/python|\.env|\n/);
  for (const code of ["approval_required", "approval_expired", "permission_denied", "scope_violation",
    "isolation_unavailable", "device_offline", "background_paused", "exhausted_steps", "acp_idle_stall", "acp_execution_timeout", "unknown", "no_change", "failed"]) {
    const notice = buildWorkNotice(code, "git_commit_push");
    expect(notice.summary).not.toMatch(/[\r\n`/]|[a-z]/i);
    expect([...notice.summary].length).toBeLessThanOrEqual(48);
    if (["unknown", "approval_expired", "permission_denied"].includes(code)) expect(["review", "open_work"]).toContain(notice.nextAction!);
  }
});

test("capabilities reserve the literal route, check live trust and suppress duplicate slots", async () => {
  const { api, gateway, db, parent } = fixture();
  const route = "side-chats/capabilities?parentSessionId=" + parent;
  const { name, model } = gateway.getSlotInfo("companion");
  const companion = { slot: "companion", provider: name, model };
  gateway.setSlotConfig("worker", null);
  gateway.setSlotScope("worker", "work_only");
  const read = async () => {
    const response = await api(route);
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await read()).toEqual({ version: 2, cloud: { defaultSlot: "companion", models: [companion] },
    features: { sideChatState: true, lorebook: true }, local: { presetCount: 0, hostLabel: db.getLocalDeviceIdentity().label } });
  const provider = { name, model: "independent", isMock: true, async *stream() { throw new Error("no inference"); } };
  gateway.setSlotConfig("worker", { provider, channelDataScope: "work_only" });
  LiveSlotDescriptorRegistry.register(gateway, "worker");
  expect((await read()).cloud.models).toEqual([companion]);
  gateway.setSlotScope("worker", "full_trust");
  gateway.setSlotConfig("utility", { provider: { ...provider, model }, channelDataScope: "full_trust" });
  LiveSlotDescriptorRegistry.register(gateway, "utility");
  expect((await read()).cloud.models).toEqual([companion, { slot: "worker", model: "independent", provider: name }]);
  gateway.setSlotScope("companion", "public_only");
  expect((await read()).cloud.models).toEqual([]);
  expect((await api("side-chats/capabilities?parentSessionId=missing")).status).toBe(400);
});

test("persona PATCH clears explicit null and preserves omitted fields", async () => {
  const { api, sideChats: { personas } } = fixture();
  const card = personas.save({ name: "小鹿", content: "你好", tagline: "问候", avatar: "鹿", color: "red" });
  expect(personas.save({ tagline: "" }, card.id).color).toBe("red");
  const response = await api("personas/" + card.id, "PATCH", { tagline: null, color: null, avatar: null });
  expect(response.status).toBe(200);
  expect(personas.get(card.id)).toEqual({ id: card.id, name: card.name, content: card.content });
});

test("both preset routes reject deletion while bound, and only force=true removes it", async () => {
  const { api, parent, sideChats } = fixture();
  const preset = sideChats.presets.save({ label: "本地", model: "sample", runtime: "ollama", baseUrl: "http://localhost:11434" });
  const chat = sideChats.createSideChat({ parentSessionId: parent, presetId: preset.presetId, privacyMode: "local_only" });
  const route = "local-models/" + preset.presetId;
  expect((await (await api("side-chats/capabilities")).json()).local.presetCount).toBe(1);
  for (const path of [route, "settings/" + route, route + "?force=1"]) expect((await api(path, "DELETE")).status).toBe(409);
  expect(sideChats.presets.get(preset.presetId)).toEqual(preset);
  expect(await (await api(route + "?force=true", "DELETE")).json()).toEqual({ deleted: true });
  expect(sideChats.presets.list()).toHaveLength(0);
  expect(sideChats.getSideChat(chat.sessionId)?.corrupt).toBe(true);
});
