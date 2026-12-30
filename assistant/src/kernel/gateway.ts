import { createHash, randomUUID } from "node:crypto";
import type {
  BudgetLedgerRecord, BudgetPool, BudgetPoolSummary, BudgetSummary, ChannelDataScope, DataClass, EgressTarget,
  KernelTraceSink, ModelInputMessage, ModelProvider, ModelRoleSlot, ModelStreamChunk, ModelStreamRequest, ModelUsage,
  ProviderRetryDetail, ReasoningEffort, StoredDataClass, TurnOutcomeSignal,
} from "../types.ts";
import type { KernelDatabase } from "./db.ts";

// --- Data Egress Policy Matrix & Inline Secret Defense ---

export interface EgressDecision { allowed: boolean; effectiveDataClass: DataClass; target: EgressTarget; reason?: string; }
export interface EgressCheckOptions { allowRestrictedModelEgress?: boolean; allowPersonalExternalSearch?: boolean; allowPersonalTelegram?: boolean; }

const DATA_CLASS_RANK: Record<DataClass, number> = { public: 0, personal: 1, restricted: 2, secret: 3 };
const INLINE_SECRET_PATTERNS = [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/];

export const toStoredDataClass = (dc: DataClass): StoredDataClass => (dc === "secret" ? "restricted" : dc);
export function resolveEffectiveDataClass(classes: readonly DataClass[]): DataClass {
  let highest: DataClass = "public";
  for (const dc of classes) if (DATA_CLASS_RANK[dc] > DATA_CLASS_RANK[highest]) highest = dc;
  return highest;
}
export const detectInlineSecretPattern = (texts: readonly string[]): boolean =>
  texts.some((t) => INLINE_SECRET_PATTERNS.some((p) => p.test(t)));

export function evaluateCrossProviderEgress(p: {
  dataClass: DataClass; slot: ModelRoleSlot; companionVendor: string; targetVendor: string; allowCrossProviderRestricted?: boolean;
}): boolean {
  return p.dataClass !== "restricted" || p.slot === "companion" || p.companionVendor === p.targetVendor || p.allowCrossProviderRestricted === true;
}

export function evaluateEgressPolicy(classes: readonly DataClass[], target: EgressTarget, options: EgressCheckOptions = {}): EgressDecision {
  const effectiveDataClass = resolveEffectiveDataClass(classes);
  if (target === "local") return { allowed: true, effectiveDataClass, target };
  if (effectiveDataClass === "secret") {
    return { allowed: false, effectiveDataClass, target, reason: `Blocked egress of 'secret' data to external target '${target}'. Secrets must stay inside Credential Broker.` };
  }
  if (effectiveDataClass === "restricted") {
    if (target === "openai_model" && options.allowRestrictedModelEgress === true) return { allowed: true, effectiveDataClass, target };
    return {
      allowed: false, effectiveDataClass, target,
      reason: target === "openai_model" ? "Blocked egress of 'restricted' data to model without explicit authorization." : `Blocked egress of 'restricted' data to '${target}' by default privacy boundary.`,
    };
  }
  if (effectiveDataClass === "personal") {
    if (target === "search_mcp" && options.allowPersonalExternalSearch !== true) {
      return { allowed: false, effectiveDataClass, target, reason: "Blocked egress of 'personal' data to external search/MCP without explicit authorization." };
    }
    if (target === "telegram" && options.allowPersonalTelegram === false) {
      return { allowed: false, effectiveDataClass, target, reason: "Blocked egress of 'personal' data to Telegram by channel policy." };
    }
  }
  return { allowed: true, effectiveDataClass, target };
}

// --- Atomic Budget Ledger (`BEGIN IMMEDIATE`) ---

export interface BudgetLimits { dailyLimitUsd: number; turnLimitUsd: number; researchDailyLimitUsd?: number; }
export class BudgetExceededError extends Error {
  public readonly code = "BUDGET_EXCEEDED";
  constructor(message: string, public readonly summary: BudgetSummary) { super(message); this.name = "BudgetExceededError"; }
}

export class BudgetLedger {
  constructor(private readonly db: KernelDatabase, private readonly limits: BudgetLimits) {}

  public setResearchDailyLimit(limit: number): void {
    if (limit !== Number.POSITIVE_INFINITY && (!Number.isFinite(limit) || limit < 0 || limit > 1000)) {
      throw new Error("Invalid research budget.");
    }
    this.limits.researchDailyLimitUsd = limit;
  }

