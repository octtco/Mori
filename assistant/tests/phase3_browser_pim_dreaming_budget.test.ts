import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserAdapter, BrowserReadRequest, BrowserActRequest, BrowserHandOffRequest } from "../src/agent/extensions/types.ts";
import type { DreamEvolutionProposalDraft, DreamReport } from "../src/agent/orchestration/dreaming_service.ts";
import { proposalPriority, rankCandidates, rootCauseKey } from "../src/agent/orchestration/evolution_candidates.ts";
import { createBrowserTools, EgoLiteBrowserAdapter } from "../src/agent/tools/browser_tools.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import { completedReview, initReviewRepo, runGit } from "./fixtures/evolution_review.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

const button = (ref: number, name: string) => `@${ref} role:button[name="${name}"]`;
class Browser implements BrowserAdapter {
  readonly name = "fixture";
  calls: string[] = [];
  page = { adapter: this.name, spaceId: 9, pageLabel: "p1", url: "https://93.184.216.34/" };
  snapshot = "登录后才能继续";
  after = "正文";
  async checkStatus() { return { available: true, adapter: this.name }; }
  async read(req: BrowserReadRequest) {
    this.calls.push(req.action);
    return { ...this.page, action: req.action, snapshot: this.snapshot };
  }
  async act(req: BrowserActRequest) {
    this.calls.push([req.action, req.selector ?? req.value].filter(Boolean).join(" "));
    if (req.action !== "resume") this.snapshot = this.after;
    return { ...this.page, action: req.action };
  }
  async handOff(req: BrowserHandOffRequest) {
    this.calls.push("hand_off");
    return { ...this.page, handedOff: true, reason: req.reason };
  }
}

function fixture(write?: (dir: string) => void, failVerify = false) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave3b-"));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const browser = new Browser(), pim = new InMemoryPimBackend();
  const config = { ...loadConfig(["--data-dir", dataDir, "--provider", "mock"], {}), migrationsDir: path.resolve(import.meta.dir, "../migrations") };
  const counts = { verify: 0, review: 0 };
  const app: BootstrappedAssistant<null> = bootstrapAssistant(config, {
    disableBackgroundTimers: true, disableHttpServer: true, secretStore: new LocalFileSecretStore(dataDir),
    browserAdapter: browser, pimBackend: pim, repoRoot: write ? initReviewRepo(path.join(dataDir, "repo")) : undefined,
    selfEvolutionVerifyRunner: async () => {
      counts.verify++;
      return { ok: !failVerify, exitCode: failVerify ? 1 : 0, output: failVerify ? "repair" : "ok", durationMs: 1 };
    },
    autoEvolutionSelectAgentPair: () => ({ implementerAgentId: "agy", reviewerAgentId: "codex" }),
    autoEvolutionImplementerRunner: async (_, dir) => { write!(dir); return { ok: true }; },
    autoEvolutionReviewerRunner: async p => { counts.review++; return completedReview(app.db, p, "ok", []); },
  });
  cleanup.push(() => app.shutdown());
  const sessionId = app.db.getOrCreatePrimaryBotSession().id;
  const call = (name: string, args: Record<string, unknown>, id = sessionId) =>
    app.toolGateway.invoke(name, args, { sessionId: id, channel: "native", contextDataClasses: ["personal"] });
  const read = (action: string, id?: string) => call("browser_read", { action }, id);
  const act = (args: Record<string, unknown>, id?: string) => call("browser_act", args, id);
  return { app, counts, call, read, act, browser, pim, sessionId };
}

