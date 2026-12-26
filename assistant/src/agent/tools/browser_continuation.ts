import { createHash } from "node:crypto";
import { parseSnapshotLine } from "./ego_script.ts";
import type { KernelDatabase } from "../../kernel/db.ts";
import { IndeterminateSideEffectError, type ToolHandler } from "../../kernel/tool_gateway.ts";
import { browserIntent, decideIntent, DEFAULT_TRUST_PROFILE, type BrowserElement, type PermissionPolicyManager, type TrustProfile } from "../core/permission_policy.ts";
import type { BrowserActRequest, BrowserAdapter, BrowserActResult, BrowserReadResult, BrowserHandOffRequest } from "../extensions/types.ts";

export interface BrowserContinuation {
  spaceId: string;
  pageLabel: string;
  ownerTaskId: string;
  reason: "optional_overlay" | "consent" | "auth" | "payment";
  state: "controlled" | "handed_off" | "resuming";
  pageVersion: string;
}

type Page = (BrowserReadResult | BrowserActResult) & {
  snapshotScope?: BrowserActRequest["expectedScope"];
  snapshotTruncated?: boolean;
  ambiguousTargets?: string[];
};
type Context = Parameters<ToolHandler["execute"]>[1];
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const close = /^(?:关闭(?:登录弹窗|弹窗)?|暂不登录|跳过|取消|稍后|以后再说|先逛逛|[×✕✖x]|close(?: dialog)?|dismiss|not now|skip|later)$/i;
const consent = /^(?:同意|同意并继续|接受|我同意|知道了|我知道了|agree|i agree|accept)$/i;
const proceed = /^(?:继续|下一步|continue|next)$/i;
const auth = /登录|验证|密码|注册|sign[ -]?in|log[ -]?in|captcha|password|2fa/i;
const notice = /同意|声明|须知|隐私|cookie|consent|disclaimer/i;
const overlay = /dialog|modal|弹窗|遮罩|浮层|banner/i;

const parsed = new WeakMap<Page, BrowserElement[]>();
function elements(page: Page): BrowserElement[] {
  const cached = parsed.get(page);
  if (cached) return cached;
  const list: BrowserElement[] = [];
  const controls = new Map<string, BrowserElement[]>();
  for (const el of page.elements ?? []) {
    if (el.name) {
      const group = controls.get(el.name) ?? [];
      group.push(el);
      controls.set(el.name, group);
    }
  }
  const parents: { level: number; text: string }[] = [];
  const lines = (page.snapshot ?? "").split("\n");
  const truncated = page.snapshotTruncated ?? page.sourceTruncated;
  const ambiguous = truncated && page.ambiguousTargets ? new Set(page.ambiguousTargets) : undefined;
  if (truncated) lines.pop(); // Only newline-terminated nodes are known complete.
  for (const line of lines) {
    const level = line.search(/\S/);
    if (level < 0) continue;
    while (parents.length && parents.at(-1)!.level >= level) parents.pop();
    const { ref, role, name, selector } = parseSnapshotLine(line);
    if (ref || selector) {
      const matches = controls.get(name) ?? [];
      const meta = matches.length === 1 && !ambiguous?.has(`text="${name}"`) ? matches[0] : undefined;
      list.push({ ref, selector: selector ?? meta?.selector, name, role: role ?? meta?.role,
        form: matches.map(e => e.form).join(" "), container: [...parents.map(p => p.text), ...matches.map(e => e.container)].join(" ") });
    }
    if (/form|dialog|region|group|banner|modal/i.test(role ?? line)) parents.push({ level, text: line.trim() });
  }
  const refs = new Map(list.map(e => [e.ref, e]));
  const selectors = new Map(list.map(e => [e.selector, e]));
  for (const el of page.elements ?? []) {
    if (!el.ref && !el.selector) continue;
    const match = el.ref ? refs.get(el.ref) : selectors.get(el.selector);
    if (!match || (el.name && match.name && el.name !== match.name) || (el.selector && match.selector && el.selector !== match.selector)) {
      if (!truncated) list.push(el);
      continue;
    }
    // Pair each snapshot node with at most one DOM record so duplicates remain visible.
    refs.delete(match.ref);
    selectors.delete(match.selector);
    if (el.ref) Object.assign(match, { ...el, container: [match.container, el.container, match.name].join(" ") });
  }
  parsed.set(page, list);
  return list;
}

