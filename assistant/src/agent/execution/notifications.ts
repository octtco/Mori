import { isIPv4 } from "node:net";
import type { CredentialBroker, CredentialLookupResult } from "../../kernel/cred_broker.ts";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { NotificationTarget, RuntimeEvent } from "../../types.ts";
import type { AssistantRuntime } from "../core/turn_loop.ts";
import { getCurrentTraceContext, isValidTraceId, newSpanId, newTraceId, parseTraceCarrier, runWithTraceContext } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";

export interface BarkNotificationSettings {
  enabled: boolean; serverUrl: string; group: string;
  notifyOnWorkCompleted: boolean; notifyOnWorkPaused: boolean;
  notifyOnApprovalRequired: boolean; notifyOnClarification: boolean;
  quietHoursStart: string | null; quietHoursEnd: string | null;
}
export type BarkSettingsSnapshot = BarkNotificationSettings & {
  deviceKeyPresent: boolean; deviceKeySource: CredentialLookupResult["source"]; deviceKeyMasked: string | null;
};
const DEFAULTS: BarkNotificationSettings = {
  enabled: false, serverUrl: "https://api.day.app", group: "PersonalAgent",
  notifyOnWorkCompleted: true, notifyOnWorkPaused: true, notifyOnApprovalRequired: true, notifyOnClarification: true,
  quietHoursStart: null, quietHoursEnd: null,
};
const TOGGLES = {
  work_completed: "notifyOnWorkCompleted", work_paused: "notifyOnWorkPaused",
  approval_required: "notifyOnApprovalRequired", clarification: "notifyOnClarification",
} as const;
type Kind = keyof typeof TOGGLES;
const STATE_KEY = "bark_settings_v1";

function isLocalHost(host: string): boolean {
  if (host === "localhost" || host === "[::1]") return true;
  if (!isIPv4(host)) return false;
  const [a, b = 0] = host.split(".").map(Number);
  return a === 127 || a === 10 || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

function serverUrl(value: string): string {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (!url?.hostname || url.username || url.password) throw new Error("Bark 服务地址无效或含登录凭据。");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost(url.hostname))) {
    throw new Error("Bark 仅允许 HTTPS 或本机及内网 HTTP 地址。");
  }
  return url.href.replace(/\/+$/, "");
}

const APP_URL_SCHEME = "personalagent";

/** V1.3 §1.3 / V04: automatic Bark pushes ALWAYS emit fixed, non-sensitive status copy + entry-only app deep link. */
const FIXED_AUTOMATIC_PUSH: Record<Kind, { title: string; body: string; url: string; level: "active" | "timeSensitive" }> = {
  approval_required: {
    title: "Alcor · 待你确认",
    body: "有一项受控操作等待你在 App 内确认。",
    url: `${APP_URL_SCHEME}://inbox`,
    level: "timeSensitive",
  },
  clarification: {
    title: "Alcor · 需要补充说明",
    body: "有一项后台任务等待你在 App 内回复。",
    url: `${APP_URL_SCHEME}://chat`,
    level: "timeSensitive",
  },
  work_completed: {
    title: "Alcor · 任务已完成",
    body: "有一项后台任务已完成，请在 App 内查看结果。",
    url: `${APP_URL_SCHEME}://chat`,
    level: "active",
  },
  work_paused: {
    title: "Alcor · 任务已暂停",
    body: "有一项后台任务暂停或需要核实，请在 App 内查看。",
    url: `${APP_URL_SCHEME}://inbox`,
    level: "timeSensitive",
  },
};

const FIXED_TEST_PUSH = {
  title: "Alcor · 测试推送",
  body: "Bark 移动端推送通道已连通。",
  url: `${APP_URL_SCHEME}://settings`,
  level: "active" as const,
};

const BARK_APNS_HEX_TOKEN_RE = /^[0-9a-f]{64}$/i;
const MAX_BARK_ERROR_DETAIL_CHARS = 240;

export function normalizeBarkDeviceKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = URL.canParse(trimmed) ? new URL(trimmed) : null;
    if (!parsed) throw new Error("Bark Device Key 链接无效，请填写 Bark 首页推送链接或短 Device Key。");
    const firstSegment = parsed.pathname.split("/").map((s) => s.trim()).filter(Boolean)[0] ?? "";
    let decoded = firstSegment;
    try { decoded = decodeURIComponent(firstSegment).trim(); } catch { /* keep raw segment */ }
    if (!decoded || decoded.toLowerCase() === "push") {
      throw new Error("Bark 链接中未包含有效的 Device Key，请粘贴 Bark 首页的推送链接或直接填写短 Device Key。");
    }
    candidate = decoded;
  }
  if (BARK_APNS_HEX_TOKEN_RE.test(candidate)) {
    throw new Error("检测到 64 位十六进制 APNs Device Token，请填写 Bark 首页推送链接里的短 Device Key（约 22 位字母数字），而非设置里的 Device Token。");
  }
  return candidate;
}

