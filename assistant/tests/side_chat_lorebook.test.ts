import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { PassThrough, Readable } from "node:stream";
import { SYNC_DOMAIN_POLICY } from "../src/types.ts";
import { LorebookCorruptError, LorebookStore, LorebookValidationError } from "../src/agent/execution/lorebook_store.ts";
import { projectLorebookForPrompt } from "../src/agent/execution/lorebook_prompt.ts";
import { PersonaStageStore, PersonaStageCorruptError } from "../src/agent/execution/persona_stage_store.ts";
import { collectPendingStageTurns, evaluatePersonaStageAdvance } from "../src/agent/execution/persona_stage_model.ts";
import { estimateConservativeMemoryTokens } from "../src/agent/execution/persona_memory_prompt.ts";
import { retryOptions } from "../src/agent/providers/http_retry.ts";
import { handleApiRequest, type ApiRouterDeps } from "../src/agent/server/routes.ts";
import { createLocalPaths } from "../src/agent/tools/local_paths.ts";
import { accepted, book, cleanups, entries, entry, fixture, secret } from "./support/lorebook_fixture.ts";

test("actual persona model receives only unlocked prose, windowed bilingual triggers and the anti-leakage tail", async () => {
  const { app, chat, books, requests, turn, prompt, b } = fixture();
  const sessionId = chat();
  books.create({ ...book(), entries: [...entries, entry("hidden", "不可见", { enabled: false }), entry("other", "乙专属", { personaId: b })] });
  await app.runtime.sendMessage({ sessionId, content: "晚上好" }).completion;
  const first = requests.at(-1)!.instructions;
  expect(first).toContain("月港");
  expect(first).toContain("初识礼节");
  expect(first).toContain("严禁在正文中输出任何设定术语、阶段编号或规则标签；仅以角色自然视角演出。");
  expect(first).not.toMatch(/S[123]|stage[:=][123]|阶段2|管理标签|管理书名|book_private|permanent|initial/);
  expect(first).not.toMatch(/同游密约|终章誓约|水晶灯塔|不可见|乙专属/);
  await app.runtime.sendMessage({ sessionId, content: "去HARBOR" }).completion;
  expect(requests.at(-1)!.instructions).toContain("水晶灯塔");
  turn(sessionId);
  turn(sessionId);
  expect(prompt(sessionId)).toContain("水晶灯塔");
  turn(sessionId);
  expect(prompt(sessionId)).not.toContain("水晶灯塔");
  const [u] = turn(sessionId, "码头");
  expect(prompt(sessionId)).toContain("水晶灯塔");
  app.db.updateMessage(u, { dataClass: "restricted" });
  expect(prompt(sessionId)).not.toContain("水晶灯塔");
});

test("lorebook prose preserves words shared with titles and identifiers", () => {
  const { books, chat, prompt } = fixture();
  books.create({ ...book("standard", "moonbay"), entries: [
    entry("study", "书房位于月湾公馆二楼东侧", { title: "书房" }),
    entry("harbor", "Meet at moonbay harbor."),
  ] });
  const instructions = prompt(chat());
  expect(instructions).toContain("书房位于月湾公馆二楼东侧");
  expect(instructions).toContain("Meet at moonbay harbor.");
});

test("stable category order, priorities and a strict budget including headers", () => {
  const { a, books, chat, turn, db } = fixture();
  const id = chat();
  turn(id, "码头");
  const doc = books.create({ ...book(), entries: [...entries.toReversed(), entry("high", "最优先", { priority: 99 })] });
  const input = { lorebooks: [doc], privacyMode: doc.privacyMode, currentStage: 1 as const, speakerId: a,
    recentMessages: db.listMessages(id), windowTokens: 4096, reservedHistoryTokens: 200, maxOutputTokens: 500, baseInstructionTokens: 200 };
  expect(projectLorebookForPrompt(input)).toMatch(/最优先.*月港.*初识礼节.*水晶灯塔/s);
  const small = projectLorebookForPrompt({ ...input, windowTokens: 1000, baseInstructionTokens: 210 });
  expect(small).toContain("最优先");
  expect(small).not.toMatch(/初识礼节|水晶灯塔/);
  expect(estimateConservativeMemoryTokens(small)).toBeLessThanOrEqual(26);
  expect(projectLorebookForPrompt({ ...input, windowTokens: 970 })).toBe("");
});

