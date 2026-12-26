import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveUploadedImage } from "../src/agent/core/context_builder.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { MessageRecord, ModelProvider, ModelProviderRequest, RuntimeEvent } from "../src/types.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture(wait?: Promise<void>) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "phase1-ux-"));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const requests: ModelProviderRequest[] = [], events: RuntimeEvent[] = [];
  const provider: ModelProvider = {
    name: "phase1", model: "test", isMock: true,
    async *stream(request) {
      requests.push(request);
      if (wait) await wait;
      yield { type: "completed", text: "fresh response", usage: { inputTokens: 5, cachedTokens: 0, outputTokens: 2, estimatedCostUsd: 0 } };
    },
  };
  const app = bootstrapAssistant({ ...loadConfig([], {}), dataDir, providerMode: "mock" }, {
    provider, disableHttpServer: true, disableBackgroundTimers: true, env: { ASSISTANT_PIM_BACKEND: "memory" },
    secretStore: { kind: "local_file", get: () => null, set: () => {}, delete: () => {} },
  });
  cleanup.push(app.shutdown);
  app.runtime.subscribe((event) => events.push(event));
  const sessionId = app.db.getOrCreatePrimaryBotSession().id;
  const unused = (): never => { throw new Error("Unexpected connection settings call"); };
  const api = (resource: string, body?: object) => {
    const url = new URL(resource, "http://phase1.test");
    const request = new Request(url, body ? { method: "POST", body: JSON.stringify(body) } : {});
    return handleApiRequest(request, url, {
      ...app, startedAt: new Date().toISOString(), getConnectionSettings: unused, updateConnectionSettings: unused, clearConnectionSecret: unused,
    });
  };
  const revise = (id: string, body: object, sid = sessionId, sync = true) =>
    api(`/api/sessions/${sid}/messages/${id}/revise${sync ? "?sync=true" : ""}`, body);
  const add = (role: MessageRecord["role"], content: string, status: MessageRecord["status"] = "committed") =>
    app.db.insertMessage({ sessionId, role, content, status });
  const { ledger } = app.toolGateway;
  function pending(messageId: string, unknown = false) {
    const execution = ledger.createExecution({ sessionId, messageId, toolName: "test", args: {}, argsHash: "hash", sideEffect: true,
      dataClass: "personal", permissionMode: "single_approval", status: unknown ? "unknown" : "awaiting_approval" });
    return ledger.createApproval({ sessionId, toolExecutionId: execution.id, kind: unknown ? "unknown_side_effect" : "tool_approval",
      title: "test", summary: "test", details: {}, bindingHash: execution.id });
  }
  return { ...app, sessionId, events, requests, revise, add, pending, ledger, api };
}

describe("worker lifecycle", () => {
  test("clarification publishes paused before the targeted parent question", async () => {
    const { db, workSessions, sessionId, events } = fixture();
    const { id } = db.createSession({ kind: "work", taskSpecJson: JSON.stringify({ parentSessionId: sessionId, goal: "plan" }) });
    workSessions.requestClarification(id, { question: "何时出发？", objective: false, reversible: true });
    await workSessions.waitForDelivery(id);
    expect(db.getSession(id)?.status).toBe("paused");
    expect(events[0]).toEqual({ type: "work.updated", sessionId: id, status: "paused" });
    expect(events[1]).toMatchObject({ type: "message.created", sessionId, message: { metadata: { workClarification: { workSessionId: id } } } });
  });

  for (const status of ["completed", "paused", "unknown", "error"] as const) {
    test(`digest and detail describe ${status} without confusing task state with external outcome`, async () => {
      const { workSessions, db, sessionId, ledger, api } = fixture();
      workSessions.setTaskExecutor({ name: "test", async execute({ workSession }) {
        if (status === "unknown") ledger.createApproval({ sessionId: workSession.id, kind: "unknown_side_effect", title: "核实", summary: "?", details: {}, bindingHash: "test" });
        return { outputText: "report", toolExecutions: [], aborted: false, exhaustedSteps: status === "paused", error: status === "error" ? "interrupted" : undefined };
      } });
      const { workSession, completion } = workSessions.spawnWorkSession({ parentSessionId: sessionId, title: "行程", goal: "plan", fromCompanionTool: true });
      await completion;
      await workSessions.waitForDelivery(workSession.id);
      const { detail } = await (await api(`/api/work/${workSession.id}`)).json();
      expect(detail.session.status).toBe(status === "completed" ? "completed" : "paused");
      expect(detail.artifacts).toHaveLength(status === "error" ? 0 : 1);
      const msg = db.listMessages(sessionId).at(-1)!;
      expect(msg.metadata.workerDigest).toMatchObject({
        workSessionId: workSession.id, title: "行程", finalStatus: status === "error" ? "paused" : status,
        artifactId: detail.artifacts[0]?.id ?? null, pauseReason: status === "completed" ? null : expect.any(String),
        digestedByCompanion: status === "completed",
      });
      if (status === "paused") expect(detail.spec.pauseReason).toContain("步数上限");
      if (status === "unknown") expect(detail.factCard.status).toBe("unknown");
    });
  }
});

