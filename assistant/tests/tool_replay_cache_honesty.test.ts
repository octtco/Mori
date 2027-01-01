import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildConversationItems, type ContextMessage } from "../src/agent/core/context_builder.ts";
import { executeToolBatch, ToolRwLock } from "../src/agent/core/tool_executor.ts";
import { VALID_REPLAY_ID, writeToolReplay } from "../src/agent/replay/tool_replay_store.ts";
import { PrefixCacheTracker } from "../src/agent/core/turn_loop.ts";
import { cleanupExpiredToolReplays } from "../src/agent/observability/trace_store.ts";
import { createLocalPaths } from "../src/agent/tools/local_paths.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { SYNC_DOMAIN_POLICY, type ModelProvider, type ModelProviderRequest, type ChannelDataScope, type ModelConversationItem, type PersistedToolTraceEntry, type StoredDataClass } from "../src/types.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

const secret = "sk-proj-" + "k".repeat(32);
const body = "跨轮核对🧭".repeat(1_200);
const browserResult = {
  url: "https://example.org/article?token=private#frag", title: "实际标题", pageLabel: "p1",
  text: body, totalChars: 18_000, hasMore: true,
};

function fixture(stream?: ModelProvider["stream"]) {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pa-replay-")));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const app = bootstrapAssistant({
    ...loadConfig([], {}), dataDir, migrationsDir: path.resolve(import.meta.dir, "../migrations"),
    providerMode: "mock", host: "127.0.0.1", port: 0,
  }, {
    disableBackgroundTimers: true, env: { ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" },
    secretStore: { kind: "local_file", get: () => null, set: () => {}, delete: () => {} },
    provider: { name: "replay", model: "test", isMock: true, stream: stream ?? async function* () {
      yield { type: "completed", text: "ok", usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, estimatedCostUsd: 0 } };
    } },
  });
  cleanup.push(app.shutdown);
  const { db, toolGateway } = app;
  const session = db.getOrCreatePrimaryBotSession();
  const dir = path.join(dataDir, "tool_replay");
  const files = () => fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  const file = (entry: PersistedToolTraceEntry, ext = "txt") => path.join(dir, entry.replayId + "." + ext);
  const tools = new Set<string>();
  const history: ContextMessage[] = [];
  const replay = (messages = history, scope: ChannelDataScope = "full_trust", sid = session.id) =>
    buildConversationItems({ db, session: db.getSession(sid)!, history: messages, scope,
      toolGateway, availableTools: tools, itemMessageIds: new Map() });
  const outputs = (messages = history, scope: ChannelDataScope = "full_trust", sid = session.id) =>
    replay(messages, scope, sid).filter(i => i.type === "function_call_output").map(i => i.output);

  async function run(name: string, result: unknown, dataClass: StoredDataClass = "public",
    scope: ChannelDataScope = "full_trust", abortAfterExecution = false) {
    const controller = new AbortController();
    tools.add(name);
    const browser = name.startsWith("browser_");
    toolGateway.registerTool({
      descriptor: {
        name, description: "fixture", defaultPermission: "auto_allow", sideEffect: false, egressTarget: "local",
        untrustedOutput: browser, resultDataClass: dataClass, parameters: { type: "object", properties: { action: { type: "string" } } },
      },
      async execute() { return { output: result, dataClass }; },
    });
    const message = db.insertMessage({ sessionId: session.id, role: "assistant", dataClass, content: "" });
    const items: ModelConversationItem[] = [];
    const turnToolTrace: PersistedToolTraceEntry[] = [];
    const callId = "call_" + history.length;
    const args = browser ? { action: name === "browser_read" ? "extract" : "click" } : {};
    await executeToolBatch({
      db, session, toolGateway, scope, rwLock: new ToolRwLock(), assistantMessageId: message.id,
      userDataClass: "public", responseDataClass: "public", contextDataClasses: [], usedCallIds: new Set(),
      stepIndex: 1, effectiveMaxSteps: 3, startedAt: Date.now(),
      aggregateUsage: { inputTokens: 2, outputTokens: 1, cachedTokens: 0, estimatedCostUsd: 0 },
      signal: controller.signal, items, executedTools: [], turnApprovals: [], turnToolTrace,
      emit: event => { if (abortAfterExecution && event.type === "tool.completed") controller.abort(); },
      pendingCalls: [{ name, callId, argumentsJson: JSON.stringify(args) }],
    });
    const msg = db.updateMessage(message.id, { metadata: { toolTrace: turnToolTrace } }) as ContextMessage;
    history.push(msg);
    const trace = msg.metadata.toolTrace![0]!;
    const wire = items.find(i => i.type === "function_call_output")!.output;
    return { trace, msg, wire, items };
  }
  return { app, db, session, history, dir, files, file, dataDir, run, replay, outputs };
}

