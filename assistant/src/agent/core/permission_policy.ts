import { AsyncLocalStorage } from "node:async_hooks";
import { computeApprovalBindingHash, KernelToolGateway, PermissionPolicyStore, type PermissionRuleRecord, type ToolHandler } from "../../kernel/tool_gateway.ts";
import type { ChannelDataScope, ToolDescriptor } from "../../types.ts";
import { isInsideRoot, isSensitiveLocalPath } from "../tools/local_paths.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";

export interface ActionIntent {
  capability: "fs" | "process" | "browser" | "pim" | "acp";
  effect: "read" | "write" | "delete" | "execute" | "external_write" | "credential" | "privileged";
  targets: readonly string[];
  environment: "host" | "isolated" | "readonly";
  authorization: "none" | "task" | "explicit";
  interaction: "foreground" | "background";
  toolName?: string;
  hardDeny?: string;
  requiresConfirmation?: boolean;
  /** Only exact, host-derived keys can supply persistent grants. */
  grantTarget?: string;
}

export interface PolicyDecision {
  decision: "allow" | "ask" | "deny" | "handoff";
  reasonCode: string;
  ruleId?: string;
}

export interface ToolTurnSource {
  readonly triggerUserMessageId?: string | null;
  readonly steeredUserMessageIds?: readonly string[];
  readonly callerScope?: ChannelDataScope;
}

export const toolTaskContext = new AsyncLocalStorage<Pick<ActionIntent, "authorization" | "interaction"> & ToolTurnSource & { sessionId?: string }>();

// Kernel scope/version hooks only receive arguments. Keep the trusted session out of model input.
export class AgentToolGateway extends KernelToolGateway {
  override invoke(...params: Parameters<KernelToolGateway["invoke"]>) {
    const context = toolTaskContext.getStore() ?? { interaction: "foreground", authorization: "none" };
    const sessionId = params[2].sessionId;
    if (context.sessionId && context.sessionId !== sessionId) throw new Error("Tool context session mismatch");
    return toolTaskContext.run(Object.freeze({ ...context, sessionId }), () => super.invoke(...params));
  }

  override approveAndExecute(...params: Parameters<KernelToolGateway["approveAndExecute"]>) {
    const sessionId = this.ledger.getApproval(params[0])?.sessionId ?? undefined;
    return toolTaskContext.run({ sessionId, interaction: "foreground", authorization: "none" }, () => super.approveAndExecute(...params));
  }
}

export function scopeResult({ decision, reasonCode }: PolicyDecision) {
  return { allowed: decision === "allow", escalateToApproval: decision === "ask", reason: reasonCode };
}

export type TrustProfile = "strict" | "balanced" | "autonomous";
export type PermissionRuleDecision = "allow" | "ask" | "deny";
export type PermissionRuleSource = "user" | "approval_remember" | "preset";

export interface PersistentPermissionRule {
  id: string;
  decision: PermissionRuleDecision;
  pattern: string;
  note?: string;
  source: PermissionRuleSource;
  createdAt: string;
}

export interface PermissionPolicySnapshot {
  schemaVersion: 2;
  profile: TrustProfile;
  rules: PersistentPermissionRule[];
  updatedAt: string | null;
  hardRedLines: readonly string[];
}

export interface BrowserActRiskVerdict {
  highRisk: boolean;
  category: "delete" | "payment" | "auth" | "submit" | "normal";
  reason?: string;
}

export const DEFAULT_TRUST_PROFILE: TrustProfile = "balanced";
export const VALID_TRUST_PROFILES = new Set<TrustProfile>(["strict", "balanced", "autonomous"]);
export const VALID_RULE_DECISIONS = new Set<PermissionRuleDecision>(["allow", "ask", "deny"]);

const STATE_KEY = "permission_policy_v2";
const MAX_RULES = 200;

export const HARD_RED_LINE_DESCRIPTIONS: readonly string[] = [
  "敏感凭据与密钥路径（.env / ~/.ssh / ~/.aws / Keychain / token）始终拦截自动放行",
  "删除与破坏性操作（rm / rmdir / dd / mkfs / workspace 删除 / git reset --hard / git clean / 网页删除注销）始终需审批",
  "禁止越权提权（sudo / su），远端写操作（git push / npm publish / 外部 POST·DELETE）需单次审批",
  "网页支付、下单、转账与登录、密码、验证码（2FA/OTP）始终需审批或交由用户手动接管",
];

