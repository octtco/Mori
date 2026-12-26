import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HubPimBackend } from "../src/agent/orchestration/remote_pim_backend.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { IndeterminateSideEffectError } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { AlcorNodeDaemon } from "../src/node/alcor_node_daemon.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeCaptureProvider(captured: ModelProviderRequest[], replyText = "OK"): ModelProvider {
  return {
    name: "mock_capture",
    model: "mock-p3",
    isMock: true,
    async *stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
      captured.push(request);
      yield { type: "delta", text: replyText };
      yield {
        type: "completed",
        text: replyText,
        usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 },
      };
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

function flattenRequestMessages(req: ModelProviderRequest): string {
  const parts: string[] = [];
  for (const m of req.messages) parts.push(m.content);
  for (const item of req.items ?? []) {
    if (item.type === "message") parts.push(item.content);
  }
  return parts.join("\n");
}

describe("Phase 3 — Outbound Device Nodes, Offline Queue & 7x24 Linux Hub Integration", () => {
  test("1. pair -> connect -> /api/nodes -> dynamic [AVAILABLE ACP ROSTER] & [DEVICE NODES] with invariant static System Prompt hash (and 0-node zero diff)", async () => {
    const dataDir = makeTempDir("alcor-p3-int-pair-");
    const captured: ModelProviderRequest[] = [];
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app = bootstrapAssistant(config, {
      secretStore: new LocalFileSecretStore(dataDir),
      provider: makeCaptureProvider(captured, "Received."),
      env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    let daemon: AlcorNodeDaemon | null = null;
    try {
      const base = app.server.url.replace(/\/$/, "");
      const mainSession = app.db.getOrCreatePrimaryBotSession();

      // Baseline turn with 0 remote nodes -> ZERO prompt diff, no [DEVICE NODES] or [AVAILABLE ACP ROSTER].
      await app.runtime.sendMessage({ sessionId: mainSession.id, content: "Hello baseline", dataClass: "personal" }).completion;
      expect(captured.length).toBeGreaterThanOrEqual(1);
      const baselineReq = captured[captured.length - 1]!;
      const baselineInstructionsHash = sha256(baselineReq.instructions);
      const baselineDynamic = flattenRequestMessages(baselineReq);
      expect(baselineDynamic).not.toContain("[DEVICE NODES]");
      expect(baselineDynamic).not.toContain("[AVAILABLE ACP ROSTER]");

      // Pair remote node via REST POST /api/nodes/pair
      const pairRes = await fetch(`${base}/api/nodes/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId: "mac-studio", label: "Mac Studio" }),
      });
      expect(pairRes.status).toBe(201);
      const pairBody = (await pairRes.json()) as {
        nodeId: string;
        label: string;
        token: string;
        tokenMasked: string;
        issuedAt: string;
        connectHint: string;
      };
      expect(pairBody.nodeId).toBe("mac-studio");
      expect(pairBody.label).toBe("Mac Studio");
      expect(pairBody.token).toMatch(/^alcor_node_[0-9a-f]{48}$/);
      expect(pairBody.tokenMasked).not.toBe(pairBody.token);
      expect(pairBody.connectHint).not.toContain(pairBody.token);

      // Verify plaintext token is NEVER persisted in state.json or audit logs!
      const rawRegistry = app.db.getState("device_nodes_registry_v1") ?? "";
      expect(rawRegistry).not.toContain(pairBody.token);
      const audits = JSON.stringify(app.db.listAuditEvents(50));
      expect(audits).not.toContain(pairBody.token);

      // Connect real AlcorNodeDaemon over real WebSocket /ws/node
      daemon = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-studio",
        label: "Mac Studio",
        token: pairBody.token,
        platform: "macos",
        enablePim: false,
        probeAcpCapabilities: () => [
          { agentId: "codex", available: true, authenticated: true, version: "2.4.0", binaryPath: "/opt/homebrew/bin/codex-acp" },
        ],
        heartbeatIntervalMs: 60_000,
      });
      daemon.start();
      await daemon.waitUntilConnected(5000);

      // Verify GET /api/nodes & GET /api/executors/roster
      const nodesRes = await fetch(`${base}/api/nodes`);
      expect(nodesRes.status).toBe(200);
      const nodesBody = (await nodesRes.json()) as {
        hub: { deviceId: string; label: string; platform: string; mode: string };
        nodes: Array<{ nodeId: string; online: boolean; isLocal: boolean; capabilities: { acpAgents: Array<{ agentId: string }> } }>;
        waitingWorkSessions: unknown[];
      };
      expect(nodesBody.hub.deviceId).toBeTruthy();
      expect(nodesBody.waitingWorkSessions).toEqual([]);
      const macNode = nodesBody.nodes.find((n) => n.nodeId === "mac-studio");
      expect(macNode).toBeDefined();
      expect(macNode!.online).toBe(true);
      expect(macNode!.isLocal).toBe(false);
      expect(macNode!.capabilities.acpAgents.some((a) => a.agentId === "codex")).toBe(true);

      const rosterRes = await fetch(`${base}/api/executors/roster`);
      expect(rosterRes.status).toBe(200);
      const rosterBody = (await rosterRes.json()) as {
        entries: Array<{ nodeId: string; agentId: string; ready: boolean; enabled: boolean }>;
      };
      const remoteCodex = rosterBody.entries.find((e) => e.nodeId === "mac-studio" && e.agentId === "codex");
      expect(remoteCodex).toBeDefined();
      expect(remoteCodex!.enabled).toBe(true);
      expect(remoteCodex!.ready).toBe(true);

      // Second Companion turn: static System Prompt hash MUST remain 100% invariant while dynamic context gains both blocks!
      await app.runtime.sendMessage({ sessionId: mainSession.id, content: "Check remote devices", dataClass: "personal" }).completion;
      const connectedReq = captured[captured.length - 1]!;
      expect(sha256(connectedReq.instructions)).toBe(baselineInstructionsHash);
      const connectedDynamic = flattenRequestMessages(connectedReq);
      expect(connectedDynamic).toContain("[AVAILABLE ACP ROSTER]");
      expect(connectedDynamic).toContain("node=mac-studio");
      expect(connectedDynamic).toContain("[DEVICE NODES]");
      expect(connectedDynamic).toContain("mac-studio");

      // Zero disk writes on no-op syncRemoteNodeCapabilities and reapStaleNodes
      const beforeCapState = app.db.getState("acp_capability_cards_v1");
      const macView = app.deviceNodeHub.getNode("mac-studio")!;
      app.acpCapabilityStore.syncRemoteNodeCapabilities(macView);
      expect(app.db.getState("acp_capability_cards_v1")).toBe(beforeCapState);

      const beforeRegState = app.db.getState("device_nodes_registry_v1");
      expect(app.deviceNodeHub.reapStaleNodes()).toEqual([]);
      expect(app.db.getState("device_nodes_registry_v1")).toBe(beforeRegState);
    } finally {
      daemon?.stop();
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("2. offline pinned_node queues in waiting_for_device (status=paused, A06 isolated) and auto-drains to completion on reconnect", async () => {
    const dataDir = makeTempDir("alcor-p3-int-offline-");
    const captured: ModelProviderRequest[] = [];
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app = bootstrapAssistant(config, {
      secretStore: new LocalFileSecretStore(dataDir),
      provider: makeCaptureProvider(captured, "任务已汇总完成。"),
      env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    let daemon: AlcorNodeDaemon | null = null;
    try {
      const base = app.server.url.replace(/\/$/, "");
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const sideSession = app.db.createSession({
        kind: "bot",
        title: "Isolated Side Chat",
        channel: "web_sidechat",
        parentSessionId: mainSession.id,
      });

      const paired = app.deviceNodeHub.issueNodeToken({ nodeId: "mac-studio", label: "Mac Studio" });

      // Spawn coding task while mac-studio is OFFLINE
      const spawned = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Remote Build",
        goal: "Run unit tests on mac-studio",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodeId: "mac-studio",
        nodePolicy: "pinned_node",
      });
      await spawned.completion;

      // Must keep SQLite sessions.status === "paused" (Swift wire-compat) and populate waitingForNodeId in taskSpecJson
      const detail = app.workSessions.getWorkSessionDetail(spawned.workSession.id);
      expect(detail.session.status).toBe("paused");
      expect(detail.spec.waitingForNodeId).toBe("mac-studio");
      expect(detail.spec.waitingForDeviceSince).toBeTruthy();

      const waitingList = app.workSessions.listWaitingForDeviceWorkSessions();
      expect(waitingList.some((w) => w.workSessionId === spawned.workSession.id && w.waitingForNodeId === "mac-studio")).toBe(true);

      // GET /api/nodes reflects waitingWorkSessions
      const nodesRes = await fetch(`${base}/api/nodes`);
      const nodesJson = (await nodesRes.json()) as { waitingWorkSessions: Array<{ workSessionId: string; waitingForNodeId: string }> };
      expect(nodesJson.waitingWorkSessions.some((w) => w.workSessionId === spawned.workSession.id)).toBe(true);

      // A06 check: main chat sees [WAITING FOR DEVICE] in LIVE WORK MAP, side chat does NOT!
      const mainMap = app.workSessions.buildLiveWorkMap(mainSession.id, "full_trust", false);
      expect(mainMap?.text).toContain("[WAITING FOR DEVICE]");
      expect(mainMap?.text).toContain("mac-studio");
      const sideMap = app.workSessions.buildLiveWorkMap(sideSession.id, "full_trust", false);
      expect(sideMap).toBeNull();

      // Main chat got queued notice & audit logged work.waiting_for_device
      const mainMsgsBefore = app.db.listMessages(mainSession.id);
      expect(mainMsgsBefore.some((m) => m.content.includes("mac-studio") && m.content.includes("等待"))).toBe(true);
      expect(app.db.listAuditEvents(50).some((e) => e.eventType === "work.waiting_for_device" && e.sessionId === spawned.workSession.id)).toBe(true);

      // Bring mac-studio online -> auto-drain resumes & completes the task!
      let executedPrompts: string[] = [];
      daemon = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-studio",
        label: "Mac Studio",
        token: paired.token,
        platform: "macos",
        enablePim: false,
        probeAcpCapabilities: () => [
          { agentId: "codex", available: true, authenticated: true, version: "2.4.0" },
        ],
        taskRunner: async (dispatch) => {
          executedPrompts.push(dispatch.prompt);
          return {
            ok: true,
            outputText: "Remote mac-studio build succeeded!",
            aborted: false,
            agentId: "codex",
          };
        },
        heartbeatIntervalMs: 60_000,
      });
      daemon.start();
      await daemon.waitUntilConnected(5000);

      await waitFor(() => app.db.getSession(spawned.workSession.id)?.status === "completed", 8000);
      expect(executedPrompts.length).toBe(1);
      expect(executedPrompts[0]).toContain("Run unit tests on mac-studio");

      const finalDetail = app.workSessions.getWorkSessionDetail(spawned.workSession.id);
      expect(finalDetail.session.status).toBe("completed");
      expect(finalDetail.spec.waitingForNodeId).toBeNull();
      expect(finalDetail.artifacts.length).toBeGreaterThanOrEqual(1);
      expect(finalDetail.artifacts[0]!.content).toContain("Remote mac-studio build succeeded!");
      expect(app.db.listAuditEvents(50).some((e) => e.eventType === "work.device_resumed" && e.sessionId === spawned.workSession.id)).toBe(true);

      await app.workSessions.waitForDelivery(spawned.workSession.id);
      const mainMsgsAfter = app.db.listMessages(mainSession.id);
      expect(mainMsgsAfter.some((m) => Boolean(m.metadata.workerDigest && (m.metadata.workerDigest as { workSessionId?: string }).workSessionId === spawned.workSession.id))).toBe(true);
    } finally {
      daemon?.stop();
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("3. mid-task disconnect transitions cleanly to waiting_for_device and auto-resumes & completes on reconnect", async () => {
    const dataDir = makeTempDir("alcor-p3-int-midtask-");
    const captured: ModelProviderRequest[] = [];
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app = bootstrapAssistant(config, {
      secretStore: new LocalFileSecretStore(dataDir),
      provider: makeCaptureProvider(captured, "断线恢复后已完成。"),
      env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    let daemon1: AlcorNodeDaemon | null = null;
    let daemon2: AlcorNodeDaemon | null = null;
    try {
      const base = app.server.url.replace(/\/$/, "");
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const paired = app.deviceNodeHub.issueNodeToken({ nodeId: "mac-studio", label: "Mac Studio" });

      let task1Started = false;
      daemon1 = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-studio",
        label: "Mac Studio",
        token: paired.token,
        platform: "macos",
        enablePim: false,
        probeAcpCapabilities: () => [
          { agentId: "codex", available: true, authenticated: true, version: "2.4.0" },
        ],
        taskRunner: async (_dispatch, ctx) => {
          task1Started = true;
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) {
              resolve();
              return;
            }
            ctx.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return { ok: false, outputText: "", aborted: true, error: "Aborted due to disconnect" };
        },
        heartbeatIntervalMs: 60_000,
      });
      daemon1.start();
      await daemon1.waitUntilConnected(5000);

      const spawned = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Long Remote Job",
        goal: "Refactor backend pipeline",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodeId: "mac-studio",
        nodePolicy: "pinned_node",
      });

      await waitFor(() => task1Started, 5000);

      // Kill daemon1 mid-task!
      daemon1.stop();
      daemon1 = null;

      await spawned.completion;
      await waitFor(() => {
        const d = app.workSessions.getWorkSessionDetail(spawned.workSession.id);
        return d.session.status === "paused" && d.spec.waitingForNodeId === "mac-studio";
      }, 5000);

      expect(app.workSessions.getActiveAttemptId(spawned.workSession.id)).toBeNull();

      // Reconnect as daemon2 -> auto-resumes & completes!
      let attempt2Count = 0;
      daemon2 = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-studio",
        label: "Mac Studio",
        token: paired.token,
        platform: "macos",
        enablePim: false,
        probeAcpCapabilities: () => [
          { agentId: "codex", available: true, authenticated: true, version: "2.4.0" },
        ],
        taskRunner: async () => {
          attempt2Count += 1;
          return {
            ok: true,
            outputText: "Completed cleanly after reconnect!",
            aborted: false,
            agentId: "codex",
          };
        },
        heartbeatIntervalMs: 60_000,
      });
      daemon2.start();
      await daemon2.waitUntilConnected(5000);

      await waitFor(() => app.db.getSession(spawned.workSession.id)?.status === "completed", 8000);
      expect(attempt2Count).toBe(1);
      const finalDetail = app.workSessions.getWorkSessionDetail(spawned.workSession.id);
      expect(finalDetail.artifacts.some((a) => a.content.includes("Completed cleanly after reconnect!"))).toBe(true);
    } finally {
      daemon1?.stop();
      daemon2?.stop();
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("4. nodePolicy=any_online automatically picks an online capable node (and queues + auto-drains when none online)", async () => {
    const dataDir = makeTempDir("alcor-p3-int-any-");
    const captured: ModelProviderRequest[] = [];
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app = bootstrapAssistant(config, {
      secretStore: new LocalFileSecretStore(dataDir),
      provider: makeCaptureProvider(captured, "自动选路完成。"),
      env: { PATH: "/usr/bin:/bin", HOME: dataDir, ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    let daemon: AlcorNodeDaemon | null = null;
    try {
      const base = app.server.url.replace(/\/$/, "");
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const paired = app.deviceNodeHub.issueNodeToken({ nodeId: "linux-gpu", label: "Linux GPU Box" });

      // Part A: when 0 nodes have codex online, any_online queues cleanly with waitingForNodeId="any_online"
      const queued = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Any Online Queued",
        goal: "Wait for any capable node",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodePolicy: "any_online",
      });
      await queued.completion;
      const queuedDetail = app.workSessions.getWorkSessionDetail(queued.workSession.id);
      expect(queuedDetail.session.status).toBe("paused");
      expect(queuedDetail.spec.waitingForNodeId).toBe("any_online");

      // Connect linux-gpu with codex -> auto-drains the queued any_online session!
      const executedTitles: string[] = [];
      daemon = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "linux-gpu",
        label: "Linux GPU Box",
        token: paired.token,
        platform: "linux",
        enablePim: false,
        probeAcpCapabilities: () => [
          { agentId: "codex", available: true, authenticated: true, version: "2.5.0" },
        ],
        taskRunner: async (dispatch) => {
          executedTitles.push(dispatch.title ?? "");
          return {
            ok: true,
            outputText: `Executed on linux-gpu: ${dispatch.title ?? ""}`,
            aborted: false,
            agentId: "codex",
          };
        },
        heartbeatIntervalMs: 60_000,
      });
      daemon.start();
      await daemon.waitUntilConnected(5000);

      await waitFor(() => app.db.getSession(queued.workSession.id)?.status === "completed", 8000);
      expect(executedTitles).toContain("Any Online Queued");

      // Part B: immediate any_online dispatch when linux-gpu is already online
      const immediate = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Any Online Immediate",
        goal: "Dispatch right away",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodePolicy: "any_online",
      });
      await immediate.completion;
      const immDetail = app.workSessions.getWorkSessionDetail(immediate.workSession.id);
      expect(immDetail.session.status).toBe("completed");
      expect(immDetail.spec.nodeId).toBe("linux-gpu");
      expect(executedTitles).toContain("Any Online Immediate");
    } finally {
      daemon?.stop();
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("5. 7x24 Linux Hub HubPimBackend proxies Calendar & Reminders to online Mac daemon, errors cleanly offline, and throws IndeterminateSideEffectError on write disconnect", async () => {
    const dataDir = makeTempDir("alcor-p3-int-pim-");
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app = bootstrapAssistant(config, {
      secretStore: new LocalFileSecretStore(dataDir),
      env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "hub" },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    let macDaemon: AlcorNodeDaemon | null = null;
    try {
      expect(app.pimBackend.backendName).toBe("remote_mac_node_pim");
      const hubPim = new HubPimBackend(app.deviceNodeHub);
      const base = app.server.url.replace(/\/$/, "");

      // Offline Mac -> clean actionable offline error
      await expect(hubPim.listUpcomingEvents(7)).rejects.toThrow(/离线/);
      await expect(app.pimBackend.listAgentInboxReminders()).rejects.toThrow(/离线/);

      // Connect macOS daemon backed by InMemoryPimBackend
      const paired = app.deviceNodeHub.issueNodeToken({ nodeId: "mac-mini", label: "Mac Mini" });
      const macPim = new InMemoryPimBackend();
      macDaemon = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-mini",
        label: "Mac Mini",
        token: paired.token,
        platform: "macos",
        enablePim: true,
        pimBackend: macPim,
        probeAcpCapabilities: () => [],
        heartbeatIntervalMs: 60_000,
      });
      macDaemon.start();
      await macDaemon.waitUntilConnected(5000);

      // Calendar create & list proxied transparently to Mac
      const startIso = new Date(Date.now() + 60 * 60_000).toISOString();
      const endIso = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      const createdEvt = await hubPim.createCalendarEvent({
        calendarName: "Work",
        title: "Architecture Sync",
        startIso,
        endIso,
        notes: "Discuss Phase 3",
      });
      expect(createdEvt.title).toBe("Architecture Sync");
      const events = await hubPim.listUpcomingEvents(7);
      expect(events.some((e) => e.id === createdEvt.id)).toBe(true);

      // Reminders upsert, list, find, complete proxied transparently to Mac
      const rem = await app.pimBackend.upsertAgentInboxReminder({
        title: "Review PR #42",
        idempotencyKey: "pr-42",
      });
      expect(rem.deduplicated).toBe(false);
      expect(rem.item.agentTag).toBeTruthy();

      const reminders = await app.pimBackend.listAgentInboxReminders();
      expect(reminders.some((r) => r.id === rem.item.id)).toBe(true);
      const found = await app.pimBackend.findAgentInboxByTag(rem.item.agentTag!);
      expect(found?.id).toBe(rem.item.id);
      const completed = await app.pimBackend.completeAgentInboxReminder(rem.item.agentTag!);
      expect(completed.updated).toBe(true);

      // Mid-write disconnect must throw IndeterminateSideEffectError!
      let disconnectTriggered = false;
      const hangingMacPim: InMemoryPimBackend = Object.assign(new InMemoryPimBackend(), {
        async createCalendarEvent(): Promise<never> {
          disconnectTriggered = true;
          macDaemon?.stop();
          return new Promise<never>(() => {
            // Never resolves while simulating abrupt disconnect after write dispatch.
          });
        },
      });
      macDaemon.stop();
      macDaemon = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-mini",
        label: "Mac Mini",
        token: paired.token,
        platform: "macos",
        enablePim: true,
        pimBackend: hangingMacPim,
        probeAcpCapabilities: () => [],
        heartbeatIntervalMs: 60_000,
      });
      macDaemon.start();
      await macDaemon.waitUntilConnected(5000);

      await expect(
        hubPim.createCalendarEvent({
          title: "Indeterminate Event",
          startIso,
          endIso,
        }),
      ).rejects.toBeInstanceOf(IndeterminateSideEffectError);
      expect(disconnectTriggered).toBe(true);

      // Subsequent read after Mac shutdown returns clean offline error again
      await waitFor(() => !app.deviceNodeHub.isNodeOnline("mac-mini"), 3000);
      await expect(hubPim.listUpcomingEvents(7)).rejects.toThrow(/离线/);
    } finally {
      macDaemon?.stop();
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("6. security & guardrails: 401 unauth, revoke drops WS & blocks reconnect (403), local spoofing rejected, V05 restricted blocked, restore_paused & pause_all_background block auto-drain", async () => {
    const dataDir = makeTempDir("alcor-p3-int-sec-");
    const apiToken = "hub-secret-api-token-test-only";
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app = bootstrapAssistant(config, {
      secretStore: new LocalFileSecretStore(dataDir),
      env: {
        PATH: "/usr/bin:/bin",
        ASSISTANT_DISABLE_KEYCHAIN: "1",
        ASSISTANT_PIM_BACKEND: "memory",
        ASSISTANT_API_TOKEN: apiToken,
      },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    let daemonA: AlcorNodeDaemon | null = null;
    let daemonPause: AlcorNodeDaemon | null = null;
    try {
      const base = app.server.url.replace(/\/$/, "");
      const authHeaders = { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" };

      // 1. Unauthenticated /ws/node returns 401
      const unauthWs = await fetch(`${base}/ws/node`);
      expect(unauthWs.status).toBe(401);

      const wrongTokenWs = await fetch(`${base}/ws/node`, {
        headers: { Authorization: "Bearer wrong-token" },
      });
      expect(wrongTokenWs.status).toBe(401);

      // 2. "local" spoofing rejected on pair, revoke, delete, and /ws/node nodeId hint
      const pairLocal = await fetch(`${base}/api/nodes/pair`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ nodeId: "local" }),
      });
      expect(pairLocal.status).toBe(400);

      const pairLocalUpper = await fetch(`${base}/api/nodes/pair`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ nodeId: "LOCAL" }),
      });
      expect(pairLocalUpper.status).toBe(400);

      const revokeLocal = await fetch(`${base}/api/nodes/local/revoke`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(revokeLocal.status).toBe(400);

      const deleteLocal = await fetch(`${base}/api/nodes/local`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(deleteLocal.status).toBe(400);

      // 3. Pair node-a, verify nodeId mismatch returns 403, connect cleanly, then revoke -> drops WS & blocks reconnect (403)
      const pairA = await fetch(`${base}/api/nodes/pair`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ nodeId: "node-a", label: "Node A" }),
      });
      expect(pairA.status).toBe(201);
      const { token: tokenA } = (await pairA.json()) as { token: string };

      const spoofHintRes = await fetch(`${base}/ws/node?nodeId=node-b`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      expect(spoofHintRes.status).toBe(403);

      const spoofLocalHintRes = await fetch(`${base}/ws/node?nodeId=local`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      expect(spoofLocalHintRes.status).toBe(403);

      daemonA = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "node-a",
        token: tokenA,
        platform: "linux",
        enablePim: false,
        probeAcpCapabilities: () => [{ agentId: "codex", available: true, authenticated: true, version: "2.4.0" }],
        heartbeatIntervalMs: 60_000,
      });
      daemonA.start();
      await daemonA.waitUntilConnected(5000);
      expect(app.deviceNodeHub.isNodeOnline("node-a")).toBe(true);

      // Revoke active node -> immediately disconnects WS
      const revokeA = await fetch(`${base}/api/nodes/node-a/revoke`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ reason: "Compromised laptop" }),
      });
      expect(revokeA.status).toBe(200);
      const revokeBody = (await revokeA.json()) as { ok: boolean; revoked: boolean; disconnected: boolean };
      expect(revokeBody.ok).toBe(true);
      expect(revokeBody.revoked).toBe(true);
      expect(revokeBody.disconnected).toBe(true);
      expect(app.deviceNodeHub.isNodeOnline("node-a")).toBe(false);

      // Reconnect with revoked token or nodeId returns 403!
      const reconnectRevoked = await fetch(`${base}/ws/node?nodeId=node-a`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      expect(reconnectRevoked.status).toBe(403);
      daemonA.stop();
      daemonA = null;

      // 4. V05 restricted remote dispatch blocked without explicit allowRestrictedModelEgress
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const pairedB = app.deviceNodeHub.issueNodeToken({ nodeId: "node-b", label: "Node B" });
      expect(() =>
        app.workSessions.spawnWorkSession({
          parentSessionId: mainSession.id,
          title: "Secret Tax Calc",
          goal: "Process restricted tax data remotely",
          dataClass: "restricted",
          profile: "coding",
          executor: "codex",
          acpAgentId: "codex",
          nodeId: "node-b",
          nodePolicy: "pinned_node",
        }),
      ).toThrow(/V05|restricted/i);

      // 5. restore_paused AND pause_all_background block auto-drain on reconnect & POST /api/nodes/:id/drain
      const queued = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Guarded Drain Job",
        goal: "Must not auto-drain while paused",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodeId: "node-b",
        nodePolicy: "pinned_node",
      });
      await queued.completion;
      expect(app.db.getSession(queued.workSession.id)?.status).toBe("paused");

      // Enable restore_paused BEFORE node-b connects
      app.db.setState("restore_paused", "true");
      let ranCount = 0;
      daemonPause = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "node-b",
        token: pairedB.token,
        platform: "linux",
        enablePim: false,
        probeAcpCapabilities: () => [{ agentId: "codex", available: true, authenticated: true, version: "2.4.0" }],
        taskRunner: async () => {
          ranCount += 1;
          return { ok: true, outputText: "Drained after unpause!", aborted: false, agentId: "codex" };
        },
        heartbeatIntervalMs: 60_000,
      });
      daemonPause.start();
      await daemonPause.waitUntilConnected(5000);
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Must NOT have drained under restore_paused!
      expect(app.db.getSession(queued.workSession.id)?.status).toBe("paused");
      expect(ranCount).toBe(0);

      // Manual POST /api/nodes/node-b/drain also respects restore_paused
      const drainWhileRestorePaused = await fetch(`${base}/api/nodes/node-b/drain`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(drainWhileRestorePaused.status).toBe(200);
      expect(((await drainWhileRestorePaused.json()) as { resumedWorkSessionIds: string[] }).resumedWorkSessionIds).toEqual([]);

      // Switch to pause_all_background = true (clear restore_paused) -> still blocked!
      app.db.setState("restore_paused", "false");
      app.db.setState("pause_all_background", "true");
      expect(app.workSessions.drainWaitingForDevice("node-b")).toEqual([]);
      expect(ranCount).toBe(0);

      // Clear pause_all_background -> manual drain endpoint resumes & completes!
      app.db.setState("pause_all_background", "false");
      const drainNow = await fetch(`${base}/api/nodes/node-b/drain`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(drainNow.status).toBe(200);
      const drainJson = (await drainNow.json()) as { nodeId: string; resumedWorkSessionIds: string[] };
      expect(drainJson.nodeId).toBe("node-b");
      expect(drainJson.resumedWorkSessionIds).toEqual([queued.workSession.id]);

      await waitFor(() => app.db.getSession(queued.workSession.id)?.status === "completed", 8000);
      expect(ranCount).toBe(1);
    } finally {
      daemonA?.stop();
      daemonPause?.stop();
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("7. verifier regressions: any_online drain on mac-beta when mac-alpha is also online, explicit remote nodeId defaults nodePolicy=pinned_node, and same-daemon mid-task WS drop + auto-reconnect has maxConcurrent=1 & 0 leaked activeTaskCount", async () => {
    const dataDir = makeTempDir("alcor-p3-int-reg-");
    const captured: ModelProviderRequest[] = [];
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app = bootstrapAssistant(config, {
      secretStore: new LocalFileSecretStore(dataDir),
      provider: makeCaptureProvider(captured, "回归测试完成。"),
      env: { PATH: "/usr/bin:/bin", HOME: dataDir, ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    let daemonAlpha: AlcorNodeDaemon | null = null;
    let daemonBeta: AlcorNodeDaemon | null = null;
    let daemonFlap: AlcorNodeDaemon | null = null;
    try {
      const base = app.server.url.replace(/\/$/, "");
      const mainSession = app.db.getOrCreatePrimaryBotSession();

      // Regression 2 (P2): explicit remote nodeId without nodePolicy defaults to nodePolicy="pinned_node"
      // (matching [AVAILABLE ACP ROSTER] tool call hint), and uppercase "LOCAL" normalizes to "local".
      const wsTool = app.workSessions.createTools().find((t) => t.descriptor.name === "work_session")!;
      const toolSpawnRemote = await wsTool.execute(
        {
          action: "spawn",
          title: "Explicit Node Without Policy",
          goal: "Run on mac-studio-off",
          profile: "coding",
          executor: "codex",
          nodeId: "mac-studio-off",
        },
        { sessionId: mainSession.id, idempotencyKey: "reg-explicit-node-1", channelDataScope: "full_trust", contextDataClass: "personal" },
      );
      const toolRemoteOut = toolSpawnRemote.output as {
        workSessionId: string;
        status: string;
        waitingForNodeId?: string;
        nodeId: string;
        nodePolicy: string;
      };
      expect(toolRemoteOut.status).toBe("paused");
      expect(toolRemoteOut.waitingForNodeId).toBe("mac-studio-off");
      expect(toolRemoteOut.nodeId).toBe("mac-studio-off");
      expect(toolRemoteOut.nodePolicy).toBe("pinned_node");
      const persistedRemoteSpec = app.workSessions.getWorkSessionDetail(toolRemoteOut.workSessionId).spec;
      expect(persistedRemoteSpec.nodeId).toBe("mac-studio-off");
      expect(persistedRemoteSpec.nodePolicy).toBe("pinned_node");

      const spawnedLocalUpper = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Uppercase LOCAL Node",
        goal: "Normalize LOCAL to local",
        executor: "internal",
        nodeId: "LOCAL",
      });
      await spawnedLocalUpper.completion;
      const persistedLocalSpec = app.workSessions.getWorkSessionDetail(spawnedLocalUpper.workSession.id).spec;
      expect(persistedLocalSpec.nodeId).toBe("local");
      expect(persistedLocalSpec.nodePolicy).toBe("local");

      // Regression 1 (P1): drainWaitingForDevice("mac-beta") drains any_online task even when "mac-alpha" is also online
      const queuedAny = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Any Online Beta Drain",
        goal: "Drain specifically onto mac-beta",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodePolicy: "any_online",
      });
      await queuedAny.completion;
      expect(app.workSessions.getWorkSessionDetail(queuedAny.workSession.id).spec.waitingForNodeId).toBe("any_online");

      // Pause background auto-drain while both mac-alpha and mac-beta come online
      app.db.setState("pause_all_background", "true");
      const pairAlpha = app.deviceNodeHub.issueNodeToken({ nodeId: "mac-alpha", label: "Mac Alpha" });
      const pairBeta = app.deviceNodeHub.issueNodeToken({ nodeId: "mac-beta", label: "Mac Beta" });

      let alphaRan = 0;
      let betaRan = 0;
      daemonAlpha = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-alpha",
        label: "Mac Alpha",
        token: pairAlpha.token,
        platform: "macos",
        enablePim: false,
        probeAcpCapabilities: () => [{ agentId: "codex", available: true, authenticated: true, version: "2.4.0" }],
        taskRunner: async () => {
          alphaRan += 1;
          return { ok: true, outputText: "Ran on mac-alpha", aborted: false, agentId: "codex" };
        },
        heartbeatIntervalMs: 60_000,
      });
      daemonBeta = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-beta",
        label: "Mac Beta",
        token: pairBeta.token,
        platform: "macos",
        enablePim: false,
        probeAcpCapabilities: () => [{ agentId: "codex", available: true, authenticated: true, version: "2.4.0" }],
        taskRunner: async () => {
          betaRan += 1;
          return { ok: true, outputText: "Ran on mac-beta", aborted: false, agentId: "codex" };
        },
        heartbeatIntervalMs: 60_000,
      });
      daemonAlpha.start();
      daemonBeta.start();
      await Promise.all([daemonAlpha.waitUntilConnected(5000), daemonBeta.waitUntilConnected(5000)]);

      // Unpause and explicitly drain onto mac-beta via REST POST /api/nodes/mac-beta/drain
      app.db.setState("pause_all_background", "false");
      const drainBetaRes = await fetch(`${base}/api/nodes/mac-beta/drain`, { method: "POST" });
      expect(drainBetaRes.status).toBe(200);
      const drainBetaJson = (await drainBetaRes.json()) as { nodeId: string; resumedWorkSessionIds: string[] };
      expect(drainBetaJson.nodeId).toBe("mac-beta");
      expect(drainBetaJson.resumedWorkSessionIds).toEqual([queuedAny.workSession.id]);

      await waitFor(() => app.db.getSession(queuedAny.workSession.id)?.status === "completed", 8000);
      expect(betaRan).toBe(1);
      expect(alphaRan).toBe(0);
      expect(app.workSessions.getWorkSessionDetail(queuedAny.workSession.id).spec.nodeId).toBe("mac-beta");

      // Regression 3 (Same-daemon mid-task WS drop via reapStaleNodes + auto-reconnect):
      // Must abort attempt 1 on WS close (maxConcurrent === 1) and leave Hub activeTaskCount === 0!
      const pairFlap = app.deviceNodeHub.issueNodeToken({ nodeId: "mac-flap", label: "Mac Flap" });
      let runCounter = 0;
      let currentConcurrent = 0;
      let maxConcurrent = 0;
      let attempt1Started = false;
      let attempt1Aborted = false;

      daemonFlap = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-flap",
        label: "Mac Flap",
        token: pairFlap.token,
        platform: "macos",
        enablePim: false,
        reconnectBaseMs: 40,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 60_000,
        probeAcpCapabilities: () => [{ agentId: "codex", available: true, authenticated: true, version: "2.4.0" }],
        taskRunner: async (_dispatch, ctx) => {
          runCounter += 1;
          const attemptNum = runCounter;
          currentConcurrent += 1;
          if (currentConcurrent > maxConcurrent) maxConcurrent = currentConcurrent;
          try {
            if (attemptNum === 1) {
              attempt1Started = true;
              await new Promise<void>((resolve) => {
                if (ctx.signal.aborted) {
                  attempt1Aborted = true;
                  resolve();
                  return;
                }
                ctx.signal.addEventListener("abort", () => {
                  attempt1Aborted = true;
                  resolve();
                }, { once: true });
              });
              return { ok: false, outputText: "", aborted: true, error: "Aborted on WS drop" };
            }
            return { ok: true, outputText: "Same-daemon auto-reconnect completed cleanly!", aborted: false, agentId: "codex" };
          } finally {
            currentConcurrent -= 1;
          }
        },
      });
      daemonFlap.start();
      await daemonFlap.waitUntilConnected(5000);

      const flapJob = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Same Daemon Reconnect Job",
        goal: "Survive stale reap without duplicate concurrency",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodeId: "mac-flap",
      });
      await waitFor(() => attempt1Started, 5000);

      // Force a Hub-side WS drop via stale reaper while the same daemon stays alive and auto-reconnects
      const reaped = app.deviceNodeHub.reapStaleNodes(new Date(Date.now() + 120_000));
      expect(reaped).toContain("mac-flap");

      await waitFor(() => app.db.getSession(flapJob.workSession.id)?.status === "completed", 8000);
      await waitFor(() => (app.deviceNodeHub.getNode("mac-flap")?.activeTaskCount ?? -1) === 0, 5000);

      expect(attempt1Aborted).toBe(true);
      expect(runCounter).toBe(2);
      expect(maxConcurrent).toBe(1);
      expect(app.deviceNodeHub.getNode("mac-flap")?.activeTaskCount).toBe(0);
    } finally {
      daemonAlpha?.stop();
      daemonBeta?.stop();
      daemonFlap?.stop();
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("8. review P1-1 & P1-2: /ws/node rejects ?token= query param (400) and blocks proxied/non-local open_local (401)", async () => {
    const dataDir = makeTempDir("alcor-p3-int-ws-auth-");
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app = bootstrapAssistant(config, {
      secretStore: new LocalFileSecretStore(dataDir),
      env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    let daemon: AlcorNodeDaemon | null = null;
    try {
      const base = app.server.url.replace(/\/$/, "");

      // Fresh hub with NO ASSISTANT_API_TOKEN and NO paired nodes MUST reject proxied requests with 401!
      const proxiedXff = await fetch(`${base}/ws/node`, {
        headers: { "X-Forwarded-For": "203.0.113.10" },
      });
      expect(proxiedXff.status).toBe(401);

      const proxiedForwarded = await fetch(`${base}/ws/node`, {
        headers: { Forwarded: "for=203.0.113.10;proto=https" },
      });
      expect(proxiedForwarded.status).toBe(401);

      const proxiedRealIp = await fetch(`${base}/ws/node`, {
        headers: { "X-Real-IP": "192.168.1.50" },
      });
      expect(proxiedRealIp.status).toBe(401);

      // Pair a node and get a real valid token.
      const pairRes = await fetch(`${base}/api/nodes/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId: "mac-hdr-only", label: "Header Auth Mac" }),
      });
      expect(pairRes.status).toBe(201);
      const { token } = (await pairRes.json()) as { token: string };

      // ?token=<valid> MUST be rejected with 400 (even when Authorization header is also set, or empty ?token=).
      const queryOnly = await fetch(`${base}/ws/node?token=${encodeURIComponent(token)}`);
      expect(queryOnly.status).toBe(400);
      const queryOnlyBody = (await queryOnly.json()) as { error: string };
      expect(queryOnlyBody.error).toContain("Authorization: Bearer");

      const queryWithHeader = await fetch(`${base}/ws/node?token=${encodeURIComponent(token)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(queryWithHeader.status).toBe(400);

      const queryEmpty = await fetch(`${base}/ws/node?token=`);
      expect(queryEmpty.status).toBe(400);

      // Authorization: Bearer header without ?token= connects cleanly via real AlcorNodeDaemon!
      daemon = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-hdr-only",
        token,
        platform: "macos",
        enablePim: false,
        probeAcpCapabilities: () => [],
        heartbeatIntervalMs: 60_000,
      });
      daemon.start();
      await daemon.waitUntilConnected(5000);
      expect(app.deviceNodeHub.isNodeOnline("mac-hdr-only")).toBe(true);
    } finally {
      daemon?.stop();
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("9. review P1-3: Linux Hub HubPimBackend tools block restricted context, public_only scope, and inline secrets via ToolGateway while allowing personal turns", async () => {
    const dataDir = makeTempDir("alcor-p3-int-pim-v05-");
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app = bootstrapAssistant(config, {
      secretStore: new LocalFileSecretStore(dataDir),
      env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "hub" },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    let macDaemon: AlcorNodeDaemon | null = null;
    try {
      expect(app.pimBackend.isRemote).toBe(true);
      const base = app.server.url.replace(/\/$/, "");
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const paired = app.deviceNodeHub.issueNodeToken({ nodeId: "mac-pim-guard", label: "Mac PIM Guard" });
      const macPim = new InMemoryPimBackend();

      macDaemon = new AlcorNodeDaemon({
        hubUrl: base,
        nodeId: "mac-pim-guard",
        token: paired.token,
        platform: "macos",
        enablePim: true,
        pimBackend: macPim,
        probeAcpCapabilities: () => [],
        heartbeatIntervalMs: 60_000,
      });
      macDaemon.start();
      await macDaemon.waitUntilConnected(5000);

      const startIso = new Date(Date.now() + 60 * 60_000).toISOString();
      const endIso = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      const fakeKey = `sk-proj-${"Q".repeat(28)}`;

      // Restricted context blocked on read & write tools.
      const restrictedList = await app.toolGateway.invoke(
        "calendar_list_events",
        { daysAhead: 7 },
        { sessionId: mainSession.id, channel: "web", contextDataClasses: ["restricted"], channelDataScope: "full_trust" },
      );
      expect(restrictedList.execution.status).toBe("failed");
      expect(restrictedList.execution.errorText).toMatch(/V05|restricted/);

      const restrictedCreate = await app.toolGateway.invoke(
        "calendar_create_event",
        { calendarName: "个人", title: "Tax Audit", startIso, endIso },
        { sessionId: mainSession.id, channel: "web", contextDataClasses: ["restricted"], channelDataScope: "full_trust" },
      );
      expect(restrictedCreate.execution.status).toBe("failed");
      expect(restrictedCreate.execution.errorText).toMatch(/V05|restricted/);

      // public_only scope blocked on reminder tool.
      const publicOnlyRem = await app.toolGateway.invoke(
        "reminder_agent_inbox",
        { action: "list" },
        { sessionId: mainSession.id, channel: "web", contextDataClasses: ["public"], channelDataScope: "public_only" },
      );
      expect(publicOnlyRem.execution.status).toBe("failed");
      expect(publicOnlyRem.execution.errorText).toContain("public_only");

      // Inline secret blocked on mutating call even in personal context.
      const secretCreate = await app.toolGateway.invoke(
        "calendar_create_event",
        { calendarName: "个人", title: "Rotate Token", notes: `key=${fakeKey}`, startIso, endIso },
        { sessionId: mainSession.id, channel: "web", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
      );
      expect(secretCreate.execution.status).toBe("failed");
      expect(macPim.events).toHaveLength(0);

      // Normal personal turn succeeds cleanly!
      const personalCreate = await app.toolGateway.invoke(
        "calendar_create_event",
        { calendarName: "个人", title: "Design Review", notes: "Phase 3 follow-up", startIso, endIso },
        { sessionId: mainSession.id, channel: "web", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
      );
      expect(personalCreate.execution.status).toBe("completed");
      expect(macPim.events).toHaveLength(1);
      expect(macPim.events[0]?.title).toBe("Design Review");
    } finally {
      macDaemon?.stop();
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("10. review P1-4: Hub restart reconciles in-flight remote task into waiting_for_device, cancels orphaned activeTaskId on reconnect, auto-drains to completion, and watchdog reconciles stalled remote active tasks", async () => {
    const dataDir = makeTempDir("alcor-p3-int-restart-");
    const env = { PATH: "/usr/bin:/bin", HOME: dataDir, ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" };
    const config1 = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app1 = bootstrapAssistant(config1, {
      secretStore: new LocalFileSecretStore(dataDir),
      provider: makeCaptureProvider([], "重启恢复后已完成。"),
      env,
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    let daemon1: AlcorNodeDaemon | null = null;
    let app2: ReturnType<typeof bootstrapAssistant> | null = null;
    let rawWs: WebSocket | null = null;
    let app1Closed = false;
    try {
      const base1 = app1.server.url.replace(/\/$/, "");
      const mainSession = app1.db.getOrCreatePrimaryBotSession();
      const paired = app1.deviceNodeHub.issueNodeToken({ nodeId: "mac-restart", label: "Mac Restart" });

      // Create a user-paused remote session that MUST NOT be overwritten by restart reconciliation.
      const userPaused = app1.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "User Paused Remote",
        goal: "Stay manually paused",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodeId: "mac-restart",
        nodePolicy: "pinned_node",
      });
      await userPaused.completion;
      app1.workSessions.controlWorkSession(userPaused.workSession.id, "pause", "用户手动暂停");
      expect(app1.workSessions.getWorkSessionDetail(userPaused.workSession.id).spec.waitingForNodeId).toBeNull();

      let task1Started = false;
      let capturedOldTaskId = "";
      daemon1 = new AlcorNodeDaemon({
        hubUrl: base1,
        nodeId: "mac-restart",
        label: "Mac Restart",
        token: paired.token,
        platform: "macos",
        enablePim: false,
        probeAcpCapabilities: () => [{ agentId: "codex", available: true, authenticated: true, version: "2.4.0" }],
        taskRunner: async (dispatch, runCtx) => {
          capturedOldTaskId = dispatch.taskId;
          task1Started = true;
          await new Promise<void>((resolve) => {
            if (runCtx.signal.aborted) {
              resolve();
              return;
            }
            runCtx.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return { ok: false, outputText: "", aborted: true };
        },
        heartbeatIntervalMs: 60_000,
      });
      daemon1.start();
      await daemon1.waitUntilConnected(5000);

      const inFlight = app1.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Hub Restart Job",
        goal: "Survive Hub restart cleanly",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodeId: "mac-restart",
        nodePolicy: "pinned_node",
      });
      inFlight.completion.catch(() => undefined);

      await waitFor(() => task1Started && app1.db.listWorkAttempts(inFlight.workSession.id, 1)[0]?.status === "running", 5000);
      expect(capturedOldTaskId).toBeTruthy();

      // Simulate abrupt Hub crash/restart: stop raw Bun server + close DB without quiesce/detach so SQLite
      // keeps sessions.status='active' and work_attempts.status='running'.
      app1.server.server.stop(true);
      app1.traceStore.close();
      app1.db.close();
      app1Closed = true;
      daemon1.stop();
      daemon1 = null;

      // Boot brand-new Hub on the SAME dataDir!
      const config2 = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
      app2 = bootstrapAssistant(config2, {
        secretStore: new LocalFileSecretStore(dataDir),
        provider: makeCaptureProvider([], "重启后自动续跑完成。"),
        env,
        disableBackgroundTimers: true,
        disableHttpServer: false,
      });

      expect(app2.recoveryReport.pausedWorkSessions).toBeGreaterThanOrEqual(1);
      const reconciledDetail = app2.workSessions.getWorkSessionDetail(inFlight.workSession.id);
      expect(reconciledDetail.session.status).toBe("paused");
      expect(reconciledDetail.spec.waitingForNodeId).toBe("mac-restart");
      expect(reconciledDetail.spec.waitingForDeviceSince).toBeTruthy();
      expect(reconciledDetail.spec.waitingForDeviceReason).toContain("Hub 重启");

      const staleAttempt = app2.db.listWorkAttempts(inFlight.workSession.id, 1)[0];
      expect(staleAttempt?.status).toBe("paused");
      expect(staleAttempt?.finishedAt).toBeTruthy();
      expect(staleAttempt?.errorText).toContain("Hub 重启");

      expect(
        app2.db.listAuditEvents(50).some(
          (e) =>
            e.eventType === "work.waiting_for_device"
            && e.sessionId === inFlight.workSession.id
            && (e.payload as { reconciledAfterRestart?: boolean }).reconciledAfterRestart === true,
        ),
      ).toBe(true);

      // User-paused remote session was NOT overwritten!
      const userPausedAfter = app2.workSessions.getWorkSessionDetail(userPaused.workSession.id);
      expect(userPausedAfter.session.status).toBe("paused");
      expect(userPausedAfter.spec.waitingForNodeId).toBeNull();
      expect(userPausedAfter.spec.pauseReason).toBe("用户手动暂停");

      // Reconnect mac-restart over real WebSocket reporting the old orphaned activeTaskId!
      const base2 = app2.server.url.replace(/\/$/, "");
      const wsUrl = `${base2.replace(/^http/, "ws")}/ws/node?nodeId=mac-restart`;
      const receivedFrames: Array<Record<string, unknown>> = [];
      let redispatchedTaskId: string | null = null;

      type BunWsCtor = new (url: string, opts?: { headers?: Record<string, string> }) => WebSocket;
      const WsCtor = globalThis.WebSocket as unknown as BunWsCtor;
      rawWs = new WsCtor(wsUrl, { headers: { Authorization: `Bearer ${paired.token}` } });

      rawWs.addEventListener("open", () => {
        rawWs?.send(JSON.stringify({
          type: "node.hello",
          protocolVersion: 1,
          nodeId: "mac-restart",
          label: "Mac Restart",
          platform: "macos",
          capabilities: {
            acpAgents: [{ agentId: "codex", available: true, authenticated: true, version: "2.4.0" }],
            pim: false,
            worktree: true,
          },
          activeTaskIds: [capturedOldTaskId],
        }));
      });

      rawWs.addEventListener("message", (ev) => {
        const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
        receivedFrames.push(frame);
        if (frame.type === "hub.task_dispatch" && frame.workSessionId === inFlight.workSession.id) {
          redispatchedTaskId = String(frame.taskId);
          rawWs?.send(JSON.stringify({
            type: "node.task_result",
            taskId: redispatchedTaskId,
            attemptId: frame.attemptId,
            nodeId: "mac-restart",
            ok: true,
            outputText: "Resumed and completed after Hub restart!",
            aborted: false,
            agentId: "codex",
          }));
        }
      });

      await waitFor(() => app2!.db.getSession(inFlight.workSession.id)?.status === "completed", 8000);
      expect(receivedFrames).toContainEqual({
        type: "hub.task_cancel",
        taskId: capturedOldTaskId,
        reason: "Orphaned task after Hub restart or disconnect",
      });
      expect(redispatchedTaskId).toBeTruthy();
      expect(redispatchedTaskId).not.toBe(capturedOldTaskId);
      const completedDetail = app2.workSessions.getWorkSessionDetail(inFlight.workSession.id);
      expect(completedDetail.artifacts.some((a) => a.content.includes("Resumed and completed after Hub restart!"))).toBe(true);
      expect(app2.deviceNodeHub.getNode("mac-restart")?.activeTaskCount).toBe(0);

      // Watchdog sweep also reconciles stalled `active` remote work sessions into waiting_for_device!
      rawWs.close(1000, "Done");
      rawWs = null;
      await waitFor(() => !app2!.deviceNodeHub.isNodeOnline("mac-restart"), 3000);

      const stalledRemote = app2.db.createSession({
        kind: "work",
        title: "Stalled Active Remote",
        channel: "work",
        dataClass: "personal",
        parentSessionId: mainSession.id,
        taskSpecJson: JSON.stringify({
          goal: "Stalled active remote work",
          parentSessionId: mainSession.id,
          pendingUpdates: [],
          profile: "coding",
          executor: "codex",
          acpAgentId: "codex",
          nodeId: "mac-restart",
          nodePolicy: "pinned_node",
        }),
      });
      expect(stalledRemote.status).toBe("active");
      const sweepReport = await app2.recoveryWatchdog.runSweep();
      expect(sweepReport.stalledActiveWorkPaused).toBeGreaterThanOrEqual(1);
      const sweptDetail = app2.workSessions.getWorkSessionDetail(stalledRemote.id);
      expect(sweptDetail.session.status).toBe("paused");
      expect(sweptDetail.spec.waitingForNodeId).toBe("mac-restart");
    } finally {
      try { rawWs?.close(); } catch { /* ignore */ }
      daemon1?.stop();
      if (!app1Closed) {
        try { app1.shutdown(); } catch { /* ignore */ }
      }
      if (app2) {
        await app2.shutdownGracefully(1000);
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("11. review P2-5: GET /api/nodes enforces A06 session/side-chat isolation and V05 restricted reason redaction", async () => {
    const dataDir = makeTempDir("alcor-p3-int-nodes-a06-");
    const config = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {});
    const app = bootstrapAssistant(config, {
      secretStore: new LocalFileSecretStore(dataDir),
      env: { PATH: "/usr/bin:/bin", ASSISTANT_DISABLE_KEYCHAIN: "1", ASSISTANT_PIM_BACKEND: "memory" },
      disableBackgroundTimers: true,
      disableHttpServer: false,
    });

    try {
      const base = app.server.url.replace(/\/$/, "");
      const mainSession = app.db.getOrCreatePrimaryBotSession();
      const sideSession = app.db.createSession({
        kind: "bot",
        title: "Private Side Chat",
        channel: "web_sidechat",
        parentSessionId: mainSession.id,
      });

      app.deviceNodeHub.issueNodeToken({ nodeId: "mac-off-a06", label: "Offline Mac" });

      // Main waiting task
      const mainWait = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Main Queued Task",
        goal: "Run on offline mac",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodeId: "mac-off-a06",
        nodePolicy: "pinned_node",
      });
      await mainWait.completion;

      // Side-chat waiting task
      const sideWait = app.workSessions.spawnWorkSession({
        parentSessionId: sideSession.id,
        title: "Side Secret Draft",
        goal: "Private side chat queued work",
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodeId: "mac-off-a06",
        nodePolicy: "pinned_node",
      });
      await sideWait.completion;

      // Restricted waiting task under main session (authorized with allowRestrictedModelEgress so it queues)
      const restrictedWait = app.workSessions.spawnWorkSession({
        parentSessionId: mainSession.id,
        title: "Private Medical Tax Report",
        goal: "Restricted remote task",
        dataClass: "restricted",
        allowRestrictedModelEgress: true,
        profile: "coding",
        executor: "codex",
        acpAgentId: "codex",
        nodeId: "mac-off-a06",
        nodePolicy: "pinned_node",
      });
      await restrictedWait.completion;

      type WaitingItem = { workSessionId: string; title: string; reason: string | null; dataClass: string };

      // 1. Global GET /api/nodes excludes side-chat tasks AND redacts restricted reason by default!
      const globalRes = await fetch(`${base}/api/nodes`);
      expect(globalRes.status).toBe(200);
      const globalBody = (await globalRes.json()) as { waitingWorkSessions: WaitingItem[] };
      expect(globalBody.waitingWorkSessions.some((w) => w.workSessionId === mainWait.workSession.id)).toBe(true);
      expect(globalBody.waitingWorkSessions.some((w) => w.workSessionId === sideWait.workSession.id)).toBe(false);
      const redactedItem = globalBody.waitingWorkSessions.find((w) => w.workSessionId === restrictedWait.workSession.id);
      expect(redactedItem).toBeDefined();
      expect(redactedItem?.title).toMatch(/^受限事务 #/);
      expect(redactedItem?.reason).toBe("受限任务等待设备上线");

      // 2. GET /api/nodes?sessionId=<mainId> returns main's waiting tasks and EXCLUDES side-chat tasks!
      const mainRes = await fetch(`${base}/api/nodes?sessionId=${encodeURIComponent(mainSession.id)}`);
      expect(mainRes.status).toBe(200);
      const mainBody = (await mainRes.json()) as { waitingWorkSessions: WaitingItem[] };
      expect(mainBody.waitingWorkSessions.some((w) => w.workSessionId === mainWait.workSession.id)).toBe(true);
      expect(mainBody.waitingWorkSessions.some((w) => w.workSessionId === sideWait.workSession.id)).toBe(false);

      // 3. GET /api/nodes?sessionId=<sideChatId> returns side-chat task and EXCLUDES main tasks!
      const sideRes = await fetch(`${base}/api/nodes?sessionId=${encodeURIComponent(sideSession.id)}`);
      expect(sideRes.status).toBe(200);
      const sideBody = (await sideRes.json()) as { waitingWorkSessions: WaitingItem[] };
      expect(sideBody.waitingWorkSessions.map((w) => w.workSessionId)).toEqual([sideWait.workSession.id]);

      // 4. allowRestricted=true under full_trust reveals unredacted reason; invalid value returns 400.
      const unredactedRes = await fetch(`${base}/api/nodes?sessionId=${encodeURIComponent(mainSession.id)}&allowRestricted=true`);
      expect(unredactedRes.status).toBe(200);
      const unredactedBody = (await unredactedRes.json()) as { waitingWorkSessions: WaitingItem[] };
      const unredactedItem = unredactedBody.waitingWorkSessions.find((w) => w.workSessionId === restrictedWait.workSession.id);
      expect(unredactedItem?.reason).toContain("mac-off-a06");

      const badFlagRes = await fetch(`${base}/api/nodes?allowRestricted=maybe`);
      expect(badFlagRes.status).toBe(400);

      // 5. allowRestricted=true under public_only scope returns 403 RESTRICTED_DENIED!
      app.gateway.setSlotScope("companion", "public_only");
      const deniedRes = await fetch(`${base}/api/nodes?allowRestricted=true`);
      expect(deniedRes.status).toBe(403);
      const deniedBody = (await deniedRes.json()) as { code?: string };
      expect(deniedBody.code).toBe("RESTRICTED_DENIED");
    } finally {
      await app.shutdownGracefully(1000);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