test("wire prefix survives multiple turns, including browser JSON meter, full text and spill handles", async () => {
  const { session, run, replay, file, outputs, dir } = fixture();
  const tracker = new PrefixCacheTracker();
  const check = (items: ModelConversationItem[]) => {
    const result = tracker.checkAndRecord({
      sessionId: session.id, roleSlot: "companion", provider: "fixture", model: "test", instructionsHash: "x", toolsHash: "y",
      windowAnchorMessageId: null, compactionCutoffMessageId: null, items,
    });
    expect(result).toMatchObject({ driftReason: "none", commonPrefixRatio: 1 });
  };
  const actual: ModelConversationItem[] = [];
  for (const [name, result] of [
    ["browser_read", browserResult], ["web_fetch", body], ["local_fs_read", body.repeat(3)],
  ] as const) {
    const { trace, wire, items } = await run(name, result);
    actual.push(...items);
    check(actual);
    const history = replay();
    expect(history).toEqual(actual);
    check(history);
    expect(trace.replayId).toMatch(VALID_REPLAY_ID);
    expect(trace.outputChars).toBe(wire.length);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    for (const ext of ["txt", "meta.json"]) expect(fs.statSync(file(trace, ext)).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file(trace))).toEqual(Buffer.from(wire));
    const preview = trace.outputPreview!;
    expect(preview.length).toBeLessThanOrEqual(1_500);
    if (name === "browser_read") {
      expect(JSON.parse(wire)._meter).toContain("[meter]");
      expect(JSON.parse(preview)).toMatchObject({
        _untrusted_data: true, action: "extract", status: "completed", pageLabel: "p1",
        previewOmitted: true, omittedFromHistoryReplayOnly: true, url: "https://example.org/article",
        title: browserResult.title, returnedChars: body.length, totalChars: 18_000, hasMore: true,
      });
      expect(preview).toContain("原轮已成功");
      expect(preview).not.toMatch(/token|private|frag/);
    } else if (name === "web_fetch") {
      expect(preview).toContain("完整返回 " + body.length);
      expect(wire).toStartWith(body);
    } else {
      const handle = wire.match(/spillId="spl_[a-f0-9]{16}"/)![0];
      expect(preview).toContain(handle);
      expect(preview).toContain(String(body.length * 3));
      fs.unlinkSync(file(trace));
      expect(outputs().at(-1)).toBe(preview);
    }
  }
});

test("runtime replays browser output after assistant step text, across two subsequent user turns", async () => {
  const requests: NonNullable<ModelProviderRequest["items"]>[] = [];
  const { app, session } = fixture(async function* (request) {
    requests.push([...(request.items ?? [])]);
    const start = requests.length === 1;
    yield {
      type: "completed", text: start ? "我先核对原文。" : "核对完毕。",
      toolCalls: start ? [{ callId: "read", name: "browser_read", argumentsJson: '{"action":"extract"}' }] : [],
      usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 3, estimatedCostUsd: 0 },
    };
  });
  app.toolGateway.registerTool({
    descriptor: {
      name: "browser_read", description: "fixture", defaultPermission: "auto_allow", sideEffect: false,
      egressTarget: "local", untrustedOutput: true, resultDataClass: "public",
      parameters: { type: "object", properties: { action: { type: "string" } } },
    },
    async execute() { return { output: browserResult }; },
  });
  const send = (content: string) => app.runtime.sendMessage({ sessionId: session.id, content, dataClass: "public" }).completion;
  const first = await send("读一下");
  expect(first.error).toBeUndefined();
  const wire = requests[1]!.find(i => i.type === "function_call_output")!.output;
  expect(JSON.parse(wire).data.text).toBe(body);
  for (const question of ["确认一下", "还有吗"]) {
    expect((await send(question)).error).toBeUndefined();
    const current = requests.at(-1)!;
    expect(current.find(i => i.type === "function_call_output")!.output).toBe(wire);
    expect(current.filter(i => i.type === "message" && i.content === "我先核对原文。")).toHaveLength(1);
    expect(app.runtime.getLastPrefixCacheCheck(session.id)).toMatchObject({ driftReason: "none", commonPrefixRatio: 1 });
  }
});