describe("Wave 3B browser", () => {
  test("dismiss or Escape, re-observe and hand off only a remaining wall", async () => {
    const { browser, read } = fixture();
    browser.snapshot = `dialog 登录\n  ${button(2, "关闭")}`;
    await read("snapshot");
    expect((await read("hand_off")).execution.result).toMatchObject({ handedOff: false });
    expect(browser.calls).toEqual(["snapshot", "click @2", "snapshot"]);
    browser.snapshot = browser.after = "dialog 登录后才能继续";
    await read("snapshot");
    expect((await read("hand_off")).execution.result).toMatchObject({ handedOff: true });
    expect(browser.calls.slice(-3)).toEqual(["press Escape", "snapshot", "hand_off"]);
  });

  test("parent resumes its worker's space before any model answer, sibling cannot take over", async () => {
    const { app, browser, sessionId, act, read } = fixture();
    const child = () => app.db.createSession({ kind: "work", parentSessionId: sessionId }).id;
    await read("hand_off", child());
    browser.snapshot = button(8, "同意");
    expect((await act({ action: "resume", intent: "consent" }, child())).execution.status).toBe("failed");
    const res = await app.runtime.sendMessage({ sessionId, content: "你自己同意" }).completion;
    expect(browser.calls).toEqual(["hand_off", "resume", "snapshot", "click @8", "snapshot"]);
    expect(res.toolExecutions[0]?.result).toMatchObject({ evidence: { clicked: "@8" } });
    expect(res.assistantMessage.content).toContain("已点击");
  });

  test("explicit click uses the current consent ref, with no takeover on a progress question", async () => {
    const { app, browser, sessionId, call } = fixture();
    browser.snapshot = button(3, "同意");
    await call("browser_read", { action: "hand_off", reason: "确认使用须知" });
    browser.snapshot = button(7, "同意");
    await app.runtime.sendMessage({ sessionId, content: "进展如何？" }).completion;
    expect(browser.calls).not.toContain("resume");
    const turn = await app.runtime.sendMessage({ sessionId, content: "你去点" }).completion;
    expect(turn.toolExecutions[0]?.result).toMatchObject({ evidence: { clicked: "@7" } });
    expect(browser.calls.slice(-4)).toEqual(["resume", "snapshot", "click @7", "snapshot"]);
  });

  test("fresh risky form, moved page, ambiguous target, unchanged DOM and competing resumes fail closed", async () => {
    for (const mode of ["payment", "switched", "ambiguous", "unchanged", "race"]) {
      const { browser, read, act } = fixture();
      await read("hand_off");
      browser.snapshot = button(9, "同意");
      if (mode === "payment") browser.snapshot = `form Payment\n  ${browser.snapshot}`;
      if (mode === "switched") browser.page.pageLabel = "p2";
      if (mode === "ambiguous") browser.snapshot += "\n" + button(10, "同意");
      if (mode === "unchanged") browser.after = browser.snapshot;
      const go = () => act({ action: "resume", intent: "consent" });
      if (mode === "race") {
        const both = await Promise.all([go(), go()]);
        expect(both.map(r => r.execution.status).sort()).toEqual(["completed", "failed"]);
        expect(browser.calls.filter(c => c === "click @9")).toHaveLength(1);
      } else {
        expect((await go()).execution.status).toBe(mode === "unchanged" ? "unknown" : "failed");
        if (mode !== "unchanged") expect(browser.calls.some(c => c.startsWith("click"))).toBeFalse();
      }
    }
  });

  for (const action of ["click", "hand_off", "resume"]) test(`${action} rejects a shared payment ref before dispatch`, async () => {
    const { browser, read, act } = fixture();
    if (action === "resume") await read("hand_off");
    browser.snapshot = `dialog 隐私须知\n  ${button(1, "确认支付")}\n  ${button(1, action === "hand_off" ? "关闭" : "同意")}`;
    if (action !== "resume") await read("snapshot");
    const result = action === "hand_off" ? await read(action)
      : await act(action === "click" ? { action, selector: "@1" } : { action, intent: "consent" });
    expect(result.execution.errorText).toContain("snapshot");
    expect(browser.calls).toEqual(action === "resume" ? ["hand_off", "resume", "snapshot"] : ["snapshot"]);
  });

  test("lost payment snapshot never downgrades a ref to an ordinary click", async () => {
    const { browser, read, act } = fixture();
    const click = { action: "click", selector: "@1" };
    browser.snapshot = browser.after = button(1, "Pay now");
    await read("snapshot");
    expect((await act(click)).execution.errorText).toContain("manual_handoff");
    expect((await act({ action: "scroll", includeSnapshot: false })).execution.status).toBe("completed");
    for (const action of ["click", "fill", "select", "press"]) {
      const result = await act({ ...click, action, value: "x" });
      expect(result.execution.status).toBe("rejected");
      expect(result.execution.errorText).toContain("snapshot");
    }
    await read("snapshot");
    expect((await act(click)).execution.errorText).toContain("manual_handoff");
    expect(browser.calls).toEqual(["snapshot", "scroll", "snapshot"]);
  });

  test("unbound selectors require observation, plain scroll and wait do not", async () => {
    const { act, browser } = fixture();
    expect((await act({ action: "click", selector: "@1" })).execution.errorText).toContain("snapshot");
    await act({ action: "scroll" });
    await act({ action: "wait", waitForSelector: "#ready" });
    expect(browser.calls).toEqual(["scroll", "wait"]);
  });

  function egoAdapter(page: { snapshot(): string; evaluate(readControls: () => unknown): unknown; click(selector: string): void }) {
    return new EgoLiteBrowserAdapter({ runScript: async script => {
      const globals = "const listTaskSpaces = () => [{ id: 9, name: INPUT.spaceName, ownership: 'agent' }];"
        + "const useTaskSpace = () => ({ spaceId: 9, pages: () => [page] });";
      const run = new Function("page", "console", "return (async () => {" + globals + script + '\n})();');
      let stdout = "";
      await run({ label: "p1", title: () => "", url: () => "about:blank", ...page }, { log: (line: string) => { stdout = line; } });
      return { exitCode: 0, stdout };
    } });
  }

  for (const [selector, tail, error] of [
    ["#go", '\nregion "支付"\n  @2 button "继续"', "manual_handoff"],
    ['text="Details"', '\n@2 button "Details"', "引用已过期或不唯一"],
    ['role:button[name="Details"]', '\n@2 button "Details"', "引用已过期或不唯一"],
    ["css:#details", '\n@2 button "Other" selector="#details"', "引用已过期或不唯一"],
  ] as const) test(`Ego rejects ${selector} before and across the snapshot cutoff`, async () => {
    let snapshot = "", clicks = 0;
    const adapter = egoAdapter({ snapshot: () => snapshot, click: () => { clicks++; },
      evaluate: () => selector === "#go" ? [{ role: "button", name: "继续", selector }] : [] });
    const [read, act] = createBrowserTools({ adapter, workspace: fixture().app.workspace });
    const ctx = { sessionId: "cutoff", idempotencyKey: "cutoff" };
    for (const length of [120_000, 120_003]) {
      snapshot = (button(1, "Details") + " css:#details\n").padEnd(length - tail.length, "x") + tail;
      await read!.execute({ action: "snapshot" }, ctx);
      await expect(act!.execute({ action: "click", selector }, ctx)).rejects.toThrow(length === 120_000 ? error : "引用已过期或不唯一");
    }
    expect(clicks).toBe(0);
  });

  test("Ego rejects duplicate DOM IDs across the snapshot cutoff but keeps unique refs", async () => {
    const tail = '\nregion "支付"\n  @2 button "继续"';
    const snapshot = (button(1, "Details") + "\n").padEnd(120_003 - tail.length, "x") + tail;
    const nodes = ["Details", "继续"].map(innerText => ({
      tagName: "BUTTON", id: "go", innerText, getAttribute: () => null, closest: () => null,
    }));
    const clicks: string[] = [];
    const adapter = egoAdapter({ snapshot: () => snapshot, click: selector => clicks.push(selector),
      evaluate: readControls => new Function("document", "CSS", `return (${readControls})()`)(
        { querySelectorAll: () => nodes }, { escape: (id: string) => id }) });
    const [read, act] = createBrowserTools({ adapter, workspace: fixture().app.workspace });
    const ctx = { sessionId: "duplicate-id", idempotencyKey: "duplicate-id" };
    await read!.execute({ action: "snapshot" }, ctx);
    for (const selector of ["#go", "css:#go"]) {
      await expect(act!.execute({ action: "click", selector }, ctx)).rejects.toThrow("引用已过期或不唯一");
    }
    await act!.execute({ action: "click", selector: "@1" }, ctx);
    expect(clicks).toEqual(["@1"]);
  });

  test("truncated snapshots only borrow DOM selectors for unique surviving names", async () => {
    const tail = '\nregion "支付"\n  @3 button "继续"';
    const snapshot = (button(1, "继续") + "\n" + button(2, "详情") + "\n").padEnd(120_003 - tail.length, "x") + tail;
    let clicks = 0;
    const adapter = egoAdapter({ snapshot: () => snapshot, click: () => { clicks++; },
      evaluate: () => [{ name: "继续", selector: "#go" }, { name: "详情", selector: "#details" }] });
    const [read, act] = createBrowserTools({ adapter, workspace: fixture().app.workspace });
    const ctx = { sessionId: "names", idempotencyKey: "names" };
    await read!.execute({ action: "snapshot" }, ctx);
    await expect(act!.execute({ action: "click", selector: "#go" }, ctx)).rejects.toThrow("引用已过期或不唯一");
    await act!.execute({ action: "click", selector: "#details" }, ctx);
    expect(clicks).toBe(1);
  });

  test("Ego keeps complete lines, rejects split targets and guards changes through the last character", async () => {
    const front = button(1, "Details") + "\n";
    const payment = '\n@2 button "确认支付"';
    let snapshot = front.padEnd(120_000, "x");
    let clicks = 0;
    const adapter = egoAdapter({ snapshot: () => snapshot, evaluate: () => [], click: () => { clicks++; } });
    const sessionKey = "long";
    const click = { sessionKey, action: "click", selector: "@1", includeSnapshot: false } as const;
    await adapter.act({ ...click, expectedSnapshot: snapshot });
    snapshot = front.padEnd(120_003 - payment.length, "x") + payment;
    expect(snapshot.slice(120_000)).toBe('支付"');
    const read = () => adapter.read({ action: "snapshot", sessionKey });
    const before = await read();
    expect(before.sourceTruncated).toBeTrue();
    const [observe, interact] = createBrowserTools({ adapter, workspace: fixture().app.workspace });
    const ctx = { sessionId: sessionKey, idempotencyKey: "long" };
    await observe!.execute({ action: "snapshot" }, ctx);
    await expect(interact!.execute({ ...click, selector: "@2" }, ctx)).rejects.toThrow("snapshot");
    expect(before.snapshot).toBe(snapshot.slice(0, snapshot.lastIndexOf("\n") + 1));
    await interact!.execute({ ...click, includeSnapshot: true }, ctx);
    snapshot = snapshot.slice(0, -1) + "b";
    await expect(interact!.execute(click, ctx)).rejects.toThrow("STALE_SNAPSHOT");
    const after = await read();
    expect(after.pageVersion).not.toBe(before.pageVersion);
    expect(after.contentVersion).not.toBe(before.contentVersion);
    snapshot = snapshot.replace("@1", "@2");
    const renumbered = await read();
    expect(renumbered.pageVersion).not.toBe(after.pageVersion);
    expect(renumbered.contentVersion).toBe(after.contentVersion);
    snapshot = front.padEnd(120_000, "x") + payment.replace("@2", "@1");
    await observe!.execute({ action: "snapshot" }, ctx);
    await expect(interact!.execute(click, ctx)).rejects.toThrow("snapshot");
    snapshot = button(1, "Details").padEnd(120_001, "x");
    expect((await read()).snapshot).toBe("");
    expect(clicks).toBe(2);
  });

  test("swapped refs invalidate approval, renumbering alone cannot prove a click succeeded", async () => {
    const { app, browser, read, act } = fixture();
    browser.snapshot = [button(1, "Delete A"), button(2, "Delete B")].join("\n");
    await read("snapshot");
    const pending = await act({ action: "click", selector: "@1" });
    browser.snapshot = [button(2, "Delete A"), button(1, "Delete B")].join("\n");
    await read("snapshot");
    await expect(app.toolGateway.approveAndExecute(pending.approval!.id)).rejects.toThrow("已失效");
    expect(browser.calls).toEqual(["snapshot", "snapshot"]);
    await read("hand_off");
    browser.snapshot = button(3, "同意");
    browser.after = button(4, "同意");
    expect((await act({ action: "resume", intent: "consent" })).execution.status).toBe("unknown");
  });

  test("snapshot refs, CSS and enclosing forms override fake labels, stale approvals expire", async () => {
    const { browser, app, read, act } = fixture();
    browser.snapshot = [button(1, "Pay now"), button(2, "Sign in"), button(3, "Delete"), "form 支付", "  " + button(4, "查看") + " css:#safe", button(5, "详情")].join("\n");
    await read("snapshot");
    const click = (selector: string) => act({ action: "click", selector, label: "查看" });
    for (const selector of ["@1", "ref=2", "@4", "#safe"]) expect((await click(selector)).execution.status).toBe("rejected");
    const deletion = await click("@3");
    expect(deletion.execution.status).toBe("awaiting_approval");
    expect((await click("@5")).execution.status).toBe("completed");
    await expect(app.toolGateway.approveAndExecute(deletion.approval!.id)).rejects.toThrow("已失效");
    expect(browser.calls).toEqual(["snapshot", "click @5"]);
  });
});

