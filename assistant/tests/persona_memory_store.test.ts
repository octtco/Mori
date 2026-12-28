import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PersonaMemoryCorruptError,
  PersonaMemoryPreconditionError,
  PersonaMemoryStore,
} from "../src/agent/execution/persona_memory_store.ts";
import { isSensitiveLocalPath } from "../src/agent/tools/local_paths.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function createApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pm-store-"));
  const app = bootstrapAssistant(
    { ...loadConfig(["--data-dir", dir]), host: "127.0.0.1", port: 0, providerMode: "mock" },
    { disableBackgroundTimers: true, disableHttpServer: true },
  );
  cleanup.push(() => {
    app.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { app, dir };
}

describe("Batch 2 — PersonaMemoryStore Safety, Isolation & Caps", () => {
  test("stores files strictly outside personas/ & memory/, enforces 0700/0600, .gitignore, local_paths & backup.py rules", () => {
    const { app, dir } = createApp();
    const card = app.sideChats.personas.save({ name: "林晚", content: "知性" });
    const store = new PersonaMemoryStore(app.db);

    // Passive read creates ZERO files.
    const emptyView = store.getView("standard", card.id);
    expect(emptyView.revision).toBe(0);
    expect(emptyView.direct).toEqual([]);
    expect(fs.existsSync(path.join(dir, "persona_memory"))).toBe(false);

    const scope = "a".repeat(32);
    const doc = store.registerSource("standard", card.id, {
      sessionId: "sess_1",
      kind: "direct",
      firstEligibleId: "msg_1",
      bindingScope: scope,
    })!;
    expect(doc.revision).toBe(1);

    const root = path.join(dir, "persona_memory");
    const file = path.join(root, "standard", `${card.id}.md`);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(path.join(root, ".gitignore"), "utf8")).toBe("*\n");
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    // PersonaStore.list() and MarkdownVault remain untouched.
    expect(app.sideChats.personas.list().map((p) => p.id)).toEqual([card.id]);
    expect(fs.existsSync(path.join(dir, "memory", "persona_memory"))).toBe(false);

    // Main assistant file tools block persona_memory segment.
    expect(isSensitiveLocalPath(file)).toBe(true);
    expect(isSensitiveLocalPath("/Users/test/data/assistant/persona_memory/local_only/a.md")).toBe(true);

    // Data git backup script excludes assistant/persona_memory/.
    const backupPy = fs.readFileSync(path.resolve(import.meta.dir, "../../pipeline/store/backup.py"), "utf8");
    expect(backupPy).toContain("assistant/persona_memory/");
  });

  test("rejects symlinks, hardlinks, identity/domain mismatches, corrupt JSON, and embedded secrets fail-closed", () => {
    const { app, dir } = createApp();
    const a = app.sideChats.personas.save({ name: "A", content: "A" });
    const b = app.sideChats.personas.save({ name: "B", content: "B" });
    const store = new PersonaMemoryStore(app.db);
    const scope = "b".repeat(32);

    const docA = store.registerSource("standard", a.id, {
      sessionId: "sess_a",
      kind: "direct",
      firstEligibleId: "msg_1",
      bindingScope: scope,
    })!;
    const fileA = path.join(dir, "persona_memory", "standard", `${a.id}.md`);

    // Secret entry rejected before write.
    expect(() => store.commitDistillation({
      domain: "standard",
      personaId: a.id,
      sessionId: "sess_a",
      expectedGeneration: docA.generation,
      expectedCursorId: null,
      expectedBindingScope: scope,
      nextCursorId: "msg_2",
      newEntries: [{
        source: "sess_a",
        refs: ["msg_1"],
        batchRange: ["msg_1", "msg_2"],
        kind: "casual_fact",
        sensitivity: "secret_only",
        text: "我的 key 是 sk-" + "a".repeat(32),
      }],
    })).toThrow(PersonaMemoryCorruptError);

    // Symlink attack fails closed.
    const symlinkTarget = path.join(dir, "persona_memory", "standard", `${b.id}.md`);
    fs.symlinkSync(fileA, symlinkTarget);
    expect(() => store.read("standard", b.id)).toThrow(PersonaMemoryCorruptError);
    fs.unlinkSync(symlinkTarget);

    // Hardlink attack fails closed.
    fs.linkSync(fileA, symlinkTarget);
    expect(() => store.read("standard", b.id)).toThrow(PersonaMemoryCorruptError);
    fs.unlinkSync(symlinkTarget);

    // Copying A's file to B fails identity check; copying to local_only fails domain check.
    fs.copyFileSync(fileA, symlinkTarget);
    expect(() => store.read("standard", b.id)).toThrow(PersonaMemoryCorruptError);
    fs.unlinkSync(symlinkTarget);

    const localDir = path.join(dir, "persona_memory", "local_only");
    fs.mkdirSync(localDir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(fileA, path.join(localDir, `${a.id}.md`));
    expect(() => store.read("local_only", a.id)).toThrow(PersonaMemoryCorruptError);

    // Corrupt file fails closed and is NOT overwritten by registerSource.
    fs.writeFileSync(fileA, "# Persona Memory\nnot valid json", { mode: 0o600 });
    expect(() => store.read("standard", a.id)).toThrow(PersonaMemoryCorruptError);
    expect(store.registerSource("standard", a.id, {
      sessionId: "sess_new",
      kind: "direct",
      firstEligibleId: "msg_99",
      bindingScope: scope,
    })).toBeNull();
    expect(fs.readFileSync(fileA, "utf8")).toContain("not valid json");
  });

  test("enforces entry/char caps while preserving active cursors, and checks ETag versionToken on clear", () => {
    const { app } = createApp();
    const a = app.sideChats.personas.save({ name: "A", content: "A" });
    const store = new PersonaMemoryStore(app.db);
    const scope = "c".repeat(32);

    let doc = store.registerSource("standard", a.id, {
      sessionId: "sess_1",
      kind: "direct",
      firstEligibleId: "msg_0",
      bindingScope: scope,
    })!;

    // Push 40 entries across batches -> capped at 32 while cursor remains intact.
    for (let batch = 0; batch < 10; batch += 1) {
      const start = `msg_${batch * 4 + 1}`;
      const end = `msg_${batch * 4 + 4}`;
      const res = store.commitDistillation({
        domain: "standard",
        personaId: a.id,
        sessionId: "sess_1",
        expectedGeneration: doc.generation,
        expectedCursorId: doc.sources[0]!.cursorId,
        expectedBindingScope: scope,
        nextCursorId: end,
        newEntries: Array.from({ length: 4 }, (_, i) => ({
          source: "sess_1",
          refs: [start],
          batchRange: [start, end] as [string, string],
          kind: i === 0 ? "preference" as const : "casual_fact" as const,
          sensitivity: "discreet_ok" as const,
          text: `事实条目 ${batch}-${i}：这是用于验证容量裁剪与优先级保留的测试记录。`,
        })),
      });
      expect(res.committed).toBe(true);
      doc = store.read("standard", a.id)!;
    }

    expect(doc.entries.length).toBeLessThanOrEqual(32);
    expect(doc.sources[0]!.cursorId).toBe("msg_40");
    // Preferences should be prioritized over casual_fact during eviction.
    expect(doc.entries.filter((e) => e.kind === "preference").length).toBe(10);

    // Precondition check on clearDomain (412).
    const view = store.getView("standard", a.id);
    expect(() => store.clearDomain("standard", a.id, "stale-token")).toThrow(PersonaMemoryPreconditionError);
    const cleared = store.clearDomain("standard", a.id, view.versionToken);
    expect(cleared.cleared).toBe(true);
    expect(cleared.versionToken).not.toBe(view.versionToken);
    const afterClear = store.read("standard", a.id)!;
    expect(afterClear.generation).not.toBe(doc.generation);
    expect(afterClear.entries).toEqual([]);
    expect(afterClear.sources).toEqual([]);
  });
});
