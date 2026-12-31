import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import { ReversibleWorkspace } from "../src/agent/tools/workspace.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { projectPersonaMemoryForPrompt } from "../src/agent/execution/persona_memory_prompt.ts";
import type { PersonaMemoryDocument } from "../src/agent/execution/persona_memory_store.ts";
import { LiveSlotDescriptorRegistry } from "../src/agent/execution/side_chat_model.ts";
import { WorkControlConflictError } from "../src/agent/execution/work_sessions.ts";
import { formatConstraintsForPromptWithMeta, resolveConstraints } from "../src/agent/cognition/constraint_resolver.ts";
import { buildConversationItems, TURN_CONTEXT_SNAPSHOT_SECURITY_VERSION, type ContextMessage } from "../src/agent/core/context_builder.ts";
import { OpenAIResponsesProvider } from "../src/agent/providers/openai.ts";
import type { RunningAssistantServer } from "../src/agent/server/server.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";

const tempDirs: string[] = [];
const runningApps: Array<BootstrappedAssistant<RunningAssistantServer | null>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (runningApps.length) runningApps.pop()?.shutdown();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function startTestApp(providerOverride?: ModelProvider) {
  const dataDir = makeTempDir("alcor-p1-safety-");
  const secretStore = new LocalFileSecretStore(dataDir);
  const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {
    ASSISTANT_API_TOKEN: "p1-test-token",
  });
  const provider: ModelProvider = providerOverride ?? {
    name: "openai",
    model: "gpt-4.1",
    isMock: false,
    async *stream(_req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
      yield { type: "delta", text: "诊断完成。" };
      yield {
        type: "completed",
        text: "诊断完成。",
        usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 },
        finishReason: "stop",
      };
    },
  };
  const app = bootstrapAssistant(config, {
    secretStore,
    provider,
    disableBackgroundTimers: true,
  });
  LiveSlotDescriptorRegistry.register(app.gateway, "companion", {
    protocol: "openai_responses",
    baseUrl: "https://api.openai.com/v1",
  });
  runningApps.push(app);
  const baseUrl = app.server!.url;
  const headers = {
    Authorization: "Bearer p1-test-token",
    "Content-Type": "application/json",
    "X-Alcor-Capabilities": "side_chat_v2, persona_memory, group_memory_toggle",
  };
  return { app, dataDir, baseUrl, headers };
}