test("PIM untimed writes, target isolation, three profiles, explicit ask and external sends", async () => {
  const { app, call, pim, sessionId } = fixture();
  const add = (targetList: string) => call("reminder_agent_inbox", { action: "add", title: "清单", targetList });
  for (const profile of ["strict", "balanced", "autonomous"] as const) {
    app.permissionPolicy.setProfile(profile);
    const expected = profile === "strict" ? "awaiting_approval" : "completed";
    expect((await add(profile)).execution.status).toBe(expected);
    expect((await call("calendar_create_event", { calendarName: "个人", title: profile, startIso: "2027-01-01T10:00", endIso: "2027-01-01T11:00" })).execution.status).toBe(expected);
    expect((await add("shared@example.com")).execution.status).toBe("awaiting_approval");
  }
  expect(pim.reminders.map(r => [r.listName, r.dueIso])).toEqual([["balanced", null], ["autonomous", null]]);
  app.permissionPolicy.addRule({ decision: "ask", pattern: "reminder_agent_inbox:个人" });
  const turn = await app.runtime.sendMessage({ sessionId, content: '/tool reminder_agent_inbox {"action":"add","targetList":"个人","title":"清单"}' }).completion;
  const approvals = turn.assistantMessage.metadata.inlineApprovals!;
  expect(approvals).toHaveLength(1);
  expect(approvals[0]?.kind).toBe("tool_approval");
  expect((await app.toolGateway.approveAndExecute(approvals[0]!.id)).execution.status).toBe("completed");
  expect(pim.reminders.at(-1)?.listName).toBe("个人");
});

