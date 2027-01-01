import { resolveSideChatCapabilities } from "../../cognition/side_chat_policy.ts";
import type { PermissionMode, NodeExecutionPolicy } from "../../../types.ts";
import { VALID_RULE_DECISIONS, VALID_TRUST_PROFILES, type PermissionRuleDecision, type TrustProfile } from "../../core/permission_policy.ts";
import { VALID_ACP_AGENT_IDS } from "../../policy/acp_registry.ts";
import type { AcpAgentPresetId } from "../../contracts/acp.ts";
import { WorkDistillationAccessError } from "../../orchestration/work_distillation.ts";
import { VALID_EXECUTOR_CHOICES, VALID_NODE_POLICIES, WorkControlConflictError, type WorkExecutorChoice } from "../../execution/work_contracts.ts";
import { redactSecretString } from "../../observability/redaction.ts";
import { newSpanId, parseTraceCarrier, runWithTraceContext } from "../../observability/trace_context.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import type { TracedRequest } from "../http/context.ts";
import { readJson, readOptionalJsonObject, parseClass, parseAllowRestrictedFlag } from "../http/body.ts";
import { json, err, rejectIfSecretText } from "../http/response.ts";

const keys = [
  "browserAdapter", "db", "gateway", "permissionPolicy", "routines", "toolGateway", "traceStore",
  "workDistillation", "workSessions",
] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps, TracedRequest>(keys);