  public getSummary(dayUtc = new Date().toISOString().slice(0, 10)): BudgetSummary {
    const dayStart = `${dayUtc}T00:00:00.000Z`, nextDay = new Date(Date.parse(dayStart) + 86_400_000).toISOString();
    type Row = {
      pool: BudgetPool; settled_usd: number | null; reserved_usd: number | null;
      pending_settlement_usd: number | null; pending_settlement_count: number | null;
      input_tokens: number | null; cached_tokens: number | null; output_tokens: number | null;
    };
    const rows = this.db.raw.query<Row, [string, string]>(
      `SELECT pool, COALESCE(SUM(CASE WHEN status='settled' THEN actual_usd ELSE 0 END),0) AS settled_usd,
         COALESCE(SUM(CASE WHEN status='reserved' THEN reserved_usd ELSE 0 END),0) AS reserved_usd,
         COALESCE(SUM(CASE WHEN status='stale_recovered' THEN reserved_usd ELSE 0 END),0) AS pending_settlement_usd,
         COALESCE(SUM(CASE WHEN status='stale_recovered' THEN 1 ELSE 0 END),0) AS pending_settlement_count,
         COALESCE(SUM(CASE WHEN status='settled' THEN input_tokens ELSE 0 END),0) AS input_tokens,
         COALESCE(SUM(CASE WHEN status='settled' THEN cached_tokens ELSE 0 END),0) AS cached_tokens,
         COALESCE(SUM(CASE WHEN status='settled' THEN output_tokens ELSE 0 END),0) AS output_tokens
       FROM budget_ledger WHERE created_at >= ? AND created_at < ? GROUP BY pool`
    ).all(dayStart, nextDay);

    const fg = rows.find((r) => r.pool === "foreground"), res = rows.find((r) => r.pool === "background_research");
    const sum = (k: Exclude<keyof Row, "pool">) => Number(fg?.[k] ?? 0) + Number(res?.[k] ?? 0);
    const usd = (v: number) => Number(v.toFixed(6));
    const rate = (c: number, i: number) => (i > 0 ? c / i : 0);
    const rawCap = this.db.getState("research_daily_budget_usd"), parsedCap = rawCap === null ? NaN : Number(rawCap);
    const researchLimit = Number.isFinite(parsedCap) && parsedCap >= 0
      ? parsedCap
      : (this.limits.researchDailyLimitUsd ?? Number.POSITIVE_INFINITY);
    const dailyUnlimited = !Number.isFinite(this.limits.dailyLimitUsd);
    const turnUnlimited = !Number.isFinite(this.limits.turnLimitUsd);
    const researchUnlimited = !Number.isFinite(researchLimit);
    const settledUsd = usd(sum("settled_usd")), reservedUsd = usd(sum("reserved_usd"));
    const pendingSettlementUsd = usd(sum("pending_settlement_usd"));
    const pendingSettlementCount = Math.trunc(sum("pending_settlement_count"));
    const researchPool: BudgetPoolSummary = {
      dailyLimitUsd: researchUnlimited ? 0 : researchLimit,
      settledUsd: usd(res?.settled_usd ?? 0), reservedUsd: usd(res?.reserved_usd ?? 0),
      remainingUsd: researchUnlimited
        ? 0
        : usd(Math.max(0, researchLimit - (res?.settled_usd ?? 0) - (res?.reserved_usd ?? 0) - (res?.pending_settlement_usd ?? 0))),
      ...(researchUnlimited ? { unlimited: true } : {}),
      pendingSettlementUsd: usd(res?.pending_settlement_usd ?? 0),
      pendingSettlementCount: Math.trunc(Number(res?.pending_settlement_count ?? 0)),
      totalInputTokens: res?.input_tokens ?? 0, totalCachedTokens: res?.cached_tokens ?? 0, totalOutputTokens: res?.output_tokens ?? 0,
      promptCacheHitRate: rate(res?.cached_tokens ?? 0, res?.input_tokens ?? 0),
    };
    return {
      dayUtc,
      dailyLimitUsd: dailyUnlimited ? 0 : this.limits.dailyLimitUsd,
      turnLimitUsd: turnUnlimited ? 0 : this.limits.turnLimitUsd,
      settledUsd, reservedUsd,
      remainingUsd: dailyUnlimited
        ? 0
        : usd(Math.max(0, this.limits.dailyLimitUsd - settledUsd - reservedUsd - pendingSettlementUsd)),
      ...(dailyUnlimited && turnUnlimited ? { unlimited: true } : {}),
      pendingSettlementUsd, pendingSettlementCount,
      totalInputTokens: sum("input_tokens"), totalCachedTokens: sum("cached_tokens"), totalOutputTokens: sum("output_tokens"),
      promptCacheHitRate: rate(sum("cached_tokens"), sum("input_tokens")), researchPool,
    };
  }