test("shared PIM targets require one approval per write, personal targets and reads stay usable", async () => {
  const { app, call, pim } = fixture();
  for (const profile of ["balanced", "autonomous"] as const) {
    app.permissionPolicy.setProfile(profile);
    const add = (targetList: string) => call("reminder_agent_inbox", { action: "add", title: profile, targetList });
    for (const target of ["家庭", "家人", "团队", "團隊", "公司", "协作", "協作", "共享", "Family", "Team Calendar", "workgroup", "shared", "external"]) {
      expect((await add(target)).execution.status).toBe("awaiting_approval");
    }
    expect((await call("calendar_create_event", { calendarName: "家庭", title: profile,
      startIso: "2027-01-01T10:00", endIso: "2027-01-01T11:00" })).execution.status).toBe("awaiting_approval");
    expect((await call("reminder_agent_inbox", { action: "list", targetList: "家庭" })).execution.status).toBe("completed");
    for (const target of ["个人", "Agent Inbox"]) expect((await add(target)).execution.status).toBe("completed");
  }
  expect(pim.reminders).toHaveLength(4);
  expect(pim.events).toHaveLength(0);
});

test("a default calendar resolving to 家庭 needs a new approval for each event", async () => {
  const { app, call, pim } = fixture();
  const create = pim.createCalendarEvent.bind(pim);
  pim.createCalendarEvent = input => create({ ...input, calendarName: input.calendarName || "家庭" });
  const event = { title: "会议", startIso: "2027-01-01T10:00", endIso: "2027-01-01T11:00" };
  const pending = await call("calendar_create_event", event);
  expect(pending.execution.status).toBe("awaiting_approval");
  expect(pim.events).toHaveLength(0);
  expect((await app.toolGateway.approveAndExecute(pending.approval!.id)).execution.result).toMatchObject({ calendarName: "家庭" });
  app.permissionPolicy.setProfile("autonomous");
  for (const calendarName of [undefined, " ", "默认", " DEFAULT ", "家庭", "團隊", "協作"]) {
    const next = { ...event, title: "下次会议", ...(calendarName && { calendarName }) };
    expect((await call("calendar_create_event", next)).execution.status).toBe("awaiting_approval");
  }
  expect(pim.events).toHaveLength(1);
});

