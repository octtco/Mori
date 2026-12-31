import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SyncTransportAdapter } from "../src/agent/extensions/types.ts";
import type { ManagedSecretName, SecretStoreBackend } from "../src/kernel/cred_broker.ts";
import { compareHlc, KernelDatabase } from "../src/kernel/db.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { SYNC_DOMAIN_POLICY, type SyncDeltaBundle } from "../src/types.ts";

const migrationsDir = path.resolve(import.meta.dir, "..", "migrations");
const cleanupDirs: string[] = [];
const cleanupApps: Array<{ workSessions: { quiesce: () => Promise<unknown> }; shutdown: () => void }> = [];

afterEach(async () => {
  for (const app of cleanupApps.splice(0)) {
    await app.workSessions.quiesce().catch(() => undefined);
    app.shutdown();
  }
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

class MemorySecretStore implements SecretStoreBackend {
  public readonly kind = "local_file" as const;
  private readonly values = new Map<ManagedSecretName, string>();
  public get(account: ManagedSecretName): string | null { return this.values.get(account) ?? null; }
  public set(account: ManagedSecretName, value: string): void { this.values.set(account, value); }
  public delete(account: ManagedSecretName): void { this.values.delete(account); }
}

function makeNode(
  deviceId: string,
  label: string,
  platform: "macos" | "ios" | "linux",
  extra: Partial<Parameters<typeof bootstrapAssistant>[1]> = {},
) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `alcor-sync-${deviceId}-`));
  cleanupDirs.push(dataDir);
  const config = {
    ...loadConfig([], { ASSISTANT_DATA_DIR: dataDir, ASSISTANT_PROVIDER: "mock" }),
    dataDir,
    migrationsDir,
    port: 0,
  };
  const secretStore = new MemorySecretStore();
  const app = bootstrapAssistant(config, {
    secretStore,
    disableBackgroundTimers: true,
    deviceIdentity: { deviceId, label, platform },
    ...extra,
  });
  cleanupApps.push(app);
  return { app, dataDir, secretStore };
}

