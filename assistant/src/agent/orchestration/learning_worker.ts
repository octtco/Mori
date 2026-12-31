import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import { createHash } from "node:crypto";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { KernelGateway } from "../../kernel/gateway.ts";
import type {
  CognitiveEvidenceEntry, CognitiveIndexRecord, CognitiveScope, CognitiveVisibility,
  LearningOutboxRecord, MessageRecord, ModelRoleSlot,
} from "../../types.ts";
import type { CognitiveIndex } from "../cognition/cognitive_index.ts";
import type { FeedbackLedger } from "../cognition/feedback_ledger.ts";
import { normalizeScope, normalizeVisibility } from "../cognition/markdown_vault.ts";
import { getCurrentTraceContext, newSpanId, newTraceId, parseTraceCarrier, runWithTraceContext } from "../observability/trace_context.ts";
import type { TraceStore } from "../observability/trace_store.ts";

export interface LearningSweepReport {
  processed: number;
  completed: number;
  failed: number;
  skippedRevoked: number;
  skippedDisabled: number;
  skippedModelUnavailable: number;
  skippedVisibilityDisjoint: number;
}

export interface PinnedModelCheck {
  (provider: string, model: string, slot: ModelRoleSlot): boolean;
}

export interface LearningContextMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  target: boolean;
  contextOnly?: boolean;
  partIndex?: number;
  partCount?: number;
}

export interface LearningVisibleEntitySummary {
  itemId: string;
  version: number;
  kind: "episode" | "candidate" | "note";
  entityKey: string | null;
  title: string;
  currentStatus: string | null;
  domain: string | null;
  summary: string;
}

export interface LearningContextPacket {
  sessionId: string;
  visibility: CognitiveVisibility;
  projectId: string | null;
  taskKind: string | null;
  targetMessageIds: string[];
  nearbyDialogue: LearningContextMessage[];
  visibleItems: LearningVisibleEntitySummary[];
}

export interface LearningProposalDecision {
  kind: "entity_transition" | "preference_candidate" | "counterexample";
  entityKey?: string;
  slug?: string;
  title?: string;
  category?: "entities" | "preferences" | "decisions" | "general";
  nextStatus?: string;
  summary?: string;
  domain?: string;
  sourceMessageIds: string[];
  occurredAt?: string | null;
  targetItemId?: string;
  expectedVersion?: number;
}

export interface LearningProposalOutput {
  decisions: LearningProposalDecision[];
  noOpReason?: string;
}

export type LearningProposalExtractor = (packet: LearningContextPacket) => Promise<LearningProposalOutput> | LearningProposalOutput;

const LEARNING_PROPOSAL_SYSTEM_PROMPT = [
  "You are Alcor's asynchronous background cognitive learning judge.",
  "Given a JSON context packet containing `targetMessageIds`, `nearbyDialogue` (assistant turns have `contextOnly: true`), and `visibleItems` (existing Wiki entities / candidates visible in this scope), decide whether any durable long-term facts, entity state transitions, or domain-scoped preference observations about the USER should be proposed.",
  "If a long target user message is split across consecutive `partIndex`/`partCount` entries sharing the same `id`, evaluate all parts holistically and prioritize final decisions or corrections stated later in the message over earlier drafts.",
  "",
  "STRICT JSON SCHEMA (return ONLY valid JSON, zero extra prose):",
  "{",
  "  \"decisions\": [",
  "    // 1) Create or update an entity/fact/decision:",
  "    { \"kind\": \"entity_transition\", \"entityKey\": \"hardware:nut75\", \"title\": \"Nut75 键盘\", \"nextStatus\": \"owned\", \"summary\": \"用户购买并持有 Nut75 键盘\", \"domain\": \"键盘\", \"sourceMessageIds\": [\"msg_1\"] },",
  "    //    (When updating an existing item from `visibleItems`, include `targetItemId` and `expectedVersion`.)",
  "    // 2) Record or reinforce a domain-scoped preference candidate:",
  "    { \"kind\": \"preference_candidate\", \"title\": \"键盘外观偏好\", \"summary\": \"用户喜欢键盘上的羽毛图案\", \"domain\": \"键盘\", \"sourceMessageIds\": [\"msg_1\"] },",
  "    //    (If an existing candidate in `visibleItems` expresses the same preference/behavior, ALWAYS include its `targetItemId` and `expectedVersion` to reinforce it instead of creating a duplicate!)",
  "    // 3) Retract/contradict an existing candidate from `visibleItems`:",
  "    { \"kind\": \"counterexample\", \"targetItemId\": \"cand_xxx\", \"expectedVersion\": 1, \"summary\": \"羽毛图案是同事的偏好，撤回原说法\", \"sourceMessageIds\": [\"msg_2\"] }",
  "  ],",
  "  \"noOpReason\": \"optional brief reason when decisions is []\"",
  "}",
  "",
  "REQUIRED FIELDS & INVARIANTS:",
  "1. `entity_transition` MUST include non-empty `nextStatus`, non-empty `summary`, `sourceMessageIds`, AND either `targetItemId` (update) OR both `entityKey` and `title` (create).",
  "2. `preference_candidate` MUST include non-empty `summary` and `sourceMessageIds`.",
  "3. `counterexample` MUST include non-empty `targetItemId`, non-empty `summary`, and `sourceMessageIds`.",
  "4. Return {\"decisions\": []} for casual chat, greetings, pure questions, hypotheticals, translations, quotes, or statements about OTHER people (e.g. \"我朋友买了 Nut75 键盘，我还没买\" MUST NOT record user ownership!).",
  "5. Resolve indirect coreferences using `nearbyDialogue` and `visibleItems` (e.g. if Nut75 keyboard is in `visibleItems` and user says \"我已经换掉那把键盘了\", emit an `entity_transition` with `targetItemId` + `expectedVersion` and `nextStatus: \"retired\"` or `\"unknown\"`).",
  "6. Keep distinct items/models strictly separate (e.g. `keyboard:orion` vs `mouse:orion`, `机械键盘` vs `机械手表`, `iPhone 15` vs `iPhone 16`).",
  "7. EVERY decision MUST cite one or more `sourceMessageIds` strictly chosen from `targetMessageIds`. NEVER cite assistant messages or IDs outside `targetMessageIds`.",
  "8. PREFERENCE REPLACEMENT & HABIT SWITCHES (CRITICAL): Whenever the user switches, stops, or retracts a habit or preference (e.g. \"不再喝美式，改喝热乌龙茶\", \"以后不用 X 了，改用 Y\"), you MUST inspect `visibleItems` and ALWAYS emit a `counterexample` (with `targetItemId` + `expectedVersion`) for EVERY contradicting `visibleItems` candidate in that domain (or an `entity_transition` with `nextStatus: \"retired\"` for a contradicting promoted preference/episode) alongside the new `preference_candidate` — NEVER leave opposing preferences active simultaneously.",
  "",
  "DECISION RUBRIC & BOUNDARY RULES:",
  "- Ownership & attribution: Only extract facts/preferences that belong to the USER directly. Statements about friends, family, coworkers, fictional characters, or public figures MUST be ignored unless the user explicitly states a personal stance (e.g. \"我朋友买了 HHKB，我用不惯\" -> do NOT create owned HHKB; optionally ignore or record user's layout dislike only if durable).",
  "- Ephemeral vs durable: Ignore one-off errands, single-meal cravings, temporary weather remarks, debugging commands, or task-local scratch notes unless the user expresses a repeating habit, durable ownership/status change, or lasting personal decision.",
  "- Versioned updates: Whenever an entity or preference in `visibleItems` already represents the same subject, ALWAYS copy its exact `itemId` into `targetItemId` and its exact `version` into `expectedVersion` rather than creating duplicate records. Use `entity_transition` for lifecycle transitions (`planned`, `ordered`, `owned`, `in_use`, `paused`, `sold`, `retired`, `unknown`) and `preference_candidate` / `counterexample` for behavioral/taste preferences.",
  "- Category selection (`entities` | `preferences` | `decisions` | `general`): Use `entities` for concrete hardware, software, projects, accounts, or physical items; `preferences` for recurring style/food/workflow tastes; `decisions` for explicit architectural or life choices; `general` for durable background facts that do not fit the other buckets.",
  "- Domain hygiene: Use concise, reusable domain labels (e.g. `键盘`, `饮品`, `设备`, `开发工具`, `日程`, `旅行`) matching existing `visibleItems` domains whenever applicable so recall and contradiction matching stay consistent.",
  "- Source grounding: Cite ONLY `id` values present in `targetMessageIds`. Never invent IDs, never cite assistant replies (`contextOnly: true`), and never speculate beyond explicit user statements.",
  "- Multi-part messages: When a single user message spans multiple parts (`partIndex` 1..N of `partCount`), read all parts before deciding so later self-corrections override earlier tentative statements.",
  "- Explicit forget requests: If the user is asking to delete or forget memories (e.g. \"把关于咖啡的记录忘掉\"), return `{\"decisions\": [], \"noOpReason\": \"user_forget_request\"}` rather than re-recording the topic being forgotten.",
  "",
  "WORKED EXAMPLES (STRICT JSON ONLY):",
  "Example A (New owned hardware + third-party trap + drink preference):",
  "Input target user msg `msg_a1`: \"我最近把主力键盘换成 Keychron Q1 Pro 了，写代码贼舒服。我哥们小李倒是买了个 HHKB，我用不惯。我喝咖啡只喝冰美式，绝不加糖不加奶。\"",
  "Output:",
  "{\"decisions\":[{\"kind\":\"entity_transition\",\"entityKey\":\"hardware:keychron-q1-pro\",\"title\":\"Keychron Q1 Pro 键盘\",\"category\":\"entities\",\"nextStatus\":\"owned\",\"summary\":\"用户当前主力键盘为 Keychron Q1 Pro\",\"domain\":\"键盘\",\"sourceMessageIds\":[\"msg_a1\"]},{\"kind\":\"preference_candidate\",\"title\":\"咖啡饮用偏好\",\"category\":\"preferences\",\"summary\":\"用户喝咖啡只喝冰美式，不加糖不加奶\",\"domain\":\"饮品\",\"sourceMessageIds\":[\"msg_a1\"]}]}",
  "",
  "Example B (Hardware replacement + preference switch contradicting `visibleItems`):",
  "Given `visibleItems` contains `wiki_q1` (version 1, Keychron Q1 Pro, owned) and `cand_coffee` (version 1, 冰美式偏好), and target user msg `msg_b1`: \"那个 Q1 Pro 上周卖掉了，现在直接用 MacBook 自带键盘；以后别推美式了，胃不好改喝热乌龙茶了\"",
  "Output:",
  "{\"decisions\":[{\"kind\":\"entity_transition\",\"targetItemId\":\"wiki_q1\",\"expectedVersion\":1,\"nextStatus\":\"sold\",\"summary\":\"用户已将 Keychron Q1 Pro 键盘出售\",\"domain\":\"键盘\",\"sourceMessageIds\":[\"msg_b1\"]},{\"kind\":\"entity_transition\",\"entityKey\":\"hardware:macbook-builtin-keyboard\",\"title\":\"MacBook 自带键盘\",\"category\":\"entities\",\"nextStatus\":\"in_use\",\"summary\":\"用户当前改用 MacBook 自带键盘作为主力输入\",\"domain\":\"键盘\",\"sourceMessageIds\":[\"msg_b1\"]},{\"kind\":\"counterexample\",\"targetItemId\":\"cand_coffee\",\"expectedVersion\":1,\"summary\":\"用户因胃部原因不再喝冰美式咖啡\",\"sourceMessageIds\":[\"msg_b1\"]},{\"kind\":\"preference_candidate\",\"title\":\"饮品偏好\",\"category\":\"preferences\",\"summary\":\"用户改喝热乌龙茶，不希望再推荐美式咖啡\",\"domain\":\"饮品\",\"sourceMessageIds\":[\"msg_b1\"]}]}",
  "",
  "Example C (No-op casual question / pure request):",
  "Input target user msg `msg_c1`: \"帮我看看今天天气怎么样，顺便把刚才的文件改一下\"",
  "Output:",
  "{\"decisions\":[],\"noOpReason\":\"ephemeral_task_request\"}",
].join("\n");

