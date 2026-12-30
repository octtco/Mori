import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { AssistantRuntime } from "../core/turn_loop.ts";
import { newSpanId, newTraceId, runWithTraceContext } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import type { WorkSessionManager } from "./work_sessions.ts";

export type RoutineSchedule =
  | { kind: "daily"; time: string }
  | { kind: "weekly"; weekday: number; time: string }
  | { kind: "interval"; everyMinutes: number };

export interface RoutineRecord {
  id: string; title: string; goal: string; enabled: boolean; schedule: RoutineSchedule; dataClass: "public" | "personal";
  lastRunKey: string | null; lastRunAt: string | null; lastWorkSessionId: string | null;
  lastStatus: "idle" | "triggered" | "skipped" | "failed"; lastError: string | null;
  createdAt: string; updatedAt: string;
}
type RoutineFields = Pick<RoutineRecord, "title" | "goal" | "enabled" | "schedule" | "dataClass">;
type RoutineInput = Pick<RoutineFields, "title" | "goal" | "schedule"> & Partial<RoutineFields>;

function validateSchedule(schedule: RoutineSchedule): RoutineSchedule {
  if (schedule?.kind === "interval") {
    const { everyMinutes } = schedule;
    if (Number.isInteger(everyMinutes) && everyMinutes >= 15 && everyMinutes <= 10080) return { kind: "interval", everyMinutes };
    throw new Error("间隔须为 15–10080 分钟的整数。");
  }
  if (schedule?.kind !== "daily" && schedule?.kind !== "weekly") throw new Error("无效的定时任务类型。");
  const { kind, time } = schedule;
  if (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("时间须为 HH:MM。");
  if (kind === "daily") return { kind, time };
  const { weekday } = schedule;
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new Error("星期须为 0–6 的整数。");
  return { kind, weekday, time };
}

function validate(input: RoutineInput): RoutineFields {
  const { enabled = false, dataClass = "personal" } = input;
  if (typeof enabled !== "boolean") throw new Error("无效的启用状态。");
  if (dataClass !== "public" && dataClass !== "personal") throw new Error("定时任务仅支持 public 或 personal。");
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  if (!title || title.length > 80) throw new Error("标题须为 1–80 字。");
  if (!goal || goal.length > 2000) throw new Error("目标须为 1–2000 字。");
  return { title, goal, enabled, dataClass, schedule: validateSchedule(input.schedule) };
}

const pad = (n: number) => String(n).padStart(2, "0");
export function computeRunKey(schedule: RoutineSchedule, date: Date): string | null {
  if (schedule.kind === "interval") return `int:${Math.floor(date.getTime() / (schedule.everyMinutes * 60_000))}`;
  if (schedule.kind === "weekly" && date.getDay() !== schedule.weekday) return null;
  if (`${pad(date.getHours())}:${pad(date.getMinutes())}` < schedule.time) return null;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Calendar schedules follow the host clock. Intervals are elapsed time, even across DST.
export function computeNextRuns(schedule: RoutineSchedule, from = new Date(), count = 3): string[] {
  if (!Number.isFinite(+from)) throw new RangeError("Invalid start date");
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("Invalid run count");
  if (schedule.kind === "interval") {
    const period = schedule.everyMinutes * 60_000;
    return Array.from({ length: count }, (_, i) => new Date(+from + (i + 1) * period).toISOString());
  }
  const hour = Number(schedule.time.slice(0, 2));
  const minute = Number(schedule.time.slice(3));
  const stride = schedule.kind === "weekly" ? 7 : 1;
  let day = from.getDate();
  if (schedule.kind === "weekly") day += (schedule.weekday - from.getDay() + 7) % 7;
  const runs: string[] = [];
  while (runs.length < count) {
    const next = new Date(from.getFullYear(), from.getMonth(), day, hour, minute);
    if (!Number.isFinite(+next)) throw new RangeError("Run date out of range");
    if (next > from && next.toISOString() !== runs.at(-1)) runs.push(next.toISOString());
    day += stride;
  }
  return runs;
}

export class RoutineManager {
  private readonly file: string;
  private readonly now: () => Date;
  private records: RoutineRecord[] = [];
  private readonly skipped = new Map<string, string>();
  private inTick = false;

  constructor(private readonly deps: {
    dataDir: string; db: KernelDatabase; workSessions: Pick<WorkSessionManager, "spawnWorkSession">;
    runtime: Pick<AssistantRuntime, "emit">; traceStore?: TraceStore; now?: () => Date;
  }) {
    this.now = deps.now ?? (() => new Date());
    this.file = path.join(deps.dataDir, "routines.json");
    if (fs.existsSync(this.file)) {
      const records: RoutineRecord[] = JSON.parse(fs.readFileSync(this.file, "utf8"));
      let migrated = false;
      this.records = records.map((r) => {
        if (r.id === "rtn_morning_brief" && typeof r.goal === "string" && r.goal.includes("reminders_list_agent_inbox()")) {
          migrated = true;
          const fixedGoal = r.goal.replaceAll("reminders_list_agent_inbox()", 'reminder_agent_inbox(action="list")');
          return { ...r, ...validate({ ...r, goal: fixedGoal }) };
        }
        return { ...r, ...validate(r) };
      });
      if (migrated) this.save(this.records);
    } else {
      fs.mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });
      this.save([this.makeRecord("rtn_morning_brief", {
        title: "每日晨间简报", enabled: false, schedule: { kind: "daily", time: "08:30" }, dataClass: "personal",
        goal: "先调用 calendar_list_events(daysAhead=2) 和 reminder_agent_inbox(action=\"list\") 核实今日与明日的真实日程与待办，再基于工具返回的真实结果整理简洁的每日晨间简报。若工具调用失败或无权限，必须如实说明无法核实，严禁编造或声称 0 项。",
      })]);
    }
  }

  private makeRecord(id: string, input: RoutineInput): RoutineRecord {
    const now = this.now().toISOString();
    return { id, ...validate(input), lastRunKey: null, lastRunAt: null, lastWorkSessionId: null,
      lastStatus: "idle", lastError: null, createdAt: now, updatedAt: now };
  }

  private save(records: RoutineRecord[]) {
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(records, null, 2), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, this.file);
      this.records = records;
    } finally { fs.rmSync(tmp, { force: true }); }
  }

  private replace(record: RoutineRecord) {
    this.save(this.records.map((r) => r.id === record.id ? record : r));
    return structuredClone(record);
  }

  public reloadFromDisk(): void {
    this.skipped.clear();
    if (fs.existsSync(this.file)) {
      const records: RoutineRecord[] = JSON.parse(fs.readFileSync(this.file, "utf8"));
      this.records = records.map((r) => ({ ...r, ...validate(r) }));
    } else {
      this.records = [];
    }
  }

  public listRoutines(): RoutineRecord[] { return structuredClone(this.records); }
  public listWithPreview() {
    const now = this.now();
    const serverTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const routines = this.listRoutines().map((record) => {
      let anchor = now;
      if (record.schedule.kind === "interval" && record.lastRunAt) {
        const previous = new Date(record.lastRunAt);
        if (+previous + record.schedule.everyMinutes * 60_000 > +now) anchor = previous;
      }
      const nextRuns = record.enabled ? computeNextRuns(record.schedule, anchor) : [];
      return { ...record, nextRuns, nextRunAt: nextRuns[0] ?? null, serverTimeZone };
    });
    return { routines, serverTimeZone };
  }

  public getRoutine(id: string): RoutineRecord {
    const record = this.records.find((r) => r.id === id);
    if (!record) throw new Error("定时任务不存在。");
    return structuredClone(record);
  }

  public createRoutine(input: RoutineInput): RoutineRecord {
    const record = this.makeRecord(`rtn_${randomUUID()}`, input);
    this.save([...this.records, record]);
    return structuredClone(record);
  }

  public updateRoutine(id: string, patch: Partial<RoutineFields>): RoutineRecord {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("无效的定时任务设置。");
    const record = this.getRoutine(id);
    return this.replace({ ...record, ...validate({ ...record, ...patch }), updatedAt: this.now().toISOString() });
  }

  public deleteRoutine(id: string): boolean {
    const next = this.records.filter((r) => r.id !== id);
    if (next.length === this.records.length) return false;
    this.save(next);
    this.skipped.delete(id);
    return true;
  }

  public computeRunKey(schedule: RoutineSchedule, date: Date, lastRunAt: string | null = null): string | null {
    if (schedule.kind === "interval" && lastRunAt && date.getTime() - Date.parse(lastRunAt) < schedule.everyMinutes * 60_000) return null;
    return computeRunKey(schedule, date);
  }

  private blocked(r: RoutineRecord): string | null {
    const { db } = this.deps;
    if (db.getState("restore_paused") === "true") return "数据库恢复后已暂停后台任务。";
    if (db.getState("pause_all_background") === "true") return "全局后台任务已暂停。";
    if (r.lastWorkSessionId && db.getSession(r.lastWorkSessionId)?.status === "active") return "上一次任务仍在运行。";
    return null;
  }

  public async tick(now = this.now()): Promise<void> {
    if (this.inTick) return;
    this.inTick = true;
    try {
      for (const r of this.records) {
        if (!r.enabled) continue;
        const runKey = this.computeRunKey(r.schedule, now, r.lastRunAt);
        if (!runKey || runKey === r.lastRunKey) continue;
        const reason = this.blocked(r);
        if (reason) {
          if (this.skipped.get(r.id) === runKey) continue;
          this.replace({ ...r, lastStatus: "skipped", lastError: reason, updatedAt: now.toISOString() });
          this.deps.db.appendAuditEvent({ eventType: "routine.skipped", actor: "system", payload: { routineId: r.id, runKey, reason } });
          this.skipped.set(r.id, runKey);
          continue;
        }
        try { this.trigger(r, now, runKey, "schedule"); }
        catch { /* trigger records the failure; continue with other due routines. */ }
      }
    } finally { this.inTick = false; }
  }

  public async runNow(id: string, now = this.now()) {
    const r = this.getRoutine(id);
    const reason = this.blocked(r);
    if (reason) throw new Error(reason);
    return this.trigger(r, now, this.computeRunKey(r.schedule, now, r.lastRunAt), "manual");
  }

  private trigger(r: RoutineRecord, now: Date, runKey: string | null, trigger: "schedule" | "manual") {
    const { db, workSessions, runtime, traceStore } = this.deps;
    const stamp = now.toISOString();
    const payload = { routineId: r.id, title: r.title, runKey, trigger };
    const traceId = newTraceId();
    const spanId = newSpanId();
    traceStore?.startRun({ traceId, rootKind: "routine_run", startedAt: stamp });
    traceStore?.startSpan({
      spanId, traceId, kind: "routine", name: `routine.${trigger}`, status: "running", startedAt: stamp,
      summary: { routineId: r.id, runKey, trigger },
    });
    return runWithTraceContext({ traceId, spanId, rootKind: "routine_run" }, () => {
      // Claim the slot durably before spawning; never replay an uncertain launch after restart.
      let claimed: RoutineRecord = { ...r, lastRunKey: runKey ?? r.lastRunKey, lastRunAt: stamp,
        lastStatus: "triggered", lastError: null, updatedAt: stamp };
      try {
        this.replace(claimed);
        const { workSession, completion } = workSessions.spawnWorkSession({
          sourceKind: "routine", parentSessionId: db.getOrCreatePrimaryBotSession().id, title: r.title, goal: r.goal, dataClass: r.dataClass, fromCompanionTool: true,
        });
        claimed = { ...claimed, lastWorkSessionId: workSession.id };
        const routine = this.replace(claimed);
        db.appendAuditEvent({ eventType: "routine.triggered", actor: "system", dataClass: r.dataClass, payload: { ...payload, workSessionId: workSession.id } });
        runtime.emit({ type: "system.status", status: { routineId: r.id, workSessionId: workSession.id } });
        traceStore?.addRef(traceId, spanId, "task", workSession.id);

        // Defer routine_run trace closure until the spawned async work session actually settles,
        // so paused/failed/cancelled work sessions never leave a misleading status="ok" trace.
        const finalizeRoutineTrace = (
          outcomeStatus: "ok" | "error" | "aborted",
          summaryPatch: Record<string, unknown>,
          errorCode?: string | null,
          errorClass?: string | null,
        ) => {
          try {
            traceStore?.finishSpan({
              spanId,
              traceId,
              status: outcomeStatus,
              errorCode: errorCode ?? null,
              errorClass: errorClass ?? null,
              summaryPatch: { workSessionId: workSession.id, ...summaryPatch },
            });
            traceStore?.finishRun(traceId, outcomeStatus);
          } catch (traceErr) {
            void traceErr;
          }
        };

        void Promise.resolve(completion).then(
          () => {
            let finalWorkStatus: string | null = null;
            let attemptStatus: string | null = null;
            let attemptError: string | null = null;
            try {
              finalWorkStatus = db.getSession(workSession.id)?.status ?? null;
              const latestAttempt = db.listWorkAttempts(workSession.id, 1)[0];
              attemptStatus = latestAttempt?.status ?? null;
              attemptError = latestAttempt?.errorText ?? null;
            } catch (dbErr) {
              void dbErr;
            }
            if (finalWorkStatus === "cancelled" || attemptStatus === "cancelled") {
              finalizeRoutineTrace("aborted", { finalWorkStatus: finalWorkStatus ?? "cancelled" }, "routine_work_cancelled");
            } else if (finalWorkStatus === "paused" || attemptStatus === "failed" || Boolean(attemptError)) {
              finalizeRoutineTrace(
                "error",
                {
                  finalWorkStatus: finalWorkStatus ?? attemptStatus ?? "failed",
                  ...(attemptError ? { error: attemptError.slice(0, 300) } : {}),
                },
                finalWorkStatus === "paused" ? "routine_work_paused" : "routine_work_failed",
              );
            } else {
              finalizeRoutineTrace("ok", { finalWorkStatus: finalWorkStatus ?? "completed" });
            }
          },
          (err) => {
            const errMsg = err instanceof Error ? err.message : String(err);
            finalizeRoutineTrace(
              "error",
              { finalWorkStatus: "failed", error: errMsg.slice(0, 300) },
              "routine_work_exception",
              err instanceof Error ? err.name : "Error",
            );
          },
        );

        return { routine, workSession };
      } catch (error) {
        const lastError = error instanceof Error ? error.message : String(error);
        db.appendAuditEvent({ eventType: "routine.failed", actor: "system", dataClass: r.dataClass, payload: { ...payload, error: lastError } });
        this.replace({ ...claimed, lastStatus: "failed", lastError });
        traceStore?.finishSpan({ spanId, traceId, status: "error", errorCode: "routine_failed", errorClass: error instanceof Error ? error.name : "Error", summaryPatch: { error: lastError.slice(0, 300) } });
        traceStore?.finishRun(traceId, "error");
        throw error;
      }
    });
  }
}
