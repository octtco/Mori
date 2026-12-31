import type { SessionRecord, StoredDataClass } from "../../../types.ts";
import { resolveContextWindow } from "../../model_wire/token_estimation.ts";
import { SegmentedContextError, type ContextCompressionRangeInput, type ContextWorkingStatePatch } from "../../core/segmented_context.ts";
import { redactSecretString } from "../../observability/redaction.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import type { RequestContext } from "../http/context.ts";
import { defineRoute } from "../http/router.ts";
import { readJsonObject, parseClass, parseAllowRestrictedFlag } from "../http/body.ts";
import { json, err, rejectIfSecretText } from "../http/response.ts";

const keys = ["db", "gateway", "runtime", "segmentedContext"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

const VALID_WORKING_TODO_STATUSES = new Set(["pending", "in_progress", "done", "blocked"]);

function segmentedContextErrorResponse(error: unknown): Response | null {
  if (!(error instanceof SegmentedContextError)) return null;
  const status =
    error.code === "SESSION_NOT_FOUND" || error.code === "REF_NOT_FOUND"
      ? 404
      : error.code === "RESTRICTED_DENIED"
        ? 403
        : 400;
  return json(
    {
      error: redactSecretString(error.message).value,
      code: error.code,
      ...(error.suggestedStartRef ? { suggestedStartRef: error.suggestedStartRef } : {}),
      ...(error.suggestedEndRef ? { suggestedEndRef: error.suggestedEndRef } : {}),
    },
    status,
  );
}

interface SessionContext extends RequestContext {
  sessionId: string;
  session: SessionRecord;
}

type Action = (ctx: SessionContext, deps: Required<Deps>) => Response | Promise<Response>;

// Store availability and session access precede method selection, even for unsupported methods.
function contextResource(resource: string, actions: Record<string, Action>) {
  return route("*", `/api/sessions/:id/context/${resource}`, async (ctx, deps, params) => {
    if (!deps.segmentedContext) return err("Segmented context store unavailable.", 503);
    const sessionId = decodeURIComponent(params.id);
    const session = deps.db.getSession(sessionId);
    if (!session) return err("Session not found", 404);
    if (session.kind !== "bot") return err("Segmented context is only available for conversation sessions.", 400);
    const action = actions[ctx.method];
    if (!action) return null;
    try {
      return await action({ ...ctx, sessionId, session }, { ...deps, segmentedContext: deps.segmentedContext });
    } catch (error) {
      const mapped = segmentedContextErrorResponse(error);
      if (mapped) return mapped;
      throw error;
    }
  });
}

export const contextRoutes = [
  contextResource("outline", {
    GET({ url, sessionId, session }, deps) {
      let limit: number | undefined;
      if (url.searchParams.has("limit")) {
        const rawLimit = url.searchParams.get("limit")?.trim() ?? "";
        const parsedLimit = Number(rawLimit);
        if (!rawLimit || !Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
          return err("`limit` must be an integer between 1 and 200.", 400);
        }
        limit = parsedLimit;
      }
      const allowCheck = parseAllowRestrictedFlag(url.searchParams.get("allowRestricted"), deps, true);
      if (!allowCheck.ok) return allowCheck.response;
      const contextWindowTokens = resolveContextWindow(deps.gateway.getSessionProviderInfo(session.id, "companion").model);
      const outline = deps.segmentedContext.getOutline(sessionId, {
        allowRestricted: allowCheck.allowRestricted,
        limit,
        contextWindowTokens,
      });
      return json(outline);
    },
  }),

  contextResource("working-state", {
    GET({ url, sessionId, session }, deps) {
      const allowCheck = parseAllowRestrictedFlag(url.searchParams.get("allowRestricted"), deps, true);
      if (!allowCheck.ok) return allowCheck.response;
      const existing = deps.segmentedContext.getWorkingState(sessionId);
      if ((session.dataClass === "restricted" || existing.dataClass === "restricted") && !allowCheck.allowRestricted) {
        return json({ error: "Restricted working state requires explicit allowRestricted=true.", code: "RESTRICTED_DENIED" }, 403);
      }
      return json({ workingState: existing });
    },
    async PUT({ req, sessionId, session }, deps) {
      const b = await readJsonObject(req);
      if (b.sessionId !== undefined && b.sessionId !== sessionId) {
        return json({ error: "Cross-session working_state mutation is forbidden.", code: "A06_CROSS_SESSION_DENIED" }, 403);
      }
      const allowCheck = parseAllowRestrictedFlag(b.allowRestricted, deps, false);
      if (!allowCheck.ok) return allowCheck.response;
      const existing = deps.segmentedContext.getWorkingState(sessionId);
      if ((session.dataClass === "restricted" || existing.dataClass === "restricted") && !allowCheck.allowRestricted) {
        return json({ error: "Restricted working state requires explicit allowRestricted=true.", code: "RESTRICTED_DENIED" }, 403);
      }
      let requestedDataClass: StoredDataClass | undefined;
      if (b.dataClass !== undefined) {
        requestedDataClass = parseClass(b.dataClass);
        if (!requestedDataClass) return err("`dataClass` must be 'public' | 'personal' | 'restricted'.", 400);
        if (requestedDataClass === "restricted" && !allowCheck.allowRestricted) {
          return json({ error: "Restricted working state requires explicit allowRestricted=true.", code: "RESTRICTED_DENIED" }, 403);
        }
      }
      if (b.goal === undefined && b.notes === undefined && b.todos === undefined && b.clear === undefined) {
        return err("At least one of `goal`, `notes`, `todos`, or `clear` must be provided.", 400);
      }
      if (b.clear !== undefined && typeof b.clear !== "boolean") return err("`clear` must be a boolean.", 400);
      if (b.goal !== undefined && typeof b.goal !== "string") return err("`goal` must be a string.", 400);
      if (b.notes !== undefined && (!Array.isArray(b.notes) || b.notes.some((n) => typeof n !== "string"))) {
        return err("`notes` must be an array of strings.", 400);
      }
      const secretTexts: string[] = [];
      if (typeof b.goal === "string") secretTexts.push(b.goal);
      if (Array.isArray(b.notes)) secretTexts.push(...(b.notes as string[]));
      let parsedTodos: ContextWorkingStatePatch["todos"];
      if (b.todos !== undefined) {
        if (!Array.isArray(b.todos)) return err("`todos` must be an array.", 400);
        parsedTodos = [];
        for (let i = 0; i < b.todos.length; i += 1) {
          const entry = b.todos[i];
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            return err(`todos[${i}] must be an object.`, 400);
          }
          const rec = entry as Record<string, unknown>;
          if (typeof rec.text !== "string") return err(`todos[${i}].text must be a string.`, 400);
          if (rec.id !== undefined && typeof rec.id !== "string") return err(`todos[${i}].id must be a string.`, 400);
          if (rec.status !== undefined && (typeof rec.status !== "string" || !VALID_WORKING_TODO_STATUSES.has(rec.status))) {
            return err(`todos[${i}].status must be one of pending | in_progress | done | blocked.`, 400);
          }
          if (typeof rec.id === "string") secretTexts.push(rec.id);
          secretTexts.push(rec.text);
          parsedTodos.push({
            ...(typeof rec.id === "string" ? { id: rec.id } : {}),
            text: rec.text,
            ...(typeof rec.status === "string" ? { status: rec.status as "pending" | "in_progress" | "done" | "blocked" } : {}),
          });
        }
      }
      const secretBlock = rejectIfSecretText(secretTexts, "Working state payload");
      if (secretBlock) return secretBlock;
      const patch: ContextWorkingStatePatch = {};
      if (typeof b.clear === "boolean") patch.clear = b.clear;
      if (typeof b.goal === "string") patch.goal = b.goal;
      if (Array.isArray(b.notes)) patch.notes = b.notes as string[];
      if (parsedTodos !== undefined) patch.todos = parsedTodos;
      const activeTurn = deps.runtime.getActiveTurnSnapshot(sessionId);
      const latestUserId = activeTurn?.messageId ? deps.segmentedContext.getLatestUserMessageId(sessionId) : null;
      const workingState = deps.segmentedContext.updateWorkingState(sessionId, patch, {
        allowRestricted: allowCheck.allowRestricted,
        dataClass: session.dataClass === "restricted" ? "restricted" : requestedDataClass,
        ...(activeTurn?.messageId
          ? { sourceMessageIds: [...(latestUserId ? [latestUserId] : []), activeTurn.messageId] }
          : {}),
      });
      return json({ workingState });
    },
  }),

  contextResource("compress", {
    async POST({ req, sessionId }, deps) {
      const b = await readJsonObject(req);
      if (b.sessionId !== undefined && b.sessionId !== sessionId) {
        return json({ error: "Cross-session context compression is forbidden.", code: "A06_CROSS_SESSION_DENIED" }, 403);
      }
      const allowCheck = parseAllowRestrictedFlag(b.allowRestricted, deps, false);
      if (!allowCheck.ok) return allowCheck.response;
      if (!Array.isArray(b.ranges) || b.ranges.length === 0 || b.ranges.length > 8) {
        return err("`ranges` must be a non-empty array of 1 to 8 range objects.", 400);
      }
      const ranges: ContextCompressionRangeInput[] = [];
      const secretTexts: string[] = [];
      const checkStringList = (val: unknown, label: string): string[] | Response => {
        if (!Array.isArray(val) || val.some((item) => typeof item !== "string")) {
          return err(`${label} must be an array of strings.`, 400);
        }
        secretTexts.push(...(val as string[]));
        return val as string[];
      };
      for (let i = 0; i < b.ranges.length; i += 1) {
        const entry = b.ranges[i];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return err(`ranges[${i}] must be an object.`, 400);
        }
        const rec = entry as Record<string, unknown>;
        if (typeof rec.startRef !== "string" || !rec.startRef.trim()) return err(`ranges[${i}].startRef must be a non-empty string.`, 400);
        if (typeof rec.endRef !== "string" || !rec.endRef.trim()) return err(`ranges[${i}].endRef must be a non-empty string.`, 400);
        if (typeof rec.topic !== "string" || !rec.topic.trim()) return err(`ranges[${i}].topic must be a non-empty string.`, 400);
        secretTexts.push(rec.topic);
        const state = checkStringList(rec.state, `ranges[${i}].state`);
        if (state instanceof Response) return state;
        const decisions = rec.decisions !== undefined ? checkStringList(rec.decisions, `ranges[${i}].decisions`) : undefined;
        if (decisions instanceof Response) return decisions;
        const constraints = rec.constraints !== undefined ? checkStringList(rec.constraints, `ranges[${i}].constraints`) : undefined;
        if (constraints instanceof Response) return constraints;
        const refs = rec.refs !== undefined ? checkStringList(rec.refs, `ranges[${i}].refs`) : undefined;
        if (refs instanceof Response) return refs;
        ranges.push({
          startRef: rec.startRef,
          endRef: rec.endRef,
          topic: rec.topic,
          state,
          ...(decisions !== undefined ? { decisions } : {}),
          ...(constraints !== undefined ? { constraints } : {}),
          ...(refs !== undefined ? { refs } : {}),
        });
      }
      const secretBlock = rejectIfSecretText(secretTexts, "Compression range payload");
      if (secretBlock) return secretBlock;
      const activeTurn = deps.runtime.getActiveTurnSnapshot(sessionId);
      const protectedTailMessageIds = activeTurn?.messageId ? [activeTurn.messageId] : undefined;
      const result = deps.segmentedContext.compressRanges(sessionId, ranges, {
        allowRestricted: allowCheck.allowRestricted,
        protectedTailMessageIds,
      });
      return json(result);
    },
  }),

  contextResource("read", {
    async POST({ req, sessionId }, deps) {
      const b = await readJsonObject(req);
      if (b.sessionId !== undefined && b.sessionId !== sessionId) {
        return json({ error: "Cross-session context read is forbidden.", code: "A06_CROSS_SESSION_DENIED" }, 403);
      }
      const allowCheck = parseAllowRestrictedFlag(b.allowRestricted, deps, false);
      if (!allowCheck.ok) return allowCheck.response;
      if (b.blockId !== undefined && (typeof b.blockId !== "string" || !b.blockId.trim())) {
        return err("`blockId` must be a non-empty string.", 400);
      }
      if (b.startRef !== undefined && (typeof b.startRef !== "string" || !b.startRef.trim())) {
        return err("`startRef` must be a non-empty string.", 400);
      }
      if (b.endRef !== undefined && (typeof b.endRef !== "string" || !b.endRef.trim())) {
        return err("`endRef` must be a non-empty string.", 400);
      }
      if (
        b.maxChars !== undefined
        && (typeof b.maxChars !== "number" || !Number.isInteger(b.maxChars) || b.maxChars < 1 || b.maxChars > 12_000)
      ) {
        return err("`maxChars` must be an integer between 1 and 12000.", 400);
      }
      const hasBlockId = typeof b.blockId === "string" && b.blockId.trim().length > 0;
      const hasStartRef = typeof b.startRef === "string" && b.startRef.trim().length > 0;
      const hasEndRef = typeof b.endRef === "string" && b.endRef.trim().length > 0;
      if (!hasBlockId && !hasStartRef) {
        return err("Either `blockId` or `startRef` is required.", 400);
      }
      if (hasBlockId && (hasStartRef || hasEndRef)) {
        return err("Specify either `blockId` OR `startRef`/`endRef`, not both.", 400);
      }
      const secretBlock = rejectIfSecretText(
        [b.blockId as string | undefined, b.startRef as string | undefined, b.endRef as string | undefined],
        "Context read payload",
      );
      if (secretBlock) return secretBlock;
      const result = deps.segmentedContext.readRange(sessionId, {
        blockId: hasBlockId ? (b.blockId as string).trim() : undefined,
        startRef: hasStartRef ? (b.startRef as string).trim() : undefined,
        endRef: hasEndRef ? (b.endRef as string).trim() : undefined,
        maxChars: typeof b.maxChars === "number" ? b.maxChars : undefined,
        allowRestricted: allowCheck.allowRestricted,
      });
      return json(result);
    },
  }),
];
