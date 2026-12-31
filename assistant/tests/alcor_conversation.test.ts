import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import type { MessageRecord, ModelProviderRequest } from "../src/types.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-chat-"));
  const pimBackend = new InMemoryPimBackend();
  const requests: ModelProviderRequest[] = [];
  class Recorded extends MockModelProvider {
    override stream(req: ModelProviderRequest) { requests.push(req); return super.stream(req); }
  }
  const app = bootstrapAssistant({ ...loadConfig([], {}), dataDir, providerMode: "mock" }, {
    disableHttpServer: true, disableBackgroundTimers: true, pimBackend, provider: new Recorded({ chunkDelayMs: 0 }),
    env: {}, secretStore: { kind: "local_file", get: () => null, set: () => {}, delete: () => {} },
  });
  cleanups.push(() => { app.shutdown(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const sessionId = app.db.getOrCreatePrimaryBotSession().id;
  const unused = (): never => { throw new Error("Unexpected settings access"); };
  const req = (method: string, endpoint: string, body?: object) => {
    const url = new URL(endpoint, "http://local.test");
    return handleApiRequest(new Request(url, { method, body: body ? JSON.stringify(body) : undefined }), url, {
      ...app, startedAt: new Date().toISOString(), getConnectionSettings: unused, updateConnectionSettings: unused, clearConnectionSecret: unused,
    });
  };
  const post = (endpoint: string, body: object) => req("POST", endpoint, body);
  const put = (endpoint: string, body: object) => req("PUT", endpoint, body);
  const get = (endpoint: string) => req("GET", endpoint);
  const send = (content: string, chat: object = {}) => post(`/api/sessions/${sessionId}/messages?sync=true`, { content, chat });
  return { ...app, sessionId, pimBackend, requests, send, post, put, get };
}

test("depth is per turn and cannot upgrade a work-only slot", async () => {
  const { send, requests, gateway, db, sessionId } = setup();
  gateway.setSlotReasoning("companion", "low", true);
  expect((await send("one", { effort: "high" })).ok).toBe(true);
  expect(requests.at(-1)?.reasoningEffort).toBe("high");
  expect((await send("two")).ok).toBe(true);
  expect(requests.at(-1)?.reasoningEffort).toBe("low");
  const n = db.listMessages(sessionId).length;
  expect((await send("invalid", { effort: "ultra" })).status).toBe(400);
  expect((await send("invalid", { slot: "worker", model: "abc", provider: "mock" })).status).toBe(400);
  expect(db.listMessages(sessionId).length).toBe(n);
});

test("explicit reminder draft validates a supplied date; repeated confirmation writes only once", async () => {
  const { db, post, send, sessionId, pimBackend, toolGateway } = setup();
  await send("start");
  expect((await post("/api/chat/reminder-draft", { title: "去散步" })).ok).toBe(true);
  const draft = db.listMessages(sessionId).at(-1)?.metadata.inlineApprovals?.[0];
  expect(draft?.details.reminderDraft).toBeDefined();
  const route = `/api/inbox/${draft!.id}/approve`;
  expect((await post(route, { dueIso: new Date(0).toISOString() })).status).toBe(400);
  expect(pimBackend.reminders).toHaveLength(0);
  const dueIso = new Date(Date.now() + 7200000).toISOString();
  const results = await Promise.all([post(route, { dueIso }), post(route, { dueIso })]);
  expect(results.filter(r => r.ok)).toHaveLength(1);
  expect(pimBackend.reminders).toHaveLength(1);
  expect(pimBackend.reminders[0]?.dueIso).toBe(dueIso);
  expect(toolGateway.ledger.getApproval(draft!.id)?.details.executionStatus).toBe("completed");
  const duplicate = await (await post("/api/chat/reminder-draft", { title: "去散步", dueIso })).json() as MessageRecord;
  const other = duplicate.metadata.inlineApprovals![0]!.id;
  await post(`/api/inbox/${other}/approve`, {});
  expect((await post(`/api/inbox/${other}/cancel-reminder`, {})).ok).toBe(false);
  expect((await post(`/api/inbox/${draft!.id}/cancel-reminder`, {})).ok).toBe(true);
  expect(pimBackend.reminders[0]?.completed).toBe(true);
  expect((await post(`/api/inbox/${draft!.id}/cancel-reminder`, {})).ok).toBe(false);
});

test("reject, supersede, and uncertain external write never produce a successful reminder receipt", async () => {
  const { post, send, db, sessionId, toolGateway, pimBackend } = setup();
  await send("start");
  const draft = async () => {
    const res = await post("/api/chat/reminder-draft", { title: "取包裹", dueIso: new Date(Date.now() + 7200000).toISOString() });
    const msg = await res.json() as MessageRecord;
    return msg.metadata.inlineApprovals![0]!.id;
  };
  const first = await draft();
  expect((await post(`/api/inbox/${first}/reject`, {})).ok).toBe(true);
  const second = await draft();
  const msg = db.listMessages(sessionId)[0]!;
  await post(`/api/sessions/${sessionId}/messages/${msg.id}/revise?sync=true`, { action: "edit", content: "new" });
  expect(toolGateway.ledger.getApproval(second)?.status).toBe("expired");
  expect((await post(`/api/inbox/${second}/approve`, {})).ok).toBe(false);
  expect(pimBackend.reminders).toHaveLength(0);
  const third = await draft();
  pimBackend.simulateTimeoutAfterWrite = true;
  pimBackend.findAgentInboxByTag = async () => { throw new Error("verification unavailable"); };
  await post(`/api/inbox/${third}/approve`, {});
  expect(toolGateway.ledger.getApproval(third)?.details.executionStatus).toBe("unknown");
  expect((await post(`/api/inbox/${third}/approve`, {})).ok).toBe(false);
  expect(pimBackend.reminders).toHaveLength(1);
});

test("summary preview keeps the parent untouched and explicit handoff preserves the chosen text", async () => {
  const { post, db, sessionId, sideChats, memoryStore } = setup();
  const side = sideChats.createSideChat({ parentSessionId: sessionId });
  db.insertMessage({ sessionId: side.sessionId, role: "user", content: "test" });
  const endpoint = `/api/side-chats/${side.sessionId}`;
  const before = memoryStore.list().length;
  expect((await post(endpoint + "/preview", {})).ok).toBe(true);
  expect(db.listMessages(sessionId)).toHaveLength(0);
  expect(sideChats.getSideChat(side.sessionId)?.distilledSummary).toBeNull();
  for (let i = 0; i < 2; i++) expect((await post(endpoint + "/bring-back", { summary: "只带回这一句。", toMemory: true })).ok).toBe(true);
  expect(db.listMessages(sessionId).map(m => m.content)).toEqual(["只带回这一句。"]);
  expect(memoryStore.list().length).toBe(before);
});

test("a large workspace write carries a structured path even when the tool argument preview is truncated", async () => {
  const { send, db, sessionId } = setup();
  const args = { content: "hello".repeat(1200), path: "draft.md" };
  await send("/tool workspace_write " + JSON.stringify(args));
  expect(db.listMessages(sessionId).at(-1)?.metadata.toolTrace?.[0]).toMatchObject({ status: "completed", workspacePath: args.path });
});

test("successful automatic verification after timeout produces a single receipt", async () => {
  const { post, pimBackend, toolGateway } = setup();
  const msg = await (await post("/api/chat/reminder-draft", { title: "读书", dueIso: new Date(Date.now() + 3600000).toISOString() })).json() as MessageRecord;
  const id = msg.metadata.inlineApprovals![0]!.id;
  pimBackend.simulateTimeoutAfterWrite = true;
  await post(`/api/inbox/${id}/approve`, {});
  expect(toolGateway.ledger.getApproval(id)?.details.executionStatus).toBe("completed");
  expect(pimBackend.reminders).toHaveLength(1);
});

test("shared provider keeps independent worker depth across edits, pinned requests and reload", async () => {
  const { gateway, modelSettings, db, requests, send } = setup();
  const sessionId = db.createSession({ kind: "work" }).id;
  const runWorker = async () => {
    const stream = gateway.streamModel({ sessionId, roleSlot: "worker", instructions: "Task", maxOutputTokens: 128,
      messages: [{ role: "user", content: "check", dataClass: "public" }] });
    for await (const _ of stream) { /* drain the actual provider request */ }
    return requests.at(-1);
  };
  const depth = (reasoningEffort: "off" | "low" | "high") => ({ reasoningEffort, reasoningSummary: reasoningEffort !== "off" });
  modelSettings.updateSettings({ slotReasoning: { companion: depth("high") } });
  expect(modelSettings.getSettings().slots.worker).toMatchObject({ inherited: true, ...depth("off") });
  expect(modelSettings.getSettings().slots.utility).toMatchObject({ inherited: true, ...depth("off") });
  gateway.pinWorkerSession(sessionId);
  expect(await runWorker()).toMatchObject(depth("off"));
  modelSettings.updateSettings({ slotReasoning: { worker: depth("low") } });
  expect(gateway.getSessionProviderInfo(sessionId, "worker").reasoningEffort).toBe("low");
  expect(await runWorker()).toMatchObject(depth("low"));
  await send("main");
  expect(requests.at(-1)).toMatchObject(depth("high"));
  modelSettings.updateSettings({ slotReasoning: { companion: depth("off") } });
  gateway.setSlotReasoning("worker", "high", true);
  modelSettings.reload();
  expect(modelSettings.getSettings().slots.worker).toMatchObject({ inherited: true, ...depth("low") });
  expect(await runWorker()).toMatchObject(depth("low"));
  await send("main again");
  expect(requests.at(-1)).toMatchObject(depth("off"));
});

test("PUT /api/workspace/file saves text in-place with reversible snapshot and rejects invalid writes", async () => {
  const { put, post, get, workspace } = setup();
  workspace.writeFile("notes/walk.md", "# 散步\n第一版内容");
  const initial = await (await get("/api/workspace/file?path=notes/walk.md")).json() as { contentHash: string };
  const updated = await put("/api/workspace/file", { path: "notes/walk.md", content: "# 散步\n第二版内容", expectedHash: initial.contentHash });
  expect(updated.status).toBe(200);
  const detail = await updated.json() as { content: string; snapshotsCount: number };
  expect(detail.content).toBe("# 散步\n第二版内容");
  expect(detail.snapshotsCount).toBeGreaterThanOrEqual(1);
  expect((await put("/api/workspace/file", { path: "../escape.md", content: "nope" })).status).toBe(400);
  expect((await put("/api/workspace/file", { path: "notes/walk.md", content: "bad\0bytes" })).status).toBe(400);
  expect((await post("/api/workspace/file/undo", { path: "notes/walk.md" })).status).toBe(200);
  const restored = await (await get("/api/workspace/file?path=notes/walk.md")).json() as { content: string };
  expect(restored.content).toBe("# 散步\n第一版内容");
});
