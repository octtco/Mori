import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity, IndeterminateSideEffectError, type ToolHandler } from "../../kernel/tool_gateway.ts";
import { getLocalTimeAnchor } from "../model_wire/time.ts";

export interface CalendarEventItem { id: string; calendarName: string; title: string; startIso: string; endIso: string; isAllDay?: boolean; notes?: string; }
export type CalendarEvent = CalendarEventItem;
export interface AgentReminderItem { id: string; listName: string; title: string; dueIso?: string | null; notes?: string; completed: boolean; agentTag: string | null; }

export interface PimBackend {
  readonly backendName: string;
  readonly isRemote?: boolean;
  listUpcomingEvents(daysAhead: number): Promise<CalendarEventItem[]>;
  createCalendarEvent(input: { calendarName?: string; title: string; startIso: string; endIso: string; isAllDay?: boolean; notes?: string }): Promise<CalendarEventItem>;
  listAgentInboxReminders(targetList?: string): Promise<AgentReminderItem[]>;
  upsertAgentInboxReminder(input: { targetList?: string; title: string; dueIso?: string | null; notes?: string; idempotencyKey: string }): Promise<{ item: AgentReminderItem; deduplicated: boolean }>;
  completeAgentInboxReminder(agentTag: string, targetList?: string): Promise<{ updated: boolean }>;
  findAgentInboxByTag(agentTag: string, targetList?: string): Promise<AgentReminderItem | null>;
}

export const AGENT_INBOX_LIST_NAME = "Agent Inbox";
const makeAgentTag = (key: string) => `[PA-KEY:${key.replace(/[^a-zA-Z0-9:_-]/g, "").slice(0, 48)}]`;

/**
 * Normalizes ISO-8601 timestamps, filling in the local timezone offset when the caller omits `Z` / `±HH:MM`
 * (e.g. `"2026-12-20T18:00:00"` -> `"2026-12-20T18:00:00+08:00"`).
 */
export function normalizeLocalIsoTimestamp(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  // Already has explicit timezone (`Z`, `+08:00`, `-0500`, etc.)
  if (/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(trimmed)) return trimmed;
  // Match local date-time like `2026-12-20T18:00`, `2026-12-20T18:00:00`, `2026-12-20 18:00:00.000`
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}(?:\.\d{1,3})?))?$/.exec(trimmed);
  if (!m) return trimmed;
  const datePart = m[1]!;
  const hmPart = m[2]!;
  const secPart = m[3] ?? "00";
  const candidate = `${datePart}T${hmPart}:${secPart}`;
  const dt = new Date(candidate);
  if (!Number.isFinite(dt.getTime())) return trimmed;
  const offsetMin = -dt.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const hh = String(Math.floor(absMin / 60)).padStart(2, "0");
  const mm = String(absMin % 60).padStart(2, "0");
  return `${candidate}${sign}${hh}:${mm}`;
}

export class InMemoryPimBackend implements PimBackend {
  public readonly backendName = "in_memory";
  public events: CalendarEventItem[] = [];
  public reminders: AgentReminderItem[] = [];
  public simulateTimeoutAfterWrite = false;

  public async listUpcomingEvents(daysAhead: number): Promise<CalendarEventItem[]> {
    const now = Date.now(), limit = now + daysAhead * 86_400_000;
    return this.events.filter((e) => {
      const startTs = Date.parse(e.startIso);
      if (!Number.isFinite(startTs)) return false;
      const endTs = Date.parse(e.endIso);
      const effectiveEnd = Number.isFinite(endTs) ? endTs : startTs;
      return effectiveEnd >= now - 3_600_000 && startTs <= limit;
    });
  }

  public async createCalendarEvent(input: { calendarName?: string; title: string; startIso: string; endIso: string; isAllDay?: boolean; notes?: string }): Promise<CalendarEventItem> {
    const calendarName = input.calendarName?.trim() || "Default";
    const item: CalendarEventItem = { id: `evt_${crypto.randomUUID().slice(0, 12)}`, ...input, calendarName };
    this.events.push(item);
    return item;
  }

  public async listAgentInboxReminders(targetList = AGENT_INBOX_LIST_NAME): Promise<AgentReminderItem[]> {
    return this.reminders.filter((r) => r.listName === targetList && !r.completed);
  }