function target(page: Page, selector: string) {
  const key = selector.trim().replace(/^ref=/, "@").replace(/^css[:=]/, "");
  if (page.ambiguousTargets?.includes(key)) return;
  const matches = elements(page).filter(e => e.ref === key || e.selector === key || e.selector === selector
    || (e.name && (key === `role:${e.role}[name="${e.name}"]` || key === `text="${e.name}"`)));
  if (matches.length > 1) return;
  return matches[0];
}

const staleTarget = "引用已过期或不唯一，请重新 snapshot。";
function clickTarget(page: Page, el: BrowserElement) {
  const selector = el.ref ?? el.selector;
  if (!selector || target(page, selector) !== el) throw new Error(staleTarget);
  return { action: "click" as const, selector };
}

function version(page: Page) {
  return digest([page.spaceId, page.pageLabel, page.url, page.pageVersion, page.snapshot, page.elements]);
}

const contentVersion = (page: Page) => digest([page.url, page.contentVersion ?? page.snapshot?.replace(/(@|ref=)\d+/g, "$1"), page.elements?.map(({ ref, ...el }) => el)]);

function snapshotGuard(page: Page) {
  return { pageLabel: page.pageLabel!, expectedUrl: page.url, expectedScope: page.snapshotScope,
    ...(page.pageVersion ? { expectedPageVersion: page.pageVersion } : { expectedSnapshot: page.snapshot }) };
}

export class BrowserContinuations {
  private readonly active = new Set<string>();
  private readonly pages = new Map<string, Page>();
  private readonly bindings = new Map<string, BrowserContinuation>();
  constructor(private readonly db?: Pick<KernelDatabase, "getState" | "setState" | "deleteState">) {}

  get(key: string): BrowserContinuation | undefined {
    const saved = this.db?.getState(`browser.continuation.${key}`);
    return saved ? JSON.parse(saved) : this.bindings.get(key);
  }

  private set(key: string, binding?: BrowserContinuation) {
    if (!binding) {
      this.pages.delete(key);
      this.bindings.delete(key);
      this.db?.deleteState(`browser.continuation.${key}`);
    } else if (this.db) {
      const json = JSON.stringify(binding);
      if (this.db.getState(`browser.continuation.${key}`) !== json) this.db.setState(`browser.continuation.${key}`, json);
    } else this.bindings.set(key, binding);
  }