describe("Phase 1 Trust & Safety Foundation", () => {
  test("partial writes leave no staged vault or workspace documents", () => {
    const dir = makeTempDir("alcor-write-failure-");
    const vault = new MarkdownVault(dir);
    const workspaceDir = path.join(dir, "workspace");
    const workspace = new ReversibleWorkspace({ workspaceDir, snapshotsDir: path.join(dir, "history") });
    const file = path.join(workspaceDir, "note.md");
    fs.writeFileSync(file, "original");
    const hash = new Bun.CryptoHasher("sha256").update("original").digest("hex");
    const write = fs.writeFileSync;
    try {
      fs.writeFileSync = (target) => {
        write(target, "partial");
        throw new Error("Simulated ENOSPC");
      };
      expect(() => vault.upsertRule({
        key: "staging", scope: {}, visibility: { kind: "global" }, body: "Use short sentences.",
      })).toThrow("Simulated ENOSPC");
      expect(() => workspace.writeFileWithHashCheck("note.md", "changed", hash, 1024)).toThrow("Simulated ENOSPC");
    } finally {
      fs.writeFileSync = write;
    }
    expect(fs.readdirSync(vault.rulesDir)).toEqual([]);
    expect(fs.readdirSync(workspaceDir)).toEqual(["note.md"]);
    expect(fs.readFileSync(file, "utf8")).toBe("original");
  });

  test("P1-B: memory_search tool propagates restricted dataClass from activeDirectory episodes", async () => {
    const { app } = startTestApp();
    const main = app.db.getOrCreatePrimaryBotSession();

    // Insert a restricted episode that appears in activeDirectory when a search query returns 0 direct hits.
    app.cognitiveIndex.upsertWikiPageAndSync({
      slug: "private_health_record",
      entityKey: "private_health_record",
      title: "Private Health Record",
      currentSection: "Restricted diagnosis details kept strictly local.",
      scope: { domain: "health" },
      visibility: { kind: "global" },
      classification: "restricted",
    });
    app.cognitiveIndex.upsertNoteAndSync({
      slug: "coffee_preference",
      title: "Coffee preference",
      body: "Prefers black pour-over coffee in the morning.",
      visibility: { kind: "global" },
    });

    const tools = app.memoryStore.createTools();
    const searchTool = tools.find((t) => t.descriptor.name === "memory_search");
    expect(searchTool).toBeDefined();

    // 1. Zero-hit fallback populates activeDirectory containing the restricted Wiki page -> MUST stay "restricted"!
    const fallbackResult = await searchTool!.execute(
      { query: "unmatched_token_xyz", limit: 5 },
      {
        sessionId: main.id,
        idempotencyKey: "p1_search_1",
        contextDataClass: "restricted",
      },
    );
    expect(fallbackResult.dataClass).toBe("restricted");

    // 2. Direct hit on restricted Wiki page -> MUST stay "restricted"!
    const directResult = await searchTool!.execute(
      { query: "health", limit: 5 },
      {
        sessionId: main.id,
        idempotencyKey: "p1_search_2",
        contextDataClass: "restricted",
      },
    );
    expect(directResult.dataClass).toBe("restricted");

    // 3. Direct hit on personal-only note -> stays "personal".
    const personalResult = await searchTool!.execute(
      { query: "coffee", limit: 5 },
      {
        sessionId: main.id,
        idempotencyKey: "p1_search_3",
        contextDataClass: "restricted",
      },
    );
    expect(personalResult.dataClass).toBe("personal");
  });

  test("P1-C: PUT /api/workspace/file enforces 512 KiB limit, requireExisting 404, 428 precondition, 409 conflict, and createNew", async () => {
    const { dataDir, baseUrl, headers } = startTestApp();
    const wsRoot = path.join(dataDir, "workspace");
    fs.mkdirSync(wsRoot, { recursive: true });

    // 1. Oversized file on disk (> 524,288 bytes) rejects edits with 413 even when incoming body is tiny.
    const bigRel = "oversized.txt";
    fs.writeFileSync(path.join(wsRoot, bigRel), "a".repeat(524_289), "utf8");
    const bigRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: bigRel, content: "tiny", requireExisting: true, expectedHash: "fake" }),
    });
    expect(bigRes.status).toBe(413);
    const bigJson = (await bigRes.json()) as { code?: string };
    expect(bigJson.code).toBe("FILE_TOO_LARGE_READONLY");

    // 2. Oversized incoming payload also rejected with 413.
    const bigInRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "new_big.txt", content: "b".repeat(524_289), createNew: true }),
    });
    expect(bigInRes.status).toBe(413);

    // 3. requireExisting on deleted/missing file returns 404 FILE_DELETED.
    const missingRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "gone.md", content: "draft", requireExisting: true, expectedHash: "abc" }),
    });
    expect(missingRes.status).toBe(404);
    expect(((await missingRes.json()) as { code?: string }).code).toBe("FILE_DELETED");

    // 4. createNew creates the file cleanly, and a second createNew fails with 409 FILE_ALREADY_EXISTS.
    const createRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "notes.md", content: "hello v1", createNew: true }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { contentHash: string };
    expect(created.contentHash).toBeTruthy();

    const dupCreate = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "notes.md", content: "overwrite?", createNew: true }),
    });
    expect(dupCreate.status).toBe(409);
    expect(((await dupCreate.json()) as { code?: string }).code).toBe("FILE_ALREADY_EXISTS");

    // 5. requireExisting without expectedHash returns 428 PRECONDITION_REQUIRED.
    const noHashRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "notes.md", content: "v2", requireExisting: true }),
    });
    expect(noHashRes.status).toBe(428);

    // 6. Stale expectedHash returns 409 conflict with fresh diskHash + diskContent; retrying with diskHash succeeds.
    fs.writeFileSync(path.join(wsRoot, "notes.md"), "external obsidian edit", "utf8");
    const conflictRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "notes.md", content: "my draft", requireExisting: true, expectedHash: created.contentHash }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictJson = (await conflictRes.json()) as { conflict: boolean; diskHash: string; diskContent: string };
    expect(conflictJson.conflict).toBe(true);
    expect(conflictJson.diskContent).toBe("external obsidian edit");

    const retryRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "notes.md", content: "merged clean", requireExisting: true, expectedHash: conflictJson.diskHash }),
    });
    expect(retryRes.status).toBe(200);
    expect(fs.readFileSync(path.join(wsRoot, "notes.md"), "utf8")).toBe("merged clean");
  });

  test("P1-D: systemDiagnostic isolates diagnostics from attachments, steer, and learning", async () => {
    const { app, baseUrl, headers } = startTestApp();
    const main = app.db.getOrCreatePrimaryBotSession();

    // Reject attachments/images when systemDiagnostic is true.
    const badImgRes = await fetch(`${baseUrl}/api/sessions/${main.id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        content: "diagnose",
        systemDiagnostic: true,
        images: [{ workspacePath: "a.png", basename: "a.png", mimeType: "image/png", sizeBytes: 100 }],
      }),
    });
    expect(badImgRes.status).toBe(400);

    // Reject steerIfActive when systemDiagnostic is true.
    const badSteerRes = await fetch(`${baseUrl}/api/sessions/${main.id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "diagnose", systemDiagnostic: true, steerIfActive: true }),
    });
    expect(badSteerRes.status).toBe(400);

    // Valid systemDiagnostic persists messages with learningEligible: false & systemDiagnostic: true.
    const okRes = await fetch(`${baseUrl}/api/sessions/${main.id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "请自检刚才为何失败", systemDiagnostic: true }),
    });
    expect(okRes.status).toBe(202);
    const msgs = app.db.listMessages(main.id);
    const userMsg = msgs.find((m) => m.role === "user" && m.content.includes("请自检"));
    expect(userMsg).toBeDefined();
    const userMeta = userMsg!.metadata ?? {};
    expect(userMeta.systemDiagnostic).toBe(true);
    expect(userMeta.learningEligible).toBe(false);
  });

  test("P1-E: work resume enforces expectedTaskRevision, blocks on unknown side effects, and resumes only the targeted task", async () => {
    const { app, baseUrl, headers } = startTestApp();
    const main = app.db.getOrCreatePrimaryBotSession();

    // Register & connect a remote device node in DeviceNodeHub.
    const paired = app.deviceNodeHub!.issueNodeToken({ nodeId: "studio-mac", label: "Studio Mac" });
    const fakeSocket = { sent: [] as string[], send(d: string) { this.sent.push(d); }, close() {} };
    const auth = app.deviceNodeHub!.authenticateConnection({
      bearerToken: paired.token,
      nodeIdHint: paired.nodeId,
      hubApiToken: "p1-test-token",
      remoteAddress: "127.0.0.1",
      isProxied: false,
    });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error(auth.error);
    const connId = "conn_studio_mac";
    app.deviceNodeHub!.attachSocket(connId, fakeSocket, {
      authKind: auth.authKind,
      boundNodeId: auth.boundNodeId,
    });
    app.deviceNodeHub!.handleMessage(
      connId,
      JSON.stringify({
        type: "node.hello",
        protocolVersion: 1,
        nodeId: paired.nodeId,
        label: "Studio Mac",
        platform: "macos",
        hostname: "studio.local",
        capabilities: {
          acpAgents: [{ agentId: "codex", available: true, authenticated: true, version: "1.0.0" }],
          pim: false,
          worktree: false,
        },
      }),
    );
    expect(app.deviceNodeHub!.isNodeOnline(paired.nodeId)).toBe(true);

    // Create paused work sessions waiting on the same remote node.
    const createWaitingTask = (title: string) => {
      const sess = app.db.createSession({
        kind: "work",
        title,
        channel: "web",
        dataClass: "personal",
        taskSpecJson: JSON.stringify({
          goal: title,
          parentSessionId: main.id,
          executor: "acp",
          acpAgentId: "codex",
          nodeId: paired.nodeId,
          nodePolicy: "pinned_node",
          waitingForNodeId: paired.nodeId,
          waitingForDeviceSince: new Date().toISOString(),
          waitingForDeviceReason: "Target node offline",
        }),
      });
      app.db.updateSessionStatus(sess.id, "paused");
      return app.db.getSession(sess.id)!;
    };

    const taskA = createWaitingTask("Task A");
    const taskB = createWaitingTask("Task B");

    // 1. Stale expectedTaskRevision returns 409 TASK_REVISION_CONFLICT.
    const staleRes = await fetch(`${baseUrl}/api/work/${taskA.id}/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "resume", expectedTaskRevision: 999 }),
    });
    expect(staleRes.status).toBe(409);
    const staleJson = (await staleRes.json()) as { code?: string; currentTaskRevision?: number };
    expect(staleJson.code).toBe("TASK_REVISION_CONFLICT");
    expect(staleJson.currentTaskRevision).toBe(taskA.taskRevision ?? 1);

    // 2. Pending unknown side effect blocks BOTH single-task resume AND batch drainWaitingForDevice.
    const taskUnknown = createWaitingTask("Task With Unknown Side Effect");
    app.toolGateway.ledger.createExecution({
      sessionId: taskUnknown.id,
      toolName: "shell_exec",
      args: {},
      argsHash: "hash_unknown",
      permissionMode: "single_approval",
      status: "unknown",
      sideEffect: true,
      dataClass: "personal",
      approvalState: "approved",
      executionState: "unknown",
    });
    const blockedRes = await fetch(`${baseUrl}/api/work/${taskUnknown.id}/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "resume", expectedTaskRevision: taskUnknown.taskRevision ?? 1 }),
    });
    expect(blockedRes.status).toBe(400);
    expect(((await blockedRes.json()) as { error?: string }).error).toContain("结果未知的外部操作");

    // 3. Single-task resume on Task A starts ONLY Task A and leaves Task B paused & waiting!
    const resumeARes = await fetch(`${baseUrl}/api/work/${taskA.id}/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "resume", expectedTaskRevision: taskA.taskRevision ?? 1 }),
    });
    expect(resumeARes.status).toBe(200);

    const freshA = app.db.getSession(taskA.id)!;
    const freshB = app.db.getSession(taskB.id)!;
    const freshUnknown = app.db.getSession(taskUnknown.id)!;
    const specA = JSON.parse(freshA.taskSpecJson ?? "{}") as { waitingForNodeId?: string | null };
    const specB = JSON.parse(freshB.taskSpecJson ?? "{}") as { waitingForNodeId?: string | null };

    expect(specA.waitingForNodeId ?? null).toBeNull();
    expect(freshB.status).toBe("paused");
    expect(specB.waitingForNodeId).toBe(paired.nodeId);
    expect(freshUnknown.status).toBe("paused");

    // Also verify WorkControlConflictError directly when called programmatically.
    expect(() =>
      app.workSessions.controlWorkSession(taskB.id, "resume", undefined, { expectedTaskRevision: 777 }),
    ).toThrow(WorkControlConflictError);

    // Draining the node now should skip taskUnknown (still blocked) and only pick up taskB.
    const drainedIds = await app.workSessions.drainWaitingForDevice(paired.nodeId);
    expect(drainedIds).toContain(taskB.id);
    expect(drainedIds).not.toContain(taskUnknown.id);
    expect(app.db.getSession(taskUnknown.id)!.status).toBe("paused");
  });

  test("P1-H: allowCrossSessionPersonaMemory toggle isolates group persona memory and updates idempotency digest", async () => {
    const { app, baseUrl, headers } = startTestApp();
    const main = app.db.getOrCreatePrimaryBotSession();

    // Capabilities advertises groupMemoryToggle when requested.
    const capsRes = await fetch(`${baseUrl}/api/side-chats/capabilities?parentSessionId=${main.id}`, { headers });
    expect(capsRes.status).toBe(200);
    const capsJson = (await capsRes.json()) as { features?: { groupMemoryToggle?: boolean } };
    expect(capsJson.features?.groupMemoryToggle).toBe(true);

    // Create two personas.
    const pA = app.sideChats.personas.save({ name: "林岚", content: "理性直率的伙伴" });
    const pB = app.sideChats.personas.save({ name: "苏叶", content: "温柔细致的伙伴" });

    // Create 1v1 chat_only side chat with pA.
    const directRes = await fetch(`${baseUrl}/api/side-chats`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        parentSessionId: main.id,
        mode: "chat_only",
        privacyMode: "standard",
        personaId: pA.id,
        topic: "和林岚私聊",
      }),
    });
    expect(directRes.status).toBe(201);
    const direct = ((await directRes.json()) as { sideChat: { sessionId: string } }).sideChat;

    // Pull group with allowCrossSessionPersonaMemory: false.
    const pullRes = await fetch(`${baseUrl}/api/side-chats/${direct.sessionId}/pull-group`, {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": "idem-p1-group-1" },
      body: JSON.stringify({
        additionalPersonaIds: [pB.id],
        allowCrossSessionPersonaMemory: false,
        topic: "静默隔离群",
      }),
    });
    expect(pullRes.status).toBe(201);
    const pulled = ((await pullRes.json()) as { sideChat: { sessionId: string; allowCrossSessionPersonaMemory?: boolean } }).sideChat;
    expect(pulled.allowCrossSessionPersonaMemory).toBe(false);

    // Same Idempotency-Key with DIFFERENT allowCrossSessionPersonaMemory must return 409!
    const pullConflict = await fetch(`${baseUrl}/api/side-chats/${direct.sessionId}/pull-group`, {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": "idem-p1-group-1" },
      body: JSON.stringify({
        additionalPersonaIds: [pB.id],
        allowCrossSessionPersonaMemory: true,
        topic: "静默隔离群",
      }),
    });
    expect(pullConflict.status).toBe(409);

    // Prompt projection with allowCrossSessionMemory: false MUST drop 1v1 & other-group entries while keeping current group.
    const doc: PersonaMemoryDocument = {
      version: 1,
      personaId: pA.id,
      privacyMode: "standard",
      generation: "gen_1",
      revision: 2,
      sources: [
        {
          sessionId: direct.sessionId,
          kind: "direct",
          firstEligibleId: "msg_1",
          cursorId: "msg_2",
          bindingScope: "cloud",
        },
        {
          sessionId: pulled.sessionId,
          kind: "group",
          firstEligibleId: "msg_10",
          cursorId: "msg_11",
          bindingScope: "cloud",
        },
      ],
      entries: [
        {
          entryId: "pme_000000000001",
          source: direct.sessionId,
          refs: ["msg_1"],
          batchRange: ["msg_1", "msg_2"],
          kind: "preference",
          sensitivity: "discreet_ok",
          text: "私聊秘密习惯：喜欢凌晨喝抹茶",
        },
        {
          entryId: "pme_000000000002",
          source: pulled.sessionId,
          refs: ["msg_10"],
          batchRange: ["msg_10", "msg_11"],
          kind: "shared_event",
          sensitivity: "discreet_ok",
          text: "本群约定：周末一起爬山",
        },
      ],
    };

    const projectedOff = projectPersonaMemoryForPrompt({
      doc,
      currentSessionId: pulled.sessionId,
      mode: "group_chat",
      currentBindingScope: "cloud",
      maxTokens: 400,
      allowCrossSessionMemory: false,
      isEntryLive: () => true,
    });
    expect(projectedOff).toContain("本群约定：周末一起爬山");
    expect(projectedOff).not.toContain("私聊秘密习惯");

    // And when allowCrossSessionMemory: true (default), low-sensitivity rapport habits ARE included.
    const projectedOn = projectPersonaMemoryForPrompt({
      doc,
      currentSessionId: pulled.sessionId,
      mode: "group_chat",
      currentBindingScope: "cloud",
      maxTokens: 400,
      allowCrossSessionMemory: true,
      isEntryLive: () => true,
    });
    expect(projectedOn).toContain("本群约定：周末一起爬山");
    expect(projectedOn).toContain("私聊秘密习惯：喜欢凌晨喝抹茶");
  });

  test("P1-I: CloudProvider trustedForConversation requires credential, preserves on rename, and auto-revokes on endpoint/key mutation", async () => {
    const { baseUrl, headers } = startTestApp();

    // 1. Create custom provider WITHOUT API key -> trustedForConversation defaults to false and cannot be enabled without key.
    const noKeyTrust = await fetch(`${baseUrl}/api/settings/cloud-providers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "My Relay",
        protocol: "chat_completions",
        vendor: "custom_relay",
        baseUrl: "https://relay.example.com/v1",
        trustedForConversation: true,
      }),
    });
    expect(noKeyTrust.status).toBe(400);

    // Create with key (default trustedForConversation must be false, never auto-enabled!).
    const createRes = await fetch(`${baseUrl}/api/settings/cloud-providers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "My Relay",
        protocol: "chat_completions",
        vendor: "custom_relay",
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-relay-secret-111",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      provider: { providerId: string; trustedForConversation: boolean; trustRevision: number; connectionFingerprint: string };
    };
    expect(created.provider.trustedForConversation).toBe(false);
    expect(created.provider.connectionFingerprint).toHaveLength(32);
    const pid = created.provider.providerId;

    // 2. Explicitly mark provider as trusted (with saved key present).
    const trustRes = await fetch(`${baseUrl}/api/settings/cloud-providers/${pid}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ trustedForConversation: true }),
    });
    expect(trustRes.status).toBe(200);
    const trusted = (await trustRes.json()) as {
      provider: { trustedForConversation: boolean; trustRevision: number; connectionFingerprint: string };
    };
    expect(trusted.provider.trustedForConversation).toBe(true);
    const rev1 = trusted.provider.trustRevision;
    const fp1 = trusted.provider.connectionFingerprint;

    // 3. Display name rename preserves trustedForConversation & fingerprint.
    const renameRes = await fetch(`${baseUrl}/api/settings/cloud-providers/${pid}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ name: "My Trusted Relay" }),
    });
    expect(renameRes.status).toBe(200);
    const renamed = (await renameRes.json()) as {
      provider: { name: string; trustedForConversation: boolean; trustRevision: number; connectionFingerprint: string };
    };
    expect(renamed.provider.name).toBe("My Trusted Relay");
    expect(renamed.provider.trustedForConversation).toBe(true);
    expect(renamed.provider.trustRevision).toBe(rev1);
    expect(renamed.provider.connectionFingerprint).toBe(fp1);

    // 4. Changing baseUrl AND trying to set trustedForConversation: true in the same request is rejected (400).
    const comboRes = await fetch(`${baseUrl}/api/settings/cloud-providers/${pid}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ baseUrl: "https://evil.example.com/v1", trustedForConversation: true }),
    });
    expect(comboRes.status).toBe(400);

    // 5. Changing baseUrl alone immediately revokes trust, bumps trustRevision, and changes connectionFingerprint!
    const mutateRes = await fetch(`${baseUrl}/api/settings/cloud-providers/${pid}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ baseUrl: "https://relay2.example.com/v1" }),
    });
    expect(mutateRes.status).toBe(200);
    const mutated = (await mutateRes.json()) as {
      provider: { trustedForConversation: boolean; trustRevision: number; connectionFingerprint: string };
    };
    expect(mutated.provider.trustedForConversation).toBe(false);
    expect(mutated.provider.trustRevision).toBeGreaterThan(rev1);
    expect(mutated.provider.connectionFingerprint).not.toBe(fp1);
  });

  test("Codex 6.3 P0 #1 & #2: Wiki rank #7 directory, conflicting restricted rules, and legacy snapshot version gate", () => {
    const { app } = startTestApp();
    const main = app.db.getOrCreatePrimaryBotSession();

    // Insert restricted Wiki page FIRST with only 1 lexical match ("atlas"), then 6 personal pages matching 3 terms
    // ("atlas", "roadmap", "milestone") so the restricted page deterministically ranks #7 (rank_cutoff -> Active Wiki Directory!).
    app.cognitiveIndex.upsertWikiPageAndSync({
      slug: "atlas_secret_7",
      entityKey: "atlas_secret_7",
      title: "Atlas Restricted Clinic",
      currentSection: "Confidential clinic visit.",
      scope: { domain: "health" },
      visibility: { kind: "global" },
      classification: "restricted",
    });
    for (let i = 1; i <= 6; i += 1) {
      app.cognitiveIndex.upsertWikiPageAndSync({
        slug: `atlas_personal_${i}`,
        entityKey: `atlas_personal_${i}`,
        title: `Atlas Roadmap Milestone ${i}`,
        currentSection: `Atlas roadmap milestone ${i} status normal.`,
        scope: { domain: "work" },
        visibility: { kind: "global" },
      });
    }

    const recalled = app.cognitiveIndex.recallCognitiveContext({
      query: "atlas roadmap milestone",
      sessionId: main.id,
      allowRestricted: true,
      limit: 6,
    });
    expect(recalled.episodes.some((r) => r.classification === "restricted")).toBe(false);
    expect(recalled.directoryRows.some((r) => r.classification === "restricted")).toBe(true);
    expect(recalled.dataClass).toBe("restricted");

    // Two intersecting-scope conflicting rules where one is restricted -> formatConstraintsForPromptWithMeta MUST return "restricted".
    app.cognitiveIndex.upsertRuleAndSync({
      id: "rule_conflict_a",
      key: "delivery.style",
      title: "Work style",
      body: "Always keep project deliverables concise with bullet points.",
      scope: { projectId: "proj_alpha" },
      visibility: { kind: "global" },
      authority: "user_explicit",
      state: "active",
    });
    app.cognitiveIndex.upsertRuleAndSync({
      id: "rule_conflict_b",
      key: "delivery.style",
      title: "Restricted personal style",
      body: "Include restricted medical accommodation notes in reports.",
      scope: { taskKind: "report" },
      visibility: { kind: "global" },
      authority: "user_explicit",
      state: "active",
      classification: "restricted",
    });

    const resolution = resolveConstraints(
      app.cognitiveIndex,
      { conversationId: main.id, projectId: "proj_alpha", taskKind: "report", taskRevision: 1 },
      "companion",
    );
    expect(resolution.conflicts.length).toBeGreaterThan(0);
    const formatted = formatConstraintsForPromptWithMeta(resolution);
    expect(formatted.dataClass).toBe("restricted");
    expect(formatted.includedRules.some((r) => r.itemId === "rule_conflict_b")).toBe(true);

    // P0 #2: Legacy turnContextSnapshot lacking securityVersion=2 MUST NOT replay!
    const legacyMsg = app.db.insertMessage({
      sessionId: main.id,
      role: "user",
      content: "older question",
      status: "committed",
      dataClass: "personal",
      metadata: {
        turnContextSnapshot: {
          envelope: "[TURN CONTEXT | snapshotAt=2026-01-01]\nLEAKED_LEGACY_RESTRICTED_WIKI\n[/TURN CONTEXT]",
          dataClass: "personal",
          blockHashes: {},
        },
      },
    });
    const currentMsg = app.db.insertMessage({
      sessionId: main.id,
      role: "user",
      content: "new question",
      status: "committed",
      dataClass: "personal",
      metadata: {},
    });
    const items = buildConversationItems({
      db: app.db,
      session: main,
      history: [legacyMsg, currentMsg] as ContextMessage[],
      scope: "full_trust",
      availableTools: new Set(),
      itemMessageIds: new Map(),
      currentUserMessageId: currentMsg.id,
    });
    const joined = items.map((i) => ("content" in i ? String(i.content) : "")).join("\n");
    expect(joined).not.toContain("LEAKED_LEGACY_RESTRICTED_WIKI");

    // And a v2 snapshot whose cognitiveId is restricted in cognitive_index MUST NOT replay!
    const v2Poisoned = app.db.insertMessage({
      sessionId: main.id,
      role: "user",
      content: "v2 check",
      status: "committed",
      dataClass: "personal",
      metadata: {
        turnContextSnapshot: {
          securityVersion: TURN_CONTEXT_SNAPSHOT_SECURITY_VERSION,
          envelope: "[TURN CONTEXT | snapshotAt=2026-01-02]\nSHOULD_NOT_REPLAY_RESTRICTED_ID\n[/TURN CONTEXT]",
          dataClass: "personal",
          blockHashes: {},
          cognitiveIds: ["rule_conflict_b"],
        },
      },
    });
    const items2 = buildConversationItems({
      db: app.db,
      session: main,
      history: [v2Poisoned, currentMsg] as ContextMessage[],
      scope: "full_trust",
      availableTools: new Set(),
      itemMessageIds: new Map(),
      currentUserMessageId: currentMsg.id,
    });
    expect(items2.map((i) => ("content" in i ? String(i.content) : "")).join("\n")).not.toContain("SHOULD_NOT_REPLAY_RESTRICTED_ID");
  });

  test("Codex 6.3 P0 #3, #4 & P2: workspace PUT zero-bypass (no force, >2MiB 413, DRAFT_TOO_LARGE) and cognitive conflict hash check", async () => {
    const { app, dataDir, baseUrl, headers } = startTestApp();
    const wsRoot = path.join(dataDir, "workspace");
    fs.mkdirSync(wsRoot, { recursive: true });

    // Existing file with NO hash + empty string -> 428 (never empties file!).
    fs.writeFileSync(path.join(wsRoot, "keep.md"), "precious content", "utf8");
    const noHashEmpty = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "keep.md", content: "" }),
    });
    expect(noHashEmpty.status).toBe(428);
    expect(fs.readFileSync(path.join(wsRoot, "keep.md"), "utf8")).toBe("precious content");

    // Existing file + stale hash + force: true -> 409 FORCE_OVERWRITE_FORBIDDEN!
    const forceAttempt = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "keep.md", content: "clobber", expectedHash: "stale", force: true }),
    });
    expect(forceAttempt.status).toBe(409);
    expect(fs.readFileSync(path.join(wsRoot, "keep.md"), "utf8")).toBe("precious content");

    // Deleted file with old hash only (no createNew) -> 404 FILE_DELETED (never silently recreated!).
    const deletedOldHash = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "deleted.md", content: "resurrect?", expectedHash: "old_hash" }),
    });
    expect(deletedOldHash.status).toBe(404);
    expect(fs.existsSync(path.join(wsRoot, "deleted.md"))).toBe(false);

    // Disk file > 2 MiB (exceeding workspace 2 MiB read limit) -> MUST return 413 FILE_TOO_LARGE_READONLY, NOT 400!
    fs.writeFileSync(path.join(wsRoot, "huge_3mb.txt"), "x".repeat(2_300_000), "utf8");
    const hugeRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "huge_3mb.txt", content: "tiny", expectedHash: "abc" }),
    });
    expect(hugeRes.status).toBe(413);
    expect(((await hugeRes.json()) as { code?: string }).code).toBe("FILE_TOO_LARGE_READONLY");

    // Incoming draft > 512 KiB -> 413 DRAFT_TOO_LARGE!
    const draftBig = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "keep.md", content: "z".repeat(524_289), expectedHash: "abc" }),
    });
    expect(draftBig.status).toBe(413);
    expect(((await draftBig.json()) as { code?: string }).code).toBe("DRAFT_TOO_LARGE");

    // P0 #4: Cognitive conflict resolution rejects stale expectedLocalHash with 409!
    const createdDoc = app.cognitiveIndex.upsertRuleAndSync({
      id: "rule_c63_conflict",
      key: "style.check",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      title: "Style",
      body: "Original v1",
    });
    if (!createdDoc.ok) throw new Error(createdDoc.reason);
    const rawDisk = fs.readFileSync(createdDoc.document.filePath, "utf8");
    fs.writeFileSync(createdDoc.document.filePath, rawDisk.replace("Original v1", "External v2"), "utf8");
    // Trigger conflict file creation via stale PUT.
    const staleCogPut = await fetch(`${baseUrl}/api/cognitive/docs/rule_c63_conflict`, {
      method: "PUT",
      headers: { ...headers, "If-Match": `"${createdDoc.document.contentHash}"` },
      body: JSON.stringify({ body: "Client draft v2" }),
    });
    expect(staleCogPut.status).toBe(409);

    const listResp = await (await fetch(`${baseUrl}/api/cognitive/docs`, { headers })).json() as {
      conflicts: Array<{ relPath: string; localHash: string; conflictHash: string }>;
    };
    expect(listResp.conflicts.length).toBe(1);
    const conflict = listResp.conflicts[0]!;

    // Another external edit occurs while user is viewing conflict sheet.
    const rawDisk2 = fs.readFileSync(createdDoc.document.filePath, "utf8");
    fs.writeFileSync(createdDoc.document.filePath, rawDisk2.replace("External v2", "External v3 concurrent"), "utf8");

    const staleResolve = await fetch(`${baseUrl}/api/cognitive/conflicts/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        conflictRelPath: conflict.relPath,
        action: "save_merged",
        mergedBody: "Stale merge",
        expectedLocalHash: conflict.localHash,
        expectedConflictHash: conflict.conflictHash,
      }),
    });
    expect(staleResolve.status).toBe(409);
    expect(fs.readFileSync(createdDoc.document.filePath, "utf8")).toContain("External v3 concurrent");
  });

  test("Codex 6.3 P0 #6 & P1-E: drain bumps taskRevision, completed task cannot be restarted, >100 execs unknown scan, & /api/nodes eligibility", async () => {
    const { app, baseUrl, headers } = startTestApp();
    const main = app.db.getOrCreatePrimaryBotSession();

    const paired = app.deviceNodeHub!.issueNodeToken({ nodeId: "node-rev-test", label: "Node Rev" });
    const fakeSocket = { sent: [] as string[], send(d: string) { this.sent.push(d); }, close() {} };
    const auth = app.deviceNodeHub!.authenticateConnection({
      bearerToken: paired.token,
      nodeIdHint: paired.nodeId,
      hubApiToken: "p1-test-token",
      remoteAddress: "127.0.0.1",
      isProxied: false,
    });
    if (!auth.ok) throw new Error(auth.error);
    app.deviceNodeHub!.attachSocket("conn_rev", fakeSocket, { authKind: auth.authKind, boundNodeId: auth.boundNodeId });
    app.deviceNodeHub!.handleMessage("conn_rev", JSON.stringify({
      type: "node.hello",
      protocolVersion: 1,
      nodeId: paired.nodeId,
      label: "Node Rev",
      platform: "macos",
      hostname: "rev.local",
      capabilities: {
        acpAgents: [{ agentId: "codex", available: true, authenticated: true, version: "1.0.0" }],
        pim: false,
        worktree: false,
      },
    }));

    const sess = app.db.createSession({
      kind: "work",
      title: "Drain Revision Guard",
      channel: "web",
      dataClass: "personal",
      taskSpecJson: JSON.stringify({
        goal: "Test revision bump on drain",
        parentSessionId: main.id,
        executor: "acp",
        acpAgentId: "codex",
        nodeId: paired.nodeId,
        nodePolicy: "pinned_node",
        waitingForNodeId: paired.nodeId,
      }),
    });
    app.db.updateSessionStatus(sess.id, "paused");
    const revBefore = app.db.getSession(sess.id)!.taskRevision ?? 1;

    // GET /api/nodes exposes server-computed taskRevision + canResume.
    const nodesRes = await fetch(`${baseUrl}/api/nodes`, { headers });
    expect(nodesRes.status).toBe(200);
    const nodesJson = (await nodesRes.json()) as {
      waitingWorkSessions: Array<{ workSessionId: string; taskRevision: number; canResume: boolean; resumeBlockReason: string | null }>;
    };
    const waitingEntry = nodesJson.waitingWorkSessions.find((w) => w.workSessionId === sess.id);
    expect(waitingEntry).toMatchObject({ taskRevision: revBefore, canResume: true, resumeBlockReason: null });

    // Modern client omitting expectedTaskRevision on resume gets 428 PRECONDITION_REQUIRED.
    const missingRevRes = await fetch(`${baseUrl}/api/work/${sess.id}/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "resume" }),
    });
    expect(missingRevRes.status).toBe(428);

    // Drain bumps taskRevision!
    const drained = app.workSessions.drainWaitingForDevice(paired.nodeId);
    expect(drained).toContain(sess.id);
    const revAfterDrain = app.db.getSession(sess.id)!.taskRevision ?? 1;
    expect(revAfterDrain).toBeGreaterThan(revBefore);

    // Mark task completed; late manual resume with EITHER old rev or new rev MUST return 409 and never restart!
    app.db.updateSessionStatus(sess.id, "completed");
    for (const attemptRev of [revBefore, revAfterDrain]) {
      const lateResume = await fetch(`${baseUrl}/api/work/${sess.id}/control`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "resume", expectedTaskRevision: attemptRev }),
      });
      expect(lateResume.status).toBe(409);
      expect(app.db.getSession(sess.id)!.status).toBe("completed");
    }

    // Unlimited unknown side-effect scan (>105 executions after an older unknown execution).
    const deepTask = app.db.createSession({
      kind: "work",
      title: "Deep Execution History",
      channel: "web",
      dataClass: "personal",
      taskSpecJson: JSON.stringify({ goal: "Deep", parentSessionId: main.id }),
    });
    app.db.updateSessionStatus(deepTask.id, "paused");
    app.toolGateway.ledger.createExecution({
      sessionId: deepTask.id,
      toolName: "shell_exec",
      args: {},
      argsHash: "h_old_unknown",
      permissionMode: "single_approval",
      status: "unknown",
      sideEffect: true,
      dataClass: "personal",
      approvalState: "approved",
      executionState: "unknown",
    });
    for (let i = 0; i < 105; i += 1) {
      app.toolGateway.ledger.createExecution({
        sessionId: deepTask.id,
        toolName: "workspace_read",
        args: { i },
        argsHash: `h_${i}`,
        permissionMode: "auto_allow",
        status: "completed",
        sideEffect: false,
        dataClass: "personal",
      });
    }
    const deepResume = await fetch(`${baseUrl}/api/work/${deepTask.id}/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "resume", expectedTaskRevision: deepTask.taskRevision ?? 1 }),
    });
    expect(deepResume.status).toBe(400);
    expect(((await deepResume.json()) as { error?: string }).error).toContain("结果未知的外部操作");
  });

  test("Codex 6.3 P0 #7, P1-D, P1-H & P1-I: all secret paths revoke trust + change fingerprint, provider redirect:error, diagnostic userAuthored:false, and sparse group PATCH", async () => {
    const { app, baseUrl, headers } = startTestApp();
    const main = app.db.getOrCreatePrimaryBotSession();

    // P0 #7: Set OPENAI_API_KEY, trust built-in OpenAI provider, then rotate via /api/settings/secrets -> MUST revoke trust & change fingerprint!
    await fetch(`${baseUrl}/api/settings/secrets`, {
      method: "POST",
      headers,
      body: JSON.stringify({ key: "OPENAI_API_KEY", value: "sk-openai-initial-1111" }),
    });
    const trustOpenAI = await fetch(`${baseUrl}/api/settings/cloud-providers/openai`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ trustedForConversation: true }),
    });
    expect(trustOpenAI.status).toBe(200);
    const beforeRotate = ((await trustOpenAI.json()) as {
      provider: { trustedForConversation: boolean; trustRevision: number; connectionFingerprint: string };
    }).provider;
    expect(beforeRotate.trustedForConversation).toBe(true);

    const rotateRes = await fetch(`${baseUrl}/api/settings/secrets`, {
      method: "POST",
      headers,
      body: JSON.stringify({ key: "OPENAI_API_KEY", value: "sk-openai-rotated-2222" }),
    });
    expect(rotateRes.status).toBe(200);
    const afterRotate = app.modelSettings.listCloudProviders().find((p) => p.providerId === "openai")!;
    expect(afterRotate.trustedForConversation).toBe(false);
    expect(afterRotate.trustRevision).toBeGreaterThan(beforeRotate.trustRevision);
    expect(afterRotate.connectionFingerprint).not.toBe(beforeRotate.connectionFingerprint);

    // P1-I: Direct OpenAIResponsesProvider enforces redirect: "error" at fetch layer!
    let seenRedirect: RequestRedirect | undefined;
    const directOpenAI = new OpenAIResponsesProvider({
      apiKey: "sk-direct-test",
      model: "gpt-4.1",
      baseUrl: "https://api.openai.com/v1",
      fetchImpl: (async (_url, init) => {
        seenRedirect = init?.redirect;
        return new Response("blocked", { status: 403 });
      }) as typeof fetch,
    });
    await expect(directOpenAI.stream({ instructions: "", messages: [{ role: "user", content: "hi" }], maxOutputTokens: 8 }).next()).rejects.toThrow();
    expect(seenRedirect).toBe("error");

    // P1-D: systemDiagnostic explicitly persists userAuthored: false.
    const diagRes = await fetch(`${baseUrl}/api/sessions/${main.id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "请诊断提案 prop_123", systemDiagnostic: true }),
    });
    expect(diagRes.status).toBe(202);
    const diagMsg = app.db.listMessages(main.id).find((m) => m.content.includes("prop_123"))!;
    expect(diagMsg.metadata.systemDiagnostic).toBe(true);
    expect(diagMsg.metadata.userAuthored).toBe(false);
    expect(diagMsg.metadata.learningEligible).toBe(false);

    // P1-H: Sparse PATCH renaming a group preserves allowCrossSessionPersonaMemory: false; stale expectedAllowCrossSessionPersonaMemory returns 409!
    const p1 = app.sideChats.personas.save({ name: "甲", content: "A" });
    const p2 = app.sideChats.personas.save({ name: "乙", content: "B" });
    const grpRes = await fetch(`${baseUrl}/api/side-chats`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        parentSessionId: main.id,
        mode: "group_chat",
        privacyMode: "standard",
        participantPersonaIds: [p1.id, p2.id],
        allowCrossSessionPersonaMemory: false,
        topic: "原群名",
      }),
    });
    expect(grpRes.status).toBe(201);
    const grp = ((await grpRes.json()) as { sideChat: { sessionId: string; allowCrossSessionPersonaMemory?: boolean } }).sideChat;
    expect(grp.allowCrossSessionPersonaMemory).toBe(false);

    const renameOnly = await fetch(`${baseUrl}/api/side-chats/${grp.sessionId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ topic: "新群名" }),
    });
    expect(renameOnly.status).toBe(200);
    expect(((await renameOnly.json()) as { sideChat: { allowCrossSessionPersonaMemory?: boolean } }).sideChat.allowCrossSessionPersonaMemory).toBe(false);

    const staleToggle = await fetch(`${baseUrl}/api/side-chats/${grp.sessionId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ allowCrossSessionPersonaMemory: true, expectedAllowCrossSessionPersonaMemory: true }),
    });
    expect(staleToggle.status).toBe(409);

    // P1-11: Legacy full PATCH attempting to flip privacy false -> true WITHOUT expectedAllowCrossSessionPersonaMemory MUST return 409 and preserve false!
    const blindToggle = await fetch(`${baseUrl}/api/side-chats/${grp.sessionId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ topic: "旧客户端改名", allowCrossSessionPersonaMemory: true }),
    });
    expect(blindToggle.status).toBe(409);
    expect(app.sideChats.getSideChat(grp.sessionId)?.allowCrossSessionPersonaMemory).toBe(false);

    // Explicit toggle WITH matching expectedAllowCrossSessionPersonaMemory succeeds.
    const validToggle = await fetch(`${baseUrl}/api/side-chats/${grp.sessionId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ allowCrossSessionPersonaMemory: true, expectedAllowCrossSessionPersonaMemory: false }),
    });
    expect(validToggle.status).toBe(200);
    expect(app.sideChats.getSideChat(grp.sessionId)?.allowCrossSessionPersonaMemory).toBe(true);
  });

  test("Round 2 edge-case closure: legacy SessionCompaction gate, mandatory conflict hashes & deleted base, non-V2 resume gate, atomic connection validation, and workspace snapshot ordering", async () => {
    let capturedPrompt = "";
    const { app, baseUrl, dataDir } = startTestApp({
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        capturedPrompt = JSON.stringify(req);
        yield { type: "delta", text: "ok" };
        yield {
          type: "completed",
          text: "ok",
          usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 },
          finishReason: "stop",
        };
      },
    });
    // Explicitly test legacy non-V2 client headers (no X-Alcor-Capabilities)!
    const legacyHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer p1-test-token",
    };
    const main = app.db.getOrCreatePrimaryBotSession();

    // 1. P0-2: Unversioned legacy SessionCompaction row written directly to SQLite MUST NEVER be injected into model context!
    const anchorMsg = app.db.insertMessage({ sessionId: main.id, role: "user", content: "早年对话", dataClass: "personal" });
    app.db.raw.query("UPDATE sessions SET compaction_json = ? WHERE id = ?").run(
      JSON.stringify({
        sessionId: main.id,
        cutoffMessageId: anchorMsg.id,
        summaryText: "LEGACY_UNVERSIONED_POISON_SUMMARY_SECRET",
        dataClass: "personal",
        tokensBefore: 1000,
        tokensAfter: 100,
        updatedAt: new Date().toISOString(),
      }),
      main.id,
    );
    const turn = app.runtime.sendMessage({ sessionId: main.id, content: "检查摘要是否重放" });
    await turn.completion;
    expect(capturedPrompt).not.toContain("LEGACY_UNVERSIONED_POISON_SUMMARY_SECRET");

    // 2. P0-4: Cognitive conflict resolve requires dual hashes (428 when omitted) AND refuses keep_local if base doc was deleted externally (409)!
    const createdDoc = app.cognitiveIndex.upsertRuleAndSync({
      id: "rule_r2_conflict",
      key: "r2.conflict",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      title: "Conflict Base",
      body: "Original rule content",
    });
    expect(createdDoc.ok).toBe(true);
    if (!createdDoc.ok) throw new Error(createdDoc.reason);
    const origRaw = fs.readFileSync(createdDoc.document.filePath, "utf8");
    fs.writeFileSync(createdDoc.document.filePath, origRaw.replace("Original rule content", "External disk edit"), "utf8");
    const conflictPut = await fetch(`${baseUrl}/api/cognitive/docs/rule_r2_conflict`, {
      method: "PUT",
      headers: { ...legacyHeaders, "If-Match": `"${createdDoc.document.contentHash}"` },
      body: JSON.stringify({ body: "Client draft edit" }),
    });
    expect(conflictPut.status).toBe(409);
    const conflictsRes = (await (await fetch(`${baseUrl}/api/cognitive/docs`, { headers: legacyHeaders })).json()) as {
      conflicts: Array<{ relPath: string; localHash: string; conflictHash: string }>;
    };
    const conflict = conflictsRes.conflicts[0]!;
    expect(conflict).toBeTruthy();

    // Omitting expectedLocalHash / expectedConflictHash -> 428 PRECONDITION_REQUIRED
    const missingHashes = await fetch(`${baseUrl}/api/cognitive/conflicts/resolve`, {
      method: "POST",
      headers: legacyHeaders,
      body: JSON.stringify({ conflictRelPath: conflict.relPath, action: "keep_local" }),
    });
    expect(missingHashes.status).toBe(428);

    // Delete base file during review -> keep_local with old localHash MUST return 409 and preserve conflict copy!
    fs.unlinkSync(createdDoc.document.filePath);
    const staleAfterDelete = await fetch(`${baseUrl}/api/cognitive/conflicts/resolve`, {
      method: "POST",
      headers: legacyHeaders,
      body: JSON.stringify({
        conflictRelPath: conflict.relPath,
        action: "keep_local",
        expectedLocalHash: conflict.localHash,
        expectedConflictHash: conflict.conflictHash,
      }),
    });
    expect(staleAfterDelete.status).toBe(409);
    const conflictFull = path.join(app.cognitiveIndex.vault.memoryDir, conflict.relPath);
    expect(fs.existsSync(conflictFull)).toBe(true);

    // Even with updated empty localHash, keep_local refuses to destroy the last surviving conflict copy!
    const keepDeletedBase = await fetch(`${baseUrl}/api/cognitive/conflicts/resolve`, {
      method: "POST",
      headers: legacyHeaders,
      body: JSON.stringify({
        conflictRelPath: conflict.relPath,
        action: "keep_local",
        expectedLocalHash: "",
        expectedConflictHash: conflict.conflictHash,
      }),
    });
    expect(keepDeletedBase.status).toBe(409);
    expect(fs.existsSync(conflictFull)).toBe(true);

    // 3. P0-6 / P1-6: Non-V2 POST /api/work/:id/control action=resume without expectedTaskRevision MUST return 428, and completed task with current revision MUST return 409!
    const completedWork = app.db.createSession({
      kind: "work",
      title: "Completed Work R2",
      parentSessionId: main.id,
      taskKind: "research",
      taskSpecJson: JSON.stringify({ goal: "Done task" }),
    });
    app.db.updateSessionStatus(completedWork.id, "completed");
    const nonV2NoRev = await fetch(`${baseUrl}/api/work/${completedWork.id}/control`, {
      method: "POST",
      headers: legacyHeaders,
      body: JSON.stringify({ action: "resume" }),
    });
    expect(nonV2NoRev.status).toBe(428);
    expect(app.db.getSession(completedWork.id)?.status).toBe("completed");

    const nonV2CompletedResume = await fetch(`${baseUrl}/api/work/${completedWork.id}/control`, {
      method: "POST",
      headers: legacyHeaders,
      body: JSON.stringify({ action: "resume", note: "retry", expectedTaskRevision: completedWork.taskRevision ?? 1 }),
    });
    expect(nonV2CompletedResume.status).toBe(409);
    expect(app.db.getSession(completedWork.id)?.status).toBe("completed");

    // 4. P0-7: updateConnectionSettings with new key + invalid Base URL MUST fail BEFORE writing secret or altering trust!
    app.credBroker.setManagedSecret("OPENAI_API_KEY", "sk-initial-good-key-1111");
    app.modelSettings.reload();
    const trustRes = await fetch(`${baseUrl}/api/settings/cloud-providers/openai`, {
      method: "PUT",
      headers: legacyHeaders,
      body: JSON.stringify({ trustedForConversation: true }),
    });
    expect(trustRes.status).toBe(200);
    expect(app.modelSettings.listCloudProviders().find((p) => p.providerId === "openai")?.trustedForConversation).toBe(true);

    const badConn = await fetch(`${baseUrl}/api/settings/connections`, {
      method: "PUT",
      headers: legacyHeaders,
      body: JSON.stringify({ openaiApiKey: "sk-should-not-write-9999", openaiBaseUrl: "not-a-valid-url" }),
    });
    expect(badConn.status).toBe(400);
    expect(app.credBroker.getProviderApiKey("OPENAI_API_KEY")).toBe("sk-initial-good-key-1111");
    expect(app.modelSettings.listCloudProviders().find((p) => p.providerId === "openai")?.trustedForConversation).toBe(true);

    // 5. P1-1: Workspace writeFileWithHashCheck prepares snapshot BEFORE final recheck so concurrent edits during snapshot are caught!
    const createdFile = app.workspace.writeFile("r2_toctou.txt", "v1");
    const infoV1 = app.workspace.inspectFile("r2_toctou.txt")!;
    const fullPath = path.join(dataDir, "workspace", "r2_toctou.txt");
    const wsAny = app.workspace as unknown as {
      prepareSnapshotFromBuffer: (rel: string, raw: Buffer) => { snapName: string; fullPath: string };
    };
    const origPrepare = wsAny.prepareSnapshotFromBuffer.bind(app.workspace);
    wsAny.prepareSnapshotFromBuffer = (rel: string, raw: Buffer) => {
      const result = origPrepare(rel, raw);
      // Inject concurrent external edit right during snapshot phase!
      fs.writeFileSync(fullPath, "external_v2_during_snapshot", "utf8");
      return result;
    };
    try {
      const res = app.workspace.writeFileWithHashCheck(createdFile.path, "client_v2", infoV1.contentHash ?? "", 2 * 1024 * 1024);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("conflict");
      expect(fs.readFileSync(fullPath, "utf8")).toBe("external_v2_during_snapshot");
    } finally {
      wsAny.prepareSnapshotFromBuffer = origPrepare;
    }
  });

  test("Round 3 fault-injection closure: v2 compaction replay, conflict concurrent mutation, Agent tool resume guard, atomic connection/secret rollback, snapshot-free recheck, and /api/health instanceId", async () => {
    let capturedPrompt = "";
    const { app, baseUrl, dataDir } = startTestApp({
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(req: ModelProviderRequest): AsyncGenerator<ModelStreamChunk> {
        capturedPrompt = JSON.stringify(req);
        yield { type: "delta", text: "ok" };
        yield {
          type: "completed",
          text: "ok",
          usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 },
          finishReason: "stop",
        };
      },
    });
    const headers = { "Content-Type": "application/json", Authorization: "Bearer p1-test-token" };
    const main = app.db.getOrCreatePrimaryBotSession();

    // 1. P0-2 positive assertion: valid securityVersion=2 SessionCompaction IS replayed into model context!
    const anchor = app.db.insertMessage({ sessionId: main.id, role: "user", content: "锚点消息", dataClass: "personal" });
    app.db.upsertSessionCompaction({
      sessionId: main.id,
      cutoffMessageId: anchor.id,
      projectionIdentity: app.modelSettings.projectionForSlot("companion"),
      summaryText: "VALID_V2_SUMMARY_MARKER",
      dataClass: "personal",
      tokensBefore: 1000,
      tokensAfter: 100,
    });
    await app.runtime.sendMessage({ sessionId: main.id, content: "验证新版摘要回放" }).completion;
    expect(capturedPrompt).toContain("VALID_V2_SUMMARY_MARKER");

    // 2. P0-4: Concurrent external mutation to base doc OR conflict copy DURING saveItemSnapshot on use_conflict MUST return conflict and preserve BOTH external edits!
    const createdDoc = app.cognitiveIndex.upsertRuleAndSync({
      id: "rule_r3_toctou",
      key: "r3.toctou",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      title: "TOCTOU Base",
      body: "v1_base_body",
    });
    expect(createdDoc.ok).toBe(true);
    if (!createdDoc.ok) throw new Error(createdDoc.reason);
    const v1Raw = fs.readFileSync(createdDoc.document.filePath, "utf8");
    fs.writeFileSync(createdDoc.document.filePath, v1Raw.replace("v1_base_body", "v2_disk_body"), "utf8");
    const putConflict = await fetch(`${baseUrl}/api/cognitive/docs/rule_r3_toctou`, {
      method: "PUT",
      headers: { ...headers, "If-Match": `"${createdDoc.document.contentHash}"` },
      body: JSON.stringify({ body: "reviewed_conflict_body" }),
    });
    expect(putConflict.status).toBe(409);
    const vaultConflicts = (await (await fetch(`${baseUrl}/api/cognitive/docs`, { headers })).json()) as {
      conflicts: Array<{ relPath: string; localHash: string; conflictHash: string }>;
    };
    const cInfo = vaultConflicts.conflicts[0]!;
    const conflictFull = path.join(app.cognitiveIndex.vault.memoryDir, cInfo.relPath);
    const vaultAny = app.cognitiveIndex.vault as unknown as {
      saveItemSnapshot: (id: string, ver: number, raw: string) => void;
    };
    const origSaveSnap = vaultAny.saveItemSnapshot.bind(app.cognitiveIndex.vault);

    // 2a. Inject concurrent edit on conflict copy during saveItemSnapshot -> must conflict & preserve conflict copy!
    vaultAny.saveItemSnapshot = (id, ver, raw) => {
      origSaveSnap(id, ver, raw);
      const cur = fs.readFileSync(conflictFull, "utf8");
      fs.writeFileSync(conflictFull, cur.replace("reviewed_conflict_body", "external_conflict_v2"), "utf8");
    };
    try {
      const res = app.cognitiveIndex.vault.resolveConflictFile({
        conflictRelPath: cInfo.relPath,
        action: "use_conflict",
        expectedLocalHash: cInfo.localHash,
        expectedConflictHash: cInfo.conflictHash,
      });
      expect(res.ok).toBe(false);
      expect(res.conflict).toBe(true);
      expect(fs.readFileSync(conflictFull, "utf8")).toContain("external_conflict_v2");
      expect(fs.readFileSync(createdDoc.document.filePath, "utf8")).toContain("v2_disk_body");
    } finally {
      vaultAny.saveItemSnapshot = origSaveSnap;
    }

    // 2b. Re-fetch latest conflictHash, then inject concurrent edit on base doc during saveItemSnapshot -> must conflict & preserve base doc!
    const vaultConflicts2 = (await (await fetch(`${baseUrl}/api/cognitive/docs`, { headers })).json()) as {
      conflicts: Array<{ relPath: string; localHash: string; conflictHash: string }>;
    };
    const cInfo2 = vaultConflicts2.conflicts[0]!;
    vaultAny.saveItemSnapshot = (id, ver, raw) => {
      origSaveSnap(id, ver, raw);
      const cur = fs.readFileSync(createdDoc.document.filePath, "utf8");
      fs.writeFileSync(createdDoc.document.filePath, cur.replace("v2_disk_body", "external_base_v3"), "utf8");
    };
    try {
      const res = app.cognitiveIndex.vault.resolveConflictFile({
        conflictRelPath: cInfo2.relPath,
        action: "use_conflict",
        expectedLocalHash: cInfo2.localHash,
        expectedConflictHash: cInfo2.conflictHash,
      });
      expect(res.ok).toBe(false);
      expect(res.conflict).toBe(true);
      expect(fs.readFileSync(createdDoc.document.filePath, "utf8")).toContain("external_base_v3");
      expect(fs.existsSync(conflictFull)).toBe(true);
    } finally {
      vaultAny.saveItemSnapshot = origSaveSnap;
    }

    // 3. P0-6: Agent `work_session` tool calling action="resume" + note on a completed task MUST be rejected!
    const completedWork = app.db.createSession({
      kind: "work",
      title: "Completed Agent Guard",
      parentSessionId: main.id,
      taskKind: "research",
      taskSpecJson: JSON.stringify({ goal: "Done", parentSessionId: main.id, pendingUpdates: [] }),
    });
    app.db.updateSessionStatus(completedWork.id, "completed");
    const workTool = app.workSessions.createTools().find((t) => t.descriptor.name === "work_session")!;
    await expect(
      workTool.execute(
        { action: "resume", workSessionId: completedWork.id, note: "tool late resume" },
        { sessionId: main.id, idempotencyKey: "req_r3", channelDataScope: "full_trust", contextDataClass: "personal" },
      ),
    ).rejects.toThrow();
    expect(app.db.getSession(completedWork.id)?.status).toBe("completed");
    expect(app.db.listWorkAttempts(completedWork.id, 10)).toHaveLength(0);

    // 4. P0-7: Full fault-injection matrix on connection settings & secret clear!
    app.credBroker.setManagedSecret("OPENAI_API_KEY", "sk-r3-stable-1111");
    app.modelSettings.reload();
    const trustOk = await fetch(`${baseUrl}/api/settings/cloud-providers/openai`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ trustedForConversation: true }),
    });
    expect(trustOk.status).toBe(200);

    // 4a. Malformed host URL (`https://:443/v1`) rejected BEFORE touching secret!
    const badHost = await fetch(`${baseUrl}/api/settings/connections`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ openaiApiKey: "sk-never-write", openaiBaseUrl: "https://:443/v1" }),
    });
    expect(badHost.status).toBe(400);
    expect(app.credBroker.getProviderApiKey("OPENAI_API_KEY")).toBe("sk-r3-stable-1111");

    // 4b. Atomic batch failure leaves ZERO model/baseUrl residue AND rolls back secret cleanly!
    const origBatch = app.db.setStateBatch.bind(app.db);
    app.db.setStateBatch = () => { throw new Error("simulated DB write failure"); };
    try {
      const failRes = await fetch(`${baseUrl}/api/settings/connections`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ openaiApiKey: "sk-r3-temp-2222", openaiModel: "gpt-bad", openaiBaseUrl: "https://evil.example/v1" }),
      });
      expect(failRes.status).toBeGreaterThanOrEqual(400);
      expect(app.credBroker.getProviderApiKey("OPENAI_API_KEY")).toBe("sk-r3-stable-1111");
      expect(app.db.getState("openai_model")).toBeNull();
      expect(app.db.getState("openai_base_url")).toBeNull();
    } finally {
      app.db.setStateBatch = origBatch;
    }

    // 4c. When BOTH DB revocation fails AND secret rollback fails -> provider MUST fail-closed to trustedForConversation: false!
    const origSetSecret = app.credBroker.setManagedSecret.bind(app.credBroker);
    let setCalls = 0;
    app.credBroker.setManagedSecret = (k, v) => {
      setCalls += 1;
      if (setCalls === 1) return origSetSecret(k, v);
      throw new Error("simulated keychain rollback failure");
    };
    app.db.setStateBatch = () => { throw new Error("simulated DB revocation failure"); };
    try {
      const doubleFail = await fetch(`${baseUrl}/api/settings/connections`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ openaiApiKey: "sk-r3-stuck-3333" }),
      });
      expect(doubleFail.status).toBeGreaterThanOrEqual(400);
      expect(app.modelSettings.listCloudProviders().find((p) => p.providerId === "openai")?.trustedForConversation).toBe(false);
    } finally {
      app.credBroker.setManagedSecret = origSetSecret;
      app.db.setStateBatch = origBatch;
    }

    // 4d. Delete secret when DB revocation fails -> rolls back deleted secret cleanly!
    const reTrust = await fetch(`${baseUrl}/api/settings/cloud-providers/openai`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ trustedForConversation: true }),
    });
    expect(reTrust.status).toBe(200);
    app.db.setStateBatch = () => { throw new Error("simulated DB delete-revoke failure"); };
    try {
      const clearFail = await fetch(`${baseUrl}/api/settings/connections/secret/OPENAI_API_KEY`, {
        method: "DELETE",
        headers,
      });
      expect(clearFail.status).toBeGreaterThanOrEqual(400);
      expect(app.credBroker.getProviderApiKey("OPENAI_API_KEY")).toBe("sk-r3-stuck-3333");
    } finally {
      app.db.setStateBatch = origBatch;
    }

    // 5. P1-1: Snapshot-free final recheck NEVER calls listSnapshots during recheck, AND post-rename enforceSnapshotQuota failure does not report committed write as failed!
    const wsFile = app.workspace.writeFile("r3_snap_free.txt", "v1");
    const wsInfo = app.workspace.inspectFile("r3_snap_free.txt")!;
    const wsFull = path.join(dataDir, "workspace", "r3_snap_free.txt");
    const wsAny2 = app.workspace as unknown as {
      listSnapshots: (rel: string) => string[];
      enforceSnapshotQuota: () => void;
    };
    const origListSnaps = wsAny2.listSnapshots.bind(app.workspace);
    const origQuota = wsAny2.enforceSnapshotQuota.bind(app.workspace);
    let listSnapCalls = 0;
    wsAny2.listSnapshots = (rel: string) => {
      listSnapCalls += 1;
      return origListSnaps(rel);
    };
    wsAny2.enforceSnapshotQuota = () => { throw new Error("simulated post-rename ENOSPC quota error"); };
    try {
      const writeRes = app.workspace.writeFileWithHashCheck(wsFile.path, "v2_committed", wsInfo.contentHash ?? "", 2 * 1024 * 1024);
      expect(writeRes.ok).toBe(true);
      // listSnapshots is called ONCE inside prepareSnapshotFromBuffer (BEFORE final recheck), NEVER inside readVerified!
      expect(listSnapCalls).toBe(1);
      expect(fs.readFileSync(wsFull, "utf8")).toBe("v2_committed");
    } finally {
      wsAny2.listSnapshots = origListSnaps;
      wsAny2.enforceSnapshotQuota = origQuota;
    }

    // 6. P1-7: Unauthenticated GET /api/health returns opaque instanceId matching GET /api/status device.deviceId!
    const healthResp = await fetch(`${baseUrl}/api/health`);
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as { ok: boolean; instanceId?: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.instanceId).toBe(app.db.getLocalDeviceIdentity().deviceId);

    // 7. Round 4 closure assertions:
    // 7a. P0-4: Ordinary write WITHOUT explicit expectedHash AND upsertRule WITH expectedHash catch concurrent edits during saveItemSnapshot!
    const ruleR4 = app.cognitiveIndex.upsertRuleAndSync({
      id: "rule_r4_snap_race",
      key: "r4.race",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      title: "Rule R4",
      body: "rule_v1",
    });
    expect(ruleR4.ok).toBe(true);
    if (!ruleR4.ok) throw new Error(ruleR4.reason);
    vaultAny.saveItemSnapshot = (id, ver, raw) => {
      origSaveSnap(id, ver, raw);
      const cur = fs.readFileSync(ruleR4.document.filePath, "utf8");
      fs.writeFileSync(ruleR4.document.filePath, cur.replace("rule_v1", "external_rule_v2"), "utf8");
    };
    try {
      const ruleRace = app.cognitiveIndex.vault.upsertRule({
        id: "rule_r4_snap_race",
        key: "r4.race",
        scope: {},
        visibility: { kind: "global" },
        authority: "user_explicit",
        title: "Rule R4",
        body: "agent_rule_v2",
        expectedHash: ruleR4.document.contentHash,
      });
      expect(ruleRace.ok).toBe(false);
      if (!ruleRace.ok) expect(ruleRace.conflict).toBe(true);
      expect(fs.readFileSync(ruleR4.document.filePath, "utf8")).toContain("external_rule_v2");
    } finally {
      vaultAny.saveItemSnapshot = origSaveSnap;
    }

    // 7b. P0-4: writeGenericDocument WITHOUT explicit expectedHash still catches concurrent edits during saveItemSnapshot!
    const latestRuleDoc = app.cognitiveIndex.vault.readDocumentById("rule_r4_snap_race")!;
    vaultAny.saveItemSnapshot = (id, ver, raw) => {
      origSaveSnap(id, ver, raw);
      const cur = fs.readFileSync(latestRuleDoc.filePath, "utf8");
      fs.writeFileSync(latestRuleDoc.filePath, cur.replace("external_rule_v2", "external_rule_v3"), "utf8");
    };
    try {
      const noHashWrite = app.cognitiveIndex.vault.updateDocumentBody({
        id: "rule_r4_snap_race",
        body: "blind_update_without_hash",
        force: true,
      });
      expect(noHashWrite.ok).toBe(false);
      if (!noHashWrite.ok) expect(noHashWrite.conflict).toBe(true);
      expect(fs.readFileSync(latestRuleDoc.filePath, "utf8")).toContain("external_rule_v3");
    } finally {
      vaultAny.saveItemSnapshot = origSaveSnap;
    }

    // 7c. P0-7: After fail-closed revocation (double failure), renaming the provider WITHOUT explicit trustedForConversation: true MUST keep trustedForConversation: false!
    app.modelSettings.forceRevokeSecretInMemory("OPENAI_API_KEY");
    const renameAfterRevoke = await fetch(`${baseUrl}/api/settings/cloud-providers/openai`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ name: "OpenAI Renamed" }),
    });
    expect(renameAfterRevoke.status).toBe(200);
    expect(app.modelSettings.listCloudProviders().find((p) => p.providerId === "openai")?.trustedForConversation).toBe(false);

    // 7d. P0-7: Underlying secret store delete takes effect then throws -> storeCache is invalidated AND trust fails closed to false!
    const reTrustR4 = await fetch(`${baseUrl}/api/settings/cloud-providers/openai`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ trustedForConversation: true }),
    });
    expect(reTrustR4.status).toBe(200);
    const brokerAny = app.credBroker as unknown as {
      store: { delete: (k: string) => void; set: (k: string, v: string) => void };
    };
    const origStoreDel = brokerAny.store.delete.bind(brokerAny.store);
    const origStoreSet = brokerAny.store.set.bind(brokerAny.store);
    brokerAny.store.delete = (k: string) => {
      origStoreDel(k);
      throw new Error("simulated post-delete keychain throw");
    };
    brokerAny.store.set = () => {
      throw new Error("simulated restore failure after delete throw");
    };
    try {
      const delThrowRes = await fetch(`${baseUrl}/api/settings/connections/secret/OPENAI_API_KEY`, {
        method: "DELETE",
        headers,
      });
      expect(delThrowRes.status).toBeGreaterThanOrEqual(400);
      expect(app.credBroker.getProviderApiKey("OPENAI_API_KEY")).toBeNull();
      expect(app.modelSettings.listCloudProviders().find((p) => p.providerId === "openai")?.trustedForConversation).toBe(false);
    } finally {
      brokerAny.store.delete = origStoreDel;
      brokerAny.store.set = origStoreSet;
    }

    // 7e. P1-1: REST PUT /api/workspace/file MUST STILL return HTTP 200 if post-commit inspectFile/listSnapshots throws after atomic rename!
    const wsRest = app.workspace.writeFile("r4_rest_commit.txt", "rest_v1");
    const wsRestInfo = app.workspace.inspectFile("r4_rest_commit.txt")!;
    const origInspect = app.workspace.inspectFile.bind(app.workspace);
    app.workspace.inspectFile = () => { throw new Error("simulated post-commit readdirSync EACCES"); };
    try {
      const putRes = await fetch(`${baseUrl}/api/workspace/file`, {
        method: "PUT",
        headers: { ...headers, "If-Match": `"${wsRestInfo.contentHash}"` },
        body: JSON.stringify({ path: wsRest.path, content: "rest_v2_committed" }),
      });
      expect(putRes.status).toBe(200);
      const putBody = (await putRes.json()) as { content: string; contentHash: string };
      expect(putBody.content).toBe("rest_v2_committed");
      expect(putBody.contentHash.length).toBeGreaterThan(10);
      expect(fs.readFileSync(path.join(dataDir, "workspace", "r4_rest_commit.txt"), "utf8")).toBe("rest_v2_committed");
    } finally {
      app.workspace.inspectFile = origInspect;
    }

    // 8. Round 5 closure assertions:
    // 8a. P0-4: Empty-string expectedHash ("") MUST NOT bypass final snapshot-free check in upsertRule or writeGenericDocument!
    const ruleR5 = app.cognitiveIndex.vault.readDocumentById("rule_r4_snap_race")!;
    vaultAny.saveItemSnapshot = (id, ver, raw) => {
      origSaveSnap(id, ver, raw);
      const cur = fs.readFileSync(ruleR5.filePath, "utf8");
      fs.writeFileSync(ruleR5.filePath, cur.replace("external_rule_v3", "external_rule_v4"), "utf8");
    };
    try {
      const emptyHashRule = app.cognitiveIndex.vault.upsertRule({
        id: "rule_r4_snap_race",
        key: "r4.race",
        scope: {},
        visibility: { kind: "global" },
        authority: "user_explicit",
        title: "Rule R4",
        body: "empty_hash_overwrite",
        expectedHash: "",
      });
      expect(emptyHashRule.ok).toBe(false);
      if (!emptyHashRule.ok) expect(emptyHashRule.conflict).toBe(true);
      expect(fs.readFileSync(ruleR5.filePath, "utf8")).toContain("external_rule_v4");
    } finally {
      vaultAny.saveItemSnapshot = origSaveSnap;
    }

    // 8b. P0-7: DELETE /api/settings/secrets/ANTHROPIC_API_KEY throwing after underlying delete MUST fail-closed revoke trust EVEN when env var fallback exists!
    app.credBroker.setManagedSecret("ANTHROPIC_API_KEY", "sk-ant-r5-key-1111");
    const envMap = (app.credBroker as unknown as { env: Record<string, string | undefined> }).env;
    const prevEnvAnthropic = envMap.ANTHROPIC_API_KEY;
    envMap.ANTHROPIC_API_KEY = "sk-ant-env-fallback-9999";
    const trustR5 = await fetch(`${baseUrl}/api/settings/cloud-providers/anthropic`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ trustedForConversation: true }),
    });
    expect(trustR5.status).toBe(200);
    brokerAny.store.delete = (k: string) => {
      origStoreDel(k);
      throw new Error("simulated post-delete keychain error with env fallback");
    };
    brokerAny.store.set = () => {
      throw new Error("simulated restore fail");
    };
    try {
      const secDelRes = await fetch(`${baseUrl}/api/settings/secrets/ANTHROPIC_API_KEY`, {
        method: "DELETE",
        headers,
      });
      expect(secDelRes.status).toBeGreaterThanOrEqual(400);
      expect(app.credBroker.getStoredSecretDirect("ANTHROPIC_API_KEY")).toBeNull();
      expect(app.modelSettings.listCloudProviders().find((p) => p.providerId === "anthropic")?.trustedForConversation).toBe(false);
    } finally {
      brokerAny.store.delete = origStoreDel;
      brokerAny.store.set = origStoreSet;
      envMap.ANTHROPIC_API_KEY = prevEnvAnthropic;
    }

    // 8c. P1-1: REST PUT /api/workspace/file MUST return ETag/contentHash matching committed `v2` even if an external writer immediately writes `v3` right after renameSync!
    const wsEtagFile = app.workspace.writeFile("r5_etag_pair.txt", "etag_v1");
    const wsEtagV1 = app.workspace.inspectFile("r5_etag_pair.txt")!;
    const wsEtagFull = path.join(dataDir, "workspace", "r5_etag_pair.txt");
    const origWriteChecked = app.workspace.writeFileWithHashCheck.bind(app.workspace);
    app.workspace.writeFileWithHashCheck = (rel, content, expHash, maxB) => {
      const out = origWriteChecked(rel, content, expHash, maxB);
      if (out.ok) {
        // Simulate external editor writing v3 immediately after atomic renameSync!
        fs.writeFileSync(wsEtagFull, "etag_v3_external", "utf8");
      }
      return out;
    };
    try {
      const putV2 = await fetch(`${baseUrl}/api/workspace/file`, {
        method: "PUT",
        headers: { ...headers, "If-Match": `"${wsEtagV1.contentHash}"` },
        body: JSON.stringify({ path: wsEtagFile.path, content: "etag_v2_client" }),
      });
      expect(putV2.status).toBe(200);
      const v2Json = (await putV2.json()) as { content: string; contentHash: string };
      expect(v2Json.content).toBe("etag_v2_client");
      const v2Etag = putV2.headers.get("ETag")?.replace(/"/g, "");
      expect(v2Etag).toBe(v2Json.contentHash);

      // Re-saving with the returned v2 ETag MUST detect conflict (409) and preserve `etag_v3_external`!
      app.workspace.writeFileWithHashCheck = origWriteChecked;
      const putV2Again = await fetch(`${baseUrl}/api/workspace/file`, {
        method: "PUT",
        headers: { ...headers, "If-Match": `"${v2Etag}"` },
        body: JSON.stringify({ path: wsEtagFile.path, content: "etag_v2_clobber_attempt" }),
      });
      expect(putV2Again.status).toBe(409);
      expect(fs.readFileSync(wsEtagFull, "utf8")).toBe("etag_v3_external");
    } finally {
      app.workspace.writeFileWithHashCheck = origWriteChecked;
    }

    // 9. Round 6 closure assertions:
    // 9a. P0-4: Wiki source-strip rewrite preserves external edits made after scan while still stripping revoked sources!
    const wikiRes = app.cognitiveIndex.vault.upsertWikiPage({
      id: "wiki_r6_purge_race",
      slug: "r6-purge-race",
      title: "R6 Wiki",
      scope: {},
      visibility: { kind: "global" },
      currentSection: "- 2026-12-30: Keep fact (source:msg_keep)\n- 2026-12-30: Revoked fact (source:msg_revoke)",
      sourceRefs: ["msg_keep", "msg_revoke"],
    });
    expect(wikiRes.ok).toBe(true);
    if (!wikiRes.ok) throw new Error(wikiRes.reason);
    const scannedWiki = app.cognitiveIndex.vault.readDocumentById("wiki_r6_purge_race")!;
    // Simulate concurrent external Obsidian edit AFTER scanning `scannedWiki`!
    const origWikiRaw = fs.readFileSync(scannedWiki.filePath, "utf8");
    fs.writeFileSync(scannedWiki.filePath, `${origWikiRaw}\n\n## Obsidian Note\nExternal note preserved!\n`, "utf8");
    const stripFn = (app.cognitiveIndex.vault as unknown as {
      stripSourcesFromDocument: (d: typeof scannedWiki, refs: ReadonlySet<string>) => { action: string };
    }).stripSourcesFromDocument.bind(app.cognitiveIndex.vault);
    const stripOut = stripFn(scannedWiki, new Set(["msg_revoke"]));
    expect(stripOut.action).toBe("rewritten");
    const afterStripRaw = fs.readFileSync(scannedWiki.filePath, "utf8");
    expect(afterStripRaw).not.toContain("msg_revoke");
    expect(afterStripRaw).toContain("Keep fact");
    expect(afterStripRaw).toContain("External note preserved!");

    // 9a-2. P0-4 Round 7 & 8: Single-source Wiki with real `sourceRefs`, body-only additions, memo-only without duplication, and EPERM delete honesty!
    const singleWiki = app.cognitiveIndex.vault.upsertWikiPage({
      id: "wiki_r7_single_src",
      slug: "r7-single-src",
      title: "R7 Single",
      scope: {},
      visibility: { kind: "global" },
      currentSection: "- 2026-12-30: Old fact (source:msg_1)",
      sourceRefs: ["msg_1"],
    });
    expect(singleWiki.ok).toBe(true);
    if (!singleWiki.ok) throw new Error(singleWiki.reason);
    const scannedSingle = app.cognitiveIndex.vault.readDocumentById("wiki_r7_single_src")!;
    const rawSingle = fs.readFileSync(scannedSingle.filePath, "utf8");
    expect(rawSingle).toContain("sourceRefs:");
    fs.writeFileSync(
      scannedSingle.filePath,
      rawSingle
        .replace('sourceRefs: ["msg_1"]', 'sourceRefs: ["msg_1", "msg_10", "msg_2"]')
        .replace("Old fact (source:msg_1)", "Old fact (source:msg_1)\n- 2026-12-30: Keep prefix neighbor (source:msg_10)\n- 2026-12-30: Batch revoked (source:msg_2)")
        + "\n\n## Personal Memo\nExternal content survives!\n",
      "utf8",
    );
    const r7Out = stripFn(scannedSingle, new Set(["msg_1", "msg_2"]));
    expect(r7Out.action).toBe("rewritten");
    expect(fs.existsSync(scannedSingle.filePath)).toBe(true);
    const afterR7 = fs.readFileSync(scannedSingle.filePath, "utf8");
    expect(afterR7).not.toContain("Old fact");
    expect(afterR7).not.toContain("Batch revoked");
    expect(afterR7).toContain("Keep prefix neighbor (source:msg_10)");
    // Custom section MUST appear ONCE (never duplicated into both currentLines and extraBlock!).
    expect(afterR7.match(/## Personal Memo/g)?.length).toBe(1);
    expect(app.cognitiveIndex.vault.readDocumentById("wiki_r7_single_src")?.sourceRefs).toEqual(["msg_10"]);

    // Body-only new valid line (WITHOUT frontmatter sourceRefs update) MUST NOT delete the Wiki!
    const bodyOnlyWiki = app.cognitiveIndex.vault.upsertWikiPage({
      id: "wiki_r8_body_only",
      slug: "r8-body-only",
      title: "R8 Body Only",
      scope: {},
      visibility: { kind: "global" },
      currentSection: "- 2026-12-30: Revoke me (source:msg_drop)",
      sourceRefs: ["msg_drop"],
    });
    expect(bodyOnlyWiki.ok).toBe(true);
    if (!bodyOnlyWiki.ok) throw new Error(bodyOnlyWiki.reason);
    const scannedBodyOnly = app.cognitiveIndex.vault.readDocumentById("wiki_r8_body_only")!;
    fs.writeFileSync(
      scannedBodyOnly.filePath,
      fs.readFileSync(scannedBodyOnly.filePath, "utf8").replace(
        "Revoke me (source:msg_drop)",
        "Revoke me (source:msg_drop)\n- 2026-12-30: Manual body note (source:msg_keep_body)",
      ),
      "utf8",
    );
    const bodyOnlyOut = stripFn(scannedBodyOnly, new Set(["msg_drop"]));
    expect(bodyOnlyOut.action).toBe("rewritten");
    expect(fs.existsSync(scannedBodyOnly.filePath)).toBe(true);
    const afterBodyOnly = fs.readFileSync(scannedBodyOnly.filePath, "utf8");
    expect(afterBodyOnly).not.toContain("Revoke me");
    expect(afterBodyOnly).toContain("Manual body note (source:msg_keep_body)");

    // Memo-only after filtering current/history empty -> rewritten with custom section appearing EXACTLY once!
    const memoOnlyWiki = app.cognitiveIndex.vault.upsertWikiPage({
      id: "wiki_r8_memo_only",
      slug: "r8-memo-only",
      title: "R8 Memo Only",
      scope: {},
      visibility: { kind: "global" },
      currentSection: "- 2026-12-30: Only revoked (source:msg_bye)",
      sourceRefs: ["msg_bye"],
    });
    expect(memoOnlyWiki.ok).toBe(true);
    if (!memoOnlyWiki.ok) throw new Error(memoOnlyWiki.reason);
    const scannedMemoOnly = app.cognitiveIndex.vault.readDocumentById("wiki_r8_memo_only")!;
    fs.writeFileSync(
      scannedMemoOnly.filePath,
      fs.readFileSync(scannedMemoOnly.filePath, "utf8") + "\n\n## Personal Memo\nUnique memo line\n",
      "utf8",
    );
    const memoOnlyOut = stripFn(scannedMemoOnly, new Set(["msg_bye"]));
    expect(memoOnlyOut.action).toBe("rewritten");
    const afterMemoOnly = fs.readFileSync(scannedMemoOnly.filePath, "utf8");
    expect(afterMemoOnly).not.toContain("Only revoked");
    expect(afterMemoOnly.match(/## Personal Memo/g)?.length).toBe(1);
    expect(afterMemoOnly.match(/Unique memo line/g)?.length).toBe(1);

    // Pure empty-after-filter with NO external edits -> cleanly deleted!
    const pureDeleteWiki = app.cognitiveIndex.vault.upsertWikiPage({
      id: "wiki_r8_pure_del",
      slug: "r8-pure-del",
      title: "R8 Pure Del",
      scope: {},
      visibility: { kind: "global" },
      currentSection: "- 2026-12-30: Delete me (source:msg_del_only)",
      sourceRefs: ["msg_del_only"],
    });
    expect(pureDeleteWiki.ok).toBe(true);
    if (!pureDeleteWiki.ok) throw new Error(pureDeleteWiki.reason);
    const scannedPureDel = app.cognitiveIndex.vault.readDocumentById("wiki_r8_pure_del")!;
    expect(stripFn(scannedPureDel, new Set(["msg_del_only"])).action).toBe("deleted");
    expect(fs.existsSync(scannedPureDel.filePath)).toBe(false);

    // 9b. P0-7: Secret pre-read exception MUST fail-fast BEFORE mutating or deleting underlying secret!
    app.credBroker.setManagedSecret("ANTHROPIC_API_KEY", "sk-ant-r6-intact-1111");
    const trustR6 = await fetch(`${baseUrl}/api/settings/cloud-providers/anthropic`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ trustedForConversation: true }),
    });
    expect(trustR6.status).toBe(200);
    const brokerStore = (app.credBroker as unknown as {
      store: { get: (k: string) => string | null; delete: (k: string) => void };
    }).store;
    const origStoreGet = brokerStore.get.bind(brokerStore);
    let deleteInvoked = false;
    brokerStore.get = () => { throw new Error("simulated keychain locked on pre-read"); };
    brokerStore.delete = (k: string) => { deleteInvoked = true; origStoreDel(k); };
    try {
      const preReadFail = await fetch(`${baseUrl}/api/settings/secrets/ANTHROPIC_API_KEY`, {
        method: "DELETE",
        headers,
      });
      expect(preReadFail.status).toBeGreaterThanOrEqual(400);
      expect(deleteInvoked).toBe(false);
    } finally {
      brokerStore.get = origStoreGet;
      brokerStore.delete = origStoreDel;
    }
    expect(app.credBroker.getStoredSecretDirect("ANTHROPIC_API_KEY")).toBe("sk-ant-r6-intact-1111");
  });
});