describe("Multi-Device Offline-First & Bidirectional Sync Reserved Slots", () => {
  test("persists stable local replica identity across restart and maintains monotonic HLC under clock skew", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-hlc-"));
    cleanupDirs.push(dataDir);

    const db1 = new KernelDatabase({ dataDir, migrationsDir });
    const id1 = db1.ensureLocalDeviceIdentity({ label: "Studio Mac", platform: "macos" });
    expect(id1.deviceId.startsWith("dev_")).toBe(true);

    const c1 = db1.tickSyncClock(1_700_000_000_000);
    const c2 = db1.tickSyncClock(1_700_000_000_000); // same ms
    const c3 = db1.tickSyncClock(1_699_999_999_000); // wall clock jumped backwards!
    expect(compareHlc(c1, c2)).toBe(-1);
    expect(compareHlc(c2, c3)).toBe(-1);

    // Remote peer is 5 minutes ahead -> local HLC advances strictly past remote clock.
    const remoteAhead = "1700000300000-0005-dev_remote_peer";
    const merged = db1.observeRemoteSyncClock(remoteAhead, 1_700_000_000_000);
    expect(compareHlc(remoteAhead, merged)).toBe(-1);
    expect(merged.endsWith(`-${id1.deviceId}`)).toBe(true);
    db1.close();

    // Restart preserves the exact same deviceId and HLC high-water mark.
    const db2 = new KernelDatabase({ dataDir, migrationsDir });
    const id2 = db2.getLocalDeviceIdentity();
    expect(id2.deviceId).toBe(id1.deviceId);
    expect(id2.label).toBe("Studio Mac");
    const c4 = db2.tickSyncClock(1_700_000_000_000);
    expect(compareHlc(merged, c4)).toBe(-1);
    db2.close();
  });

  test("two offline Alcor nodes bidirectionally sync Markdown rules/wiki + primary chat, fast-forward cleanly, fork conflicts non-destructively, and enforce G-Set R11 tombstones", async () => {
    const { app: nodeA } = makeNode("dev_studio", "Mac Studio", "macos");
    const { app: nodeB } = makeNode("dev_macbook", "MacBook Air", "macos");

    // 1. Node A works completely offline: creates rule, wiki page, and chats in primary session.
    const ruleA = nodeA.cognitiveIndex.upsertRuleAndSync({
      id: "rule_sync_format",
      key: "report.format",
      scope: { projectId: "alpha" },
      visibility: { kind: "project", id: "alpha" },
      authority: "user_explicit",
      body: "Always start with an executive summary.",
    });
    expect(ruleA.ok).toBe(true);
    if (!ruleA.ok) throw new Error(ruleA.reason);
    expect(ruleA.document.originDeviceId).toBe("dev_studio");
    expect(ruleA.document.syncClock).toBeTruthy();

    const wikiA = nodeA.cognitiveIndex.upsertWikiPageAndSync({
      slug: "alpha-launch",
      entityKey: "project:alpha:launch",
      title: "Alpha Launch",
      scope: { projectId: "alpha" },
      visibility: { kind: "project", id: "alpha" },
      currentSection: "- 计划周五发布星云版本",
      sourceRefs: ["message:msg_origin_a"],
    });
    expect(wikiA.ok).toBe(true);

    const primaryA = nodeA.db.getOrCreatePrimaryBotSession();
    const resMsgA = await fetch(`${nodeA.server.url}/api/sessions/${primaryA.id}/messages?sync=true`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Alcor-Device-Id": "dev_studio",
        "X-Alcor-Platform": "macos",
        "Idempotency-Key": "mut_offline_a_1",
      },
      body: JSON.stringify({ content: "我们在离线状态下记录了星云发布计划" }),
    });
    expect(resMsgA.status).toBe(200);

    // 2. Export delta from Node A via HTTP and apply to Node B via HTTP.
    const deltaAResp = await fetch(`${nodeA.server.url}/api/sync/delta`);
    expect(deltaAResp.status).toBe(200);
    const deltaA = (await deltaAResp.json()) as SyncDeltaBundle;
    expect(deltaA.schemaVersion).toBe(1);
    expect(deltaA.originDevice.deviceId).toBe("dev_studio");
    expect(deltaA.documents.some((d) => d.id === "rule_sync_format")).toBe(true);
    expect(deltaA.messages.some((m) => m.content.includes("星云发布计划"))).toBe(true);

    const mergeBResp = await fetch(`${nodeB.server.url}/api/sync/delta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(deltaA),
    });
    expect(mergeBResp.status).toBe(200);
    const { report: reportB1 } = (await mergeBResp.json()) as { report: ReturnType<typeof nodeB.multiDeviceSync.applyRemoteDelta> };
    expect(reportB1.docsImported).toBeGreaterThanOrEqual(2);
    expect(reportB1.docConflicts).toEqual([]);
    expect(reportB1.messagesImported).toBeGreaterThanOrEqual(2);

    // Node B unified primary chat (still exactly 1 primary session) and rebuilt lexical search index!
    const primarySessionsOnB = nodeB.db.listSessions("bot").filter((s) => s.isPrimary);
    expect(primarySessionsOnB.length).toBe(1);
    const searchHitsB = nodeB.cognitiveIndex.searchMessagesIndexed({
      sessionId: primarySessionsOnB[0]!.id,
      query: "星云",
      limit: 10,
    });
    expect(searchHitsB.totalMatches).toBeGreaterThanOrEqual(1);
    expect(searchHitsB.messages.length).toBeGreaterThanOrEqual(1);

    // Re-applying identical delta is 100% idempotent (0 duplicate messages, 0 conflicts).
    const dupReport = nodeB.multiDeviceSync.applyRemoteDelta(deltaA);
    expect(dupReport.messagesImported).toBe(0);
    expect(dupReport.messagesSkippedDuplicate).toBe(deltaA.messages.length);
    expect(dupReport.docsUnchanged).toBe(deltaA.documents.length);

    // 3. Causal Fast-Forward: Node B edits rule offline (baseHash === v1 hash) -> syncs back to Node A.
    const ruleBv2 = nodeB.cognitiveIndex.upsertRuleAndSync({
      id: "rule_sync_format",
      key: "report.format",
      scope: { projectId: "alpha" },
      visibility: { kind: "project", id: "alpha" },
      authority: "user_explicit",
      body: "Always start with an executive summary and 3 bullet highlights.",
    });
    expect(ruleBv2.ok).toBe(true);
    if (!ruleBv2.ok) throw new Error(ruleBv2.reason);
    expect(ruleBv2.document.baseHash).toBe(ruleA.document.contentHash);

    const deltaB2 = nodeB.multiDeviceSync.exportDelta(null);
    const reportA2 = nodeA.multiDeviceSync.applyRemoteDelta(deltaB2);
    expect(reportA2.docsFastForwarded).toBe(1);
    expect(reportA2.docConflicts).toEqual([]);
    expect(nodeA.markdownVault.readDocumentById("rule_sync_format")?.body).toContain("3 bullet highlights");
    expect(nodeA.markdownVault.listSnapshots("rule_sync_format").length).toBeGreaterThanOrEqual(1);

    // 4. True Concurrent Offline Divergence: BOTH Node A and Node B edit v2 offline before syncing!
    const ruleAv3 = nodeA.cognitiveIndex.upsertRuleAndSync({
      id: "rule_sync_format",
      key: "report.format",
      scope: { projectId: "alpha" },
      visibility: { kind: "project", id: "alpha" },
      authority: "user_explicit",
      body: "Node A offline edit: include risk table first.",
    });
    const ruleBv3 = nodeB.cognitiveIndex.upsertRuleAndSync({
      id: "rule_sync_format",
      key: "report.format",
      scope: { projectId: "alpha" },
      visibility: { kind: "project", id: "alpha" },
      authority: "user_explicit",
      body: "Node B offline edit: include timeline chart first.",
    });
    expect(ruleAv3.ok && ruleBv3.ok).toBe(true);

    const conflictReport = nodeA.multiDeviceSync.applyRemoteDelta(nodeB.multiDeviceSync.exportDelta(null));
    expect(conflictReport.docConflicts.length).toBe(1);
    const conflict = conflictReport.docConflicts[0]!;
    expect(conflict.itemId).toBe("rule_sync_format");
    expect(conflict.remoteDeviceId).toBe("dev_macbook");
    expect(fs.existsSync(conflict.conflictPath)).toBe(true);
    expect(fs.readFileSync(conflict.conflictPath, "utf8")).toContain("timeline chart first");
    // Local edit on Node A was NEVER silently overwritten, and scanAll skips `.conflict.*.md`.
    expect(nodeA.markdownVault.readDocumentById("rule_sync_format")?.body).toContain("risk table first");
    expect(nodeA.markdownVault.scanAll().filter((d) => d.id === "rule_sync_format").length).toBe(1);

    // 5. Cross-device R11 G-Set Tombstone anti-resurrection:
    // Node A forgets a rule offline -> Node B (which still has it) syncs to A AND A syncs to B -> stays dead on BOTH!
    const secretLikeRule = nodeA.cognitiveIndex.upsertRuleAndSync({
      id: "rule_to_forget_sync",
      key: "legacy.temp",
      scope: {},
      visibility: { kind: "global" },
      authority: "user_explicit",
      body: "Temporary travel preference.",
    });
    expect(secretLikeRule.ok).toBe(true);
    nodeB.multiDeviceSync.applyRemoteDelta(nodeA.multiDeviceSync.exportDelta(null));
    expect(nodeB.markdownVault.readDocumentById("rule_to_forget_sync")).not.toBeNull();

    // Node A forgets it offline.
    nodeA.forgetAndBackup.forget({ itemId: "rule_to_forget_sync", reason: "user_forgot_on_studio" });
    expect(nodeA.markdownVault.readDocumentById("rule_to_forget_sync")).toBeNull();

    // Even if Node B pushes its un-synced copy back to Node A, Node A refuses resurrection.
    const bToA = nodeA.multiDeviceSync.applyRemoteDelta(nodeB.multiDeviceSync.exportDelta(null));
    expect(bToA.docsSkippedRevoked).toBeGreaterThanOrEqual(1);
    expect(nodeA.markdownVault.readDocumentById("rule_to_forget_sync")).toBeNull();

    // When Node A syncs to Node B, Node B merges tombstones FIRST and immediately scrubs its local copy!
    const aToB = nodeB.multiDeviceSync.applyRemoteDelta(nodeA.multiDeviceSync.exportDelta(null));
    expect(aToB.tombstonesMerged).toBeGreaterThanOrEqual(1);
    expect(aToB.revokedDocsScrubbed).toBeGreaterThanOrEqual(1);
    expect(nodeB.markdownVault.readDocumentById("rule_to_forget_sync")).toBeNull();

    // 6. Backup manifest stamps originDeviceId + syncClock, and SYNC_DOMAIN_POLICY classifies local-only stores.
    const backup = nodeA.forgetAndBackup.createManifestBackup("multi-device-check");
    const manifest = JSON.parse(fs.readFileSync(backup.manifestPath, "utf8")) as { originDeviceId?: string; syncClock?: string };
    expect(manifest.originDeviceId).toBe("dev_studio");
    expect(manifest.syncClock).toBeTruthy();
    expect(SYNC_DOMAIN_POLICY["assistant.sqlite"]).toBe("device_local_only");
    expect(SYNC_DOMAIN_POLICY["memory/**/*.md"]).toBe("syncable_asset");
    expect(SYNC_DOMAIN_POLICY["memory_meta/revocations.jsonl"]).toBe("syncable_tombstone_gset");
  });

  test("enforces Idempotency-Key retry dedupe, monotonic eventSeq WS replay, live device presence, approval device provenance & focus-aware push suppression", async () => {
    const sentPushes: string[] = [];
    const { app, secretStore } = makeNode("dev_hub", "Home Mac", "macos", {
      suppressPushWhenDeviceFocused: true,
      fetchImpl: (async (_url, init) => {
        sentPushes.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ code: 200 }), { status: 200 });
      }) as typeof fetch,
    });
    secretStore.set("BARK_DEVICE_KEY", "test_bark_device_key_12345");
    app.notifications.updateSettings({ enabled: true, notifyOnApprovalRequired: true });

    const primary = app.db.getOrCreatePrimaryBotSession();

    // 1. Weak-network retry with identical Idempotency-Key never creates a duplicate message or second turn.
    const first = await fetch(`${app.server.url}/api/sessions/${primary.id}/messages?sync=true`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Alcor-Device-Id": "iphone_16_pro",
        "X-Alcor-Device-Name": "Lelele iPhone",
        "X-Alcor-Platform": "ios",
        "Idempotency-Key": "ios_retry_key_42",
      },
      body: JSON.stringify({ content: "检查今天日程" }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { userMessage: { id: string; metadata: { originDevice?: { deviceId: string; platform: string }; syncClock?: string; clientMutationId?: string } } };
    expect(firstBody.userMessage.metadata.originDevice?.deviceId).toBe("iphone_16_pro");
    expect(firstBody.userMessage.metadata.originDevice?.platform).toBe("ios");
    expect(firstBody.userMessage.metadata.syncClock).toBeTruthy();
    expect(firstBody.userMessage.metadata.clientMutationId).toBe("ios_retry_key_42");

    const retry = await fetch(`${app.server.url}/api/sessions/${primary.id}/messages?sync=true`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Alcor-Device-Id": "iphone_16_pro",
        "X-Alcor-Platform": "ios",
        "Idempotency-Key": "ios_retry_key_42",
      },
      body: JSON.stringify({ content: "检查今天日程" }),
    });
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as { deduplicated?: boolean; userMessage: { id: string } };
    expect(retryBody.deduplicated).toBe(true);
    expect(retryBody.userMessage.id).toBe(firstBody.userMessage.id);
    expect(app.db.listMessages(primary.id).filter((m) => m.role === "user").length).toBe(1);

    // 2. Monotonic eventSeq pull endpoint returns ordered events since cursor.
    const seqBefore = app.runtime.getLatestEventSeq();
    expect(seqBefore).toBeGreaterThan(0);
    const pullResp = await fetch(`${app.server.url}/api/sync/events?afterEventSeq=0`);
    const pullJson = (await pullResp.json()) as { events: Array<{ eventSeq?: number }>; gapDetected: boolean; latestEventSeq: number };
    expect(pullJson.gapDetected).toBe(false);
    expect(pullJson.latestEventSeq).toBe(seqBefore);
    expect(pullJson.events.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < pullJson.events.length; i += 1) {
      expect(pullJson.events[i]!.eventSeq!).toBeGreaterThan(pullJson.events[i - 1]!.eventSeq!);
    }

    // 3. WebSocket reconnect with `afterEventSeq` replays missed events + updates live presence & suppresses Bark when focused.
    const wsUrl = app.server.url.replace(/^http/, "ws") + `/ws?deviceId=macbook_front&platform=macos&deviceName=MacBook&afterEventSeq=${seqBefore - 1}`;
    const received: Array<{ type?: string; eventSeq?: number }> = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS open timeout")), 3000);
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "client.presence", focused: true, activeSessionId: primary.id }));
      });
      ws.addEventListener("message", (ev) => {
        received.push(JSON.parse(String(ev.data)) as { type?: string; eventSeq?: number });
        if (received.length >= 2) {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("WS error")); });
    });

    // Replay events MUST arrive BEFORE the `system.status` watermark so client cursor never skips replay on disconnect!
    expect(received[0]?.type).not.toBe("system.status");
    expect(received[0]?.eventSeq).toBe(seqBefore);
    expect(received[received.length - 1]?.type).toBe("system.status");
    expect(received[received.length - 1]?.eventSeq).toBe(seqBefore);

    // Give WS message handler a tick to register `focused: true`.
    await Bun.sleep(30);
    const syncStatus = (await (await fetch(`${app.server.url}/api/sync/status`)).json()) as {
      device: { deviceId: string };
      connectedDevices: Array<{ device: { deviceId: string; platform: string }; focused: boolean }>;
      syncDomainPolicy: Record<string, string>;
    };
    expect(syncStatus.device.deviceId).toBe("dev_hub");
    expect(syncStatus.connectedDevices.some((c) => c.device.deviceId === "macbook_front" && c.focused)).toBe(true);

    // Emit an approval-pending event while MacBook WS is focused -> Bark push is suppressed with `active_device_focused`!
    const approval = app.toolGateway.ledger.createApproval({
      kind: "confirmation", sessionId: primary.id, title: "Confirm remote action", summary: "Test", details: {}, bindingHash: "hash_confirm_1",
    });
    app.runtime.emit({
      type: "tool.completed", sessionId: primary.id, messageId: firstBody.userMessage.id,
      callId: "call_1", toolName: "workspace_write", status: "awaiting_approval", approval,
    });
    await Bun.sleep(40);
    expect(sentPushes.length).toBe(0);
    expect(app.db.listAuditEvents(30).some((e) => e.eventType === "notification.bark_suppressed" && e.payload.reason === "active_device_focused")).toBe(true);

    // Approving from iPhone records `resolvedByDevice` provenance.
    const approveResp = await fetch(`${app.server.url}/api/inbox/${approval.id}/approve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Alcor-Device-Id": "iphone_16_pro",
        "X-Alcor-Platform": "ios",
      },
      body: JSON.stringify({ note: "Approved on iPhone" }),
    });
    expect(approveResp.status).toBe(200);
    expect(app.db.listAuditEvents(30).some((e) => e.eventType === "approval.device_action" && (e.payload.device as { deviceId?: string })?.deviceId === "iphone_16_pro")).toBe(true);

    ws.close();
  });

  test("supports pluggable SyncTransportAdapter round-trip contract without modifying core engine", async () => {
    const relayBundles = new Map<string, SyncDeltaBundle>();
    const makeAdapter = (selfId: string): SyncTransportAdapter => ({
      name: "in_memory_relay_test",
      async pushDelta(bundle) {
        relayBundles.set(selfId, bundle);
        return { accepted: true, remoteHighWaterClock: bundle.highWaterClock };
      },
      async pullDelta(cursor) {
        return relayBundles.get(cursor.peerDeviceId) ?? null;
      },
    });

    const { app: node1 } = makeNode("dev_node_1", "Node 1", "macos", { syncAdapter: makeAdapter("dev_node_1") });
    const { app: node2 } = makeNode("dev_node_2", "Node 2", "linux", { syncAdapter: makeAdapter("dev_node_2") });

    node1.cognitiveIndex.upsertRuleAndSync({
      id: "rule_via_adapter",
      key: "adapter.test",
      scope: {},
      visibility: { kind: "global" },
      body: "Synced via pluggable SyncTransportAdapter.",
    });

    const r1 = await node1.multiDeviceSync.syncWithPeer("dev_node_2");
    expect(r1.pushed).toBe(true);
    const r2 = await node2.multiDeviceSync.syncWithPeer("dev_node_1");
    expect(r2.pushed).toBe(true);
    expect(r2.mergeReport?.docsImported).toBe(1);
    expect(node2.markdownVault.readDocumentById("rule_via_adapter")?.body).toContain("SyncTransportAdapter");
  });
});
