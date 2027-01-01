import { inlineAcpApproval } from "../../execution/approval_coordinator.ts";
import { resolveSideChatCapabilities } from "../../cognition/side_chat_policy.ts";
import type { RelayHandle } from "../../execution/group_chat_orchestrator.ts";
import { checkBinding, referencedPersonas } from "../../execution/side_chat_model.ts";
import { chatOptions, reminderReceipt } from "../../core/chat_controls.ts";
import type { KernelDatabase } from "../../../kernel/db.ts";
import { classifyLocalSensitivity } from "../../../kernel/tool_gateway.ts";
import type { ApprovalRequestRecord, MessageImageAttachment, MessageRecord, SessionKind, SessionRecord } from "../../../types.ts";
import { readWorkspaceImage } from "../../core/context_builder.ts";
import type { SendMessageInput } from "../../core/turn_contracts.ts";
import { matchSnippet, searchAllowedMessages } from "../../cognition/cognitive_index.ts";
import type { CardActionRequest, CardValuesRequest } from "../../cards/siu/types.ts";
import { isValidTraceId, newSpanId } from "../../observability/trace_context.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import { type TracedRequest, extractClientRequestId } from "../http/context.ts";
import { readJson, readOptionalJsonObject, parseClass } from "../http/body.ts";
import { json, err, canonicalPayloadDigest } from "../http/response.ts";

const keys = [
  "cognitiveIndex", "db", "gateway", "inlineCards", "orchestrator", "runtime", "segmentedContext",
  "toolGateway", "traceStore", "workspace",
] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps, TracedRequest>(keys);

function hasAttachments(body: object) {
  return Object.entries(body).some(([key, value]) => ["images", "attachments", "files", "uploads", "workspacePaths"].includes(key)
    && value != null && (!Array.isArray(value) || value.length > 0));
}

async function relayResponse(url: URL, handle: RelayHandle | { deduplicated: true; userMessage: unknown; session: SessionRecord }, supersededIds?: string[]) {
  if ("deduplicated" in handle) return json({ accepted: true, ...handle });
  const { completion, ...body } = handle;
  const sync = url.searchParams.get("sync") === "true";
  const result = sync ? await completion : undefined;
  return json({ accepted: true, ...body, supersededIds, ...result }, sync ? 200 : 202, { "X-Trace-Id": handle.traceId });
}

function chatResponse(deps: Pick<Deps, typeof mainChatKeys[number]>, session: SessionRecord, params: URLSearchParams) {
  const receiptCache = new Map<string, ApprovalRequestRecord>();
  const hydrate = (messages: MessageRecord[]) => {
    for (const m of messages) if (m.metadata.inlineApprovals?.length) {
      m.metadata.inlineApprovals = m.metadata.inlineApprovals.map((a) => {
        const cached = receiptCache.get(a.id);
        if (cached) return cached;
        const hydrated = a.details.acpPermission ? inlineAcpApproval(deps.toolGateway.ledger.getApproval(a.id) ?? a) : reminderReceipt(deps.toolGateway, a);
        receiptCache.set(a.id, hydrated);
        return hydrated;
      });
    }
  };
  const active = deps.runtime.isSessionActive(session.id), activeTurn = deps.runtime.getActiveTurnSnapshot(session.id);
  const latestEventSeq = deps.runtime.getLatestEventSeq();
  const eventEpoch = deps.runtime.getEventEpoch(), activeRelay = deps.runtime.groups.active(session.id);
  if (!["limit", "beforeId", "fromId"].some((key) => params.has(key))) {
    const messages = deps.db.listMessages(session.id);
    hydrate(messages);
    return json({ session, messages, hasMore: false, oldestMessageId: messages[0]?.id ?? null, totalCount: messages.length, active, activeTurn, latestEventSeq, eventEpoch, activeRelay });
  }
  const page = deps.db.listMessagesPage(session.id, {
    limit: Number(params.get("limit") ?? 50), beforeId: params.get("beforeId") ?? undefined,
    fromId: params.get("fromId") ?? undefined, contextBefore: Number(params.get("contextBefore") ?? 10),
  });
  hydrate(page.messages);
  return json({ session, ...page, active, activeTurn, latestEventSeq, eventEpoch, activeRelay });
}