/**
 * Computes intersection of multiple visibilities (V1.3 §7.2):
 * - Disjoint visibilities (e.g. project:webox vs project:alcor, or side_chat:A vs side_chat:B) return null (NEVER merge!).
 * - Narrower visibility wins when nested (side_chat inside global -> side_chat; project inside global -> project).
 */
export function intersectVisibilities(list: readonly CognitiveVisibility[]): CognitiveVisibility | null {
  if (!list.length) return { kind: "global" };
  let acc = normalizeVisibility(list[0]);
  for (const raw of list.slice(1)) {
    const next = normalizeVisibility(raw);
    if (acc.kind === "global") { acc = next; continue; }
    if (next.kind === "global") continue;
    if (acc.kind === next.kind) {
      if (acc.id !== next.id) return null;
      continue;
    }
    // side_chat & project: only intersect inside that specific side_chat (never promote side_chat out to project!)
    if (acc.kind === "side_chat") continue;
    if (next.kind === "side_chat") { acc = next; continue; }
  }
  return acc;
}

function canonicalVisKey(vis: CognitiveVisibility): string {
  const n = normalizeVisibility(vis);
  return n.kind === "global" ? "global" : `${n.kind}:${(n.id ?? "").toLowerCase()}`;
}

function isItemVisibleInScope(itemVis: CognitiveVisibility, targetVis: CognitiveVisibility): boolean {
  const iv = normalizeVisibility(itemVis);
  const tv = normalizeVisibility(targetVis);
  if (iv.kind === "global") return true;
  if (tv.kind === "global") return false;
  if (iv.kind === tv.kind) return (iv.id ?? "").toLowerCase() === (tv.id ?? "").toLowerCase();
  return false;
}

function isTruncatedFinishReason(reason?: string): boolean {
  if (!reason) return false;
  const r = reason.toLowerCase();
  return r === "length" || r === "max_tokens" || r === "max_output_tokens" || r === "model_context_window_exceeded" || r === "content_filter";
}

/**
 * F01: Always incorporates a stable digest of the FULL canonical `entityKey` into the filename slug
 * so distinct entities sharing a suffix (`keyboard:orion` vs `mouse:orion`), explicit duplicate slugs,
 * or truncated names NEVER map to the same Markdown path on disk!
 */
function buildSafeEntityKeyAndSlug(decision: LearningProposalDecision): { entityKey: string; slug: string; title: string } {
  const title = (decision.title?.trim() || decision.entityKey?.trim() || "").slice(0, 80);
  const rawKey = (decision.entityKey?.trim() || `entity:${title}`).toLowerCase().replace(/\s+/g, "-").slice(0, 120);
  const entityKey = rawKey.includes(":") ? rawKey : `entity:${rawKey}`;
  const readableBase = (decision.slug?.trim() || entityKey.replace(/[:/]+/g, "-") || title)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const digest = createHash("sha256").update(entityKey).digest("hex").slice(0, 10);
  const slug = readableBase.length >= 2 ? `${readableBase}-${digest}` : `ent_${digest}`;
  return { entityKey, slug, title };
}

function validateDecisionSchema(d: LearningProposalDecision): string | null {
  if (!Array.isArray(d.sourceMessageIds) || d.sourceMessageIds.length === 0 || d.sourceMessageIds.some((id) => typeof id !== "string" || !id.trim())) {
    return "missing_source_message_ids";
  }
  if (d.kind === "entity_transition") {
    if (!d.nextStatus?.trim()) return "entity_transition_missing_nextStatus";
    if (!d.summary?.trim()) return "entity_transition_missing_summary";
    const hasTarget = Boolean(d.targetItemId?.trim());
    const hasIdentity = Boolean(d.entityKey?.trim()) && Boolean(d.title?.trim());
    if (!hasTarget && !hasIdentity) return "entity_transition_missing_identity";
    return null;
  }
  if (d.kind === "preference_candidate") {
    if (!d.summary?.trim()) return "preference_candidate_missing_summary";
    return null;
  }
  if (d.kind === "counterexample") {
    if (!d.targetItemId?.trim()) return "counterexample_missing_targetItemId";
    if (!d.summary?.trim()) return "counterexample_missing_summary";
    return null;
  }
  return `unsupported_decision_kind:${String(d.kind)}`;
}

function parseLearningProposalJson(rawText: string): { ok: true; output: LearningProposalOutput } | { ok: false; reason: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, reason: "empty_response" };
  let jsonText = trimmed;
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced?.[1]) {
    jsonText = fenced[1].trim();
  } else if (!jsonText.startsWith("{")) {
    const start = jsonText.indexOf("{");
    const end = jsonText.lastIndexOf("}");
    if (start >= 0 && end > start) jsonText = jsonText.slice(start, end + 1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "root_not_object" };
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.decisions)) {
    return { ok: false, reason: "missing_decisions_array" };
  }
  const decisions: LearningProposalDecision[] = [];
  for (const raw of obj.decisions) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, reason: "invalid_decision_entry" };
    }
    const d = raw as Record<string, unknown>;
    const kind = d.kind;
    if (kind !== "entity_transition" && kind !== "preference_candidate" && kind !== "counterexample") {
      return { ok: false, reason: `unsupported_decision_kind:${String(kind)}` };
    }
    if (!Array.isArray(d.sourceMessageIds) || d.sourceMessageIds.some((id) => typeof id !== "string" || !id.trim())) {
      return { ok: false, reason: "invalid_source_message_ids" };
    }
    const category = d.category === "entities" || d.category === "preferences" || d.category === "decisions" || d.category === "general"
      ? d.category
      : undefined;
    const normalized: LearningProposalDecision = {
      kind,
      entityKey: typeof d.entityKey === "string" ? d.entityKey.trim() : undefined,
      slug: typeof d.slug === "string" ? d.slug.trim() : undefined,
      title: typeof d.title === "string" ? d.title.trim() : undefined,
      category,
      nextStatus: typeof d.nextStatus === "string" ? d.nextStatus.trim() : undefined,
      summary: typeof d.summary === "string" ? d.summary.trim() : undefined,
      domain: typeof d.domain === "string" ? d.domain.trim() : undefined,
      sourceMessageIds: d.sourceMessageIds.map((id) => String(id).trim()),
      occurredAt: typeof d.occurredAt === "string" && d.occurredAt.trim() ? d.occurredAt.trim() : null,
      targetItemId: typeof d.targetItemId === "string" && d.targetItemId.trim() ? d.targetItemId.trim() : undefined,
      expectedVersion: typeof d.expectedVersion === "number" && Number.isInteger(d.expectedVersion) ? d.expectedVersion : undefined,
    };
    // F05: Reject incomplete placeholder decisions before any persistence or marking evaluated!
    const schemaErr = validateDecisionSchema(normalized);
    if (schemaErr) return { ok: false, reason: schemaErr };
    decisions.push(normalized);
  }
  return {
    ok: true,
    output: {
      decisions,
      noOpReason: typeof obj.noOpReason === "string" ? obj.noOpReason.trim() : undefined,
    },
  };
}

function isBudgetExceededError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; name?: unknown };
    if (rec.code === "BUDGET_EXCEEDED" || rec.name === "BudgetExceededError") return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:BUDGET_EXCEEDED|budget[_\s-]?exceeded|exceeds\s+turn\s+limit)/i.test(msg);
}

const MIN_BUDGET_BACKOFF_MS = 60 * 60 * 1000;

/**
 * F09: Strictly requires explicit `learningEligible === true` stamped at message creation;
 * messages created while auto-learning was OFF (including steered turns) or missing eligibility
 * metadata are NEVER presumed eligible!
 */
function isMessageEligibleForBatch(msg: MessageRecord): boolean {
  if (msg.role !== "user") return false;
  if (msg.dataClass === "restricted") return false;
  if (msg.metadata.superseded === true) return false;
  if (msg.metadata.learningEligible !== true) return false;
  if (msg.metadata.systemContinuation === true) return false;
  if (msg.metadata.controlFastPath === true) return false;
  if (msg.metadata.untrustedToolResult === true) return false;
  const trimmed = msg.content.trim();
  if (!trimmed || trimmed.startsWith("/tool")) return false;
  if (msg.metadata.userAuthored !== true && trimmed.startsWith("[系统通知：")) return false;
  return true;
}

