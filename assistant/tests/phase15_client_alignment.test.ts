import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ManagedSecretName, SecretStoreBackend } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

const migrationsDir = path.resolve(import.meta.dir, "..", "migrations");
const cleanupDirs: string[] = [];
const cleanupApps: Array<{ workSessions: { quiesce: () => Promise<unknown> }; shutdown: () => void }> = [];

class MemorySecretStore implements SecretStoreBackend {
  public readonly kind = "local_file" as const;
  private readonly values = new Map<ManagedSecretName, string>();
  public get(account: ManagedSecretName): string | null { return this.values.get(account) ?? null; }
  public set(account: ManagedSecretName, value: string): void { this.values.set(account, value); }
  public delete(account: ManagedSecretName): void { this.values.delete(account); }
}

afterEach(async () => {
  for (const app of cleanupApps.splice(0)) {
    await app.workSessions.quiesce().catch(() => undefined);
    app.shutdown();
  }
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createApp() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-p15-"));
  cleanupDirs.push(dataDir);
  const config = {
    ...loadConfig([], { ASSISTANT_DATA_DIR: dataDir, ASSISTANT_PROVIDER: "mock" }),
    dataDir,
    migrationsDir,
    port: 0,
  };
  const app = bootstrapAssistant(config, {
    secretStore: new MemorySecretStore(),
    disableBackgroundTimers: true,
  });
  cleanupApps.push(app);
  return { app, dataDir };
}

describe("Phase 1.5 — Mac Client Alignment (Object Registry, Durable Pins, If-Match Conflicts & 1C Vault API)", () => {
  test("object_registry & rail_user_prefs keep pinned workspace files intact across Finder/Obsidian renames (inode & hash)", async () => {
    const { app } = createApp();
    app.workspace.writeFile("notes/draft.md", "# Draft Spec\nKeep this pinned across renames.\n");

    // 1. Initial file list assigns stable objectId + contentHash.
    const list1 = (await (await fetch(`${app.server.url}/api/workspace/files`)).json()) as {
      files: Array<{ path: string; objectId?: string; contentHash?: string }>;
    };
    const file1 = list1.files.find((f) => f.path === "notes/draft.md");
    expect(file1?.objectId?.startsWith("obj_")).toBe(true);
    expect(file1?.contentHash).toBeTruthy();

    // 2. Pin it durably in rail_user_prefs.
    const pinResp = await fetch(`${app.server.url}/api/rail/prefs`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ objectId: file1!.objectId, pinned: true }),
    });
    expect(pinResp.status).toBe(200);

    // 3. Rename the file externally (preserves APFS/POSIX inode) -> objectId & pin survive!
    fs.mkdirSync(path.join(app.workspace.workspaceDir, "docs"), { recursive: true });
    fs.renameSync(
      path.join(app.workspace.workspaceDir, "notes/draft.md"),
      path.join(app.workspace.workspaceDir, "docs/final_spec.md"),
    );

    const list2 = (await (await fetch(`${app.server.url}/api/workspace/files`)).json()) as {
      files: Array<{ path: string; objectId?: string }>;
    };
    const renamed = list2.files.find((f) => f.path === "docs/final_spec.md");
    expect(renamed?.objectId).toBe(file1!.objectId);

    // 4. Copy + delete (new inode, same contentHash) -> fallback hash match ALSO preserves objectId!
    const oldFull = path.join(app.workspace.workspaceDir, "docs/final_spec.md");
    const newFull = path.join(app.workspace.workspaceDir, "docs/archived_spec.md");
    fs.writeFileSync(newFull, fs.readFileSync(oldFull));
    fs.unlinkSync(oldFull);

    const list3 = (await (await fetch(`${app.server.url}/api/workspace/files`)).json()) as {
      files: Array<{ path: string; objectId?: string }>;
    };
    const hashMoved = list3.files.find((f) => f.path === "docs/archived_spec.md");
    expect(hashMoved?.objectId).toBe(file1!.objectId);

    const prefsRes = (await (await fetch(`${app.server.url}/api/rail/prefs`)).json()) as {
      prefs: Array<{ objectId: string; pinned: boolean }>;
      objects: Array<{ objectId: string; currentPath: string | null }>;
    };
    expect(prefsRes.prefs.some((p) => p.objectId === file1!.objectId && p.pinned)).toBe(true);
    expect(prefsRes.objects.find((o) => o.objectId === file1!.objectId)?.currentPath).toBe("docs/archived_spec.md");

    // 5. object_links stores directed object relationships.
    const ruleObj = app.objectRegistry.ensureObject({ kind: "rule", stableKey: "rule_1", title: "Spec Rule" });
    app.objectRegistry.addLink(file1!.objectId!, ruleObj.objectId, "referenced_by");
    expect(app.objectRegistry.listLinks(file1!.objectId!).length).toBe(1);
  });

  test("If-Match detects external edits across workspace files, identity docs & 1C Vault and resolves conflicts cleanly", async () => {
    const { app } = createApp();

    // --- A. Workspace file If-Match 409 + conflict copy + force overwrite ---
    app.workspace.writeFile("notes/plan.md", "Version 1\n");
    const fileDetailResp = await fetch(`${app.server.url}/api/workspace/file?path=notes/plan.md`);
    expect(fileDetailResp.headers.get("ETag")).toBeTruthy();
    const fileDetail = (await fileDetailResp.json()) as { contentHash: string; content: string };

    // External editor updates file on disk.
    fs.writeFileSync(path.join(app.workspace.workspaceDir, "notes/plan.md"), "Version 2 from Obsidian\n", "utf8");

    const stalePut = await fetch(`${app.server.url}/api/workspace/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${fileDetail.contentHash}"` },
      body: JSON.stringify({ path: "notes/plan.md", content: "My draft from Mac UI\n" }),
    });
    expect(stalePut.status).toBe(409);
    const conflictBody = (await stalePut.json()) as {
      conflict: boolean; diskContent: string; diskHash: string; conflictPath: string;
    };
    expect(conflictBody.conflict).toBe(true);
    expect(conflictBody.diskContent).toContain("Version 2 from Obsidian");
    expect(conflictBody.conflictPath).toContain(".conflict.");
    // External file untouched; draft preserved in conflict copy.
    expect(app.workspace.readFile("notes/plan.md").content).toContain("Version 2 from Obsidian");
    expect(app.workspace.readFile(conflictBody.conflictPath).content).toContain("My draft from Mac UI");

    // Blind force save is forbidden (409); saving merged content with latest diskHash succeeds.
    const forcePut = await fetch(`${app.server.url}/api/workspace/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "notes/plan.md", content: "Merged final version\n", force: true }),
    });
    expect(forcePut.status).toBe(409);

    const checkedMergePut = await fetch(`${app.server.url}/api/workspace/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${conflictBody.diskHash}"` },
      body: JSON.stringify({ path: "notes/plan.md", content: "Merged final version\n" }),
    });
    expect(checkedMergePut.status).toBe(200);
    expect(app.workspace.readFile("notes/plan.md").content).toBe("Merged final version\n");

    // --- B. Identity doc If-Match 409 ---
    const idGet = (await (await fetch(`${app.server.url}/api/identity/USER.md`)).json()) as { contentHash: string };
    app.identity.update("USER.md", "# User\nExternal editor change.", "user_ui", "external", []);
    const staleIdPut = await fetch(`${app.server.url}/api/identity/USER.md`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${idGet.contentHash}"` },
      body: JSON.stringify({ content: "# User\nStale UI draft." }),
    });
    expect(staleIdPut.status).toBe(409);
    expect(app.identity.read("USER.md")).toContain("External editor change.");

    // --- C. 1C Cognitive Vault CRUD + If-Match 409 + Conflict Resolution ---
    const created = app.cognitiveIndex.upsertRuleAndSync({
      id: "rule_p15_edit",
      key: "summary.tone",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      title: "摘要语气",
      body: "保持简明扼要。",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.reason);

    const vaultList1 = (await (await fetch(`${app.server.url}/api/cognitive/docs`)).json()) as {
      docs: Array<{ id: string; contentHash: string; body: string }>;
      conflicts: Array<{ relPath: string }>;
    };
    const ruleDoc = vaultList1.docs.find((d) => d.id === "rule_p15_edit");
    expect(ruleDoc?.body).toBe("保持简明扼要。");
    expect(vaultList1.conflicts.length).toBe(0);

    // Simulate external Obsidian edit directly on the `.md` file.
    const rawDisk = fs.readFileSync(created.document.filePath, "utf8");
    fs.writeFileSync(created.document.filePath, rawDisk.replace("保持简明扼要。", "Obsidian 手动修改：先给结论。"), "utf8");

    // Editing from Mac UI with stale expectedHash -> HTTP 409 + `.conflict.*.md` surfaced in GET /api/cognitive/docs!
    const staleVaultPut = await fetch(`${app.server.url}/api/cognitive/docs/rule_p15_edit`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${ruleDoc!.contentHash}"` },
      body: JSON.stringify({ body: "Mac UI 草稿：补充三点依据。" }),
    });
    expect(staleVaultPut.status).toBe(409);
    const vaultConflict = (await staleVaultPut.json()) as { conflict: boolean; diskContent: string; conflictPath: string };
    expect(vaultConflict.conflict).toBe(true);
    expect(vaultConflict.diskContent).toContain("先给结论");

    const vaultList2 = (await (await fetch(`${app.server.url}/api/cognitive/docs`)).json()) as {
      conflicts: Array<{ relPath: string; localBody: string; conflictBody: string; localHash: string; conflictHash: string }>;
    };
    expect(vaultList2.conflicts.length).toBe(1);
    expect(vaultList2.conflicts[0]!.localBody).toContain("先给结论");
    expect(vaultList2.conflicts[0]!.conflictBody).toContain("三点依据");

    // Resolve conflict by saving merged content -> conflict file removed, merged text live & indexed!
    const resolveResp = await fetch(`${app.server.url}/api/cognitive/conflicts/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conflictRelPath: vaultList2.conflicts[0]!.relPath,
        action: "save_merged",
        mergedBody: "先给结论，再补充三点依据。",
        expectedLocalHash: vaultList2.conflicts[0]!.localHash,
        expectedConflictHash: vaultList2.conflicts[0]!.conflictHash,
      }),
    });
    expect(resolveResp.status).toBe(200);

    const vaultList3 = (await (await fetch(`${app.server.url}/api/cognitive/docs`)).json()) as {
      docs: Array<{ id: string; body: string }>;
      conflicts: Array<{ relPath: string }>;
    };
    expect(vaultList3.conflicts.length).toBe(0);
    expect(vaultList3.docs.find((d) => d.id === "rule_p15_edit")?.body).toBe("先给结论，再补充三点依据。");
  });
});
