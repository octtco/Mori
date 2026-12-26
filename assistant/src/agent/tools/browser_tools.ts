import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { assertSafeExternalUrl, IndeterminateSideEffectError, isPrivateOrLocalIp, type SsrfCheckOptions, type ToolHandler } from "../../kernel/tool_gateway.ts";
import type { KernelDatabase } from "../../kernel/db.ts";
import { TOOL_OUTPUT_SPILL_THRESHOLD_CHARS } from "../core/tool_executor.ts";
import { scopeResult, toolTaskContext, type PermissionPolicyManager, type TrustProfile } from "../core/permission_policy.ts";
import { BrowserContinuations, browserDecision } from "./browser_continuation.ts";
import { EGO_SCRIPT } from "./ego_script.ts";
import { detectImageMime } from "../core/context_builder.ts";
import type {
  BrowserActRequest, BrowserActResult, BrowserAdapter, BrowserAdapterStatus, BrowserHandOffRequest,
  BrowserHandOffResult, BrowserReadRequest, BrowserReadResult, BrowserTabInfo,
} from "../extensions/types.ts";
import { stripInjectedInstructions } from "./web_tools.ts";
import type { ReversibleWorkspace } from "./workspace.ts";

interface ProcessResult { exitCode: number; stdout: string; stderr?: string; signalCode?: string | number | null; timedOut?: boolean; }
interface SpaceBinding { name: string; spaceId?: number; pageLabel?: string; }
export interface EgoLiteBrowserOptions {
  state?: Pick<KernelDatabase, "getState" | "setState" | "deleteState">;
  executablePath?: string; env?: Record<string, string | undefined>;
  runScript?: (script: string, timeoutMs: number, bin: string) => Promise<ProcessResult>;
  runVersion?: (bin: string) => Promise<ProcessResult>;
  focusApp?: () => void;
}

const SENTINEL = "__PA_BROWSER_JSON__:";
const safeJson = (value: unknown) => JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
const mutating = new Set(["click", "fill", "press", "select", "scroll"]);
const uncertain = /timed?[_ ]?out|超时|SIG(?:TERM|KILL)|EGO_DEADLINE|EGO_PAGE_UNRESPONSIVE/i;

export class EgoLiteBrowserAdapter implements BrowserAdapter {
  readonly name = "ego_lite";
  private readonly sessionSpaces = new Map<string, SpaceBinding>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly processes = new Set<Bun.Subprocess>();
  private disposed = false;

  constructor(private readonly options: EgoLiteBrowserOptions = {}) {}

  private binary() {
    const fallback = path.join(os.homedir(), ".local", "bin", "ego-browser");
    return this.options.executablePath || (this.options.env ?? process.env).EGO_BROWSER_BIN || Bun.which("ego-browser")
      || (fs.existsSync(fallback) ? fallback : null);
  }

  async checkStatus(): Promise<BrowserAdapterStatus> {
    const unavailable = (detail: string) => ({ adapter: this.name, available: false, detail });
    try {
      if (this.disposed) return unavailable("浏览器适配器已关闭。");
      const bin = this.binary();
      if (!bin && !this.options.runVersion) return unavailable("未检测到 ego-browser");
      const result = this.options.runVersion ? await this.options.runVersion(bin ?? "ego-browser") : await this.runNodeScript(bin!, 3000);
      if (result.exitCode !== 0 || result.timedOut || result.signalCode) return unavailable("ego-browser 版本检测失败或超时");
      // The installed macOS CLI prints --version on stderr, even on success.
      const version = [result.stdout, result.stderr ?? ""].join("\n").split(/\r?\n/).map(s => s.trim())
        .find(s => s && !s.startsWith("[ego-browser:notice]"));
      return { adapter: this.name, available: true, version, detail: "Ego Lite 可用" };
    } catch { return unavailable("未检测到可执行的 ego-browser"); }
  }