describe("conversation revisions", () => {
  for (const action of ["edit", "regenerate", "retry"] as const) {
    test(`${action} replaces the visible suffix only, preserves audit and expires only orphaned approvals`, async () => {
      const { db, sessionId, add, pending, ledger, events, requests, revise, api, runtime } = fixture();
      const first = add("user", "retained context"), user = add("user", "initial prompt");
      const reply = action === "retry" ? add("system", "discarded failure", "error") : add("assistant", "discarded response");
      const followup = add("user", "discarded followup"), last = add("assistant", "discarded final");
      const kept = pending(first.id), expired = pending(reply.id), unknown = pending(reply.id, true);
      db.upsertSessionCompaction({ sessionId, cutoffMessageId: last.id, summaryText: "discarded summary", dataClass: "personal", tokensBefore: 40, tokensAfter: 8 });
      const ids = [reply.id, followup.id, last.id];
      if (action === "edit") ids.unshift(user.id);
      const response = await revise(action === "edit" ? user.id : reply.id, { action, content: "replacement prompt" });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.accepted).toBe(true);
      expect(result.supersededIds).toEqual(ids);
      expect(result.assistantMessage.content).toBe("fresh response");
      if (action === "edit") expect(result.userMessage.metadata.revisedFromMessageId).toBe(user.id);
      else expect(result.userMessage.id).toBe(user.id);
      const visible = db.listMessages(sessionId);
      expect(visible.map((m) => m.content)).toEqual([first.content, action === "edit" ? "replacement prompt" : user.content, "fresh response"]);
      expect((await (await api(`/api/sessions/${sessionId}/messages`)).json()).messages).toEqual(visible);
      const all = db.listMessages(sessionId, { includeSuperseded: true });
      expect(all.filter((m) => m.metadata.superseded).map((m) => m.id)).toEqual(ids);
      expect(all.filter((m) => m.id === user.id)).toHaveLength(1);
      expect(db.getMessage(reply.id)?.metadata).toMatchObject({ superseded: true, supersededAt: expect.any(String), supersededReason: action });
      expect(db.getSessionCompaction(sessionId)).toBeNull();
      expect(db.listAuditEvents(50)).toContainEqual(expect.objectContaining({ eventType: "message.superseded", sessionId }));
      expect(ledger.getApproval(kept.id)?.status).toBe("pending");
      expect(ledger.getApproval(expired.id)?.status).toBe("expired");
      expect(ledger.getExecution(expired.toolExecutionId!)?.status).toBe("rejected");
      expect(ledger.getApproval(unknown.id)?.status).toBe("pending");
      expect(ledger.getExecution(unknown.toolExecutionId!)?.status).toBe("unknown");
      expect(events.filter((e) => e.type === "inbox.updated")).toEqual([{ type: "inbox.updated", approvalId: expired.id }]);
      expect(events).toContainEqual({ type: "messages.superseded", sessionId, messageIds: ids });
      const context = JSON.stringify(requests.at(-1));
      expect(context).toContain(first.content);
      expect(context).not.toContain("discarded");
      if (action === "edit") expect(context).not.toContain(user.content);
      expect((await revise(reply.id, { action: "retry" })).status).toBe(404);
      expect(() => runtime.retryUserMessage({ sessionId, userMessageId: followup.id })).toThrow();
    });
  }

  test("rejected or unconfirmed edits leave messages, checkpoints and approvals intact", async () => {
    const { sessionId, db, add, pending, ledger, revise, events } = fixture();
    const user = add("user", "original"), reply = add("assistant", "answer"), approval = pending(reply.id);
    const continuation = add("user", "[系统通知：用户已批准并尝试执行 tool]");
    db.upsertSessionCompaction({ sessionId, cutoffMessageId: reply.id, summaryText: "keep", dataClass: "personal", tokensBefore: 20, tokensAfter: 2 });
    const edit = { action: "edit", content: "replacement" };
    const blocked = await revise(user.id, { ...edit, content: "sk-proj-abcdefghijklmnopqrstuvwxyz9999", allowRestrictedModelEgress: true });
    expect(blocked.status).toBe(400);
    expect((await blocked.json()).blockedSecret).toBe(true);
    expect((await revise(user.id, { ...edit, content: "  " })).status).toBe(400);
    expect((await revise(reply.id, edit)).status).toBe(400);
    expect((await revise(continuation.id, edit)).status).toBe(400);
    expect((await revise(user.id, edit, "missing")).status).toBe(404);
    expect((await revise(user.id, edit, db.createSession().id)).status).toBe(404);
    expect((await revise(user.id, edit, db.createSession({ kind: "work" }).id)).status).toBe(400);
    expect(db.listMessages(sessionId)).toEqual([user, reply, continuation]);
    expect(db.getSessionCompaction(sessionId)?.summaryText).toBe("keep");
    expect(ledger.getApproval(approval.id)?.status).toBe("pending");
    expect(events).toHaveLength(0);
  });

  test("editing keeps original images and earlier checkpoint; missing image fails before superseding", async () => {
    const { sessionId, db, workspace, add, revise } = fixture();
    const first = add("user", "previous");
    db.upsertSessionCompaction({ sessionId, cutoffMessageId: first.id, summaryText: "preserved", dataClass: "personal", tokensBefore: 20, tokensAfter: 2 });
    const image = saveUploadedImage(workspace.workspaceDir, { filename: "test.png", dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==" });
    const user = db.insertMessage({ sessionId, role: "user", content: "original", metadata: { images: [image] } });
    const edit = { action: "edit", content: "new prompt" };
    const response = await revise(user.id, edit);
    expect(response.status).toBe(200);
    const { userMessage } = await response.json();
    expect(userMessage.metadata.images).toEqual([image]);
    expect(db.getSessionCompaction(sessionId)?.cutoffMessageId).toBe(first.id);
    fs.unlinkSync(path.join(workspace.workspaceDir, image.workspacePath));
    expect((await revise(userMessage.id, edit)).status).toBe(400);
    expect(db.getMessage(userMessage.id)?.metadata.superseded).toBeUndefined();
  });

  test("side-chat revisions exclude old content and references from distillation without rewriting the parent", async () => {
    const { db, sessionId, add, sideChats, requests, revise } = fixture();
    const anchor = add("user", "parent context");
    const { sessionId: sid } = sideChats.createSideChat({ parentSessionId: sessionId, anchorMessageId: anchor.id, topic: "branch" });
    const prompt = db.insertMessage({ sessionId: sid, role: "user", content: "discarded side prompt" });
    db.insertMessage({ sessionId: sid, role: "assistant", content: "discarded side reply" });
    expect((await revise(prompt.id, { action: "edit", content: "corrected side prompt" }, sid)).status).toBe(200);
    expect(db.listMessages(sessionId)).toEqual([anchor]);
    await sideChats.distillSideChatAuto(sid, {});
    const transcript = JSON.stringify(requests.at(-1)?.messages);
    expect(transcript).toContain("corrected side prompt");
    expect(transcript).not.toContain("discarded");
    expect(db.listMessages(sessionId).at(-1)?.metadata.sideChatDistillation).toMatchObject({
      sessionId: sid, messageRefs: db.listMessages(sid).map((m) => m.id),
    });
  });

  test("same-time rows use insertion order and subsequent revisions leave earlier audit metadata intact", () => {
    const { db, sessionId, add } = fixture();
    const a = add("user", "first"), b = add("assistant", "second"), c = add("user", "third");
    db.raw.query("UPDATE messages SET created_at = ? WHERE session_id = ?").run(a.createdAt, sessionId);
    expect(db.supersedeMessagesFrom(sessionId, b.id, "retry")).toEqual([b.id, c.id]);
    const d = add("assistant", "fourth");
    expect(db.supersedeMessagesFrom(sessionId, a.id, "edit")).toEqual([a.id, d.id]);
    expect(db.getMessage(c.id)?.metadata.supersededReason).toBe("retry");
    expect(db.listMessages(sessionId)).toHaveLength(0);
    expect(db.listMessages(sessionId, { includeSuperseded: true })).toHaveLength(4);
  });

  test("retry of a trailing user returns 202 without a duplicate; concurrent revision returns 409", async () => {
    const gate = Promise.withResolvers<void>();
    const { add, sessionId, revise, runtime, db } = fixture(gate.promise);
    const user = add("user", "please retry");
    const done = Promise.withResolvers<void>();
    runtime.subscribe((e) => { if (e.type === "message.completed" || e.type === "message.error") done.resolve(); });
    const response = await revise(user.id, { action: "retry" }, sessionId, false);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ accepted: true, supersededIds: [], userMessage: user });
    try {
      expect(runtime.isSessionActive(sessionId)).toBe(true);
      expect((await revise(user.id, { action: "edit", content: "too late" }, sessionId, false)).status).toBe(409);
    } finally { gate.resolve(); await done.promise; }
    expect(db.listMessages(sessionId).filter((m) => m.role === "user")).toEqual([user]);
  });
});