const draft = (failureClass = "task_blocked", title = "恢复任务"): DreamEvolutionProposalDraft => ({
  title, category: "agent_code_fix", summary: "任务异常", rationale: "observed", evidenceRefs: ["trace:a"],
  suggestedFiles: ["assistant/src/agent/core/sample.ts"], subsystem: "Browser", failureClass, entrypoint: "resume", invariant: "must click",
});
const report = (...evolutionProposals: DreamEvolutionProposalDraft[]) => ({ runId: "test", evolutionProposals }) as DreamReport;

test("root keys ignore titles and evidence, sort priorities and leave speculative work in suggestions", () => {
  const list = ["style", "speculative", "measured_performance", "recurring", "data_safety", "task_blocked"].map(k => draft(k));
  const same = { ...draft(), title: "换个说法", subsystem: " BROWSER ", evidenceRefs: ["trace:b"] };
  const ranked = rankCandidates([...list, same]);
  expect(ranked.map(proposalPriority)).toEqual([0, 1, 2, 3, 4, 4]);
  expect(ranked[0]?.evidenceRefs).toEqual(["trace:a", "trace:b"]);
  expect(rootCauseKey(same)).toBe(rootCauseKey(draft()));
  expect(rootCauseKey({ ...draft(), rootCauseKey: " One " })).toBe("one");
});