const HARD_RED_LINE_ALLOW_PATTERNS: readonly RegExp[] = [
  /^\*$/,
  /^acp:\*$/,
  /^acp:execute:\*$/,
  /^acp:delete(?::|$)/,
  /^acp:read(?::|$)/,
  /^acp:execute:(?:rm|rmdir|unlink|srm|shred|dd|mkfs|fdisk|diskutil|truncate|sudo|su|doas|pkexec|shutdown|reboot|halt|poweroff|chmod|chown)(?::|$)/,
  /^acp:execute:(?:sh|bash|zsh|dash|ksh|fish|eval|exec|osascript)(?::|$)/,
  /^acp:execute:git:(?:push|reset|clean|rebase|force|checkout|restore|branch)(?::|$)/,
  /^acp:execute:(?:npm|pnpm|yarn|bun):publish(?::|$)/,
  /^acp:execute:docker:(?:rm|rmi|system|prune)(?::|$)/,
  /^acp:execute:kubectl:(?:delete|apply|exec)(?::|$)/,
  /^acp:execute:gh:(?:auth|repo|release)(?::|$)/,
];

export function normalizePermissionPattern(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Matches a literal or `*`-wildcard permission pattern safely (linear time, zero ReDoS).
 */
export function matchPermissionPattern(pattern: string, target: string): boolean {
  const p = normalizePermissionPattern(pattern);
  const t = normalizePermissionPattern(target);
  if (!p || !t) return false;
  if (p === t) return true;
  if (!p.includes("*")) return false;
  const parts = p.split("*");
  let pos = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (!part) continue;
    if (i === 0) {
      if (!t.startsWith(part)) return false;
      pos = part.length;
    } else if (i === parts.length - 1) {
      if (!t.endsWith(part) || t.length - part.length < pos) return false;
      pos = t.length;
    } else {
      const idx = t.indexOf(part, pos);
      if (idx === -1) return false;
      pos = idx + part.length;
    }
  }
  return true;
}

/**
 * Returns true if granting a blanket `allow` rule for this pattern would weaken a hard security red-line.
 * Explicit `deny` or `ask` rules remain permitted for any valid pattern.
 */
export function isHardRedLineAllowPattern(rawPattern: string): boolean {
  const p = normalizePermissionPattern(rawPattern);
  if (!p) return true;
  return HARD_RED_LINE_ALLOW_PATTERNS.some((re) => re.test(p));
}

// --- Personal Browser Risk Classifier (Delete / Payment / Login) ---

const BROWSER_DELETE_RE =
  /(?:\b(?:delete|del|remove|trash|purge|destroy|deactivate|unregister|erase|wipe|drop|revoke|clear[-_\s]?all|close[-_\s]?account)\b|删除|移除|清空|注销|永久删除|销毁|清除全部|删除账号|解绑)/i;

const BROWSER_PAYMENT_RE =
  /(?:\b(?:pay|pay[-_\s]?now|payment|checkout|check[-_\s]?out|purchase|buy[-_\s]?now|place[-_\s]?order|confirm[-_\s]?order|submit[-_\s]?order|transfer|withdraw|billing|subscribe|credit[-_\s]?card|debit[-_\s]?card|cvv|cvc|alipay|wechat[-_\s]?pay|stripe|paypal)\b|支付|付款|下单|结账|结算|转账|提现|充值|购买|立即购买|确认支付|提交订单|扣款|开通会员|续费)/i;

const BROWSER_LOGIN_RE =
  /(?:\b(?:log[-_\s]?in|login|sign[-_\s]?in|signin|sign[-_\s]?up|signup|password|passwd|passcode|otp|2fa|totp|mfa|captcha|verify[-_\s]?code|auth[-_\s]?code|auth|authentication|authorize|oauth|sso|passkey)\b|登录|登入|注册账号|输入密码|密码|验证码|二次验证|双重验证|授权登录|扫码登录|人机验证)/i;

