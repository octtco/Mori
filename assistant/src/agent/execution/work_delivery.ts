import { randomUUID } from "node:crypto";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { SessionRecord, StructuredFactCard, TraceRootKind } from "../../types.ts";
import type { AssistantRuntime } from "../core/turn_loop.ts";
import { buildTraceCarrier } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";
import { buildWorkNotice, sanitizePauseSummary } from "./work_notice.ts";
import type { WorkTaskSpec } from "./work_sessions.ts";

type DeliveryTrace = { traceId: string; spanId: string; rootKind: TraceRootKind };
export interface WorkDeliveryIntent {
  eventId: string;
  deliveryKey: string;
  attentionLevel: "L0" | "L1" | "L2";
  kind: "completed" | "paused" | "clarification" | "waiting_for_device" | "failed" | "cancelled";
  state: "pending" | "claimed" | "delivered" | "suppressed";
  batchId?: string | null;
  leaseUntil?: string | null;
  deliveredMessageId?: string | null;
  approvalId?: string | null;
  approvalAlreadyNotified?: boolean;
  factCard?: StructuredFactCard;
  summaryPayload?: { output: string; length: number; artifactId?: string; trace?: DeliveryTrace; midTaskDisconnect?: boolean };
  createdAt: string;
  updatedAt: string;
}

export function parseDeliveryIntent(raw: WorkDeliveryIntent | null | undefined): WorkDeliveryIntent | null {
  if (!raw) return null;
  const p = raw.summaryPayload, card = raw.factCard;
  if (typeof raw.eventId !== "string" || !raw.eventId || typeof raw.deliveryKey !== "string"
    || !["pending", "claimed", "delivered", "suppressed"].includes(raw.state)
    || !["completed", "paused", "clarification", "waiting_for_device", "failed", "cancelled"].includes(raw.kind)
    || !["L0", "L1", "L2"].includes(raw.attentionLevel)
    || (raw.attentionLevel !== "L0" && (raw.kind === "completed") !== (raw.attentionLevel === "L1"))
    || (raw.attentionLevel === "L0" && raw.state !== "suppressed")
    || typeof raw.createdAt !== "string" || typeof raw.updatedAt !== "string"
    || !Number.isFinite(Date.parse(raw.createdAt)) || !Number.isFinite(Date.parse(raw.updatedAt))
    || (raw.state === "claimed" && (!raw.batchId || !Number.isFinite(Date.parse(raw.leaseUntil ?? ""))))
    || [raw.batchId, raw.leaseUntil, raw.deliveredMessageId, raw.approvalId].some((v) => v != null && typeof v !== "string")
    || (raw.state === "delivered" && !raw.deliveredMessageId)
    || (p != null && (typeof p.output !== "string" || !Number.isSafeInteger(p.length) || p.length < p.output.length
      || (p.artifactId !== undefined && typeof p.artifactId !== "string")
      || (p.trace && (typeof p.trace.traceId !== "string" || typeof p.trace.spanId !== "string"))))
    || (card != null && (card.kind !== "work_session" || !Array.isArray(card.items)
      || card.items.some((item) => !item || typeof item.label !== "string" || typeof item.status !== "string")))) return null;
  return { ...raw, approvalAlreadyNotified: raw.approvalAlreadyNotified === true };
}

export function isPending(intent?: WorkDeliveryIntent | null): intent is WorkDeliveryIntent & { state: "pending" | "claimed" } {
  return intent?.state === "pending" || intent?.state === "claimed";
}

export function suppressDelivery(spec: WorkTaskSpec) {
  if (isPending(spec.deliveryIntent)) {
    Object.assign(spec.deliveryIntent, { state: "suppressed", leaseUntil: null, updatedAt: new Date().toISOString() });
    delete spec.deliveryIntent.summaryPayload;
  }
}

export function deliveryKey(id: string, revision: number | undefined, eventId: string) {
  return `${id}:${revision ?? 1}:${eventId}`;
}

export function deliveryIntent(session: SessionRecord, kind: WorkDeliveryIntent["kind"], silent = false, attemptId?: string): WorkDeliveryIntent {
  const now = new Date().toISOString();
  const eventId = kind + ":" + (attemptId ?? randomUUID());
  return {
    eventId, deliveryKey: deliveryKey(session.id, session.taskRevision, eventId), kind,
    attentionLevel: silent ? "L0" : kind === "completed" ? "L1" : "L2",
    state: silent ? "suppressed" : "pending", createdAt: now, updatedAt: now,
  };
}

