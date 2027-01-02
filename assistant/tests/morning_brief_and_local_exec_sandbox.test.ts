import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentPolicyStore, PermissionPolicyManager, toolTaskContext } from "../src/agent/core/permission_policy.ts";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { WorkSessionManager } from "../src/agent/execution/work_sessions.ts";
import { formatLocalTimeAnchor, formatLocalTimestamp, getLocalTimeAnchor } from "../src/agent/model_wire/time.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { createLocalExecTool } from "../src/agent/tools/local_exec.ts";
import { createPimTools, InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import { KernelToolGateway, SideEffectLedger } from "../src/kernel/tool_gateway.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  setSystemTime();
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function database() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "morning-brief-"));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const db = new KernelDatabase({ dataDir, migrationsDir: path.resolve(import.meta.dir, "../migrations") });
  cleanup.push(() => db.close());
  return db;
}

const saturday = new Date(2027, 0, 2, 8, 30, 15);
const sunday = new Date(2027, 0, 3, 9, 45);

describe("local time for background work", () => {
  test("local fields, ISO round-trip, weekdays and legacy timestamps", () => {
    setSystemTime(saturday);
    const offset = saturday.toTimeString().match(/GMT([+-]\d\d)(\d\d)/)!;
    const utcOffset = `${offset[1]}:${offset[2]}`;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || utcOffset;
    const expected = {
      nowIso: `2027-01-02T08:30:15${utcOffset}`, today: "2027-01-02", localTime: "08:30",
      weekday: "周六", weekdayEn: "Saturday", utcOffset, timeZone,
    };
    expect(getLocalTimeAnchor()).toEqual(expected);
    expect(getLocalTimeAnchor(saturday.toISOString())).toEqual(expected);
    expect(getLocalTimeAnchor(sunday)).toMatchObject({ weekday: "周日", weekdayEn: "Sunday" });
    const zone = timeZone === utcOffset ? "" : ` (${timeZone})`;
    expect(formatLocalTimeAnchor()).toBe(`2027-01-02（周六）08:30 ${utcOffset}${zone}`);
    expect(formatLocalTimestamp(saturday)).toBe(`2027-01-02 08:30 ${utcOffset}`);
    expect(formatLocalTimestamp(saturday, { includeSeconds: true })).toBe(`2027-01-02 08:30:15 ${utcOffset}`);
    expect(formatLocalTimestamp(undefined)).toBe("unknown-time");
    for (const invalid of [null, "", "not-a-date", new Date(NaN)]) {
      expect(getLocalTimeAnchor(invalid).nowIso).toBe("unknown-time");
      expect(formatLocalTimeAnchor(invalid)).toBe("unknown-time");
    }
  });

  test("calendar distinguishes today from a multi-day holiday and preserves legacy events", async () => {
    setSystemTime(saturday);
    const backend = new InMemoryPimBackend();
    const holiday = await backend.createCalendarEvent({
      title: "元旦（休）", startIso: "2027-01-01T00:00:00", endIso: "2027-01-03T00:00:00", isAllDay: true,
    });
    const meeting = await backend.createCalendarEvent({
      title: "例会", startIso: "2027-01-02T10:00:00", endIso: "2027-01-02T11:00:00",
    });
    const tool = createPimTools(backend).find(t => t.descriptor.name === "calendar_list_events")!;
    const { output } = await tool.execute({ daysAhead: 2 }, { sessionId: "work", idempotencyKey: "list" });
    const { nowIso, timeZone } = getLocalTimeAnchor(saturday);
    expect(output).toEqual({
      backend: "in_memory", daysAhead: 2, nowIso, today: "2027-01-02", weekday: "周六", timeZone, events: [holiday, meeting],
    });
  });

  for (const sourceKind of ["user_turn", "routine"] as const) {
    test(`${sourceKind}: only the new user task gets a fresh anchor on resume`, async () => {
      setSystemTime(saturday);
      const db = database();
      const requests: Array<{ instructions: string; prompt: string }> = [];
      const provider = new MockModelProvider({
        chunkDelayMs: 0,
        responseBuilder({ instructions, messages }) {
          requests.push({ instructions, prompt: messages.findLast(m => m.role === "user")!.content });
          return "已核实日程。";
        },
      });
      const gateway = new KernelGateway({
        db, provider, budget: new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1 }), maxOutputTokensCap: 512,
      });
      const runtime = new AssistantRuntime({ db, gateway });
      const manager = new WorkSessionManager(db, new SideEffectLedger(db), runtime, gateway);
      const goal = "整理今日日程";
      const { workSession, completion } = manager.spawnWorkSession({ sourceKind, title: "晨间简报", goal });
      await completion;
      const history = db.listMessages(workSession.id);
      setSystemTime(sunday);
      manager.controlWorkSession(workSession.id, "resume", "补充全天事件", { allowCompletedFollowUp: true });
      await manager.waitForDelivery(workSession.id);

      expect(requests).toHaveLength(2);
      for (const [index, date] of [saturday, sunday].entries()) {
        const { instructions, prompt } = requests[index]!;
        expect(prompt.match(/当前本机时间：/g)).toHaveLength(1);
        expect(prompt).toContain(`当前本机时间：${formatLocalTimeAnchor(date)}\n任务目标：${goal}`);
        expect(instructions).not.toContain("当前本机时间：");
        expect(instructions).not.toContain(getLocalTimeAnchor(date).today);
      }
      expect(requests[1]!.instructions).toBe(requests[0]!.instructions);
      expect(requests[1]!.prompt).toContain("补充全天事件");
      expect(history.length).toBeGreaterThan(0);
      expect(db.listMessages(workSession.id).slice(0, history.length)).toEqual(history);
    });
  }
});