/**
 * L3 Asynchronous Learning Outbox Consumer (V1.3 §7.2 + LLM Proposal Architecture).
 *
 * Architectural invariant:
 * - Natural language semantic judgments (learning value, speaker ownership, coreference, entity identity,
 *   domain applicability) belong strictly to the pinned LLM with visibility-isolated dialogue context.
 * - Deterministic code enforces provenance (all cited sources, strict create vs update), visibility
 *   intersection (V02), authority bounds (never user_explicit), version fences (C04), chronological
 *   ordering (#01), revocations (A10/F04/F11), pinned-model isolation (V03), truncation rejection (F06),
 *   strict schema validation (F05), per-event retry/backoff (R09), and bounded O(window) DB reads.
 */
export class LearningWorker {
  private readonly customHandlers = new Map<string, (event: LearningOutboxRecord) => Promise<void> | void>();

  constructor(
    private readonly db: KernelDatabase,
    private readonly cognitiveIndex: CognitiveIndex,
    private readonly feedbackLedger: FeedbackLedger,
    private readonly gateway?: KernelGateway,
    private readonly checkPinnedModel?: PinnedModelCheck,
    private readonly proposalExtractor?: LearningProposalExtractor,
    private readonly traceStore?: TraceStore,
  ) {}

  public isAutoLearningEnabled(): boolean {
    return this.db.getState("auto_learning_enabled") !== "false";
  }

  public setAutoLearningEnabled(enabled: boolean): void {
    this.db.setState("auto_learning_enabled", enabled ? "true" : "false");
    this.db.appendAuditEvent({ eventType: "learning.toggle_updated", actor: "user", dataClass: "public", payload: { enabled } });
  }

  /** Allows tests or extensions to register deterministic per-event handlers (e.g. R09 fault injection). */
  public registerEventHandler(eventType: string, handler: (event: LearningOutboxRecord) => Promise<void> | void): void {
    this.customHandlers.set(eventType, handler);
  }

  /**
   * Wakes budget-deferred learning outbox events immediately when `researchDailyBudgetUsd` is raised:
   * - Resets `next_run_at` to `now` for pending/failed events deferred due to `BUDGET_EXCEEDED`.
   * - Revives `dead_letter` events from the last 24h whose `last_error` matches `BUDGET_EXCEEDED`
   *   (`status = 'pending'`, `retry_count = 0`, `next_run_at = now`).
   * Incurs 0 SQLite writes when no matching events exist.
   */
  public wakeBudgetDeferredEvents(nowDate: Date = new Date()): number {
    const nowIso = nowDate.toISOString();
    const cutoff24hIso = new Date(nowDate.getTime() - 24 * 60 * 60 * 1000).toISOString();

    // Read-only pre-check first so zero-match calls incur 0 SQLite WAL writes/transactions.
    const candidates = this.db.raw
      .query<
        { event_id: string; status: string; next_run_at: string; last_error: string | null; updated_at: string },
        [string, string, string]
      >(
        `SELECT event_id, status, next_run_at, last_error, updated_at
         FROM learning_outbox
         WHERE (status IN ('pending', 'failed') AND next_run_at > ? AND (lease_until IS NULL OR lease_until <= ?))
            OR (status = 'dead_letter' AND updated_at >= ?)`,
      )
      .all(nowIso, nowIso, cutoff24hIso);

    const toWake = candidates.filter((row) => row.last_error != null && isBudgetExceededError(row.last_error));
    if (toWake.length === 0) return 0;

    let woken = 0;
    this.db.raw.transaction(() => {
      // Atomic CAS WHERE guards ensure we never clobber an event that completed or was leased concurrently.
      const wakeDeferredStmt = this.db.raw.query(
        `UPDATE learning_outbox
         SET status = 'pending', next_run_at = ?, lease_until = NULL, updated_at = ?
         WHERE event_id = ?
           AND status IN ('pending', 'failed')
           AND next_run_at > ?
           AND (lease_until IS NULL OR lease_until <= ?)`,
      );
      const reviveDeadLetterStmt = this.db.raw.query(
        `UPDATE learning_outbox
         SET status = 'pending', retry_count = 0, next_run_at = ?, lease_until = NULL, updated_at = ?
         WHERE event_id = ?
           AND status = 'dead_letter'
           AND updated_at >= ?`,
      );
      for (const row of toWake) {
        const res = row.status === "dead_letter"
          ? reviveDeadLetterStmt.run(nowIso, nowIso, row.event_id, cutoff24hIso)
          : wakeDeferredStmt.run(nowIso, nowIso, row.event_id, nowIso, nowIso);
        woken += res.changes;
      }
    })();

    if (woken > 0) {
      this.db.appendAuditEvent({
        eventType: "learning.budget_deferred_woken",
        actor: "system",
        dataClass: "public",
        payload: { wokenCount: woken, now: nowIso },
      });
    }
    return woken;
  }

  private isModelAvailable(event: LearningOutboxRecord): boolean {
    if (!event.pinnedProvider || !event.pinnedModel) return true;
    const slot: ModelRoleSlot = event.pinnedSlot ?? "companion";
    if (this.checkPinnedModel) return this.checkPinnedModel(event.pinnedProvider, event.pinnedModel, slot);
    if (!this.gateway) return true;
    const info = this.gateway.getSlotInfo(slot);
    return info.name === event.pinnedProvider && info.model === event.pinnedModel;
  }

  private validateFourGates(event: LearningOutboxRecord): { ok: true; visibility: CognitiveVisibility } | { ok: false; reason: "revoked" | "stale_source" | "disjoint_visibility"; detail: string } {
    const allowed = (id: string) => resolveSideChatCapabilities(this.db.getSession(id)).allowLearning;
    if (!allowed(event.sessionId) || event.sourceRefs.some(ref => {
      if (ref.startsWith("message:")) {
        const message = this.db.getMessage(ref.slice(8));
        return message && !allowed(message.sessionId);
      }
      return /^(session|side_chat):/.test(ref) && !allowed(ref.slice(ref.indexOf(":") + 1));
    })) return { ok: false, reason: "stale_source", detail: "Isolated learning source." };
    const isMultiMessageFlush = event.eventType === "pre_compaction_flush";

    if (!isMultiMessageFlush) {
      // Gate 1: Not revoked in external revocations.jsonl (A10 / R09)
      const revoked = this.cognitiveIndex.vault.isRevoked({ sourceRefs: event.sourceRefs, matchItemDerivedSources: true });
      if (revoked) {
        return { ok: false, reason: "revoked", detail: `Source revoked (${revoked.itemId}).` };
      }

      // Gate 2: Source messages still exist and are not superseded/restricted (V05 / A10)
      for (const ref of event.sourceRefs) {
        if (ref.startsWith("message:")) {
          const msgId = ref.slice("message:".length);
          const msg = this.db.getMessage(msgId);
          if (!msg || msg.metadata.superseded === true || msg.dataClass === "restricted") {
            return { ok: false, reason: "stale_source", detail: `Message source ${msgId} missing, superseded, or restricted.` };
          }
        }
      }
    }

    // Gate 3: Task revision still current (C04: never learn from superseded stale revision!)
    if (event.taskId && event.taskRevision != null) {
      const task = this.db.getSession(event.taskId);
      if (task && (task.taskRevision ?? 1) > event.taskRevision) {
        return { ok: false, reason: "stale_source", detail: `Task revision ${event.taskRevision} superseded by ${task.taskRevision}.` };
      }
    }

    // Gate 4: Visibility intersection across all declared source visibilities (V02)
    const payloadVisList = Array.isArray(event.payload.sourceVisibilities)
      ? (event.payload.sourceVisibilities as CognitiveVisibility[])
      : [event.visibility];
    const intersected = intersectVisibilities([event.visibility, ...payloadVisList]);
    if (!intersected) {
      return { ok: false, reason: "disjoint_visibility", detail: "Source visibilities have empty intersection; refusing to merge." };
    }
    return { ok: true, visibility: intersected };
  }

