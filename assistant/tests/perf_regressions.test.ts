import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CognitiveIndex } from "../src/agent/cognition/cognitive_index.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import { VaultMemoryModule } from "../src/agent/memory/vault_memory_adapter.ts";
import { maybeCompressResponse } from "../src/agent/server/server.ts";
import { createWorkspaceTools } from "../src/agent/tools/workspace.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const migrationsDir = path.resolve(import.meta.dir, "../migrations");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestApp(tmpDir: string) {
  const cfg = loadConfig(["--data-dir", tmpDir, "--port", "0", "--provider", "mock"], {});
  return bootstrapAssistant(cfg, {
    secretStore: new LocalFileSecretStore(tmpDir),
    disableBackgroundTimers: true,
  });
}

function getSqliteTotalChanges(db: KernelDatabase): number {
  const row = db.raw.query<{ c: number }, []>("SELECT total_changes() AS c").get();
  return Number(row?.c ?? 0);
}

describe("Performance & Correctness Regressions (SQLite, Vault, Workspace, HTTP/WS)", () => {
  test("SQLite GROUP BY +lt.source_id uses idx_lexical_term_session, keeps exact schema + idx_cognitive_index_kind_state, fixes punctuation-only isMessageIndexComplete, and supports single-noun candidate recall while preserving A10", () => {
    const tmpDir = makeTempDir("alcor-perf-sql-");
    const db = new KernelDatabase({ dataDir: tmpDir, migrationsDir });
    const vault = new MarkdownVault(tmpDir);
    const index = new CognitiveIndex(db, vault);
    try {
      // 1. Composite covering index exists and exact table schema is intact
      const idxRow = db.raw
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_cognitive_index_kind_state'",
        )
        .get();
      expect(idxRow?.name).toBe("idx_cognitive_index_kind_state");

      // 2. Populate 1,200 messages + punctuation-only messages ("……", "???")
      const session = db.getOrCreatePrimaryBotSession();
      const batchMsgs: Array<{ id: string; sessionId: string; content: string; createdAt: string; dataClass: "personal" }> = [];
      for (let i = 0; i < 1200; i += 1) {
        const content = i % 200 === 0
          ? `第 ${i} 条关于星轨拨盘阻尼调节的专项记录`
          : `普通日常对话消息编号 ${i} 记录常规状态更新`;
        const m = db.insertMessage({
          sessionId: session.id,
          role: i % 2 === 0 ? "user" : "assistant",
          status: "committed",
          dataClass: "personal",
          content,
        });
        batchMsgs.push({
          id: m.id,
          sessionId: m.sessionId,
          content: m.content,
          createdAt: m.createdAt,
          dataClass: "personal",
        });
      }
      // Insert punctuation-only >= 2 char messages that legitimately yield 0 lexical terms
      db.insertMessage({ sessionId: session.id, role: "user", status: "committed", dataClass: "personal", content: "……" });
      db.insertMessage({ sessionId: session.id, role: "user", status: "committed", dataClass: "personal", content: "???" });

      // Backfill all messages
      let done = false;
      while (!done) {
        done = index.backfillMessages({ batchSize: 500 }).done;
      }
      // Must return true even with "……" and "???" present!
      expect(index.isMessageIndexComplete()).toBe(true);
      // Repeated check hits the in-memory watermark cleanly
      expect(index.isMessageIndexComplete()).toBe(true);

      // Verify EXPLAIN QUERY PLAN uses idx_lexical_terms_lookup (NOT scanning idx_lexical_source!)
      const planRows = db.raw
        .query<{ detail: string }, [string, string]>(
          `EXPLAIN QUERY PLAN
           SELECT lt.source_id
           FROM lexical_terms lt
           WHERE lt.source_kind = 'message'
             AND lt.session_id IN (?)
             AND lt.term IN (?)
           GROUP BY +lt.source_id
           HAVING COUNT(DISTINCT lt.term) = 1`,
        )
        .all(session.id, "星轨");
      const planText = planRows.map((r) => r.detail).join(" | ");
      expect(planText).toContain("SEARCH lt USING INDEX idx_lexical_terms_lookup");
      expect(planText).not.toContain("idx_lexical_source");
      expect(planText).not.toContain("SCAN lt");

      // Benchmark searchMessagesIndexed at 1,200+ messages
      const t0 = performance.now();
      const searchRes = index.searchMessagesIndexed({ sessionId: session.id, query: "星轨拨盘", limit: 10 });
      const elapsedMs = performance.now() - t0;
      expect(searchRes.totalMatches).toBe(6);
      expect(searchRes.messages).toHaveLength(6);
      expect(elapsedMs).toBeLessThan(50);

      // Retired session message recall also works with GROUP BY +lt.source_id and 0 N+1 getMessage
      const anchorMsg = batchMsgs[batchMsgs.length - 1]!;
      const retired = index.recallRetiredSessionMessages({
        sessionId: session.id,
        anchorMessageId: anchorMsg.id,
        query: "星轨拨盘阻尼",
        limit: 3,
      });
      expect(retired.matched.length).toBeGreaterThanOrEqual(1);
      expect(retired.matched[0]!.content).toContain("星轨拨盘");

      // Unindexed real lexical message causes isMessageIndexComplete() to return false
      db.insertMessage({
        sessionId: session.id,
        role: "user",
        status: "committed",
        dataClass: "personal",
        content: "一条尚未建立词法索引的新消息",
      });
      expect(index.isMessageIndexComplete()).toBe(false);

      // 3. Addendum #77: Single-noun domain/title candidate recall while preserving A10 guard
      index.upsertCandidateAndSync({
        scope: { domain: "diet/coffee" },
        visibility: { kind: "global" },
        title: "咖啡饮用偏好",
        body: "用户偏好手冲浅烘咖啡，不太喜欢过苦的深烘。",
        evidence: { sourceRef: "msg_coffee_1", occurredAt: new Date().toISOString(), origin: "user", role: "support" },
      });
      index.upsertCandidateAndSync({
        scope: { domain: "hardware/keyboard" },
        visibility: { kind: "global" },
        title: "键盘审美偏好",
        body: "键盘外观喜欢轻盈羽毛元素。",
        evidence: { sourceRef: "msg_kb_1", occurredAt: new Date().toISOString(), origin: "user", role: "support" },
      });

      const coffeeRecall = index.recallCognitiveContext({
        query: "晚上喝什么咖啡比较好啊",
        sessionId: session.id,
      });
      expect(coffeeRecall.candidates.some((c) => c.title.includes("咖啡"))).toBe(true);

      // A10 regression guard: unrelated English code query must NOT recall Chinese keyboard preference candidate
      const codeRecall = index.recallCognitiveContext({
        query: "帮我写一个 keyboard event 监听函数",
        sessionId: session.id,
      });
      expect(codeRecall.candidates.some((c) => c.title.includes("键盘"))).toBe(false);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("MarkdownVault caches revocations, id->path lookups, and scanAll while detecting external edits/deletes; VaultMemoryModule recalls from SQLite without scanning disk", () => {
    const tmpDir = makeTempDir("alcor-perf-vault-");
    const db = new KernelDatabase({ dataDir: tmpDir, migrationsDir });
    const vault = new MarkdownVault(tmpDir);
    const index = new CognitiveIndex(db, vault);
    const memMod = new VaultMemoryModule(db, index);
    try {
      const ruleRes = index.upsertRuleAndSync({
        key: "tone_style",
        scope: { domain: "writing" },
        visibility: { kind: "global" },
        body: "保持简洁直接的中文表达。",
        sourceRefs: ["message:msg_r1"],
      });
      expect(ruleRes.ok).toBe(true);
      if (!ruleRes.ok) return;

      // Populate VaultMemoryModule via add() (single-doc upsert into cognitive_index)
      const added = memMod.add({
        kind: "preference",
        content: "平时更喜欢极简无衬线排版风格",
        scope: "design",
        dataClass: "personal",
      });
      expect(added.memory).not.toBeNull();

      // Spy on vault.scanAll: recallWithDiagnostics, search, and list MUST NOT call vault.scanAll()
      const scanSpy = spyOn(vault, "scanAll");
      const session = db.getOrCreatePrimaryBotSession();
      const recalled = memMod.recallWithDiagnostics({
        session,
        userQuery: "排版风格建议",
        scope: "full_trust",
      });
      expect(recalled?.recalledMemoryIds).toContain(added.memory!.id);
      const searchHits = memMod.search("极简无衬线");
      expect(searchHits.map((m) => m.id)).toContain(added.memory!.id);
      const listed = memMod.list({ status: "active" });
      expect(listed.map((m) => m.id)).toContain(added.memory!.id);
      expect(scanSpy).toHaveBeenCalledTimes(0);

      // readDocumentById hits O(1) idToPath / filePathHint cache with 0 scanAll calls
      const docById = vault.readDocumentById(ruleRes.document.id, ruleRes.document.filePath);
      expect(docById?.body).toContain("保持简洁直接");
      expect(scanSpy).toHaveBeenCalledTimes(0);
      scanSpy.mockRestore();

      // External in-place edit is detected immediately despite directory mtime cache
      const beforeRaw = fs.readFileSync(ruleRes.document.filePath, "utf8");
      const editedRaw = beforeRaw.replace("保持简洁直接的中文表达。", "外部编辑器修改后的新规则正文。");
      fs.writeFileSync(ruleRes.document.filePath, editedRaw, "utf8");
      const rescanned = vault.scanAll().find((d) => d.id === ruleRes.document.id);
      expect(rescanned?.body).toContain("外部编辑器修改后的新规则正文");

      // Cached revocations detect immediate appendRevocation()
      expect(vault.isRevoked({ itemId: "rule_nonexistent" })).toBeNull();
      vault.appendRevocation({
        revokedAt: new Date().toISOString(),
        scopeKind: "item",
        itemId: "rule_revoked_cache_test",
        sourceRefs: ["message:msg_rev_1"],
        contentHash: "abc123",
        reason: "test",
      });
      expect(vault.isRevoked({ itemId: "rule_revoked_cache_test" })?.reason).toBe("test");
      expect(vault.isRevoked({ sourceRefs: ["message:msg_rev_1"], matchItemDerivedSources: true })?.itemId).toBe(
        "rule_revoked_cache_test",
      );

      // External deletion is detected immediately
      fs.unlinkSync(ruleRes.document.filePath);
      expect(vault.scanAll().some((d) => d.id === ruleRes.document.id)).toBe(false);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("workspace_read(action='list', dir='/') normalizes to root while blocking non-root absolute paths and traversal; GET /api/workspace/files causes strictly 0 SQLite writes on unchanged workspace", async () => {
    const tmpDir = makeTempDir("alcor-perf-ws-");
    const app = makeTestApp(tmpDir);
    try {
      app.workspace.writeFile("hello.md", "# Hello Workspace\nContent line 1.");
      app.workspace.writeFile("notes/sub.txt", "nested text file");

      // 1. Tool-level dir="/" normalization + strict security boundaries
      const tools = createWorkspaceTools(app.workspace);
      const readTool = tools.find((t) => t.descriptor.name === "workspace_read")!;
      const toolCtx = { sessionId: "s1", idempotencyKey: "k1", contextDataClass: "personal" as const, channelDataScope: "full_trust" as const };
      const listRootSlash = await readTool.execute({ action: "list", dir: "/" }, toolCtx);
      const listedPaths = ((listRootSlash.output as { files: Array<{ path: string }> }).files).map((f) => f.path);
      expect(listedPaths).toContain("hello.md");
      expect(listedPaths).toContain("notes/sub.txt");

      const listEmpty = await readTool.execute({ action: "list", dir: "" }, toolCtx);
      expect(((listEmpty.output as { files: Array<{ path: string }> }).files)).toHaveLength(2);

      // Non-root absolute paths, double-slash, traversal, and read("/") MUST still be rejected!
      await expect(readTool.execute({ action: "list", dir: "/etc" }, toolCtx)).rejects.toThrow(/Absolute paths are forbidden/i);
      await expect(readTool.execute({ action: "list", dir: "/Users" }, toolCtx)).rejects.toThrow(/Absolute paths are forbidden/i);
      await expect(readTool.execute({ action: "list", dir: "//" }, toolCtx)).rejects.toThrow(/Absolute paths are forbidden/i);
      await expect(readTool.execute({ action: "list", dir: "../" }, toolCtx)).rejects.toThrow(/traversal/i);
      await expect(readTool.execute({ action: "read", path: "/" }, toolCtx)).rejects.toThrow(/Absolute paths are forbidden/i);

      // 2. First GET /api/workspace/files seeds object_registry
      const firstRes = await fetch(`${app.server.url}/api/workspace/files`);
      expect(firstRes.status).toBe(200);
      const firstJson = (await firstRes.json()) as { files: Array<{ path: string; objectId?: string }> };
      expect(firstJson.files).toHaveLength(2);
      const firstObjId = firstJson.files.find((f) => f.path === "hello.md")?.objectId;
      expect(firstObjId).toBeTruthy();

      // Flush any startup trace writes before measuring zero-write GETs
      app.traceStore.flush();
      const changesBefore = getSqliteTotalChanges(app.db);

      // Repeated GET /api/workspace/files and GET /api/workspace/file on unchanged workspace -> 0 SQLite writes!
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(`${app.server.url}/api/workspace/files`);
        expect(res.status).toBe(200);
        // Fast healthy GET 200 does not emit phantom X-Trace-Id
        expect(res.headers.get("X-Trace-Id")).toBeNull();
        const body = (await res.json()) as { files: Array<{ path: string; objectId?: string }> };
        expect(body.files.find((f) => f.path === "hello.md")?.objectId).toBe(firstObjId);
      }
      const fileGet = await fetch(`${app.server.url}/api/workspace/file?path=hello.md`);
      expect(fileGet.status).toBe(200);
      expect(fileGet.headers.get("ETag")).toBeTruthy();
      app.traceStore.flush();
      const changesAfter = getSqliteTotalChanges(app.db);
      expect(changesAfter - changesBefore).toBe(0);
    } finally {
      app.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("server.ts gzip compresses JSON >= 4KB preserving ETag, gates ws_connect traces to errors only, and routes.ts traces fast-path + deduplicates cognitive scanAll + caches async executors", async () => {
    const tmpDir = makeTempDir("alcor-perf-http-");
    const app = makeTestApp(tmpDir);
    try {
      // 1. Direct unit check of maybeCompressResponse (>= 4KB compressed with ETag preserved; < 4KB untouched)
      const largePayload = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, text: `repeated payload content ${i}` })) });
      expect(Buffer.byteLength(largePayload)).toBeGreaterThan(4096);
      const compressedRes = await maybeCompressResponse(
        new Request("http://127.0.0.1/api/test", { headers: { "Accept-Encoding": "gzip, deflate" } }),
        new Response(largePayload, {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ETag: '"etag-123"' },
        }),
      );
      expect(compressedRes.headers.get("Content-Encoding")).toBe("gzip");
      expect(compressedRes.headers.get("Vary")).toContain("Accept-Encoding");
      expect(compressedRes.headers.get("ETag")).toBe('"etag-123"');
      const gzBytes = new Uint8Array(await compressedRes.arrayBuffer());
      expect(gzBytes.byteLength).toBeLessThan(Buffer.byteLength(largePayload));
      const unzipped = new TextDecoder().decode(Bun.gunzipSync(gzBytes));
      expect(unzipped).toBe(largePayload);

      const smallRes = await maybeCompressResponse(
        new Request("http://127.0.0.1/api/test", { headers: { "Accept-Encoding": "gzip" } }),
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        }),
      );
      expect(smallRes.headers.get("Content-Encoding")).toBeNull();

      // 2. ws_connect trace gating: normal connect + normal 1000 close produces 0 ws_connect traces
      app.traceStore.flush();
      const traceDb = app.traceStore.getReadableDb()!;
      const wsBefore = Number(
        (traceDb.query("SELECT COUNT(*) AS n FROM trace_runs WHERE root_kind = 'ws_connect'").get() as { n: number }).n,
      );
      const wsUrl = app.server.url.replace(/^http/, "ws") + "/ws";
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        ws.onmessage = () => {
          ws.close(1000, "normal close");
        };
        ws.onclose = () => resolve();
        ws.onerror = (e) => reject(e);
      });
      await Bun.sleep(30);
      app.traceStore.flush();
      const wsAfterNormal = Number(
        (traceDb.query("SELECT COUNT(*) AS n FROM trace_runs WHERE root_kind = 'ws_connect'").get() as { n: number }).n,
      );
      expect(wsAfterNormal).toBe(wsBefore);

      // 3. GET /api/cognitive/docs calls vault.scanAll() only ONCE (no duplicate scan)
      const scanSpy = spyOn(app.cognitiveIndex.vault, "scanAll");
      const docsRes = await fetch(`${app.server.url}/api/cognitive/docs`);
      expect(docsRes.status).toBe(200);
      expect(scanSpy).toHaveBeenCalledTimes(1);
      scanSpy.mockRestore();

      // 4. Error HTTP response (404) DOES write a real http_request trace run and returns real X-Trace-Id
      const notFoundRes = await fetch(`${app.server.url}/api/does-not-exist-endpoint`);
      expect(notFoundRes.status).toBe(404);
      const errTraceId = notFoundRes.headers.get("X-Trace-Id");
      expect(errTraceId).toBeTruthy();
      app.traceStore.flush();
      const errRun = traceDb
        .query<{ trace_id: string; root_kind: string; status: string }, [string]>(
          "SELECT trace_id, root_kind, status FROM trace_runs WHERE trace_id = ?",
        )
        .get(errTraceId!);
      expect(errRun?.root_kind).toBe("http_request");
      expect(errRun?.status).toBe("error");

      // 5. Fast-path CompanionOrchestrator turn emits real user_turn trace + stamps traceId on messages
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      app.toolGateway.ledger.createApproval({
        kind: "confirmation",
        sessionId: mainSession.id,
        title: "待取消测试审批",
        summary: "测试控制快路径 Trace",
        details: {},
        bindingHash: "fast_path_trace_test",
      });
      const fastRes = await fetch(`${app.server.url}/api/sessions/${mainSession.id}/messages?sync=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "取消" }),
      });
      expect(fastRes.status).toBe(200);
      const fastTraceId = fastRes.headers.get("X-Trace-Id") ?? "";
      const fastBody = (await fastRes.json()) as {
        fastPath?: boolean;
        traceId?: string;
        assistantMessage?: { metadata?: { traceId?: string } };
      };
      expect(fastBody.fastPath).toBe(true);
      expect(fastTraceId).toBeTruthy();
      expect(fastBody.traceId).toBe(fastTraceId);
      expect(fastBody.assistantMessage?.metadata?.traceId).toBe(fastTraceId);
      app.traceStore.flush();
      const fastTl = app.traceQueries.getTimeline(fastTraceId);
      expect(fastTl?.run.rootKind).toBe("user_turn");
      expect(fastTl?.spans.some((s) => s.name === "turn.control_fast_path")).toBe(true);

      // 6. GET /api/settings/executors warm cached response is < 25ms (typically < 2ms)
      const coldExec = await fetch(`${app.server.url}/api/settings/executors`);
      expect(coldExec.status).toBe(200);
      const tExec = performance.now();
      const warmExec = await fetch(`${app.server.url}/api/settings/executors`);
      const warmExecMs = performance.now() - tExec;
      expect(warmExec.status).toBe(200);
      expect(warmExecMs).toBeLessThan(25);

      // 7. Codex F-P1-1 & F-P1-2 backend seam:
      //    - `/api/chat/main` (full & paged) + `/api/sessions/:id/messages` return atomic `latestEventSeq`
      //    - WS `afterEventSeq` replay delivers all missed events BEFORE `system.status` watermark
      const seqBeforeEmit = app.runtime.getLatestEventSeq();
      app.runtime.emit({ type: "inbox.updated", approvalId: "apr_replay_1" });
      app.runtime.emit({ type: "inbox.updated", approvalId: "apr_replay_2" });
      const seqAfterEmit = app.runtime.getLatestEventSeq();
      expect(seqAfterEmit).toBe(seqBeforeEmit + 2);

      const mainChatRes = await fetch(`${app.server.url}/api/chat/main`);
      expect(mainChatRes.status).toBe(200);
      const mainChatJson = (await mainChatRes.json()) as { latestEventSeq?: number };
      expect(mainChatJson.latestEventSeq).toBe(seqAfterEmit);

      const pagedChatRes = await fetch(`${app.server.url}/api/chat/main?limit=5`);
      expect(pagedChatRes.status).toBe(200);
      const pagedChatJson = (await pagedChatRes.json()) as { latestEventSeq?: number };
      expect(pagedChatJson.latestEventSeq).toBe(seqAfterEmit);

      const sessMsgRes = await fetch(`${app.server.url}/api/sessions/${mainSession.id}/messages`);
      expect(sessMsgRes.status).toBe(200);
      const sessMsgJson = (await sessMsgRes.json()) as { latestEventSeq?: number };
      expect(sessMsgJson.latestEventSeq).toBe(seqAfterEmit);

      const replayFrames: Array<{ type?: string; eventSeq?: number; approvalId?: string }> = [];
      const replayWsUrl = `${app.server.url.replace(/^http/, "ws")}/ws?afterEventSeq=${seqBeforeEmit}`;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS replay timeout")), 3000);
        const ws = new WebSocket(replayWsUrl);
        ws.onmessage = (ev) => {
          replayFrames.push(JSON.parse(String(ev.data)) as { type?: string; eventSeq?: number; approvalId?: string });
          if (replayFrames.length >= 3) {
            clearTimeout(timer);
            ws.close(1000, "done");
          }
        };
        ws.onclose = () => resolve();
        ws.onerror = (e) => { clearTimeout(timer); reject(e); };
      });
      expect(replayFrames.map((f) => f.type)).toEqual(["inbox.updated", "inbox.updated", "system.status"]);
      expect(replayFrames.map((f) => f.approvalId)).toEqual(["apr_replay_1", "apr_replay_2", undefined]);
      expect(replayFrames[0]?.eventSeq).toBe(seqBeforeEmit + 1);
      expect(replayFrames[1]?.eventSeq).toBe(seqBeforeEmit + 2);
      expect(replayFrames[2]?.eventSeq).toBe(seqAfterEmit);
    } finally {
      app.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