const BROWSER_DISMISS_OVERLAY_RE =
  /(?:\b(?:close|dismiss|skip|cancel|later|not[-_\s]?now|no[-_\s]?thanks|maybe[-_\s]?later|escape|esc)\b|关闭|关掉|叉掉|跳过|暂不|稍后|以后再说|先逛逛|取消)/i;

const BROWSER_CREDENTIAL_OR_SUBMIT_RE =
  /(?:\b(?:password|passwd|passcode|otp|2fa|totp|mfa|captcha|verify[-_\s]?code|auth[-_\s]?code|oauth|sso|passkey|submit|confirm|authorize)\b|密码|验证码|二次验证|双重验证|人机验证|授权|扫码|提交|确认登录|立即登录|手机登录|注册账号)/i;

const BROWSER_LOW_RISK_ACTIONS = new Set(["scroll", "wait", "resume"]);

export interface BrowserElement {
  ref?: string;
  selector?: string;
  role?: string;
  name?: string;
  container?: string;
  form?: string;
}

export function classifyBrowserActRisk(args: Record<string, unknown>, element?: BrowserElement): BrowserActRiskVerdict {
  const action = String(args.action ?? "").toLowerCase();
  const normal = { highRisk: false, category: "normal" } as const;
  if (BROWSER_LOW_RISK_ACTIONS.has(action) || (action === "press" && /^esc(?:ape)?$/i.test(String(args.value)))) return normal;
  const target = element ? [element.role, element.name, element.selector].join(" ") : String(args.selector ?? "");
  const dismiss = action === "click" && (BROWSER_DISMISS_OVERLAY_RE.test(element?.name || target) || /^[×✕✖x]$/i.test(element?.name ?? ""))
    && !BROWSER_CREDENTIAL_OR_SUBMIT_RE.test(target);
  const text = [target, element?.form, element?.container, action === "select" ? args.value : ""].join(" ").replaceAll("_", " ");
  const fallback = [args.selector, args.label, args.pageLabel].join(" ").replaceAll("_", " ");
  if (BROWSER_PAYMENT_RE.test(text) || BROWSER_PAYMENT_RE.test(fallback)) return { highRisk: true, category: "payment", reason: "支付或下单需人工接管。" };
  if (BROWSER_LOGIN_RE.test(text) && !dismiss) return { highRisk: true, category: "auth", reason: "登录或凭据需人工接管。" };
  if (BROWSER_DELETE_RE.test(text) || BROWSER_DELETE_RE.test(fallback)) return { highRisk: true, category: "delete", reason: "删除需单次审批。" };
  if (BROWSER_LOGIN_RE.test(fallback) && !dismiss && !(action === "click" && BROWSER_DISMISS_OVERLAY_RE.test(fallback)
    && !BROWSER_CREDENTIAL_OR_SUBMIT_RE.test(fallback))) return { highRisk: true, category: "auth", reason: "登录或凭据需人工接管。" };
  if (/\b(?:submit|publish|send|post message)\b|提交|发布|发送/i.test(`${target} ${fallback} ${element?.form ?? ""}`) || (action === "press" && /^enter$/i.test(String(args.value)))) {
    return { highRisk: true, category: "submit", reason: "对外提交需单次审批。" };
  }
  return normal;
}

export function browserIntent(args: Record<string, unknown>, element?: BrowserElement): ActionIntent {
  const risk = classifyBrowserActRisk(args, element).category;
  const target = String(args.selector ?? args.action);
  return {
    capability: "browser", toolName: "browser_act", environment: "host", authorization: "none",
    interaction: toolTaskContext.getStore()?.interaction ?? "foreground",
    targets: [target, `browser_act:${target}`],
    effect: risk === "auth" || risk === "payment" ? "credential" : risk === "submit" ? "external_write" : risk === "delete" ? "delete" : "write",
  };
}

/**
 * Checks whether `rawPath` resolves strictly inside `baseDir` (handling `~`, relative paths, and symlinks when present).
 */