  private async runNodeScript(bin: string, timeoutMs: number, script?: string): Promise<ProcessResult> {
    const proc = Bun.spawn([bin, script === undefined ? "--version" : "nodejs"], {
      stdin: script === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe",
    });
    this.processes.add(proc);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, timeoutMs);
    try {
      const stdout = new Response(proc.stdout).text(), stderr = new Response(proc.stderr).text();
      if (script !== undefined && proc.stdin) {
        try {
          proc.stdin.write(script);
          await proc.stdin.end();
        } catch { /* Child may have exited before stdin finished; collect exitCode/stderr below. */ }
      }
      const [exitCode, out, err] = await Promise.all([proc.exited, stdout, stderr]);
      return { exitCode, stdout: out, stderr: err, signalCode: proc.signalCode, timedOut };
    } finally {
      clearTimeout(timer);
      if (proc.exitCode === null && !proc.signalCode) proc.kill();
      this.processes.delete(proc);
    }
  }

  dispose() {
    this.disposed = true;
    for (const proc of this.processes) proc.kill();
    this.sessionSpaces.clear();
  }

  read(request: BrowserReadRequest): Promise<BrowserReadResult> { return this.invoke(request); }
  act(request: BrowserActRequest): Promise<BrowserActResult> { return this.invoke(request); }
  async handOff(request: BrowserHandOffRequest): Promise<BrowserHandOffResult> {
    const result = await this.invoke<BrowserHandOffResult>({ ...request, action: "hand_off" });
    if (result.handedOff) this.focusBrowserApp();
    return result;
  }

  private focusBrowserApp(): void {
    try {
      if (this.options.focusApp) {
        this.options.focusApp();
        return;
      }
      if (process.platform !== "darwin" || this.options.runScript) return;
      // Best-effort bring ego lite to foreground on macOS without triggering AppleEvents TCC prompts or blocking.
      const proc = Bun.spawn(["open", "-b", "com.citrolabs.ego.lite"], {
        stdin: "ignore", stdout: "ignore", stderr: "ignore",
      });
      proc.unref();
    } catch { /* Never block or fail hand_off if focusing the browser app fails. */ }
  }

  private async invoke<T>(request: BrowserReadRequest | BrowserActRequest | (BrowserHandOffRequest & { action: "hand_off" })): Promise<T> {
    const { sessionKey, action, ...params } = request;
    const previous = this.queues.get(sessionKey);
    const { promise: tail, resolve: release } = Promise.withResolvers<void>();
    this.queues.set(sessionKey, tail);
    try {
      await previous;
      if (this.disposed) throw new Error("浏览器适配器已关闭。");
      const bin = this.binary();
      if (!bin && !this.options.runScript) throw new Error("未检测到 ego-browser");
      const { state } = this.options;
      const key = `browser.space.${createHash("sha256").update(sessionKey).digest("hex")}`;
      const stored = state?.getState(key);
      const saved: SpaceBinding | undefined = stored ? JSON.parse(stored) : this.sessionSpaces.get(key);
      const prefix = ("spaceName" in params && params.spaceName?.trim().slice(0, 42)) || "Personal Agent";
      const spaceName = saved?.name ?? `${prefix} · ${state ? randomUUID() : key.slice(-24)}`;
      const persist = (binding: SpaceBinding) => {
        if (this.disposed) return;
        if (state) {
          const value = JSON.stringify(binding);
          if (value !== state.getState(key)) state.setState(key, value);
        } else this.sessionSpaces.set(key, binding);
      };
      // Reserve before dispatch: even a killed first goto can be recovered by exact name.
      if (!saved && action === "navigate") persist({ name: spaceName });
      const timeoutMs = Math.max(1000, Math.min(60000, params.timeoutMs ?? 30000));
      const payload = { ...params, action, spaceName, savedSpaceId: saved?.spaceId ?? null, savedPageLabel: saved?.pageLabel, timeoutMs };
      const script = `const INPUT = ${safeJson(payload)};\n${EGO_SCRIPT}`;
      const proc = this.options.runScript ? await this.options.runScript(script, timeoutMs, bin ?? "ego-browser")
        : await this.runNodeScript(bin!, timeoutMs + 3000, script);
      const stdoutLines = proc.stdout.split(/\r?\n/);
      const stderrLines = (proc.stderr ?? "").split(/\r?\n/);
      const logs = [...stdoutLines, ...stderrLines];
      const notice = logs.filter(s => s.startsWith("[ego-browser:notice]")).join("\n");
      // On macOS, ego-browser nodejs writes console.log() output to stderr (same as --version).
      const line = stdoutLines.findLast(s => s.startsWith(SENTINEL)) ?? stderrLines.findLast(s => s.startsWith(SENTINEL));
      if (proc.timedOut || proc.signalCode || proc.exitCode !== 0 || !line) {
        const signal = proc.signalCode === 15 || proc.exitCode === 143 ? "SIGTERM" : proc.signalCode;
        const code = proc.timedOut ? "timeout" : signal || uncertain.exec(logs.join("\n"))?.[0];
        if (mutating.has(action)) throw new IndeterminateSideEffectError(`浏览器 ${action} 未返回有效回执，请核实后再决定是否重试。`, { action });
        throw new Error(`ego-browser 执行失败：${code ?? (proc.exitCode ? `exit ${proc.exitCode}` : "未收到结果，请检查 CLI 版本和连接")}`);
      }
      let result;
      try { result = JSON.parse(line.slice(SENTINEL.length)); }
      catch {
        if (mutating.has(action)) throw new IndeterminateSideEffectError("浏览器回执损坏，请核实操作结果。", { action });
        throw new Error("ego-browser 返回了无效的 JSON 结果。");
      }
      if (result.detached || result.spaceId === null) {
        state?.deleteState(key);
        this.sessionSpaces.delete(key);
      } else if (typeof result.spaceId === "number") {
        const selected = action !== "tabs" && !result.error ? result.pageLabel : undefined;
        persist({ name: spaceName, spaceId: result.spaceId, pageLabel: selected ?? saved?.pageLabel });
      }
      if (result.error && result.dispatched) throw new IndeterminateSideEffectError(`操作已发出，后续观察失败：${result.error} 请勿重复操作。`, { action });
      if (result.error) throw new Error(result.error);
      return { ...result, adapter: this.name, ...(action !== "hand_off" && { action }), ...(notice && { notice }) };
    } catch (error) {
      if (error instanceof IndeterminateSideEffectError) throw error;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (mutating.has(action) && uncertain.test(`${code} ${error}`)) {
        throw new IndeterminateSideEffectError(`浏览器 ${action} 操作结果未知（超时或页面无响应），请检查页面后再决定是否重试。`, { action });
      }
      if (code || /\/(?:Users|private|tmp|opt)\/|\n\s*at /.test(String(error))) throw new Error("浏览器进程不可用，请检查安装及执行权限。");
      throw error;
    } finally {
      release();
      if (this.queues.get(sessionKey) === tail) this.queues.delete(sessionKey);
    }
  }
}