test("aborting between tool completion and batch admission leaves no replay", async () => {
  const { run, files } = fixture();
  await expect(run("web_fetch", body, "public", "full_trust", true)).rejects.toThrow();
  expect(files()).toEqual([]);
});

test("browser_act receipts bound escaped fields, keep status and omit private URLs and secrets", async () => {
  const { run } = fixture();
  for (const url of ["https://user:pass@example.org/", "http://127.0.0.1/", "http://[::1]/", "http://admin.internal/"]) {
    const { trace } = await run("browser_act", { ...browserResult, url, title: secret, pageLabel: '"'.repeat(2_000) });
    expect(trace.replayId).toBeUndefined();
    expect(trace.outputPreview!.length).toBeLessThanOrEqual(1_500);
    const receipt = JSON.parse(trace.outputPreview!);
    expect(receipt).toMatchObject({ status: "completed", action: "click", omittedFromHistoryReplayOnly: true });
    expect(receipt.url).toBeUndefined();
    expect(receipt.title).toBeUndefined();
  }
});

test("corruption, TTL and missing pairs fall back exactly to the bounded receipt without recreating files", async () => {
  const { dir, run, file, files, outputs, dataDir } = fixture();
  expect(cleanupExpiredToolReplays(dataDir).scannedFiles).toBe(0);
  expect(fs.existsSync(dir)).toBeFalse();
  const { trace, wire } = await run("browser_read", browserResult);
  const metaPath = file(trace, "meta.json");
  const meta = fs.readFileSync(metaPath);
  const before = fs.statSync(dir).mtimeMs;
  expect(cleanupExpiredToolReplays(dataDir).deletedFiles).toBe(0);
  expect(fs.statSync(dir).mtimeMs).toBe(before);
  fs.writeFileSync(metaPath, "{");
  expect(outputs()).toEqual([trace.outputPreview!]);
  fs.writeFileSync(metaPath, meta);
  for (const bad of ["x" + wire.slice(1), secret, Buffer.from([0xff])]) {
    fs.writeFileSync(file(trace), bad);
    expect(outputs()).toEqual([trace.outputPreview!]);
  }
  fs.writeFileSync(file(trace), wire);
  expect(outputs()).toEqual([wire]);
  const nowMs = Date.now() + 8 * 86_400_000;
  expect(cleanupExpiredToolReplays(dataDir, undefined, { nowMs, dryRun: true }).deletedFiles).toBe(2);
  expect(files()).toHaveLength(2);
  expect(cleanupExpiredToolReplays(dataDir, undefined, { nowMs }).deletedFiles).toBe(2);
  expect(outputs()).toEqual([trace.outputPreview!]);
  expect(files()).toEqual([]);
});

test("binding, scope, secret and symlink checks fail closed", async () => {
  const { run, outputs, db, dir, dataDir, file, files } = fixture();
  const { trace: redacted } = await run("web_fetch", body + secret);
  expect(redacted.outputPreview).toBe("[redacted secret]");
  await run("web_fetch", body, "personal", "public_only");
  expect(files()).toEqual([]);
  const other = db.createSession({ kind: "bot" });
  for (const level of ["personal", "restricted"] as const) {
    const { msg, trace, wire } = await run("web_fetch", body, level);
    expect(outputs([msg])).toEqual([wire]);
    expect(outputs([msg], "public_only")).toEqual([]);
    const receipt = [trace.outputPreview!];
    expect(outputs([msg], "full_trust", other.id)).toEqual(receipt);
    expect(outputs([{ ...msg, id: "different" }])).toEqual(receipt);
    const patch = (fields: Partial<PersistedToolTraceEntry>): ContextMessage => ({
      ...msg, metadata: { toolTrace: [{ ...trace, ...fields }] },
    });
    expect(outputs([patch({ callId: "other" })])).toEqual(receipt);
    expect(outputs([patch({ replayId: "../" + trace.replayId })])).toEqual(receipt);
    expect(outputs([patch({ dataClass: "public", outputPreview: "safe" })], "public_only")).toEqual(["safe"]);
    const outside = path.join(dataDir, "outside-" + level);
    fs.renameSync(file(trace), outside);
    fs.symlinkSync(outside, file(trace));
    expect(outputs([msg])).toEqual(receipt);
    expect(fs.readFileSync(outside, "utf8")).toBe(wire);
  }
  const outsideDir = path.join(dataDir, "outside");
  fs.renameSync(dir, outsideDir);
  fs.symlinkSync(outsideDir, dir);
  const before = files();
  const { trace } = await run("web_fetch", body);
  expect(trace.replayId).toBeUndefined();
  expect(files()).toEqual(before);
});

