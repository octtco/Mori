import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { TraceCarrier, TraceLinkRelation, TraceRootKind } from "../../types.ts";

// Compile-time exhaustiveness guards: adding a member to `TraceLinkRelation` or
// `TraceRootKind` in `types.ts` MUST update these maps or typecheck fails.
const TRACE_LINK_RELATION_EXHAUSTIVE: Record<TraceLinkRelation, true> = {
  learning_derived_from: true,
  approval_resolution: true,
  task_followup: true,
  handoff_from: true,
  notification_for: true,
  retry_of: true,
  replay_of: true,
  client_reported_for: true,
  derived_from: true,
};

export const TRACE_LINK_RELATIONS = new Set<TraceLinkRelation>(
  Object.keys(TRACE_LINK_RELATION_EXHAUSTIVE) as TraceLinkRelation[],
);

const TRACE_ROOT_KIND_EXHAUSTIVE: Record<TraceRootKind, true> = {
  user_turn: true,
  http_request: true,
  ws_connect: true,
  approval_resolution: true,
  task_followup: true,
  routine_run: true,
  watchdog_recovery: true,
  learning_event: true,
  work_handoff: true,
  notification_delivery: true,
  client_diagnostic: true,
  replay: true,
  dreaming: true,
  self_evolution: true,
  card_action: true,
  side_distill: true,
};

export const TRACE_ROOT_KINDS = new Set<TraceRootKind>(
  Object.keys(TRACE_ROOT_KIND_EXHAUSTIVE) as TraceRootKind[],
);

export interface ActiveTraceContext {
  traceId: string;
  spanId: string;
  rootKind: TraceRootKind;
  clientRequestId?: string;
}

const traceStorage = new AsyncLocalStorage<ActiveTraceContext>();

export function newTraceId(): string {
  return `tr_${randomUUID()}`;
}

export function newSpanId(): string {
  return `sp_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function isValidTraceId(raw: unknown): raw is string {
  return typeof raw === "string" && /^tr_[a-zA-Z0-9_-]{8,80}$/.test(raw.trim());
}

export function isValidSpanId(raw: unknown): raw is string {
  return typeof raw === "string" && /^sp_[a-fA-F0-9]{8,32}$/.test(raw.trim());
}

export function getCurrentTraceContext(): ActiveTraceContext | undefined {
  return traceStorage.getStore();
}

export function runWithTraceContext<T>(ctx: ActiveTraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

export function withChildSpan<T>(spanId: string, fn: () => T): T {
  const cur = traceStorage.getStore();
  if (!cur) return fn();
  return traceStorage.run({ ...cur, spanId }, fn);
}

export function buildTraceCarrier(params: {
  traceId: string;
  originSpanId: string;
  rootKind: TraceRootKind;
  createdAt?: string;
}): TraceCarrier {
  return {
    schemaVersion: 1,
    traceId: params.traceId,
    originSpanId: params.originSpanId,
    rootKind: params.rootKind,
    createdAt: params.createdAt ?? new Date().toISOString(),
  };
}

export interface ParsedCarrierResult {
  present: boolean;
  valid: boolean;
  carrier: TraceCarrier | null;
  reason?: string;
}

/** Parses and strictly validates `_trace` embedded inside existing SQLite JSON columns. */
export function parseTraceCarrier(container: unknown): ParsedCarrierResult {
  if (!container || typeof container !== "object" || Array.isArray(container)) {
    return { present: false, valid: false, carrier: null };
  }
  const raw = (container as Record<string, unknown>)._trace;
  if (raw === undefined || raw === null) {
    return { present: false, valid: false, carrier: null };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { present: true, valid: false, carrier: null, reason: "carrier_not_object" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    return { present: true, valid: false, carrier: null, reason: "unsupported_schema_version" };
  }
  if (!isValidTraceId(obj.traceId)) {
    return { present: true, valid: false, carrier: null, reason: "invalid_trace_id" };
  }
  if (!isValidSpanId(obj.originSpanId)) {
    return { present: true, valid: false, carrier: null, reason: "invalid_origin_span_id" };
  }
  if (typeof obj.rootKind !== "string" || !TRACE_ROOT_KINDS.has(obj.rootKind as TraceRootKind)) {
    return { present: true, valid: false, carrier: null, reason: "invalid_root_kind" };
  }
  const createdAt = typeof obj.createdAt === "string" && Number.isFinite(Date.parse(obj.createdAt))
    ? obj.createdAt
    : new Date().toISOString();
  return {
    present: true,
    valid: true,
    carrier: {
      schemaVersion: 1,
      traceId: obj.traceId.trim(),
      originSpanId: obj.originSpanId.trim(),
      rootKind: obj.rootKind as TraceRootKind,
      createdAt,
    },
  };
}

/** Strips `_trace` before hashing, displaying, or rendering Task Briefs to ACP prompts. */
export function stripTraceCarrier<T extends Record<string, unknown>>(obj: T): Omit<T, "_trace"> {
  if (!Object.prototype.hasOwnProperty.call(obj, "_trace")) return obj;
  const copy = { ...obj };
  delete (copy as Record<string, unknown>)._trace;
  return copy;
}