for (const [text, tier] of [
  ["no crash, measured performance", 3], ["no crash but data loss, measured performance", 1],
  ["not a style issue, data safety", 1], ["not reproducible, measured performance", 3],
  ["未稳定复现，实测性能提升", 3], ["未稳定复现但发生越权，实测性能提升", 1],
  ["未登录用户发生越权，实测性能提升", 1], ["没有发生越权，实测性能提升", 3],
  ["不属于越权，实测性能提升", 3], ["没有发生数据丢失，实测性能提升", 3],
  ["not reproducible; reproducible", 2], ["没有发生越权，随后发生越权", 1], ["no crash or data loss, 实测", 3],
  ["without any data loss, crash", 0], ["并非纯风格，数据安全", 1],
] as const) test(`local negation ranks "${text}" as P${tier}`, () => {
  expect(proposalPriority(draft("legacy", text))).toBe(tier);
});

test("structured priorities survive contradictory prose and placeholder keys do not merge subsystems", () => {
  const tiers = [["task_blocked", "crash"], ["data_safety", "false_success", "security"], ["recurring", "reproducible"],
    ["measured_performance", "measured_simplification"], ["style", "cosmetic", "speculative"]];
  tiers.forEach((kinds, tier) => {
    for (const kind of kinds) expect(proposalPriority({ ...draft(kind), rationale: "非纯风格问题，crash" })).toBe(tier);
  });
  for (const phrase of ["非纯风格", "不是风格", "not style"]) {
    expect(proposalPriority({ ...draft("legacy"), rationale: phrase + " data safety" })).toBe(1);
  }
  for (const key of [" Generic ", "unknown", "default", "other", "misc", "none", "x"]) {
    const browser = { ...draft(), rootCauseKey: key };
    expect(rankCandidates([browser, { ...browser, subsystem: "pim" }])).toHaveLength(2);
  }
});