function redactBarkDetail(text: string, deviceKey: string): string {
  let cleaned = text.replace(/\s+/g, " ").trim();
  if (deviceKey && deviceKey.length >= 4) {
    cleaned = cleaned.split(deviceKey).join("[REDACTED]");
    const encoded = encodeURIComponent(deviceKey);
    if (encoded !== deviceKey) cleaned = cleaned.split(encoded).join("[REDACTED]");
  }
  return cleaned.slice(0, MAX_BARK_ERROR_DETAIL_CHARS).trim();
}

async function readBarkErrorDetail(response: Response, deviceKey: string): Promise<string | null> {
  let raw = "";
  try { raw = (await response.text()).trim(); } catch { return null; }
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const msg = (parsed as { message?: unknown }).message;
  if (typeof msg !== "string" || !msg.trim()) return null;
  const redacted = redactBarkDetail(msg, deviceKey);
  return redacted || null;
}

function quietTime(value: string | null): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error("免打扰时间须为 HH:MM。");
  return value;
}

function settingsFrom(patch: Partial<BarkNotificationSettings>, base = DEFAULTS): BarkNotificationSettings {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("无效的 Bark 设置。");
  const next = { ...base };
  for (const key of ["enabled", ...Object.values(TOGGLES)] as const) {
    if (patch[key] === undefined) continue;
    if (typeof patch[key] !== "boolean") throw new Error(`Invalid ${key}.`);
    next[key] = patch[key];
  }
  if (patch.serverUrl !== undefined) next.serverUrl = serverUrl(patch.serverUrl);
  if (patch.group !== undefined) {
    if (typeof patch.group !== "string") throw new Error("无效的 Bark 分组。");
    next.group = patch.group.trim() || DEFAULTS.group;
  }
  if (patch.quietHoursStart !== undefined) next.quietHoursStart = quietTime(patch.quietHoursStart);
  if (patch.quietHoursEnd !== undefined) next.quietHoursEnd = quietTime(patch.quietHoursEnd);
  return next;
}