  /** Serializes concurrent turn reservations at SQLite level via `BEGIN IMMEDIATE`. */
  public reserve(params: { sessionId: string | null; provider: string; model: string; reserveUsd: number; turnKey?: string; pool?: BudgetPool; roleSlot?: ModelRoleSlot }): BudgetLedgerRecord {
    if (!Number.isFinite(params.reserveUsd) || params.reserveUsd < 0) throw new Error("Invalid budget reservation.");
    const reserveUsd = Number(params.reserveUsd.toFixed(6));
    // Group reservations by an indexed, opaque ID prefix without changing the v1 ledger schema.
    const prefix = params.turnKey ? `bud_${hashPrefix(JSON.stringify([params.sessionId, params.turnKey])).slice(0, 32)}_` : "bud_";
    return this.db.raw.transaction(() => {
      const summary = this.getSummary();
      const turnSpent = params.turnKey ? this.db.raw.query<{ total: number }, [string]>(
        `SELECT COALESCE(SUM(CASE WHEN status='settled' THEN actual_usd ELSE reserved_usd END), 0) AS total
         FROM budget_ledger WHERE id GLOB ? AND status IN ('reserved', 'settled')`
      ).get(`${prefix}*`)!.total : 0;
      if (Number.isFinite(this.limits.turnLimitUsd) && turnSpent + reserveUsd > this.limits.turnLimitUsd + 1e-9) {
        throw new BudgetExceededError(`Cumulative turn cost ($${(turnSpent + reserveUsd).toFixed(4)}) exceeds turn limit ($${this.limits.turnLimitUsd.toFixed(4)}).`, summary);
      }
      const pendingDaily = summary.pendingSettlementUsd ?? 0;
      const projected = summary.settledUsd + summary.reservedUsd + pendingDaily + reserveUsd;
      if (Number.isFinite(this.limits.dailyLimitUsd) && projected > this.limits.dailyLimitUsd + 1e-9) {
        throw new BudgetExceededError(`Daily budget exceeded: projected $${projected.toFixed(4)} > limit $${this.limits.dailyLimitUsd.toFixed(4)} (including $${pendingDaily.toFixed(4)} pending settlement).`, summary);
      }
      const pool = params.pool ?? "foreground";
      const pendingResearch = summary.researchPool.pendingSettlementUsd ?? 0;
      if (
        pool === "background_research"
        && !summary.researchPool.unlimited
        && summary.researchPool.settledUsd + summary.researchPool.reservedUsd + pendingResearch + reserveUsd > summary.researchPool.dailyLimitUsd + 1e-9
      ) {
        throw new BudgetExceededError("Background research daily budget exceeded.", summary);
      }
      const record: BudgetLedgerRecord = {
        id: `${prefix}${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`, sessionId: params.sessionId, provider: params.provider, model: params.model,
        status: "reserved", pool, roleSlot: params.roleSlot ?? "companion", reservedUsd: reserveUsd, actualUsd: 0,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, createdAt: new Date().toISOString(), settledAt: null,
      };
      this.db.raw.query("INSERT INTO budget_ledger VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, NULL)")
        .run(record.id, record.sessionId, record.provider, record.model, record.status, record.pool, record.roleSlot, record.reservedUsd, record.createdAt);
      return record;
    }).immediate();
  }

  public settle(reservationId: string, usage: ModelUsage): void {
    this.db.raw.query("UPDATE budget_ledger SET status='settled', actual_usd=?, input_tokens=?, cached_tokens=?, output_tokens=?, settled_at=? WHERE id=? AND status='reserved'")
      .run(Number(Math.max(0, usage.estimatedCostUsd).toFixed(6)), Math.max(0, Math.floor(usage.inputTokens)),
        Math.max(0, Math.floor(usage.cachedTokens)), Math.max(0, Math.floor(usage.outputTokens)), new Date().toISOString(), reservationId);
  }
  public release(reservationId: string): void {
    this.db.raw.query("UPDATE budget_ledger SET status='released', actual_usd=0, settled_at=? WHERE id=? AND status='reserved'").run(new Date().toISOString(), reservationId);
  }

  /** Explicitly reconciles `stale_recovered` reservations once verified against provider billing, releasing or settling held cap. */
  public reconcilePendingSettlement(options: { reservationId?: string; actualUsd?: number } = {}): number {
    const now = new Date().toISOString();
    const actual = Number(Math.max(0, options.actualUsd ?? 0).toFixed(6));
    const nextStatus = actual > 0 ? "settled" : "released";
    const res = options.reservationId
      ? this.db.raw.query("UPDATE budget_ledger SET status=?, actual_usd=?, settled_at=? WHERE id=? AND status='stale_recovered'").run(nextStatus, actual, now, options.reservationId)
      : this.db.raw.query("UPDATE budget_ledger SET status=?, actual_usd=?, settled_at=? WHERE status='stale_recovered'").run(nextStatus, actual, now);
    return Number(res.changes ?? 0);
  }
}

// --- Multi-Protocol Model Gateway ---

export class EgressBlockedError extends Error {
  public readonly code = "EGRESS_BLOCKED";
  constructor(message: string, public readonly effectiveDataClass: DataClass) { super(message); this.name = "EgressBlockedError"; }
}
export interface SlotConfig {
  provider: ModelProvider; allowCrossProviderRestricted?: boolean; channelDataScope?: ChannelDataScope;
  reasoningEffort?: ReasoningEffort; reasoningSummary?: boolean;
}
export interface KernelGatewayOptions {
  db: KernelDatabase;
  budget: BudgetLedger;
  provider: ModelProvider;
  maxOutputTokensCap: number;
  defaultReserveUsd?: number;
  traceSink?: KernelTraceSink;
}

// Estimate uncached input and the entire output allowance, not the previous step's usage.
// Uses the upper-bound default provider pricing ($3/M input, $15/M output) so reservations stay
// strictly conservative against actual settlement without false-blocking normal long chats or
// the $0.20 background research pool.
function estimateReserveUsd(request: ModelStreamRequest, messages: ModelInputMessage[], items: ModelStreamRequest["items"], maxOutputTokens: number): number {
  let chars = request.instructions.length + JSON.stringify(request.tools ?? []).length, images = 0;
  for (const item of items?.length ? items : messages) {
    chars += 16;
    if ("content" in item) {
      chars += item.content.length;
      images += item.images?.length ?? 0;
    } else if (item.type === "function_call_output") chars += item.output.length;
    else chars += JSON.stringify(item).length;
  }
  const inputTokens = Math.ceil(chars / 3) + images * 2048;
  return (inputTokens * 3 + maxOutputTokens * 15) / 1_000_000;
}

/** Keep only the latest user request; never forward unrelated chat history across vendors. */
export const minimizeWorkerContext = (messages: readonly ModelInputMessage[]): ModelInputMessage[] =>
  messages.filter((m) => m.role === "user").slice(-1).map((m) => ({ ...m }));