function patch(dir: string, files = 5, net = 200, total = 800) {
  fs.mkdirSync(path.join(dir, "assistant/tests"));
  fs.writeFileSync(path.join(dir, "assistant/tests/demo.test.ts"), "test\n".repeat(total - net - 1));
  fs.writeFileSync(path.join(dir, "assistant/src/agent/core/sample.ts"), "new\n".repeat(net + 2 - files));
  for (let i = 1; i < files; i++) fs.writeFileSync(path.join(dir, `assistant/src/agent/f${i}.ts`), "x\n");
}

for (const [item, files, net, total] of [
  ["boundary", 5, 200, 800], ["prodFiles", 6, 200, 800], ["prodNetAdded", 5, 201, 800],
  ["totalAdded", 5, 200, 801], ["exempt", 6, 201, 801],
] as const) test(`automatic diff budget: ${item}`, async () => {
  const { app, counts } = fixture(dir => patch(dir, files, net, total));
  const runner = app.autoEvolutionRunner;
  const res = await runner.processDreamReport(report(draft("style"), draft("recurring"), draft()), { budgetExempt: item === "exempt" });
  const p = app.selfEvolution.getProposal(res.proposalId!)!;
  expect(p.rootCauseKey).toBe(rootCauseKey(draft()));
  if (item === "boundary" || item === "exempt") {
    expect(p.status).toBe("awaiting_approval");
    expect(counts).toEqual({ verify: 1, review: 1 });
    expect(app.selfEvolution.inspectWorktreeDiffBudget(p.id)).toMatchObject({ prodFiles: files, prodNetAdded: net, totalAdded: total, newRuntimeDeps: 0 });
  } else {
    expect(p).toMatchObject({ status: "needs_attention", attentionCode: "diff_budget_exceeded" });
    expect(p.diffBudget?.exceeded).toEqual([item]);
    expect(p.attentionReason).toContain(item);
    expect(p.diffBudget?.splitSuggestions.length).toBe(1);
    expect(fs.statSync(p.worktreePath!).isDirectory()).toBeTrue();
    expect(runGit(p.worktreePath!, ["branch", "--show-current"])).toBe(p.branchName!);
    expect(fs.readFileSync(p.recoveryPatchPath!, "utf8")).toContain("sample.ts");
    expect(counts).toEqual({ verify: 0, review: 0 });
    expect(app.db.listAuditEvents(50).some(e => e.eventType === "evolution.needs_attention")).toBeTrue();
    app.traceStore.flush();
    const trace = new Database(path.join(app.db.dataDir, "trace", "trace.sqlite"), { readonly: true });
    try {
      expect(trace.query("SELECT status FROM trace_spans WHERE task_id=? AND error_code='diff_budget_exceeded'").get(p.id)).toEqual({ status: "error" });
    } finally { trace.close(); }
  }
  const again = { ...draft(), title: "另一措辞", evidenceRefs: ["trace:b"] };
  expect((await runner.processDreamReport(report(again))).processed).toBeFalse();
  expect(app.selfEvolution.listProposals()).toHaveLength(1);
  expect(app.selfEvolution.getProposal(p.id)?.evidenceRefs).toEqual(["trace:a", "trace:b"]);
}, 10000);