export type DeliveryItem = { work: SessionRecord; spec: WorkTaskSpec; intent: WorkDeliveryIntent; parentId: string };
type Digest = { text: string; digestedByCompanion: boolean; handoffTraceId?: string | null; handoffSpanId?: string | null };
type Queue = { parentId: string; keys: Map<string, string>; timer?: ReturnType<typeof setTimeout>; waiting?: boolean };

function bucket({ work, spec, intent, parentId }: DeliveryItem) {
  return JSON.stringify([parentId, work.dataClass, spec.allowRestrictedModelEgress === true, work.projectId ?? spec.projectId,
    intent.attentionLevel === "L1" ? null : intent.deliveryKey]);
}

function pauseText({ work, spec, intent }: DeliveryItem): string {
  const question = spec.pendingClarification;
  if (intent.kind === "clarification" && question) {
    const hint = question.suggestedAnswer ? "（待核实参考：「" + question.suggestedAnswer + "」）" : "";
    return `「${work.title}」这边暂停等你确认一下：${question.question}${hint}（可直接点下方「回复此任务」，或在聊天里带上「${work.title}：」告诉我你的决定）`;
  }
  const outcome = spec.lastOutcome;
  if (intent.kind === "waiting_for_device") return buildWorkNotice("device_offline", undefined, spec.waitingForNodeId ?? undefined).summary;
  if (outcome?.notice) return outcome.notice.summary;
  if (outcome?.kind === "unknown" || outcome?.kind === "no_change") return buildWorkNotice(outcome.kind).summary;
  if (spec.scopeViolation) return buildWorkNotice("scope_violation").summary;
  if (outcome?.kind === "blocked") return buildWorkNotice(outcome.reason).summary;
  return sanitizePauseSummary(spec.pauseReason);
}

export class WorkDeliveryCoordinator {
  private readonly queues = new Map<string, Queue>();
  private readonly idle = new Map<string, Promise<void>>();
  private readonly jobs = new Map<Promise<void>, Queue>();
  private readonly claims = new Map<string, DeliveryItem[]>();
  private controller = new AbortController();

  constructor(private readonly db: KernelDatabase, private readonly runtime: AssistantRuntime,
    private readonly hooks: {
      parse: (raw: string | null) => WorkTaskSpec;
      revoked: (item: DeliveryItem) => boolean;
      refreshBlockers: (item: DeliveryItem) => boolean;
      digest: (items: DeliveryItem[], signal: AbortSignal) => Promise<Digest>;
      traceStore?: TraceStore;
      coalesceMs?: number;
    }) {}

  private read(id: string): DeliveryItem | null {
    const work = this.db.getSession(id);
    if (work?.kind !== "work") return null;
    const spec = this.hooks.parse(work.taskSpecJson), intent = spec.deliveryIntent;
    const parentId = work.parentSessionId ?? spec.parentSessionId;
    if (!parentId || !isPending(intent) || intent.deliveryKey !== deliveryKey(id, work.taskRevision, intent.eventId)) return null;
    return { work, spec, intent, parentId };
  }

  private save(item: DeliveryItem, state: WorkDeliveryIntent["state"], batchId?: string, messageId?: string) {
    const { intent, work } = item;
    intent.state = state;
    intent.updatedAt = new Date().toISOString();
    intent.leaseUntil = state === "claimed" ? new Date(Date.now() + 120_000).toISOString() : null;
    intent.batchId = batchId ?? null;
    if (messageId) intent.deliveredMessageId = messageId;
    if (!isPending(intent)) delete intent.summaryPayload;
    this.db.raw.query("UPDATE sessions SET task_spec_json=json_set(task_spec_json,'$.deliveryIntent',json(?)) WHERE id=?")
      .run(JSON.stringify(intent), work.id);
  }

  public schedule(id: string, immediate = false) {
    if (this.db.getState("restore_paused") === "true") return;
    const item = this.read(id);
    if (!item || (item.intent.state === "claimed" && Date.parse(item.intent.leaseUntil!) > Date.now())) return;
    const key = bucket(item);
    let queue = this.queues.get(key);
    if (!queue) {
      queue = { parentId: item.parentId, keys: new Map() };
      this.queues.set(key, queue);
    }
    queue.keys.set(id, item.intent.deliveryKey);
    if (queue.waiting) return;
    if (immediate || item.intent.attentionLevel === "L2") this.start(key, queue);
    else if (!queue.timer) {
      queue.timer = setTimeout(() => this.start(key, queue!), this.hooks.coalesceMs ?? 2000);
      queue.timer.unref?.();
    }
  }

