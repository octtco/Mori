import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initInlineCardRecords } from "../src/agent/cards/inline_cards_service.ts";
import { CognitiveIndex } from "../src/agent/cognition/cognitive_index.ts";
import { resolveConstraints } from "../src/agent/cognition/constraint_resolver.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import { createRuleTools } from "../src/agent/cognition/rule_tools.ts";
import {
  COMPANION_ONLY_TOOLS,
  createRuntimeHealthPulseContextContributor,
  PRIVATE_SCOPE_TOOLS,
} from "../src/agent/core/context_builder.ts";
import { currentTurnToolOutputs } from "../src/agent/core/rolling_context.ts";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { COMPANION_GROUNDING_PROTOCOL } from "../src/agent/identity/identity_store.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import { ForgetAndBackupService } from "../src/agent/orchestration/forget_and_backup.ts";
import { createBrowserTools } from "../src/agent/tools/browser_tools.ts";
import { createPimTools, InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { createMemoryForgetTool } from "../src/agent/tools/memory_forget_tool.ts";
import { createRuntimeInspectTools } from "../src/agent/tools/runtime_inspect.ts";
import { ReversibleWorkspace } from "../src/agent/tools/workspace.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import { KernelToolGateway, PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { BrowserAdapter } from "../src/agent/extensions/types.ts";
import type { ModelProvider, ModelProviderRequest, RuntimeEvent } from "../src/types.ts";

process.env.ASSISTANT_DISABLE_KEYCHAIN = "1";
const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Real-User UX, Trust & Low-Prompt-Engineering Fixes", () => {
  test("P0-1: rule_write(domain='communication') applies in untagged chats and returns honest appliesTo/activeInCurrentSession receipt", async () => {
    const dataDir = makeTempDir("pa-ux-rule-domain-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const vault = new MarkdownVault(dataDir);
    const cognitiveIndex = new CognitiveIndex(db, vault);
    const toolGw = new KernelToolGateway(db, new PermissionPolicyStore(db), new SideEffectLedger(db));
    for (const t of createRuleTools(db, cognitiveIndex)) toolGw.registerTool(t);

    const session = db.getOrCreatePrimaryBotSession();

    // 1. User asks to be concise; LLM sets domain="communication" -> auto-normalized & immediately active!
    const writeRes = await toolGw.invoke(
      "rule_write",
      {
        key: "concise_direct_responses",
        body: "聊天时优先直接给结论，避免一二三四式的长列表。",
        domain: "communication",
        visibilityKind: "global",
      },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(writeRes.execution.status).toBe("completed");
    const out = writeRes.execution.result as {
      ruleId: string;
      appliesTo: string;
      activeInCurrentSession: boolean;
      excludedReason: string | null;
      normalizedFromDomain?: string;
      scope: Record<string, unknown>;
    };
    expect(out.activeInCurrentSession).toBe(true);
    expect(out.excludedReason).toBeNull();
    expect(out.appliesTo).toBe("global (all chats)");
    expect(out.normalizedFromDomain).toBe("communication");
    expect(out.scope.domain).toBeUndefined();

    // 2. Pre-existing global rule already stored with domain="communication" or unrestricted global domain
    //    is NOT silently black-holed on untagged companion/side_chat sessions, while workers still stay strictly scoped!
    const legacyRule = cognitiveIndex.upsertRuleAndSync({
      key: "legacy_style_rule",
      body: "不要使用客套废话。",
      scope: { domain: "style" },
      visibility: { kind: "global" },
    });
    expect(legacyRule.ok).toBe(true);
    const compRes = resolveConstraints(cognitiveIndex, { conversationId: session.id }, "companion");
    expect(compRes.applied.some((r) => r.ruleKey === "legacy_style_rule")).toBe(true);
    expect(compRes.applied.some((r) => r.ruleKey === "concise_direct_responses")).toBe(true);

    const workerRes = resolveConstraints(cognitiveIndex, { conversationId: "work_1" }, "worker");
    expect(workerRes.excluded.some((e) => e.rule.ruleKey === "legacy_style_rule" && e.reason === "scope_domain_missing")).toBe(true);

    // 3. Project-scoped rule written from untagged main chat honestly reports activeInCurrentSession=false + excludedReason!
    const scopedRes = await toolGw.invoke(
      "rule_write",
      {
        key: "webox_release_format",
        body: "WeBox 发版先写影响范围。",
        projectId: "webox",
        taskKind: "release_note",
      },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    const scopedOut = scopedRes.execution.result as {
      activeInCurrentSession: boolean;
      excludedReason: string | null;
      appliesTo: string;
    };
    expect(scopedOut.activeInCurrentSession).toBe(false);
    expect(scopedOut.excludedReason).toBe("visibility_project");
    expect(scopedOut.appliesTo).toContain("project:webox");
  });

  test("P0-2: First-class memory_forget tool deletes explicit IDs and colloquial matchText topics with exact counts and visibility isolation", async () => {
    const dataDir = makeTempDir("pa-ux-forget-tool-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const traceStore = new TraceStore({ dataDir });
    cleanups.push(() => { traceStore.close(); db.close(); });
    const vault = new MarkdownVault(dataDir);
    const cognitiveIndex = new CognitiveIndex(db, vault);
    const forgetSvc = new ForgetAndBackupService(db, cognitiveIndex, undefined, traceStore);

    const scrubbedCalls: Array<{ deletedIds: string[]; matchTokens: string[] }> = [];
    const forgetTool = createMemoryForgetTool({
      forget: (p) => forgetSvc.forget(p),
      cognitiveIndex,
      db,
      scrubSession: ({ deletedIds, matchTokens }) => scrubbedCalls.push({ deletedIds, matchTokens }),
    });
    const toolGw = new KernelToolGateway(db, new PermissionPolicyStore(db), new SideEffectLedger(db));
    toolGw.registerTool(forgetTool);

    expect(PRIVATE_SCOPE_TOOLS.has("memory_forget")).toBe(true);
    expect(COMPANION_ONLY_TOOLS.has("memory_forget")).toBe(true);

    const session = db.getOrCreatePrimaryBotSession();
    const otherSide = db.createSession({ kind: "bot", channel: "web_sidechat", title: "旁聊" });

    // Seed 3 coffee/tea records (candidate, manual note, wiki) + 1 unrelated MacBook record + 1 isolated side_chat tea note
    const c1 = cognitiveIndex.upsertCandidateAndSync({
      title: "冰美式咖啡偏好",
      body: "用户平时只喝冰美式咖啡，不加糖不加奶",
      scope: { domain: "饮食" },
      visibility: { kind: "global" },
      authority: "inferred",
      evidence: { sourceRef: "message:m_c1", occurredAt: "2026-12-21T01:00:00Z", origin: "user", role: "support" },
    });
    const n1 = cognitiveIndex.upsertNoteAndSync({
      slug: "oolong-tea-pref",
      title: "改喝热乌龙茶",
      body: "胃不太好，以后改喝热乌龙茶，不要推荐美式咖啡",
      scope: { domain: "饮食" },
      visibility: { kind: "global" },
      sourceRefs: ["message:m_n1"],
    });
    const wKeep = cognitiveIndex.upsertWikiPageAndSync({
      slug: "hardware-macbook",
      category: "entities",
      entityKey: "hardware:macbook",
      title: "MacBook Pro",
      currentSection: "- [status=owned] 主力开发机",
      currentStatus: "owned",
      scope: { domain: "设备" },
      visibility: { kind: "global" },
      sourceRefs: ["message:m_mac"],
    });
    const sideNote = cognitiveIndex.upsertNoteAndSync({
      slug: "side-coffee-note",
      title: "旁聊咖啡笔记",
      body: "朋友聚会推荐的咖啡店",
      scope: { domain: "饮食" },
      visibility: { kind: "side_chat", id: otherSide.id },
      sourceRefs: ["message:m_side"],
    });
    expect(c1.ok && n1.ok && wKeep.ok && sideNote.ok).toBe(true);

    // 1. Natural-language topic forget in main chat removes BOTH coffee & tea global records, preserves MacBook & other side_chat!
    const res = await toolGw.invoke(
      "memory_forget",
      { matchText: "关于我喝咖啡或者喝茶那些饮食记录", reason: "用户要求彻底遗忘饮食记录" },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(res.execution.status).toBe("completed");
    const out = res.execution.result as {
      forgotten: boolean;
      deletedCount: number;
      deletedCognitiveIds: string[];
      tombstoneWritten: boolean;
      summary: string;
    };
    expect(out.forgotten).toBe(true);
    expect(out.tombstoneWritten).toBe(true);
    expect(out.deletedCount).toBe(2);
    expect(out.deletedCognitiveIds.sort()).toEqual([c1.ok ? c1.document.id : "", n1.ok ? n1.document.id : ""].sort());
    expect(out.summary).toContain("已彻底遗忘 2 条记忆记录");
    expect(vault.readDocumentById(c1.ok ? c1.document.id : "")).toBeNull();
    expect(vault.readDocumentById(n1.ok ? n1.document.id : "")).toBeNull();
    // Unrelated MacBook & isolated side_chat note remain completely untouched!
    expect(vault.readDocumentById(wKeep.ok ? wKeep.document.id : "")).not.toBeNull();
    expect(vault.readDocumentById(sideNote.ok ? sideNote.document.id : "")).not.toBeNull();
    expect(scrubbedCalls).toHaveLength(1);

    // 2. Explicit itemIds forget works on wiki_* too
    const explicitRes = await toolGw.invoke(
      "memory_forget",
      { itemIds: [wKeep.ok ? wKeep.document.id : ""], reason: "用户显式删除设备记忆" },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    const explicitOut = explicitRes.execution.result as { deletedCount: number; deletedCognitiveIds: string[] };
    expect(explicitOut.deletedCount).toBe(1);
    expect(explicitOut.deletedCognitiveIds).toEqual([wKeep.ok ? wKeep.document.id : ""]);
    expect(vault.readDocumentById(wKeep.ok ? wKeep.document.id : "")).toBeNull();

    // 3. Blocked in public_only channel scope
    const pubBlocked = await toolGw.invoke(
      "memory_forget",
      { matchText: "咖啡" },
      { sessionId: session.id, channel: "public", contextDataClasses: ["public"], channelDataScope: "public_only" },
    );
    expect(pubBlocked.execution.status).toBe("failed");

    // 4. Codex B-P1 regression: explicit `itemId`/`itemIds` & custom `searchCandidates` MUST enforce session visibility isolation!
    const sideA = db.createSession({ kind: "bot", channel: "web_sidechat", title: "旁聊A" });
    const sideB = db.createSession({ kind: "bot", channel: "web_sidechat", title: "旁聊B" });
    const projA = db.createSession({ kind: "bot", channel: "native", title: "项目A", projectId: "proj-alpha" });
    const projB = db.createSession({ kind: "bot", channel: "native", title: "项目B", projectId: "proj-beta" });

    const sideBNote = cognitiveIndex.upsertNoteAndSync({
      slug: "side-b-secret-note",
      title: "旁聊B私密笔记",
      body: "旁聊B专属草稿内容",
      scope: { domain: "私密" },
      visibility: { kind: "side_chat", id: sideB.id },
      sourceRefs: ["message:m_side_b"],
    });
    const projBNote = cognitiveIndex.upsertNoteAndSync({
      slug: "proj-b-secret-note",
      title: "项目B架构决策",
      body: "仅项目B可见的内部部署约定",
      scope: { domain: "架构" },
      visibility: { kind: "project", id: "proj-beta" },
      sourceRefs: ["message:m_proj_b"],
    });
    const sideANote = cognitiveIndex.upsertNoteAndSync({
      slug: "side-a-own-note",
      title: "旁聊A自己的笔记",
      body: "旁聊A自己的内容",
      scope: { domain: "私密" },
      visibility: { kind: "side_chat", id: sideA.id },
      sourceRefs: ["message:m_side_a"],
    });
    expect(sideBNote.ok && projBNote.ok && sideANote.ok).toBe(true);
    const sideBId = sideBNote.ok ? sideBNote.document.id : "";
    const projBId = projBNote.ok ? projBNote.document.id : "";
    const sideAId = sideANote.ok ? sideANote.document.id : "";

    // 4a. sideA CANNOT forget sideB's or projB's private item by explicit itemId/itemIds
    const crossSideRes = await toolGw.invoke(
      "memory_forget",
      { itemIds: [sideBId, projBId], reason: "尝试跨会话删私密记忆" },
      { sessionId: sideA.id, channel: "web_sidechat", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(crossSideRes.execution.status).toBe("completed");
    const crossSideOut = crossSideRes.execution.result as {
      forgotten: boolean;
      deletedCount: number;
      tombstoneWritten: boolean;
      skippedInvisibleIds?: string[];
    };
    expect(crossSideOut.forgotten).toBe(false);
    expect(crossSideOut.deletedCount).toBe(0);
    expect(crossSideOut.tombstoneWritten).toBe(false);
    expect(crossSideOut.skippedInvisibleIds?.sort()).toEqual([sideBId, projBId].sort());
    expect(vault.readDocumentById(sideBId)).not.toBeNull();
    expect(vault.readDocumentById(projBId)).not.toBeNull();
    expect(vault.isRevoked({ itemId: sideBId })).toBeNull();
    expect(vault.isRevoked({ itemId: projBId })).toBeNull();

    // 4b. projA CANNOT forget projB's or sideB's private item by explicit itemId
    const crossProjRes = await toolGw.invoke(
      "memory_forget",
      { itemId: projBId },
      { sessionId: projA.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect((crossProjRes.execution.result as { deletedCount: number; forgotten: boolean }).deletedCount).toBe(0);
    expect(vault.readDocumentById(projBId)).not.toBeNull();

    // 4c. Main chat CANNOT forget sideB's isolated side_chat item by explicit itemId
    const mainCrossRes = await toolGw.invoke(
      "memory_forget",
      { itemId: sideBId },
      { sessionId: session.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect((mainCrossRes.execution.result as { deletedCount: number; forgotten: boolean }).deletedCount).toBe(0);
    expect(vault.readDocumentById(sideBId)).not.toBeNull();

    // 4d. Even if a custom `searchCandidates` returns an out-of-scope item, `memory_forget` re-checks visibility!
    const leakySearchTool = createMemoryForgetTool({
      forget: (p) => forgetSvc.forget(p),
      cognitiveIndex,
      db,
      searchCandidates: () => [{ itemId: sideBId, kind: "note", title: "旁聊B私密笔记", body: "旁聊B专属草稿内容" }],
    });
    const leakyRes = await leakySearchTool.execute(
      { matchText: "旁聊B" },
      { sessionId: sideA.id, idempotencyKey: "k_leaky", contextDataClass: "personal", channelDataScope: "full_trust" },
    );
    expect((leakyRes.output as { deletedCount: number }).deletedCount).toBe(0);
    expect(vault.readDocumentById(sideBId)).not.toBeNull();

    // 4e. Owner sessions CAN forget their own isolated memories cleanly
    const ownSideRes = await toolGw.invoke(
      "memory_forget",
      { itemId: sideAId },
      { sessionId: sideA.id, channel: "web_sidechat", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect((ownSideRes.execution.result as { deletedCount: number }).deletedCount).toBe(1);
    expect(vault.readDocumentById(sideAId)).toBeNull();

    const ownProjRes = await toolGw.invoke(
      "memory_forget",
      { itemId: projBId },
      { sessionId: projB.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect((ownProjRes.execution.result as { deletedCount: number }).deletedCount).toBe(1);
    expect(vault.readDocumentById(projBId)).toBeNull();
  });

  test("P0-4: Graceful step-limit final synthesis runs 1 tool-less call summarizing collected evidence instead of blank cutoff", async () => {
    const dataDir = makeTempDir("pa-ux-step-synth-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const traceStore = new TraceStore({ dataDir });
    cleanups.push(() => { traceStore.close(); db.close(); });
    const budget = new BudgetLedger(db, { dailyLimitUsd: 10, turnLimitUsd: 2 });
    const toolGw = new KernelToolGateway(db, new PermissionPolicyStore(db), new SideEffectLedger(db));
    toolGw.registerTool({
      descriptor: {
        name: "inspect_probe",
        description: "Inspect probe",
        parameters: { type: "object", properties: { seq: { type: "integer" } } },
        defaultPermission: "auto_allow",
        sideEffect: false,
        egressTarget: "local",
        resultDataClass: "public",
      },
      execute: async (args) => ({ output: { seq: args.seq, finding: `evidence_${args.seq}` } }),
    });

    const seenRequests: ModelProviderRequest[] = [];
    const provider: ModelProvider = {
      name: "synth-test",
      model: "gpt-6.3-astra",
      isMock: true,
      async *stream(req) {
        seenRequests.push(structuredClone({ ...req, signal: undefined, onRetry: undefined }));
        if (req.tools?.length) {
          const seq = seenRequests.length;
          yield {
            type: "completed",
            text: "",
            toolCalls: [{ callId: `c_${seq}`, name: "inspect_probe", argumentsJson: JSON.stringify({ seq }) }],
            usage: { inputTokens: 80, cachedTokens: 40, outputTokens: 12, estimatedCostUsd: 0.0001 },
            finishReason: "tool_calls",
          };
          return;
        }
        // Final tool-less synthesis call
        const allOut = (req.items ?? []).filter((i) => i.type === "function_call_output").map((i) => i.output).join(" ");
        const summary = `结论：已核实 ${allOut.includes("evidence_1") && allOut.includes("evidence_2") ? "2 项关键证据" : "部分证据"}；未完成项：第 3 步深查。`;
        yield { type: "delta", text: summary };
        yield {
          type: "completed",
          text: summary,
          usage: { inputTokens: 120, cachedTokens: 90, outputTokens: 40, estimatedCostUsd: 0.0002 },
          finishReason: "stop",
        };
      },
    };

    const gateway = new KernelGateway({ db, budget, provider, maxOutputTokensCap: 1024 });
    const runtime = new AssistantRuntime({ db, gateway, toolGateway: toolGw, traceStore, maxToolSteps: 2 });
    const session = db.getOrCreatePrimaryBotSession();

    const result = await runtime.sendMessage({ sessionId: session.id, content: "帮我查一下刚才失败的根因" }).completion;
    expect(result.error).toBeUndefined();
    expect(result.exhaustedSteps).toBe(true);
    expect(result.toolExecutions).toHaveLength(2);
    expect(seenRequests).toHaveLength(3); // 2 tool steps + 1 bounded tool-less synthesis call
    expect(seenRequests[2]!.tools).toBeUndefined();
    expect(result.assistantMessage.metadata.stepLimitReached).toBe(true);
    expect(result.assistantMessage.content).toContain("结论：已核实 2 项关键证据");
    expect(result.assistantMessage.content).toContain("步数上限");
  });

  test("P0-5: Untimed reminders follow the normal tool policy on bot turns even when optional chat payload is omitted", async () => {
    const dataDir = makeTempDir("pa-ux-reminder-confirm-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const pim = new InMemoryPimBackend();
    const budget = new BudgetLedger(db, { dailyLimitUsd: 10, turnLimitUsd: 2 });
    const toolGw = new KernelToolGateway(db, new PermissionPolicyStore(db), new SideEffectLedger(db));
    for (const t of createPimTools(pim)) toolGw.registerTool(t);

    let callSeq = 0;
    const provider: ModelProvider = {
      name: "rem-test",
      model: "gpt-5",
      isMock: true,
      async *stream(req) {
        const hasOutput = currentTurnToolOutputs(req.items, req.currentTurnItemStart).length > 0;
        if (hasOutput) {
          yield { type: "completed", text: "好的。", usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, estimatedCostUsd: 0 } };
          return;
        }
        callSeq += 1;
        const text = req.messages.at(-1)?.content ?? "";
        const dueIso = text.includes("明天") ? new Date(Date.now() + 24 * 3_600_000).toISOString() : undefined;
        const title = text.includes("后台") ? "后台补货电池" : "买电池";
        const call = {
          callId: `rem_${callSeq}`,
          name: "reminder_agent_inbox",
          argumentsJson: JSON.stringify({ action: "add", title, ...(dueIso ? { dueIso } : {}) }),
        };
        yield { type: "tool_call", call };
        yield { type: "completed", text: "", toolCalls: [call], usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 } };
      },
    };

    const gateway = new KernelGateway({ db, budget, provider, maxOutputTokensCap: 512 });
    const runtime = new AssistantRuntime({ db, gateway, toolGateway: toolGw });
    const botSession = db.getOrCreatePrimaryBotSession();

    // 1. Missing due time is a valid reminder.
    const resUntimed = await runtime.sendMessage({ sessionId: botSession.id, content: "帮我记一下买电池" }).completion;
    expect(pim.reminders[0]).toMatchObject({ title: "买电池", dueIso: null });
    expect(resUntimed.assistantMessage.metadata.inlineApprovals ?? []).toHaveLength(0);

    // 2. Timed future reminder with chat OMITTED under balanced profile -> executes directly!
    const resTimed = await runtime.sendMessage({ sessionId: botSession.id, content: "明天提醒我买电池" }).completion;
    expect(resTimed.assistantMessage.metadata.inlineApprovals ?? []).toHaveLength(0);
    expect(pim.reminders).toHaveLength(1);

    // 3. Background work session stays non-interactive (does NOT block on interactive draft card)
    const workSession = db.createSession({ kind: "work", title: "后台提醒" });
    const resWork = await runtime.sendMessage({ sessionId: workSession.id, content: "后台记一下补货电池" }).completion;
    expect(resWork.assistantMessage.metadata.inlineApprovals ?? []).toHaveLength(0);
    expect(pim.reminders).toHaveLength(2);
  });

  test("P1-1: browser_act(click/fill/select/press/scroll) preserves sanitized bounded result.text alongside snapshot", async () => {
    const dataDir = makeTempDir("pa-ux-browser-text-");
    const workspaceDir = path.join(dataDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const workspace = new ReversibleWorkspace({ workspaceDir, snapshotsDir: path.join(dataDir, "snapshots") });

    const mockAdapter: BrowserAdapter = {
      name: "mock_browser",
      checkStatus: async () => ({ adapter: "mock_browser", available: true, detail: "ok" }),
      read: async (req) => ({
        adapter: "mock_browser",
        action: req.action,
        spaceId: "sp_1",
        pageLabel: "p1",
        url: "https://example.com/shop",
        title: "咖啡豆商店",
        text: "基础页面简介",
        snapshot: "@10 button \"查看详情\"",
      }),
      act: async (req) => ({
        adapter: "mock_browser",
        action: req.action,
        spaceId: "sp_1",
        pageLabel: "p1",
        url: "https://example.com/shop",
        title: "咖啡豆商店",
        text: "已执行 click(@10)。商品详情：200g 装，烘焙日期 2026-12-19。调试 token sk-proj-secret1234567890abcdef",
        snapshot: "@10 button \"收起详情\"\n@11 text \"200g 装\"",
      }),
      handOff: async () => ({ adapter: "mock_browser", spaceId: "sp_1", pageLabel: "p1", handedOff: true, reason: "user" }),
    };

    const tools = createBrowserTools({ adapter: mockAdapter, workspace, ssrfOptions: { skipDnsLookup: true } });
    const actTool = tools.find((t) => t.descriptor.name === "browser_act")!;
    await tools.find(t => t.descriptor.name === "browser_read")!.execute({ action: "snapshot" }, { sessionId: "sess_b", idempotencyKey: "read" });
    const out = await actTool.execute(
      { action: "click", selector: "@10", label: "查看详情" },
      { sessionId: "sess_b", idempotencyKey: "k1", channelDataScope: "full_trust", contextDataClass: "personal" },
    );
    const payload = out.output as { text?: string; snapshot?: string };
    expect(payload.text).toContain("烘焙日期 2026-12-19");
    expect(payload.text).toContain("[REDACTED_SECRET]");
    expect(payload.text).not.toContain("sk-proj-secret1234567890abcdef");
    expect(payload.snapshot).toContain("@10");
  });

  test("P2-1 & Streaming Perf: grounding protocol, zero-noise health pulse, sliding-window reasoning redaction & 1500ms flush interval", async () => {
    // 1. Grounding protocol checks
    expect(COMPANION_GROUNDING_PROTOCOL).toContain("runtime_audit_inspect(section='diagnose')");
    expect(COMPANION_GROUNDING_PROTOCOL).toContain("memory_forget");
    expect(COMPANION_GROUNDING_PROTOCOL).toContain("[ACTIVE CONSTRAINTS]");

    const dataDir = makeTempDir("pa-ux-pulse-stream-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const session = db.getOrCreatePrimaryBotSession();

    // 2. Zero-noise runtime_health_pulse returns null (0 tokens) when healthy
    const healthyPulse = createRuntimeHealthPulseContextContributor({
      db,
      getRecentAnomalies: () => [],
    });
    expect(healthyPulse.contribute({ session, userQuery: "你好", scope: "full_trust", allowRestricted: false })).toBeNull();

    // Emits compact bounded notice ONLY when anomaly / approval / stalled work exists
    const alertPulse = createRuntimeHealthPulseContextContributor({
      getRecentAnomalies: () => [{ code: "notification.bark_failed", message: "HTTP 400 未找到设备密钥" }],
      listPendingApprovals: () => [{ id: "apr_1", title: "删除旧文件" }],
      listStalledWork: () => [{ workSessionId: "sess_w1", title: "补充单测", status: "paused", reason: "等待确认" }],
    });
    const pulseRes = alertPulse.contribute({ session, userQuery: "刚才怎么没推送？", scope: "full_trust", allowRestricted: false });
    expect(pulseRes?.text).toContain("[RUNTIME HEALTH PULSE]");
    expect(pulseRes?.text).toContain("notification.bark_failed");
    expect(pulseRes?.text).toContain("删除旧文件");
    expect(pulseRes?.text).toContain("补充单测");
    expect(pulseRes!.text.length).toBeLessThanOrEqual(420);
    // Suppressed in public_only scope
    expect(alertPulse.contribute({ session, userQuery: "hi", scope: "public_only", allowRestricted: false })).toBeNull();

    // 3. Sliding-window reasoning_delta catches cross-chunk secret AND streaming burst avoids excessive DB flushes
    let updateCount = 0;
    const origUpdate = db.updateMessage.bind(db);
    db.updateMessage = ((id, patch) => {
      if (patch.content !== undefined && patch.status === undefined) updateCount += 1;
      return origUpdate(id, patch);
    }) as typeof db.updateMessage;

    const events: RuntimeEvent[] = [];
    const budget = new BudgetLedger(db, { dailyLimitUsd: 10, turnLimitUsd: 2 });
    const gw = new KernelGateway({
      db,
      budget,
      provider: {
        name: "stream-perf",
        model: "gpt-5",
        isMock: true,
        async *stream() {
          // Split secret across two reasoning_delta chunks!
          yield { type: "reasoning_delta", text: "checking config token sk-proj-" };
          yield { type: "reasoning_delta", text: "abcdefghijklmnop1234567890 done" };
          // Emit 25 rapid delta chunks (<50ms total) -> 0 intermediate DB checkpoints under 1500ms interval!
          for (let i = 0; i < 25; i += 1) {
            yield { type: "delta", text: `chunk-${i} ` };
          }
          yield {
            type: "completed",
            text: Array.from({ length: 25 }, (_, i) => `chunk-${i} `).join(""),
            usage: { inputTokens: 50, cachedTokens: 0, outputTokens: 50, estimatedCostUsd: 0 },
            finishReason: "stop",
          };
        },
      },
      maxOutputTokensCap: 1024,
    });
    const rt = new AssistantRuntime({ db, gateway: gw });
    rt.subscribe((e) => events.push(e));
    const res = await rt.sendMessage({ sessionId: session.id, content: "流式测试" }).completion;
    db.updateMessage = origUpdate;

    expect(res.assistantMessage.metadata.reasoningSummary).toBe("[redacted secret]");
    expect(updateCount).toBe(0); // Zero redundant mid-stream DB flushes during a <1.5s burst!
    expect(events.filter((e) => e.type === "message.delta")).toHaveLength(25);
  });

  test("Wave-3 full bootstrapAssistant wiring: memory_forget, traceStore seams (inlineCards/sideChats/dreaming), startup orphan reconcile, runtime_health_pulse, spill cleanup, W2-4 & diagnose storageHealth", async () => {
    const dataDir = makeTempDir("pa-ux-full-bootstrap-");

    // Pre-seed an orphaned running trace from a simulated crashed process 25m ago.
    const preStore = new TraceStore({ dataDir, flushIntervalMs: 60_000 });
    const oldStamp = new Date(Date.now() - 25 * 60_000).toISOString();
    const orphanTraceId = preStore.startRun({ rootKind: "user_turn", startedAt: oldStamp }).traceId;
    preStore.startSpan({ traceId: orphanTraceId, kind: "turn", name: "turn.crashed", status: "running", startedAt: oldStamp });
    preStore.flush();
    preStore.close();

    const capturedReqs: ModelProviderRequest[] = [];
    const provider: ModelProvider = {
      name: "bootstrap-wiring-mock",
      model: "gpt-6.3-astra",
      isMock: true,
      async *stream(req) {
        capturedReqs.push(structuredClone({ ...req, signal: undefined, onRetry: undefined }));
        yield {
          type: "completed",
          text: "收到。",
          usage: { inputTokens: 40, cachedTokens: 20, outputTokens: 8, estimatedCostUsd: 0 },
          finishReason: "stop",
        };
      },
    };

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      {
        provider,
        pimBackend: new InMemoryPimBackend(),
        secretStore: new LocalFileSecretStore(dataDir),
        disableBackgroundTimers: true,
        disableHttpServer: true,
        disableAutoEvolution: true,
      },
    );
    cleanups.push(() => app.shutdown());

    // 1. Startup orphan running trace reconciliation
    const orphanTimeline = app.traceQueries.getTimeline(orphanTraceId);
    expect(orphanTimeline?.run.status).toBe("error");
    expect(orphanTimeline?.spans.some((s) => s.errorCode === "orphaned_running_trace")).toBe(true);

    const primary = app.db.getOrCreatePrimaryBotSession();

    // 2. memory_forget registered & smooth under default balanced profile + scrubs segmentedContext working state
    expect(app.permissionPolicy.getProfile()).toBe("balanced");
    expect(app.toolGateway.getDescriptor("memory_forget")).toBeDefined();

    const coffeeNote = app.cognitiveIndex.upsertNoteAndSync({
      slug: "geisha-coffee-pref",
      title: "浅烘瑰夏咖啡偏好",
      body: "用户平时喜欢喝浅烘瑰夏咖啡",
      scope: { domain: "饮食" },
      visibility: { kind: "global" },
      sourceRefs: ["message:msg_coffee_seed"],
    });
    expect(coffeeNote.ok).toBe(true);
    app.segmentedContext.updateWorkingState(
      primary.id,
      {
        goal: "整理浅烘瑰夏咖啡豆冲煮参数",
        notes: ["只看浅烘瑰夏咖啡"],
      },
      { dataClass: "personal" },
    );

    const forgetOutcome = await app.toolGateway.invoke(
      "memory_forget",
      { matchText: "咖啡", reason: "用户不再记录咖啡偏好" },
      { sessionId: primary.id, channel: "native", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
    );
    expect(forgetOutcome.execution.status).toBe("completed");
    const forgetRes = forgetOutcome.execution.result as { forgotten: boolean; deletedCount: number; tombstoneWritten: boolean };
    expect(forgetRes.forgotten).toBe(true);
    expect(forgetRes.tombstoneWritten).toBe(true);
    expect(forgetRes.deletedCount).toBeGreaterThanOrEqual(1);
    expect(app.markdownVault.readDocumentById(coffeeNote.ok ? coffeeNote.document.id : "")).toBeNull();
    expect(app.segmentedContext.getWorkingState(primary.id).goal).toBe("");

    // 3. traceStore wired into InlineCardsService & SideChatManager & DreamingService
    const cardContent = '<card title="偏好选择"><choice name="style" options="简洁|详细" /></card>';
    const cardRecords = initInlineCardRecords("msg_card_seed", cardContent, "stop");
    expect(cardRecords).toBeDefined();
    const digest = Object.keys(cardRecords!)[0]!;
    const cardMsg = app.db.insertMessage({
      sessionId: primary.id,
      role: "assistant",
      content: cardContent,
      status: "committed",
      dataClass: "personal",
      metadata: { cardRecords },
    });
    const valRes = app.inlineCards.updateCardValues({
      sessionId: primary.id,
      messageId: cardMsg.id,
      digest,
      req: { values: { style: "简洁" }, version: 0 },
    });
    expect(valRes.status).toBe(200);
    app.traceStore.flush();
    expect(app.traceQueries.findTraces({ rootKind: "card_action", sessionId: primary.id }).length).toBeGreaterThanOrEqual(1);

    const side = app.sideChats.createSideChat({ parentSessionId: primary.id, topic: "架构讨论" });
    app.db.insertMessage({ sessionId: side.sessionId, role: "user", content: "对比两个方案", status: "committed", dataClass: "personal" });
    app.sideChats.distillSideChat(side.sessionId, { summary: "采用轻量方案 A。" });
    app.traceStore.flush();
    expect(app.traceQueries.findTraces({ rootKind: "side_distill", sessionId: primary.id }).length).toBeGreaterThanOrEqual(1);

    const dreamRes = await app.dreamingService.runDream({ force: true });
    expect(dreamRes.ran).toBe(true);
    app.traceStore.flush();
    expect(app.traceQueries.findTraces({ rootKind: "dreaming" }).length).toBeGreaterThanOrEqual(1);

    // 4. runtime_health_pulse contributor: zero noise when healthy, surfaces compact alert when stalled work exists
    //    (Use a fresh app so our pre-seeded orphan error from step 1 doesn't count as a recent anomaly.)
    const cleanDir = makeTempDir("pa-ux-pulse-clean-");
    const cleanReqs: ModelProviderRequest[] = [];
    const cleanApp = bootstrapAssistant(
      { ...loadConfig(["--data-dir", cleanDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      {
        provider: {
          name: "clean-pulse-mock",
          model: "gpt-6.3-astra",
          isMock: true,
          async *stream(req) {
            cleanReqs.push(structuredClone({ ...req, signal: undefined, onRetry: undefined }));
            yield { type: "completed", text: "好的。", usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 5, estimatedCostUsd: 0 }, finishReason: "stop" };
          },
        },
        pimBackend: new InMemoryPimBackend(),
        secretStore: new LocalFileSecretStore(cleanDir),
        disableBackgroundTimers: true,
        disableHttpServer: true,
        disableAutoEvolution: true,
      },
    );
    cleanups.push(() => cleanApp.shutdown());

    const cleanSession = cleanApp.db.getOrCreatePrimaryBotSession();
    await cleanApp.runtime.sendMessage({ sessionId: cleanSession.id, content: "早安" }).completion;
    expect(cleanReqs.at(-1)!.messages.at(-1)?.content ?? "").not.toContain("[RUNTIME HEALTH PULSE]");

    const pausedWork = cleanApp.db.createSession({ kind: "work", title: "等待确认的迁移脚本" });
    cleanApp.db.raw.query("UPDATE sessions SET status = 'paused', task_spec_json = ? WHERE id = ?").run(
      JSON.stringify({ pauseReason: "等待用户确认路径" }),
      pausedWork.id,
    );
    await cleanApp.runtime.sendMessage({ sessionId: cleanSession.id, content: "现在状态怎么样？" }).completion;
    const pulseMsg = cleanReqs.at(-1)!.messages.at(-1)?.content ?? "";
    expect(pulseMsg).toContain("[RUNTIME HEALTH PULSE]");
    expect(pulseMsg).toContain("等待确认的迁移脚本");

    // 5. runMaintenanceTick cleans expired tool_spills & skips needless deleteState("last_auto_dream_error") when unset (W2-4)
    const spillsDir = path.join(cleanDir, "tool_spills");
    fs.mkdirSync(spillsDir, { recursive: true });
    const expiredSpill = path.join(spillsDir, "spl_expired12345678.txt");
    const freshSpill = path.join(spillsDir, "spl_fresh1234567890.txt");
    fs.writeFileSync(expiredSpill, "old spill payload", "utf8");
    fs.writeFileSync(freshSpill, "fresh spill payload", "utf8");
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
    fs.utimesSync(expiredSpill, tenDaysAgo, tenDaysAgo);

    const deletedKeys: string[] = [];
    const origDeleteState = cleanApp.db.deleteState.bind(cleanApp.db);
    cleanApp.db.deleteState = ((key: string) => {
      deletedKeys.push(key);
      return origDeleteState(key);
    }) as typeof cleanApp.db.deleteState;

    const tickRep = cleanApp.runMaintenanceTick({ force: true });
    if (tickRep.dreamTask) await tickRep.dreamTask;
    cleanApp.db.deleteState = origDeleteState;

    expect(tickRep.expiredSpillsDeleted).toBe(1);
    expect(fs.existsSync(expiredSpill)).toBe(false);
    expect(fs.existsSync(freshSpill)).toBe(true);
    expect(deletedKeys).not.toContain("last_auto_dream_error");

    // 6. runtime_audit_inspect(section="diagnose") exposes read-only storageHealth (<150B) with strictly 0 SQLite writes
    cleanApp.traceStore.flush();
    const inspectTool = createRuntimeInspectTools({
      db: cleanApp.db,
      sideEffectLedger: cleanApp.toolGateway.ledger,
      traceQueries: cleanApp.traceQueries,
    })[0]!;
    const mainChangesBefore = Number(cleanApp.db.raw.query<{ c: number }, []>("SELECT total_changes() AS c").get()?.c ?? 0);
    const traceDb = cleanApp.traceStore.getReadableDb();
    const traceChangesBefore = traceDb ? Number(traceDb.query<{ c: number }, []>("SELECT total_changes() AS c").get()?.c ?? 0) : 0;

    const diagOut = await inspectTool.execute({ section: "diagnose" }, { sessionId: cleanSession.id, idempotencyKey: "diag_storage_1" });
    const mainChangesAfter = Number(cleanApp.db.raw.query<{ c: number }, []>("SELECT total_changes() AS c").get()?.c ?? 0);
    const traceChangesAfter = traceDb ? Number(traceDb.query<{ c: number }, []>("SELECT total_changes() AS c").get()?.c ?? 0) : 0;

    expect(mainChangesAfter - mainChangesBefore).toBe(0);
    expect(traceChangesAfter - traceChangesBefore).toBe(0);
    expect(JSON.stringify(diagOut.output).length).toBeLessThan(4_500);
    const storageHealth = (diagOut.output as { storageHealth?: Record<string, number> }).storageHealth;
    expect(storageHealth).toBeDefined();
    expect(JSON.stringify(storageHealth).length).toBeLessThan(150);
    expect(storageHealth!.dbBytes).toBeGreaterThan(0);
    expect(storageHealth!.dbWalBytes).toBeGreaterThanOrEqual(0);
    expect(storageHealth!.traceDbBytes).toBeGreaterThan(0);
    expect(storageHealth!.traceWalBytes).toBeGreaterThanOrEqual(0);
    expect(storageHealth!.activeWorkCount).toBe(0);
  });
});