for (const cold of [true, false]) {
  test(`watermark uses wire lengths in ${cold ? "cold" : "warm"} window, protects exclusions and last four`, async () => {
    const { db, app, session, history, run, outputs, file } = fixture();
    db.updateSessionToolClearState(session.id, { lastModelCallAt: cold ? null : new Date().toISOString() });
    const keep = await run("memory_search", body);
    const older = [];
    for (let i = 0; i < (cold ? 1 : 7); i++) older.push(await run("browser_read", browserResult));
    const recent = [];
    for (let i = 0; i < 4; i++) recent.push(await run("web_fetch", body));
    const estimate = () => app.segmentedContext.projectMessages(session.id, history).estimatedProjectedTokens;
    const before = estimate();
    expect(before).toBeGreaterThan(history.length * body.length / 4);
    const out = outputs();
    expect(db.getSession(session.id)!.toolClearCutoffMessageId).toBe(older.at(-1)!.msg.id);
    expect(out[0]).toBe(keep.wire);
    expect(fs.existsSync(file(keep.trace))).toBeTrue();
    for (const [index, old] of older.entries()) {
      expect(out[index + 1]).toContain("originalOutputChars=" + old.wire.length);
      expect(out[index + 1]).toContain("status=completed");
      expect(fs.existsSync(file(old.trace))).toBeFalse();
      expect(fs.existsSync(file(old.trace, "meta.json"))).toBeFalse();
    }
    expect(out.slice(-4)).toEqual(recent.map(r => r.wire));
    expect(outputs()).toEqual(out);
    expect(estimate()).toBeLessThan(before - 1_000);
  });
}

test("T5 purges CJK text, metadata, message and session matches without deleting unrelated replays", async () => {
  const { app, run, files, session, file } = fixture();
  const a = await run("web_fetch", body + "青瓷");
  const b = await run("browser_read", browserResult);
  const c = await run("web_fetch", body);
  const d = await run("web_fetch", body);
  const forget = app.forgetAndBackup;
  forget.forget({ matchText: "青瓷" });
  expect(files()).toHaveLength(6);
  expect(fs.existsSync(file(a.trace))).toBeFalse();
  forget.forget({ matchText: "browser_read" });
  expect(fs.existsSync(file(b.trace))).toBeFalse();
  forget.forget({ sourceRef: "message:" + c.msg.id });
  expect(fs.existsSync(file(c.trace))).toBeFalse();
  expect(fs.existsSync(file(d.trace))).toBeTrue();
  forget.forget({ sourceRef: "session:" + session.id });
  expect(files()).toEqual([]);
});

test("deleting a side chat purges its session only, including replay files without a message", async () => {
  const { app, session, dataDir, run, files } = fixture();
  const side = app.sideChats.createSideChat({ parentSessionId: session.id, topic: "临时" });
  const id = writeToolReplay(dataDir, {
    sessionId: side.sessionId, messageId: "orphan", toolName: "web_fetch", callId: "test", dataClass: "personal",
  }, body);
  await run("web_fetch", body);
  expect(files()).toHaveLength(4);
  await app.sideChats.deleteSideChat(side.sessionId);
  expect(files()).toHaveLength(2);
  expect(files().some(f => f.startsWith(id!))).toBeFalse();
});

for (const action of ["edit", "regenerate"]) {
  test(action + " purges the superseded assistant replay synchronously", async () => {
    const { app, db, session, run, files } = fixture();
    const user = db.insertMessage({ role: "user", sessionId: session.id, content: "read", dataClass: "public" });
    const { msg } = await run("web_fetch", body);
    expect(files()).toHaveLength(2);
    const id = action === "edit" ? user.id : msg.id;
    const response = await fetch(app.server.url + "/api/sessions/" + session.id + "/messages/" + id + "/revise?sync=true", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, content: "new" }),
    });
    expect(response.status).toBe(200);
    expect(db.getMessage(msg.id)!.metadata.superseded).toBeTrue();
    expect(files()).toEqual([]);
  });
}

