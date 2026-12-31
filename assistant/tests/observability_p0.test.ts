import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildTraceCarrier, newSpanId, newTraceId } from "../src/agent/observability/trace_context.ts";
import { redactSecretString, redactUnknown } from "../src/agent/observability/redaction.ts";
import { TraceQueryService } from "../src/agent/observability/trace_queries.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import { ProviderHttpError } from "../src/agent/providers/http_retry.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";

const migrationsDir = path.resolve(import.meta.dir, "../migrations");
const assistantDir = path.resolve(import.meta.dir, "..");

function makeTempDir(prefix = "alcor-obs-p0-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestApp(tmpDir: string, overrides: Parameters<typeof bootstrapAssistant>[1] = {}) {
  const cfg = loadConfig(["--data-dir", tmpDir, "--port", "0", "--provider", "mock"], {});
  return bootstrapAssistant(cfg, {
    secretStore: new LocalFileSecretStore(tmpDir),
    disableBackgroundTimers: true,
    ...overrides,
  });
}

describe("Observability P0: End-to-End Traceability, Sidecar Isolation, Redaction & Fingerprints", () => {
  test("wire capture accepts legacy configuration and prefers Alcor even for the default mode", () => {
    for (const [env, expected] of [
      [{ MORI_TRACE_CAPTURE_WIRE: "24h" }, "24h"],
      [{ ALCOR_TRACE_CAPTURE_WIRE: "off", MORI_TRACE_CAPTURE_WIRE: "24h" }, "off"],
      [{ ALCOR_TRACE_CAPTURE_WIRE: "errors_only", MORI_TRACE_CAPTURE_WIRE: "off" }, "errors_only"],
    ] as const) {
      const tmpDir = makeTempDir();
      const app = bootstrapAssistant(loadConfig(["--data-dir", tmpDir, "--provider", "mock"], {}), {
        env, disableHttpServer: true, disableBackgroundTimers: true,
      });
      try {
        expect(app.traceStore.getDebugWireCaptureMode()).toBe(expected);
      } finally {
        app.shutdown();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("1. End-to-end turn trace, untrusted X-Trace-Id rejection, message metadata, timeline API & runtime_audit_inspect", async () => {
    const tmpDir = makeTempDir();
    const app = makeTestApp(tmpDir, {
      provider: new MockModelProvider({ responseBuilder: () => "已收到你的测试消息。" }),
    });
    try {
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      // Main DB must stay strictly at 14 tables (12 SoT + 2 derived); trace.sqlite lives in sidecar dir.
      expect(app.db.getTableNames().some((t) => t.startsWith("trace_") || t === "runtime_fingerprints")).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, "trace", "trace.sqlite"))).toBe(true);

      const forgedTraceId = "tr_forged_by_untrusted_client_1234";
      const res = await fetch(`${app.server.url}/api/sessions/${mainSession.id}/messages?sync=true`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Trace-Id": forgedTraceId,
          "X-Client-Request-Id": "cli_req_001",
          "X-Alcor-Device-Id": "mac_test_1",
          "X-Alcor-Platform": "macos",
        },
        body: JSON.stringify({ content: "帮我检查一下全链路追踪" }),
      });
      expect(res.status).toBe(200);
      const traceId = res.headers.get("X-Trace-Id") ?? "";
      expect(traceId).toMatch(/^tr_/);
      expect(traceId).not.toBe(forgedTraceId);
      expect(res.headers.get("X-Alcor-Trace-Id")).toBe(traceId);

      const body = (await res.json()) as {
        traceId: string;
        userMessage: { id: string; metadata: Record<string, unknown> };
        assistantMessage: { id: string; metadata: Record<string, unknown> };
      };
      expect(body.traceId).toBe(traceId);
      expect(body.userMessage.metadata.traceId).toBe(traceId);
      expect(body.assistantMessage.metadata.traceId).toBe(traceId);

      // Lookup by messageId
      const byMsgRes = await fetch(`${app.server.url}/api/traces/by-message/${body.assistantMessage.id}`);
      expect(byMsgRes.status).toBe(200);
      const byMsg = (await byMsgRes.json()) as { traces: Array<{ traceId: string; clientRequestId: string | null }> };
      expect(byMsg.traces.some((t) => t.traceId === traceId && t.clientRequestId === "cli_req_001")).toBe(true);

      // Full timeline API
      const tlRes = await fetch(`${app.server.url}/api/traces/${traceId}/timeline`);
      expect(tlRes.status).toBe(200);
      const tl = (await tlRes.json()) as {
        run: { traceId: string; status: string; fingerprintId: string | null };
        fingerprint: { fingerprintId: string; gitSha: string } | null;
        spans: Array<{ kind: string; eventSeq: number; status: string }>;
        auditEvents: Array<{ eventType: string; traceId?: string }>;
      };
      expect(tl.run.traceId).toBe(traceId);
      expect(tl.run.status).toBe("ok");
      expect(tl.fingerprint?.fingerprintId ?? null).toBe(tl.run.fingerprintId);
      expect(tl.spans.map((s) => s.kind)).toContain("turn");
      expect(tl.spans.map((s) => s.kind)).toContain("model");
      // Monotonic trace-local eventSeq ordering
      for (let i = 1; i < tl.spans.length; i += 1) {
        expect(tl.spans[i]!.eventSeq).toBeGreaterThan(tl.spans[i - 1]!.eventSeq);
      }
      expect(tl.auditEvents.some((e) => e.eventType === "gateway.model_completed" && e.traceId === traceId)).toBe(true);

      // Upgraded runtime_audit_inspect tool
      const inspectResult = await app.toolGateway.invoke(
        "runtime_audit_inspect",
        { section: "trace", traceId },
        { sessionId: mainSession.id, channel: mainSession.channel, contextDataClasses: ["public"] },
      );
      expect(inspectResult.execution.status).toBe("completed");
      const parsedInspect = JSON.parse(inspectResult.outputText) as { traceTimeline?: { run: { traceId: string } } };
      expect(parsedInspect.traceTimeline?.run.traceId).toBe(traceId);
    } finally {
      app.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("2. gateway.model_error captures HTTP status, provider code, retry sequence, errors_only wire snapshot & redacts ALL secrets", async () => {
    const tmpDir = makeTempDir();
    const liveRelayKey = "relay-custom-secret-99887766";
    const liveBarkKey = "BarkDeviceKeySecret123456";
    const skKey = "sk-proj-abcDEF1234567890xyz";
    const bearerTok = "eyJhbGciOiJIUzI1NiJ9.supersecretpayload.sig12345";

    const failingProvider: ModelProvider = {
      name: "custom_relay",
      model: "gpt-6.1-terra",
      isMock: false,
      async *stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
        request.onRetry?.({
          attempt: 1,
          delayMs: 120,
          status: 503,
          code: "overloaded_error",
          errorName: "ProviderHttpError",
          providerRequestId: "req_attempt_1_503",
          retryAfterMs: 120,
        });
        throw new ProviderHttpError(
          "custom_relay",
          429,
          "rate_limit_exceeded",
          JSON.stringify({
            error: {
              code: "rate_limit_exceeded",
              message: `Key ${skKey} with Bearer ${bearerTok} custom ${liveRelayKey} bark https://api.day.app/${liveBarkKey}/push`,
            },
          }),
          2500,
          "req_final_429",
          { "x-request-id": "req_final_429", "retry-after": "2.5", authorization: `Bearer ${bearerTok}` },
        );
      },
    };

    const app = makeTestApp(tmpDir, {
      provider: failingProvider,
      env: { CUSTOM_RELAY_API_KEY: liveRelayKey, BARK_DEVICE_KEY: liveBarkKey },
    });
    try {
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const res = await fetch(`${app.server.url}/api/sessions/${mainSession.id}/messages?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "测试报错留痕与脱敏" }),
      });
      const traceId = res.headers.get("X-Trace-Id") ?? "";
      expect(traceId).toMatch(/^tr_/);

      // Query recent errors endpoint
      const errRes = await fetch(`${app.server.url}/api/traces/errors?code=gateway.model_error`);
      expect(errRes.status).toBe(200);
      const errJson = (await errRes.json()) as { errors: Array<{ traceId: string; summary: Record<string, unknown> }> };
      const match = errJson.errors.find((e) => e.traceId === traceId);
      expect(match).toBeDefined();
      expect(match!.summary.httpStatus).toBe(429);
      expect(match!.summary.providerErrorCode).toBe("rate_limit_exceeded");
      expect(match!.summary.providerRequestId).toBe("req_final_429");
      expect(match!.summary.retryCount).toBe(1);
      expect(match!.summary.retryAfterMs).toBe(2500);
      const headers = match!.summary.responseHeaders as Record<string, string>;
      expect(headers["x-request-id"]).toBe("req_final_429");
      expect(headers.authorization).toBeUndefined();

      // Timeline with payloads includes both provider_error and errors_only wire_capture blobs
      const tlRes = await fetch(`${app.server.url}/api/traces/${traceId}/timeline?includePayloads=true`);
      const tlText = await tlRes.text();
      // ZERO secret leak across timeline JSON + audit.jsonl
      for (const forbidden of [liveRelayKey, liveBarkKey, skKey, bearerTok]) {
        expect(tlText).not.toContain(forbidden);
      }
      const auditText = fs.readFileSync(app.db.auditPath, "utf8");
      for (const forbidden of [liveRelayKey, liveBarkKey, skKey, bearerTok]) {
        expect(auditText).not.toContain(forbidden);
      }

      const tl = JSON.parse(tlText) as {
        spans: Array<{ kind: string }>;
        blobs: Array<{ role: string; payload?: unknown }>;
      };
      expect(tl.spans.some((s) => s.kind === "provider_retry")).toBe(true);
      expect(tl.blobs.some((b) => b.role === "provider_error")).toBe(true);
      expect(tl.blobs.some((b) => b.role === "wire_capture")).toBe(true);
    } finally {
      app.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("3. Cross-queue learning_derived_from, retry_of, approval_resolution trace_links & bounded DAG", async () => {
    const tmpDir = makeTempDir();
    const app = makeTestApp(tmpDir, {
      provider: new MockModelProvider({ responseBuilder: () => "好的，我记下了。" }),
      learningProposalExtractor: async () => ({ decisions: [], noOpReason: "test_noop" }),
    });
    try {
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const firstRes = await fetch(`${app.server.url}/api/sessions/${mainSession.id}/messages?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "我刚买了一把 Nut75 机械键盘，挺好用的。" }),
      });
      const firstTraceId = firstRes.headers.get("X-Trace-Id")!;
      const firstBody = (await firstRes.json()) as { userMessage: { id: string } };

      // LearningWorker consumes outbox event -> NEW trace linked via learning_derived_from
      const learnReport = await app.learningWorker.processDueEvents({ limit: 10 });
      expect(learnReport.completed).toBeGreaterThanOrEqual(1);
      app.traceStore.flush();

      // Revise retry -> NEW trace linked via retry_of
      const retryRes = await fetch(`${app.server.url}/api/sessions/${mainSession.id}/messages/${firstBody.userMessage.id}/revise?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry" }),
      });
      expect(retryRes.status).toBe(200);
      const retryTraceId = retryRes.headers.get("X-Trace-Id")!;
      expect(retryTraceId).not.toBe(firstTraceId);

      // Approval created with carrier -> delayed reject creates NEW trace linked via approval_resolution
      const carrier = buildTraceCarrier({ traceId: firstTraceId, originSpanId: newSpanId(), rootKind: "user_turn" });
      const approval = app.toolGateway.ledger.createApproval({
        kind: "confirmation",
        sessionId: mainSession.id,
        title: "Test confirmation",
        summary: "Test approval trace link",
        details: { _trace: carrier },
        bindingHash: "hash_1",
      });
      const rejRes = await fetch(`${app.server.url}/api/inbox/${approval.id}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: "不需要了" }),
      });
      expect(rejRes.status).toBe(200);
      const rejTraceId = rejRes.headers.get("X-Trace-Id")!;
      expect(rejTraceId).not.toBe(firstTraceId);

      const tl = app.traceQueries.getTimeline(firstTraceId, { depth: 2 });
      expect(tl).not.toBeNull();
      const rels = new Set(tl!.links.outgoing.map((l) => l.relation));
      expect(rels.has("learning_derived_from")).toBe(true);
      expect(rels.has("retry_of")).toBe(true);
      expect(rels.has("approval_resolution")).toBe(true);

      // DAG invariants: self-loop and reverse cycle are rejected
      expect(app.traceStore.addLink({ fromTraceId: firstTraceId, toTraceId: firstTraceId, relation: "retry_of" })).toBe(false);
      expect(app.traceStore.addLink({ fromTraceId: retryTraceId, toTraceId: firstTraceId, relation: "retry_of" })).toBe(false);
    } finally {
      app.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("4. Client diagnostics intake, rate limiting, and No-op idle ticks = 0 writes", async () => {
    const tmpDir = makeTempDir();
    const app = makeTestApp(tmpDir);
    try {
      // No-op watchdog & routine ticks must create ZERO trace_runs (SSD protection)
      const beforeRuns = app.traceQueries.findTraces({ limit: 50 }).length;
      await app.recoveryWatchdog.runSweep();
      await app.routines.tick();
      app.traceStore.flush();
      const afterRuns = app.traceQueries.findTraces({ limit: 50 }).length;
      expect(afterRuns).toBe(beforeRuns);

      // Client diagnostic creates linked client_diagnostic trace and redacts secrets
      const parentTrace = app.traceStore.startRun({ rootKind: "user_turn" }).traceId;
      const diagRes = await fetch(`${app.server.url}/api/client-diagnostics`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Alcor-Device-Id": "iphone_diag_1",
          "X-Alcor-Platform": "ios",
          "X-Alcor-Client-Version": "0.2.0",
        },
        body: JSON.stringify({
          traceId: parentTrace,
          errorKind: "decode_error",
          decodeTarget: "StatusResponseDTO",
          summary: "Failed decoding payload with sk-proj-secretShouldNotPersist1234",
        }),
      });
      expect(diagRes.status).toBe(202);
      const diagBody = (await diagRes.json()) as { traceId: string };
      const diagTl = app.traceQueries.getTimeline(diagBody.traceId);
      expect(diagTl?.run.rootKind).toBe("client_diagnostic");
      expect(JSON.stringify(diagTl)).not.toContain("sk-proj-secretShouldNotPersist1234");
      expect(diagTl?.links.incoming.some((l) => l.fromTraceId === parentTrace && l.relation === "client_reported_for")).toBe(true);

      // Rate limit kicks in after 30 requests/min from same device
      let hit429 = false;
      for (let i = 0; i < 32; i += 1) {
        const r = await fetch(`${app.server.url}/api/client-diagnostics`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Alcor-Device-Id": "iphone_diag_1" },
          body: JSON.stringify({ errorKind: "ws_disconnect", summary: `disconnect #${i}` }),
        });
        if (r.status === 429) { hit429 = true; break; }
      }
      expect(hit429).toBe(true);
    } finally {
      app.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("5. Fail-open corruption self-healing, startup carrier reconciliation & tail audit streaming", async () => {
    const tmpDir = makeTempDir();
    const traceDir = path.join(tmpDir, "trace");
    fs.mkdirSync(traceDir, { recursive: true });
    // Plant corrupted trace.sqlite BEFORE startup
    fs.writeFileSync(path.join(traceDir, "trace.sqlite"), "NOT A VALID SQLITE DATABASE AT ALL!!!");

    const app = makeTestApp(tmpDir, {
      provider: new MockModelProvider({ responseBuilder: () => "主链路完全不受侧车损坏影响。" }),
    });
    try {
      // Corrupt DB was quarantined and recreated without breaking startup
      const quarantined = fs.readdirSync(traceDir).filter((f) => f.startsWith("trace.sqlite.corrupt."));
      expect(quarantined.length).toBeGreaterThanOrEqual(1);
      const statusRes = await fetch(`${app.server.url}/api/status`);
      const statusJson = (await statusRes.json()) as { online: boolean; traceDegraded?: boolean };
      expect(statusJson.online).toBe(true);
      expect(typeof statusJson.traceDegraded).toBe("boolean");

      // User turn still succeeds cleanly after sidecar recreation
      const sess = app.db.getOrCreatePrimaryBotSession();
      const handle = app.runtime.sendMessage({ sessionId: sess.id, content: "你好" });
      const result = await handle.completion;
      expect(result.assistantMessage.status).toBe("committed");

      // Startup carrier reconciliation: missing trace gets orphan stub, malformed carrier logs trace_carrier_invalid
      const missingTraceId = newTraceId();
      const validCarrier = buildTraceCarrier({ traceId: missingTraceId, originSpanId: newSpanId(), rootKind: "user_turn" });
      app.db.enqueueLearningEvent({
        eventType: "turn_learning_extract",
        idempotencyKey: "reconcile_valid_1",
        sessionId: sess.id,
        visibility: { kind: "global" },
        sourceRefs: [],
        payload: { _trace: validCarrier },
      });
      app.db.enqueueLearningEvent({
        eventType: "turn_learning_extract",
        idempotencyKey: "reconcile_bad_1",
        sessionId: sess.id,
        visibility: { kind: "global" },
        sourceRefs: [],
        payload: { _trace: { schemaVersion: 99, traceId: "bad" } },
      });
      const rec = app.traceStore.reconcileCarriers(app.db);
      expect(rec.orphanedStubs).toBeGreaterThanOrEqual(1);
      expect(rec.invalidCarriers).toBeGreaterThanOrEqual(1);
      expect(app.traceQueries.getTimeline(missingTraceId)?.run.status).toBe("orphaned");

      // Backward chunked tail audit reader handles 600+ lines accurately without full-file read
      for (let i = 0; i < 600; i += 1) {
        app.db.appendAuditEvent({
          eventType: "test.tail_bulk",
          sessionId: sess.id,
          actor: "system",
          traceId: handle.traceId,
          payload: { index: i, padding: "x".repeat(250) },
        });
      }
      const tail15 = app.db.listAuditEvents(15);
      expect(tail15.length).toBe(15);
      expect(tail15[0]!.payload.index).toBe(599);
      expect(tail15[14]!.payload.index).toBe(585);
      expect(tail15[0]!.traceId).toBe(handle.traceId);

      // Reopening KernelDatabase preserves last auditSeq via tail reader
      const lastId = tail15[0]!.id;
      app.shutdown();
      const db2 = new KernelDatabase({ dataDir: tmpDir, migrationsDir });
      const nextEv = db2.appendAuditEvent({ eventType: "test.after_reopen", actor: "system", payload: {} });
      expect(nextEv.id).toBe(lastId + 1);
      db2.close();
    } finally {
      try { app.shutdown(); } catch { /* already closed */ }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("6. Fingerprint comparison API & `bun run trace` CLI (show / find / compare)", async () => {
    const tmpDir = makeTempDir();
    let policyVersion = "v1";
    const store = new TraceStore({
      dataDir: tmpDir,
      fingerprintProvider: () => ({
        schemaVersion: "1,2,3",
        promptProtocolHash: `hash_${policyVersion}`,
        modelSlots: { companion: { provider: "openai", model: "gpt-6.1-terra", scope: "full_trust" } },
      }),
    });
    const queries = new TraceQueryService(store);
    try {
      // Fingerprint A: 2 clean model spans
      const fpA = store.getCurrentFingerprint()!.fingerprintId;
      for (let i = 0; i < 2; i += 1) {
        const tr = store.startRun({ rootKind: "user_turn", sessionId: "sess_cmp" }).traceId;
        const sp = store.startSpan({ traceId: tr, kind: "model", name: "model.openai.gpt-6.1-terra", sessionId: "sess_cmp" });
        store.finishSpan({
          spanId: sp, traceId: tr, status: "ok",
          summaryPatch: { ttftMs: 120, latencyMs: 400, retryCount: 0, truncated: false, usage: { inputTokens: 1000, cachedTokens: 800, outputTokens: 100, estimatedCostUsd: 0.002 } },
        });
        store.finishRun(tr, "ok");
      }

      // Fingerprint B: 1 error + 1 truncated model span
      policyVersion = "v2";
      const fpB = store.refreshFingerprint()!.fingerprintId;
      expect(fpB).not.toBe(fpA);

      const trErr = store.startRun({ rootKind: "user_turn", sessionId: "sess_cmp" }).traceId;
      const spErr = store.startSpan({ traceId: trErr, kind: "model", name: "model.openai.gpt-6.1-terra", sessionId: "sess_cmp" });
      store.finishSpan({
        spanId: spErr, traceId: trErr, status: "error", errorCode: "gateway.model_error", errorClass: "ProviderHttpError",
        summaryPatch: { ttftMs: 500, latencyMs: 900, retryCount: 2, truncated: false, httpStatus: 502 },
      });
      store.finishRun(trErr, "error");

      const trTrunc = store.startRun({ rootKind: "user_turn", sessionId: "sess_cmp" }).traceId;
      const spTrunc = store.startSpan({ traceId: trTrunc, kind: "model", name: "model.openai.gpt-6.1-terra", sessionId: "sess_cmp" });
      store.finishSpan({
        spanId: spTrunc, traceId: trTrunc, status: "ok",
        summaryPatch: { ttftMs: 300, latencyMs: 700, retryCount: 0, truncated: true, usage: { inputTokens: 1000, cachedTokens: 200, outputTokens: 4096, estimatedCostUsd: 0.01 } },
      });
      store.finishRun(trTrunc, "ok");
      store.flush();

      const cmp = queries.compareFingerprints(fpA, fpB);
      expect(cmp).not.toBeNull();
      expect(cmp!.from.modelErrorRate).toBe(0);
      expect(cmp!.to.modelErrorRate).toBe(0.5);
      expect(cmp!.delta.modelErrorRateDelta).toBe(0.5);
      expect(cmp!.from.truncationRate).toBe(0);
      expect(cmp!.to.truncationRate).toBe(0.5);
      expect(cmp!.from.cacheHitRate).toBe(0.8);
      expect(cmp!.to.cacheHitRate).toBe(0.2);
      store.close();

      // Verify `bun run trace` CLI commands work end-to-end against sidecar SQLite
      const cliFind = Bun.spawnSync(["bun", "run", "scripts/trace.ts", "find", "--data-dir", tmpDir, "--error", "gateway.model_error", "--json"], { cwd: assistantDir });
      expect(cliFind.exitCode).toBe(0);
      const found = JSON.parse(new TextDecoder().decode(cliFind.stdout)) as { traces: Array<{ traceId: string }> };
      expect(found.traces.some((t) => t.traceId === trErr)).toBe(true);

      const cliCmp = Bun.spawnSync(["bun", "run", "scripts/trace.ts", "compare", "--data-dir", tmpDir, "--from", fpA.slice(0, 12), "--to", fpB.slice(0, 12), "--json"], { cwd: assistantDir });
      expect(cliCmp.exitCode).toBe(0);
      const cliReport = JSON.parse(new TextDecoder().decode(cliCmp.stdout)) as { delta: { modelErrorRateDelta: number } };
      expect(cliReport.delta.modelErrorRateDelta).toBe(0.5);

      // Direct redaction unit sanity
      const red = redactSecretString("Authorization: Bearer abcdef1234567890 and https://api.day.app/MySecretBarkKey99/title", ["CustomVal12345"]);
      expect(red.value).not.toContain("abcdef1234567890");
      expect(red.value).not.toContain("MySecretBarkKey99");
      expect(red.replacedCount).toBeGreaterThanOrEqual(2);
      const redObj = redactUnknown({ apiKey: "secret-val", nested: { token: "tok123456" }, safe: "hello" });
      expect((redObj.value as Record<string, unknown>).apiKey).toBe("[REDACTED:KEY]");
      expect(((redObj.value as Record<string, unknown>).nested as Record<string, unknown>).token).toBe("[REDACTED:KEY]");
      expect((redObj.value as Record<string, unknown>).safe).toBe("hello");
    } finally {
      try { store.close(); } catch { /* closed */ }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