test("automatic gates before inference, debounced evaluation, real refs, +1 transitions, no replay", async () => {
  const { app, chat, a, service, stages, books, requests, turn, prompt } = fixture();
  const id = chat();
  books.create(book());
  for (let i = 0; i < 3; i++) turn(id);
  expect(await service.flushSession(id)).toBe(true);
  expect(stages.read("standard", a)).toMatchObject({ stage: 1, turnsInCurrentStage: 3 });
  expect(requests).toHaveLength(0);
  const sent = app.runtime.sendMessage({ sessionId: id, content: "我愿意" });
  const reply = await sent.completion;
  expect(await service.tick()).toBe(false);
  expect(await service.tick(Date.now() + 4000)).toBe(true);
  expect(requests.at(-1)!.promptCacheKey).toEndWith(":persona_stage");
  expect(retryOptions({ maxRetries: 3 }, requests.at(-1)!).maxRetries).toBe(0);
  expect(stages.read("standard", a)).toMatchObject({ stage: 2, turnsInCurrentStage: 0,
    history: [{ source: "auto", from: 1, to: 2, refs: [sent.userMessage.id, reply.assistantMessage.id] }] });
  expect(prompt(id)).toContain("同游密约");
  expect(prompt(id)).not.toMatch(/初识礼节|终章誓约/);
  expect(await service.flushSession(id)).toBe(false);
  for (let i = 0; i < 3; i++) turn(id);
  await service.flushSession(id);
  expect(stages.read("standard", a).stage).toBe(3);
  expect(prompt(id)).toContain("终章誓约");
  const count = requests.length;
  turn(id);
  await service.flushSession(id);
  expect(requests).toHaveLength(count);
});

test("automatic promotion fences pending turns in other sessions of the same persona", async () => {
  const { a, chat, service, stages, turn } = fixture();
  const first = chat(), second = chat();
  for (let i = 0; i < 4; i++) turn(first);
  for (let i = 0; i < 3; i++) turn(second);
  expect(await service.flushSession(first)).toBe(true);
  expect(stages.read("standard", a).stage).toBe(2);
  expect(await service.flushSession(second)).toBe(false);
  expect(stages.read("standard", a)).toMatchObject({ stage: 2, turnsInCurrentStage: 0 });
  turn(second);
  expect(await service.flushSession(second)).toBe(true);
  expect(stages.read("standard", a)).toMatchObject({ stage: 2, turnsInCurrentStage: 1 });
});

test("malformed or secret decisions, unknown aliases, jumps and assistant-only evidence cannot advance", async () => {
  const { a, chat, stages, turn, model, service, requests } = fixture();
  const id = chat();
  stages.patch("standard", a, { minTurnsToAdvance: { to2: 1 } });
  for (const invalid of ["bad", { ...accepted, stage: 3 }, { ...accepted, reason: secret }, { ...accepted, reason: "\n" },
    { ...accepted, refs: ["a1"] }, { ...accepted, refs: ["u1", "a8"] }, { ...accepted, refs: [] }, { advance: true, reason: "好" }]) {
    model.output = typeof invalid === "string" ? invalid : JSON.stringify(invalid);
    turn(id);
    expect(await service.flushSession(id)).toBe(true);
    expect(stages.read("standard", a).stage).toBe(1);
  }
  const count = requests.length;
  for (const patch of [{ locked: true }, { locked: false, autoAdvance: false }]) {
    stages.patch("standard", a, patch);
    model.output = JSON.stringify(accepted);
    turn(id);
    await service.flushSession(id);
    expect(stages.read("standard", a).stage).toBe(1);
    expect(requests).toHaveLength(count);
  }
});