  public async upsertAgentInboxReminder(input: { targetList?: string; title: string; dueIso?: string | null; notes?: string; idempotencyKey: string }) {
    const targetList = input.targetList ?? AGENT_INBOX_LIST_NAME;
    const tag = makeAgentTag(input.idempotencyKey);
    const dup = this.reminders.find((r) => r.listName === targetList && !r.completed && (r.agentTag === tag || r.title.trim().toLowerCase() === input.title.trim().toLowerCase()));
    if (dup) return { item: dup, deduplicated: true };
    const item: AgentReminderItem = {
      id: `rem_${crypto.randomUUID().slice(0, 12)}`, listName: targetList, title: input.title,
      dueIso: input.dueIso ?? null, notes: `${input.notes ? `${input.notes}\n` : ""}${tag}`, completed: false, agentTag: tag,
    };
    this.reminders.push(item);
    if (this.simulateTimeoutAfterWrite) { this.simulateTimeoutAfterWrite = false; throw new IndeterminateSideEffectError("Simulated timeout after external reminder write."); }
    return { item, deduplicated: false };
  }

  public async completeAgentInboxReminder(agentTag: string, targetList = AGENT_INBOX_LIST_NAME) {
    const target = this.reminders.find((r) => r.listName === targetList && r.agentTag === agentTag && !r.completed);
    if (!target) return { updated: false };
    target.completed = true;
    return { updated: true };
  }

  public async findAgentInboxByTag(agentTag: string, targetList = AGENT_INBOX_LIST_NAME) {
    return this.reminders.find((r) => r.listName === targetList && r.agentTag === agentTag) ?? null;
  }
}