  public recover() {
    if (this.db.getState("restore_paused") === "true") return;
    const rows = this.db.raw.query<{ id: string }, []>(`SELECT id FROM sessions WHERE kind='work'
      AND json_valid(task_spec_json) AND json_extract(task_spec_json,'$.deliveryIntent.state') IN ('pending','claimed')
      ORDER BY created_at, id`).all();
    for (const { id } of rows) this.schedule(id);
  }

  public async flush(id?: string) {
    if (id) this.schedule(id);
    else this.recover();
    const matches = (q: Queue) => !id || q.keys.has(id);
    for (;;) {
      for (const [key, queue] of this.queues) if (!queue.waiting && matches(queue)) this.start(key, queue);
      const jobs = [...this.jobs].filter(([, q]) => matches(q)).map(([job]) => job);
      if (!jobs.length) return;
      await Promise.all(jobs);
    }
  }

  public invalidate() {
    this.controller.abort();
    this.controller = new AbortController();
    for (const q of this.queues.values()) clearTimeout(q.timer);
    this.queues.clear();
    if (this.claims.size) this.db.raw.transaction(() => {
      for (const [batchId, items] of this.claims) this.releaseClaims(batchId, items);
    }).immediate();
    this.claims.clear();
  }

  private releaseClaims(batchId: string, items: DeliveryItem[]) {
    for (const { work } of items) {
      const item = this.read(work.id);
      if (item?.intent.state === "claimed" && item.intent.batchId === batchId) this.save(item, "pending");
    }
  }

  public async drain() { await Promise.allSettled(this.jobs.keys()); }

  private waitIdle(parentId: string) {
    let waiter = this.idle.get(parentId);
    if (!waiter) {
      waiter = this.runtime.waitForSessionIdle(parentId).finally(() => this.idle.delete(parentId));
      this.idle.set(parentId, waiter);
    }
    return waiter;
  }

  private start(key: string, queue: Queue) {
    clearTimeout(queue.timer);
    queue.waiting = true;
    const job = this.deliver(key, queue, this.controller.signal);
    this.jobs.set(job, queue);
    void job.catch((err) => console.error("[work.delivery]", err)).finally(() => {
      if (this.queues.get(key) === queue) this.queues.delete(key);
      this.jobs.delete(job);
    });
  }

  private valid(item: DeliveryItem, key: string): boolean {
    if (item.work.status !== (item.intent.kind === "completed" ? "completed" : "paused")
      || item.spec.parentSessionId !== item.parentId || !this.db.getSession(item.parentId) || this.hooks.revoked(item)) {
      this.save(item, "suppressed");
      return false;
    }
    if (bucket(item) !== key) {
      this.save(item, "pending");
      return false;
    }
    return !this.hooks.refreshBlockers(item);
  }