export function isPathInsideBaseDir(rawPath: string, baseDir: string): boolean {
  const trimmed = rawPath.trim();
  const base = baseDir.trim();
  if (!trimmed || !base) return false;
  const expanded = trimmed === "~"
    ? os.homedir()
    : trimmed.startsWith("~/")
      ? path.join(os.homedir(), trimmed.slice(2))
      : trimmed;
  const resolvedBase = path.resolve(base);
  const resolvedTarget = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(resolvedBase, expanded);

  if (!isInsideRoot(resolvedTarget, resolvedBase)) return false;
  try {
    const realBase = fs.realpathSync(resolvedBase);
    for (let probe = resolvedTarget; ; probe = path.dirname(probe)) {
      const stat = fs.lstatSync(probe, { throwIfNoEntry: false });
      if (!stat) {
        if (probe === resolvedBase) return false;
        continue;
      }
      if (stat.isFile() && stat.nlink > 1) return false;
      // Permit canonical base aliases (e.g. /tmp), never link indirection below the base.
      return fs.realpathSync(probe) === path.resolve(realBase, path.relative(resolvedBase, probe));
    }
  } catch {
    return false;
  }
}

interface StoredPolicyPayload {
  schemaVersion?: number;
  profile?: unknown;
  rules?: unknown;
  updatedAt?: unknown;
}

/**
 * Persistent unified permission & trust-profile store backed by `state.json` (`kv["permission_policy_v2"]`).
 * - Zero disk writes on passive reads (`idle_zero_writes` safe).
 * - Strict mature-agent precedence: `deny` > `ask` > `allow` > TrustProfile fallback.
 * - Default profile: `"balanced"` (reversible local work & everyday personal actions flow smoothly;
 *   delete / payment / login / secret files / destructive commands stay protected).
 */
export class PermissionPolicyManager {
  constructor(
    private readonly db: Pick<KernelDatabase, "getState" | "setState" | "appendAuditEvent"> & Partial<Pick<KernelDatabase, "raw">>,
    private readonly defaultProfile: TrustProfile = DEFAULT_TRUST_PROFILE,
  ) {}

  private readonly tools = new Map<string, PermissionRuleRecord>();

  public migrateLegacyRules(legacy: readonly PermissionRuleRecord[]): void {
    const stored = this.db.getState("permission_policy_tools");
    const rules: PermissionRuleRecord[] = stored ? JSON.parse(stored) : [...legacy];
    if (!stored && rules.length) this.db.setState("permission_policy_tools", JSON.stringify(rules));
    this.tools.clear();
    for (const rule of rules) this.tools.set(rule.toolName, rule);
  }

  public toolRules(): PermissionRuleRecord[] {
    return Array.from(this.tools.values());
  }

  public toolRule(name: string): PermissionRuleRecord | null {
    return this.tools.get(name) ?? null;
  }

  public setToolRule(rule: PermissionRuleRecord): void {
    const next = new Map(this.tools).set(rule.toolName, rule);
    this.db.setState("permission_policy_tools", JSON.stringify([...next.values()]));
    this.tools.set(rule.toolName, rule);
    this.db.appendAuditEvent({ eventType: "policy.rule_updated", actor: "user", dataClass: "public",
      payload: { toolName: rule.toolName, mode: rule.mode, enabled: rule.enabled } });
  }

  public isApprovedDispatch(toolName: string, args: Record<string, unknown>, ctx: Parameters<ToolHandler["execute"]>[1], targetVersion: string): boolean {
    return Boolean(this.db.raw?.query(
      `SELECT 1 FROM approvals_executions WHERE record_kind='execution' AND session_id=? AND tool_name=?
       AND idempotency_key=? AND args_hash=? AND target_version=? AND approval_state='approved' AND execution_state='dispatching' LIMIT 1`,
    ).get(ctx.sessionId, toolName, ctx.idempotencyKey, computeApprovalBindingHash(toolName, args), targetVersion));
  }

  public evaluateIntent(intent: ActionIntent): PolicyDecision {
    const rule = intent.toolName ? this.toolRule(intent.toolName) : null;
    const targets = intent.toolName ? [...intent.targets, `tool:${intent.toolName}`, intent.toolName] : intent.targets;
    const { profile, rules } = this.loadRaw();
    return decideIntent(intent, profile, this.evaluateTargets(targets, rules), rule);
  }