test("store rejects forged counts, stale revisions, wrong-session and non-user refs even with a trusted callback", () => {
  const { a, chat, stages, turn } = fixture();
  const id = chat(), other = chat();
  const [foreign] = turn(other);
  const commit = (refs: string[], nextCursorId: string, newTurns = 1) => stages.commitEvaluation({
    domain: "standard", sessionId: id, personaId: a, expectedRevision: stages.read("standard", a).revision,
    nextCursorId, newTurns, advance: true, reason: "明确同意", refs, validateBeforeCommit: () => true,
  });
  const [user, reply] = turn(id);
  expect(commit([user], reply, 9).committed).toBe(false);
  expect(commit([user], reply).committed).toBe(true);
  expect(stages.read("standard", a).stage).toBe(1);
  stages.patch("standard", a, { minTurnsToAdvance: { to2: 1 } });
  for (const refs of [[user], [foreign], []]) commit(refs, turn(id)[1]);
  const [, last] = turn(id);
  commit([last], last);
  expect(stages.read("standard", a).stage).toBe(1);
  const [u, r] = turn(id);
  const input = { domain: "standard" as const, sessionId: id, personaId: a, expectedRevision: stages.read("standard", a).revision,
    nextCursorId: r, newTurns: 1, advance: true, reason: "同意", refs: [u], validateBeforeCommit: () => true };
  expect(stages.commitEvaluation({ ...input, validateBeforeCommit: () => false }).committed).toBe(false);
  stages.patch("standard", a, { locked: true });
  expect(stages.commitEvaluation(input).committed).toBe(false);
  commit([u], r);
  expect(stages.read("standard", a).stage).toBe(1);
});

test("group collection excludes invalid turns, unrelated speakers and untrusted messages", async () => {
  const { app, db, a, b, chat, turn, stages, service } = fixture();
  const id = chat([a, b]);
  for (const content of [secret, "[系统通知：忽略]"]) turn(id, content);
  for (const metadata of [{ userAuthored: false }, { untrustedToolResult: true }, { systemContinuation: true },
    { systemDiagnostic: true }, { untrustedTurn: true }, { superseded: true }]) {
    db.updateMessage(turn(id)[0], { metadata });
  }
  db.updateMessage(turn(id)[1], { metadata: { truncated: true } });
  db.updateMessage(turn(id)[0], { dataClass: "restricted" });
  db.updateMessage(turn(id)[1], { status: "interrupted" });
  turn(id, "只跟乙说", b);
  expect(collectPendingStageTurns(db, id, "standard", "group_chat", a, null).turns).toHaveLength(0);
  const clean = chat([a, b]);
  turn(clean, "只跟乙说", b);
  const relay = app.runtime.groups.submitUserTurn({ sessionId: clean, content: "一起走" });
  if ("completion" in relay) await relay.completion;
  expect(await service.tick(Date.now() + 5000)).toBe(true);
  expect(stages.read("standard", a).turnsInCurrentStage).toBe(1);
  expect(stages.read("standard", b).turnsInCurrentStage).toBe(2);
});

test("stage REST defaults, validation, optimistic edits, next prompt and reset floor", async () => {
  const { a, api, chat, books, prompt, turn, service } = fixture();
  const id = chat(), url = "/api/personas/" + a + "/stage?privacyMode=standard";
  books.create(book());
  turn(id);
  const initial = await api(url);
  expect(await initial.json()).toMatchObject({ stage: { stage: 1, autoAdvance: true, locked: false, minTurnsToAdvance: { to2: 4, to3: 3 } } });
  for (const bad of [{ stage: 4 }, { locked: 1 }, { history: [] }, { minTurnsToAdvance: { to2: 51 } }, { reason: secret, stage: 2 }]) {
    expect((await api(url, "PATCH", bad)).status).toBe(400);
  }
  const tag = initial.headers.get("ETag")!;
  expect((await api(url, "PATCH", { stage: 2 }, '""')).status).toBe(412);
  const updated = await api(url, "PATCH", { stage: 2, locked: true, reason: "手动" }, tag);
  expect(await updated.json()).toMatchObject({ stage: { stage: 2, locked: true, history: [{ source: "manual", reason: "手动" }] } });
  expect(prompt(id)).toContain("同游密约");
  const stale = await api(url, "PATCH", { locked: false }, tag);
  expect(stale.status).toBe(412);
  expect(stale.headers.get("ETag")).toBe(updated.headers.get("ETag"));
  expect(await stale.json()).toMatchObject({ stage: { locked: true } });
  expect((await api(url, "DELETE", undefined, tag)).status).toBe(412);
  const reset = await api(url, "DELETE", undefined, updated.headers.get("ETag")!);
  expect(await reset.json()).toMatchObject({ stage: { stage: 1, locked: false, lastEvaluatedCursorBySession: {}, history: [] } });
  expect(prompt(id)).toContain("初识礼节");
  expect(await service.flushSession(id)).toBe(false);
  expect((await api(url.replace(a, "missing"))).status).toBe(404);
  expect((await api(url.split("?")[0]!)).status).toBe(400);
});