export class NotificationManager {
  private readonly now: () => Date;
  private readonly recent = new Map<string, number>();
  private attempts: number[] = [];
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: {
    db: KernelDatabase; credBroker: CredentialBroker; runtime: Pick<AssistantRuntime, "subscribe">;
    fetchImpl?: typeof fetch; now?: () => Date;
    traceStore?: TraceStore;
    /** Reserved multi-device focus-aware push suppression hook (Phase 1.5 / multi-device presence). */
    isAnyDeviceFocused?: () => boolean;
    /** Reserved multi-device notification targets registry (Bark / APNs / desktop). */
    targets?: NotificationTarget[];
  }) {
    this.now = deps.now ?? (() => new Date());
    this.unsubscribe = deps.runtime.subscribe((event) => {
      void this.onEvent(event).catch(() => undefined);
    });
  }

  public dispose(): void { this.unsubscribe(); }

  private settings(): BarkNotificationSettings {
    return settingsFrom(JSON.parse(this.deps.db.getState(STATE_KEY) ?? "{}"));
  }

  public getSnapshot(): BarkSettingsSnapshot {
    const key = this.deps.credBroker.getSecretStatus("BARK_DEVICE_KEY");
    return { ...this.settings(), deviceKeyPresent: key.present, deviceKeySource: key.source, deviceKeyMasked: key.maskedPreview };
  }

  public updateSettings(patch: Partial<BarkNotificationSettings> & { deviceKey?: string; clearDeviceKey?: boolean }): BarkSettingsSnapshot {
    const next = settingsFrom(patch, this.settings());
    if (patch.clearDeviceKey !== undefined && typeof patch.clearDeviceKey !== "boolean") throw new Error("无效的密钥清除选项。");
    if (patch.deviceKey !== undefined && typeof patch.deviceKey !== "string") throw new Error("Device Key 无效。");
    const normalizedKey = patch.clearDeviceKey !== true && patch.deviceKey !== undefined
      ? normalizeBarkDeviceKey(patch.deviceKey)
      : "";
    try {
      if (patch.clearDeviceKey === true) this.deps.credBroker.deleteManagedSecret("BARK_DEVICE_KEY");
      else if (normalizedKey) this.deps.credBroker.setManagedSecret("BARK_DEVICE_KEY", normalizedKey);
    } catch { throw new Error("无法更新 Bark Device Key。"); }
    this.deps.db.setState(STATE_KEY, JSON.stringify(next));
    return this.getSnapshot();
  }

  public isInQuietHours(now = this.now(), settings = this.settings()): boolean {
    const { quietHoursStart: start, quietHoursEnd: end } = settings;
    if (!start || !end) return false;
    const time = [now.getHours(), now.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
    return start <= end ? time >= start && time < end : time >= start || time < end;
  }

  private extractOriginFromContainer(container: unknown): { traceId: string; spanId: string | null } | null {
    const parsed = parseTraceCarrier(container);
    if (parsed.valid && parsed.carrier) return { traceId: parsed.carrier.traceId, spanId: parsed.carrier.originSpanId };
    if (container && typeof container === "object") {
      const tid = (container as Record<string, unknown>).traceId;
      if (typeof tid === "string" && isValidTraceId(tid)) return { traceId: tid, spanId: null };
    }
    const active = getCurrentTraceContext();
    return active?.traceId ? { traceId: active.traceId, spanId: active.spanId } : null;
  }

  private async onEvent(event: RuntimeEvent) {
    if (this.deps.db.getState("restore_paused") === "true") return;
    if (event.type === "tool.completed" && event.approval?.status === "pending") {
      const origin = this.extractOriginFromContainer(event.approval.details);
      return this.automatic("approval_required", `approval:${event.approval.id}`, {
        origin,
        sessionId: event.sessionId,
        messageId: event.messageId,
        approvalId: event.approval.id,
      });
    }
    if (event.type === "inbox.updated") {
      const row = this.deps.db.raw.query<{ id: string; session_id: string; task_id: string | null; kind: string; status: string; details_json: string }, [string]>(
        "SELECT id, session_id, task_id, kind, status, details_json FROM approvals_executions WHERE id = ? AND record_kind = 'approval'",
      ).get(event.approvalId);
      if (!row || row.status !== "pending") return;
      let details: Record<string, unknown> = {};
      try { details = JSON.parse(row.details_json || "{}") as Record<string, unknown>; } catch { /* ignore malformed details */ }
      if (details.barkNotified === true) return;
      if (details.acpPermission || row.kind === "unknown_side_effect" || details.docKey) {
        return this.automatic("approval_required", `approval:${row.id}`, {
          origin: this.extractOriginFromContainer(details),
          sessionId: row.session_id,
          taskId: row.task_id,
          approvalId: row.id,
        });
      }
      return;
    }
    if (event.type !== "message.created") return;
    const { id, sessionId, metadata } = event.message;
    const msgOrigin = this.extractOriginFromContainer(metadata);
    if (metadata.workerDeliveryBatch) {
      const batch = metadata.workerDeliveryBatch as { deliveryBatchId: string; items: Array<{ workSessionId: string; finalStatus: string }> };
      if (!batch.items.length || !batch.items.every((item) => item.finalStatus === "completed")) return;
      return this.automatic("work_completed", "batch:" + batch.deliveryBatchId, {
        origin: msgOrigin, sessionId, messageId: id, taskId: batch.items[0]!.workSessionId,
      });
    }
    if (metadata.workClarification) {
      const wc = metadata.workClarification as { workSessionId?: string };
      return this.automatic("clarification", `clarification:${id}`, {
        origin: msgOrigin,
        sessionId,
        messageId: id,
        taskId: wc?.workSessionId ?? null,
      });
    }
    const digest = metadata.workerDigest as { workSessionId?: string; finalStatus?: string; approvalId?: string; approvalAlreadyNotified?: boolean } | undefined;
    // The coordinator emits inbox.updated after committing the inline card.
    if (digest?.approvalAlreadyNotified || (digest?.approvalId && metadata.inlineApprovals)) return;
    if (digest?.approvalId && !this.deps.db.raw.query("SELECT 1 FROM approvals_executions WHERE id=? AND status='pending'").get(digest.approvalId)) return;
    if (digest?.approvalId) return this.automatic("approval_required", "approval:" + digest.approvalId, {
      origin: msgOrigin, sessionId, messageId: id, taskId: digest.workSessionId, approvalId: digest.approvalId,
    });
    const status = digest?.finalStatus;
    if (!status || !["completed", "paused", "unknown", "failed"].includes(status)) return;
    let origin = msgOrigin;
    if (!origin && digest?.workSessionId) {
      const latestAttempt = this.deps.db.listWorkAttempts(digest.workSessionId, 1)[0];
      if (latestAttempt?.briefJson) {
        try { origin = this.extractOriginFromContainer(JSON.parse(latestAttempt.briefJson)); } catch { /* ignore */ }
      }
    }
    const completed = status === "completed";
    return this.automatic(completed ? "work_completed" : "work_paused", `work:${digest?.workSessionId ?? id}:${status}`, {
      origin,
      sessionId,
      messageId: id,
      taskId: digest?.workSessionId ?? null,
    });
  }

  private audit(outcome: "sent" | "failed" | "suppressed", kind: Kind | "test", reason?: string) {
    this.deps.db.appendAuditEvent({ eventType: `notification.bark_${outcome}`, actor: "system", payload: { kind, reason } });
  }

  public listReservedTargets(): NotificationTarget[] {
    return [...(this.deps.targets ?? [])];
  }

  private async automatic(
    kind: Kind,
    key: string,
    ctx: { origin?: { traceId: string; spanId: string | null } | null; sessionId?: string | null; messageId?: string | null; taskId?: string | null; approvalId?: string | null } = {},
  ) {
    const settings = this.settings(), now = this.now(), time = now.getTime();
    const traceStore = this.deps.traceStore;
    const notifTraceId = traceStore ? newTraceId() : null;
    const notifSpanId = traceStore ? newSpanId() : null;
    if (traceStore && notifTraceId && notifSpanId) {
      traceStore.startRun({
        traceId: notifTraceId,
        rootKind: "notification_delivery",
        sessionId: ctx.sessionId ?? null,
        messageId: ctx.messageId ?? null,
        taskId: ctx.taskId ?? null,
      });
      traceStore.startSpan({
        spanId: notifSpanId,
        traceId: notifTraceId,
        kind: "notification",
        name: `notification.bark.${kind}`,
        status: "running",
        sessionId: ctx.sessionId ?? null,
        messageId: ctx.messageId ?? null,
        taskId: ctx.taskId ?? null,
        approvalId: ctx.approvalId ?? null,
        summary: { target: "bark", kind, dedupeKey: key },
      });
      if (ctx.origin?.traceId && isValidTraceId(ctx.origin.traceId)) {
        traceStore.addLink({
          fromTraceId: ctx.origin.traceId,
          toTraceId: notifTraceId,
          fromSpanId: ctx.origin.spanId,
          toSpanId: notifSpanId,
          relation: "notification_for",
          metadata: { kind, dedupeKey: key },
        });
      }
    }
    const finishNotifTrace = (outcome: "sent" | "failed" | "suppressed", extra: Record<string, unknown> = {}) => {
      if (!traceStore || !notifTraceId || !notifSpanId) return;
      traceStore.finishSpan({
        spanId: notifSpanId,
        traceId: notifTraceId,
        status: outcome === "failed" ? "error" : outcome === "suppressed" ? "skipped" : "ok",
        errorCode: outcome === "failed" ? "notification.bark_failed" : null,
        summaryPatch: { outcome, ...extra },
      });
      traceStore.finishRun(notifTraceId, outcome === "failed" ? "error" : "ok");
    };
    const run = async () => {
      const suppress = (reason: string) => {
        this.audit("suppressed", kind, reason);
        finishNotifTrace("suppressed", { reason });
      };
      if (!settings.enabled) return suppress("disabled");
      if (!settings[TOGGLES[kind]]) return suppress("event_disabled");
      if (this.deps.isAnyDeviceFocused?.()) return suppress("active_device_focused");
      if (this.isInQuietHours(now, settings)) return suppress("quiet_hours");
      if (!this.deps.credBroker.getSecretStatus("BARK_DEVICE_KEY").present) return suppress("missing_key");
      for (const [id, at] of this.recent) if (time - at >= 60_000) this.recent.delete(id);
      if (this.recent.has(key)) return suppress("dedupe");
      this.attempts = this.attempts.filter((at) => time - at < 600_000);
      if (this.attempts.length >= 10) return suppress("rate_limit");
      // Reserve before awaiting fetch so bursts cannot bypass either limit.
      this.recent.set(key, time);
      this.attempts.push(time);
      // The work pause can race the network response. Reserve this approval before dispatch.
      if (ctx.approvalId) {
        this.deps.db.raw.query(`UPDATE approvals_executions SET details_json=json_set(details_json,'$.barkNotified',json('true'))
          WHERE id=? AND record_kind='approval' AND status='pending'`).run(ctx.approvalId);
      }
      try {
        const res = await this.deliver(settings, kind);
        finishNotifTrace("sent", { httpStatus: res.httpStatus ?? 200 });
      } catch (err) {
        finishNotifTrace("failed", { error: (err instanceof Error ? err.message : String(err)).slice(0, 240) });
        throw err;
      }
    };
    if (notifTraceId && notifSpanId) {
      return runWithTraceContext({ traceId: notifTraceId, spanId: notifSpanId, rootKind: "notification_delivery" }, run);
    }
    return run();
  }

  public async sendTestPush() {
    const traceStore = this.deps.traceStore;
    const origin = getCurrentTraceContext();
    const notifTraceId = traceStore ? newTraceId() : null;
    const notifSpanId = traceStore ? newSpanId() : null;
    if (traceStore && notifTraceId && notifSpanId) {
      traceStore.startRun({ traceId: notifTraceId, rootKind: "notification_delivery" });
      traceStore.startSpan({
        spanId: notifSpanId,
        traceId: notifTraceId,
        kind: "notification",
        name: "notification.bark.test",
        status: "running",
        summary: { target: "bark", kind: "test" },
      });
      if (origin?.traceId && isValidTraceId(origin.traceId)) {
        traceStore.addLink({ fromTraceId: origin.traceId, toTraceId: notifTraceId, fromSpanId: origin.spanId, toSpanId: notifSpanId, relation: "notification_for", metadata: { kind: "test" } });
      }
    }
    const exec = async () => {
      try {
        const res = await this.deliver(this.settings(), "test");
        if (traceStore && notifTraceId && notifSpanId) {
          traceStore.finishSpan({ spanId: notifSpanId, traceId: notifTraceId, status: "ok", summaryPatch: { outcome: "sent", httpStatus: res.httpStatus ?? 200 } });
          traceStore.finishRun(notifTraceId, "ok");
        }
        return { sent: true };
      } catch (err) {
        if (traceStore && notifTraceId && notifSpanId) {
          traceStore.finishSpan({ spanId: notifSpanId, traceId: notifTraceId, status: "error", errorCode: "notification.bark_failed", summaryPatch: { outcome: "failed", error: (err instanceof Error ? err.message : String(err)).slice(0, 240) } });
          traceStore.finishRun(notifTraceId, "error");
        }
        throw err;
      }
    };
    return notifTraceId && notifSpanId
      ? runWithTraceContext({ traceId: notifTraceId, spanId: notifSpanId, rootKind: "notification_delivery" }, exec)
      : exec();
  }

  private async deliver(settings: BarkNotificationSettings, kind: Kind | "test") {
    const deviceKey = this.deps.credBroker.getManagedSecret("BARK_DEVICE_KEY");
    if (!deviceKey) throw new Error("请先设置 Bark Device Key。");
    const url = new URL(settings.serverUrl);
    url.pathname = url.pathname.replace(/\/+$/, "") + "/push";
    const copy = kind === "test" ? FIXED_TEST_PUSH : FIXED_AUTOMATIC_PUSH[kind];
    let response: Response;
    try {
      response = await (this.deps.fetchImpl ?? fetch)(url.href, {
        method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ device_key: deviceKey, title: copy.title, body: copy.body, group: settings.group, level: copy.level, url: copy.url }),
        signal: AbortSignal.timeout(10_000), redirect: "error",
      });
    } catch {
      this.audit("failed", kind, "network");
      throw new Error("Bark 推送失败，请检查网络和服务地址。");
    }
    if (!response.ok) {
      const detail = await readBarkErrorDetail(response, deviceKey);
      const reason = detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`;
      this.audit("failed", kind, reason);
      if (detail && /failed to get device token/i.test(detail)) {
        throw new Error(`Bark 推送失败 (HTTP ${response.status})：未找到对应设备密钥，请确认填写的是 Bark 首页的 Device Key 而非 Device Token。`);
      }
      if (detail) {
        throw new Error(`Bark 推送失败 (HTTP ${response.status})：${detail}`);
      }
      throw new Error(`Bark 推送失败 (HTTP ${response.status})。`);
    }
    this.audit("sent", kind);
    return { sent: true, httpStatus: response.status };
  }
}