  private loadRaw(): { profile: TrustProfile; rules: PersistentPermissionRule[]; updatedAt: string | null } {
    const raw = this.db.getState(STATE_KEY);
    if (!raw) {
      return { profile: this.defaultProfile, rules: [], updatedAt: null };
    }
    try {
      const parsed = JSON.parse(raw) as StoredPolicyPayload;
      const profile = VALID_TRUST_PROFILES.has(parsed.profile as TrustProfile)
        ? (parsed.profile as TrustProfile)
        : this.defaultProfile;
      const rules: PersistentPermissionRule[] = [];
      if (Array.isArray(parsed.rules)) {
        for (const item of parsed.rules) {
          if (!item || typeof item !== "object") continue;
          const r = item as Record<string, unknown>;
          const decision = r.decision as PermissionRuleDecision;
          const pattern = typeof r.pattern === "string" ? normalizePermissionPattern(r.pattern) : "";
          const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : "";
          if (!id || !pattern || !VALID_RULE_DECISIONS.has(decision)) continue;
          if (decision === "allow" && isHardRedLineAllowPattern(pattern)) continue;
          rules.push({
            id,
            decision,
            pattern,
            ...(typeof r.note === "string" && r.note.trim() ? { note: r.note.trim().slice(0, 200) } : {}),
            source: r.source === "approval_remember" || r.source === "preset" ? r.source : "user",
            createdAt: typeof r.createdAt === "string" && r.createdAt ? r.createdAt : new Date(0).toISOString(),
          });
        }
      }
      return {
        profile,
        rules,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      };
    } catch {
      throw new Error("Invalid persisted permission policy. Refusing to discard existing restrictions.");
    }
  }

  private save(state: { profile: TrustProfile; rules: PersistentPermissionRule[] }): PermissionPolicySnapshot {
    const updatedAt = new Date().toISOString();
    const payload: PermissionPolicySnapshot = {
      schemaVersion: 2,
      profile: state.profile,
      rules: state.rules,
      updatedAt,
      hardRedLines: HARD_RED_LINE_DESCRIPTIONS,
    };
    this.db.setState(STATE_KEY, JSON.stringify({
      schemaVersion: 2,
      profile: payload.profile,
      rules: payload.rules,
      updatedAt,
    }));
    return payload;
  }

  public getSnapshot(): PermissionPolicySnapshot {
    const loaded = this.loadRaw();
    return {
      schemaVersion: 2,
      profile: loaded.profile,
      rules: loaded.rules,
      updatedAt: loaded.updatedAt,
      hardRedLines: HARD_RED_LINE_DESCRIPTIONS,
    };
  }

  public getProfile(): TrustProfile {
    return this.loadRaw().profile;
  }

  public listRules(): PersistentPermissionRule[] {
    return this.loadRaw().rules;
  }

  public setProfile(profile: TrustProfile): PermissionPolicySnapshot {
    if (!VALID_TRUST_PROFILES.has(profile)) {
      throw new Error(`Invalid trust profile '${String(profile)}'; expected strict, balanced, or autonomous.`);
    }
    const cur = this.loadRaw();
    const next = this.save({ profile, rules: cur.rules });
    this.db.appendAuditEvent({
      eventType: "permission_policy.profile_updated",
      actor: "user",
      dataClass: "public",
      payload: { from: cur.profile, to: profile },
    });
    return next;
  }