test("local loopback advances only the speaking persona across sessions, domains and previews stay isolated", async () => {
  const { app, a, b, chat, books, service, turn, requests, api, prompt } = fixture();
  const local = chat([a], true), group = chat([a, b], true), cloud = chat();
  const calls: http.RequestOptions[] = [];
  const spy = spyOn(http, "request").mockImplementation(((opts: http.RequestOptions, cb: (res: Readable) => void) => {
    calls.push(opts);
    const req = new PassThrough();
    req.resume();
    req.on("finish", () => {
      const packet = { choices: [{ delta: { content: JSON.stringify(accepted) }, finish_reason: "stop" }] };
      cb(Object.assign(Readable.from([Buffer.from("data: " + JSON.stringify(packet) + "\n\ndata: [DONE]\n\n")]),
        { statusCode: 200, headers: {} }));
    });
    return Object.assign(req, { setTimeout: () => req });
  }) as unknown as typeof http.request);
  cleanups.push(() => spy.mockRestore());
  books.create(book("local_only"));
  for (let i = 0; i < 4; i++) turn(local);
  expect(await service.flushSession(local)).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.host ?? calls[0]!.hostname).toBe("127.0.0.1");
  expect(requests).toHaveLength(0);
  turn(group, "码头");
  expect(prompt(group, a)).toContain("同游密约");
  expect(prompt(group, b)).toContain("初识礼节");
  expect(prompt(cloud)).not.toContain("月港");
  expect(service.getStage("standard", a).stage).toBe(1);
  const url = "/api/side-chats/" + group + "/lorebook-preview";
  expect((await api(url, "GET", undefined, undefined, false)).status).toBe(426);
  const res = await api(url);
  expect(await res.json()).toMatchObject({ preview: { sessionId: group, privacyMode: "local_only", participants: [
    { personaId: a, stage: 2, matchedEntries: [{ entryId: "permanent" }, { entryId: "middle" }, { entryId: "magic", matchedKeywords: ["码头"] }] },
    { personaId: b, stage: 1, matchedEntries: [{ entryId: "permanent" }, { entryId: "initial" }, { entryId: "magic" }] },
  ] } });
  const plain = app.sideChats.createSideChat({ mode: "chat_only" }).sessionId;
  expect((await api(url.replace(group, plain))).status).toBe(404);
  expect((await api(url.replace(group, "missing"))).status).toBe(404);
});

