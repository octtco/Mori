import { expect, test } from "bun:test";
import { inlineAcpApproval } from "../src/agent/execution/approval_coordinator.ts";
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
  expect(calls[0]).toEqual(["reject", "use read"]);
  expect(calls[1]).toMatchObject({ sessionId: "s", dataClass: "restricted", allowRestrictedModelEgress: true,
    chat: { effort: "high" }, content: expect.stringContaining("use read") });
});
test("work rejection persists guidance", async () => {
  const { post, calls } = fixture("work");
  expect((await post(reply, true)).body).toMatchObject({ resumedWork: true });
  expect(calls).toEqual([["reject", "use read"], ["s", "update", "use read"]]);
});
for (const resolve of [false, true]) {
  test("ACP permission unblocks before steer, resolve=" + resolve, async () => {
    const { post, calls } = fixture("work", { acpPermission: {} });
    expect((await post({ note: "read", steerAfterReject: true }, resolve)).body).toMatchObject({ acpDelivered: true, steeredWork: true });
    expect(calls).toEqual([["reject", expect.objectContaining({ note: "read" })], ["s", "update", "read"]]);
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