interface EgressOptions { autoClassify?: boolean; allowRestrictedModelEgress?: boolean; }

function checkMessageSensitivity(db: KernelDatabase, sessionId: string, content: string, images: MessageImageAttachment[], _b: EgressOptions) {
  const scan = classifyLocalSensitivity([content, ...images.map(({ basename }) => basename)].join("\n"));
  if (scan.level === "secret") {
    db.appendAuditEvent({ eventType: "gateway.secret_blocked_pre_send", sessionId, actor: "kernel", dataClass: "restricted", payload: { matchedSignals: scan.matchedSignals } });
    return json({ error: scan.summary ?? "检测到疑似密钥或私钥，已由本机内核拦截。", blockedSecret: true, matchedSignals: scan.matchedSignals }, 400);
  }
  return scan;
}

function expireSupersededApprovals(deps: Deps, sessionId: string, messageIds: string[]): void {
  const ids = new Set(messageIds), { ledger } = deps.toolGateway;
  for (const approval of ledger.listApprovals("pending")) {
    if (approval.sessionId === sessionId && approval.details.reminderDraft && ids.has(String(approval.details.messageId))) {
      ledger.resolveApproval(approval.id, "expired", "Message superseded");
      deps.runtime.emit({ type: "inbox.updated", approvalId: approval.id });
      continue;
    }
    if (approval.sessionId !== sessionId || approval.kind === "unknown_side_effect" || !approval.toolExecutionId) continue;
    const execution = ledger.getExecution(approval.toolExecutionId);
    if (!execution?.messageId || !ids.has(execution.messageId)) continue;
    ledger.resolveApproval(approval.id, "expired", "Message superseded");
    if (execution.status === "awaiting_approval") ledger.transitionExecution(execution.id, "rejected", { errorText: "Message superseded" });
    deps.runtime.emit({ type: "inbox.updated", approvalId: approval.id });
  }
}