test("manifest excludes local output, both restore flows invalidate old files", async () => {
  const { app, run, files } = fixture();
  await run("web_fetch", body);
  const backup = app.forgetAndBackup.createManifestBackup();
  expect(fs.readFileSync(backup.manifestPath, "utf8")).not.toContain("tool_replay");
  expect(fs.existsSync(path.join(backup.snapshotDir, "tool_replay"))).toBeFalse();
  expect(app.forgetAndBackup.restoreFromManifestBackup(backup.snapshotDir).ok).toBeTrue();
  expect(files()).toEqual([]);
  const snapshot = app.backupService.createBackup();
  await run("web_fetch", body);
  expect(files()).toHaveLength(2);
  app.backupService.restoreFromBackup(snapshot.path);
  expect(files()).toEqual([]);
  app.forgetAndBackup.reconcileAfterSqliteRestore();
  expect(files()).toEqual([]);
});

test("local_fs_read denies bare and symlinked files, private backup rules cover both directories", async () => {
  const { run, file, dataDir } = fixture();
  const { trace } = await run("web_fetch", body);
  const { resolveReadablePath } = createLocalPaths({ homeDir: dataDir });
  expect(() => resolveReadablePath(file(trace))).toThrow("Access denied");
  fs.symlinkSync(file(trace), path.join(dataDir, "indirect"));
  expect(() => resolveReadablePath("indirect")).toThrow("Access denied");
  expect(() => resolveReadablePath("tool_spills/example.txt")).toThrow("Access denied");
  const backup = fs.readFileSync(path.resolve(import.meta.dir, "../../pipeline/store/backup.py"), "utf8");
  for (const name of ["tool_replay", "tool_spills"]) {
    expect(SYNC_DOMAIN_POLICY[name]).toBe("device_local_only");
    for (const section of ["DATA_GITIGNORE", "PRIVATE_DATA_EXCLUDES", "PRIVATE_PATH_PREFIXES"]) {
      expect(backup.split(section + " = ")[1]!.split(/\n(?:"""|\))/)[0]).toContain("assistant/" + name + "/");
    }
  }
});

test("cross-review regressions: filtered stepTextRange preserves earlier step text, redacted trace without replayId stays lean in token estimate", () => {
  const { app, db, session, replay } = fixture();
  const content = "步骤一先查。\n\n步骤二再查。\n\n最终结论。";
  const msg = db.insertMessage({
    sessionId: session.id,
    role: "assistant",
    dataClass: "public",
    content,
    metadata: {
      toolTrace: [
        { callId: "c1", toolName: "hidden_tool", argsPreview: "{}", status: "completed", dataClass: "personal", outputPreview: "ok", stepTextRange: [0, 6] },
        { callId: "c2", toolName: "visible_tool", argsPreview: "{}", status: "completed", dataClass: "public", outputPreview: "ok", stepTextRange: [8, 14] },
      ],
    },
  }) as ContextMessage;
  const replayed = buildConversationItems({
    db,
    session,
    history: [msg],
    scope: "public_only",
    availableTools: new Set(["visible_tool"]),
    itemMessageIds: new Map(),
  });
  const assistantTexts = replayed
    .filter((i): i is Extract<ModelConversationItem, { type: "message" }> => i.type === "message" && i.role === "assistant")
    .map((i) => i.content);
  expect(assistantTexts).toEqual(["步骤一先查。\n\n步骤二再查。", "最终结论。"]);

  // Redacted output has no replayId -> token estimator must not bill unpersisted outputChars.
  const redactedMsg = db.insertMessage({
    sessionId: session.id,
    role: "assistant",
    dataClass: "public",
    content: "ok",
    metadata: {
      toolTrace: [
        { callId: "c3", toolName: "web_fetch", argsPreview: "{}", status: "completed", dataClass: "public", outputPreview: "[redacted secret]", outputChars: 24_000 },
      ],
    },
  }) as ContextMessage;
  const est = app.segmentedContext.projectMessages(session.id, [redactedMsg]).estimatedProjectedTokens;
  expect(est).toBeLessThan(1_000);
  void replay;
});