function sanitizeBrowserText(text: string, maxChars: number): string {
  const redacted = text
    .replace(/([?&](?:access_token|refresh_token|token|api_key|password|signature|session_id)=)[^&#\s]+/gi, "$1[REDACTED_SECRET]")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, "[REDACTED_SECRET]")
    .replace(/\b(?:sk-[\w-]{6,}|gh[pousr]_[\w-]{6,}|AKIA[0-9A-Z]{16}|Bearer\s+[\w.~+/=-]+)/gi, "[REDACTED_SECRET]");
  const clean = stripInjectedInstructions(redacted).toWellFormed();
  if (clean.length <= maxChars) return clean;
  const note = "\n…[已截断]".slice(0, Math.max(0, maxChars));
  return clean.slice(0, Math.max(0, maxChars - note.length)).replace(/[\uD800-\uDBFF]$/, "") + note;
}

function isLocalHost(url: URL) {
  const host = url.hostname.replace(/^\[|\]$|\.$/g, "").toLowerCase();
  return !host || /(^|\.)(localhost|local|internal)$|^(localhost\.localdomain|ip6-localhost|ip6-loopback|metadata)$/.test(host)
    || (isIP(host) !== 0 && isPrivateOrLocalIp(host));
}

function safeTab(tab: BrowserTabInfo): BrowserTabInfo {
  const url = URL.parse(tab.url);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || isLocalHost(url)) {
    return { ...tab, url: "[local_or_internal_url]", title: "[local_or_internal_tab]" };
  }
  return { ...tab, url: sanitizeBrowserText(tab.url, 4096), title: sanitizeBrowserText(tab.title, 500) };
}

function verifyScreenshot(workspace: ReversibleWorkspace, relative: string) {
  const file = workspace.resolveSafePath(relative);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink()) throw new Error("浏览器未生成安全的截图文件。");
  workspace.validateGeneratedFile(relative);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const head = Buffer.alloc(16), tail = Buffer.alloc(12);
    if (stat.size < 45 || fs.readSync(fd, head, 0, head.length, 0) !== head.length || detectImageMime(head) !== "image/png"
      || head.toString("ascii", 12) !== "IHDR" || fs.readSync(fd, tail, 0, tail.length, stat.size - 12) !== tail.length
      || tail.toString("ascii", 4, 8) !== "IEND") throw new Error("截图不是有效的 PNG 文件。");
  } finally { fs.closeSync(fd); }
}