  private markEventFailed(event: LearningOutboxRecord, err: unknown, nowDate: Date, maxRetries: number, report: LearningSweepReport): void {
    if (!this.db.getLearningEvent(event.eventId)) {
      report.skippedRevoked += 1;
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    const budgetExceeded = isBudgetExceededError(err);
    const nextRetry = event.retryCount + 1;
    let backoffMs: number;
    if (budgetExceeded) {
      const nextUtcMidnightMs = Date.UTC(
        nowDate.getUTCFullYear(),
        nowDate.getUTCMonth(),
        nowDate.getUTCDate() + 1,
        0,
        0,
        5,
        0,
      );
      backoffMs = Math.max(MIN_BUDGET_BACKOFF_MS, nextUtcMidnightMs - nowDate.getTime());
    } else {
      backoffMs = Math.min(300_000, 1_000 * (2 ** Math.min(nextRetry, 8)));
    }
    const nextRunAt = new Date(nowDate.getTime() + backoffMs).toISOString();
    this.db.updateLearningEvent(event.eventId, {
      status: nextRetry >= maxRetries ? "dead_letter" : "failed",
      retryCount: nextRetry,
      nextRunAt,
      leaseUntil: null,
      lastError: msg.slice(0, 500),
    });
    this.db.appendAuditEvent({
      eventType: "learning.event_failed", sessionId: event.sessionId, actor: "system", dataClass: "public",
      payload: {
        eventId: event.eventId,
        eventType: event.eventType,
        retryCount: nextRetry,
        ...(budgetExceeded ? { reason: "BUDGET_EXCEEDED", nextRunAt } : {}),
        error: msg.slice(0, 240),
      },
    });
    report.failed += 1;
  }

  public async processDueEvents(options: { limit?: number; now?: Date; maxRetries?: number } = {}): Promise<LearningSweepReport> {
    const report: LearningSweepReport = {
      processed: 0, completed: 0, failed: 0, skippedRevoked: 0,
      skippedDisabled: 0, skippedModelUnavailable: 0, skippedVisibilityDisjoint: 0,
    };
    if (!this.isAutoLearningEnabled()) {
      report.skippedDisabled = this.db.listLearningOutbox("pending", options.limit ?? 20).length;
      return report;
    }

    const nowDate = options.now ?? new Date();
    const nowIso = nowDate.toISOString();
    const hasDue = Boolean(
      this.db.raw.query<{ ok: number }, [string, string]>(
        "SELECT 1 AS ok FROM learning_outbox WHERE (status IN ('pending', 'failed') AND next_run_at <= ?) OR (status = 'leased' AND lease_until IS NOT NULL AND lease_until <= ?) LIMIT 1",
      ).get(nowIso, nowIso),
    );
    if (!hasDue) return report;

    const maxRetries = options.maxRetries ?? 5;
    const due = this.db.leaseDueLearningEvents(options.limit ?? 20, 60_000, nowDate);

    // Coalesce multiple leased `turn_learning_extract` events sharing the same (session, visibility, pinned model)
    // into ONE batched LLM proposal call so backlog drains don't burn 1 model call per greeting!
    const hasCustomTurnHandler = this.customHandlers.has("turn_learning_extract");
    interface ReadyTurnEvent {
      event: LearningOutboxRecord;
      visibility: CognitiveVisibility;
      message: MessageRecord | null;
      projectId: string | null;
      taskKind: string | null;
      origin: CognitiveEvidenceEntry["origin"];
    }
    const turnBatches = new Map<string, ReadyTurnEvent[]>();
    const nonBatchEvents: Array<{ event: LearningOutboxRecord; visibility: CognitiveVisibility }> = [];

    for (const event of due) {
      report.processed += 1;
      const gate = this.validateFourGates(event);
      if (!gate.ok) {
        if (this.db.getLearningEvent(event.eventId)) {
          this.db.updateLearningEvent(event.eventId, { status: "completed", lastError: `Skipped (${gate.reason}): ${gate.detail}` });
        }
        if (gate.reason === "revoked") report.skippedRevoked += 1;
        else if (gate.reason === "disjoint_visibility") report.skippedVisibilityDisjoint += 1;
        continue;
      }

      const requiresModel = event.payload.requiresModel === true;
      if (requiresModel && !this.isModelAvailable(event)) {
        if (this.db.getLearningEvent(event.eventId)) {
          this.db.updateLearningEvent(event.eventId, {
            status: "skipped_model_unavailable",
            lastError: `Pinned model ${event.pinnedProvider}/${event.pinnedModel} unavailable; retained local record without silent provider switch.`,
          });
        }
        this.db.appendAuditEvent({
          eventType: "learning.skipped_model_unavailable", sessionId: event.sessionId, actor: "system", dataClass: "public",
          payload: { eventId: event.eventId, pinnedProvider: event.pinnedProvider, pinnedModel: event.pinnedModel, pinnedSlot: event.pinnedSlot },
        });
        report.skippedModelUnavailable += 1;
        continue;
      }

      if (event.eventType === "turn_learning_extract" && !hasCustomTurnHandler) {
        const p = event.payload;
        const origin = (p.origin === "web" || p.origin === "tool" || p.origin === "system" ? p.origin : "user") as CognitiveEvidenceEntry["origin"];
        const msgId = typeof p.userMessageId === "string"
          ? p.userMessageId
          : (event.sourceRefs[0]?.startsWith("message:") ? event.sourceRefs[0].slice("message:".length) : "");
        const msg = msgId ? this.db.getMessage(msgId) : null;
        const eligibleMsg = origin !== "web" && msg && isMessageEligibleForBatch(msg) && !msg.metadata.learningEvaluatedAt ? msg : null;
        if (!eligibleMsg) {
          if (this.db.getLearningEvent(event.eventId)) {
            this.db.updateLearningEvent(event.eventId, { status: "completed", lastError: null });
            report.completed += 1;
          } else {
            report.skippedRevoked += 1;
          }
          continue;
        }
        // S09: Retrying events (`retryCount > 0`) MUST run isolated (1 event per batch) so a poison retry
        // never drags healthy new messages in the same session into failure!
        const batchKey = event.retryCount > 0
          ? `retry:${event.eventId}`
          : [
              event.sessionId,
              canonicalVisKey(gate.visibility),
              event.pinnedProvider ?? "",
              event.pinnedModel ?? "",
              event.pinnedSlot ?? "companion",
              origin,
            ].join("|");
        const list = turnBatches.get(batchKey) ?? [];
        list.push({
          event,
          visibility: gate.visibility,
          message: eligibleMsg,
          projectId: typeof p.projectId === "string" ? p.projectId : null,
          taskKind: typeof p.taskKind === "string" ? p.taskKind : null,
          origin,
        });
        turnBatches.set(batchKey, list);
        continue;
      }

      nonBatchEvents.push({ event, visibility: gate.visibility });
    }

    // S03: Split wide healthy batches into contiguous buckets by chronological message span (>40), time gap (>30m), or size (>=8)
    // so a short reply hours/dozens of messages later NEVER loses its immediately preceding question to `maxBetween` truncation!
    const MAX_BUCKET_SIZE = 8;
    const MAX_BUCKET_TIME_GAP_MS = 30 * 60_000;
    const MAX_BUCKET_MESSAGE_SPAN = 40;
    const executionBatches: ReadyTurnEvent[][] = [];
    for (const [key, rawBatch] of turnBatches.entries()) {
      if (key.startsWith("retry:") || rawBatch.length <= 1) {
        executionBatches.push(rawBatch);
        continue;
      }
      const decorated = rawBatch.map((item) => ({
        item,
        rowId: item.message ? this.db.getMessageRowId(item.event.sessionId, item.message.id) : null,
        tsMs: item.message ? Date.parse(item.message.createdAt) : NaN,
      }));
      decorated.sort((a, b) =>
        (a.item.message?.createdAt ?? "").localeCompare(b.item.message?.createdAt ?? "")
        || ((a.rowId ?? 0) - (b.rowId ?? 0)),
      );
      let current: typeof decorated = [];
      for (const entry of decorated) {
        if (current.length === 0) {
          current.push(entry);
          continue;
        }
        const first = current[0]!;
        const prev = current.at(-1)!;
        const sizeExceeded = current.length >= MAX_BUCKET_SIZE;
        const timeGapExceeded = Number.isFinite(entry.tsMs) && Number.isFinite(prev.tsMs)
          && (entry.tsMs - prev.tsMs) > MAX_BUCKET_TIME_GAP_MS;
        const messageSpanExceeded = entry.rowId != null && first.rowId != null && entry.item.message && first.item.message
          ? this.db.countMessagesBetween(
              entry.item.event.sessionId,
              { createdAt: first.item.message.createdAt, rowid: first.rowId },
              { createdAt: entry.item.message.createdAt, rowid: entry.rowId },
              MAX_BUCKET_MESSAGE_SPAN + 1,
            ) > MAX_BUCKET_MESSAGE_SPAN
          : false;
        if (sizeExceeded || timeGapExceeded || messageSpanExceeded) {
          executionBatches.push(current.map((e) => e.item));
          current = [entry];
        } else {
          current.push(entry);
        }
      }
      if (current.length > 0) executionBatches.push(current.map((e) => e.item));
    }

    // 1. Run coalesced `turn_learning_extract` batches with per-event metadata preservation & per-decision fault isolation (R03, R04 / R09).
    for (const batch of executionBatches) {
      const lead = batch[0]!;
      const targetMessages = batch.map((b) => b.message!).filter(Boolean);
      const perMessageMeta = new Map(
        batch
          .filter((b) => Boolean(b.message))
          .map((b) => [b.message!.id, { projectId: b.projectId, taskKind: b.taskKind, taskId: b.event.taskId ?? null }]),
      );
      const batchTraceId = newTraceId();
      const batchSpanId = newSpanId();
      if (this.traceStore) {
        this.traceStore.startRun({
          traceId: batchTraceId,
          rootKind: "learning_event",
          sessionId: lead.event.sessionId,
        });
        this.traceStore.startSpan({
          spanId: batchSpanId,
          traceId: batchTraceId,
          kind: "learning",
          name: "learning.batch_extract",
          status: "running",
          sessionId: lead.event.sessionId,
          learningEventId: lead.event.eventId,
          summary: { batchSize: batch.length, targetMessageIds: targetMessages.map((m) => m.id) },
        });
        for (const item of batch) {
          this.traceStore.addRef(batchTraceId, batchSpanId, "learning_event", item.event.eventId);
          const carrier = parseTraceCarrier(item.event.payload);
          if (carrier.valid && carrier.carrier) {
            this.traceStore.addLink({
              fromTraceId: carrier.carrier.traceId,
              toTraceId: batchTraceId,
              fromSpanId: carrier.carrier.originSpanId,
              toSpanId: batchSpanId,
              relation: "learning_derived_from",
              metadata: { learningEventId: item.event.eventId },
            });
          }
        }
      }
      try {
        const outcome = await runWithTraceContext({ traceId: batchTraceId, spanId: batchSpanId, rootKind: "learning_event" }, () =>
          this.evaluateAndCommitMessages({
            event: lead.event,
            visibility: lead.visibility,
            targetMessages,
            projectId: lead.projectId,
            taskKind: lead.taskKind,
            origin: lead.origin,
            perMessageMeta,
          }),
        );
        for (const item of batch) {
          const msgId = item.message?.id ?? "";
          const decisionErr = msgId ? outcome.failedMessages.get(msgId) : undefined;
          if (decisionErr) {
            this.markEventFailed(item.event, decisionErr, nowDate, maxRetries, report);
            continue;
          }
          if (this.db.getLearningEvent(item.event.eventId)) {
            this.db.updateLearningEvent(item.event.eventId, { status: "completed", lastError: null });
            report.completed += 1;
          } else {
            report.skippedRevoked += 1;
          }
        }
        const hadPartialFailure = outcome.failedMessages.size > 0;
        this.traceStore?.finishSpan({
          spanId: batchSpanId,
          traceId: batchTraceId,
          status: hadPartialFailure ? "error" : "ok",
          errorCode: hadPartialFailure ? "learning_partial_failure" : null,
          summaryPatch: {
            packetHash: outcome.packetHash,
            writtenCount: outcome.written,
            proposalCount: outcome.proposalOutcomes.length,
            failedCount: outcome.failedMessages.size,
            noOpReason: outcome.noOpReason ?? null,
            proposalOutcomes: outcome.proposalOutcomes,
          },
        });
        this.traceStore?.finishRun(batchTraceId, hadPartialFailure ? "error" : "ok");
      } catch (err) {
        for (const item of batch) {
          this.markEventFailed(item.event, err, nowDate, maxRetries, report);
        }
        this.traceStore?.finishSpan({
          spanId: batchSpanId,
          traceId: batchTraceId,
          status: "error",
          errorCode: isBudgetExceededError(err) ? "BUDGET_EXCEEDED" : "learning_batch_failed",
          errorClass: err instanceof Error ? err.name : "Error",
          summaryPatch: { error: (err instanceof Error ? err.message : String(err)).slice(0, 300) },
        });
        this.traceStore?.finishRun(batchTraceId, "error");
      }
    }

    // 2. Run remaining events independently (preserving R09 per-event isolation!)
    for (const { event, visibility } of nonBatchEvents) {
      const evTraceId = newTraceId();
      const evSpanId = newSpanId();
      if (this.traceStore) {
        this.traceStore.startRun({
          traceId: evTraceId,
          rootKind: "learning_event",
          sessionId: event.sessionId,
          taskId: event.taskId ?? null,
          taskRevision: event.taskRevision ?? null,
        });
        this.traceStore.startSpan({
          spanId: evSpanId,
          traceId: evTraceId,
          kind: "learning",
          name: `learning.${event.eventType}`,
          status: "running",
          sessionId: event.sessionId,
          taskId: event.taskId ?? null,
          taskRevision: event.taskRevision ?? null,
          learningEventId: event.eventId,
          summary: { eventType: event.eventType, sourceRefCount: event.sourceRefs.length },
        });
        this.traceStore.addRef(evTraceId, evSpanId, "learning_event", event.eventId);
        const carrier = parseTraceCarrier(event.payload);
        if (carrier.valid && carrier.carrier) {
          this.traceStore.addLink({
            fromTraceId: carrier.carrier.traceId,
            toTraceId: evTraceId,
            fromSpanId: carrier.carrier.originSpanId,
            toSpanId: evSpanId,
            relation: "learning_derived_from",
            metadata: { learningEventId: event.eventId, eventType: event.eventType },
          });
        }
      }
      try {
        await runWithTraceContext({ traceId: evTraceId, spanId: evSpanId, rootKind: "learning_event" }, async () => {
          const custom = this.customHandlers.get(event.eventType);
          if (custom) {
            await custom(event);
            return;
          }
          await this.handleBuiltinEvent(event, visibility);
        });
        // Guard against mid-flight forget() deleting this outbox row while the async model call was running!
        if (this.db.getLearningEvent(event.eventId)) {
          this.db.updateLearningEvent(event.eventId, { status: "completed", lastError: null });
          report.completed += 1;
          this.traceStore?.finishSpan({ spanId: evSpanId, traceId: evTraceId, status: "ok", summaryPatch: { outcome: "completed" } });
          this.traceStore?.finishRun(evTraceId, "ok");
        } else {
          report.skippedRevoked += 1;
          this.traceStore?.finishSpan({ spanId: evSpanId, traceId: evTraceId, status: "skipped", summaryPatch: { outcome: "skipped_revoked_midflight" } });
          this.traceStore?.finishRun(evTraceId, "ok");
        }
      } catch (err) {
        this.markEventFailed(event, err, nowDate, maxRetries, report);
        this.traceStore?.finishSpan({
          spanId: evSpanId,
          traceId: evTraceId,
          status: "error",
          errorCode: isBudgetExceededError(err) ? "BUDGET_EXCEEDED" : "learning_event_failed",
          errorClass: err instanceof Error ? err.name : "Error",
          summaryPatch: { error: (err instanceof Error ? err.message : String(err)).slice(0, 300) },
        });
        this.traceStore?.finishRun(evTraceId, "error");
      }
    }

    return report;
  }

  private buildContextPacket(
    event: LearningOutboxRecord,
    visibility: CognitiveVisibility,
    targetMessages: MessageRecord[],
    projectId: string | null,
    taskKind: string | null,
  ): LearningContextPacket {
    const targetIdSet = new Set(targetMessages.map((m) => m.id));
    // Bounded O(window) query — never loads full 100k-row session history into memory!
    const rawNeighborhood = this.db.listMessagesAround(
      event.sessionId,
      targetMessages.map((m) => m.id),
      { before: 12, after: 4, maxBetween: Math.max(64, targetMessages.length * 4) },
    );

    // F03 & F11: Exclude disabled-period user turns (`learningEligible !== true`), system continuations,
    // restricted turns, revoked sources, AND assistant replies directly following excluded user turns!
    const filtered: MessageRecord[] = [];
    let prevUserExcluded = false;
    for (const m of rawNeighborhood) {
      if ((m.role !== "user" && m.role !== "assistant") || m.status !== "committed" || m.dataClass === "restricted" || m.metadata.superseded === true) {
        continue;
      }
      const ref = `message:${m.id}`;
      const isRevoked = this.cognitiveIndex.vault.isRevoked({ sourceRefs: [ref], matchItemDerivedSources: true });
      if (m.role === "user") {
        const excluded = Boolean(isRevoked) || !isMessageEligibleForBatch(m);
        prevUserExcluded = excluded;
        if (excluded) continue;
        filtered.push(m);
      } else {
        // UX6 / V03: Exclude assistant replies that followed excluded user turns OR saw untrusted web/browser tool results!
        if (prevUserExcluded || isRevoked || m.metadata.untrustedTurn === true) continue;
        filtered.push(m);
      }
    }

    let firstIdx = filtered.length;
    let lastIdx = -1;
    for (let i = 0; i < filtered.length; i += 1) {
      if (targetIdSet.has(filtered[i]!.id)) {
        if (i < firstIdx) firstIdx = i;
        if (i > lastIdx) lastIdx = i;
      }
    }
    const windowStart = Math.max(0, firstIdx === filtered.length ? Math.max(0, filtered.length - 8) : firstIdx - 6);
    const windowEnd = lastIdx < 0 ? filtered.length : Math.min(filtered.length, lastIdx + 3);

    // UX3: Keep surrounding non-target chat compact (800 chars) while giving target user messages
    // full verbatim coverage (up to 8,000 chars in one entry; longer messages split into sequential
    // full-coverage parts sharing the same `id` so middle & tail conclusions are never silently dropped!).
    const CONTEXT_MAX_CHARS = 800;
    const TARGET_SEGMENT_CHARS = 8_000;
    const TARGET_MAX_SEGMENTS = 4;
    const nearbyDialogue: LearningContextMessage[] = [];
    for (const m of filtered.slice(windowStart, windowEnd)) {
      const isTarget = targetIdSet.has(m.id);
      if (!isTarget) {
        nearbyDialogue.push({
          id: m.id,
          role: m.role as "user" | "assistant",
          content: m.content.slice(0, CONTEXT_MAX_CHARS),
          createdAt: m.createdAt,
          target: false,
          ...(m.role === "assistant" ? { contextOnly: true } : {}),
        });
        continue;
      }
      if (m.content.length <= TARGET_SEGMENT_CHARS) {
        nearbyDialogue.push({
          id: m.id,
          role: "user",
          content: m.content,
          createdAt: m.createdAt,
          target: true,
        });
        continue;
      }
      const chunks: string[] = [];
      if (m.content.length <= TARGET_SEGMENT_CHARS * TARGET_MAX_SEGMENTS) {
        for (let off = 0; off < m.content.length; off += TARGET_SEGMENT_CHARS) {
          chunks.push(m.content.slice(off, off + TARGET_SEGMENT_CHARS));
        }
      } else {
        // Ultra-long message (>32k chars): preserve head, evenly sampled middle windows, AND exact tail!
        const head = m.content.slice(0, TARGET_SEGMENT_CHARS);
        const tail = m.content.slice(-TARGET_SEGMENT_CHARS);
        const midStart1 = Math.floor(m.content.length / 3);
        const midStart2 = Math.floor((m.content.length * 2) / 3) - Math.floor(TARGET_SEGMENT_CHARS / 2);
        chunks.push(
          head,
          m.content.slice(midStart1, midStart1 + TARGET_SEGMENT_CHARS),
          m.content.slice(Math.max(midStart1 + TARGET_SEGMENT_CHARS, midStart2), Math.min(m.content.length - TARGET_SEGMENT_CHARS, Math.max(midStart1 + TARGET_SEGMENT_CHARS, midStart2) + TARGET_SEGMENT_CHARS)),
          tail,
        );
      }
      for (let partIdx = 0; partIdx < chunks.length; partIdx += 1) {
        nearbyDialogue.push({
          id: m.id,
          role: "user",
          content: chunks[partIdx]!,
          createdAt: m.createdAt,
          target: true,
          partIndex: partIdx + 1,
          partCount: chunks.length,
        });
      }
    }

    // Visibility-isolated existing items (V02: strictly global + current scope; NEVER cross-project or cross-side-chat!)
    // Sort deterministically by itemId (after capping top 25) so existing items stay at stable prefix positions for Prompt Cache!
    const visibleItems: LearningVisibleEntitySummary[] = this.cognitiveIndex
      .listItems()
      .filter((item: CognitiveIndexRecord) =>
        (item.kind === "episode" || item.kind === "candidate" || item.kind === "note")
        && (item.state === "active" || item.state === "candidate")
        && item.classification !== "restricted"
        && !(item.kind === "note" && item.scope.domain?.startsWith("memory:"))
        && isItemVisibleInScope(item.visibility, visibility)
        && !this.cognitiveIndex.vault.isRevoked({ itemId: item.itemId, sourceRefs: item.sourceRefs, contentHash: item.contentHash }),
      )
      .slice(0, 25)
      .sort((a, b) => a.itemId.localeCompare(b.itemId))
      .map((item) => ({
        itemId: item.itemId,
        version: item.version,
        kind: item.kind as "episode" | "candidate" | "note",
        entityKey: item.entityKey,
        title: item.title,
        currentStatus: item.currentStatus,
        domain: item.scope.domain ?? null,
        summary: item.body.replace(/\s+/g, " ").trim().slice(0, 240),
      }));

    return {
      sessionId: event.sessionId,
      visibility,
      projectId,
      taskKind,
      targetMessageIds: targetMessages.map((m) => m.id),
      nearbyDialogue,
      visibleItems,
    };
  }

  /**
   * Serializes the learning context packet with shared `visibility` & sorted `visibleItems` FIRST,
   * followed by volatile per-session/per-event metadata (`sessionId`, `projectId`, `taskKind`,
   * `targetMessageIds`, `nearbyDialogue`) at the tail, maximizing cross-session & cross-turn
   * Prompt Cache hit rates on `background_research` (`learning_extract`).
   */
  public static formatCacheStablePacketPrompt(packet: LearningContextPacket): string {
    const stableItems = [...packet.visibleItems].sort((a, b) => a.itemId.localeCompare(b.itemId));
    return JSON.stringify({
      visibility: packet.visibility,
      visibleItems: stableItems,
      sessionId: packet.sessionId,
      projectId: packet.projectId,
      taskKind: packet.taskKind,
      targetMessageIds: packet.targetMessageIds,
      nearbyDialogue: packet.nearbyDialogue,
    });
  }

  /**
   * Resolves a stable shared session bucket for `KernelGateway.resolveCacheKey` (`${sessionId}:learning_extract`)
   * so consecutive background learning calls across different bot/side-chat sessions share one warm prompt cache lane,
   * while preserving isolated model locks for `work` / `eval*` or explicitly locked sessions.
   */
  private resolveCacheStableGatewaySessionId(eventSessionId: string): string {
    const eventSession = this.db.getSession(eventSessionId);
    if (!eventSession) return eventSessionId;
    if (eventSession.lockedProvider || eventSession.kind === "work" || eventSession.channel.startsWith("eval")) {
      return eventSessionId;
    }
    return this.db.getOrCreatePrimaryBotSession().id;
  }

  private async invokeProposalModel(event: LearningOutboxRecord, packet: LearningContextPacket): Promise<LearningProposalOutput> {
    if (this.proposalExtractor) {
      const out = await this.proposalExtractor(packet);
      for (const d of out.decisions) {
        const err = validateDecisionSchema(d);
        if (err) throw new Error(`Learning proposal schema invalid (${err}).`);
      }
      return out;
    }
    if (!this.gateway) {
      throw new Error("Learning model gateway is unavailable.");
    }
    const slot: ModelRoleSlot = event.pinnedSlot ?? "companion";
    const providerInfo = this.gateway.getSlotInfo(slot);
    const gatewaySessionId = this.resolveCacheStableGatewaySessionId(event.sessionId);
    let rawOutput = "";
    let finishReason: string | undefined;
    const activeTrace = getCurrentTraceContext();
    for await (const chunk of this.gateway.streamModel({
      sessionId: gatewaySessionId,
      traceId: activeTrace?.traceId,
      spanId: activeTrace?.spanId,
      roleSlot: slot,
      pool: "background_research",
      taskKind: "other",
      instructions: LEARNING_PROPOSAL_SYSTEM_PROMPT,
      messages: [{ role: "user", content: LearningWorker.formatCacheStablePacketPrompt(packet), dataClass: "personal" }],
      maxOutputTokens: 1200,
      reasoningEffort: "off",
      reasoningSummary: false,
      queryPreview: `learning:${event.eventType}:${packet.targetMessageIds.length}`,
      metadata: { cacheLane: "learning_extract", learningEventId: event.eventId, sourceSessionId: event.sessionId },
    })) {
      if (chunk.type === "delta") rawOutput += chunk.text;
      if (chunk.type === "completed") {
        rawOutput = chunk.text || rawOutput;
        finishReason = chunk.finishReason;
      }
    }

    // F06: Never commit or mark evaluated when the model output was truncated (e.g. finishReason="length" / "max_tokens")!
    if (isTruncatedFinishReason(finishReason)) {
      throw new Error(`Learning model output truncated (${finishReason}); refusing to commit partial proposals.`);
    }

    const parsed = parseLearningProposalJson(rawOutput);
    if (!parsed.ok) {
      // Mock providers returning plain placeholder prose (e.g. "好的") represent a no-op during unrelated unit tests;
      // real non-mock models returning malformed or incomplete decisions MUST fail cleanly for bounded retry!
      if (providerInfo.isMock) {
        return { decisions: [], noOpReason: `mock_non_json:${parsed.reason}` };
      }
      throw new Error(`Learning model returned invalid proposal output (${parsed.reason}).`);
    }
    return parsed.output;
  }

  private async evaluateAndCommitMessages(params: {
    event: LearningOutboxRecord;
    visibility: CognitiveVisibility;
    targetMessages: MessageRecord[];
    projectId: string | null;
    taskKind: string | null;
    origin: CognitiveEvidenceEntry["origin"];
    perMessageMeta?: ReadonlyMap<string, { projectId: string | null; taskKind: string | null; taskId: string | null }>;
  }): Promise<{
    written: number;
    failedMessages: Map<string, Error>;
    packetHash: string | null;
    noOpReason?: string;
    proposalOutcomes: Array<{
      index: number;
      kind: string;
      decision: "accepted" | "rejected" | "skipped" | "unchanged" | "conflict";
      reason: string;
      targetItemId?: string | null;
      writtenDocRef?: string | null;
      sourceMessageIds: string[];
    }>;
  }> {
    const { event, visibility, projectId, taskKind, origin, perMessageMeta } = params;
    // Preserve exact outbox FIFO / causal insertion order on same-millisecond timestamps (never scramble by random UUID!).
    const sortedTargets = [...params.targetMessages].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const failedMessages = new Map<string, Error>();
    const proposalOutcomes: Array<{
      index: number;
      kind: string;
      decision: "accepted" | "rejected" | "skipped" | "unchanged" | "conflict";
      reason: string;
      targetItemId?: string | null;
      writtenDocRef?: string | null;
      sourceMessageIds: string[];
    }> = [];
    if (sortedTargets.length === 0) return { written: 0, failedMessages, packetHash: null, proposalOutcomes };

    const packet = this.buildContextPacket(event, visibility, sortedTargets, projectId, taskKind);
    const packetHash = createHash("sha256").update(JSON.stringify(packet), "utf8").digest("hex").slice(0, 16);
    const activeTrace = getCurrentTraceContext();
    if (this.traceStore && activeTrace?.traceId) {
      const pktSpan = this.traceStore.startSpan({
        traceId: activeTrace.traceId,
        parentSpanId: activeTrace.spanId,
        kind: "learning_packet",
        name: "learning.packet_built",
        status: "ok",
        endedAt: new Date().toISOString(),
        sessionId: event.sessionId,
        learningEventId: event.eventId,
        summary: {
          packetHash,
          targetMessageIds: packet.targetMessageIds,
          nearbyDialogueCount: packet.nearbyDialogue.length,
          visibleItemsCount: packet.visibleItems.length,
          visibility: packet.visibility,
        },
      });
      this.traceStore.putBlob({
        traceId: activeTrace.traceId,
        spanId: pktSpan,
        role: "learning_packet",
        kind: "learning_packet_summary",
        dataClass: "personal",
        ttlHours: 24 * 14,
        payload: {
          packetHash,
          sessionId: packet.sessionId,
          visibility: packet.visibility,
          projectId: packet.projectId,
          taskKind: packet.taskKind,
          targetMessageIds: packet.targetMessageIds,
          visibleItemIds: packet.visibleItems.map((v) => `${v.itemId}@v${v.version}`),
        },
        sourceRefs: [
          { sourceKind: "session", sourceId: event.sessionId, sensitive: false },
          ...packet.targetMessageIds.map((id) => ({ sourceKind: "message", sourceId: id, sensitive: true })),
        ],
      });
    }
    const dialogueIdSet = new Set(packet.nearbyDialogue.map((m) => m.id));
    const proposal = await this.invokeProposalModel(event, packet);

    const eligibleMap = new Map(sortedTargets.map((m) => [m.id, m]));
    let written = 0;

    const recordProposalOutcome = (entry: (typeof proposalOutcomes)[number]) => {
      proposalOutcomes.push(entry);
      if (this.traceStore && activeTrace?.traceId) {
        const pSpan = this.traceStore.startSpan({
          traceId: activeTrace.traceId,
          parentSpanId: activeTrace.spanId,
          kind: "learning_proposal",
          name: `learning.proposal.${entry.kind}`,
          status: entry.decision === "conflict" ? "error" : entry.decision === "accepted" ? "ok" : "skipped",
          endedAt: new Date().toISOString(),
          sessionId: event.sessionId,
          learningEventId: event.eventId,
          errorCode: entry.decision === "rejected" || entry.decision === "conflict" ? `learning.${entry.reason}` : null,
          summary: entry as unknown as Record<string, unknown>,
        });
        if (entry.writtenDocRef) {
          const docId = entry.writtenDocRef.split("@")[0]!;
          this.traceStore.addRef(activeTrace.traceId, pSpan, "cognitive_doc", docId);
        }
      }
    };

    for (let idx = 0; idx < proposal.decisions.length; idx += 1) {
      const decision = proposal.decisions[idx]!;
      const schemaErr = validateDecisionSchema(decision);
      if (schemaErr) {
        this.db.appendAuditEvent({
          eventType: "learning.proposal_rejected", sessionId: event.sessionId, actor: "system", dataClass: "public",
          payload: { eventId: event.eventId, reason: schemaErr },
        });
        recordProposalOutcome({ index: idx, kind: String(decision.kind), decision: "rejected", reason: schemaErr, targetItemId: decision.targetItemId ?? null, writtenDocRef: null, sourceMessageIds: decision.sourceMessageIds ?? [] });
        continue;
      }

      // Gate A: Source membership — every cited message ID MUST belong strictly to this batch's target user messages!
      const uniqueCitedIds = Array.from(new Set(decision.sourceMessageIds));
      if (!uniqueCitedIds.length || uniqueCitedIds.some((id) => !eligibleMap.has(id))) {
        this.db.appendAuditEvent({
          eventType: "learning.proposal_rejected", sessionId: event.sessionId, actor: "system", dataClass: "public",
          payload: { eventId: event.eventId, reason: "source_not_in_batch", cited: uniqueCitedIds },
        });
        recordProposalOutcome({ index: idx, kind: decision.kind, decision: "rejected", reason: "source_not_in_batch", targetItemId: decision.targetItemId ?? null, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
        continue;
      }

      // Gate B: Fresh liveness & revocation re-check right before writing (guards against mid-flight forget/edit!)
      const liveMessages: MessageRecord[] = [];
      let staleOrRevoked = false;
      for (const id of uniqueCitedIds) {
        const fresh = this.db.getMessage(id);
        const ref = `message:${id}`;
        if (
          !fresh
          || !isMessageEligibleForBatch(fresh)
          || this.cognitiveIndex.vault.isRevoked({ sourceRefs: [ref], matchItemDerivedSources: true })
        ) {
          staleOrRevoked = true;
          break;
        }
        liveMessages.push(fresh);
      }
      if (staleOrRevoked || liveMessages.length === 0) {
        this.db.appendAuditEvent({
          eventType: "learning.proposal_rejected", sessionId: event.sessionId, actor: "system", dataClass: "public",
          payload: { eventId: event.eventId, reason: "source_revoked_or_superseded_midflight", cited: uniqueCitedIds },
        });
        recordProposalOutcome({ index: idx, kind: decision.kind, decision: "rejected", reason: "source_revoked_or_superseded_midflight", targetItemId: decision.targetItemId ?? null, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
        continue;
      }

      // Gate C (F04 & F02): Strictly separate UPDATE (`targetItemId` specified) from CREATE (`targetItemId` omitted).
      // R04: Version conflicts isolate to ONLY the cited message(s) so healthy sibling events in the same batch still commit!
      let existingTargetDoc = null;
      if (decision.targetItemId) {
        if (this.cognitiveIndex.vault.isRevoked({ itemId: decision.targetItemId })) {
          this.db.appendAuditEvent({
            eventType: "learning.proposal_rejected", sessionId: event.sessionId, actor: "system", dataClass: "public",
            payload: { eventId: event.eventId, reason: "target_revoked", targetItemId: decision.targetItemId },
          });
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "rejected", reason: "target_revoked", targetItemId: decision.targetItemId, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
          continue;
        }
        const loaded = this.cognitiveIndex.vault.readDocumentById(decision.targetItemId);
        if (!loaded) {
          this.db.appendAuditEvent({
            eventType: "learning.proposal_rejected", sessionId: event.sessionId, actor: "system", dataClass: "public",
            payload: { eventId: event.eventId, reason: "target_missing", targetItemId: decision.targetItemId },
          });
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "rejected", reason: "target_missing", targetItemId: decision.targetItemId, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
          continue;
        }
        const expectedKind = decision.kind === "entity_transition" ? "episode" : "candidate";
        const isPromotedPreferenceTarget =
          decision.kind === "preference_candidate"
          && loaded.kind === "episode"
          && loaded.currentStatus === "confirmed_preference"
          && Boolean(loaded.entityKey);
        if (loaded.kind !== expectedKind && !isPromotedPreferenceTarget) {
          this.db.appendAuditEvent({
            eventType: "learning.proposal_rejected", sessionId: event.sessionId, actor: "system", dataClass: "public",
            payload: { eventId: event.eventId, reason: "target_kind_mismatch", targetItemId: decision.targetItemId, actualKind: loaded.kind },
          });
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "rejected", reason: "target_kind_mismatch", targetItemId: decision.targetItemId, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
          continue;
        }
        // Prevent cross-scope mutation (e.g. side_chat or project modifying global target, or invisible target)
        if (canonicalVisKey(loaded.visibility) !== canonicalVisKey(visibility)) {
          this.db.appendAuditEvent({
            eventType: "learning.proposal_rejected", sessionId: event.sessionId, actor: "system", dataClass: "public",
            payload: { eventId: event.eventId, reason: "target_visibility_mismatch", targetItemId: decision.targetItemId },
          });
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "rejected", reason: "target_visibility_mismatch", targetItemId: decision.targetItemId, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
          continue;
        }
        if (decision.expectedVersion != null && loaded.version !== decision.expectedVersion) {
          const conflictErr = new Error(
            `Optimistic version conflict on ${decision.targetItemId}: expected v${decision.expectedVersion}, found v${loaded.version}`,
          );
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "conflict", reason: `version_conflict:expected_${decision.expectedVersion}_found_${loaded.version}`, targetItemId: decision.targetItemId, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
          if (sortedTargets.length === 1) throw conflictErr;
          for (const id of uniqueCitedIds) failedMessages.set(id, conflictErr);
          continue;
        }
        existingTargetDoc = loaded;
      }

      // F10: Preserve ALL cited sourceRefs while using the newest message timestamp strictly for chronological ordering!
      // R04: Resolve per-message `projectId`, `taskKind`, and `taskId` from the cited source message's own event metadata!
      liveMessages.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const allSourceRefs = liveMessages.map((m) => `message:${m.id}`);
      const latestSource = liveMessages.at(-1)!;
      const sourceMeta = perMessageMeta?.get(latestSource.id);
      const effectiveProjectId = sourceMeta ? sourceMeta.projectId : projectId;
      const effectiveTaskKind = sourceMeta ? sourceMeta.taskKind : taskKind;
      const effectiveTaskId = sourceMeta ? (sourceMeta.taskId ?? undefined) : (event.taskId ?? undefined);
      const primarySourceRef = `message:${latestSource.id}`;
      const messageOccurredAt = latestSource.createdAt;
      const factNote = decision.occurredAt && decision.occurredAt !== messageOccurredAt
        ? `（提及时间：${decision.occurredAt}）`
        : "";

      if (decision.kind === "entity_transition") {
        if (origin === "web") {
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "skipped", reason: "untrusted_web_origin", targetItemId: decision.targetItemId ?? null, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
          continue;
        }
        const summary = decision.summary!.trim().slice(0, 400);
        const derived = buildSafeEntityKeyAndSlug(decision);
        const entityKey = existingTargetDoc?.entityKey ?? derived.entityKey;
        const slug = existingTargetDoc
          ? existingTargetDoc.filePath.replace(/\.md$/, "").split(/[\\/]/).pop() || derived.slug
          : derived.slug;
        const title = existingTargetDoc?.title || derived.title;
        if (!title || !entityKey) {
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "skipped", reason: "missing_title_or_entity_key", targetItemId: decision.targetItemId ?? null, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
          continue;
        }
        const scope = normalizeScope({
          ...(decision.domain ? { domain: decision.domain } : {}),
          ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        });
        const res = this.cognitiveIndex.transitionEntityStateAndSync({
          entityKey,
          slug,
          title,
          scope,
          visibility,
          nextStatus: decision.nextStatus!.trim().slice(0, 64),
          nextCurrentSummary: `${summary}${factNote}`,
          occurredAt: messageOccurredAt,
          sourceRef: primarySourceRef,
          sourceRefs: allSourceRefs,
          idempotencyKey: `turn_learn:${latestSource.id}:entity:${slug}:${idx}`,
          category: decision.category ?? "entities",
        });
        if (!res.ok) {
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "rejected", reason: res.reason, targetItemId: existingTargetDoc?.id ?? null, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
        } else if (!res.unchanged) {
          written += 1;
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "accepted", reason: res.created ? "entity_created" : "entity_updated", targetItemId: existingTargetDoc?.id ?? null, writtenDocRef: `${res.document.id}@v${res.document.version}`, sourceMessageIds: uniqueCitedIds });
        } else {
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "unchanged", reason: "idempotent_unchanged", targetItemId: existingTargetDoc?.id ?? null, writtenDocRef: `${res.document.id}@v${res.document.version}`, sourceMessageIds: uniqueCitedIds });
        }
        continue;
      }

      // Reinforce an already-promoted preference wiki (`kind="episode"`, `currentStatus="confirmed_preference"`) cleanly
      // instead of rejecting with `target_kind_mismatch` when the model re-observes a promoted preference.
      if (
        decision.kind === "preference_candidate"
        && existingTargetDoc
        && existingTargetDoc.kind === "episode"
        && existingTargetDoc.currentStatus === "confirmed_preference"
        && existingTargetDoc.entityKey
      ) {
        if (origin === "web") {
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "skipped", reason: "untrusted_web_origin", targetItemId: existingTargetDoc.id, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
          continue;
        }
        const summary = decision.summary!.trim().slice(0, 400);
        const slug = existingTargetDoc.filePath.replace(/\.md$/, "").split(/[\\/]/).pop()
          || existingTargetDoc.entityKey.replace(/[^a-zA-Z0-9_-]+/g, "_");
        const res = this.cognitiveIndex.transitionEntityStateAndSync({
          entityKey: existingTargetDoc.entityKey,
          slug,
          title: existingTargetDoc.title || decision.title?.trim() || slug,
          scope: existingTargetDoc.scope,
          visibility,
          nextStatus: "confirmed_preference",
          nextCurrentSummary: `${summary}${factNote}`,
          occurredAt: messageOccurredAt,
          sourceRef: primarySourceRef,
          sourceRefs: allSourceRefs,
          idempotencyKey: `turn_learn:${latestSource.id}:preference_reinforce:${slug}:${idx}`,
          category: "preferences",
        });
        if (!res.ok) {
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "rejected", reason: res.reason, targetItemId: existingTargetDoc.id, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
        } else if (!res.unchanged) {
          written += 1;
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "accepted", reason: "confirmed_preference_reinforced", targetItemId: existingTargetDoc.id, writtenDocRef: `${res.document.id}@v${res.document.version}`, sourceMessageIds: uniqueCitedIds });
        } else {
          recordProposalOutcome({ index: idx, kind: decision.kind, decision: "unchanged", reason: "idempotent_unchanged", targetItemId: existingTargetDoc.id, writtenDocRef: `${res.document.id}@v${res.document.version}`, sourceMessageIds: uniqueCitedIds });
        }
        continue;
      }

      // preference_candidate or counterexample — ALWAYS authority="inferred", strictly scoped to event visibility!
      const summary = decision.summary!.trim().slice(0, 600);
      const isCounterexample = decision.kind === "counterexample";
      if (isCounterexample && !existingTargetDoc) {
        recordProposalOutcome({ index: idx, kind: decision.kind, decision: "skipped", reason: "counterexample_missing_target", targetItemId: decision.targetItemId ?? null, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
        continue;
      }
      const evidence: CognitiveEvidenceEntry & { sessionId?: string } = {
        sourceRef: allSourceRefs[0]!,
        taskId: effectiveTaskId,
        sessionId: event.sessionId,
        occurredAt: messageOccurredAt,
        origin,
        role: isCounterexample ? "counterexample" : "support",
        ...(isCounterexample ? { note: `${summary}${factNote}` } : {}),
      };
      const res = this.cognitiveIndex.upsertCandidateAndSync({
        id: existingTargetDoc?.id,
        scope: normalizeScope({
          ...(decision.domain ? { domain: decision.domain } : {}),
          ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
          ...(effectiveTaskKind ? { taskKind: effectiveTaskKind } : {}),
        }),
        visibility,
        authority: origin === "web" ? "external_untrusted" : "inferred",
        title: existingTargetDoc?.title || decision.title?.trim() || undefined,
        body: isCounterexample ? existingTargetDoc!.body : `${summary}${factNote}`,
        evidence,
        additionalSourceRefs: allSourceRefs.slice(1),
        idempotencyKey: `turn_learn:${latestSource.id}:${decision.kind}:${idx}`,
      });
      if (!res.ok) {
        recordProposalOutcome({ index: idx, kind: decision.kind, decision: "rejected", reason: res.reason, targetItemId: existingTargetDoc?.id ?? null, writtenDocRef: null, sourceMessageIds: uniqueCitedIds });
      } else if (!res.unchanged) {
        written += 1;
        let promotedDocRef: string | null = null;
        if (!isCounterexample && origin === "user") {
          const promo = this.cognitiveIndex.promoteCandidateAndSync(res.document.id, { minSupport: 2 });
          if (promo.promoted && promo.wiki) {
            promotedDocRef = `${promo.wiki.id}@v${promo.wiki.version}`;
            this.db.appendAuditEvent({
              eventType: "learning.candidate_promoted",
              sessionId: event.sessionId,
              actor: "system",
              dataClass: "public",
              payload: {
                candidateId: res.document.id,
                wikiId: promo.wiki.id,
                supportCount: promo.supportCount,
                title: promo.wiki.title,
              },
            });
          }
        }
        recordProposalOutcome({
          index: idx,
          kind: decision.kind,
          decision: "accepted",
          reason: isCounterexample
            ? "counterexample_recorded"
            : promotedDocRef
              ? "candidate_promoted_to_preference_wiki"
              : (res.created ? "candidate_created" : "candidate_updated"),
          targetItemId: existingTargetDoc?.id ?? null,
          writtenDocRef: promotedDocRef ?? `${res.document.id}@v${res.document.version}`,
          sourceMessageIds: uniqueCitedIds,
        });
      } else {
        recordProposalOutcome({ index: idx, kind: decision.kind, decision: "unchanged", reason: "idempotent_unchanged", targetItemId: existingTargetDoc?.id ?? null, writtenDocRef: `${res.document.id}@v${res.document.version}`, sourceMessageIds: uniqueCitedIds });
      }
    }

    // R03 & R04: Durably mark `learningEvaluatedAt` ONLY on target messages that were BOTH
    // actually visible in `packet.nearbyDialogue` AND did not fail with a retryable conflict!
    const evaluatedAt = new Date().toISOString();
    for (const msg of sortedTargets) {
      if (!dialogueIdSet.has(msg.id) || failedMessages.has(msg.id)) continue;
      const fresh = this.db.getMessage(msg.id);
      if (fresh && fresh.metadata.superseded !== true) {
        this.db.updateMessage(msg.id, { metadata: { learningEvaluatedAt: evaluatedAt } });
      }
    }

    return { written, failedMessages, packetHash, noOpReason: proposal.noOpReason, proposalOutcomes };
  }

  private async handleBuiltinEvent(event: LearningOutboxRecord, visibility: CognitiveVisibility): Promise<void> {
    const p = event.payload;
    // B05: Web/untrusted content can ONLY be stored as external_untrusted reference candidate — ZERO user_explicit rule writes!
    const origin = (p.origin === "web" || p.origin === "tool" || p.origin === "system" ? p.origin : "user") as CognitiveEvidenceEntry["origin"];

    if (event.eventType === "entity_transition") {
      if (origin === "web") return; // Never let untrusted webpage rewrite personal entity state!
      const res = this.cognitiveIndex.transitionEntityStateAndSync({
        entityKey: String(p.entityKey ?? ""),
        slug: String(p.slug ?? "entity"),
        title: String(p.title ?? "实体"),
        scope: normalizeScope((p.scope as CognitiveScope | undefined) ?? {}),
        visibility,
        nextStatus: String(p.nextStatus ?? "known"),
        nextCurrentSummary: String(p.nextCurrentSummary ?? ""),
        historyNoteForPrevious: typeof p.historyNoteForPrevious === "string" ? p.historyNoteForPrevious : undefined,
        occurredAt: typeof p.occurredAt === "string" ? p.occurredAt : event.createdAt,
        sourceRef: event.sourceRefs[0] ?? `event:${event.eventId}`,
        sourceRefs: event.sourceRefs.length > 1 ? event.sourceRefs : undefined,
        idempotencyKey: event.idempotencyKey,
        category: (p.category as "entities" | "preferences" | "decisions" | "general" | undefined) ?? "entities",
      });
      if (!res.ok) throw new Error(res.reason);
      return;
    }

    if (event.eventType === "preference_candidate" || event.eventType === "web_research_note") {
      const body = String(p.body ?? "").trim();
      if (!body) return;
      const evidence: CognitiveEvidenceEntry & { sessionId?: string } = {
        sourceRef: event.sourceRefs[0] ?? `event:${event.eventId}`,
        taskId: event.taskId ?? (typeof p.taskId === "string" ? p.taskId : undefined),
        sessionId: event.sessionId,
        occurredAt: typeof p.occurredAt === "string" ? p.occurredAt : event.createdAt,
        origin,
        role: p.role === "counterexample" ? "counterexample" : "support",
      };
      const res = this.cognitiveIndex.upsertCandidateAndSync({
        scope: normalizeScope((p.scope as CognitiveScope | undefined) ?? {}),
        visibility,
        authority: origin === "web" ? "external_untrusted" : "inferred",
        title: typeof p.title === "string" ? p.title : undefined,
        body,
        evidence,
        additionalSourceRefs: event.sourceRefs.slice(1),
        idempotencyKey: event.idempotencyKey,
      });
      if (!res.ok) throw new Error(res.reason);
      if (!res.unchanged && event.eventType === "preference_candidate" && origin === "user" && evidence.role !== "counterexample") {
        const promo = this.cognitiveIndex.promoteCandidateAndSync(res.document.id, { minSupport: 2 });
        if (promo.promoted && promo.wiki) {
          this.db.appendAuditEvent({
            eventType: "learning.candidate_promoted",
            sessionId: event.sessionId,
            actor: "system",
            dataClass: "public",
            payload: {
              candidateId: res.document.id,
              wikiId: promo.wiki.id,
              supportCount: promo.supportCount,
              title: promo.wiki.title,
            },
          });
        }
      }
      return;
    }

    if (event.eventType === "tool_outcome_digest") {
      // B02: Tool exit code 0 with user silence records toolSucceeded=true, userFeedback='unknown' — NEVER promotes to skill!
      const taskId = event.taskId ?? event.sessionId;
      this.feedbackLedger.appendArtifactFeedback({
        taskId,
        taskRevision: event.taskRevision ?? 1,
        artifactId: typeof p.artifactId === "string" ? p.artifactId : `tool_run_${event.eventId}`,
        artifactVersion: typeof p.artifactVersion === "number" ? p.artifactVersion : 1,
        userFeedback: "unknown",
        feedbackNote: `tool_succeeded=${String(Boolean(p.toolSucceeded))}; user_acceptance=unknown`,
      });
      return;
    }

    if (event.eventType === "turn_learning_extract") {
      if (origin === "web") return;
      const msgId = typeof p.userMessageId === "string"
        ? p.userMessageId
        : (event.sourceRefs[0]?.startsWith("message:") ? event.sourceRefs[0].slice("message:".length) : "");
      if (!msgId) return;
      const msg = this.db.getMessage(msgId);
      if (!msg || !isMessageEligibleForBatch(msg)) return;
      if (msg.metadata.learningEvaluatedAt) return;
      await this.evaluateAndCommitMessages({
        event,
        visibility,
        targetMessages: [msg],
        projectId: typeof p.projectId === "string" ? p.projectId : null,
        taskKind: typeof p.taskKind === "string" ? p.taskKind : null,
        origin,
      });
      return;
    }

    if (event.eventType === "pre_compaction_flush") {
      // Gap-fill ONLY eligible, non-revoked, NOT-YET-EVALUATED user messages leaving the hysteresis window (#01, #06, F09)!
      const session = this.db.getSession(event.sessionId);
      const pendingTargets: MessageRecord[] = [];
      for (const ref of event.sourceRefs) {
        if (!ref.startsWith("message:")) continue;
        const msgId = ref.slice("message:".length);
        const msg = this.db.getMessage(msgId);
        if (!msg || !isMessageEligibleForBatch(msg)) continue;
        if (msg.metadata.learningEvaluatedAt) continue;
        if (this.db.isLearningEventCompleted(`turn_learn:${msg.id}`)) continue;
        if (this.cognitiveIndex.vault.isRevoked({ sourceRefs: [ref], matchItemDerivedSources: true })) continue;
        pendingTargets.push(msg);
      }

      let extractedCount = 0;
      if (pendingTargets.length > 0) {
        const res = await this.evaluateAndCommitMessages({
          event,
          visibility,
          targetMessages: pendingTargets,
          projectId: session?.projectId ?? null,
          taskKind: session?.taskKind ?? null,
          origin: "user",
        });
        extractedCount = res.written;
        if (res.failedMessages.size > 0) {
          throw Array.from(res.failedMessages.values())[0]!;
        }
      }
      this.db.appendAuditEvent({
        eventType: "learning.pre_compaction_flushed", sessionId: event.sessionId, actor: "system", dataClass: "public",
        payload: {
          eventId: event.eventId,
          compactedCount: p.compactedCount ?? 0,
          sourceRefCount: event.sourceRefs.length,
          evaluatedCount: pendingTargets.length,
          extractedCount,
        },
      });
    }
  }
}