  private async deliver(key: string, queue: Queue, signal: AbortSignal) {
    await this.waitIdle(queue.parentId);
    if (signal.aborted || this.db.getState("restore_paused") === "true") return;
    this.queues.delete(key);
    const batchId = randomUUID();
    const retry = new Set<string>();
    const items = this.db.raw.transaction(() => {
      const claimed: DeliveryItem[] = [];
      for (const [id, expected] of queue.keys) {
        const item = this.read(id);
        if (!item || item.intent.deliveryKey !== expected
          || (item.intent.state === "claimed" && Date.parse(item.intent.leaseUntil!) > Date.now())) continue;
        if (!this.valid(item, key)) { retry.add(id); continue; }
        this.save(item, "claimed", batchId);
        claimed.push(item);
      }
      return claimed;
    }).immediate();
    for (const id of retry) this.schedule(id, true);
    if (!items.length) return;
    this.claims.set(batchId, items);
    let settled = false;
    try {
      const digest = items[0]!.intent.attentionLevel === "L1" ? await this.hooks.digest(items, signal) : null;
      if (signal.aborted) return;
      if (this.runtime.isSessionActive(queue.parentId)) await this.waitIdle(queue.parentId);
      if (signal.aborted) return;

      // B: never publish a digest of a different set, even if just one member went stale.
      const result = this.db.raw.transaction(() => {
        if (this.db.getState("restore_paused") === "true") return;
        const fresh: DeliveryItem[] = [];
        for (const old of items) {
          const item = this.read(old.work.id);
          if (!item || item.intent.state !== "claimed" || item.intent.batchId !== batchId
            || item.intent.deliveryKey !== old.intent.deliveryKey || Date.parse(item.intent.leaseUntil!) <= Date.now()) continue;
          if (this.valid(item, key)) fresh.push(item);
        }
        if (fresh.length !== items.length) {
          this.releaseClaims(batchId, items);
          return null;
        }
        return this.publish(fresh, digest ?? { text: pauseText(fresh[0]!), digestedByCompanion: false }, batchId);
      }).immediate();
      if (result === undefined) return;
      settled = true;
      if (!result) {
        for (const { work } of items) this.schedule(work.id, true);
        return;
      }
      const { message, trace } = result;
      if (trace) this.hooks.traceStore?.addRef(trace.traceId, trace.spanId, "message", message.id);
      this.runtime.emit({ type: "message.created", sessionId: queue.parentId, message });
      for (const { work, intent, spec } of items) {
        if (intent.kind === "completed") {
          this.runtime.emit({ type: "work.updated", sessionId: work.id, status: "completed", factCard: intent.factCard });
        } else if (spec.lastOutcome?.kind === "unknown") {
          this.runtime.emit({ type: "work.updated", sessionId: work.id, status: "paused", factCard: intent.factCard });
        }
      }
    } finally {
      if (!settled && this.claims.has(batchId)) {
        this.db.raw.transaction(() => this.releaseClaims(batchId, items)).immediate();
      }
      this.claims.delete(batchId);
    }
  }

  private publish(items: DeliveryItem[], digest: Digest, batchId: string) {
    const { work, spec, parentId, intent } = items[0]!;
    const trace = digest.handoffTraceId && digest.handoffSpanId
      ? { traceId: digest.handoffTraceId, spanId: digest.handoffSpanId, rootKind: "work_handoff" as const }
      : intent.summaryPayload?.trace;
    const entries = items.map(({ work, spec, intent }) => ({
      workSessionId: work.id, title: work.title, finalStatus: spec.lastOutcome?.kind === "unknown" ? "unknown" : work.status,
      artifactId: intent.summaryPayload?.artifactId ?? null,
      pauseReason: intent.kind === "completed" || intent.kind === "clarification" ? spec.pauseReason ?? null : digest.text,
      ...(spec.lastOutcome?.notice ? { notice: spec.lastOutcome.notice } : {}),
      digestedByCompanion: digest.digestedByCompanion, handoffTraceId: digest.handoffTraceId ?? null,
      ...(spec.scopeViolation ? { scopeViolation: spec.scopeViolation } : {}),
      deliveryKey: intent.deliveryKey, kind: intent.kind, attentionLevel: intent.attentionLevel,
      approvalId: intent.approvalId ?? spec.pendingApprovalId ?? null, approvalAlreadyNotified: intent.approvalAlreadyNotified === true,
    }));
    const workSessionId = work.id;
    const message = this.db.insertMessage({
      sessionId: parentId, role: "assistant", content: digest.text, status: "committed", dataClass: work.dataClass,
      metadata: {
        factCard: intent.factCard, workSessionCard: { workSessionId, title: work.title, status: work.status },
        ...(trace ? { traceId: trace.traceId, _trace: buildTraceCarrier({ ...trace, originSpanId: trace.spanId }) } : {}),
        workerDigest: entries[0],
        ...(items.length > 1 ? { workerDeliveryBatch: { deliveryBatchId: batchId, highestAttentionLevel: "L1", items: entries } } : {}),
        ...(intent.kind === "clarification" ? { workClarification: { workSessionId, requiresUser: true, ...spec.pendingClarification } } : {}),
        ...(intent.kind === "waiting_for_device" ? { waitingForDevice: {
          workSessionId, waitingForNodeId: spec.waitingForNodeId, since: spec.waitingForDeviceSince,
          reason: spec.waitingForDeviceReason, midTaskDisconnect: intent.summaryPayload?.midTaskDisconnect,
        } } : {}),
      },
    });
    for (const item of items) this.save(item, "delivered", batchId, message.id);
    return { message, trace };
  }
}