export interface PimCommandResult {
  exitCode: number | null;
  signalCode: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type PimCommandRunner = (cmd: string[], options: { timeoutMs: number }) => Promise<PimCommandResult>;

export interface MacOSPimBackendOptions {
  /** Override helper `.app` path (defaults to `~/Library/Application Support/Alcor/AlcorPimHelper.app`). */
  helperAppPath?: string;
  /** Override Swift source path (defaults to bundled `macos_pim_helper.swift`). */
  helperSourcePath?: string;
  /** Disable EventKit helper and force JXA mode (primarily for testing). */
  disableEventKit?: boolean;
  /** Read timeout in ms (defaults to 15000ms for EventKit / 20000ms for JXA fallback). */
  readTimeoutMs?: number;
  /** Write timeout in ms (defaults to 15000ms). */
  writeTimeoutMs?: number;
  /** Optional custom async command runner for deterministic unit testing. */
  commandRunner?: PimCommandRunner;
  /** Optional codesigning identity override (otherwise auto-detects first valid Apple Development identity or falls back to ad-hoc `-`). */
  signIdentity?: string;
}

interface EventKitHelperResponse<T> {
  ok: boolean;
  data?: T;
  error?: string;
  errorCode?: string;
  authStatus?: string;
}

const HELPER_BUNDLE_ID = "com.alcor.personalagent.pimhelper";
const HELPER_EXECUTABLE = "AlcorPimHelper";
const HELPER_INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>${HELPER_EXECUTABLE}</string>
  <key>CFBundleIdentifier</key>
  <string>${HELPER_BUNDLE_ID}</string>
  <key>CFBundleDisplayName</key>
  <string>Alcor 日历助手</string>
  <key>CFBundleName</key>
  <string>Alcor 日历助手</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSCalendarsFullAccessUsageDescription</key>
  <string>Alcor 需要读取和创建您的本机日历日程。</string>
  <key>NSCalendarsUsageDescription</key>
  <string>Alcor 需要读取和创建您的本机日历日程。</string>
  <key>NSRemindersFullAccessUsageDescription</key>
  <string>Alcor 需要管理你指定的个人提醒列表。</string>
  <key>NSRemindersUsageDescription</key>
  <string>Alcor 需要管理你指定的个人提醒列表。</string>
</dict>
</plist>
`;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function terminatePidFromFile(pidFilePath: string): Promise<void> {
  if (!fs.existsSync(pidFilePath)) return;
  let pid = NaN;
  try {
    pid = Number.parseInt(fs.readFileSync(pidFilePath, "utf8").trim(), 10);
  } catch {
    return;
  }
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  for (let i = 0; i < 6; i += 1) {
    if (!isPidAlive(pid)) return;
    await Bun.sleep(50);
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
  await Bun.sleep(50);
}

async function defaultCommandRunner(cmd: string[], options: { timeoutMs: number }): Promise<PimCommandResult> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill("SIGTERM"); } catch { /* process already exited */ }
    forceKillTimer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch { /* process already exited */ }
    }, 250);
  }, Math.max(100, options.timeoutMs));
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      exitCode,
      signalCode: proc.signalCode == null ? null : String(proc.signalCode),
      stdout: stdout.trim(),
      stderr: stderr.trim(),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
  }
}

/**
 * Native macOS Calendar & Reminders (defaults to `Agent Inbox`) adapter:
 * - Primary path: self-contained EventKit `.app` helper (`AlcorPimHelper.app`, `LSUIElement=true`) invoked asynchronously via `/usr/bin/open -W -g -j -n`.
 *   Reads recurring events in ~200ms without launching Calendar.app GUI, owns its own TCC Info.plist identity independent of `bun`/Terminal, and never blocks Bun's event loop.
 * - Fallback path: async JXA (`osascript -l JavaScript`) ONLY when EventKit helper cannot be compiled (e.g. missing `swiftc`).
 * - Read-only timeouts NEVER throw `IndeterminateSideEffectError` (preventing false `unknown_side_effect` locks); only mutating write timeouts do.
 */
export class MacOSPimBackend implements PimBackend {
  public readonly backendName = "macos_eventkit";

  private readonly helperAppPath: string;
  private readonly helperSourcePath: string;
  private readonly disableEventKit: boolean;
  private readonly readTimeoutMs: number;
  private readonly writeTimeoutMs: number;
  private readonly runCmd: PimCommandRunner;
  private readonly signIdentityOverride?: string;
  private helperPreparePromise: Promise<string | null> | null = null;
  private helperUnavailableReason: string | null = null;

  constructor(options: MacOSPimBackendOptions = {}) {
    this.helperAppPath = options.helperAppPath ?? path.join(os.homedir(), "Library", "Application Support", "Alcor", "AlcorPimHelper.app");
    this.helperSourcePath = options.helperSourcePath ?? path.join(import.meta.dir, "macos_pim_helper.swift");
    this.disableEventKit = options.disableEventKit === true;
    this.readTimeoutMs = options.readTimeoutMs ?? 15_000;
    this.writeTimeoutMs = options.writeTimeoutMs ?? 15_000;
    this.runCmd = options.commandRunner ?? defaultCommandRunner;
    this.signIdentityOverride = options.signIdentity ?? (process.env.ASSISTANT_PIM_SIGN_IDENTITY?.trim() || undefined);
  }

  private async detectSignIdentity(): Promise<string> {
    if (this.signIdentityOverride) return this.signIdentityOverride;
    try {
      const res = await this.runCmd(["/usr/bin/security", "find-identity", "-v", "-p", "codesigning"], { timeoutMs: 3000 });
      if (res.exitCode === 0) {
        const match = /"((?:Apple Development|Developer ID Application):[^"]+)"/.exec(res.stdout);
        if (match?.[1]) return match[1];
      }
    } catch { /* fall back to ad-hoc signing */ }
    return "-";
  }

  /** Compiles and signs `AlcorPimHelper.app` lazily once per source revision (keeps CDHash stable for macOS TCC). */
  public async ensureEventKitHelper(): Promise<string | null> {
    if (this.disableEventKit) return null;
    if (this.helperPreparePromise) return this.helperPreparePromise;
    this.helperPreparePromise = (async () => {
      try {
        if (!fs.existsSync(this.helperSourcePath)) {
          this.helperUnavailableReason = `Missing EventKit helper source at ${this.helperSourcePath}`;
          return null;
        }
        const sourceText = fs.readFileSync(this.helperSourcePath, "utf8");
        const sourceHash = createHash("sha256").update(sourceText).update(HELPER_INFO_PLIST).digest("hex");
        const contentsDir = path.join(this.helperAppPath, "Contents");
        const macosDir = path.join(contentsDir, "MacOS");
        const resourcesDir = path.join(contentsDir, "Resources");
        const binPath = path.join(macosDir, HELPER_EXECUTABLE);
        const plistPath = path.join(contentsDir, "Info.plist");
        const hashPath = path.join(resourcesDir, "source.sha256");

        if (fs.existsSync(binPath) && fs.existsSync(plistPath) && fs.existsSync(hashPath)) {
          const existingHash = fs.readFileSync(hashPath, "utf8").trim();
          if (existingHash === sourceHash) return this.helperAppPath;
        }

        fs.mkdirSync(macosDir, { recursive: true, mode: 0o755 });
        fs.mkdirSync(resourcesDir, { recursive: true, mode: 0o755 });
        fs.writeFileSync(plistPath, HELPER_INFO_PLIST, { encoding: "utf8", mode: 0o644 });

        const tmpBin = `${binPath}.${randomUUID().slice(0, 8)}.tmp`;
        const compile = await this.runCmd(
          ["/usr/bin/swiftc", "-O", this.helperSourcePath, "-framework", "EventKit", "-framework", "Foundation", "-o", tmpBin],
          { timeoutMs: 60_000 },
        );
        if (compile.timedOut || compile.exitCode !== 0 || !fs.existsSync(tmpBin)) {
          try { fs.rmSync(tmpBin, { force: true }); } catch { /* ignore cleanup */ }
          this.helperUnavailableReason = `swiftc failed: ${compile.stderr || compile.stdout || `exit ${compile.exitCode}`}`;
          return null;
        }
        fs.renameSync(tmpBin, binPath);
        fs.chmodSync(binPath, 0o755);

        const identity = await this.detectSignIdentity();
        let signed = await this.runCmd(["/usr/bin/codesign", "--force", "--sign", identity, this.helperAppPath], { timeoutMs: 15_000 });
        if (signed.exitCode !== 0 && identity !== "-") {
          signed = await this.runCmd(["/usr/bin/codesign", "--force", "--sign", "-", this.helperAppPath], { timeoutMs: 15_000 });
        }
        if (signed.exitCode !== 0) {
          this.helperUnavailableReason = `codesign failed: ${signed.stderr || signed.stdout}`;
          return null;
        }

        fs.writeFileSync(hashPath, `${sourceHash}\n`, { encoding: "utf8", mode: 0o644 });
        this.helperUnavailableReason = null;
        return this.helperAppPath;
      } catch (err) {
        this.helperUnavailableReason = err instanceof Error ? err.message : String(err);
        return null;
      }
    })();
    const resolved = await this.helperPreparePromise;
    if (!resolved) this.helperPreparePromise = null;
    return resolved;
  }

  private async runEventKit<T>(
    cmd: string,
    opts: { args?: string[]; inputJson?: unknown; sideEffect: boolean; timeoutMs?: number },
  ): Promise<T> {
    const appPath = await this.ensureEventKitHelper();
    if (!appPath) {
      throw new Error(`EVENTKIT_UNAVAILABLE: ${this.helperUnavailableReason ?? "helper unavailable"}`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-pim-"));
    const outPath = path.join(tmpDir, "out.json");
    const pidPath = path.join(tmpDir, "helper.pid");
    const inputPath = opts.inputJson !== undefined ? path.join(tmpDir, "in.json") : null;
    try {
      if (inputPath) {
        fs.writeFileSync(inputPath, JSON.stringify(opts.inputJson), { encoding: "utf8", mode: 0o600 });
      }
      const helperArgs = [
        "--cmd", cmd,
        "--out", outPath,
        "--pid-file", pidPath,
        ...(inputPath ? ["--input", inputPath] : []),
        ...(opts.args ?? []),
      ];
      const timeoutMs = opts.timeoutMs ?? (opts.sideEffect ? this.writeTimeoutMs : this.readTimeoutMs);
      const res = await this.runCmd(["/usr/bin/open", "-W", "-g", "-j", "-n", appPath, "--args", ...helperArgs], { timeoutMs });

      if (res.timedOut || res.signalCode === "SIGTERM") {
        // `/usr/bin/open -W` launches the helper via LaunchServices, so killing `open` alone can leave the helper running;
        // terminate the recorded helper PID before removing `tmpDir`.
        await terminatePidFromFile(pidPath);
        const msg = opts.sideEffect
          ? `macOS EventKit write (${cmd}) timed out after ${timeoutMs}ms (possibly awaiting macOS Calendar/Reminders permission confirmation).`
          : `macOS EventKit read (${cmd}) timed out after ${timeoutMs}ms — 可能正在等待 Mac 桌面弹出「Alcor 日历助手」日历/提醒事项授权确认，请在 Mac「系统设置 → 隐私与安全性 → 日历/提醒事项」中允许「Alcor 日历助手」后重试。`;
        if (opts.sideEffect) throw new IndeterminateSideEffectError(msg);
        throw new Error(msg);
      }

      if (!fs.existsSync(outPath)) {
        const detail = res.stderr || res.stdout || `exit ${res.exitCode}`;
        const msg = `macOS EventKit helper (${cmd}) produced no output: ${detail}`;
        if (opts.sideEffect) throw new IndeterminateSideEffectError(msg);
        throw new Error(msg);
      }

      const parsed = JSON.parse(fs.readFileSync(outPath, "utf8")) as EventKitHelperResponse<T>;
      if (!parsed.ok) {
        throw new Error(parsed.error || `macOS EventKit helper (${cmd}) failed (${parsed.errorCode ?? "unknown"})`);
      }
      return parsed.data as T;
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore temp cleanup */ }
    }
  }

  private async runJxa<T>(script: string, args: string[] = [], opts: { sideEffect: boolean; timeoutMs?: number }): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? (opts.sideEffect ? this.writeTimeoutMs : Math.max(this.readTimeoutMs, 20_000));
    const res = await this.runCmd(["osascript", "-l", "JavaScript", "-e", script, ...args], { timeoutMs });
    if (res.timedOut || res.signalCode === "SIGTERM" || res.stderr.includes("timed out")) {
      const msg = opts.sideEffect
        ? `macOS JXA write timed out after ${timeoutMs}ms: ${res.stderr}`
        : `macOS JXA read timed out after ${timeoutMs}ms（可能正在等待 macOS 自动化权限弹窗或日历响应缓慢）: ${res.stderr}`;
      if (opts.sideEffect) throw new IndeterminateSideEffectError(msg);
      throw new Error(msg);
    }
    if (res.exitCode !== 0) {
      throw new Error(`macOS JXA failed (exit ${res.exitCode}): ${res.stderr || "unknown error"}`);
    }
    return (res.stdout ? JSON.parse(res.stdout) : null) as T;
  }

  private async withEventKitOrJxaFallback<T>(
    ekFn: () => Promise<T>,
    jxaFn: () => Promise<T>,
  ): Promise<T> {
    if (this.disableEventKit) return jxaFn();
    try {
      return await ekFn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("EVENTKIT_UNAVAILABLE:")) {
        return jxaFn();
      }
      throw err;
    }
  }

  public async listUpcomingEvents(daysAhead: number): Promise<CalendarEventItem[]> {
    const days = Math.min(Math.max(1, Math.floor(daysAhead) || 7), 30);
    return this.withEventKitOrJxaFallback(
      () => this.runEventKit<CalendarEventItem[]>("list_events", { args: ["--days", String(days)], sideEffect: false }),
      () => {
        const script = `function run(a){const d=Math.min(Math.max(1,Number(a[0])||7),30),app=Application("Calendar"),now=new Date(),end=new Date(now.getTime()+d*86400000),pad=n=>String(n).padStart(2,"0"),fmt=dt=>{const o=-dt.getTimezoneOffset(),s=o>=0?"+":"-",m=Math.abs(o);return dt.getFullYear()+"-"+pad(dt.getMonth()+1)+"-"+pad(dt.getDate())+"T"+pad(dt.getHours())+":"+pad(dt.getMinutes())+":"+pad(dt.getSeconds())+s+pad(Math.floor(m/60))+":"+pad(m%60);},out=[];for(const c of app.calendars()){const n=c.name();for(const e of c.events.whose({_and:[{endDate:{_greaterThanEquals:now}},{startDate:{_lessThanEquals:end}}]})()){out.push({id:String(e.uid()),calendarName:n,title:String(e.summary()||""),startIso:fmt(e.startDate()),endIso:fmt(e.endDate()),isAllDay:typeof e.alldayEvent==="function"?Boolean(e.alldayEvent()):false,notes:e.description()?String(e.description()).slice(0,300):""});}}return JSON.stringify(out.slice(0,60));}`;
        return this.runJxa<CalendarEventItem[]>(script, [String(days)], { sideEffect: false });
      },
    );
  }

  public async createCalendarEvent(input: { calendarName?: string; title: string; startIso: string; endIso: string; isAllDay?: boolean; notes?: string }): Promise<CalendarEventItem> {
    const normalized = {
      ...input,
      calendarName: input.calendarName?.trim() || undefined,
      startIso: normalizeLocalIsoTimestamp(input.startIso),
      endIso: normalizeLocalIsoTimestamp(input.endIso),
    };
    return this.withEventKitOrJxaFallback(
      () => this.runEventKit<CalendarEventItem>("create_event", { inputJson: normalized, sideEffect: true }),
      () => {
        const script = `function run(a){const p=JSON.parse(a[0]),app=Application("Calendar"),req=(p.calendarName||"").trim(),useDef=!req||req.toLowerCase()==="default"||req==="默认";let c=null;if(useDef){c=app.calendars()[0];}else{const cs=app.calendars.whose({name:req})();if(cs.length>1)throw new Error("Ambiguous calendar");c=cs.length?cs[0]:null;if(!c){const avail=app.calendars().map(x=>x.name()).join(", ");throw new Error("Calendar '"+req+"' not found. Available calendars: "+avail);}}if(!c)throw new Error("No macOS calendar available");const ev=app.Event({summary:p.title,startDate:new Date(p.startIso),endDate:new Date(p.endIso),alldayEvent:Boolean(p.isAllDay),description:p.notes||""});c.events.push(ev);return JSON.stringify({id:String(ev.uid()),calendarName:c.name(),title:p.title,startIso:p.startIso,endIso:p.endIso,isAllDay:typeof ev.alldayEvent==="function"?Boolean(ev.alldayEvent()):Boolean(p.isAllDay),notes:p.notes||""});}`;
        return this.runJxa<CalendarEventItem>(script, [JSON.stringify(normalized)], { sideEffect: true });
      },
    );
  }

  public async listAgentInboxReminders(targetList = AGENT_INBOX_LIST_NAME): Promise<AgentReminderItem[]> {
    return this.withEventKitOrJxaFallback(
      () => this.runEventKit<AgentReminderItem[]>("list_reminders", { args: ["--list", targetList], sideEffect: false }),
      () => {
        const script = `function run(a){const ln=a[0],app=Application("Reminders"),ls=app.lists.whose({name:ln})();if(ls.length>1)throw new Error("Ambiguous reminder list");if(!ls.length)return "[]";return JSON.stringify(ls[0].reminders.whose({completed:false})().map(r=>{const b=r.body()?String(r.body()):"",m=/\\[PA-KEY:[^\\]]+\\]/.exec(b);return{id:String(r.id()),listName:ln,title:String(r.name()||""),dueIso:r.dueDate()?r.dueDate().toISOString():null,notes:b,completed:Boolean(r.completed()),agentTag:m?m[0]:null};}).slice(0,100));}`;
        return this.runJxa<AgentReminderItem[]>(script, [targetList], { sideEffect: false });
      },
    );
  }

  public async upsertAgentInboxReminder(input: { targetList?: string; title: string; dueIso?: string | null; notes?: string; idempotencyKey: string }) {
    const targetList = input.targetList ?? AGENT_INBOX_LIST_NAME;
    const tag = makeAgentTag(input.idempotencyKey);
    const body = `${input.notes ? `${input.notes}\n` : ""}${tag}`;
    const dueIso = input.dueIso ? normalizeLocalIsoTimestamp(input.dueIso) : null;
    return this.withEventKitOrJxaFallback(
      () => this.runEventKit<{ item: AgentReminderItem; deduplicated: boolean }>("upsert_reminder", {
        args: ["--list", targetList],
        inputJson: { title: input.title, dueIso, notes: input.notes ?? null, body, tag },
        sideEffect: true,
      }),
      async () => {
        const dup = (await this.listAgentInboxReminders(targetList)).find((r) => r.agentTag === tag || r.title.trim().toLowerCase() === input.title.trim().toLowerCase());
        if (dup) return { item: dup, deduplicated: true };
        const script = `function run(a){const ln=a[0],p=JSON.parse(a[1]),app=Application("Reminders"),ls=app.lists.whose({name:ln})();if(ls.length>1)throw new Error("Ambiguous reminder list");let t=ls.length?ls[0]:null;if(!t){t=app.List({name:ln});app.lists.push(t);}const props={name:p.title,body:p.body};if(p.dueIso)props.dueDate=new Date(p.dueIso);const rem=app.Reminder(props);t.reminders.push(rem);return JSON.stringify({id:String(rem.id()),listName:ln,title:p.title,dueIso:p.dueIso||null,notes:p.body,completed:false,agentTag:p.tag});}`;
        return { item: await this.runJxa<AgentReminderItem>(script, [targetList, JSON.stringify({ title: input.title, dueIso, body, tag })], { sideEffect: true }), deduplicated: false };
      },
    );
  }

  public async completeAgentInboxReminder(agentTag: string, targetList = AGENT_INBOX_LIST_NAME) {
    return this.withEventKitOrJxaFallback(
      () => this.runEventKit<{ updated: boolean }>("complete_reminder", { args: ["--list", targetList, "--tag", agentTag], sideEffect: true }),
      () => {
        const script = `function run(a){const app=Application("Reminders"),ls=app.lists.whose({name:a[0]})();if(ls.length>1)throw new Error("Ambiguous reminder list");if(!ls.length)return '{"updated":false}';for(const r of ls[0].reminders.whose({completed:false})()){if((r.body()?String(r.body()):"").indexOf(a[1])>=0){r.completed=true;return '{"updated":true}';}}return '{"updated":false}';}`;
        return this.runJxa<{ updated: boolean }>(script, [targetList, agentTag], { sideEffect: true });
      },
    );
  }

  public async findAgentInboxByTag(agentTag: string, targetList = AGENT_INBOX_LIST_NAME) {
    return (await this.listAgentInboxReminders(targetList)).find((r) => r.agentTag === agentTag) ?? null;
  }
}

function assertRemotePimAllowed(
  backend: PimBackend,
  ctx: { channelDataScope?: string; contextDataClass?: string },
  mutatingTexts?: ReadonlyArray<string | null | undefined>,
): void {
  if (backend.isRemote !== true) return;
  if (ctx.channelDataScope === "public_only") {
    throw new Error("public_only 作用域下禁止调用远程 Mac PIM 工具。");
  }
  if (ctx.contextDataClass === "restricted") {
    throw new Error("受限会话数据（restricted）禁止未经显式授权通过远程 Mac PIM 跨设备发送（V05）。");
  }
  if (mutatingTexts && mutatingTexts.length > 0) {
    const clean = mutatingTexts.filter((t): t is string => typeof t === "string" && t.length > 0);
    if (clean.length > 0 && (detectInlineSecretPattern(clean) || classifyLocalSensitivity(clean.join("\n")).level === "secret")) {
      throw new Error("检测到疑似密钥或凭证，禁止通过远程 Mac PIM 跨设备发送（V05）。");
    }
  }
}

export function createPimTools(backend: PimBackend): ToolHandler[] {
  return [
    {
      descriptor: {
        name: "calendar_list_events", description: "只读查看未来 N 天内的本机日历日程（免审批），附当前本机日期、星期与时区。",
        parameters: { type: "object", properties: { daysAhead: { type: "integer", minimum: 1, maximum: 30 } }, additionalProperties: false },
        defaultPermission: "auto_allow", sideEffect: false, egressTarget: "local", resultDataClass: "personal",
      },
      async execute(args, ctx) {
        assertRemotePimAllowed(backend, ctx);
        const days = typeof args.daysAhead === "number" ? args.daysAhead : 7;
        const events = (await backend.listUpcomingEvents(days)).map((ev) => ({
          ...ev,
          ...(typeof ev.isAllDay === "boolean" ? { isAllDay: ev.isAllDay } : {}),
        }));
        const { nowIso, today, weekday, timeZone } = getLocalTimeAnchor(new Date());
        return { output: { backend: backend.backendName, daysAhead: days, nowIso, today, weekday, timeZone, events }, dataClass: "personal" };
      },
    },
    {
      descriptor: {
        name: "reminder_agent_inbox",
        description: "在指定个人列表（默认 Agent Inbox）中列出、新增（可不设截止时间，自动去重）或完成由助理创建的提醒（范围授权）。",
        parameters: {
          type: "object",
          properties: { action: { type: "string", enum: ["list", "add", "complete"] }, title: { type: "string", minLength: 1, maxLength: 160 }, dueIso: { type: "string" }, notes: { type: "string", maxLength: 600 }, agentTag: { type: "string" }, targetList: { type: "string", minLength: 1, maxLength: 80 } },
          required: ["action"], additionalProperties: false,
        },
        defaultPermission: "scoped", sideEffect: true, egressTarget: "local", resultDataClass: "personal",
      },
      async execute(args, ctx) {
        const action = String(args.action);
        const targetList = String(args.targetList ?? AGENT_INBOX_LIST_NAME).trim();
        if (!targetList || /^--|[\x00-\x1f]/.test(targetList)) throw new Error("无效提醒列表名。");
        assertRemotePimAllowed(backend, ctx, [targetList]);
        if (action === "list") return { output: { listName: targetList, items: await backend.listAgentInboxReminders(targetList) }, dataClass: "personal" };
        if (action === "add") {
          if (typeof args.title !== "string" || !args.title.trim()) throw new Error("`title` is required when action is 'add'.");
          const trimmedTitle = args.title.trim();
          const notes = typeof args.notes === "string" ? args.notes : undefined;
          assertRemotePimAllowed(backend, ctx, [trimmedTitle, notes]);
          const dueIso = typeof args.dueIso === "string" && args.dueIso.trim() ? normalizeLocalIsoTimestamp(args.dueIso) : null;
          if (dueIso && !(Date.parse(dueIso) > Date.now())) throw new Error("请选择有效的未来提醒时间。");
          const output = await backend.upsertAgentInboxReminder({ targetList, title: trimmedTitle, dueIso, notes, idempotencyKey: ctx.idempotencyKey });
          if (output.item.listName !== targetList) throw new IndeterminateSideEffectError("提醒写入列表与请求不一致，请核实。");
          return { output, dataClass: "personal" };
        }
        if (action === "complete") {
          if (typeof args.agentTag !== "string" || !/^\[PA-KEY:[a-zA-Z0-9:_-]{1,48}\]$/.test(args.agentTag)) throw new Error("Only agent-created reminders with valid `[PA-KEY:...]` tag can be auto-completed.");
          return { output: await backend.completeAgentInboxReminder(args.agentTag, targetList), dataClass: "personal" };
        }
        throw new Error(`Unsupported reminder action: ${action}`);
      },
      async verify(args, idempotencyKey) {
        if (args.action !== "add") return { outcome: "unknown", detail: "Auto-verification only applies to add operations." };
        const targetList = String(args.targetList ?? AGENT_INBOX_LIST_NAME).trim();
        const tag = makeAgentTag(idempotencyKey), found = await backend.findAgentInboxByTag(tag, targetList);
        if (found && found.listName !== targetList) return { outcome: "unknown", detail: "提醒目标列表不一致。" };
        return found
          ? { outcome: "completed", result: { item: found, verifiedByIdempotencyTag: tag }, detail: `Confirmed reminder already exists in ${targetList}.` }
          : { outcome: "failed", detail: `No reminder with tag ${tag} found in ${targetList}.` };
      },
    },
    {
      descriptor: {
        name: "calendar_create_event", description: "在用户本机日历中创建新日程。默认日历和共享日历每次写入都需确认。",
        parameters: { type: "object", properties: { calendarName: { type: "string", minLength: 1, maxLength: 80, description: "可选目标日历名；省略或填\"默认\"/\"default\"则写入系统默认日历；显式指定不存在的日历名会报错并返回可用列表。" }, title: { type: "string", minLength: 1, maxLength: 160 }, startIso: { type: "string", minLength: 10, description: "ISO-8601 开始时间（推荐带时区偏移如 2026-12-20T18:00:00+08:00，无时区按本机时区解析）。" }, endIso: { type: "string", minLength: 10, description: "ISO-8601 结束时间（推荐带时区偏移如 2026-12-20T19:00:00+08:00，无时区按本机时区解析）。" }, isAllDay: { type: "boolean", description: "可选：是否为全天事件（默认 false）。" }, notes: { type: "string", maxLength: 600 } }, required: ["title", "startIso", "endIso"], additionalProperties: false },
        defaultPermission: "scoped", sideEffect: true, egressTarget: "local", resultDataClass: "personal",
      },
      async execute(args, ctx) {
        const calendarName = typeof args.calendarName === "string" ? args.calendarName : undefined;
        const title = String(args.title);
        const notes = typeof args.notes === "string" ? args.notes : undefined;
        const isAllDay = typeof args.isAllDay === "boolean" ? args.isAllDay : undefined;
        assertRemotePimAllowed(backend, ctx, [title, notes, calendarName]);
        return { output: await backend.createCalendarEvent({ calendarName, title, startIso: normalizeLocalIsoTimestamp(String(args.startIso)), endIso: normalizeLocalIsoTimestamp(String(args.endIso)), ...(isAllDay !== undefined ? { isAllDay } : {}), notes }), dataClass: "personal" };
      },
    },
  ];
}