interface PrefixFingerprint {
  provider: string; model: string; instructionsHash: string; toolsHash: string;
  parallelToolCalls: boolean; reasoningEffort?: ReasoningEffort; promptCacheKey: string;
}
type CachePrefixDrift = "provider_changed" | "model_changed" | "instructions_changed" | "tools_changed" | "parallel_tool_calls_changed" | "reasoning_changed";
const hashPrefix = (input: string) => createHash("sha256").update(input).digest("hex");

function prefixDrift(prev: PrefixFingerprint | undefined, curr: PrefixFingerprint): CachePrefixDrift | null {
  if (!prev) return null;
  if (prev.provider !== curr.provider) return "provider_changed";
  if (prev.model !== curr.model) return "model_changed";
  if (prev.instructionsHash !== curr.instructionsHash) return "instructions_changed";
  if (prev.toolsHash !== curr.toolsHash) return "tools_changed";
  if (prev.parallelToolCalls !== curr.parallelToolCalls) return "parallel_tool_calls_changed";
  if (prev.reasoningEffort !== curr.reasoningEffort) return "reasoning_changed";
  return null;
}

/** Single controlled model boundary enforcing egress policy, budget reservation, Prompt Cache lanes, and turn traces. */
export class KernelGateway {
  private readonly slots = new Map<ModelRoleSlot, SlotConfig>();
  private readonly slotScopes = new Map<ModelRoleSlot, ChannelDataScope>();
  private readonly slotReasoning = new Map<ModelRoleSlot, { reasoningEffort?: ReasoningEffort; reasoningSummary?: boolean }>();
  private readonly lockedProviders = new Map<string, SlotConfig>();
  private readonly prefixes = new Map<string, PrefixFingerprint>();
  private readonly maxOutputTokensCap: number;
  private readonly defaultReserveUsd: number;

  constructor(private readonly options: KernelGatewayOptions) {
    this.slots.set("companion", { provider: options.provider });
    this.maxOutputTokensCap = Math.max(64, options.maxOutputTokensCap);
    this.defaultReserveUsd = options.defaultReserveUsd ?? 0.05;
  }

  public setSlotConfig(slot: ModelRoleSlot, config: SlotConfig | null): void {
    if (slot === "companion" && !config) throw new Error("Companion provider cannot be removed.");
    const prev = this.slots.get(slot);
    if (prev && prev.provider !== config?.provider) {
      for (const [id, locked] of this.lockedProviders) if (locked.provider === prev.provider) this.lockedProviders.delete(id);
    }
    if (config?.channelDataScope) this.slotScopes.set(slot, config.channelDataScope);
    if (config && (config.reasoningEffort !== undefined || config.reasoningSummary !== undefined)) {
      this.slotReasoning.set(slot, { reasoningEffort: config.reasoningEffort, reasoningSummary: config.reasoningSummary });
    }
    if (config) this.slots.set(slot, config); else this.slots.delete(slot);
  }
  public setSlotScope(slot: ModelRoleSlot, scope: ChannelDataScope): void {
    this.slotScopes.set(slot, scope);
    const c = this.slots.get(slot); if (c) this.slots.set(slot, { ...c, channelDataScope: scope });
  }
  public setSlotReasoning(slot: ModelRoleSlot, reasoningEffort?: ReasoningEffort, reasoningSummary?: boolean): void {
    this.slotReasoning.set(slot, { reasoningEffort, reasoningSummary });
    const c = this.slots.get(slot); if (c) this.slots.set(slot, { ...c, reasoningEffort, reasoningSummary });
  }
  public getSlotReasoning(slot: ModelRoleSlot): { reasoningEffort?: ReasoningEffort; reasoningSummary?: boolean } {
    const cfg = this.slots.get(slot), ov = this.slotReasoning.get(slot);
    // Background worker and utility slots pin their provider, never the companion's reasoning depth.
    if (slot !== "companion") {
      const reasoningEffort = cfg?.reasoningEffort ?? ov?.reasoningEffort ?? "off";
      return { reasoningEffort, reasoningSummary: cfg?.reasoningSummary ?? ov?.reasoningSummary ?? (reasoningEffort !== "off") };
    }
    return {
      reasoningEffort: cfg?.reasoningEffort ?? ov?.reasoningEffort,
      reasoningSummary: cfg?.reasoningSummary ?? ov?.reasoningSummary,
    };
  }
  public getChannelDataScope(slot: ModelRoleSlot): ChannelDataScope {
    return this.slots.get(slot)?.channelDataScope ?? this.slotScopes.get(slot) ?? (slot === "companion" ? "full_trust" : slot === "worker" ? "work_only" : "public_only");
  }
  public getSlotInfo(slot: ModelRoleSlot) {
    const cfg = this.slots.get(slot), sel = cfg ?? this.slots.get("companion")!, r = this.getSlotReasoning(slot);
    return { name: sel.provider.name, model: sel.provider.model, isMock: sel.provider.isMock, inherited: !cfg, allowCrossProviderRestricted: sel.allowCrossProviderRestricted === true, channelDataScope: this.getChannelDataScope(slot), reasoningEffort: r.reasoningEffort, reasoningSummary: r.reasoningSummary };
  }
  public setProvider(provider: ModelProvider): void {
    const r = this.slotReasoning.get("companion");
    this.setSlotConfig("companion", { provider, channelDataScope: this.getChannelDataScope("companion"), reasoningEffort: r?.reasoningEffort, reasoningSummary: r?.reasoningSummary });
  }
  public pinWorkerSession(sessionId: string): { name: string; model: string } {
    const sel = this.slots.get("worker") ?? this.slots.get("companion")!;
    this.options.db.lockSessionModel(sessionId, "worker", sel.provider.name, sel.provider.model);
    this.lockedProviders.set(sessionId, sel);
    return { name: sel.provider.name, model: sel.provider.model };
  }
  public rebindWorkerSessionIfChanged(sessionId: string): boolean {
    const sess = this.options.db.getSession(sessionId);
    if (!sess || sess.kind !== "work" || !sess.lockedProvider) return false;
    const sel = this.slots.get("worker") ?? this.slots.get("companion")!;
    if (sel.provider.name === sess.lockedProvider && sel.provider.model === sess.lockedModel) { this.lockedProviders.set(sessionId, sel); return false; }
    this.options.db.lockSessionModel(sessionId, "worker", sel.provider.name, sel.provider.model, { forceRebind: true });
    this.lockedProviders.set(sessionId, sel);
    this.options.db.appendAuditEvent({ eventType: "worker.locked_provider_rebound", sessionId, actor: "kernel", dataClass: "public", payload: { previousProvider: sess.lockedProvider, previousModel: sess.lockedModel, provider: sel.provider.name, model: sel.provider.model } });
    return true;
  }
  public getProviderInfo() { const { name, model, isMock } = this.getSlotInfo("companion"); return { name, model, isMock }; }
  public getSessionProviderInfo(sessionId: string, slot: ModelRoleSlot) {
    const { provider } = this.selectProvider(sessionId, slot);
    return { name: provider.name, model: provider.model, isMock: provider.isMock, reasoningEffort: this.getSlotReasoning(slot).reasoningEffort };
  }
  public retainsModelHistory(sessionId: string, slot: ModelRoleSlot): boolean {
    return this.getChannelDataScope(slot) !== "work_only" && (slot === "companion" || this.selectProvider(sessionId, slot).provider.name === this.slots.get("companion")!.provider.name);
  }
  public getBudgetSummary(): BudgetSummary { return this.options.budget.getSummary(); }