const nativeSandbox = process.platform === "darwin" && spawnSync("/usr/bin/sandbox-exec",
  ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" }).status === 0;
const dateCommand = ["date", "+%F %a %z"];

function localExec(profile: "balanced" | "autonomous" | "strict", disableSandbox = false) {
  const db = database();
  const policy = new PermissionPolicyManager(db);
  policy.setProfile(profile);
  const gateway = new KernelToolGateway(db, new AgentPolicyStore(db, policy), new SideEffectLedger(db));
  gateway.registerTool(createLocalExecTool({ policy, disableSandbox }));
  const sessionId = db.getOrCreatePrimaryBotSession().id;
  const call = (argv: string[]) => toolTaskContext.run({ authorization: "task", interaction: "background" },
    () => gateway.invoke("local_exec", { argv }, { sessionId, channel: "companion", contextDataClasses: ["personal"] }));
  return { call, gateway };
}

describe("local_exec background approvals and Seatbelt isolation", () => {
  for (const profile of ["balanced", "autonomous"] as const) {
    test(`${profile}: disabled sandbox requires approval before host execution`, async () => {
      const { call, gateway } = localExec(profile, true);
      const pending = await call(dateCommand);
      expect(pending.execution).toMatchObject({ status: "awaiting_approval", targetVersion: "host" });
      expect(pending.approval).toBeDefined();
      const approved = await gateway.approveAndExecute(pending.approval!.id);
      expect(approved.execution.result).toMatchObject({ environment: "host", exitCode: 0 });
    });

    test.skipIf(!nativeSandbox)(`${profile}: echo, date and Python run isolated with the host offset`, async () => {
      const { call } = localExec(profile);
      // Match local_exec's stripped environment, independent of the test runner's TZ.
      const offset = execFileSync("/bin/date", ["+%z"], { env: { LC_ALL: "C" }, encoding: "utf8" }).trim();
      const run = async (argv: string[]) => {
        const res = await call(argv);
        expect(res.approval).toBeUndefined();
        expect(res.execution.status).toBe("completed");
        expect(res.execution.result).toMatchObject({ environment: "isolated", exitCode: 0 });
        return (res.execution.result as { stdout: string }).stdout.trim();
      };
      expect(await run(["echo", "native"])).toBe("native");
      expect((await run(dateCommand)).split(" ").at(-1)).toBe(offset);
      const script = "import datetime; print(42, datetime.datetime.now().astimezone().strftime('%z'))";
      expect(await run(["python3", "-I", "-c", script])).toBe(`42 ${offset}`);
    });
  }

  test.skipIf(!nativeSandbox)("strict still requires approval for isolated date", async () => {
    const pending = await localExec("strict").call(dateCommand);
    expect(pending.execution).toMatchObject({ status: "awaiting_approval", targetVersion: "isolated" });
    expect(pending.approval).toBeDefined();
  });

  test.skipIf(!nativeSandbox)("Seatbelt denies private reads, external writes, TCP and fork", async () => {
    const { call } = localExec("autonomous");
    const outside = `/tmp/alcor-denied-${crypto.randomUUID()}`;
    cleanup.push(() => fs.rmSync(outside, { force: true }));
    for (const script of [
      "open('/etc/passwd').read()",
      "import os; os.listdir('/Users')",
      `open('${outside}', 'x').close()`,
      "import socket; socket.socket().connect(('127.0.0.1', 9))",
      "import os; os.fork()",
    ]) {
      const res = await call(["python3", "-I", "-c", script]);
      expect(res.approval).toBeUndefined();
      expect(res.execution.status).toBe("failed");
      expect(JSON.parse(res.execution.errorText!)).toMatchObject({
        environment: "isolated", reason: "nonzero_exit", exitCode: 1, stderr: expect.stringContaining("PermissionError"),
      });
    }
    expect(fs.existsSync(outside)).toBe(false);
  });
});