  resumeArgs(key: string, message: string) {
    const c = this.get(key);
    if (c?.state !== "handed_off") return;
    const text = message.trim().replace(/[。！!，,\s“”"「」]+/g, "");
    const match = /^(?:请|麻烦)?(?:你|帮我|你帮我)?(?:自己|直接|去|来){0,2}(?:点击|点一下|点|按)?(同意|接受|继续|关闭(?:弹窗)?|下一步|恢复交接|恢复控制|我已完成|完成了|好了|resume|continue|agree|click)?(?:吧|一下)?$/i.exec(text);
    if (!match || (!match[1] && !/点/.test(text))) return;
    const intent = /关闭/.test(text) ? "dismiss" : /同意|接受|agree/i.test(text) ? "consent"
      : /继续|点|下一步|click|continue/i.test(text) ? "continue" : "observe";
    return { action: "resume", pageLabel: c.pageLabel, pageVersion: c.pageVersion, intent };
  }

  async exclusive(key: string, task: string, action: unknown, fn: () => ReturnType<ToolHandler["execute"]>) {
    const c = this.get(key);
    if (this.active.has(key)) throw new Error("浏览器正由其他操作控制。");
    if (c && c.ownerTaskId !== task && task !== key && action !== "tabs") throw new Error("浏览器已绑定其他任务。");
    if (c?.state === "resuming") throw new Error("交接恢复中断，请核实 TaskSpace 控制权。");
    if (c?.state === "handed_off" && action !== "resume") throw new Error("控制权已移交，请先 resume。");
    this.active.add(key);
    try { return await fn(); } finally { this.active.delete(key); }
  }

  observe(key: string, task: string, page: Page) {
    if (page.action === "close" && page.closed) return this.set(key);
    if (page.action === "tabs") return;
    if (page.spaceId == null || !page.pageLabel) {
      this.pages.delete(key);
      return;
    }
    const current = this.get(key);
    if (page.snapshot == null && !page.elements && ["extract", "screenshot"].includes(page.action)
      && current?.spaceId === String(page.spaceId) && current.pageLabel === page.pageLabel && this.pages.get(key)?.url === page.url) return;
    if (page.snapshot?.trim() || (page.pageVersion && page.elements?.length)) this.pages.set(key, page);
    else this.pages.delete(key);
    this.set(key, { spaceId: String(page.spaceId), pageLabel: page.pageLabel, state: "controlled", pageVersion: version(page),
      ownerTaskId: page.action === "navigate" ? task : current?.ownerTaskId ?? task, reason: current?.reason ?? "optional_overlay" });
  }

  evaluate(key: string, args: Record<string, unknown>, decide: Decide): ReturnType<Decide> {
    const { action, selector, pageLabel } = args;
    if (action === "resume" || (selector == null && !["click", "fill", "select"].includes(String(action)))) return decide(args);
    const page = this.pages.get(key);
    if (!page || (pageLabel != null && pageLabel !== page.pageLabel)) {
      return { decision: "deny", reasonCode: "该页面没有当前快照，请重新 snapshot。" };
    }
    const element = typeof selector === "string" && selector.trim() && target(page, selector);
    return element ? decide(args, element) : { decision: "deny", reasonCode: staleTarget };
  }

  async handOff(request: BrowserHandOffRequest, task: string, adapter: BrowserAdapter, decide: Decide, checkUrl: (url: string) => Promise<void>) {
    const key = request.sessionKey;
    let page = this.pages.get(key);
    if (request.pageLabel && request.pageLabel !== page?.pageLabel) page = undefined;
    if (!page && !/DIALOG_BLOCKED|原生|验证码|二次验证|支付/.test(request.reason)) {
      page = await adapter.read({ sessionKey: key, action: "snapshot", pageLabel: request.pageLabel });
      if (page.url) await checkUrl(page.url);
    }
    if (page && page.pageLabel && page.spaceId != null) {
      const text = [page.snapshot, ...elements(page).map(e => e.container)].join(" ");
      const dismiss = elements(page).filter(e => close.test(e.name ?? "") && (e.ref || e.selector));
      if ((auth.test(text) || notice.test(text)) && (overlay.test(text) || dismiss.length) && !/DIALOG_BLOCKED|原生/.test(request.reason)) {
        const base = { sessionKey: key, pageLabel: page.pageLabel };
        const el = dismiss.length === 1 ? dismiss[0] : undefined;
        const act: BrowserActRequest = el ? { ...base, ...clickTarget(page, el) } : { ...base, action: "press", value: "Escape" };
        const decision = decide({ ...act }, el);
        if (decision.decision !== "allow") throw new Error(`${decision.reasonCode}：请用 browser_act 确认关闭遮罩。`);
        await adapter.act({ ...act, ...snapshotGuard(page) });
        const after = await adapter.read({ ...base, action: "snapshot" });
        checkPage(after, String(page.spaceId), page.pageLabel);
        if (after.url) await checkUrl(after.url);
        this.observe(key, task, after);
        const remains = after.snapshot ?? "";
        if (!overlay.test(remains) && !elements(after).some(e => close.test(e.name ?? "")) && !/必须登录|登录后才能|密码|验证码|password|sign in required/i.test(remains)) {
          if (version(after) === version(page)) throw new Error("未验证遮罩消失。");
          return { ...after, handedOff: false, reason: "遮罩已关闭并重新核实。", pageVersion: version(after) };
        }
        page = after;
        if (!auth.test(remains)) throw new Error("普通提示仍存在，请根据新快照确认下一步。");
      }
    }
    const result = await adapter.handOff({ ...request, pageLabel: request.pageLabel ?? page?.pageLabel ?? undefined });
    if (result.url) await checkUrl(result.url);
    if (!result.handedOff || result.spaceId == null || !result.pageLabel || (request.pageLabel && request.pageLabel !== result.pageLabel)
      || (page && (page.pageLabel !== result.pageLabel || page.spaceId !== result.spaceId))) throw new Error("交接页面与任务绑定不一致。");
    const reason = /支付|付款|payment|checkout/i.test(request.reason) ? "payment" : notice.test(request.reason) ? "consent"
      : overlay.test(request.reason) ? "optional_overlay" : "auth";
    this.pages.delete(key);
    this.set(key, { spaceId: String(result.spaceId), pageLabel: result.pageLabel, ownerTaskId: task, reason, state: "handed_off",
      pageVersion: page ? version(page) : digest([result.spaceId, result.pageLabel, result.url]) });
    return result;
  }

  async act(request: BrowserActRequest, ctx: Context, adapter: BrowserAdapter, decide: Decide, approved: boolean, checkUrl: (url: string) => Promise<void>): Promise<BrowserActResult & { evidence?: { clicked: string; before: string; after: string } }> {
    const { sessionKey: key, action, selector, intent } = request;
    const c = this.get(key);
    if (action !== "resume") {
      const bound = this.pages.get(key);
      if (request.pageVersion && request.pageVersion !== c?.pageVersion) throw new Error("快照已过期。");
      const decision = this.evaluate(key, { ...request }, decide);
      if (decision.decision !== "allow" && !(approved && decision.decision === "ask")) throw new Error(decision.reasonCode);
      const guard = bound && (selector || action === "press") && (!request.pageLabel || request.pageLabel === bound.pageLabel)
        ? snapshotGuard(bound) : {};
      this.pages.delete(key);
      const result = await adapter.act({ ...request, ...guard });
      if (result.url) await checkUrl(result.url);
      this.observe(key, ctx.sessionId, result);
      return result;
    }
    if (!c) throw new Error("未绑定浏览器交接任务。");
    if (c.state !== "handed_off" || (request.pageLabel && request.pageLabel !== c.pageLabel)) throw new Error("交接状态或页面不匹配。");
    if (request.pageVersion && request.pageVersion !== c.pageVersion) throw new Error("交接版本已过期。");
    const base = { sessionKey: key, pageLabel: c.pageLabel, timeoutMs: request.timeoutMs };
    this.set(key, { ...c, state: "resuming" });
    let resumed;
    try { resumed = await adapter.act({ ...base, action: "resume" }); }
    catch (error) { this.set(key, c); throw error; }
    this.set(key, { ...c, state: "controlled" });
    checkPage(resumed, c.spaceId, c.pageLabel, false);
    if (resumed.url) await checkUrl(resumed.url);
    const fresh = await adapter.read({ ...base, action: "snapshot" });
    checkPage(fresh, c.spaceId, c.pageLabel);
    if (fresh.url) await checkUrl(fresh.url);
    this.observe(key, ctx.sessionId, fresh);
    if (!selector && (!intent || intent === "observe")) return { ...fresh, action, text: resumed.text };
    const names = intent === "dismiss" ? [close] : intent === "consent" ? [consent]
      : c.reason === "consent" ? [proceed, consent] : c.reason === "optional_overlay" ? [proceed, close] : [proceed];
    const candidates = selector ? [target(fresh, selector)] : elements(fresh).filter(e =>
      /^(button|link|checkbox)$/i.test(e.role ?? "") && names.some(re => re.test(e.name ?? "")));
    const el = candidates[0];
    if (candidates.length !== 1 || !el) throw new Error(staleTarget);
    const click = { ...base, ...clickTarget(fresh, el), ...snapshotGuard(fresh) };
    const verdict = decide(click, el);
    if (verdict.decision !== "allow" && !(approved && verdict.decision === "ask" && verdict.reasonCode === "approval_required")) {
      throw new Error(`${verdict.reasonCode}：恢复后目标需重新授权，未点击。`);
    }
    const receipt = await adapter.act(click);
    this.pages.delete(key);
    try {
      checkPage(receipt, c.spaceId, c.pageLabel, false);
      const after = await adapter.read({ ...base, action: "snapshot" });
      checkPage(after, c.spaceId, c.pageLabel);
      if (after.url) await checkUrl(after.url);
      this.observe(key, ctx.sessionId, after);
      if (contentVersion(after) === contentVersion(fresh)) throw new Error("页面未变化");
      return { ...after, action, evidence: { clicked: click.selector, before: version(fresh), after: version(after) } };
    } catch (error) {
      throw new IndeterminateSideEffectError(`已点击，未能验证页面变化，请勿重试：${error}`, { action: "click" });
    }
  }
}

function checkPage(page: Page, spaceId: string, label: string, snapshot = true) {
  if (String(page.spaceId) !== spaceId || page.pageLabel !== label) throw new Error("TaskSpace 或页面已切换，停止操作。");
  if (snapshot && !page.snapshot?.trim() && !page.elements?.length) throw new Error("缺少可信快照。");
}

type Decide = ReturnType<typeof browserDecision>;
export function browserDecision(policy?: PermissionPolicyManager, getProfile?: () => TrustProfile) {
  return (args: Record<string, unknown>, element?: BrowserElement) => {
    const intent = browserIntent(args, element);
    return policy ? policy.evaluateIntent(intent) : decideIntent(intent, getProfile?.() ?? DEFAULT_TRUST_PROFILE);
  };
}