// Reserve space for the kernel envelope and meter. Count escaped UTF-16 units, not source characters.
const OUTPUT_BUDGET = TOOL_OUTPUT_SPILL_THRESHOLD_CHARS - 1000;
function fitJson(value: string, budget: number): string {
  if (JSON.stringify(value).length <= budget + 2) return value.replace(/[\uD800-\uDBFF]$/, "");
  let low = 0, high = Math.min(value.length, Math.max(0, budget));
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (JSON.stringify(value.slice(0, mid)).length - 2 <= budget) low = mid;
    else high = mid - 1;
  }
  return value.slice(0, low).replace(/[\uD800-\uDBFF]$/, "");
}
function limited(value: string, budget: number) {
  const clean = sanitizeBrowserText(value, budget);
  return JSON.stringify(clean).length <= budget + 2 ? clean : fitJson(clean, budget - 8) + "…[已截断]";
}

const readActions = ["navigate", "extract", "snapshot", "screenshot", "tabs", "hand_off", "close"] as const;
const actActions = ["click", "fill", "press", "select", "scroll", "wait", "resume"] as const;
const common = {
  pageLabel: { type: "string", minLength: 1, maxLength: 80, description: "用 tabs 或 popups 返回的标签，如 p2" }, timeoutMs: { type: "integer", minimum: 1000, maximum: 60000 },
} as const;
const external = { egressTarget: "search_mcp", resultDataClass: "personal", untrustedOutput: true } as const;