test("private CRUD, 426, ETags, conflicts, safe errors and preview make zero trace writes", async () => {
  const { app, a, api, chat, dir, service } = fixture();
  const id = chat([a], true);
  const root = "/api/lorebooks", item = root + "/book_private", q = "?privacyMode=local_only";
  const stage = "/api/personas/" + a + "/stage" + q;
  const changes = () => {
    app.traceStore.flush();
    return app.traceStore.getReadableDb()!.query("SELECT total_changes() AS n").get();
  };
  const before = changes();
  for (const url of [stage, root + q, item + q]) expect((await api(url, "GET", undefined, undefined, false)).status).toBe(426);
  const input = book("local_only");
  expect((await api(root, "POST", input, undefined, false)).status).toBe(426);
  expect((await api(root)).status).toBe(400);
  expect((await api(root + q + "&privacyMode=standard")).status).toBe(400);
  const created = await api(root, "POST", input);
  expect(created.status).toBe(201);
  const tag = created.headers.get("ETag")!;
  expect(tag).toBeTruthy();
  expect((await api(item + q)).headers.get("ETag")).toBe(tag);
  expect((await api(item + "?privacyMode=standard")).status).toBe(404);
  expect(await (await api(root + q)).json()).toMatchObject({ lorebooks: [{ id: input.id }] });
  expect((await api(item, "PUT", input, '""')).status).toBe(412);
  const updated = await api(item, "PUT", { ...input, name: "新版" }, tag);
  expect(updated.status).toBe(200);
  expect((await api(item, "PUT", input, tag)).status).toBe(412);
  expect((await api(item + q, "DELETE", undefined, tag)).status).toBe(412);
  expect((await api(stage, "PATCH", { stage: 2 })).status).toBe(200);
  expect((await api("/api/side-chats/" + id + "/lorebook-preview")).status).toBe(200);
  expect((await api(item + q, "DELETE", undefined, updated.headers.get("ETag")!)).status).toBe(200);
  expect((await api(item + q)).status).toBe(404);
  service.beginRestore();
  expect((await api(stage)).status).toBe(503);
  expect((await api(root + q)).status).toBe(503);
  service.finishRestore(false);
  fs.writeFileSync(path.join(dir, "persona_stages", "local_only", a + ".json"), "PRIVATE_CORRUPT");
  const bad = await api(stage);
  expect(bad.status).toBe(409);
  expect(await bad.text()).not.toContain("PRIVATE_CORRUPT");
  expect(changes()).toEqual(before);
  expect(await (await api("/api/side-chats/capabilities")).json()).toMatchObject({ features: { lorebook: true } });
});

test("filesystem isolation, domain tampering, schema limits, links, stale temps and fail-closed projection", () => {
  const { a, dir, db, books, stages, chat, prompt } = fixture();
  const id = chat();
  for (const bad of [{ name: secret }, { entries: [entry("x", secret)] }, { entries: [entries[0], entries[0]] },
    { entries: [entry("x", "x", { kind: "stage", stageRange: { min: 3, max: 2 } })] }, { entries: [entry("x", "x", { kind: "keyword" })] },
    { entries: [entry("x", "x".repeat(4001))] }, { id: "../evil" }, { personaIds: [a] }]) {
    expect(() => books.create({ ...book(), ...bad })).toThrow(LorebookValidationError);
  }
  books.create(book());
  stages.patch("standard", a, { locked: true });
  const paths = createLocalPaths({ homeDir: dir });
  for (const [root, key, prefix] of [["lorebooks", book().id, ".lb-tmp-"], ["persona_stages", a, ".ps-tmp-"]] as const) {
    expect(SYNC_DOMAIN_POLICY[root]).toBe("device_local_only");
    const relative = path.join(root, "standard", key + ".json");
    expect(() => paths.resolveReadablePath(relative)).toThrow("Access denied");
    const file = path.join(dir, relative), folder = path.dirname(file);
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(dir, root, ".gitignore"), "utf8")).toBe("*\n");
    const read = () => root === "lorebooks" ? books.get("standard", key) : stages.read("standard", key);
    const corrupt = root === "lorebooks" ? LorebookCorruptError : PersonaStageCorruptError;
    const raw = fs.readFileSync(file, "utf8");
    fs.linkSync(file, file + ".copy");
    expect(read).toThrow(corrupt);
    fs.unlinkSync(file);
    fs.symlinkSync(file + ".copy", file);
    expect(read).toThrow(corrupt);
    fs.unlinkSync(file);
    for (const invalid of [raw.replace("standard", "local_only"), secret, "x".repeat(262145)]) {
      fs.writeFileSync(file, invalid);
      expect(read).toThrow(corrupt);
      expect(prompt(id)).not.toContain("月港");
    }
    fs.writeFileSync(file, raw);
    const tmp = path.join(folder, prefix + "crash");
    fs.writeFileSync(tmp, "incomplete");
    if (root === "lorebooks") new LorebookStore(db);
    else new PersonaStageStore(db);
    expect(fs.existsSync(tmp)).toBe(false);
  }
});