  public addRule(input: {
    decision: PermissionRuleDecision;
    pattern: string;
    note?: string;
    source?: PermissionRuleSource;
  }): PersistentPermissionRule {
    if (!VALID_RULE_DECISIONS.has(input.decision)) {
      throw new Error(`Invalid rule decision '${String(input.decision)}'; expected allow, ask, or deny.`);
    }
    const pattern = normalizePermissionPattern(input.pattern);
    if (!pattern || pattern.length > 160 || /[\r\n\0]/.test(pattern)) {
      throw new Error("Permission rule pattern must be a non-empty single-line string (<= 160 chars).");
    }
    if (input.decision === "allow" && isHardRedLineAllowPattern(pattern)) {
      throw new Error(`Pattern '${pattern}' touches a hard security red-line and cannot be added as a blanket allow rule.`);
    }

    const cur = this.loadRaw();
    const filtered = cur.rules.filter((r) => r.pattern !== pattern);
    const rule: PersistentPermissionRule = {
      id: `prl_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      decision: input.decision,
      pattern,
      ...(input.note?.trim() ? { note: input.note.trim().slice(0, 200) } : {}),
      source: input.source ?? "user",
      createdAt: new Date().toISOString(),
    };
    if (filtered.length >= MAX_RULES) {
      throw new Error(`Maximum persistent permission rules (${MAX_RULES}) reached; remove unused rules first.`);
    }
    this.save({ profile: cur.profile, rules: [...filtered, rule] });
    this.db.appendAuditEvent({
      eventType: "permission_policy.rule_added",
      actor: "user",
      dataClass: "public",
      payload: { ruleId: rule.id, decision: rule.decision, pattern: rule.pattern, source: rule.source },
    });
    return rule;
  }

  public removeRule(id: string): boolean {
    const trimmed = id.trim();
    if (!trimmed) return false;
    const cur = this.loadRaw();
    const nextRules = cur.rules.filter((r) => r.id !== trimmed);
    if (nextRules.length === cur.rules.length) return false;
    this.save({ profile: cur.profile, rules: nextRules });
    this.db.appendAuditEvent({
      eventType: "permission_policy.rule_removed",
      actor: "user",
      dataClass: "public",
      payload: { ruleId: trimmed },
    });
    return true;
  }

  /**
   * Evaluates persistent rules against one or more candidate target keys with strict precedence:
   * `deny` > `ask` > `allow`.
   */
  public evaluateTargets(targets: readonly string[], rules = this.loadRaw().rules): { decision: PermissionRuleDecision; rule: PersistentPermissionRule } | null {
    const cleanTargets = targets.map(normalizePermissionPattern).filter(Boolean);
    if (cleanTargets.length === 0) return null;
    if (rules.length === 0) return null;

    for (const decision of ["deny", "ask", "allow"] as const) {
      for (const rule of rules) {
        if (rule.decision !== decision) continue;
        if (cleanTargets.some((t) => matchPermissionPattern(rule.pattern, t))) {
          return { decision, rule };
        }
      }
    }
    return null;
  }
}

export function decideIntent(
  intent: ActionIntent,
  profile: TrustProfile,
  match?: ReturnType<PermissionPolicyManager["evaluateTargets"]>,
  tool?: PermissionRuleRecord | null,
): PolicyDecision {
  const { effect, environment, authorization, targets, capability } = intent;
  const deny = (reasonCode: string): PolicyDecision => ({ decision: "deny", reasonCode });
  if (intent.hardDeny) return deny(intent.hardDeny);
  if (!targets.length || targets.some(t => !t.trim())) return deny("empty_target");
  if (effect === "privileged") return deny("privileged");
  if (capability === "fs" && targets.some(t => isSensitiveLocalPath(t)
    || (effect !== "read" && /(?:^|\/)assistant\/src\/kernel(?:\/|$)/i.test(t)))) return deny("sensitive_path");
  if (effect === "credential" && capability !== "browser" && capability !== "pim") return deny("credential_access");
  if (tool && (!tool.enabled || tool.mode === "deny")) return deny("tool_disabled");
  if (match?.decision === "deny") return { ...deny("persistent_deny"), ruleId: match.rule.id };
  if (effect === "credential") return { decision: "handoff", reasonCode: "manual_handoff" };

  let result: PolicyDecision;
  if (effect === "delete" || effect === "external_write" || intent.requiresConfirmation) {
    result = { decision: "ask", reasonCode: "single_approval" };
  } else if (match?.decision === "ask" || tool?.mode === "single_approval") {
    result = { decision: "ask", reasonCode: "explicit_ask", ruleId: match?.rule.id };
  } else if (authorization === "explicit" || (match?.decision === "allow"
    && match.rule.pattern === normalizePermissionPattern(intent.grantTarget ?? (targets.length === 1 ? targets[0]! : "")))) {
    result = { decision: "allow", reasonCode: "target_grant", ruleId: match?.rule.id };
  } else {
    const personal = capability === "fs" && intent.toolName !== "workspace_write" && !targets.every(t => t.startsWith("workspace:"));
    const auto = effect === "read" || (profile !== "strict" && (effect === "execute"
      ? environment === "isolated" || (capability === "acp" && profile === "autonomous" && intent.interaction === "foreground")
      : !personal || profile === "autonomous" || authorization === "task"));
    result = { decision: auto ? "allow" : "ask", reasonCode: auto ? "profile_allow" : "approval_required" };
  }
  if (environment === "readonly" && effect !== "read") return deny("readonly_write_blocked");
  return result;
}

/** Kernel-compatible view. Legacy state is imported once and never written again. */
export class AgentPolicyStore extends PermissionPolicyStore {
  constructor(db: KernelDatabase, private readonly policy: PermissionPolicyManager) {
    super(db);
    policy.migrateLegacyRules(db.listPermissionRules());
  }

  override getRule(name: string) { return this.policy.toolRule(name); }
  override listRules() { return this.policy.toolRules(); }
  override setRule(d: ToolDescriptor, params: Parameters<PermissionPolicyStore["setRule"]>[1]) {
    if (!["deny", "auto_allow", "scoped", "single_approval"].includes(params.mode)
      || (d.forbidAutoAllow && ["auto_allow", "scoped"].includes(params.mode))) {
      throw new Error(`Invalid permission mode for ${d.name}: ${params.mode}`);
    }
    const rule = { ...params, toolName: d.name, scope: params.scope ?? {}, updatedAt: new Date().toISOString() };
    this.policy.setToolRule(rule);
    return rule;
  }

  override resolveEffectivePermission(d: ToolDescriptor) {
    const effective = super.resolveEffectivePermission(d);
    if (!effective.enabled || effective.mode === "deny") return effective;
    const verdict = this.policy.evaluateTargets([d.name, `tool:${d.name}`]);
    if (verdict?.decision === "deny") return { ...effective, mode: "deny" as const, enabled: false };
    if (d.defaultPermission === "scoped" && !d.forbidAutoAllow) {
      return { ...effective, mode: "scoped" as const };
    }
    return verdict?.decision === "ask" ? { ...effective, mode: "single_approval" as const } : effective;
  }
}

const SHARED_PIM_TARGET = /@|共享|跨[账帳][号號]|外[发發]|家庭|家人|团队|團隊|公司|[协協]作|\b(?:shared|external|family|team|workgroup)\b/i;

export function withToolPolicy(handler: ToolHandler, policy: PermissionPolicyManager): ToolHandler {
  const { name } = handler.descriptor;
  const localRead = name === "local_fs_read";
  if (!localRead && handler.descriptor.defaultPermission !== "scoped") return handler;
  const evaluate = (args: Record<string, unknown>) => {
    const context = toolTaskContext.getStore();
    const calendar = name === "calendar_create_event";
    const pim = calendar || name === "reminder_agent_inbox";
    const target = calendar ? String(args.calendarName ?? "").trim() || "默认"
      : String(args.path ?? (localRead ? "~" : args.targetList) ?? (pim ? "Agent Inbox" : args.action ?? name)).trim();
    const defaultCalendar = calendar && /^(?:默认|default)$/i.test(target);
    const effect = args.action === "delete" ? "delete" : localRead || args.action === "list" ? "read"
      : pim && SHARED_PIM_TARGET.test(target.normalize("NFKC").replaceAll("_", " ")) ? "external_write" : "write";
    return policy.evaluateIntent({
      capability: pim ? "pim" : "fs",
      toolName: name, effect, requiresConfirmation: defaultCalendar, targets: [target, `${name}:${target}`], grantTarget: `${name}:${target}`,
      environment: "host", authorization: pim ? context?.authorization ?? "none" : "none", interaction: context?.interaction ?? "foreground",
    });
  };
  return {
    ...handler,
    descriptor: { ...handler.descriptor, defaultPermission: "scoped" },
    checkScope(args, scope) {
      const verdict = evaluate(args);
      if (verdict.decision !== "allow") return scopeResult(verdict);
      return handler.checkScope?.(args, scope) ?? { allowed: true };
    },
    async execute(args, ctx) {
      const verdict = evaluate(args);
      if (verdict.decision === "deny" || verdict.decision === "handoff") throw new Error(verdict.reasonCode);
      return handler.execute(args, ctx);
    },
  };
}