export function createBrowserTools({ adapter, workspace, ssrfOptions, maxSnapshotChars = 7_000, maxExtractChars = 6_000, getTrustProfile, resolveSessionKey, policy, continuations = new BrowserContinuations() }: {
  policy?: PermissionPolicyManager; continuations?: BrowserContinuations;
  adapter: BrowserAdapter; workspace: ReversibleWorkspace; ssrfOptions?: SsrfCheckOptions; maxSnapshotChars?: number; maxExtractChars?: number;
  getTrustProfile?: () => TrustProfile;
  resolveSessionKey?: (sessionId: string) => string;
}): ToolHandler[] {
  async function checkedUrl(url: string) {
    if (!URL.canParse(url)) throw new Error("无效的网址，请提供完整 HTTP(S) URL。");
    const parsed = await assertSafeExternalUrl(url, ssrfOptions);
    if (isLocalHost(parsed)) throw new Error("Blocked SSRF: local/internal hostname.");
    if (parsed.username || parsed.password) throw new Error("浏览器网址不得包含登录凭证。");
  }
  function metadata(result: BrowserReadResult | BrowserActResult | BrowserHandOffResult) {
    return {
      adapter: limited(result.adapter, 80), spaceId: typeof result.spaceId === "string" ? limited(result.spaceId, 100) : result.spaceId,
      pageLabel: result.pageLabel && limited(result.pageLabel, 100), notice: result.notice && limited(result.notice, 400),
    };
  }
  async function checkPageUrl(url: string) {
    if (url !== "about:blank") await checkedUrl(url);
  }
  function clean(result: BrowserReadResult | BrowserActResult | BrowserHandOffResult) {
    return {
      ...metadata(result), url: result.url && limited(result.url, 1500), title: result.title && limited(result.title, 500),
      hint: "hint" in result && result.hint ? limited(result.hint, 400) : undefined,
      sourceTruncated: "sourceTruncated" in result && result.sourceTruncated || undefined,
    };
  }
  function observation(result: BrowserReadResult | BrowserActResult, base: Record<string, unknown>, offset = 0, maxChars?: number) {
    const preview = result.action === "navigate" || result.action === "resume";
    const text = result.action === "extract" || preview;
    const paginate = text || result.action === "snapshot";
    const out = { ...base };
    if (preview && result.snapshot) {
      const snapshot = sanitizeBrowserText(result.snapshot, 120_000);
      const refs = snapshot.split("\n").filter(line => /@\d+|ref=\d+/.test(line));
      const main = refs.findIndex(line => /\b(?:main|article|heading)\b/i.test(line));
      const start = main < 0 ? 0 : main;
      out.snapshot = limited(refs.length ? refs.slice(start).join("\n") : snapshot, Math.min(maxSnapshotChars, 1600));
    }
    // P1-1: Interactive browser_act actions (click/fill/select/press/scroll/wait) preserve non-empty result.text
    // as a bounded sanitized preview sharing OUTPUT_BUDGET with snapshot so click-revealed details are never lost.
    if (!text && !paginate && typeof result.text === "string" && result.text.trim().length > 0) {
      const actTextBudget = Math.min(2_000, Math.max(0, OUTPUT_BUDGET - JSON.stringify(out).length - 300));
      if (actTextBudget >= 64) {
        out.text = limited(result.text, actTextBudget);
      }
    }
    const raw = (text ? result.text : result.snapshot) ?? "";
    if (!raw && !paginate) return out;
    const full = sanitizeBrowserText(raw, 120_000);
    if (raw.length > 120_000) out.sourceTruncated = true;
    let start = Math.min(full.length, Math.max(0, offset));
    if (start && /[\uDC00-\uDFFF]/.test(full.charAt(start))) start--;
    const cap = text ? Math.min(maxChars ?? maxExtractChars, preview ? 5000 : 7500) : Math.min(maxChars ?? maxSnapshotChars, maxSnapshotChars);
    const remaining = Math.max(0, OUTPUT_BUDGET - JSON.stringify(out).length - 150);
    let chunk = fitJson(full.slice(start, start + cap), remaining);
    const hasMore = start + chunk.length < full.length;
    if (!text && hasMore) chunk = chunk.slice(0, -8).replace(/[\uD800-\uDBFF]$/, "");
    if (text) out.text = chunk;
    else out.snapshot = chunk + (hasMore ? "\n…[已截断]" : "");
    if (paginate) Object.assign(out, { totalChars: full.length, offset: start, hasMore,
      ...(hasMore && { nextOffset: start + chunk.length }) });
    return out;
  }
  const decide = browserDecision(policy, getTrustProfile);
  const sessionKeyFor = (id: string) => resolveSessionKey?.(id) ?? id;
  const currentKey = () => sessionKeyFor(toolTaskContext.getStore()?.sessionId ?? "");
  const targetVersion = (key: string) => continuations.get(key)?.pageVersion ?? "unobserved";
  const tools: ToolHandler[] = [
    {
      descriptor: {
        name: "browser_read",
        description: "在已登录的浏览器中打开公网网页(navigate，附带正文预览与页面快照)、提取当前已加载正文/帖子(extract，支持 selector/offset/maxChars 翻页)、读取可交互快照(snapshot，subtree 时 root 必须是 @数字 引用)、截图(screenshot)、列标签(tabs)、交由用户操作(hand_off)或关闭(close)。可关闭的登录诱导弹窗先用 browser_act 点关闭或按 Escape；仅真正强制登录/验证码/2FA/支付才 hand_off。",
        defaultPermission: "auto_allow", sideEffect: false, ...external,
        parameters: { type: "object", required: ["action"], additionalProperties: false, properties: {
          ...common, action: { type: "string", enum: readActions }, url: { type: "string" },
          scope: { type: "string", enum: ["viewport", "full_page", "subtree"] },
          root: { type: "string", description: "仅用于 snapshot(scope=subtree) 的快照引用，如 @124（不支持 CSS 选择器）" },
          selector: { type: "string", maxLength: 300, description: "仅用于 extract 的可选 CSS 选择器（默认自动提取主正文/帖子并过滤侧边栏）" },
          offset: { type: "integer", minimum: 0, maximum: 120000, description: "extract 或 snapshot 翻页时传上次 nextOffset，保留 selector/scope" },
          maxChars: { type: "integer", minimum: 200, maximum: 7500, description: "extract 或 snapshot 单次返回上限，实际以 nextOffset 为准" },
          spaceName: { type: "string" }, keepPages: { type: "array", items: { type: "string" } },
          reason: { type: "string", description: "hand_off 时必填，直接展示给用户的中文说明：写明为什么暂停（如登录弹窗/验证码/2FA/支付）、页面卡在什么位置，以及完成后你会继续做什么" },
        } },
      },
      async execute(args, ctx) {
        if (ctx.channelDataScope === "public_only") throw new Error("公开渠道禁止访问个人浏览器。");
        const { action, pageLabel, timeoutMs, url, scope, root, selector, offset, maxChars, keepPages, spaceName, reason } = args as
          Omit<BrowserReadRequest, "action" | "sessionKey"> & { action: typeof readActions[number]; reason?: string };
        if (!readActions.includes(action)) throw new Error("未知浏览器读取操作。");
        const sessionKey = sessionKeyFor(ctx.sessionId);
        const base = { sessionKey, pageLabel, timeoutMs };
        if (action === "hand_off") {
          const result = await continuations.handOff({ ...base, reason: reason?.trim() || "需要用户在浏览器中完成登录、验证码、二次验证或支付等人工步骤。" }, ctx.sessionId, adapter, decide, checkPageUrl);
          return { output: { ...clean(result), action, handedOff: result.handedOff, pageVersion: targetVersion(sessionKey), reason: limited(result.reason, 500) } };
        }
        if (action === "navigate") {
          if (!url?.trim()) throw new Error("navigate 需要 url。");
          await checkedUrl(url);
        }
        if (action === "snapshot" && scope === "subtree") {
          const cleanRoot = root?.trim() ?? "";
          if (!cleanRoot) throw new Error("子树快照需要 root（例如 @12）。");
          if (!/^@\d+$/.test(cleanRoot)) {
            throw new Error("子树快照 root 必须是快照中的节点引用（如 @124），不支持 CSS 选择器；读取正文请改用 browser_read(action='extract')。");
          }
        }
        let relative: string | undefined, saveScreenshotPath: string | undefined;
        if (action === "screenshot") {
          const dir = workspace.resolveSafePath("browser_screenshots");
          fs.mkdirSync(dir, { mode: 0o700, recursive: true });
          relative = `browser_screenshots/${Date.now()}-${randomUUID()}.png`;
          saveScreenshotPath = workspace.resolveSafePath(relative);
        }
        try {
          const result = await adapter.read({ ...base, action, url, scope, root: root?.trim(), selector: selector?.trim(), offset, maxChars, keepPages, spaceName, saveScreenshotPath });
          const baseOutput = { ...metadata(result), action };
          if (action === "tabs") {
            const tabs: BrowserTabInfo[] = [];
            const all = result.tabs ?? [];
            for (const tab of all) {
              const safe = safeTab(tab);
              const entry = { label: safe.label && limited(safe.label, 80), active: safe.active, openedBy: safe.openedBy && limited(safe.openedBy, 40),
                title: limited(safe.title, 240), url: limited(safe.url, 700) };
              if (JSON.stringify({ ...baseOutput, tabs: [...tabs, entry] }).length > OUTPUT_BUDGET) break;
              tabs.push(entry);
            }
            return { output: { ...baseOutput, tabs, omittedTabs: all.length - tabs.length || undefined } };
          }
          if (action === "close") {
            continuations.observe(sessionKey, ctx.sessionId, result);
            return { output: { ...baseOutput, closed: result.closed } };
          }
          if (result.url) await checkPageUrl(result.url);
          const cleanPage = clean(result);
          continuations.observe(sessionKey, ctx.sessionId, scope ? { ...result, snapshotScope: { scope, root: root?.trim() } } : result);
          const output = { ...cleanPage, action, pageVersion: targetVersion(sessionKey) };
          if (relative) {
            verifyScreenshot(workspace, relative);
            return { output: { ...output, screenshotWorkspacePath: relative } };
          }
          return { output: observation(result, output, action === "navigate" ? 0 : offset, maxChars) };
        } catch (error) {
          if (saveScreenshotPath) {
            workspace.resolveSafePath("browser_screenshots");
            fs.rmSync(saveScreenshotPath, { force: true });
          }
          throw error;
        }
      },
    },
    {
      descriptor: {
        name: "browser_act", description: "交互或等待。元素操作须先取得当前页面快照，失效请重新 snapshot。（balanced 档位下常规浏览/点击/滚动/关闭登录诱导弹窗/普通网页使用须知与免责确认免审批，仅删除/支付/提交登录与填写凭据将自动拦截审批）。弹窗标签请指定 pageLabel；可关闭的登录诱导遮罩可直接点关闭按钮或按 Escape 尝试关掉；仅原生 JS 对话框阻塞(DIALOG_BLOCKED)或真正强制登录/验证码/2FA/支付需 hand_off。用户完成人工操作，或明确要求由你关闭弹窗/代点普通确认时，立即调用 resume 拿回控制权并执行。",
        defaultPermission: "scoped", sideEffect: true, ...external,
        nonSandboxWarning: "将在你本机已登录的浏览器中执行真实网页交互操作（点击/填写/提交等），请核对目标与参数；登录、验证码、2FA 或支付步骤请改用 browser_read(action='hand_off') 交由用户手动完成。",
        parameters: { type: "object", required: ["action"], additionalProperties: false, properties: {
          intent: { type: "string", enum: ["consent", "dismiss", "continue", "observe"], description: "resume 后从新快照唯一匹配并执行用户指明的操作" },
          pageVersion: { type: "string" },
          ...common, action: { type: "string", enum: actActions }, selector: { type: "string" }, value: { type: "string" },
          selectBy: { type: "string", enum: ["auto", "value", "label", "index"] },
          scrollDeltaY: { type: "integer", minimum: -5000, maximum: 5000 },
          waitForSelector: { type: "string" }, waitForUrl: { type: "string" },
          label: { type: "string", maxLength: 80, description: "仅用于 click/scroll 的 3–6 词光标说明" }, includeSnapshot: { type: "boolean" },
        } },
      },
      getTargetVersion: () => targetVersion(currentKey()),
      checkScope(args) {
        return scopeResult(continuations.evaluate(currentKey(), args, decide));
      },
      async execute(args, ctx) {
        if (ctx.channelDataScope === "public_only") throw new Error("公开渠道禁止操作个人浏览器。");
        const sessionKey = sessionKeyFor(ctx.sessionId);
        const request = { ...args, sessionKey } as BrowserActRequest;
        const { action, selector, value, selectBy, waitForSelector, waitForUrl } = request;
        if (!actActions.includes(action)) throw new Error("未知浏览器交互操作。");
        if (["click", "fill", "select"].includes(action) && !selector?.trim()) throw new Error(`${action} 需要 selector。`);
        if (["fill", "press", "select"].includes(action) && (typeof value !== "string" || (action === "press" && !value.trim()))) throw new Error(`${action} 需要 value。`);
        if (action === "select" && selectBy === "index" && (!/^\d+$/.test(value!) || !Number.isSafeInteger(Number(value)))) throw new Error("select 索引必须是非负整数。");
        if (action === "wait" && !waitForSelector?.trim() && !waitForUrl?.trim()) throw new Error("wait 需要 waitForSelector 或 waitForUrl。");
        const approved = policy?.isApprovedDispatch("browser_act", args, ctx, targetVersion(sessionKey)) ?? false;
        const result = await continuations.act(request, ctx, adapter, decide, approved, checkPageUrl);
        const dialog = result.dialog && { type: result.dialog.type && limited(result.dialog.type, 40), message: result.dialog.message && limited(result.dialog.message, 800) };
        const popups = result.popups?.slice(0, 12).map(({ label }) => ({ label: limited(label, 60) }));
        const hint = [dialog && "对话框阻塞，请 hand_off 让用户处理，再确认 resume。",
          popups?.length && `新标签：用 browser_read(action="snapshot", pageLabel="${popups[0]!.label}") 切换，或用 tabs 查看。`].filter(Boolean).join(" ");
        const base = { ...clean(result), action, popups, dialog, pageVersion: targetVersion(sessionKey),
          ...("evidence" in result && { evidence: result.evidence }) };
        if (hint) base.hint = hint;
        return { output: observation(result, base) };
      },
    },
  ];
  return tools.map(tool => ({
    ...tool,
    execute: (args, ctx) => continuations.exclusive(sessionKeyFor(ctx.sessionId), ctx.sessionId, args.action, () => tool.execute(args, ctx)),
  }));
}