async function reviseMessage(req: Request, url: URL, deps: Deps, sessionId: string, messageId: string, requestTraceId: string): Promise<Response> {
  const b = await readJson<(EgressOptions & { action?: string; content?: unknown }) | null>(req);
  const clientRequestId = extractClientRequestId(req);
  const { db, runtime } = deps;
  const session = db.getSession(sessionId);
  if (!session) return err("Session not found", 404);
  if (session.kind === "work") return err("Work sessions cannot be revised.");
  const messages = db.listMessages(sessionId);
  const index = messages.findIndex((m) => m.id === messageId), target = messages[index];
  if (!target) return err("Message not found", 404);
  if (runtime.isSessionActive(sessionId)) return err("Session is active.", 409);
  if (!b || (b.action !== "edit" && b.action !== "retry" && b.action !== "regenerate")) return err("Invalid revision action.");
  runtime.assertAcceptingTurns();
  runtime.assertSessionAdmission(sessionId);
  const policy = resolveSideChatCapabilities(session);
  if (!policy.allowAttachments && (hasAttachments(b) || target.metadata.images?.length)) return err("Attachments disabled.", 403);
  if (policy.spec) {
    checkBinding(db, deps.gateway, sessionId, policy.spec);
    referencedPersonas(db, policy.spec);
  }
  const allowRestrictedModelEgress = policy.allowCloudEgress && b.allowRestrictedModelEgress === true;
  if (policy.spec?.mode === "group_chat" && b.action !== "edit" && target.role === "assistant") {
    const handle = runtime.groups.regenerate(sessionId, target, allowRestrictedModelEgress);
    return relayResponse(url, handle, handle.supersededIds);
  }
  let trigger = index;
  let edit: SendMessageInput | undefined;
  if (b.action === "edit") {
    const isSystemCont = target.metadata.systemContinuation === true
      || (target.metadata.userAuthored !== true && /^\[系统通知：用户已(?:批准|在对话提权卡片中批准)/.test(target.content.trim()));
    if (target.role !== "user" || isSystemCont) return err("Only user messages can be edited.");
    if (typeof b.content !== "string" || !b.content.trim()) return err("Message content cannot be empty.");
    const images = target.metadata.images ?? [];
    const scan = checkMessageSensitivity(db, sessionId, b.content, images, b);
    if (scan instanceof Response) return scan;
    if (images.length && !deps.workspace) return err("Workspace unavailable.", 503);
    for (const image of images) readWorkspaceImage(deps.workspace!.workspaceDir, image.workspacePath, false);
    edit = {
      sessionId, content: b.content, images, chat: chatOptions(target.metadata.chat, session, deps.gateway), revisedFromMessageId: target.id, allowRestrictedModelEgress,
      userAuthored: true,
      dataClass: policy.forcedDataClass ?? target.dataClass,
    };
  } else {
    while (trigger >= 0 && messages[trigger]!.role !== "user") trigger--;
    if (trigger < 0) return err("No preceding user message.");
  }
  if (!edit) chatOptions(messages[trigger]!.metadata.chat, session, deps.gateway);
  const start = edit ? target : messages[trigger + 1];
  const supersededIds = start ? db.supersedeMessagesFrom(sessionId, start.id, b.action) : [];
  if (supersededIds.length) {
    expireSupersededApprovals(deps, sessionId, supersededIds);
    runtime.notifyMessagesSupersededSync(sessionId, supersededIds);
  }
  // A09: On retry/regenerate, `messages[trigger]` becomes the latest user turn again and must not remain folded inside a compression block.
  const invalidationIds = edit
    ? supersededIds
    : Array.from(new Set([...supersededIds, messages[trigger]!.id]));
  if (invalidationIds.length) {
    const invalidationReason = edit ? "messages_superseded" : "message_retried_latest_turn";
    deps.segmentedContext?.invalidateBlocksForMessages(sessionId, invalidationIds, invalidationReason);
    deps.segmentedContext?.invalidateWorkingStateForMessages(sessionId, invalidationIds, invalidationReason);
  }
  runtime.emit({ type: "messages.superseded", sessionId, messageIds: supersededIds });
  const prevTraceId = typeof messages[trigger]?.metadata?.traceId === "string" ? messages[trigger]!.metadata.traceId : undefined;
  const linkFrom = prevTraceId && isValidTraceId(prevTraceId) ? { traceId: prevTraceId, relation: "retry_of" as const } : undefined;
  if (policy.spec?.mode === "group_chat") {
    if (edit) return relayResponse(url, runtime.groups.submitUserTurn({ ...edit, traceId: requestTraceId }), supersededIds);
    return relayResponse(url, runtime.groups.continue(sessionId), supersededIds);
  }
  const handle = edit
    ? runtime.sendMessage({ ...edit, traceId: requestTraceId, clientRequestId, linkFrom })
    : runtime.retryUserMessage({ sessionId, userMessageId: messages[trigger]!.id, allowRestrictedModelEgress, traceId: requestTraceId, clientRequestId, linkFrom });
  const response = { accepted: true, traceId: handle.traceId, supersededIds, session: handle.session, userMessage: handle.userMessage };
  if (url.searchParams.get("sync") === "true") {
    const { assistantMessage, factCard, usage, aborted, error } = await handle.completion;
    return json({ ...response, assistantMessage, factCard, usage, aborted, error }, 200, { "X-Trace-Id": handle.traceId });
  }
  handle.completion.catch(() => undefined);
  return json(response, 202, { "X-Trace-Id": handle.traceId });
}

export const conversationsRoutes = [
  route("GET", "/api/sessions", ({ url }, deps) => {
    const k = url.searchParams.get("kind");
    return json({ sessions: deps.db.listSessions(k === "bot" || k === "work" ? k : undefined) });
  }),

  route("POST", "/api/sessions", async ({ req }, deps) => {
    const b = await readJson<{ title?: string; kind?: string; dataClass?: string; channel?: string }>(req);
    if (b.channel === "web_sidechat") return err("Use the side chat endpoint.");
    return json({ session: deps.db.createSession({ title: typeof b.title === "string" ? b.title : undefined, kind: (b.kind === "work" ? "work" : "bot") as SessionKind, dataClass: parseClass(b.dataClass) ?? "personal", channel: typeof b.channel === "string" ? b.channel : "native" }) }, 201);
  }),

  route("POST", "/api/sessions/:id/messages/:key/revise", ({ req, url, requestTraceId }, deps, params) => {
    return reviseMessage(req, url, deps, decodeURIComponent(params.id), decodeURIComponent(params.key), requestTraceId);
  }),

  route("PATCH", "/api/sessions/:id/messages/:key/cards/:digest/values", async ({ req }, deps, params) => {
    if (!deps.inlineCards) return err("Inline cards service unavailable.", 503);
    const sessionId = decodeURIComponent(params.id);
    const messageId = decodeURIComponent(params.key);
    const digest = decodeURIComponent(params.digest);
    const body = await readJson<CardValuesRequest>(req);
    const res = deps.inlineCards.updateCardValues({ sessionId, messageId, digest, req: body ?? { values: {} } });
    if (res.status === 409) return json({ conflict: true, error: res.error, conflictRecord: res.conflictRecord }, 409);
    if (res.status !== 200) return err(res.error, res.status);
    return json({ record: res.record, message: res.message });
  }),

  route("POST", "/api/sessions/:id/messages/:key/cards/:digest/action", async ({ req, requestTraceId, requestDevice, clientRequestId }, deps, params) => {
    if (!deps.inlineCards) return err("Inline cards service unavailable.", 503);
    const sessionId = decodeURIComponent(params.id);
    const messageId = decodeURIComponent(params.key);
    const digest = decodeURIComponent(params.digest);
    const body = await readJson<CardActionRequest & { locale?: "zh" | "en" }>(req);
    const locale = body?.locale === "en" ? "en" : "zh";
    const res = deps.inlineCards.submitCardAction({
      sessionId,
      messageId,
      digest,
      req: body ?? { action: { kind: "submit" } },
      locale,
      originDevice: requestDevice,
      clientRequestId,
      traceId: requestTraceId,
    });
    if (res.status === 409) return json({ conflict: true, error: res.error, conflictRecord: res.conflictRecord }, 409);
    if (res.status !== 200) return err(res.error, res.status);
    return json({
      record: res.record,
      message: res.message,
      userMessage: res.userMessage,
      answerText: res.answerText,
      traceId: res.traceId,
    }, 202, res.traceId ? { "X-Trace-Id": res.traceId } : undefined);
  }),

  route("GET", "/api/sessions/:id/messages/search", ({ url }, deps, params) => {
    const sessionId = decodeURIComponent(params.id);
    if (!deps.db.getSession(sessionId)) return err("Session not found", 404);
    const query = url.searchParams.get("q") ?? "";
    const sidesOnly = url.searchParams.get("scope") === "side";
    const limit = sidesOnly ? 50 : Number(url.searchParams.get("limit") ?? 30);
    const includeSideChats = sidesOnly || url.searchParams.get("includeSideChats") !== "false";
    if (!sidesOnly && deps.cognitiveIndex?.isMessageIndexComplete()) {
      const indexed = deps.cognitiveIndex.searchMessagesIndexed({ sessionId, query, includeSideChats, limit });
      if (indexed.totalMatches) {
        const results = indexed.messages.map(message => {
          const owner = deps.db.getSession(message.sessionId)!;
          return { message, sessionId: owner.id, sessionTitle: owner.title, isSideChat: owner.channel === "web_sidechat",
            snippet: matchSnippet(message.content, query) };
        });
        return json({ query, totalMatches: indexed.totalMatches, results });
      }
    }
    return json({ query, ...searchAllowedMessages(deps.db, sessionId, query, includeSideChats, limit, sidesOnly) });
  }),

  route("GET", "/api/sessions/:id/messages/:key", (_ctx, deps, params) => {
    const message = deps.db.getMessage(decodeURIComponent(params.key));
    if (!message || message.sessionId !== decodeURIComponent(params.id) || message.metadata.superseded || message.status !== "committed") {
      return err("Message not found", 404);
    }
    return json({ message }, 200, { "Cache-Control": "no-store" });
  }),

  route("GET", "/api/sessions/:id/messages/by-mutation/:key", (_ctx, deps, params) => {
    let mutationId: string;
    try { mutationId = decodeURIComponent(params.key); }
    catch (error) { if (error instanceof URIError) return err("Malformed mutation id."); throw error; }
    const message = deps.db.findMessageByClientMutationId(decodeURIComponent(params.id), mutationId);
    return json({ found: !!message, message: message ?? null }, 200, { "Cache-Control": "no-store" });
  }),

  route("*", "/api/sessions/:id/:action(messages|steer)", async ({ req, url, requestTraceId, requestDevice, clientRequestId, method: m }, deps, params) => {
    const sessionId = decodeURIComponent(params.id), isSteer = params.action === "steer";
    const session = deps.db.getSession(sessionId);
    if (!session) return err("Session not found", 404);
    if (m === "GET" && !isSteer) {
      return chatResponse(deps, session, url.searchParams);
    }
    if (m !== "POST") return null;
    const b = await readJson<{ content?: unknown; images?: unknown; dataClass?: string; allowRestrictedModelEgress?: boolean; autoClassify?: boolean; steerIfActive?: boolean; systemDiagnostic?: boolean; chat?: unknown; clientMutationId?: string } | null>(req);
    if (!b || (b.content !== undefined && typeof b.content !== "string")) return err("`content` must be a string.");
    if (["channelDataScope", "baseUrl", "apiKey", "trusted", "presetId"].some(k => k in b)) return err("Invalid model parameters.");
    const chat = chatOptions(b.chat, session, deps.gateway);
    if (b.systemDiagnostic !== undefined && typeof b.systemDiagnostic !== "boolean") return err("`systemDiagnostic` must be a boolean.");
    const isSystemDiagnostic = b.systemDiagnostic === true;
    if (isSystemDiagnostic && (hasAttachments(b) || isSteer || b.steerIfActive === true)) {
      return err("System diagnostics cannot carry attachments or steer an active turn.", 400);
    }
    const policy = resolveSideChatCapabilities(session);
    if (isSystemDiagnostic && policy.forcedDataClass === "restricted" && !policy.allowCloudEgress) {
      return err("Local-only session cannot trigger cloud diagnostics.", 403);
    }
    if (!policy.allowAttachments && hasAttachments(b)) return err("Attachments disabled.", 403);
    const content = typeof b.content === "string" ? b.content : "";
    const clientMutationId = (req.headers.get("Idempotency-Key") ?? (typeof b.clientMutationId === "string" ? b.clientMutationId : "")).trim().slice(0, 120) || undefined;
    const clientPayloadDigest = clientMutationId ? canonicalPayloadDigest({
      isSteer, content, images: Array.isArray(b.images) ? b.images.map(img => img?.workspacePath) : [],
      dataClass: b.dataClass, allowRestrictedModelEgress: b.allowRestrictedModelEgress === true,
      systemDiagnostic: isSystemDiagnostic, chat: b.chat, steerIfActive: b.steerIfActive === true,
    }) : undefined;
    const replay = () => {
      if (!clientMutationId) return;
      const existing = deps.db.findMessageByClientMutationId(sessionId, clientMutationId);
      if (existing) {
        if (existing.metadata?.clientPayloadDigest && existing.metadata.clientPayloadDigest !== clientPayloadDigest) {
          return json({ error: "相同幂等键提交了不同的消息内容。", code: "IDEMPOTENCY_PAYLOAD_CONFLICT" }, 409);
        }
        const existingTraceId = typeof existing.metadata?.traceId === "string" && isValidTraceId(existing.metadata.traceId)
          ? existing.metadata.traceId
          : undefined;
        return json(
          { accepted: true, deduplicated: true, session, userMessage: existing, ...(existingTraceId ? { traceId: existingTraceId } : {}) },
          200,
          existingTraceId ? { "X-Trace-Id": existingTraceId } : undefined,
        );
      }
    };
    const duplicate = replay();
    if (duplicate) return duplicate;
    const images = [];
    if (b.images !== undefined) {
      if (!Array.isArray(b.images)) return err("`images` must be an array.");
      if (b.images.length && !deps.workspace) return err("Workspace unavailable.", 503);
      for (const img of b.images) {
        if (typeof img?.workspacePath !== "string") return err("Invalid image attachment.");
        try { images.push(readWorkspaceImage(deps.workspace!.workspaceDir, img.workspacePath, false).attachment); }
        catch { return err("Invalid workspace image path or file."); }
      }
    }
    if (!content.trim() && !images.length) return err("Message content cannot be empty.");
    const scan = checkMessageSensitivity(deps.db, sessionId, content, images, b);
    if (scan instanceof Response) return scan;
    // V1.3 §3.1 / C09 / R05: 0ms deterministic control fast-path BEFORE steerSession / queueTurn.
    const modelChange = chat?.presetId || chat?.slot || chat?.expectedBindingRevision !== undefined;
    if (!isSystemDiagnostic && !modelChange && policy.allowWorkDispatch && !images.length && deps.orchestrator) {
      if (policy.spec?.modelBinding.kind === "cloud_preset") checkBinding(deps.db, deps.gateway, sessionId, policy.spec);
      const fastStartedAt = new Date().toISOString();
      const fast = await deps.orchestrator.tryHandleControlFastPath(sessionId, content, {
        ...(requestDevice ? { originDevice: requestDevice } : {}),
        ...(clientMutationId ? { clientMutationId, clientPayloadDigest } : {}),
      });
      if (!fast.handled) {
        const concurrent = replay();
        if (concurrent) return concurrent;
      }
      if (fast.handled) {
        let userMsg = fast.userMessage;
        let assistantMsg = fast.assistantMessage;
        if (deps.traceStore) {
          const fastSpanId = newSpanId();
          const fastEndedAt = new Date().toISOString();
          deps.traceStore.startRun({
            traceId: requestTraceId,
            rootKind: "user_turn",
            clientRequestId: clientRequestId ?? null,
            sessionId,
            taskId: fast.targetTaskId ?? null,
            startedAt: fastStartedAt,
          });
          deps.traceStore.startSpan({
            spanId: fastSpanId,
            traceId: requestTraceId,
            kind: "turn",
            name: "turn.control_fast_path",
            status: "ok",
            sessionId,
            messageId: assistantMsg?.id ?? userMsg?.id ?? null,
            taskId: fast.targetTaskId ?? null,
            startedAt: fastStartedAt,
            endedAt: fastEndedAt,
            summary: {
              fastPath: true,
              action: fast.action ?? null,
              targetTaskId: fast.targetTaskId ?? null,
              revokedApprovalCount: fast.revokedApprovalIds?.length ?? 0,
            },
          });
          if (userMsg?.id) {
            userMsg = deps.db.updateMessage(userMsg.id, { metadata: { ...userMsg.metadata, traceId: requestTraceId } });
            deps.traceStore.addRef(requestTraceId, fastSpanId, "message", userMsg.id);
          }
          if (assistantMsg?.id) {
            assistantMsg = deps.db.updateMessage(assistantMsg.id, { metadata: { ...assistantMsg.metadata, traceId: requestTraceId } });
            deps.traceStore.addRef(requestTraceId, fastSpanId, "message", assistantMsg.id);
          }
          deps.traceStore.finishRun(requestTraceId, "ok");
          deps.traceStore.flush();
        }
        return json({
          accepted: true,
          fastPath: true,
          traceId: requestTraceId,
          action: fast.action,
          session: fast.session,
          userMessage: userMsg,
          assistantMessage: assistantMsg,
          revokedApprovalIds: fast.revokedApprovalIds,
          targetTaskId: fast.targetTaskId,
          verifiedStates: fast.verifiedStates,
        }, url.searchParams.get("sync") === "true" ? 200 : 202, { "X-Trace-Id": requestTraceId });
      }
    }
    const input: SendMessageInput = {
      sessionId, content, images: isSystemDiagnostic ? [] : images, chat,
      userAuthored: !isSystemDiagnostic,
      ...(isSystemDiagnostic ? { systemDiagnostic: true } : {}),
      dataClass: policy.forcedDataClass ?? parseClass(b.dataClass), allowRestrictedModelEgress: policy.allowCloudEgress && b.allowRestrictedModelEgress === true,
      traceId: requestTraceId,
      ...(clientRequestId ? { clientRequestId } : {}),
      ...(requestDevice ? { originDevice: requestDevice } : {}),
      ...(clientMutationId ? { clientMutationId, clientPayloadDigest } : {}),
    };
    if (policy.spec?.mode === "group_chat") return relayResponse(url, deps.runtime.groups.submitUserTurn(input));
    if (!isSystemDiagnostic && (isSteer || (b.steerIfActive === true && deps.runtime.isSessionActive(sessionId)))) {
      const { mode, session: steeredSession, userMessage, traceId, completion } = deps.runtime.steerSession(input);
      completion?.catch(() => undefined);
      return json({ mode, session: steeredSession, userMessage, traceId, accepted: true }, 202, { "X-Trace-Id": traceId });
    }
    const handle = deps.runtime.sendMessage(input);
    if (url.searchParams.get("sync") === "true") {
      const result = await handle.completion;
      return json({ session: deps.db.getSession(sessionId), userMessage: handle.userMessage, assistantMessage: result.assistantMessage, factCard: result.factCard, usage: result.usage, aborted: result.aborted, error: result.error, traceId: handle.traceId }, 200, { "X-Trace-Id": handle.traceId });
    }
    handle.completion.catch(() => undefined);
    return json({ session: handle.session, userMessage: handle.userMessage, traceId: handle.traceId, accepted: true }, 202, { "X-Trace-Id": handle.traceId });
  }),

  route("POST", "/api/side-chats/:id/continue", async ({ req, url }, deps, params) => {
    const { count, targetPersonaId } = await readOptionalJsonObject(req);
    if (count !== undefined && typeof count !== "number") return err("Invalid count.");
    if (targetPersonaId !== undefined && typeof targetPersonaId !== "string") return err("Invalid targetPersonaId.");
    const id = decodeURIComponent(params.id);
    const key = req.headers.get("Idempotency-Key") ?? undefined;
    const named = targetPersonaId === undefined ? [] : [targetPersonaId];
    return relayResponse(url, deps.runtime.groups.continue(id, count, key, named));
  }),

  route("POST", "/api/sessions/:id/abort", async ({ req }, deps, params) => {
    const id = decodeURIComponent(params.id);
    const { expectedRelayId } = await readOptionalJsonObject(req);
    if (expectedRelayId !== undefined && typeof expectedRelayId !== "string") return err("Invalid relay id.");
    return deps.db.getSession(id) ? json({ sessionId: id, aborted: deps.runtime.abortSession(id, expectedRelayId) }) : err("Session not found", 404);
  }),
];

const mainChatKeys = ["db", "runtime", "toolGateway"] as const;
const mainChat = defineRoute<Pick<Deps, typeof mainChatKeys[number]>>(mainChatKeys);
export const mainChatRoutes = [
  mainChat("GET", "/api/chat/main", ({ url }, deps) => {
    const session = deps.db.getOrCreatePrimaryBotSession();
    return chatResponse(deps, session, url.searchParams);
  }),
];