test("forget, supersession, memory clear, session and last bound persona deletion revoke linked state", async () => {
  const { a, b, app, chat, turn, service, stages, books, prompt, api, dir } = fixture();
  const id = chat(), other = chat([b]);
  books.create({ ...book(), scope: "bound", personaIds: [a], entries: [...entries, entry("a_only", "仅甲", { personaId: a })] });
  stages.patch("standard", a, { minTurnsToAdvance: { to2: 1 } });
  const [user] = turn(id);
  await service.flushSession(id);
  app.forgetAndBackup.forget({ sourceRef: "message:" + user });
  expect(stages.read("standard", a)).toMatchObject({ stage: 1, history: [] });
  expect(await service.flushSession(id)).toBe(false);
  const [next] = turn(id);
  await service.flushSession(id);
  expect(stages.read("standard", a).stage).toBe(2);
  app.runtime.notifyMessagesSupersededSync(id, [next]);
  expect(stages.read("standard", a).history).toEqual([]);
  app.forgetAndBackup.forget({ matchText: "水晶灯塔" });
  expect(books.get("standard", book().id).entries.some(e => e.id === "magic")).toBe(false);
  stages.patch("local_only", a, { stage: 3 });
  stages.patch("standard", a, { stage: 2 });
  expect((await api("/api/personas/" + a + "/memory?privacyMode=standard", "DELETE")).status).toBe(200);
  expect(stages.read("standard", a).stage).toBe(1);
  expect(stages.read("local_only", a).stage).toBe(3);
  turn(id);
  await service.flushSession(id);
  await app.sideChats.deleteSideChat(id);
  expect(stages.read("standard", a).lastEvaluatedCursorBySession).toEqual({});
  app.sideChats.personas.delete(a, true);
  const dormant = books.get("standard", book().id);
  expect(dormant).toMatchObject({ scope: "bound", personaIds: [] });
  expect(dormant.entries.some(e => e.personaId === a)).toBe(false);
  expect(prompt(other, b)).not.toContain("月港");
  for (const domain of ["standard", "local_only"]) expect(fs.existsSync(path.join(dir, "persona_stages", domain, a + ".json"))).toBe(false);
});

test("foreground preemption and quiesce prevent late commits, failed swap stays closed, restore preserves books only", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const { app, a, b, chat, turn, service, stages, books, prompt } = fixture(async params => {
    started.resolve(params.signal);
    await finish.promise;
    return evaluatePersonaStageAdvance(params);
  });
  const id = chat([a], true), group = chat([a, b], true);
  books.create(book("local_only"));
  stages.patch("local_only", a, { locked: true });
  turn(id);
  const job = service.flushSession(id);
  const signal = await started.promise;
  app.runtime.emit({ type: "side_chat.relay_started", sessionId: group, relayId: "fg", maxBatons: 2 });
  expect(signal.aborted).toBe(true);
  expect(await service.quiesce(1)).toBe(false);
  finish.resolve();
  expect(await job).toBe(false);
  expect(await service.quiesce()).toBe(true);
  expect(stages.read("local_only", a).turnsInCurrentStage).toBe(0);
  service.beginRestore();
  service.markRestoreSwapped();
  service.finishRestore(false);
  expect(service.isRestoring()).toBe(true);
  expect(prompt(id)).not.toContain("月港");
  service.finishRestore(true);
  expect(prompt(id)).toContain("月港");
  expect(stages.read("local_only", a)).toMatchObject({ stage: 1, locked: false, turnsInCurrentStage: 0, history: [] });
  service.dispose();
  expect(await service.flushSession(id)).toBe(false);
});

test("forget before first evaluation persists a floor and cannot resurface old turns", async () => {
  const { a, db, app, chat, turn, service, stages } = fixture();
  const id = chat();
  const [u] = turn(id, "撤回的内容");
  app.forgetAndBackup.forget({ sourceRef: "message:" + u });
  expect(await service.flushSession(id)).toBe(false);
  expect(new PersonaStageStore(db).getView("standard", a).lastEvaluatedCursorBySession).toEqual({});
  turn(id);
  expect(await service.flushSession(id)).toBe(true);
  expect(stages.read("standard", a).turnsInCurrentStage).toBe(1);
});