describe("side-chat instant creation and anti-duplicate distill", () => {
  test("creating a side chat without a title uses default topic and auto-titles on the first user message", async () => {
    const { sideChats, runtime, db, sessionId, events } = fixture();
    const created = sideChats.createSideChat({ parentSessionId: sessionId });
    expect(created.topic).toBe("新旁聊");
    await runtime.sendMessage({ sessionId: created.sessionId, content: "帮我对比一下 Redis 和 SQLite 方案" }).completion;
    const updated = sideChats.getSideChat(created.sessionId)!;
    expect(updated.topic).toContain("Redis");
    expect(db.getSession(created.sessionId)?.title).toBe(updated.topic);
    expect(events.filter((e) => e.type === "side_chat.updated").at(-1)).toMatchObject({ sideChat: { sessionId: created.sessionId, topic: updated.topic } });
  });

  test("legacy timestamp placeholder side-chat titles also auto-title and refine via non-mock LLM summary", async () => {
    const { sideChats, runtime, db, sessionId, gateway, events } = fixture();
    // Simulate a non-mock companion provider returning a crisp summarized title on side_title lane.
    gateway.setProvider({
      name: "test-real",
      model: "test-model",
      isMock: false,
      async *stream(req) {
        const isTitleCall = req.instructions.includes("标题生成器");
        const text = isTitleCall ? "「Redis 与 SQLite 选型对比」" : "可以从并发写和运维复杂度两个维度来对比。";
        yield { type: "delta", text };
        yield { type: "completed", text, usage: { inputTokens: 12, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 } };
      },
    });
    const created = sideChats.createSideChat({ parentSessionId: sessionId, topic: "旁聊 · 20:15" });
    expect(created.topic).toBe("旁聊 · 20:15");
    await runtime.sendMessage({ sessionId: created.sessionId, content: "帮我详细分析一下单机场景到底该用 Redis 还是 SQLite 存储会话状态" }).completion;
    await sideChats.waitForPendingTitle(created.sessionId);
    const updated = sideChats.getSideChat(created.sessionId)!;
    expect(updated.topic).toBe("Redis 与 SQLite 选型对比");
    expect(db.getSession(created.sessionId)?.title).toBe("Redis 与 SQLite 选型对比");
    expect(events.filter((e) => e.type === "side_chat.updated").at(-1)).toMatchObject({
      sideChat: { sessionId: created.sessionId, topic: "Redis 与 SQLite 选型对比" },
    });
  });

  test("concurrent and repeated distill calls coalesce and stay idempotent until new messages arrive", async () => {
    const gate = Promise.withResolvers<void>();
    const { sideChats, db, sessionId, requests, memoryStore } = fixture(gate.promise);
    const { sessionId: sid } = sideChats.createSideChat({ parentSessionId: sessionId, topic: "防抖测试" });
    db.insertMessage({ sessionId: sid, role: "user", content: "决定采用纯 IP 中转" });

    // 5 concurrent rapid clicks must coalesce into 1 LLM call, 1 parent card, and 1 memory entry.
    const calls = Array.from({ length: 5 }, () => sideChats.distillSideChatAuto(sid, { toMemory: true }));
    gate.resolve();
    const results = await Promise.all(calls);
    expect(results.every((r) => r.status === "distilled")).toBe(true);
    expect(requests).toHaveLength(1);
    expect(db.listMessages(sessionId).filter((m) => m.metadata.sideChatDistillation)).toHaveLength(1);
    expect(memoryStore.list()).toHaveLength(1);

    // Repeating distill with no new messages is idempotent.
    await sideChats.distillSideChatAuto(sid, { toMemory: true });
    expect(requests).toHaveLength(1);
    expect(db.listMessages(sessionId).filter((m) => m.metadata.sideChatDistillation)).toHaveLength(1);

    // Sending a new message in the side chat allows a fresh distill.
    db.insertMessage({ sessionId: sid, role: "user", content: "再补充开启自动证书续签" });
    await sideChats.distillSideChatAuto(sid, { toMemory: false });
    expect(requests).toHaveLength(2);
    expect(db.listMessages(sessionId).filter((m) => m.metadata.sideChatDistillation)).toHaveLength(2);
  });

  test("deleting a side chat removes only that side chat and its messages while preserving main and sibling chats", () => {
    const { sideChats, db, sessionId, events } = fixture();
    db.insertMessage({ sessionId, role: "user", content: "主对话保留内容" });
    const target = sideChats.createSideChat({ parentSessionId: sessionId, topic: "要删的旁聊" });
    const sibling = sideChats.createSideChat({ parentSessionId: sessionId, topic: "保留的旁聊" });
    db.insertMessage({ sessionId: target.sessionId, role: "user", content: "待删消息" });
    db.insertMessage({ sessionId: sibling.sessionId, role: "user", content: "兄弟旁聊消息" });

    const res = sideChats.deleteSideChat(target.sessionId);
    expect(res).toEqual({ deleted: true, sessionId: target.sessionId, parentSessionId: sessionId });
    expect(sideChats.getSideChat(target.sessionId)).toBeNull();
    expect(db.getSession(target.sessionId)).toBeNull();
    expect(db.listMessages(target.sessionId)).toHaveLength(0);

    // Main chat and sibling side chat remain completely intact.
    expect(db.listMessages(sessionId).some((m) => m.content === "主对话保留内容")).toBe(true);
    expect(sideChats.getSideChat(sibling.sessionId)?.topic).toBe("保留的旁聊");
    expect(db.listMessages(sibling.sessionId)).toHaveLength(1);

    expect(events.filter((e) => e.type === "side_chat.deleted").at(-1)).toMatchObject({
      type: "side_chat.deleted",
      sessionId: target.sessionId,
      parentSessionId: sessionId,
    });

    // Primary chat or non-existent IDs cannot be deleted.
    expect(() => sideChats.deleteSideChat(sessionId)).toThrow();
    expect(() => sideChats.deleteSideChat("sess_nonexistent")).toThrow();
  });
});