test("runtime dependency accounting excludes dev dependencies, independently of path admission", () => {
  const { app } = fixture(() => {});
  const service = app.selfEvolution;
  const p = service.createProposal({ ...draft(), targetFiles: draft().suggestedFiles });
  const dir = service.prepareWorktree(p.id).worktreePath!;
  fs.writeFileSync(path.join(dir, "assistant/package.json"), JSON.stringify({ dependencies: { demo: "1" }, devDependencies: { other: "2" } }));
  runGit(dir, ["add", "assistant/package.json"]);
  runGit(dir, ["commit", "-m", "fixture"]);
  const diffBudget = service.inspectWorktreeDiffBudget(p.id);
  expect(diffBudget).toMatchObject({ newRuntimeDeps: 1, exceeded: ["newRuntimeDeps"] });
  expect(service.inspectWorktreePathFence(p.id).allowed).toBeFalse();
  expect(() => service.markNeedsAttention(p.id, { code: "diff_budget_exceeded", reason: "fixture", diffBudget })).toThrow(/path fence/i);
});

for (const phase of ["implement", "budget"] as const) test(`path fence overrides excessive diff during ${phase}`, async () => {
  const manifest = (dir: string) => fs.writeFileSync(path.join(dir, "assistant/package.json"), JSON.stringify({ dependencies: { demo: "1" } }));
  const { app, counts } = fixture(dir => {
    patch(dir, 6, 201, 801);
    if (phase === "implement") manifest(dir);
  });
  const inspect = app.selfEvolution.inspectWorktreeDiffBudget.bind(app.selfEvolution);
  let inspections = 0;
  app.selfEvolution.inspectWorktreeDiffBudget = id => {
    inspections++;
    const budget = inspect(id);
    if (phase === "budget") manifest(app.selfEvolution.getProposal(id)!.worktreePath!);
    return budget;
  };
  const res = await app.autoEvolutionRunner.processDreamReport(report(draft()));
  const p = app.selfEvolution.getProposal(res.proposalId!)!;
  expect(inspections).toBe(phase === "implement" ? 0 : 1);
  expect(p.status).toBe("rejected");
  expect(p.rejectionReason).toContain("assistant/package.json [outside_allowlist]");
  expect(fs.existsSync(p.worktreePath!)).toBeFalse();
  expect(counts).toEqual({ verify: 0, review: 0 });
  expect(app.db.listAuditEvents(50).some(e => e.eventType === "evolution.needs_attention")).toBeFalse();
});

test("repair that crosses the cumulative budget stops before a second verification", async () => {
  let attempts = 0;
  const { app, counts } = fixture(dir => {
    attempts++;
    if (attempts === 1) patch(dir);
    else fs.appendFileSync(path.join(dir, "assistant/tests/demo.test.ts"), "test\n");
  }, true);
  const res = await app.autoEvolutionRunner.processDreamReport(report(draft()));
  expect(app.selfEvolution.getProposal(res.proposalId!)?.attentionCode).toBe("diff_budget_exceeded");
  expect(counts).toEqual({ verify: 1, review: 0 });
  expect(attempts).toBe(2);
});

test("legacy processed draft keys disappear on the next state write", () => {
  const { app } = fixture();
  const key = "auto_evolution_state_v1";
  app.db.setState(key, JSON.stringify({ maxProposalsPerDay: 2, processedDraftKeys: { old: { proposalId: "p", processedAt: "2026-12-24" } } }));
  expect(app.autoEvolutionRunner.updateSettings({ enabled: true }).maxProposalsPerDay).toBe(2);
  expect(JSON.parse(app.db.getState(key)!)).not.toHaveProperty("processedDraftKeys");
});

test("an open draft only accumulates evidence and costs no quota", async () => {
  const { app } = fixture();
  const p = app.selfEvolution.createProposal({ ...draft(), rootCauseKey: " browser:resume ", targetFiles: draft().suggestedFiles });
  const extra = { ...draft("task_blocked", "不同标题"), rootCauseKey: "Browser:Resume", evidenceRefs: ["trace:b"] };
  for (let i = 0; i < 2; i++) {
    const result = await app.autoEvolutionRunner.processDreamReport(report(extra, draft("style")));
    expect(result.skippedReason).toBe("no_eligible_drafts");
  }
  expect(app.selfEvolution.getProposal(p.id)?.evidenceRefs).toEqual(["trace:a", "trace:b"]);
  expect(app.autoEvolutionRunner.getSettingsSnapshot().todayCount).toBe(0);
});