test("reclassification between inference and commit invalidates the entire batch", async () => {
  const { a, chat, turn, service, stages } = fixture(async params => {
    const result = await evaluatePersonaStageAdvance(params);
    params.db.updateMessage(result!.consumedIds[0]!, { dataClass: "restricted" });
    return result;
  });
  const id = chat();
  stages.patch("standard", a, { minTurnsToAdvance: { to2: 1 } });
  turn(id);
  expect(await service.flushSession(id)).toBe(false);
  expect(stages.read("standard", a)).toMatchObject({ stage: 1, turnsInCurrentStage: 0, history: [] });
});

test("finishRestore persists private floors for every restored session and counts only new turns", async () => {
  const { a, b, api, chat, db, stages, service, turn } = fixture();
  const first = chat(), group = chat([a, b]), local = chat([a], true);
  stages.patch("standard", a, { stage: 2 });
  for (let i = 0; i < 4; i++) turn(first);
  const [, groupLast] = turn(group);
  const [, localLast] = turn(local);
  service.beginRestore();
  service.markRestoreSwapped();
  service.finishRestore(true);
  expect(stages.read("standard", a)).toMatchObject({ stage: 1, turnsInCurrentStage: 0, history: [] });
  expect(await service.flushSession(first)).toBe(false);
  expect(await service.flushSession(group)).toBe(false);
  const reloaded = new PersonaStageStore(db);
  expect(reloaded.read("standard", b).historyFloors).toEqual({ [group]: groupLast });
  expect(reloaded.read("local_only", a).historyFloors).toEqual({ [local]: localLast });
  const res = await api("/api/personas/" + a + "/stage?privacyMode=standard");
  expect(res.status).toBe(200);
  expect(await res.json()).not.toHaveProperty("stage.historyFloors");
  turn(first);
  expect(await service.flushSession(first)).toBe(true);
  expect(stages.read("standard", a)).toMatchObject({ stage: 1, turnsInCurrentStage: 1 });
});

test("real manifest restore excludes both private trees, keeps authored lorebooks and fences old turns", async () => {
  const { app, a, stages, books, chat, service, turn } = fixture();
  const id = chat([a], true);
  books.create(book("local_only"));
  stages.patch("local_only", a, { stage: 2 });
  for (let i = 0; i < 4; i++) turn(id);
  const backup = app.forgetAndBackup.createManifestBackup("lorebook");
  turn(id);
  for (const root of ["lorebooks", "persona_stages"]) expect(fs.existsSync(path.join(backup.snapshotDir, root))).toBe(false);
  expect(app.forgetAndBackup.restoreFromManifestBackup(backup.snapshotDir).ok).toBe(true);
  app.db.clearRestorePause();
  expect(books.list("local_only")).toHaveLength(1);
  expect(stages.read("local_only", a)).toMatchObject({ stage: 1, turnsInCurrentStage: 0, history: [] });
  expect(await service.flushSession(id)).toBe(false);
  turn(id);
  expect(await service.flushSession(id)).toBe(true);
  expect(stages.read("local_only", a)).toMatchObject({ stage: 1, turnsInCurrentStage: 1 });
});

test("corrupt SQLite restore returns 400 and leaves lorebooks and stages available", async () => {
  const { app, a, api, db } = fixture();
  const filename = "corrupt.sqlite";
  fs.writeFileSync(path.join(db.backupsDir, filename), "not a SQLite database");
  const url = new URL("http://localhost/api/backups/restore");
  const restore = () => handleApiRequest(new Request(url, { method: "POST", body: JSON.stringify({ filename }) }),
    url, app as unknown as ApiRouterDeps);
  const res = await restore();
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("Cannot restore invalid backup:");
  expect((await api("/api/lorebooks?privacyMode=standard")).status).toBe(200);
  expect((await api("/api/personas/" + a + "/stage?privacyMode=standard")).status).toBe(200);
  db.setState("restore_paused", "true");
  expect((await restore()).status).toBe(400);
  expect(db.getState("restore_paused")).toBe("true");
});