  private selectProvider(sessionId: string, slot: ModelRoleSlot, locked = Boolean(this.options.db.getSession(sessionId)?.lockedProvider)): SlotConfig {
    return (locked ? this.lockedProviders.get(sessionId) : undefined) ?? this.slots.get(slot) ?? this.slots.get("companion")!;
  }
  private resolveCacheKey(req: ModelStreamRequest): { lane: string; cacheKey: string } {
    const lane = req.metadata?.contextCompaction === true ? "compaction" : typeof req.metadata?.cacheLane === "string" && req.metadata.cacheLane.trim() ? req.metadata.cacheLane.trim() : "turn";
    return { lane, cacheKey: lane === "turn" ? req.sessionId : `${req.sessionId}:${lane}` };
  }
  private recordPrefix(req: ModelStreamRequest, provider: ModelProvider, reasoningEffort?: ReasoningEffort): CachePrefixDrift | null {
    const { lane, cacheKey } = this.resolveCacheKey(req);
    const fp: PrefixFingerprint = {
      provider: provider.name, model: provider.model, instructionsHash: hashPrefix(req.instructions),
      toolsHash: hashPrefix(JSON.stringify(req.tools?.map(({ name, description, parameters }) => ({ name, description, parameters })) ?? [])),
      parallelToolCalls: req.parallelToolCalls ?? true, promptCacheKey: cacheKey, reasoningEffort,
    };
    const key = `${req.sessionId}:${lane}`, drift = prefixDrift(this.prefixes.get(key), fp);
    this.prefixes.delete(key); this.prefixes.set(key, fp);
    if (this.prefixes.size > 1024) this.prefixes.delete(this.prefixes.keys().next().value!);
    return drift;
  }