export const workRoutes = [
  route("GET", "/api/routines", (_ctx, deps) => {
    if (!deps.routines) return null;
    return json(deps.routines.listWithPreview());
  }),

  route("POST", "/api/routines", async ({ req }, deps) => {
    if (!deps.routines) return null;
    return json({ routine: deps.routines.createRoutine(await readJson(req)) }, 201);
  }),

  route("*", "/api/routines/:id", async ({ req, method: m }, deps, params) => {
    if (!deps.routines) return null;
    const id = decodeURIComponent(params.id);
    if (m === "PUT") return json({ routine: deps.routines.updateRoutine(id, await readJson(req)) });
    if (m === "DELETE") return json({ deleted: deps.routines.deleteRoutine(id) });
    return null;
  }),

  route("*", "/api/routines/:id/run", async ({ method: m }, deps, params) => {
    if (!deps.routines) return null;
    const id = decodeURIComponent(params.id);
    if (m === "POST") return json(await deps.routines.runNow(id), 202);
    return null;
  }),

  route("GET", "/api/work/:id/diagnostics/:key", ({ url }, deps, params) => {
    const work = deps.db.getSession(params.id);
    const missing = () => err("Work diagnostic not found.", 404);
    if (work?.kind !== "work" || !resolveSideChatCapabilities(work).allowGlobalDiagnostics) return missing();
    const parent = work.parentSessionId ? deps.db.getSession(work.parentSessionId) : null;
    if (work.parentSessionId && (parent?.kind !== "bot" || !resolveSideChatCapabilities(parent).allowGlobalDiagnostics)) return missing();
    if (!deps.workSessions.diagnosticAvailable(work)) return missing();
    const access = parseAllowRestrictedFlag(url.searchParams.get("allowRestricted"), deps, true);
    if (!access.ok) return access.response;
    if ((work.dataClass === "restricted" || parent?.dataClass === "restricted") && !access.allowRestricted) return missing();
    const detail = deps.workSessions.diagnostics.readForWork(work.id, params.key);
    return detail ? json(detail, 200, { "Cache-Control": "private, no-store", Vary: "Authorization" }) : missing();
  }),

  route("GET", "/api/work", (_ctx, deps) => {
    return json({
      sessions: deps.db.listSessions("work"),
      artifacts: deps.workSessions.listArtifacts(),
      liveProgress: deps.workSessions.listLiveProgress(),
    });
  }),

  route("POST", "/api/work/spawn", async ({ req, url }, deps) => {
    const b = await readJson<{
      parentSessionId?: string; title?: string; goal?: string; dataClass?: string;
      profile?: string; executor?: string; acpAgentId?: string; cwd?: string; hardBudget?: boolean;
      projectId?: string; taskKind?: string;
      handoffFromWorkSessionId?: string; nodeId?: string; nodePolicy?: string;
      allowedPaths?: string[]; forbiddenPaths?: string[];
      allowRestrictedModelEgress?: boolean;
    }>(req);
    if (b.parentSessionId && !resolveSideChatCapabilities(deps.db.getSession(b.parentSessionId.trim())).allowWorkDispatch) return err("Work dispatch forbidden.", 403);
    if (!b.title?.trim() || !b.goal?.trim()) return err("`title` and `goal` are required.");
    if (b.nodePolicy !== undefined && (typeof b.nodePolicy !== "string" || !VALID_NODE_POLICIES.has(b.nodePolicy as NodeExecutionPolicy))) {
      return err("`nodePolicy` must be one of 'local' | 'any_online' | 'pinned_node'.");
    }
    const validExec = typeof b.executor === "string" && VALID_EXECUTOR_CHOICES.has(b.executor);
    const validAgentId = typeof b.acpAgentId === "string"
      && (VALID_ACP_AGENT_IDS.has(b.acpAgentId as AcpAgentPresetId) || b.acpAgentId === "pi");
    const parentSessionId = typeof b.parentSessionId === "string" && b.parentSessionId.trim()
      ? b.parentSessionId.trim()
      : null;
    const handoffFromWorkSessionId = typeof b.handoffFromWorkSessionId === "string" && b.handoffFromWorkSessionId.trim()
      ? b.handoffFromWorkSessionId.trim()
      : undefined;
    if (handoffFromWorkSessionId && !parentSessionId) {
      return err("parentSessionId is required when handoffFromWorkSessionId is specified.", 400);
    }
    const { workSession, completion } = deps.workSessions.spawnWorkSession({
      sourceKind: "api", parentSessionId, title: b.title, goal: b.goal, dataClass: parseClass(b.dataClass) ?? "personal",
      profile: b.profile === "coding" ? "coding" : "general",
      executor: validExec ? (b.executor as WorkExecutorChoice) : undefined,
      acpAgentId: validAgentId ? b.acpAgentId : undefined,
      cwd: typeof b.cwd === "string" ? b.cwd : undefined,
      hardBudget: b.hardBudget === true,
      projectId: typeof b.projectId === "string" ? b.projectId : undefined,
      taskKind: typeof b.taskKind === "string" ? b.taskKind : undefined,
      handoffFromWorkSessionId,
      nodeId: typeof b.nodeId === "string" ? b.nodeId : undefined,
      nodePolicy: typeof b.nodePolicy === "string" ? (b.nodePolicy as NodeExecutionPolicy) : undefined,
      allowedPaths: Array.isArray(b.allowedPaths) ? b.allowedPaths.filter((x): x is string => typeof x === "string") : undefined,
      forbiddenPaths: Array.isArray(b.forbiddenPaths) ? b.forbiddenPaths.filter((x): x is string => typeof x === "string") : undefined,
      callerScope: deps.gateway.getChannelDataScope("companion"),
      allowRestrictedModelEgress: b.allowRestrictedModelEgress === true,
    });
    if (url.searchParams.get("sync") === "true") { await completion; return json({ detail: deps.workSessions.getWorkSessionDetail(workSession.id) }, 201); }
    completion.catch(() => undefined);
    return json({ workSession }, 202);
  }),

  route("POST", "/api/work/distill", async ({ req }, deps) => {
    if (!deps.workDistillation) return err("Work distillation service unavailable.", 503);
    const b = await readOptionalJsonObject(req);
    if (b.workSessionId !== undefined && (typeof b.workSessionId !== "string" || !b.workSessionId.trim())) {
      return err("`workSessionId` must be a non-empty string.", 400);
    }
    if (b.traceId !== undefined && (typeof b.traceId !== "string" || !b.traceId.trim())) {
      return err("`traceId` must be a non-empty string.", 400);
    }
    if (
      b.sinceHours !== undefined
      && (typeof b.sinceHours !== "number" || !Number.isFinite(b.sinceHours) || b.sinceHours < 1 || b.sinceHours > 168)
    ) {
      return err("`sinceHours` must be a finite number between 1 and 168.", 400);
    }
    if (b.focusQuestion !== undefined && (typeof b.focusQuestion !== "string" || b.focusQuestion.length > 500)) {
      return err("`focusQuestion` must be a string up to 500 characters.", 400);
    }
    if (b.callerSessionId !== undefined && (typeof b.callerSessionId !== "string" || !b.callerSessionId.trim())) {
      return err("`callerSessionId` must be a non-empty string.", 400);
    }
    if (b.allowRestricted !== undefined && typeof b.allowRestricted !== "boolean") {
      return err("`allowRestricted` must be a boolean.", 400);
    }
    const secretBlock = rejectIfSecretText([b.focusQuestion as string | undefined], "focusQuestion");
    if (secretBlock) return secretBlock;
    try {
      const result = await deps.workDistillation.distill({
        workSessionId: typeof b.workSessionId === "string" ? b.workSessionId.trim() : undefined,
        traceId: typeof b.traceId === "string" ? b.traceId.trim() : undefined,
        sinceHours: typeof b.sinceHours === "number" ? b.sinceHours : undefined,
        focusQuestion: typeof b.focusQuestion === "string" ? b.focusQuestion.trim() || undefined : undefined,
        callerSessionId: typeof b.callerSessionId === "string" ? b.callerSessionId.trim() : undefined,
        callerScope: deps.gateway.getChannelDataScope("companion"),
        allowRestricted: b.allowRestricted === true,
      });
      return json(result);
    } catch (e) {
      if (e instanceof WorkDistillationAccessError) {
        return json({ error: redactSecretString(e.message).value, code: e.code }, e.httpStatus);
      }
      throw e;
    }
  }),

  route("POST", "/api/work/:id/control", async ({ req, requestTraceId, clientRequestId }, deps, params) => {
    const id = decodeURIComponent(params.id);
    const b = await readJson<{ action?: string; note?: string; expectedTaskRevision?: unknown }>(req);
    if (b.action !== "update" && b.action !== "pause" && b.action !== "cancel" && b.action !== "resume") return err("`action` must be update | pause | cancel | resume.");
    if (b.expectedTaskRevision !== undefined && (typeof b.expectedTaskRevision !== "number" || !Number.isInteger(b.expectedTaskRevision) || b.expectedTaskRevision < 1)) {
      return err("`expectedTaskRevision` must be a positive integer.");
    }
    if (b.action === "resume" && b.expectedTaskRevision === undefined) {
      return json({
        error: "恢复任务必须携带当前版本号（expectedTaskRevision）。",
        code: "PRECONDITION_REQUIRED",
      }, 428);
    }
    const expectedTaskRevision = b.expectedTaskRevision as number | undefined;
    const workSession = deps.db.getSession(id);
    if (workSession?.kind !== "work") throw new Error("Work session not found.");
    const ctrlSpanId = newSpanId();
    if (deps.traceStore && (b.action === "update" || b.action === "resume" || b.action === "pause" || b.action === "cancel")) {
      deps.traceStore.startRun({
        traceId: requestTraceId,
        rootKind: "task_followup",
        clientRequestId: clientRequestId ?? null,
        sessionId: id,
        taskId: id,
        taskRevision: workSession.taskRevision ?? 1,
      });
      deps.traceStore.startSpan({
        spanId: ctrlSpanId,
        traceId: requestTraceId,
        kind: "work_control",
        name: `work.control.${b.action}`,
        status: "running",
        sessionId: id,
        taskId: id,
        taskRevision: workSession.taskRevision ?? 1,
        summary: { action: b.action, hasNote: Boolean(b.note?.trim()) },
      });
      const latestAttempt = deps.db.listWorkAttempts(id, 1)[0] ?? null;
      if (latestAttempt?.briefJson) {
        try {
          const parsed = parseTraceCarrier(JSON.parse(latestAttempt.briefJson));
          if (parsed.valid && parsed.carrier) {
            deps.traceStore.addLink({
              fromTraceId: parsed.carrier.traceId,
              toTraceId: requestTraceId,
              fromSpanId: parsed.carrier.originSpanId,
              toSpanId: ctrlSpanId,
              relation: "task_followup",
              metadata: { workSessionId: id, action: b.action },
            });
          }
        } catch { /* ignore malformed brief */ }
      }
    }
    return runWithTraceContext({ traceId: requestTraceId, spanId: ctrlSpanId, rootKind: "task_followup", clientRequestId }, () => {
      try {
        const result = deps.workSessions.controlWorkSession(
          id,
          b.action as "update" | "pause" | "cancel" | "resume",
          b.note,
          expectedTaskRevision !== undefined ? { expectedTaskRevision } : undefined,
        );
        deps.traceStore?.finishSpan({
          spanId: ctrlSpanId,
          traceId: requestTraceId,
          status: "ok",
          summaryPatch: { nextStatus: result.session.status, taskRevision: result.session.taskRevision ?? 1 },
        });
        deps.traceStore?.finishRun(requestTraceId, "ok");
        deps.traceStore?.flush();
        return json({ result }, 200, { "X-Trace-Id": requestTraceId });
      } catch (e) {
        deps.traceStore?.finishSpan({
          spanId: ctrlSpanId,
          traceId: requestTraceId,
          status: "error",
          errorCode: e instanceof WorkControlConflictError ? "task_revision_conflict" : "work_control_failed",
          errorClass: e instanceof Error ? e.name : "Error",
          summaryPatch: { error: (e instanceof Error ? e.message : String(e)).slice(0, 300) },
        });
        deps.traceStore?.finishRun(requestTraceId, "error");
        deps.traceStore?.flush();
        if (e instanceof WorkControlConflictError) {
          return json({
            error: redactSecretString(e.message).value,
            code: "TASK_REVISION_CONFLICT",
            currentTaskRevision: e.currentTaskRevision,
          }, 409, { "X-Trace-Id": requestTraceId });
        }
        throw e;
      }
    });
  }),

  route("GET", "/api/work/:id", (_ctx, deps, params) => {
    const id = decodeURIComponent(params.id);
    if (deps.db.getSession(id)?.kind !== "work") throw new Error("Work session not found.");
    return json({ detail: deps.workSessions.getWorkSessionDetail(id) });
  }),

  route("GET", "/api/artifacts", ({ url }, deps) => {
    return json({ artifacts: deps.workSessions.listArtifacts(url.searchParams.get("sessionId") ?? undefined) });
  }),

  route("GET", "/api/browser/status", async (_ctx, deps) => {
    if (!deps.browserAdapter) return null;
    return json({ browser: await deps.browserAdapter.checkStatus() });
  }),

  route("GET", "/api/tools", (_ctx, deps) => {
    return json({ tools: deps.toolGateway.listDescriptors(true), rules: deps.toolGateway.policy.listRules() });
  }),

  route("GET", "/api/permissions/policy", (_ctx, deps) => {
    if (!deps.permissionPolicy) return null;
    return json({
      policy: deps.permissionPolicy.getSnapshot(),
      tools: deps.toolGateway.listDescriptors(true),
    });
  }),

  route("PUT", "/api/permissions/policy", async ({ req }, deps) => {
    if (!deps.permissionPolicy) return null;
    const b = await readJson<{ profile?: string }>(req);
    if (typeof b.profile !== "string" || !VALID_TRUST_PROFILES.has(b.profile as TrustProfile)) {
      return err("`profile` must be one of 'strict' | 'balanced' | 'autonomous'.", 400);
    }
    const policy = deps.permissionPolicy.setProfile(b.profile as TrustProfile);
    return json({ policy, tools: deps.toolGateway.listDescriptors(true) });
  }),

  route("POST", "/api/permissions/rules", async ({ req }, deps) => {
    if (!deps.permissionPolicy) return null;
    const b = await readJson<{ decision?: string; pattern?: string; note?: string }>(req);
    if (typeof b.decision !== "string" || !VALID_RULE_DECISIONS.has(b.decision as PermissionRuleDecision)) {
      return err("`decision` must be one of 'allow' | 'ask' | 'deny'.", 400);
    }
    if (typeof b.pattern !== "string" || !b.pattern.trim()) {
      return err("`pattern` is required.", 400);
    }
    try {
      const rule = deps.permissionPolicy.addRule({
        decision: b.decision as PermissionRuleDecision,
        pattern: b.pattern,
        note: typeof b.note === "string" ? b.note : undefined,
        source: "user",
      });
      return json({ rule, policy: deps.permissionPolicy.getSnapshot() }, 201);
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e), 400);
    }
  }),

  route("DELETE", "/api/permissions/rules/:id", (_ctx, deps, params) => {
    if (!deps.permissionPolicy) return null;
    const id = decodeURIComponent(params.id);
    const deleted = deps.permissionPolicy.removeRule(id);
    if (!deleted) return err(`Permission rule not found: ${id}`, 404);
    return json({ deleted: true, policy: deps.permissionPolicy.getSnapshot() });
  }),

  route("PUT", "/api/tools/:id/policy", async ({ req }, deps, params) => {
    const name = decodeURIComponent(params.id), desc = deps.toolGateway.getDescriptor(name);
    if (!desc) return err(`Tool not found: ${name}`, 404);
    const b = await readJson<{ mode?: PermissionMode; enabled?: boolean }>(req);
    return json({ rule: deps.toolGateway.policy.setRule(desc, { mode: b.mode ?? desc.defaultPermission, enabled: b.enabled !== undefined ? Boolean(b.enabled) : true }), tools: deps.toolGateway.listDescriptors(true) });
  }),
];
