import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";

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
  category?: "delete" | "payment" | "login";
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
  "提权与远端不可逆写操作（sudo / su / git push / npm publish / 外部 POST·DELETE）始终需审批",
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
  /(?:\b(?:log[-_\s]?in|login|sign[-_\s]?in|signin|sign[-_\s]?up|signup|password|passwd|passcode|otp|2fa|totp|mfa|captcha|verify[-_\s]?code|auth[-_\s]?code|authorize|oauth|sso|passkey)\b|登录|登入|注册账号|输入密码|密码|验证码|二次验证|双重验证|授权登录|扫码登录|人机验证)/i;

const BROWSER_DISMISS_OVERLAY_RE =
  /(?:\b(?:close|dismiss|skip|cancel|later|not[-_\s]?now|no[-_\s]?thanks|maybe[-_\s]?later|escape|esc)\b|关闭|关掉|叉掉|跳过|暂不|稍后|以后再说|先逛逛|取消)/i;

const BROWSER_CREDENTIAL_OR_SUBMIT_RE =
  /(?:\b(?:password|passwd|passcode|otp|2fa|totp|mfa|captcha|verify[-_\s]?code|auth[-_\s]?code|oauth|sso|passkey|submit|confirm|authorize)\b|密码|验证码|二次验证|双重验证|人机验证|授权|扫码|提交|确认登录|立即登录|手机登录|注册账号)/i;

const BROWSER_LOW_RISK_ACTIONS = new Set(["scroll", "wait", "resume"]);

/**
 * Classifies whether a `browser_act` call touches Delete, Payment, or Login/Auth flows.
 * Under `balanced` / `autonomous` profiles, normal browsing/clicking/scrolling/filling auto-allows,
 * while Delete / Payment / Login actions ALWAYS escalate to Inbox single approval (or hand_off).
 */
export function classifyBrowserActRisk(args: Record<string, unknown>): BrowserActRiskVerdict {
  const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
  if (BROWSER_LOW_RISK_ACTIONS.has(action)) {
    return { highRisk: false };
  }

  const fields = [
    typeof args.label === "string" ? args.label : "",
    typeof args.selector === "string" ? args.selector : "",
    typeof args.pageLabel === "string" ? args.pageLabel : "",
    // Only inspect `value` for dropdown `select` choices (never free-text search queries in `fill`).
    action === "select" ? (typeof args.value === "string" ? args.value : "") : "",
  ].filter(Boolean);
  const combined = fields.join(" ");
  if (!combined) return { highRisk: false };

  if (BROWSER_PAYMENT_RE.test(combined)) {
    return {
      highRisk: true,
      category: "payment",
      reason: "检测到网页交互涉及支付/下单/转账操作，按安全红线需单次审批（支付步骤建议改用 browser_read(action='hand_off') 手动完成）。",
    };
  }
  const isEscapePress = action === "press" && /^(?:escape|esc)$/i.test(typeof args.value === "string" ? args.value.trim() : "");
  const isDismissOverlay =
    (action === "click" || isEscapePress)
    && BROWSER_DISMISS_OVERLAY_RE.test(combined)
    && !BROWSER_CREDENTIAL_OR_SUBMIT_RE.test(combined)
    && !BROWSER_DELETE_RE.test(combined);
  if (BROWSER_LOGIN_RE.test(combined) && !isDismissOverlay) {
    return {
      highRisk: true,
      category: "login",
      reason: "检测到网页交互涉及登录/密码/验证码/授权操作，按安全红线需单次审批（登录与 2FA 建议改用 browser_read(action='hand_off') 手动完成）。",
    };
  }
  if (BROWSER_DELETE_RE.test(combined)) {
    return {
      highRisk: true,
      category: "delete",
      reason: "检测到网页交互涉及删除/注销/清空等不可逆操作，按安全红线需单次审批确认。",
    };
  }
  return { highRisk: false };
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

  const checkContain = (ancestor: string, target: string): boolean => {
    const rel = path.relative(ancestor, target);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };

  if (!checkContain(resolvedBase, resolvedTarget)) return false;

  // Verify symlink realpath when both paths exist on disk so symlink escapes outside cwd are rejected.
  try {
    const realBase = fs.existsSync(resolvedBase) ? fs.realpathSync(resolvedBase) : resolvedBase;
    let probe = resolvedTarget;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const realProbe = fs.existsSync(probe) ? fs.realpathSync(probe) : probe;
    return checkContain(realBase, realProbe);
  } catch {
    // Fall back to lexical containment check if filesystem metadata cannot be resolved.
    return checkContain(resolvedBase, resolvedTarget);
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
    private readonly db: Pick<KernelDatabase, "getState" | "setState" | "appendAuditEvent">,
    private readonly defaultProfile: TrustProfile = DEFAULT_TRUST_PROFILE,
  ) {}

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
        rules: rules.slice(0, MAX_RULES),
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      };
    } catch {
      // Corrupt state falls back cleanly to safe defaults without crashing runtime.
      return { profile: this.defaultProfile, rules: [], updatedAt: null };
    }
  }

  private save(state: { profile: TrustProfile; rules: PersistentPermissionRule[] }): PermissionPolicySnapshot {
    const updatedAt = new Date().toISOString();
    const payload: PermissionPolicySnapshot = {
      schemaVersion: 2,
      profile: state.profile,
      rules: state.rules.slice(0, MAX_RULES),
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
  public evaluateTargets(targets: readonly string[]): { decision: PermissionRuleDecision; rule: PersistentPermissionRule } | null {
    const cleanTargets = targets.map(normalizePermissionPattern).filter(Boolean);
    if (cleanTargets.length === 0) return null;
    const rules = this.loadRaw().rules;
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