  public async *streamModel(request: ModelStreamRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
    const startedAt = performance.now(), slot = request.roleSlot ?? "companion";
    const taskKind = request.taskKind ?? (slot === "worker" ? "work_session" : slot === "utility" ? "web_distill" : "main_chat");
    const sessStart = this.options.db.getSession(request.sessionId);
    const selected = this.selectProvider(request.sessionId, slot, Boolean(sessStart?.lockedProvider)), provider = request.resolvedModel?.provider ?? selected.provider;
    const lockedMismatch = Boolean(sessStart?.lockedProvider && (provider.name !== sessStart.lockedProvider || provider.model !== sessStart.lockedModel));
    const slotReasoning = this.getSlotReasoning(slot);
    const reasoningEffort = request.reasoningEffort ?? slotReasoning.reasoningEffort;
    const reasoningSummary = request.reasoningSummary ?? slotReasoning.reasoningSummary ?? (reasoningEffort !== "off");
    const scope = request.resolvedModel ? "full_trust" : this.getChannelDataScope(slot);

    const scopedMessages = scope === "public_only" ? request.messages.filter((m) => m.dataClass === "public")
      : scope === "work_only" ? minimizeWorkerContext(request.messages) : request.messages;
    const turnStart = request.currentTurnItemStart === undefined ? undefined : request.items?.[request.currentTurnItemStart];
    const lastScopedUser = turnStart?.type === "message" && turnStart.role === "user"
      ? request.currentTurnItemStart! : request.items?.findLastIndex((i) => i.type === "message" && i.role === "user") ?? -1;
    const scopedItems = scope === "public_only" ? request.items?.filter((i) => i.dataClass === "public")
      : scope === "work_only" ? (lastScopedUser >= 0 ? request.items?.slice(lastScopedUser) : undefined) : request.items;

    const inputClasses: DataClass[] = [...scopedMessages.map((m) => m.dataClass), ...(scopedItems ?? []).map((i) => i.dataClass), ...(request.contextDataClasses ?? [])];
    const texts = [request.instructions, ...scopedMessages.map((m) => m.content), ...(scopedItems ?? []).flatMap((i) => i.type === "message" ? [i.content] : i.type === "function_call" ? [i.argumentsJson, JSON.stringify(i.vendorExtra ?? {}), JSON.stringify(i.providerContext ?? {})] : [i.output])];
    if (detectInlineSecretPattern(texts)) inputClasses.push("secret");
    const dataClass = resolveEffectiveDataClass(inputClasses), storedClass = toStoredDataClass(dataClass);
    const crossProvider = provider.name !== this.slots.get("companion")!.provider.name;
    const pool: BudgetPool = request.pool ?? "foreground";

    let reservationId: string | null = null, outcome: TurnOutcomeSignal = "normal", completed = false, partialChars = 0, ttftMs: number | null = null, responseId: string | undefined, cachePrefixDrift: CachePrefixDrift | null = null, retryCount = 0;
    let finishReason: string | null = null, providerRequestId: string | null = null, responseHeaders: Record<string, string> = {};
    let usage: ModelUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
    const modelSpanId = `sp_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const traceId = request.traceId ?? null;
    const { lane: cacheLane, cacheKey } = this.resolveCacheKey(request);
    const instructionsHash = hashPrefix(request.instructions);
    const toolsHash = hashPrefix(JSON.stringify(request.tools?.map(({ name, description, parameters }) => ({ name, description, parameters })) ?? []));
    const startedAtIso = new Date().toISOString();
    let capturedMessages = scopedMessages;
    let traceStarted = false;
    const emitTraceStart = () => {
      if (traceStarted || !this.options.traceSink?.onModelStart) return;
      traceStarted = true;
      try {
        this.options.traceSink.onModelStart({
          traceId,
          parentSpanId: request.spanId ?? null,
          modelSpanId,
          sessionId: request.sessionId,
          messageId: request.messageId ?? null,
          reservationId,
          roleSlot: slot,
          taskKind,
          stepIndex: request.stepIndex ?? null,
          provider: provider.name,
          model: provider.model,
          isMock: provider.isMock,
          scope,
          pool,
          dataClass: storedClass,
          cacheLane,
          instructionsHash,
          toolsHash,
          toolCount: request.tools?.length ?? 0,
          messageCount: capturedMessages.length,
          itemCount: scopedItems?.length ?? 0,
          maxOutputTokens: Math.min(Math.max(16, request.maxOutputTokens), this.maxOutputTokensCap),
          reasoningEffort,
          cachePrefixDrift: cachePrefixDrift ? { reason: cachePrefixDrift } : null,
          startedAt: startedAtIso,
        });
      } catch { /* Trace sink is strictly fail-open */ }
    };

    try {
      if (lockedMismatch) throw new Error("Worker model snapshot locked but unavailable; refusing silent provider switch.");
      if (scope === "public_only" && (request.contextDataClasses ?? []).some((c) => c !== "public")) throw new EgressBlockedError("Public-only slot cannot receive private context.", dataClass);
      const egress = evaluateEgressPolicy(inputClasses, "openai_model", { allowRestrictedModelEgress: request.allowRestrictedModelEgress === true });
      const crossBlocked = request.resolvedModel
        ? request.resolvedModel.isCrossProvider && dataClass === "restricted"
          && !(request.allowRestrictedModelEgress === true && request.allowCrossProviderRestricted === true)
        : !evaluateCrossProviderEgress({ dataClass, slot, companionVendor: this.slots.get("companion")!.provider.name, targetVendor: provider.name, allowCrossProviderRestricted: selected.allowCrossProviderRestricted });
      if (!egress.allowed || crossBlocked) {
        const reason = crossBlocked ? `Restricted data cannot leave the companion provider for ${slot} without slot authorization.` : (egress.reason ?? "Model egress blocked by Kernel policy.");
        this.options.db.appendAuditEvent({ eventType: "gateway.egress_blocked", sessionId: request.sessionId, actor: "kernel", dataClass: storedClass, traceId, spanId: modelSpanId, payload: { target: egress.target, effectiveDataClass: dataClass, detectedInlineSecret: dataClass === "secret", reason } });
        throw new EgressBlockedError(reason, dataClass);
      }

      const session = this.options.db.getSession(request.sessionId);
      if (!session) throw new Error(`Session not found: ${request.sessionId}`);
      if (session.kind === "work" || session.channel.startsWith("eval")) this.options.db.lockSessionModel(session.id, slot, provider.name, provider.model);

      const maxOutputTokens = Math.min(Math.max(16, request.maxOutputTokens), this.maxOutputTokensCap);
      const messages = crossProvider && slot !== "companion" ? minimizeWorkerContext(scopedMessages) : scopedMessages;
      capturedMessages = messages;
      const curIdx = turnStart && scopedItems ? scopedItems.indexOf(turnStart) : -1;
      const lastUser = curIdx >= 0 ? curIdx : scopedItems?.findLastIndex((i) => i.type === "message" && i.role === "user") ?? -1;
      const selectedItems = crossProvider && slot !== "companion" ? (lastUser >= 0 ? scopedItems?.slice(lastUser) : undefined) : scopedItems;
      const selectedTurnIdx = turnStart && selectedItems ? selectedItems.indexOf(turnStart) : -1;
      const reserveUsd = request.estimatedReserveUsd ?? (provider.isMock ? 0
        : Math.max(this.defaultReserveUsd, estimateReserveUsd(request, messages, selectedItems, maxOutputTokens)));
      try {
        reservationId = this.options.budget.reserve({ sessionId: request.sessionId, turnKey: request.messageId, provider: provider.name, model: provider.model, reserveUsd, pool, roleSlot: slot }).id;
      } catch (err) {
        if (err instanceof BudgetExceededError) this.options.db.appendAuditEvent({ eventType: "gateway.budget_blocked", sessionId: request.sessionId, actor: "kernel", dataClass: "public", traceId, spanId: modelSpanId, payload: { provider: provider.name, model: provider.model, reserveUsd, reason: err.message } });
        throw err;
      }

      cachePrefixDrift = this.recordPrefix(request, provider, reasoningEffort);
      emitTraceStart();
      this.options.db.appendAuditEvent({ eventType: "gateway.model_started", sessionId: request.sessionId, actor: "kernel", dataClass: storedClass, traceId, spanId: modelSpanId, payload: { reservationId, provider: provider.name, model: provider.model, isMock: provider.isMock, messageCount: scopedMessages.length, maxOutputTokens, reserveUsd, roleSlot: slot, pool, cachePrefixDrift, compaction: request.metadata?.compaction } });

      const items = selectedItems?.map((i) => i.type === "message"
        ? { type: "message" as const, role: i.role, content: i.content, ...(i.images?.length ? { images: i.images } : {}) }
        : i.type === "function_call"
          ? { type: "function_call" as const, callId: i.callId, name: i.name, argumentsJson: i.argumentsJson, ...(i.vendorExtra ? { vendorExtra: i.vendorExtra } : {}), ...(i.providerContext ? { providerContext: i.providerContext } : {}) }
          : { type: "function_call_output" as const, callId: i.callId, output: i.output });

      for await (const chunk of provider.stream({
        instructions: request.instructions, messages: messages.map(({ role, content, images }) => ({ role, content, ...(images?.length ? { images } : {}) })),
        items, tools: request.tools, maxOutputTokens, signal: request.signal, currentTurnItemStart: selectedTurnIdx >= 0 ? selectedTurnIdx : undefined,
        reasoningEffort, reasoningSummary, omitReasoningParameters: request.omitReasoningParameters,
        sessionId: request.sessionId, promptCacheKey: cacheKey, parallelToolCalls: request.parallelToolCalls,
        onRetry: (detail?: ProviderRetryDetail) => {
          retryCount += 1;
          try {
            this.options.traceSink?.onProviderRetry?.({
              traceId,
              modelSpanId,
              sessionId: request.sessionId,
              messageId: request.messageId ?? null,
              provider: provider.name,
              model: provider.model,
              detail: detail ?? { attempt: retryCount, delayMs: 0, errorName: "RetryableError" },
              at: new Date().toISOString(),
            });
          } catch { /* fail-open */ }
        },
      })) {
        if (chunk.type === "reasoning_delta" && !reasoningSummary) continue;
        if (chunk.type === "delta") { if (ttftMs === null && chunk.text.length > 0) ttftMs = Math.max(0, Math.round(performance.now() - startedAt)); partialChars += chunk.text.length; }
        if (chunk.type === "completed") {
          if (ttftMs === null) ttftMs = Math.max(0, Math.round(performance.now() - startedAt));
          usage = chunk.usage; responseId = chunk.responseId;
          finishReason = chunk.finishReason ?? null;
          providerRequestId = chunk.providerRequestId ?? null;
          responseHeaders = chunk.responseHeaders ?? {};
          this.options.budget.settle(reservationId, usage); completed = true;
          this.options.db.appendAuditEvent({ eventType: "gateway.model_completed", sessionId: request.sessionId, actor: "kernel", dataClass: storedClass, traceId, spanId: modelSpanId, payload: { reservationId, provider: provider.name, model: provider.model, responseId: responseId ?? null, providerRequestId, finishReason, usage, retryCount, cachePrefixDrift } });
          try {
            const normalizedFinish = (finishReason ?? "").toLowerCase();
            const truncated = normalizedFinish === "length" || normalizedFinish === "max_tokens" || normalizedFinish === "max_output_tokens" || normalizedFinish === "model_context_window_exceeded" || normalizedFinish === "content_filter";
            const captureWireOnSuccess = request.metadata?.captureWireOnSuccess === true;
            const offset = Math.max(0, capturedMessages.length - 8);
            const buildWireCapture = () => ({
              instructionsHash,
              instructionsPreview: request.instructions.slice(0, 1200),
              toolsHash,
              toolNames: (request.tools ?? []).map((t) => t.name),
              messages: capturedMessages.slice(offset).map((m) => ({
                messageId: m.messageId ?? null,
                role: m.role,
                content: m.content.slice(0, 1500),
                dataClass: m.dataClass,
              })),
              recalledMemoryIds: request.recalledMemoryIds ?? [],
              dataClass: storedClass,
            });
            this.options.traceSink?.onModelComplete?.({
              traceId,
              modelSpanId,
              sessionId: request.sessionId,
              messageId: request.messageId ?? null,
              reservationId,
              provider: provider.name,
              model: provider.model,
              roleSlot: slot,
              taskKind,
              responseId: responseId ?? null,
              providerRequestId,
              responseHeaders,
              finishReason,
              truncated,
              ttftMs,
              latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
              retryCount,
              usage,
              cachePrefixDrift: cachePrefixDrift ? { reason: cachePrefixDrift } : null,
              wireCapture: (truncated || captureWireOnSuccess) ? buildWireCapture() : undefined,
              endedAt: new Date().toISOString(),
            });
          } catch { /* fail-open */ }
        }
        yield chunk;
      }
    } catch (err) {
      outcome = request.signal?.aborted || (err instanceof Error && err.name === "AbortError") ? "aborted" : "error";
      emitTraceStart();
      const errObj = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
      const httpStatus = typeof errObj.status === "number" ? errObj.status : null;
      const providerErrorCode = typeof errObj.code === "string" ? errObj.code : null;
      const errProviderRequestId = typeof errObj.providerRequestId === "string" ? errObj.providerRequestId : null;
      const retryAfterMs = typeof errObj.retryAfterMs === "number" ? errObj.retryAfterMs : null;
      const errHeaders = errObj.responseHeaders && typeof errObj.responseHeaders === "object"
        ? (errObj.responseHeaders as Record<string, string>)
        : {};
      const rawErrorBody = typeof errObj.body === "string" ? errObj.body.slice(0, 4096) : null;
      const errorName = err instanceof Error ? err.name : "UnknownError";
      const errorCode = err instanceof EgressBlockedError ? err.code
        : err instanceof BudgetExceededError ? err.code
          : outcome === "aborted" ? "gateway.model_aborted" : "gateway.model_error";

      this.options.db.appendAuditEvent({
        eventType: outcome === "aborted" ? "gateway.model_aborted" : "gateway.model_error",
        sessionId: request.sessionId,
        actor: "kernel",
        dataClass: "public",
        traceId,
        spanId: modelSpanId,
        payload: {
          reservationId, provider: provider.name, model: provider.model, partialChars, retryCount, cachePrefixDrift,
          error: errorName, httpStatus, providerErrorCode, providerRequestId: errProviderRequestId,
        },
      });
      try {
        const offset = Math.max(0, capturedMessages.length - 8);
        this.options.traceSink?.onModelError?.({
          traceId,
          modelSpanId,
          sessionId: request.sessionId,
          messageId: request.messageId ?? null,
          reservationId,
          provider: provider.name,
          model: provider.model,
          roleSlot: slot,
          taskKind,
          outcome,
          errorName,
          errorCode,
          errorMessage: err instanceof Error ? err.message : String(err),
          httpStatus,
          providerErrorCode,
          providerRequestId: errProviderRequestId,
          retryAfterMs,
          responseHeaders: errHeaders,
          rawErrorBody,
          partialChars,
          ttftMs,
          latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
          retryCount,
          cachePrefixDrift: cachePrefixDrift ? { reason: cachePrefixDrift } : null,
          wireCapture: outcome === "error" ? {
            instructionsHash,
            instructionsPreview: request.instructions.slice(0, 1200),
            toolsHash,
            toolNames: (request.tools ?? []).map((t) => t.name),
            messages: capturedMessages.slice(offset).map((m) => ({
              messageId: m.messageId ?? null,
              role: m.role,
              content: m.content.slice(0, 1500),
              dataClass: m.dataClass,
            })),
            recalledMemoryIds: request.recalledMemoryIds ?? [],
            dataClass: storedClass,
          } : undefined,
          endedAt: new Date().toISOString(),
        });
      } catch { /* fail-open */ }
      throw err;
    } finally {
      if (!completed && reservationId) {
        if (!provider.isMock && partialChars > 0) {
          const outputTokens = Math.max(1, Math.ceil(partialChars / 3));
          usage = { inputTokens: 0, cachedTokens: 0, outputTokens, estimatedCostUsd: Number(((outputTokens / 1_000_000) * 8).toFixed(6)) };
          this.options.budget.settle(reservationId, usage);
        } else this.options.budget.release(reservationId);
        if (outcome === "normal") outcome = "aborted";
      }
      const previewText = (request.queryPreview ?? request.messages.at(-1)?.content ?? "").slice(0, 160);
      const preview = dataClass === "restricted" || dataClass === "secret" || detectInlineSecretPattern([previewText]) ? null : previewText;
      this.options.db.insertTurnTrace({
        sessionId: this.options.db.getSession(request.sessionId) ? request.sessionId : null, messageId: request.messageId ?? null, roleSlot: slot,
        provider: provider.name, model: provider.model, identityHashes: request.identityHashes ?? {}, recalledMemoryIds: request.recalledMemoryIds ?? [],
        queryPreview: preview, dataClass: storedClass, inputTokens: usage.inputTokens, cachedTokens: usage.cachedTokens, outputTokens: usage.outputTokens,
        costUsd: usage.estimatedCostUsd, latencyMs: Math.max(0, Math.round(performance.now() - startedAt)), outcomeSignal: outcome,
        metadata: { pool, crossProvider, reservationId, responseId: responseId ?? null, providerRequestId, finishReason, taskKind, traceId, spanId: modelSpanId, stepIndex: request.stepIndex ?? null, ttftMs, cachePrefixDrift, retryCount, compaction: request.metadata?.compaction },
      });
    }
  }
}
