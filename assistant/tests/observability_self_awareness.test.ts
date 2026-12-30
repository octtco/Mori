import { completedReview } from "./fixtures/evolution_review.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CognitiveIndex } from "../src/agent/cognition/cognitive_index.ts";
import { FeedbackLedger } from "../src/agent/cognition/feedback_ledger.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import { InlineCardsService, initInlineCardRecords } from "../src/agent/cards/inline_cards_service.ts";
import { RoutineManager } from "../src/agent/execution/routines.ts";
import { SideChatManager } from "../src/agent/execution/side_chats.ts";
import type { TaskExecutionRequest, TaskExecutionResult, TaskExecutor } from "../src/agent/extensions/types.ts";
import { AcpFrameRecorder, compactNdjsonForArchive, MAX_STORED_NDJSON_BYTES } from "../src/agent/observability/acp_frame_recorder.ts";
import { redactNdjsonLines } from "../src/agent/observability/redaction.ts";
import {
  buildTraceCarrier,
  newSpanId,
  newTraceId,
  parseTraceCarrier,
  runWithTraceContext,
  TRACE_LINK_RELATIONS,
  TRACE_ROOT_KINDS,
} from "../src/agent/observability/trace_context.ts";
import { parseAcpFramesSummary, TraceQueryService } from "../src/agent/observability/trace_queries.ts";
import { cleanupExpiredToolSpills, TraceStore } from "../src/agent/observability/trace_store.ts";
import { AcpCapabilityStore } from "../src/agent/orchestration/acp_capability_store.ts";
import { AutoEvolutionRunner } from "../src/agent/orchestration/auto_evolution_runner.ts";
import { DreamingService } from "../src/agent/orchestration/dreaming_service.ts";
import { AcpExecutor } from "../src/agent/orchestration/executors/acp_executor.ts";
import { WorkExecutorRouter } from "../src/agent/orchestration/executors/executor_router.ts";
import { SelfEvolutionService } from "../src/agent/orchestration/self_evolution_service.ts";
import { ProviderHttpError } from "../src/agent/providers/http_retry.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { createRuntimeInspectTools } from "../src/agent/tools/runtime_inspect.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import { KernelToolGateway, PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant, type BootstrapOverrides } from "../src/main.ts";
import type { ContextManifest, ModelProvider, ModelProviderRequest, ModelStreamChunk, TraceRootKind } from "../src/types.ts";

process.env.ASSISTANT_DISABLE_KEYCHAIN = "1";
const ASSISTANT_DIR = path.resolve(import.meta.dir, "..");
const MIGRATIONS_DIR = path.join(ASSISTANT_DIR, "migrations");

const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStubExecutor(): TaskExecutor {
  return {
    name: "runtime_worker",
    budgetCapMode: "hard_cap",
    async execute(req: TaskExecutionRequest): Promise<TaskExecutionResult> {
      return { outputText: `OK:${req.prompt.slice(0, 20)}`, toolExecutions: [], aborted: false };
    },
  };
}

function makeTestApp(dataDir: string, overrides: Omit<BootstrapOverrides, "disableHttpServer"> = {}): BootstrappedAssistant<null> {
  const app = bootstrapAssistant(
    { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
    {
      secretStore: new LocalFileSecretStore(dataDir),
      pimBackend: new InMemoryPimBackend(),
      disableBackgroundTimers: true,
      ...overrides,
      disableHttpServer: true,
    },
  );
  cleanups.push(() => app.shutdown());
  return app;
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Alcor Test",
      GIT_AUTHOR_EMAIL: "alcor@test.local",
      GIT_COMMITTER_NAME: "Alcor Test",
      GIT_COMMITTER_EMAIL: "alcor@test.local",
    },
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);
  return res.stdout.trim();
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch (err) {
      void err;
    }
  }
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch (err) {
      void err;
    }
  }
});

