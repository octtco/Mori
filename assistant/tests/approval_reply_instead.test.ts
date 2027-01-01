import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KernelDatabase } from "../src/kernel/db.ts";
import { KernelToolGateway, PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { PermissionPolicyManager } from "../src/agent/core/permission_policy.ts";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { WorkSessionManager } from "../src/agent/execution/work_sessions.ts";
import { KernelGateway, BudgetLedger } from "../src/kernel/gateway.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { ApprovalCoordinator, inlineAcpApproval } from "../src/agent/execution/approval_coordinator.ts";
import type { ApprovalRequestRecord } from "../src/types.ts";
import { approvalsRoutes } from "../src/agent/server/routes/approvals.ts";
import { createRouter } from "../src/agent/server/http/router.ts";

const router = createRouter([approvalsRoutes]);
function fixture(kind: "bot" | "work", details: Record<string, unknown> = {}, fail = false) {
  const calls: unknown[] = [];
  const approval = { id: "a", sessionId: "s", toolExecutionId: "e", status: "pending", details };
  const deps = {
    db: {
      getSession: () => ({ id: "s", kind, channel: "web" }),
      getMessage: () => ({ sessionId: "s", role: "user", metadata: { allowRestrictedModelEgress: true, chat: { effort: "high" } } }),
    },
    toolGateway: {
      ledger: {
        getApproval: () => approval,
        getExecution: () => ({ sessionId: "s", messageId: "m", toolName: "write", dataClass: "restricted" }),
      },
      rejectApproval(_: string, note: string) { calls.push(["reject", note]); return { ...approval, status: "rejected" }; },
    },
    runtime: {
      emit() {},
      sendMessage(input: unknown) {
        calls.push(input);
        if (fail) throw new Error("offline");
        return { userMessage: { id: "sent" }, completion: Promise.resolve() };
      },
    },
    workSessions: {
      approvals: {
        resolve(_: string, action: string, options: unknown) {
          calls.push([action, options]);
          return { approval: { ...approval, status: action === "reject" ? "rejected" : "approved" }, acpDelivered: true };
        },
      },
      controlWorkSession(id: string, action: string, note: string) {
        calls.push([id, action, note]);
        if (fail) throw new Error("offline");
        return { session: { status: "active" } };
      },
    },
  };
  async function post(body: Record<string, unknown>, resolve = false, action = "reject") {
    const url = new URL(resolve ? "/api/approvals/a/resolve" : "/api/inbox/a/" + action, "http://localhost");
    const req = new Request(url, { method: "POST", body: JSON.stringify(resolve ? { action, ...body } : body) });
    const res = await router.dispatch({ req, url, method: "POST", requestTraceId: "trace" }, deps as unknown as Parameters<typeof router.dispatch>[1]);
    return { status: res!.status, body: await res!.json() };
  }
  return { post, calls };
}

const reply = { note: "  use read  ", replyInChat: true };
test("reject before bot follow-up with original projection", async () => {
  const { post, calls } = fixture("bot");
  expect((await post(reply)).body).toMatchObject({ continuedSessionId: "s", continuedMessageId: "sent" });
  expect(calls[0]).toEqual(["reject", undefined]);
  expect(calls[1]).toMatchObject({ sessionId: "s", dataClass: "restricted", allowRestrictedModelEgress: true,
    chat: { effort: "high" }, content: expect.stringContaining("use read") });
});
test("work rejection persists guidance", async () => {
  const { post, calls } = fixture("work");
  expect((await post(reply, true)).body).toMatchObject({ resumedWork: false, steeredWork: true, guidanceDelivery: "queued" });
  expect(calls).toEqual([["reject", undefined], ["s", "update", "use read"]]);
});
for (const resolve of [false, true]) {
  test("ACP permission unblocks before steer, resolve=" + resolve, async () => {
    const { post, calls } = fixture("work", { acpPermission: {} });
    expect((await post({ note: "read", steerAfterReject: true }, resolve)).body).toMatchObject({ acpDelivered: true, steeredWork: true });
    expect(calls).toEqual([["reject", expect.objectContaining({ note: undefined })], ["s", "update", "read"]]);
  });
  test("elicitation passes structured answers, resolve=" + resolve, async () => {
    const { post, calls } = fixture("work", { acpPermission: true, acpElicitation: true });
    const answers = { q1: ["a", "b"], q2_other: "hello" };
    expect((await post({ answers }, resolve, "approve")).status).toBe(200);
    expect(calls).toEqual([["approve", expect.objectContaining({ answers })]]);
  });
  test("invalid flags do not resolve, resolve=" + resolve, async () => {
    const { post, calls } = fixture("bot");
    for (const body of [{ replyInChat: 1 }, { steerAfterReject: "true" }, { note: false }]) {
      expect((await post(body, resolve)).status).toBe(400);
    }
    expect((await post({ note: 1 }, resolve, "approve")).status).toBe(400);
    expect(calls).toEqual([]);
  });
}
test("continuation failures never undo rejection", async () => {
  for (const f of [fixture("bot", {}, true), fixture("work", { acpPermission: {} }, true)]) {
    expect(await f.post({ ...reply, steerAfterReject: true })).toMatchObject({
      status: 200, body: { approval: { status: "rejected" }, continuationError: "offline" },
    });
  }
});

test("inline cards preserve trust flags without persisting question payloads", () => {
  const card = (details: Record<string, unknown>) => inlineAcpApproval({ id: "a", sessionId: "s", details } as ApprovalRequestRecord);
  expect(card({ acpPermission: { riskLevel: "destructive" } }).details.riskLevel).toBe("destructive");
  const form = card({ acpPermission: true, acpElicitation: true, questions: ["private"] });
  expect(form.details.acpElicitation).toBe(true);
  expect(form.details.questions).toBeUndefined();
});

test("no continuation without opt-in, nonempty guidance and a supported approval", async () => {
  for (const [details, body] of [
    [{}, { note: "read" }], [{}, { ...reply, note: "  " }], [{ reminderDraft: {} }, reply],
    [{ docKey: "identity" }, reply], [{ selfEvolutionMerge: true }, reply],
    [{ acpPermission: true, acpElicitation: true }, { ...reply, steerAfterReject: true }],
  ] as const) {
    const { calls, post } = fixture("work", details);
    expect((await post(body)).status).toBe(200);
    expect(calls).toHaveLength(1);
  }
});

for (const mode of ["resume", "blocked", "tool", "form"] as const) {
  test("real work approval guidance and private audit: " + mode, async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "approval-guidance-"));
    const db = new KernelDatabase({ dataDir, migrationsDir: path.resolve(import.meta.dir, "../migrations") });
    const gateway = new KernelGateway({ db, budget: new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1 }),
      provider: new MockModelProvider({ chunkDelayMs: 0 }), maxOutputTokensCap: 512 });
    const ledger = new SideEffectLedger(db);
    const toolGateway = new KernelToolGateway(db, new PermissionPolicyStore(db), ledger);
    const runtime = new AssistantRuntime({ db, gateway, toolGateway });
    const prompts: string[] = [];
    const workSessions = new WorkSessionManager(db, ledger, runtime, gateway, undefined, {
      name: "acp", async execute({ prompt }) {
        prompts.push(prompt);
        return { outputText: "done", toolExecutions: [], aborted: false };
      },
    });
    const approvals = new ApprovalCoordinator(db, ledger, runtime, workSessions, {
      hasPendingPermission: () => true, resolvePermission: () => true, grantSessionApprovalKey() {},
    }, new PermissionPolicyManager(db, "balanced"));
    workSessions.approvals = approvals;
    try {
      const spec = { goal: "inspect", parentSessionId: null, pendingUpdates: [], executor: "codex", backgroundApprovalPolicy: "pause_and_release" };
      const session = db.createSession({ kind: "work", dataClass: "personal", taskSpecJson: JSON.stringify(spec) });
      const sessionId = session.id, taskRevision = session.taskRevision ?? 1;
      const base = { sessionId, title: "approve", summary: "summary", bindingHash: "hash", taskRevision, kind: "confirmation" as const };
      const execution = mode === "tool" ? ledger.createExecution({ sessionId, toolName: "edit", args: {}, argsHash: "hash",
        permissionMode: "single_approval", status: "awaiting_approval", sideEffect: true, dataClass: "personal" }) : null;
      const meta = { agentId: "codex", toolKind: "edit", workSessionId: sessionId, taskRevision, resumableBackground: true };
      const approval = execution ? ledger.createApproval({ ...base, toolExecutionId: execution.id, kind: "tool_approval", details: {} })
        : approvals.create({ ...base, details: mode === "form"
          ? { ...meta, resumableBackground: false, acpPermission: true, acpElicitation: true, questions: [
              { id: "q1", fieldKey: "q1", required: true, options: [{ value: "yes" }] },
            ] }
          : { acpPermission: meta } });
      if (mode === "blocked") ledger.createApproval({ ...base, bindingHash: "another", details: {} });
      if (mode !== "form") db.updateSessionStatus(sessionId, "paused");
      const note = "private-guidance-493817";
      const action = mode === "form" ? "approve" : "reject";
      const url = new URL("/api/inbox/" + approval.id + "/" + action, "http://localhost");
      const body = mode === "form" ? { answers: { q1: "bad" } } : { note, steerAfterReject: !execution, replyInChat: !!execution };
      const req = new Request(url, { method: "POST", body: JSON.stringify(body) });
      let summary: Record<string, unknown> = {};
      const traceStore = { startRun() {}, startSpan() {}, finishRun() {}, flush() {},
        finishSpan(span: { summaryPatch: Record<string, unknown> }) { summary = span.summaryPatch; } };
      const response = await router.dispatch({ req, url, method: "POST", requestTraceId: "trace" },
        { db, toolGateway, runtime, gateway, workSessions, traceStore } as unknown as Parameters<typeof router.dispatch>[1]);
      if (mode === "form") {
        expect(response?.status).toBe(400);
        expect(ledger.getApproval(approval.id)?.status).toBe("pending");
        return;
      }
      expect(response?.status).toBe(200);
      const delivery = mode === "blocked" ? "saved_while_paused" : "resumed";
      expect(await response!.json()).toMatchObject({ guidanceDelivery: delivery, steeredWork: mode !== "blocked" });
      expect(summary.guidanceDelivery).toBe(delivery);
      expect(JSON.stringify(summary)).not.toContain(note);
      expect(ledger.getApproval(approval.id)?.decisionNote).toBeNull();
      if (execution) expect(ledger.getExecution(execution.id)?.errorText).toBe("Rejected by user");
      expect(JSON.stringify(db.listAuditEvents())).not.toContain(note);
      if (mode === "blocked") {
        expect(db.getSession(sessionId)?.status).toBe("paused");
        expect(db.getSession(sessionId)?.taskSpecJson).toContain(note);
        expect(prompts).toEqual([]);
      } else {
        expect(prompts.join(" ")).toContain(note);
      }
    } finally {
      await workSessions.quiesce();
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