describe("Wave-2 Observability, Zero-Zombie Tracing, ACP NDJSON Integrity, Self-Diagnosis & Dreaming Accuracy", () => {
  test("1. Exhaustive TraceRootKind / TraceLinkRelation & task_followup carrier parsing/reconciliation", () => {
    const requiredRoots: TraceRootKind[] = [
      "user_turn",
      "http_request",
      "ws_connect",
      "approval_resolution",
      "task_followup",
      "routine_run",
      "watchdog_recovery",
      "learning_event",
      "work_handoff",
      "notification_delivery",
      "client_diagnostic",
      "replay",
      "dreaming",
      "self_evolution",
      "card_action",
      "side_distill",
    ];
    for (const rootKind of requiredRoots) {
      expect(TRACE_ROOT_KINDS.has(rootKind)).toBe(true);
      const carrier = buildTraceCarrier({ traceId: newTraceId(), originSpanId: newSpanId(), rootKind });
      const parsed = parseTraceCarrier({ _trace: carrier });
      expect(parsed.present).toBe(true);
      expect(parsed.valid).toBe(true);
      expect(parsed.carrier?.rootKind).toBe(rootKind);
    }
    expect(TRACE_LINK_RELATIONS.has("derived_from")).toBe(true);
    expect(TRACE_LINK_RELATIONS.has("handoff_from")).toBe(true);

    // Reconciling a `task_followup` carrier in work_attempts succeeds with 0 invalidCarriers!
    const dataDir = makeTempDir("obs-carrier-tf-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const traceStore = new TraceStore({ dataDir });
    cleanups.push(() => { traceStore.close(); db.close(); });

    const workSess = db.createSession({ kind: "work", title: "Followup Carrier Test" });
    const tfTraceId = newTraceId();
    const tfCarrier = buildTraceCarrier({ traceId: tfTraceId, originSpanId: newSpanId(), rootKind: "task_followup" });
    db.createWorkAttempt({
      taskId: workSess.id,
      taskRevision: 1,
      ownerGeneration: 1,
      executorName: "acp",
      briefJson: JSON.stringify({ goal: "check", _trace: tfCarrier }),
    });

    const report = traceStore.reconcileCarriers(db);
    expect(report.invalidCarriers).toBe(0);
    expect(report.orphanedStubs).toBe(1);
    const queries = new TraceQueryService(traceStore);
    const tl = queries.getTimeline(tfTraceId);
    expect(tl?.run.rootKind).toBe("task_followup");
    expect(tl?.run.status).toBe("orphaned");
  });

  test("2. Context-less gateway.streamModel() leaves ZERO zombie running traces (ok, retry+error, abort) & reconcileOrphanedRunningTraces is zero-write when clean", async () => {
    const dataDir = makeTempDir("obs-no-zombies-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const traceStore = new TraceStore({ dataDir, flushIntervalMs: 60_000 });
    const queries = new TraceQueryService(traceStore);
    const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1, researchDailyLimitUsd: 1 });
    cleanups.push(() => { traceStore.close(); db.close(); });

    let mode: "ok" | "fail" | "abort" = "ok";
    const provider: ModelProvider = {
      name: "custom_relay",
      model: "gpt-6.1-terra",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        if (mode === "ok") {
          yield { type: "delta", text: "ok note" };
          yield {
            type: "completed",
            text: "ok note",
            usage: { inputTokens: 200, cachedTokens: 120, outputTokens: 25, estimatedCostUsd: 0.001 },
            finishReason: "stop",
          };
          return;
        }
        if (mode === "fail") {
          req.onRetry?.({
            attempt: 1,
            delayMs: 10,
            status: 503,
            code: "overloaded",
            errorName: "ProviderHttpError",
            providerRequestId: "req_retry_1",
          });
          throw new ProviderHttpError("custom_relay", 502, "bad_gateway", "upstream boom", 0, "req_fail_2");
        }
        yield { type: "delta", text: "partial..." };
        await new Promise((_resolve, reject) => {
          const onAbort = () => {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          };
          if (req.signal?.aborted) {
            onAbort();
            return;
          }
          req.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    const gateway = new KernelGateway({
      db,
      budget,
      provider,
      maxOutputTokensCap: 2048,
      traceSink: traceStore.createKernelTraceSink(),
    });
    const session = db.getOrCreatePrimaryBotSession();

    // (a) Context-less Dreaming success
    mode = "ok";
    for await (const _chunk of gateway.streamModel({
      sessionId: session.id,
      roleSlot: "companion",
      instructions: "dream",
      messages: [{ role: "user", content: "hello", dataClass: "personal" }],
      maxOutputTokens: 100,
      metadata: { cacheLane: "dreaming" },
    })) {
      // consume
    }

    // (b) Context-less SideChat retry + error
    mode = "fail";
    let failed = false;
    try {
      for await (const _chunk of gateway.streamModel({
        sessionId: session.id,
        roleSlot: "companion",
        instructions: "distill",
        messages: [{ role: "user", content: "hi", dataClass: "personal" }],
        maxOutputTokens: 100,
        metadata: { cacheLane: "side_distill" },
      })) {
        // consume
      }
    } catch (err) {
      void err;
      failed = true;
    }
    expect(failed).toBe(true);

    // (c) Context-less abort
    mode = "abort";
    const ac = new AbortController();
    let aborted = false;
    try {
      for await (const chunk of gateway.streamModel({
        sessionId: session.id,
        roleSlot: "companion",
        instructions: "abort test",
        messages: [{ role: "user", content: "stop me", dataClass: "personal" }],
        maxOutputTokens: 100,
        metadata: { cacheLane: "work_distill" },
        signal: ac.signal,
      })) {
        if (chunk.type === "delta") ac.abort();
      }
    } catch (err) {
      void err;
      aborted = true;
    }
    expect(aborted).toBe(true);

    traceStore.flush();
    const runs = queries.findTraces({ limit: 20 });
    expect(runs.length).toBe(3);
    expect(runs.some((r) => r.status === "running")).toBe(false);

    const dreamRun = runs.find((r) => r.rootKind === "dreaming")!;
    expect(dreamRun.status).toBe("ok");
    const dreamTl = queries.getTimeline(dreamRun.traceId)!;
    const dreamModelSpan = dreamTl.spans.find((s) => s.kind === "model")!;
    expect(dreamModelSpan.status).toBe("ok");
    expect((dreamModelSpan.summary.usage as { inputTokens: number }).inputTokens).toBe(200);

    const sideRun = runs.find((r) => r.rootKind === "side_distill")!;
    expect(sideRun.status).toBe("error");
    const sideTl = queries.getTimeline(sideRun.traceId)!;
    expect(sideTl.spans.some((s) => s.kind === "provider_retry")).toBe(true);
    expect(sideTl.spans.find((s) => s.kind === "model")?.status).toBe("error");

    const abortRun = runs.find((r) => r.rootKind === "work_handoff")!;
    expect(abortRun.status).toBe("aborted");

    // Zero-write check for reconcileOrphanedRunningTraces when no orphans exist
    const tdb = traceStore.getReadableDb()!;
    const beforeChanges = tdb.query<{ c: number }, []>("SELECT total_changes() AS c").get()!.c;
    const cleanRec = traceStore.reconcileOrphanedRunningTraces(0);
    expect(cleanRec.markedOrphaned).toBe(0);
    const afterChanges = tdb.query<{ c: number }, []>("SELECT total_changes() AS c").get()!.c;
    expect(afterChanges - beforeChanges).toBe(0);

    // Active in-memory run is NOT marked orphaned, while crashed-process stale run IS marked orphaned!
    const oldStamp = new Date(Date.now() - 20 * 60_000).toISOString();
    const activeRun = traceStore.startRun({ rootKind: "user_turn", startedAt: oldStamp }).traceId;
    traceStore.flush();
    const whileActive = traceStore.reconcileOrphanedRunningTraces(5 * 60_000);
    expect(whileActive.markedOrphaned).toBe(0);

    // Simulate process restart by opening a fresh TraceStore on the same dataDir (activeRun is no longer in-memory!)
    traceStore.close();
    const restartedStore = new TraceStore({ dataDir, flushIntervalMs: 60_000 });
    cleanups.push(() => restartedStore.close());
    const rec = restartedStore.reconcileOrphanedRunningTraces(5 * 60_000);
    expect(rec.markedOrphaned).toBe(1);
    expect(rec.traceIds).toEqual([activeRun]);

    const q2 = new TraceQueryService(restartedStore);
    const orphanTl = q2.getTimeline(activeRun)!;
    expect(orphanTl.run.status).toBe("error");
    expect(orphanTl.spans.some((s) => s.errorCode === "orphaned_running_trace")).toBe(true);

    // Re-running reconciliation produces strictly 0 SQLite writes!
    const rdb2 = restartedStore.getReadableDb()!;
    const cBefore = rdb2.query<{ c: number }, []>("SELECT total_changes() AS c").get()!.c;
    expect(restartedStore.reconcileOrphanedRunningTraces(5 * 60_000).markedOrphaned).toBe(0);
    const cAfter = rdb2.query<{ c: number }, []>("SELECT total_changes() AS c").get()!.c;
    expect(cAfter - cBefore).toBe(0);
  });

  test("3. Full ACP NDJSON frame archival (>64KB / 220 frames) survives 100% valid JSON, redacts secrets, marks _truncated on oversized nested strings, and compacts cleanly above 512KB", () => {
    const dataDir = makeTempDir("obs-acp-ndjson-");
    const liveSecret = "SuperSecretRelayToken99887766";
    const traceStore = new TraceStore({
      dataDir,
      getDynamicSecrets: () => [liveSecret],
      flushIntervalMs: 60_000,
    });
    cleanups.push(() => traceStore.close());

    const { traceId } = traceStore.startRun({ rootKind: "task_followup", taskId: "sess_w_acp" });
    const acpSpanId = traceStore.startSpan({ traceId, kind: "acp_execute", name: "acp.agy", taskId: "sess_w_acp" });
    const recorder = new AcpFrameRecorder({
      traceStore,
      traceId,
      spanId: acpSpanId,
      workSessionId: "sess_w_acp",
      attemptId: "att_ndjson_220",
      agentId: "agy",
      getSecrets: () => [liveSecret],
    });

    recorder.record({ direction: "outbound", rpcId: 1, method: "initialize", payload: { client: "alcor" } });
    recorder.record({
      direction: "inbound",
      rpcId: 2,
      method: "session/load",
      payload: {
        sessionId: "acp_1",
        hugeNested: `${"A".repeat(9_000)} sk-proj-SecretKeyNeverLeak123456 ${liveSecret} https://api.day.app/MyBarkSecretKey99/push`,
      },
    });
    for (let i = 0; i < 200; i += 1) {
      recorder.record({
        direction: "inbound",
        method: "session/update",
        payload: {
          sessionId: "acp_1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: `tc_${i}`,
            name: i === 150 ? "read_file" : `step_tool_${i}`,
            status: i === 150 ? "failed" : "completed",
            rawInput: { detail: `frame_${i}_${"x".repeat(320)}` },
            ...(i === 150 ? { error: "ENOENT: missing_file.ts" } : {}),
          },
        },
      });
    }
    recorder.record({
      direction: "inbound",
      rpcId: 99,
      method: "session/request_permission",
      eventKind: "permission_request",
      payload: { title: "Run tests", toolCall: { name: "run_command" } },
    });
    recorder.record({
      direction: "outbound",
      rpcId: 99,
      method: "permission_response",
      eventKind: "permission_response",
      payload: { decision: "allow_once" },
    });
    recorder.record({
      direction: "inbound",
      eventKind: "stderr",
      payload: { text: `Warning with secret ${liveSecret}` },
    });

    const summary = recorder.finalize({ status: "ok", stopReason: "end_turn", exitCode: 0 });
    expect(summary.framesBlobHash).toBeTruthy();

    const payload = traceStore.readBlobPayload(summary.framesBlobHash!) as { data: { ndjson: string; validLineCount: number } };
    expect(payload).not.toBeNull();
    const ndjson = payload.data.ndjson;

    // Must far exceed old 16KB mid-JSON slicing cap!
    expect(ndjson.length).toBeGreaterThan(64_000);
    // Zero secrets leaked!
    expect(ndjson).not.toContain(liveSecret);
    expect(ndjson).not.toContain("sk-proj-SecretKeyNeverLeak123456");
    expect(ndjson).not.toContain("MyBarkSecretKey99");

    // 100% of archived NDJSON lines MUST be valid parseable JSON!
    const lines = ndjson.split(/\r?\n/).filter((l) => l.trim().length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(205);
    const parsedFrames = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsedFrames.some((f) => f.eventKind === "attempt_start")).toBe(true);
    expect(parsedFrames.some((f) => f.method === "session/request_permission")).toBe(true);
    expect(parsedFrames.some((f) => f.eventKind === "permission_response")).toBe(true);
    expect(parsedFrames.some((f) => f.eventKind === "attempt_finish")).toBe(true);

    // Oversized nested string line carries `_truncated: true` while remaining valid JSON!
    const loadFrame = parsedFrames.find((f) => f.method === "session/load");
    expect(loadFrame).toBeDefined();
    expect((loadFrame!.payload as Record<string, unknown>)._truncated).toBe(true);

    // parseAcpFramesSummary extracts structured digest cleanly
    const digest = parseAcpFramesSummary(ndjson);
    expect(digest.agentId).toBe("agy");
    expect(digest.exitCode).toBe(0);
    expect(digest.toolCount).toBe(200);
    expect(digest.failedToolCount).toBe(1);
    expect(digest.permissionRequests.length).toBe(1);
    expect(digest.permissionRequests[0]!.decision).toBe("allow_once");

    // Direct redactNdjsonLines repairs malformed tail line into valid JSON & flags _truncated on huge nested string
    const directRed = redactNdjsonLines(
      `${JSON.stringify({ ok: true, huge: "Z".repeat(12_000), token: "sk-proj-abc1234567890xyz" })}\n{"broken_partial_line\n`,
      { maxNestedStringChars: 2048 },
    );
    expect(directRed.repairedLineCount).toBe(1);
    const directLines = directRed.value.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(directLines[0]!._truncated).toBe(true);
    expect(directLines[0]!.token).toBe("[REDACTED:KEY]");
    expect(directLines[1]!._rawMalformedLine).toBe(true);

    // Oversized >512KB archive compacts on strict JSON line boundaries
    const giantLines = [
      JSON.stringify({ seq: 1, eventKind: "attempt_start", method: "attempt/start", payload: { ok: true } }),
      ...Array.from({ length: 700 }, (_, i) =>
        JSON.stringify({ seq: i + 2, method: "session/update", payload: { pad: "P".repeat(900) } }),
      ),
      JSON.stringify({ seq: 999, eventKind: "attempt_finish", method: "attempt/finish", payload: { status: "ok" } }),
    ].join("\n") + "\n";
    expect(Buffer.byteLength(giantLines, "utf8")).toBeGreaterThan(MAX_STORED_NDJSON_BYTES);
    const compacted = compactNdjsonForArchive(giantLines, MAX_STORED_NDJSON_BYTES);
    expect(Buffer.byteLength(compacted, "utf8")).toBeLessThanOrEqual(MAX_STORED_NDJSON_BYTES);
    for (const line of compacted.trim().split("\n")) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(compacted).toContain("attempt_start");
    expect(compacted).toContain("attempt_finish");
  });

  test("4. TraceStore indexes, event-driven flush, span coalescing, compacted recordContextManifest (preserving forget cascade), batched findTraces & cleanupExpiredToolSpills", async () => {
    const dataDir = makeTempDir("obs-perf-store-");
    const traceStore = new TraceStore({ dataDir, flushIntervalMs: 60 });
    const queries = new TraceQueryService(traceStore);
    cleanups.push(() => traceStore.close());

    const tdb = traceStore.getReadableDb()!;
    const indexes = tdb.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name);
    for (const reqIdx of [
      "idx_trace_spans_trace_started",
      "idx_trace_spans_kind_started",
      "idx_trace_links_from_trace",
      "idx_trace_links_to_trace",
      "idx_trace_runs_last_at",
      "idx_trace_runs_status_last_at",
      "idx_trace_runs_message",
      "idx_trace_blob_refs_source_id",
    ]) {
      expect(indexes).toContain(reqIdx);
    }

    // Event-driven setTimeout flushes queued writes automatically without any permanent setInterval while idle
    const { traceId: autoTraceId } = traceStore.startRun({ rootKind: "user_turn", sessionId: "sess_auto" });
    const autoSpan = traceStore.startSpan({ traceId: autoTraceId, kind: "tool", name: "tool.fast", sessionId: "sess_auto" });
    traceStore.finishSpan({ spanId: autoSpan, traceId: autoTraceId, status: "ok", summaryPatch: { coalescedCheck: true } });
    traceStore.finishRun(autoTraceId, "ok");
    await Bun.sleep(110);
    expect(traceStore.getHealth().queuedOps).toBe(0);
    const autoTl = queries.getTimeline(autoTraceId)!;
    expect(autoTl.spans[0]!.summary.coalescedCheck).toBe(true);
    expect(autoTl.spans[0]!.status).toBe("ok");

    // Compact recordContextManifest: 60 history messageIds across 4 steps writes minimal trace_blob_refs and deduplicates steps 2..4!
    const { traceId: manTrace } = traceStore.startRun({ rootKind: "user_turn", sessionId: "sess_man", messageId: "msg_user_60" });
    const turnSpan = traceStore.startSpan({ traceId: manTrace, kind: "turn", name: "turn.multi", sessionId: "sess_man", messageId: "msg_asst_60" });
    const historyIds = Array.from({ length: 60 }, (_, i) => `msg_hist_${i + 1}`);
    historyIds[59] = "msg_user_60";

    const makeManifest = (stepIndex: number): ContextManifest => ({
      schemaVersion: 1,
      stepIndex,
      instructions: { contentHash: "instr_hash_1", protocolHash: "proto_1", identityHashes: {}, tokenEstimate: 300 },
      history: {
        windowAnchorMessageId: "msg_hist_1",
        compactionCutoffMessageId: null,
        messageIds: historyIds,
        excludedMessageCount: 0,
        excludedReasons: {},
        itemOrderHash: "order_hash_1",
        currentTurnItemStart: 59,
      },
      memoryCandidates: [
        { id: "wiki_inc_1", source: "cognitive_wiki", kind: "fact", version: 1, contentHash: "h1", decision: "included", reason: "lexical_match", dataClass: "personal" },
        { id: "wiki_sup_1", source: "cognitive_wiki", kind: "fact", version: 1, contentHash: "h2", decision: "suppressed", reason: "low_score", dataClass: "personal" },
      ],
      rules: [
        { id: "rule_app_1", ruleKey: "style", version: 1, contentHash: "r1", decision: "applied", reason: "matched", dataClass: "personal" },
      ],
      dynamicBlocks: [{ name: "acp_roster", contentHash: "b1", tokenEstimate: 100, dataClass: "public", included: true, publicPreview: "agy ready" }],
      tools: [{ name: "runtime_audit_inspect", schemaHash: "t1", effectiveMode: "auto_allow" }],
      tokenEstimate: { instructions: 300, tools: 50, items: 500 + stepIndex * 10, total: 850 + stepIndex * 10 },
      egress: { scope: "full_trust", dataClass: "personal", allowRestricted: false, trustedConversation: true },
      wireInputHash: `wire_step_${stepIndex}`,
    });

    const step1 = traceStore.recordContextManifest({ traceId: manTrace, parentSpanId: turnSpan, sessionId: "sess_man", messageId: "msg_asst_60", manifest: makeManifest(1) });
    const step2 = traceStore.recordContextManifest({ traceId: manTrace, parentSpanId: turnSpan, sessionId: "sess_man", messageId: "msg_asst_60", manifest: makeManifest(2) });
    const step3 = traceStore.recordContextManifest({ traceId: manTrace, parentSpanId: turnSpan, sessionId: "sess_man", messageId: "msg_asst_60", manifest: makeManifest(3) });
    expect(step1.blobHash).toBeTruthy();
    expect(step2.blobHash).toBe(step1.blobHash);
    expect(step3.blobHash).toBe(step1.blobHash);
    traceStore.flush();

    const refCount = tdb.query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM trace_blob_refs WHERE blob_hash = ?").get(step1.blobHash!)!.c;
    // Previously 60+ messages * 3 steps = 190+ rows; now strictly compact (< 15 rows)!
    expect(refCount).toBeLessThan(15);

    // T5 forget cascade on suppressed cognitive doc AND current user message STILL tombstones the compacted manifest blob!
    expect(traceStore.readBlobPayload(step1.blobHash!)).not.toBeNull();
    traceStore.forgetByTombstone({ itemIds: ["wiki_sup_1"], reason: "forget_suppressed_test" });
    expect(traceStore.readBlobPayload(step1.blobHash!)).toBeNull();

    // Batched findTraces query plan uses idx_trace_refs_lookup for ref filtering
    const plan = tdb.query<{ detail: string }, [string]>(
      "EXPLAIN QUERY PLAN SELECT r.* FROM trace_runs r WHERE r.deleted_at IS NULL AND r.trace_id IN (SELECT rf.trace_id FROM trace_refs rf WHERE rf.ref_type = 'message' AND rf.ref_id = ?) ORDER BY r.root_at DESC LIMIT 10",
    ).all("msg_user_60").map((p) => p.detail).join(" ");
    expect(plan).toContain("idx_trace_refs_lookup");

    const found = queries.findTraces({ messageId: "msg_user_60", limit: 10 });
    expect(found.length).toBe(1);
    expect(found[0]!.traceId).toBe(manTrace);
    expect(found[0]!.spanCount).toBeGreaterThanOrEqual(4);

    // cleanupExpiredToolSpills: zero-write when absent, deletes only expired managed spl_* files
    expect(cleanupExpiredToolSpills(dataDir)).toEqual({ scannedFiles: 0, deletedFiles: 0, reclaimedBytes: 0 });
    const spillsDir = path.join(dataDir, "tool_spills");
    fs.mkdirSync(spillsDir, { recursive: true });
    const oldTxt = path.join(spillsDir, "spl_old12345678.txt");
    const oldMeta = path.join(spillsDir, "spl_old12345678.meta.json");
    const freshTxt = path.join(spillsDir, "spl_fresh123456.txt");
    const keepOther = path.join(spillsDir, "README.txt");
    fs.writeFileSync(oldTxt, "old spill", "utf8");
    fs.writeFileSync(oldMeta, "{}", "utf8");
    fs.writeFileSync(freshTxt, "fresh spill", "utf8");
    fs.writeFileSync(keepOther, "unrelated", "utf8");
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
    fs.utimesSync(oldTxt, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(oldMeta, tenDaysAgo, tenDaysAgo);

    const cleanRes = cleanupExpiredToolSpills(dataDir, 7 * 86_400_000);
    expect(cleanRes.scannedFiles).toBe(3);
    expect(cleanRes.deletedFiles).toBe(2);
    expect(cleanRes.reclaimedBytes).toBeGreaterThan(0);
    expect(fs.existsSync(oldTxt)).toBe(false);
    expect(fs.existsSync(oldMeta)).toBe(false);
    expect(fs.existsSync(freshTxt)).toBe(true);
    expect(fs.existsSync(keepOther)).toBe(true);
    // Second run deletes 0 (no-op)
    expect(cleanupExpiredToolSpills(dataDir, 7 * 86_400_000).deletedFiles).toBe(0);
  });

  test("5. Instrumentation: RoutineManager deferred closure, Dreaming, AutoEvolution, InlineCards & SideChat traces", async () => {
    const dataDir = makeTempDir("obs-subsystems-");
    const repoDir = makeTempDir("obs-evo-repo-");
    fs.mkdirSync(path.join(repoDir, "assistant", "src", "agent"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "assistant", "src", "agent", "demo.ts"), "export const x = 1;\n");
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    const app = makeTestApp(dataDir, {
      repoRoot: repoDir,
      provider: new MockModelProvider({ responseBuilder: () => "这是测试回复与旁聊总结。" }),
    });
    const primary = app.db.getOrCreatePrimaryBotSession();

    // 5(a) RoutineManager: does NOT prematurely close routine_run as "ok" before async work settles; records error on paused work!
    let resolveWork!: () => void;
    const deferredCompletion = new Promise<void>((resolve) => { resolveWork = resolve; });
    let spawnedWorkId = "";
    const routineMgr = new RoutineManager({
      dataDir: path.join(dataDir, "routines_sub"),
      db: app.db,
      runtime: app.runtime,
      traceStore: app.traceStore,
      workSessions: {
        spawnWorkSession(params) {
          const ws = app.db.createSession({ kind: "work", title: params.title, dataClass: params.dataClass });
          spawnedWorkId = ws.id;
          return { workSession: ws, completion: deferredCompletion };
        },
      },
    });
    const r = routineMgr.createRoutine({
      title: "延迟结单测试",
      goal: "检查延迟结单",
      enabled: true,
      schedule: { kind: "daily", time: "08:00" },
    });
    await routineMgr.runNow(r.id);
    app.traceStore.flush();
    const routineRunBefore = app.traceQueries.findTraces({ taskId: spawnedWorkId, limit: 5 })[0]!;
    expect(routineRunBefore.rootKind).toBe("routine_run");
    expect(routineRunBefore.status).toBe("running");

    // Now simulate work session pausing with failure -> routine_run finishes as "error" (NOT "ok"!)
    app.db.updateSessionStatus(spawnedWorkId, "paused");
    app.db.createWorkAttempt({ taskId: spawnedWorkId, taskRevision: 1, ownerGeneration: 1, executorName: "acp", briefJson: "{}" });
    resolveWork();
    await Bun.sleep(20);
    app.traceStore.flush();
    const routineTl = app.traceQueries.getTimeline(routineRunBefore.traceId)!;
    expect(routineTl.run.status).toBe("error");
    expect(routineTl.spans.find((s) => s.kind === "routine")?.errorCode).toBe("routine_work_paused");

    // 5(b) DreamingService (`rootKind="dreaming"`) + AutoEvolutionRunner (`rootKind="self_evolution"` linked via `derived_from`)
    const dreamRes = await app.dreamingService.runDream({
      force: true,
      synthesizer: async () => ({
        evolutionProposals: [{
          title: "Improve demo module",
          category: "agent_code_fix",
          summary: "Update demo.ts",
          rationale: "Grounded trace evidence",
          evidenceRefs: [`trace:${routineRunBefore.traceId}`],
          suggestedFiles: ["assistant/src/agent/demo.ts"],
        }],
      }),
    });
    expect(dreamRes.ran).toBe(true);
    expect(dreamRes.report?.traceId).toMatch(/^tr_/);
    const dreamTl = app.traceQueries.getTimeline(dreamRes.report!.traceId!)!;
    expect(dreamTl.run.rootKind).toBe("dreaming");
    expect(dreamTl.run.status).toBe("ok");
    expect(dreamTl.spans.some((s) => s.kind === "dreaming_collect")).toBe(true);
    expect(dreamTl.spans.some((s) => s.kind === "dreaming_synthesis")).toBe(true);
    expect(dreamTl.spans.some((s) => s.kind === "dreaming_proposals")).toBe(true);

    const selfEvo = new SelfEvolutionService({
      dataDir,
      repoRoot: repoDir,
      db: app.db,
      ledger: app.toolGateway.ledger,
      verifyCommandRunner: async () => ({ ok: true, exitCode: 0, output: "pass", durationMs: 1 }),
    });
    const autoEvo = new AutoEvolutionRunner({
      db: app.db,
      selfEvolution: selfEvo,
      dreamingService: app.dreamingService,
      acpCapabilityStore: app.acpCapabilityStore,
      traceStore: app.traceStore,
      selectAgentPair: () => ({ implementerAgentId: "codex", reviewerAgentId: "agy" }),
      implementerRunner: async (_p, wt) => {
        fs.writeFileSync(path.join(wt, "assistant/src/agent/demo.ts"), "export const x = 2;\n");
        git(wt, ["add", "assistant/src/agent/demo.ts"]);
        git(wt, ["commit", "-m", "evo change"]);
        return { ok: true, workSessionId: "ws_imp_1", summary: "done" };
      },
      reviewerRunner: async (proposal) => completedReview(app.db, proposal, "LGTM"),
    });
    const evoRes = await autoEvo.processDreamReport(dreamRes.report!);
    expect(evoRes.processed).toBe(true);
    app.traceStore.flush();
    const evoRuns = app.traceQueries.findTraces({ rootKind: "self_evolution", limit: 5 });
    expect(evoRuns.length).toBe(1);
    expect(evoRuns[0]!.status).toBe("ok");
    const evoTl = app.traceQueries.getTimeline(evoRuns[0]!.traceId)!;
    expect(evoTl.links.incoming.some((l) => l.fromTraceId === dreamRes.report!.traceId && l.relation === "derived_from")).toBe(true);
    expect(evoTl.spans.some((s) => s.name === "evolution.implement")).toBe(true);
    expect(evoTl.spans.some((s) => s.name === "evolution.review")).toBe(true);

    // 5(c) InlineCardsService (`rootKind="card_action"`, linking from card message traceId -> card_action -> followup turn)
    const cardMd = '<card title="选择方案">\n<choice name="plan" options="A|B" />\n<button primary submit action="confirm">确认</button>\n</card>';
    const parentCardTrace = app.traceStore.startRun({ rootKind: "user_turn", sessionId: primary.id }).traceId;
    app.traceStore.finishRun(parentCardTrace, "ok");
    const cardMsg = app.db.insertMessage({
      sessionId: primary.id,
      role: "assistant",
      content: cardMd,
      status: "committed",
      dataClass: "personal",
      metadata: {
        traceId: parentCardTrace,
        cardRecords: initInlineCardRecords("msg_card_src", cardMd),
      },
    });
    const cardRecordsMap = (cardMsg.metadata as { cardRecords: Record<string, { actions?: Array<{ id: string }> }> }).cardRecords;
    const digest = Object.keys(cardRecordsMap)[0]!;
    const actionId = cardRecordsMap[digest]!.actions?.[0]?.id ?? "confirm";
    const cardsSvc = new InlineCardsService(app.db, app.runtime, app.traceStore);
    const submitRes = cardsSvc.submitCardAction({
      sessionId: primary.id,
      messageId: cardMsg.id,
      digest,
      req: { action: { kind: "submit", name: "confirm" }, action_id: actionId, button_text: "确认", form_value: { plan: "A" }, version: 0 },
    });
    expect(submitRes.status).toBe(200);
    if (submitRes.status === 200) {
      await app.runtime.waitForSessionIdle(primary.id);
      app.traceStore.flush();
      const cardRuns = app.traceQueries.findTraces({ rootKind: "card_action", limit: 5 });
      expect(cardRuns.length).toBe(1);
      const cardTl = app.traceQueries.getTimeline(cardRuns[0]!.traceId, { depth: 2 })!;
      expect(cardTl.links.incoming.some((l) => l.fromTraceId === parentCardTrace && l.relation === "task_followup")).toBe(true);
      expect(cardTl.links.outgoing.some((l) => l.toTraceId === submitRes.traceId && l.relation === "task_followup")).toBe(true);
    }

    // 5(d) SideChatManager distillation (`rootKind="side_distill"`, stamps traceId on parent msg, zero zombie running traces)
    const sideMgr = new SideChatManager(app.db, app.runtime, app.memoryStore, app.gateway, app.identity, app.traceStore);
    const side = sideMgr.createSideChat({ parentSessionId: primary.id, topic: "架构评审支线" });
    app.db.insertMessage({ sessionId: side.sessionId, role: "user", content: "讨论观测架构", status: "committed", dataClass: "personal" });
    const distilled = await sideMgr.distillSideChatAuto(side.sessionId, { toMemory: false });
    expect(distilled.status).toBe("distilled");
    app.traceStore.flush();

    const sideDistillRuns = app.traceQueries.findTraces({ rootKind: "side_distill", limit: 5 });
    expect(sideDistillRuns.length).toBe(1);
    expect(sideDistillRuns[0]!.status).toBe("ok");
    const parentMsgs = app.db.listMessages(primary.id);
    const distillMsg = parentMsgs.find((m) => Boolean(m.metadata?.sideChatDistillation));
    expect(distillMsg?.metadata?.traceId).toBe(sideDistillRuns[0]!.traceId);
    expect(app.traceQueries.findTraces({ status: "running", limit: 20 }).length).toBe(0);
  });

  test("6. Alcor 1-call zero-spill self-diagnosis (`diagnose`, `trace` views, `latest`/`previous` aliases, `errors` without errorCode, >200-line audit.jsonl trace lookup)", async () => {
    const dataDir = makeTempDir("obs-self-diagnose-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const traceStore = new TraceStore({ dataDir, flushIntervalMs: 60_000 });
    const queries = new TraceQueryService(traceStore, (lim) => db.listAuditEvents(lim));
    const sideEffectLedger = new SideEffectLedger(db);
    const inspectTool = createRuntimeInspectTools({ db, sideEffectLedger, traceQueries: queries })[0]!;
    cleanups.push(() => { traceStore.close(); db.close(); });

    const primary = db.getOrCreatePrimaryBotSession();
    const nowMs = Date.now();

    // Seed an older user_turn trace (Turn 1) with an audit event buried >250 lines back in audit.jsonl!
    const t1 = traceStore.startRun({ rootKind: "user_turn", sessionId: primary.id, startedAt: new Date(nowMs - 300_000).toISOString() }).traceId;
    const t1Span = traceStore.startSpan({ traceId: t1, kind: "turn", name: "turn.1", sessionId: primary.id });
    traceStore.finishSpan({ spanId: t1Span, traceId: t1, status: "ok" });
    traceStore.finishRun(t1, "ok");
    db.appendAuditEvent({ eventType: "custom.old_trace_event", sessionId: primary.id, actor: "system", traceId: t1, payload: { detail: "buried_260_lines_deep" } });
    for (let i = 0; i < 260; i += 1) {
      db.appendAuditEvent({ eventType: "noise.unrelated", sessionId: primary.id, actor: "system", payload: { i } });
    }

    // Seed Turn 2 (previous turn) with 4 huge context_manifest steps, model token/cache usage, tool call,
    // plus a 3-hop linked chain: t2 -> tWork (ACP 100-frame blob) -> tHandoff -> tNotif (Bark HTTP 400)!
    const t2 = traceStore.startRun({ rootKind: "user_turn", sessionId: primary.id, startedAt: new Date(nowMs - 60_000).toISOString() }).traceId;
    const t2Turn = traceStore.startSpan({ traceId: t2, kind: "turn", name: "turn.2", sessionId: primary.id });
    const hugeManifest: ContextManifest = {
      schemaVersion: 1,
      stepIndex: 1,
      instructions: { contentHash: "ih1", protocolHash: "ph1", identityHashes: {}, tokenEstimate: 1200 },
      history: {
        windowAnchorMessageId: "msg_a",
        compactionCutoffMessageId: null,
        messageIds: Array.from({ length: 40 }, (_, i) => `msg_${i}`),
        excludedMessageCount: 0,
        excludedReasons: {},
        itemOrderHash: "ioh1",
        currentTurnItemStart: 39,
      },
      memoryCandidates: Array.from({ length: 20 }, (_, i) => ({
        id: `wiki_${i}`, source: "cognitive_wiki" as const, kind: "fact", version: 1, contentHash: `ch_${i}`,
        decision: i < 5 ? "included" as const : "suppressed" as const, reason: i < 5 ? "lexical_match" : "low_score", dataClass: "personal" as const,
      })),
      rules: [],
      dynamicBlocks: [{ name: "acp_roster", contentHash: "rb", tokenEstimate: 200, dataClass: "public", included: true, publicPreview: "agy ready, codex ready" }],
      tools: Array.from({ length: 25 }, (_, i) => ({ name: `tool_${i}`, schemaHash: `sh_${i}`, effectiveMode: "auto_allow" })),
      tokenEstimate: { instructions: 1200, tools: 400, items: 3000, total: 4600 },
      egress: { scope: "full_trust", dataClass: "personal", allowRestricted: false, trustedConversation: true },
      wireInputHash: "wh_1",
    };
    for (let step = 1; step <= 4; step += 1) {
      traceStore.recordContextManifest({ traceId: t2, parentSpanId: t2Turn, sessionId: primary.id, messageId: "msg_asst_t2", manifest: { ...hugeManifest, stepIndex: step } });
    }
    const t2Model = traceStore.startSpan({ traceId: t2, parentSpanId: t2Turn, kind: "model", name: "model.custom_relay.gpt-6.3-astra", sessionId: primary.id });
    traceStore.finishSpan({
      spanId: t2Model,
      traceId: t2,
      status: "ok",
      summaryPatch: {
        provider: "custom_relay",
        model: "gpt-6.3-astra",
        cacheLane: "turn",
        stepIndex: 1,
        ttftMs: 420,
        usage: { inputTokens: 10000, cachedTokens: 8000, outputTokens: 250, estimatedCostUsd: 0.01 },
      },
    });
    const t2Tool = traceStore.startSpan({ traceId: t2, parentSpanId: t2Turn, kind: "tool", name: "tool.work_session", sessionId: primary.id, summary: { toolName: "work_session" } });
    traceStore.finishSpan({ spanId: t2Tool, traceId: t2, status: "ok" });
    traceStore.finishSpan({ spanId: t2Turn, traceId: t2, status: "ok" });
    traceStore.finishRun(t2, "ok");

    // Hop 1: ACP work_attempt trace with 80 frames (>25KB)
    const workSess = db.createSession({ kind: "work", title: "ACP 排查任务", parentSessionId: primary.id });
    db.updateSessionTaskSpec(workSess.id, JSON.stringify({ pauseReason: "等待权限审批" }));
    db.updateSessionStatus(workSess.id, "paused");
    sideEffectLedger.createApproval({
      kind: "tool_approval",
      sessionId: workSess.id,
      taskId: workSess.id,
      title: "ACP 执行 git push",
      summary: "等待人工批准",
      details: { acpPermission: true },
      bindingHash: "bh_acp",
    });

    const tWork = traceStore.startRun({ rootKind: "task_followup", sessionId: workSess.id, taskId: workSess.id, startedAt: new Date(nowMs - 50_000).toISOString() }).traceId;
    const acpSpan = traceStore.startSpan({ traceId: tWork, kind: "acp_execute", name: "acp.agy", sessionId: workSess.id, taskId: workSess.id, summary: { agentId: "agy" } });
    const rec = new AcpFrameRecorder({ traceStore, traceId: tWork, spanId: acpSpan, workSessionId: workSess.id, attemptId: "att_diag_1", agentId: "agy" });
    for (let i = 0; i < 80; i += 1) {
      rec.record({ direction: "inbound", method: "session/update", payload: { update: { sessionUpdate: "tool_call", toolCallId: `t_${i}`, name: "shell", status: "completed", pad: "D".repeat(250) } } });
    }
    rec.record({ direction: "inbound", rpcId: 7, method: "session/request_permission", eventKind: "permission_request", payload: { title: "git push", toolCall: { name: "run_command" } } });
    rec.finalize({ status: "paused", exitCode: null });
    traceStore.finishSpan({ spanId: acpSpan, traceId: tWork, status: "ok" });
    traceStore.finishRun(tWork, "ok");
    traceStore.addLink({ fromTraceId: t2, toTraceId: tWork, relation: "task_followup" });

    // Hop 2 -> Hop 3: work_handoff -> notification_delivery (Bark HTTP 400)
    const tHandoff = traceStore.startRun({ rootKind: "work_handoff", sessionId: primary.id, taskId: workSess.id, startedAt: new Date(nowMs - 40_000).toISOString() }).traceId;
    traceStore.finishRun(tHandoff, "ok");
    traceStore.addLink({ fromTraceId: tWork, toTraceId: tHandoff, relation: "handoff_from" });

    const tNotif = traceStore.startRun({ rootKind: "notification_delivery", sessionId: primary.id, startedAt: new Date(nowMs - 30_000).toISOString() }).traceId;
    traceStore.startSpan({
      traceId: tNotif,
      kind: "notification",
      name: "notification.bark_push",
      status: "error",
      endedAt: new Date(nowMs - 29_000).toISOString(),
      errorCode: "notification.bark_failed",
      summary: { httpStatus: 400, errorMessage: "HTTP 400: 未找到对应设备密钥" },
    });
    traceStore.finishRun(tNotif, "error");
    traceStore.addLink({ fromTraceId: tHandoff, toTraceId: tNotif, relation: "notification_for" });
    db.appendAuditEvent({ eventType: "notification.bark_failed", sessionId: primary.id, actor: "system", traceId: tNotif, payload: { reason: "HTTP 400: 未找到对应设备密钥" } });

    // Seed a stuck running trace (>20 min old)
    const tStuck = traceStore.startRun({ rootKind: "user_turn", sessionId: primary.id, startedAt: new Date(nowMs - 25 * 60_000).toISOString() }).traceId;
    traceStore.startSpan({ traceId: tStuck, kind: "model", name: "model.hung", status: "running", startedAt: new Date(nowMs - 25 * 60_000).toISOString() });

    // Seed a turn_trace row to verify enriched `section: "traces"` fields
    db.insertTurnTrace({
      sessionId: primary.id,
      messageId: "msg_asst_t2",
      roleSlot: "companion",
      provider: "custom_relay",
      model: "gpt-6.3-astra",
      identityHashes: {},
      recalledMemoryIds: [],
      queryPreview: "test",
      dataClass: "personal",
      inputTokens: 10000,
      cachedTokens: 8000,
      outputTokens: 250,
      costUsd: 0.01,
      latencyMs: 1200,
      outcomeSignal: "normal",
      metadata: { traceId: t2, spanId: t2Model, ttftMs: 420, finishReason: "stop", retryCount: 0 },
    });

    // Simulate the currently executing diagnostic turn (`tActive`)!
    const tActive = traceStore.startRun({ rootKind: "user_turn", sessionId: primary.id }).traceId;
    const tActiveSpan = traceStore.startSpan({ traceId: tActive, kind: "turn", name: "turn.current_diag", sessionId: primary.id });
    traceStore.flush();

    const diagResult = await runWithTraceContext({ traceId: tActive, spanId: tActiveSpan, rootKind: "user_turn" }, () =>
      inspectTool.execute({ section: "diagnose" }, { sessionId: primary.id, idempotencyKey: "diag_1" }),
    );
    const diagJson = JSON.stringify(diagResult.output);
    // MUST stay strictly < 4.5KB (ZERO spill!)
    expect(diagJson.length).toBeLessThan(4_500);

    const diag = (diagResult.output as { diagnosis: Record<string, unknown> }).diagnosis;
    const recentRuns = diag.recentRuns as Array<Record<string, unknown>>;
    // Must auto-exclude current active diagnostic trace!
    expect(recentRuns.some((r) => r.traceId === tActive)).toBe(false);
    const t2Brief = recentRuns.find((r) => r.traceId === t2)!;
    expect(t2Brief).toBeDefined();
    expect(t2Brief.model).toBe("gpt-6.3-astra");
    expect(t2Brief.inputTokens).toBe(10000);
    expect(t2Brief.cachedTokens).toBe(8000);
    expect(t2Brief.cacheHitPct).toBe(80);
    expect(t2Brief.outputTokens).toBe(250);
    // 3-hop linkedTraces reaches tNotif at depth 3!
    const linked = t2Brief.linkedTraces as Array<{ depth: number; traceId: string }>;
    expect(linked.some((l) => l.traceId === tWork && l.depth === 1)).toBe(true);
    expect(linked.some((l) => l.traceId === tHandoff && l.depth === 2)).toBe(true);
    expect(linked.some((l) => l.traceId === tNotif && l.depth === 3)).toBe(true);

    // Unified errors from trace.sqlite + stuck_running + audit.jsonl
    const errs = diag.recentErrors as Array<{ source: string; traceId: string | null; code: string }>;
    expect(errs.some((e) => e.source === "trace" && e.traceId === tNotif)).toBe(true);
    expect(errs.some((e) => e.source === "stuck_running" && e.traceId === tStuck)).toBe(true);

    // Active/waiting work + pending approvals + structured likelyCauses
    expect((diag.activeOrWaitingWork as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect((diag.pendingApprovals as unknown[]).length).toBeGreaterThanOrEqual(1);
    const causes = diag.likelyCauses as Array<{ category: string }>;
    expect(causes.some((c) => c.category === "config_error")).toBe(true);
    expect(causes.some((c) => c.category === "expected_human_wait")).toBe(true);
    expect(causes.some((c) => c.category === "runtime_bug")).toBe(true);

    // Aliases: traceId: "previous" and "latest" inside active trace BOTH skip `tActive` and resolve to `t2`!
    const prevTraceRes = await runWithTraceContext({ traceId: tActive, spanId: tActiveSpan, rootKind: "user_turn" }, () =>
      inspectTool.execute({ section: "trace", traceId: "previous", includePayload: true }, { sessionId: primary.id, idempotencyKey: "prev_1" }),
    );
    expect(JSON.stringify(prevTraceRes.output).length).toBeLessThan(4_500);
    const prevOut = prevTraceRes.output as { resolvedAlias?: { resolvedTraceId: string }; traceTimeline?: { run: { traceId: string }; view: string } };
    expect(prevOut.resolvedAlias?.resolvedTraceId).toBe(t2);
    expect(prevOut.traceTimeline?.run.traceId).toBe(t2);
    expect(prevOut.traceTimeline?.view).toBe("summary");

    // Views: context_diff and acp_summary stay < 4.5KB; raw returns full blobs!
    const ctxDiffRes = await inspectTool.execute({ section: "trace", traceId: t2, view: "context_diff" }, { sessionId: primary.id, idempotencyKey: "cd_1" });
    expect(JSON.stringify(ctxDiffRes.output).length).toBeLessThan(4_500);
    expect((ctxDiffRes.output as { traceTimeline: { view: string } }).traceTimeline.view).toBe("context_diff");

    const acpViewRes = await inspectTool.execute({ section: "trace", traceId: tWork, view: "acp_summary" }, { sessionId: primary.id, idempotencyKey: "acp_1" });
    expect(JSON.stringify(acpViewRes.output).length).toBeLessThan(4_500);
    const acpSummaryObj = (acpViewRes.output as { traceTimeline: { acpSummary: { agentId: string; toolCount: number; waitReason: string } } }).traceTimeline.acpSummary;
    expect(acpSummaryObj.agentId).toBe("agy");
    expect(acpSummaryObj.toolCount).toBe(80);
    expect(acpSummaryObj.waitReason).toBe("awaiting_human_permission");

    const rawViewRes = await inspectTool.execute({ section: "trace", traceId: tWork, view: "raw" }, { sessionId: primary.id, idempotencyKey: "raw_1" });
    expect(JSON.stringify(rawViewRes.output).length).toBeGreaterThan(15_000);

    // `section: "errors"` works with NO `errorCode` filter!
    const errSectionRes = await inspectTool.execute({ section: "errors" }, { sessionId: primary.id, idempotencyKey: "err_1" });
    const errSection = errSectionRes.output as { recentErrorSpans: unknown[]; stuckRunningTraces: unknown[]; recentAuditErrors: unknown[] };
    expect(errSection.recentErrorSpans.length).toBeGreaterThanOrEqual(1);
    expect(errSection.stuckRunningTraces.length).toBeGreaterThanOrEqual(1);
    expect(errSection.recentAuditErrors.length).toBeGreaterThanOrEqual(1);

    // `audit.jsonl` traceId lookup finds t1's event buried >260 lines back!
    const oldAuditRes = await inspectTool.execute({ section: "audit", traceId: t1 }, { sessionId: primary.id, idempotencyKey: "aud_1" });
    const oldAudits = (oldAuditRes.output as { auditEvents: Array<{ eventType: string; traceId: string }> }).auditEvents;
    expect(oldAudits.some((e) => e.eventType === "custom.old_trace_event" && e.traceId === t1)).toBe(true);

    // `section: "traces"` exposes token/cache/traceId fields!
    const tracesRes = await inspectTool.execute({ section: "traces", sessionId: primary.id }, { sessionId: primary.id, idempotencyKey: "tr_1" });
    const turnTraceRow = (tracesRes.output as { turnTraces: Array<Record<string, unknown>> }).turnTraces[0]!;
    expect(turnTraceRow.traceId).toBe(t2);
    expect(turnTraceRow.inputTokens).toBe(10000);
    expect(turnTraceRow.cachedTokens).toBe(8000);
    expect(turnTraceRow.cacheHitPct).toBe(80);
    expect(turnTraceRow.ttftMs).toBe(420);
  });

  test("7. Dreaming pain-point classifier separates config/credential errors, approval waits, provider transients, cache issues & genuine runtime bugs without misrouting to turn_loop.ts", async () => {
    const dataDir = makeTempDir("obs-dream-classify-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const vault = new MarkdownVault(dataDir);
    const cognitiveIndex = new CognitiveIndex(db, vault);
    const feedbackLedger = new FeedbackLedger(db);
    const traceStore = new TraceStore({ dataDir, flushIntervalMs: 60_000 });
    const traceQueries = new TraceQueryService(traceStore, (lim) => db.listAuditEvents(lim));
    const isolatedEnv: NodeJS.ProcessEnv = { HOME: dataDir, PATH: "/usr/bin:/bin" };
    const acpExecutor = new AcpExecutor({ agentId: "codex", mode: "default", worktreeIsolation: false, env: isolatedEnv });
    const executorRouter = new WorkExecutorRouter(db, makeStubExecutor(), acpExecutor);
    const acpCapabilityStore = new AcpCapabilityStore(db, executorRouter, feedbackLedger, traceStore, cognitiveIndex);
    cleanups.push(() => { traceStore.close(); db.close(); });

    const nowMs = Date.now();
    const recentIso = (offsetMs: number) => new Date(nowMs - offsetMs).toISOString();

    // 1) 7 Bark HTTP 400 invalid device key config errors
    for (let i = 0; i < 7; i += 1) {
      const tid = traceStore.startRun({ rootKind: "notification_delivery", startedAt: recentIso(60_000 + i * 1000) }).traceId;
      traceStore.startSpan({
        traceId: tid,
        kind: "notification",
        name: "notification.bark_push",
        status: "error",
        startedAt: recentIso(60_000 + i * 1000),
        endedAt: recentIso(59_500 + i * 1000),
        errorCode: "notification.bark_failed",
        summary: { httpStatus: 400, errorMessage: "HTTP 400: failed to get device token (未找到对应设备密钥)" },
      });
      traceStore.finishRun(tid, "error", recentIso(59_500 + i * 1000));
    }

    // 2) 220s ACP task that waited 200s on human approval (active = 20s -> expected_human_wait!)
    const acpWaitTrace = traceStore.startRun({ rootKind: "task_followup", taskId: "ws_wait_1", startedAt: recentIso(250_000) }).traceId;
    traceStore.startSpan({
      traceId: acpWaitTrace,
      kind: "acp_execute",
      name: "acp.agy",
      status: "ok",
      startedAt: recentIso(250_000),
      endedAt: recentIso(30_000),
      summary: { agentId: "agy", permissionRequestCount: 2 },
    });
    traceStore.startSpan({
      traceId: acpWaitTrace,
      kind: "approval_created",
      name: "approval.created.tool_approval",
      status: "ok",
      startedAt: recentIso(240_000),
      endedAt: recentIso(240_000),
    });
    traceStore.startSpan({
      traceId: acpWaitTrace,
      kind: "approval_resolved",
      name: "approval.resolved.approved",
      status: "ok",
      startedAt: recentIso(40_000),
      endedAt: recentIso(40_000),
      summary: { approvalWaitMs: 200_000 },
    });
    traceStore.finishRun(acpWaitTrace, "ok", recentIso(30_000));

    // 3) Provider transient HTTP 503 retry
    const retryTrace = traceStore.startRun({ rootKind: "user_turn", startedAt: recentIso(90_000) }).traceId;
    traceStore.startSpan({
      traceId: retryTrace,
      kind: "provider_retry",
      name: "provider.retry.1",
      status: "error",
      startedAt: recentIso(90_000),
      endedAt: recentIso(89_000),
      errorCode: "http_503",
      summary: { httpStatus: 503, errorMessage: "overloaded_error" },
    });
    traceStore.finishRun(retryTrace, "ok", recentIso(88_000));

    // 4) Sustained 0% prompt cache hit rate across 5 non-mock calls
    for (let i = 0; i < 5; i += 1) {
      const tid = traceStore.startRun({ rootKind: "learning_event", startedAt: recentIso(120_000 + i * 2000) }).traceId;
      traceStore.startSpan({
        traceId: tid,
        kind: "model",
        name: "model.custom_relay.gpt-6.3-astra",
        status: "ok",
        startedAt: recentIso(120_000 + i * 2000),
        endedAt: recentIso(119_500 + i * 2000),
        summary: {
          isMock: false,
          cacheLane: "learning_extract",
          usage: { inputTokens: 3000, cachedTokens: 0, outputTokens: 100, estimatedCostUsd: 0.005 },
        },
      });
      traceStore.finishRun(tid, "ok", recentIso(119_500 + i * 2000));
    }

    // 5) Genuine runtime bugs: browser_act tool failure + 45-minute stuck running trace
    const bugTrace = traceStore.startRun({ rootKind: "user_turn", startedAt: recentIso(50_000) }).traceId;
    traceStore.startSpan({
      traceId: bugTrace,
      kind: "tool",
      name: "tool.browser_act",
      status: "error",
      startedAt: recentIso(50_000),
      endedAt: recentIso(49_000),
      errorCode: "E_BROWSER_SELECTOR_CRASH",
      summary: { toolName: "browser_act", errorMessage: "DOM handle detached" },
    });
    traceStore.finishRun(bugTrace, "error", recentIso(49_000));

    const stuckTrace = traceStore.startRun({ rootKind: "user_turn", startedAt: recentIso(45 * 60_000) }).traceId;
    traceStore.startSpan({
      traceId: stuckTrace,
      kind: "model",
      name: "model.stuck",
      status: "running",
      startedAt: recentIso(45 * 60_000),
    });
    traceStore.flush();

    const dreaming = new DreamingService({
      dataDir,
      db,
      cognitiveIndex,
      feedbackLedger,
      acpCapabilityStore,
      traceQueries,
      traceStore,
      repoRoot: dataDir,
    });

    const result = await dreaming.runDream({ force: true, now: new Date(nowMs) });
    expect(result.ran).toBe(true);
    const report = result.report!;

    const barkPain = report.tracePainPoints.find((p) => p.errorCode === "notification.bark_failed");
    expect(barkPain?.classification).toBe("config_or_credential_error");

    const waitPain = report.tracePainPoints.find((p) => p.traceIds.includes(acpWaitTrace));
    expect(waitPain?.classification).toBe("expected_human_wait");
    expect(report.tracePainPoints.some((p) => p.errorCode === "slow_trace" && p.traceIds.includes(acpWaitTrace))).toBe(false);

    const transientPain = report.tracePainPoints.find((p) => p.errorCode === "http_503");
    expect(transientPain?.classification).toBe("provider_transient_error");

    const cachePain = report.tracePainPoints.find((p) => p.errorCode === "low_prompt_cache_hit_rate");
    expect(cachePain?.classification).toBe("cache_efficiency_issue");

    const browserPain = report.tracePainPoints.find((p) => p.errorCode === "E_BROWSER_SELECTOR_CRASH");
    expect(browserPain?.classification).toBe("runtime_bug");

    const stuckPain = report.tracePainPoints.find((p) => p.errorCode === "stuck_running_trace");
    expect(stuckPain?.classification).toBe("runtime_bug");
    expect(stuckPain?.traceIds).toContain(stuckTrace);

    // Proposal routing checks: NEVER emit agent_code_fix for Bark config errors, approval waits, or provider transients!
    const codeFixProposals = report.evolutionProposals.filter((p) => p.category === "agent_code_fix");
    expect(codeFixProposals.some((p) => p.title.includes("bark") || p.evidenceRefs.some((r) => r.includes(acpWaitTrace)))).toBe(false);
    expect(codeFixProposals.some((p) => p.title.includes("http_503"))).toBe(false);

    // Browser bug routes to browser_tools.ts, stuck running routes to trace_store.ts (NOT blindly turn_loop.ts!)
    const browserProp = codeFixProposals.find((p) => p.title.includes("E_BROWSER_SELECTOR_CRASH"))!;
    expect(browserProp).toBeDefined();
    expect(browserProp.suggestedFiles).toContain("assistant/src/agent/tools/browser_tools.ts");
    expect(browserProp.suggestedFiles).not.toContain("assistant/src/agent/core/turn_loop.ts");

    const stuckProp = codeFixProposals.find((p) => p.title.includes("stuck_running_trace"))!;
    expect(stuckProp).toBeDefined();
    expect(stuckProp.suggestedFiles).toContain("assistant/src/agent/observability/trace_store.ts");
    expect(stuckProp.suggestedFiles).not.toContain("assistant/src/agent/core/turn_loop.ts");

    // Cache issue routes to memory_or_prompt, NOT agent_code_fix on turn_loop.ts!
    const cacheProp = report.evolutionProposals.find((p) => p.title.includes("Prompt Cache"))!;
    expect(cacheProp).toBeDefined();
    expect(cacheProp.category).toBe("memory_or_prompt");
    expect(cacheProp.suggestedFiles).not.toContain("assistant/src/agent/core/turn_loop.ts");

    // Config issue surfaced in notes + notice for user!
    expect(report.notes.some((n) => n.includes("配置/凭证异常"))).toBe(true);
    expect(report.oneLineNotice).toContain("配置/凭证异常");
  });

  test("8. P1-2 diagnose returns 6-8 recent runs within <4.2KB budget AND surfaces real tool/ACP error messages (summary.errorText + correlated approvals_executions.error_text)", async () => {
    const dataDir = makeTempDir("obs-p1-2-diagnose-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const sideEffectLedger = new SideEffectLedger(db);
    const traceStore = new TraceStore({ dataDir, flushIntervalMs: 60_000 });
    const traceQueries = new TraceQueryService(traceStore, (lim) => db.listAuditEvents(lim));
    const inspectTool = createRuntimeInspectTools({ db, sideEffectLedger, traceQueries })[0]!;
    cleanups.push(() => { traceStore.close(); db.close(); });

    const primary = db.getOrCreatePrimaryBotSession();
    const nowMs = Date.now();

    // Seed 8 recent user_turn runs (simulating multi-turn 5A..6D history)
    const runIds: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const started = new Date(nowMs - (10 - i) * 60_000).toISOString();
      const ended = new Date(nowMs - (10 - i) * 60_000 + 2_500).toISOString();
      const tid = traceStore.startRun({ rootKind: "user_turn", sessionId: primary.id, startedAt: started }).traceId;
      runIds.push(tid);
      traceStore.startSpan({
        traceId: tid,
        kind: "model",
        name: "model.custom_relay.gpt-6.3-astra",
        status: "ok",
        startedAt: started,
        endedAt: ended,
        sessionId: primary.id,
        summary: {
          model: "gpt-6.3-astra",
          provider: "custom_relay",
          cacheLane: "turn",
          usage: { inputTokens: 8000 + i * 200, cachedTokens: 6400 + i * 150, outputTokens: 120, estimatedCostUsd: 0.005 },
        },
      });
      if (i === 5) {
        // Real tool_executor shape: errorCode="tool.failed", errorText in summary (no `errorMessage` key)
        traceStore.startSpan({
          traceId: tid,
          kind: "tool",
          name: "tool.browser_read",
          status: "error",
          startedAt: started,
          endedAt: ended,
          sessionId: primary.id,
          errorCode: "tool.failed",
          errorClass: "ToolExecutionStatus",
          summary: {
            toolName: "browser_read",
            status: "failed",
            errorText: "EGO_PAGE_UNRESPONSIVE: page timed out after 15000ms",
          },
        });
      }
      if (i === 6) {
        // Span with NO inline errorText in summary -> MUST correlate from approvals_executions.error_text via executionId!
        const ex = sideEffectLedger.createExecution({
          sessionId: primary.id,
          toolName: "browser_read",
          args: { action: "navigate", url: "https://example.com" },
          argsHash: "h_br_corr",
          permissionMode: "auto_allow",
          status: "pending",
          sideEffect: false,
          dataClass: "personal",
        });
        sideEffectLedger.transitionExecution(ex.id, "failed", {
          errorText: "EGO_PAGE_UNRESPONSIVE: correlated execution proxy reset",
          executionState: "failed",
        });
        traceStore.startSpan({
          traceId: tid,
          kind: "tool",
          name: "tool.browser_read",
          status: "error",
          startedAt: started,
          endedAt: ended,
          sessionId: primary.id,
          errorCode: "tool.failed",
          errorClass: "ToolExecutionStatus",
          summary: {
            toolName: "browser_read",
            executionId: ex.id,
            status: "failed",
          },
        });
      }
      traceStore.finishRun(tid, i === 5 || i === 6 ? "error" : "ok", ended);
    }
    traceStore.flush();

    // 1. `diagnose` with limit=30 returns 6-8 recent runs strictly under 4.2 KB and surfaces real error messages!
    const diagRes = await inspectTool.execute({ section: "diagnose", limit: 30 }, { sessionId: primary.id, idempotencyKey: "p1_2_diag" });
    const diagJson = JSON.stringify(diagRes.output);
    expect(diagJson.length).toBeLessThan(4_200);

    const diag = (diagRes.output as { diagnosis: { recentRuns: Array<{ traceId: string }>; recentErrors: Array<{ traceId: string | null; code: string; message: string }> } }).diagnosis;
    expect(diag.recentRuns.length).toBeGreaterThanOrEqual(6);
    expect(diag.recentRuns.length).toBeLessThanOrEqual(8);
    expect(diag.recentRuns.some((r) => r.traceId === runIds[5])).toBe(true);
    expect(diag.recentRuns.some((r) => r.traceId === runIds[6])).toBe(true);

    const errFromSummary = diag.recentErrors.find((e) => e.traceId === runIds[5]);
    expect(errFromSummary?.message).toContain("EGO_PAGE_UNRESPONSIVE: page timed out");
    const errFromCorrelatedExec = diag.recentErrors.find((e) => e.traceId === runIds[6]);
    expect(errFromCorrelatedExec?.message).toContain("EGO_PAGE_UNRESPONSIVE: correlated execution proxy reset");

    // 2. `errors` section populates both `errorMessage` and `message` (never null!) on `tool.browser_read`
    const errsRes = await inspectTool.execute({ section: "errors", limit: 20 }, { sessionId: primary.id, idempotencyKey: "p1_2_errs" });
    const errorSpans = (errsRes.output as { recentErrorSpans: Array<{ traceId: string; name: string; errorCode: string | null; errorMessage: string | null; message: string | null }> }).recentErrorSpans;
    const sp5 = errorSpans.find((s) => s.traceId === runIds[5]);
    const sp6 = errorSpans.find((s) => s.traceId === runIds[6]);
    expect(sp5?.errorMessage).toContain("EGO_PAGE_UNRESPONSIVE: page timed out");
    expect(sp5?.message).toBe(sp5?.errorMessage);
    expect(sp6?.errorMessage).toContain("EGO_PAGE_UNRESPONSIVE: correlated execution proxy reset");
    expect(sp6?.message).toBe(sp6?.errorMessage);
  });

  test("10. Process restart / SIGTERM lifecycle audit & startup recovery surface clearly in diagnose, errors, and work_distill", async () => {
    const dataDir = makeTempDir("obs-process-restart-");
    const app1 = makeTestApp(dataDir);
    const primary = app1.db.getOrCreatePrimaryBotSession();
    const work = app1.db.createSession({
      kind: "work",
      title: "验证重启中断可观测性",
      taskSpecJson: JSON.stringify({ goal: "测试进程重启可观测性", parentSessionId: primary.id }),
    });
    const prevTraceId = newTraceId();
    const prevSpanId = newSpanId();
    const attempt = app1.db.createWorkAttempt({
      taskId: work.id,
      taskRevision: 1,
      ownerGeneration: 1,
      executorName: "acp_orchestrator",
      briefJson: JSON.stringify({
        goal: "测试进程重启可观测性",
        _trace: buildTraceCarrier({ traceId: prevTraceId, originSpanId: prevSpanId, rootKind: "user_turn" }),
      }),
    });
    // Simulate quiesce marking the attempt superseded with empty errorText right as SIGTERM arrives
    app1.db.updateWorkAttempt(attempt.id, { status: "superseded", finishedAt: new Date().toISOString() });

    await app1.shutdownGracefully(500, "signal:SIGTERM");

    // Reopen backend (triggers runStartupRecovery + pauseOrphan(id, true))
    const app2 = makeTestApp(dataDir);
    expect(app2.recoveryReport.pausedWorkSessions).toBe(1);
    expect(app2.recoveryReport.pausedWorkSessionIds).toContain(work.id);
    app2.traceStore.flush();

    const audits = app2.db.listAuditEvents(50);
    const shutdownEv = audits.find((e) => e.eventType === "runtime.shutdown");
    expect(shutdownEv).toBeDefined();
    expect(shutdownEv?.payload.signal).toBe("SIGTERM");
    expect(shutdownEv?.payload.activeWorkSessionIds).toEqual([work.id]);

    const perWorkPauseEv = audits.find((e) => e.eventType === "recovery.work_session_paused" && e.sessionId === work.id);
    expect(perWorkPauseEv).toBeDefined();
    expect(perWorkPauseEv?.payload.reason).toBe("process_restart");

    const aggPauseEv = audits.find((e) => e.eventType === "recovery.work_sessions_paused");
    expect(aggPauseEv).toBeDefined();
    expect(aggPauseEv?.payload.workSessionIds).toEqual([work.id]);

    const pausedWork = app2.db.getSession(work.id)!;
    expect(pausedWork.status).toBe("paused");
    expect(JSON.parse(pausedWork.taskSpecJson ?? "{}").pauseReason).toContain("后端进程重启");
    expect(app2.db.getWorkAttempt(attempt.id)?.errorText).toContain("后端进程重启");

    // Even after resuming clears spec.pauseReason, diagnose + errors + work_distill MUST still explain the restart!
    const resumedSpec = JSON.parse(pausedWork.taskSpecJson ?? "{}") as Record<string, unknown>;
    delete resumedSpec.pauseReason;
    app2.db.updateSessionTaskSpec(work.id, JSON.stringify(resumedSpec));
    app2.db.updateSessionStatus(work.id, "active");

    const inspectTool = createRuntimeInspectTools({
      db: app2.db,
      sideEffectLedger: app2.toolGateway.ledger,
      traceQueries: app2.traceQueries,
    })[0]!;

    const diagRes = await inspectTool.execute({ section: "diagnose" }, { sessionId: primary.id, idempotencyKey: "restart_diag" });
    const diag = (diagRes.output as {
      diagnosis: {
        recentErrors: Array<{ source: string; code: string; message: string }>;
        likelyCauses: Array<{ category: string; summary: string }>;
      };
    }).diagnosis;

    expect(diag.recentErrors.some((e) => e.code === "runtime.shutdown" && e.message.includes("SIGTERM") && e.message.includes(work.id))).toBe(true);
    expect(diag.recentErrors.some((e) => e.code === "recovery.work_sessions_paused" && e.message.includes(work.id))).toBe(true);
    // Per-session duplicate is collapsed when the matching aggregate restart pause is already surfaced.
    expect(diag.recentErrors.some((e) => e.code === "recovery.work_session_paused")).toBe(false);
    expect(diag.likelyCauses.some((c) => c.category === "process_restart" && c.summary.includes("重启"))).toBe(true);

    const errsRes = await inspectTool.execute({ section: "errors", limit: 20 }, { sessionId: primary.id, idempotencyKey: "restart_errs" });
    const auditErrs = (errsRes.output as { recentAuditErrors: Array<{ eventType: string }> }).recentAuditErrors;
    expect(auditErrs.some((e) => e.eventType === "runtime.shutdown")).toBe(true);
    expect(auditErrs.some((e) => e.eventType === "recovery.work_sessions_paused")).toBe(true);

    const distilled = await app2.workDistillation.distill({
      workSessionId: work.id,
      callerSessionId: primary.id,
      focusQuestion: "刚才为什么中断暂停了？",
    });
    expect(distilled.pitfallsAndFixes.some((p) => p.includes("后端进程重启"))).toBe(true);
    const recoveryTraces = app2.traceQueries.findTraces({ taskId: work.id, limit: 5 });
    expect(recoveryTraces.some((t) => t.rootKind === "watchdog_recovery")).toBe(true);

    // Quiet planned shutdown (no signal, 0 active work sessions) MUST NOT pollute diagnose errors or likelyCauses.
    const quietDir = makeTempDir("obs-quiet-shutdown-");
    const quietApp1 = makeTestApp(quietDir);
    await quietApp1.shutdownGracefully(500);
    const quietApp2 = makeTestApp(quietDir);
    const quietInspect = createRuntimeInspectTools({
      db: quietApp2.db,
      sideEffectLedger: quietApp2.toolGateway.ledger,
      traceQueries: quietApp2.traceQueries,
    })[0]!;
    const quietDiag = (await quietInspect.execute({ section: "diagnose" }, { sessionId: quietApp2.db.getOrCreatePrimaryBotSession().id, idempotencyKey: "quiet_diag" })).output as {
      diagnosis: { recentErrors: Array<{ code: string }>; likelyCauses: Array<{ category: string }> };
    };
    expect(quietDiag.diagnosis.recentErrors.some((e) => e.code === "runtime.shutdown")).toBe(false);
    expect(quietDiag.diagnosis.likelyCauses.some((c) => c.category === "process_restart")).toBe(false);
  });
});
