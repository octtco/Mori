import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CognitiveIndex } from "../src/agent/cognition/cognitive_index.ts";
import { formatConstraintsForPrompt, resolveConstraints } from "../src/agent/cognition/constraint_resolver.ts";
import { checkSectionOrderCompliance } from "../src/agent/cognition/feedback_ledger.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase, runStartupRecovery } from "../src/kernel/db.ts";
import { BudgetLedger } from "../src/kernel/gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const apps: Array<{ workSessions: { quiesce: () => Promise<unknown> }; shutdown: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (apps.length > 0) {
    const app = apps.pop()!;
    await app.workSessions.quiesce().catch(() => undefined);
    app.shutdown();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 1A PR 2A — 1C Markdown rules, shared resolveConstraints, feedback ledger & 2A compat", () => {
  test("A01–A05, A08: WeBox release-note rule delivery, temporary override, automatic restore, project/taskKind isolation", async () => {
    const dataDir = makeTempDir("pa-pr2a-webox-");
    const workPrompts: string[] = [];
    let companionStep = 0;

    const provider: ModelProvider = {
      name: "webox-sim",
      model: "webox-v1",
      isMock: true,
      async *stream(req) {
        if (req.instructions.includes("[WORK SESSION MODE")) {
          const text = req.messages.map((m) => m.content).join("\n");
          workPrompts.push(text);
          if (text.includes("只写一句")) {
            yield { type: "completed", text: "WeBox 本次修复了登录同步问题并已完成验证。", usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 12, estimatedCostUsd: 0 } };
            return;
          }
          if (text.includes("先写「影响范围」，再写「验证步骤」")) {
            yield { type: "completed", text: "## 影响范围\n登录与同步模块。\n\n## 验证步骤\n回归测试全部通过。", usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 16, estimatedCostUsd: 0 } };
            return;
          }
          yield { type: "completed", text: "## 变更摘要\n常规说明。", usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 8, estimatedCostUsd: 0 } };
          return;
        }
        // Main chat Turn 1: Companion synchronously persists explicit WeBox rule via rule_write
        if (companionStep === 0 && !req.items?.some((i) => i.type === "function_call_output")) {
          companionStep += 1;
          const call = {
            callId: "call_rule_webox",
            name: "rule_write",
            argumentsJson: JSON.stringify({
              key: "release_note.section_order",
              projectId: "webox",
              taskKind: "release_note",
              body: "WeBox 发版说明先写「影响范围」，再写「验证步骤」。",
              idempotencyKey: "evt_webox_order_v1",
            }),
          };
          yield { type: "tool_call", call };
          yield { type: "completed", text: "", toolCalls: [call], usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 15, estimatedCostUsd: 0 } };
          return;
        }
        yield { type: "completed", text: "已记住 WeBox 发版说明的固定章节顺序。", usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 } };
      },
    };

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { provider, pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);
    const primary = app.db.getOrCreatePrimaryBotSession();

    // A01 Given: user states rule in main chat with raw emotional chatter that must NOT leak to worker
    const RAW_CHATTER_SENTINEL = "昨天那个发版写得太乱了我吐槽了半小时";
    const t1 = await app.runtime.sendMessage({
      sessionId: primary.id,
      content: `${RAW_CHATTER_SENTINEL}，今后 WeBox 发版说明先写影响范围，再写验证步骤。`,
    }).completion;
    expect(t1.assistantMessage.status).toBe("committed");

    // Verify Markdown SoT file exists on disk under memory/rules/
    const savedRules = app.markdownVault.listRules();
    expect(savedRules).toHaveLength(1);
    expect(savedRules[0]!.filePath).toContain(path.join("memory", "rules"));
    expect(savedRules[0]!.body).toContain("影响范围");

    // A01 When: next-day WeBox release-note task (input does NOT mention section headings!)
    const w1 = app.workSessions.spawnWorkSession({
      parentSessionId: primary.id,
      title: "WeBox 1.4 发版说明",
      goal: "整理 WeBox 1.4 的更新说明",
      projectId: "webox",
      taskKind: "release_note",
      fromCompanionTool: true,
    });
    await w1.completion;
    expect(workPrompts[0]!).toContain("先写「影响范围」，再写「验证步骤」");
    expect(workPrompts[0]!).not.toContain(RAW_CHATTER_SENTINEL);
    const w1Artifacts = app.workSessions.listArtifacts(w1.workSession.id);
    expect(w1Artifacts).toHaveLength(1);
    expect(checkSectionOrderCompliance(w1Artifacts[0]!.content, ["影响范围", "验证步骤"])).toBe(true);

    // A02: temporary override ("给老板看，只写一句") suppresses section_order for THIS taskRevision ONLY
    const w2 = app.workSessions.spawnWorkSession({
      parentSessionId: primary.id,
      title: "WeBox 1.4 老板版发版说明",
      goal: "整理 WeBox 1.4 的更新说明",
      projectId: "webox",
      taskKind: "release_note",
      temporaryOverrides: [{
        key: "output.length",
        suppressKeys: ["release_note.section_order"],
        instruction: "本次给老板看，只写一句总结。",
      }],
      fromCompanionTool: true,
    });
    await w2.completion;
    expect(workPrompts[1]!).toContain("本次给老板看，只写一句总结");
    expect(workPrompts[1]!).not.toContain("先写「影响范围」，再写「验证步骤」");
    const w2Feedback = app.feedbackLedger.listForTask(w2.workSession.id);
    expect(w2Feedback.some((f) => f.ruleId === savedRules[0]!.id && f.decision === "suppressed")).toBe(true);
    // Durable rule untouched and no global brevity rule created
    expect(app.markdownVault.listRules()).toHaveLength(1);
    expect(app.markdownVault.listRules()[0]!.state).toBe("active");

    // A03: new WeBox release-note task restores original two-section order automatically
    const w3 = app.workSessions.spawnWorkSession({
      parentSessionId: primary.id,
      title: "WeBox 1.5 发版说明",
      goal: "整理 WeBox 1.5 的更新说明",
      projectId: "webox",
      taskKind: "release_note",
      fromCompanionTool: true,
    });
    await w3.completion;
    expect(workPrompts[2]!).toContain("先写「影响范围」，再写「验证步骤」");
    expect(workPrompts[2]!).not.toContain("只写一句");

    // A04: Alcor project release-note task gets ZERO WeBox rules
    const wAlcor = app.workSessions.spawnWorkSession({
      parentSessionId: primary.id,
      title: "Alcor 1.0 发版说明",
      goal: "整理 Alcor 1.0 的更新说明",
      projectId: "alcor",
      taskKind: "release_note",
      fromCompanionTool: true,
    });
    await wAlcor.completion;
    expect(workPrompts[3]!).not.toContain("WeBox");
    expect(workPrompts[3]!).not.toContain("影响范围");

    // A05: WeBox reviewer reply excludes release_note rule despite matching projectId
    const wReview = app.workSessions.spawnWorkSession({
      parentSessionId: primary.id,
      title: "WeBox 审核员回复",
      goal: "给审核员写一段功能说明回复",
      projectId: "webox",
      taskKind: "review_reply",
      fromCompanionTool: true,
    });
    await wReview.completion;
    expect(workPrompts[4]!).not.toContain("影响范围");
    expect(workPrompts[4]!).not.toContain("验证步骤");

    // A08: one-off "太长了" draft override on a task never creates a global rule for a subsequent weekly_report
    const wWeekly = app.workSessions.spawnWorkSession({
      parentSessionId: primary.id,
      title: "独立周报",
      goal: "整理本周工作周报",
      taskKind: "weekly_report",
      fromCompanionTool: true,
    });
    await wWeekly.completion;
    expect(workPrompts[5]!).not.toContain("只写一句");
    expect(workPrompts[5]!).not.toContain("太长");
  });

  test("A06, A07, A09, R04: intersecting conflict detection, idempotent version update, and side-chat physical isolation", () => {
    const dataDir = makeTempDir("pa-pr2a-resolve-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const vault = new MarkdownVault(dataDir);
    const index = new CognitiveIndex(db, vault);

    // A06: intersecting scopes (projectId=webox Chinese vs taskKind=public_announcement English)
    const rZh = index.upsertRuleAndSync({
      key: "output.language",
      scope: { projectId: "webox" },
      visibility: { kind: "project", id: "webox" },
      body: "WeBox 所有输出使用中文。",
    });
    const rEn = index.upsertRuleAndSync({
      key: "output.language",
      scope: { taskKind: "public_announcement" },
      visibility: { kind: "global" },
      body: "所有对外公告使用英文。",
    });
    expect(rZh.ok && rEn.ok).toBe(true);

    const conflictRes = resolveConstraints(index, {
      conversationId: "main",
      projectId: "webox",
      taskKind: "public_announcement",
    }, "worker");
    expect(conflictRes.applied).toHaveLength(0);
    expect(conflictRes.conflicts).toHaveLength(1);
    expect(conflictRes.conflicts[0]!.ruleKey).toBe("output.language");
    expect(conflictRes.conflicts[0]!.competingRules).toHaveLength(2);

    // Once user specifies an explicit intersection rule, strict subset precedence resolves cleanly without conflict
    const rExact = index.upsertRuleAndSync({
      key: "output.language",
      scope: { projectId: "webox", taskKind: "public_announcement" },
      visibility: { kind: "project", id: "webox" },
      body: "WeBox 对外公告采用中英双语。",
    });
    expect(rExact.ok).toBe(true);
    const resolvedExact = resolveConstraints(index, {
      conversationId: "main",
      projectId: "webox",
      taskKind: "public_announcement",
    }, "worker");
    expect(resolvedExact.conflicts).toHaveLength(0);
    expect(resolvedExact.applied).toHaveLength(1);
    expect(resolvedExact.applied[0]!.body).toContain("中英双语");

    // A07: updating rule and replaying same update event twice yields ONLY ONE active version (v2, never v3 or duplicate)
    const orderV1 = index.upsertRuleAndSync({
      key: "release_note.section_order",
      scope: { projectId: "webox", taskKind: "release_note" },
      visibility: { kind: "project", id: "webox" },
      body: "先写影响范围，再写验证步骤。",
      idempotencyKey: "evt_order_1",
    });
    expect(orderV1.ok && orderV1.document.version === 1).toBe(true);

    const orderV2a = index.upsertRuleAndSync({
      key: "release_note.section_order",
      scope: { projectId: "webox", taskKind: "release_note" },
      visibility: { kind: "project", id: "webox" },
      body: "先写验证步骤，再写影响范围。",
      idempotencyKey: "evt_order_2",
    });
    const orderV2b = index.upsertRuleAndSync({
      key: "release_note.section_order",
      scope: { projectId: "webox", taskKind: "release_note" },
      visibility: { kind: "project", id: "webox" },
      body: "先写验证步骤，再写影响范围。",
      idempotencyKey: "evt_order_2",
    });
    expect(orderV2a.ok && orderV2a.document.version === 2).toBe(true);
    expect(orderV2b.ok && orderV2b.document.version === 2 && orderV2b.unchanged === true).toBe(true);
    if (orderV1.ok && orderV2a.ok) {
      expect(orderV2a.document.id).toBe(orderV1.document.id);
      expect(vault.listSnapshots(orderV1.document.id).map((s) => s.version)).toEqual([1]);
    }

    // A09 & R04: private side chat writes different rule for SAME projectId & key -> physically isolated, never closes main rule
    const sideRule = index.upsertRuleAndSync({
      key: "release_note.section_order",
      scope: { projectId: "webox", taskKind: "release_note" },
      visibility: { kind: "side_chat", id: "sess_side_99" },
      body: "旁聊实验版：先写性能数据，再写变更列表。",
    });
    expect(sideRule.ok).toBe(true);
    if (sideRule.ok) {
      expect(sideRule.document.filePath).toContain(path.join("memory", "side_chats", "sess_side_99"));
    }

    // Main chat & worker NEVER see unshared side-chat rule and main rule remains active!
    const mainRes = resolveConstraints(index, {
      conversationId: "main", projectId: "webox", taskKind: "release_note",
    }, "worker");
    expect(mainRes.applied.filter((r) => r.ruleKey === "release_note.section_order").map((r) => r.body)).toEqual(["先写验证步骤，再写影响范围。"]);
    expect(formatConstraintsForPrompt(mainRes)).not.toContain("性能数据");

    // Inside that specific side chat, side-chat rule overrides main rule independently (R04)
    const sideRes = resolveConstraints(index, {
      conversationId: "sess_side_99", sideChatId: "sess_side_99", projectId: "webox", taskKind: "release_note",
    }, "side_chat");
    expect(sideRes.applied.filter((r) => r.ruleKey === "release_note.section_order").map((r) => r.body)).toEqual(["旁聊实验版：先写性能数据，再写变更列表。"]);
    expect(sideRes.suppressed.some((s) => s.reason === "overridden_by_side_chat")).toBe(true);

    // A different side chat still cannot see sess_side_99's unshared rule
    const otherSideRes = resolveConstraints(index, {
      conversationId: "sess_side_other", sideChatId: "sess_side_other", projectId: "webox", taskKind: "release_note",
    }, "side_chat");
    expect(otherSideRes.applied.filter((r) => r.ruleKey === "release_note.section_order").map((r) => r.body)).toEqual(["先写验证步骤，再写影响范围。"]);

    db.close();
  });

  test("R01: foreground Companion with known projectId & unknown taskKind injects labeled candidate rules with zero extra model calls", async () => {
    const dataDir = makeTempDir("pa-pr2a-r01-");
    const captured: ModelProviderRequest[] = [];
    const provider: ModelProvider = {
      name: "r01-capture",
      model: "r01-v1",
      isMock: true,
      async *stream(req) {
        captured.push(req);
        yield { type: "completed", text: "好的，已按上下文处理。", usage: { inputTokens: 15, cachedTokens: 0, outputTokens: 8, estimatedCostUsd: 0 } };
      },
    };

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { provider, pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);

    app.cognitiveIndex.upsertRuleAndSync({
      key: "release_note.section_order",
      scope: { projectId: "webox", taskKind: "release_note" },
      visibility: { kind: "project", id: "webox" },
      body: "WeBox 发版说明先写影响范围，再写验证步骤。",
    });

    const primary = app.db.getOrCreatePrimaryBotSession();
    // Session bound to project webox, taskKind unknown (null)
    app.db.updateSessionScope(primary.id, { projectId: "webox", taskKind: null });

    await app.runtime.sendMessage({ sessionId: primary.id, content: "准备发版，整理一下这次更新" }).completion;
    // Exactly 1 model call (ZERO前置 Router classification call!)
    expect(captured).toHaveLength(1);
    const userPrompt = captured[0]!.messages.at(-1)!.content;
    expect(userPrompt).toContain("[CANDIDATE RULE — 仅当意图匹配任务类型 release_note 时采用");
    expect(userPrompt).toContain("WeBox 发版说明先写影响范围，再写验证步骤");
    expect(userPrompt).not.toContain("[ACTIVE CONSTRAINTS]");
  });

  test("B01 & B03: separates delivered vs non-compliant artifact and binds delayed next-day user correction strictly to v1", async () => {
    const dataDir = makeTempDir("pa-pr2a-feedback-");
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true },
    );
    apps.push(app);

    const ruleRes = app.cognitiveIndex.upsertRuleAndSync({
      key: "release_note.section_order",
      scope: { projectId: "webox", taskKind: "release_note" },
      visibility: { kind: "project", id: "webox" },
      body: "先写影响范围，再写验证步骤。",
    });
    expect(ruleRes.ok).toBe(true);
    const ruleId = ruleRes.ok ? ruleRes.document.id : "";

    const resolution = resolveConstraints(app.cognitiveIndex, {
      conversationId: "main", projectId: "webox", taskKind: "release_note", taskId: "task_webox_1", taskRevision: 1,
    }, "worker");
    app.feedbackLedger.recordResolutionDelivery({ taskId: "task_webox_1", taskRevision: 1, resolution });

    // B01: worker received the rule, but output reversed the headings ("验证步骤" before "影响范围")
    const reversedOutput = "## 验证步骤\n已测。\n\n## 影响范围\n登录模块。";
    const followed = checkSectionOrderCompliance(reversedOutput, ["影响范围", "验证步骤"]);
    expect(followed).toBe(false);
    const afterOutcome = app.feedbackLedger.recordArtifactOutcome({
      taskId: "task_webox_1", taskRevision: 1, artifactId: "art_webox_1", artifactVersion: 1,
      checks: [{ ruleId, followed }],
    });
    expect(afterOutcome).toHaveLength(1);
    expect(afterOutcome[0]!.delivered).toBe(true);
    expect(afterOutcome[0]!.decision).toBe("applied");
    expect(afterOutcome[0]!.verifiedFollowed).toBe(false);
    expect(afterOutcome[0]!.userFeedback).toBe("unknown");
    const originalDeliveryTime = afterOutcome[0]!.createdAt;

    // B03: unrelated v2 artifact is also generated, then next-day user corrects v1 via HTTP API
    app.feedbackLedger.appendArtifactFeedback({
      taskId: "task_webox_1", taskRevision: 2, artifactId: "art_webox_1", artifactVersion: 2,
      userFeedback: "unknown", feedbackNote: "v2 unrelated draft",
    });

    const nextDay = "2026-12-17T09:30:00.000Z";
    const fbRes = await fetch(`${app.server!.url}/api/feedback/artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: "task_webox_1",
        artifactId: "art_webox_1",
        artifactVersion: 1,
        userFeedback: "corrected",
        feedbackNote: "v1 里的版本号字段写错了",
        feedbackAt: nextDay,
      }),
    });
    expect(fbRes.status).toBe(201);

    const v1Rows = app.feedbackLedger.listForArtifact("art_webox_1", 1);
    const v2Rows = app.feedbackLedger.listForArtifact("art_webox_1", 2);
    expect(v1Rows[0]!.userFeedback).toBe("corrected");
    expect(v1Rows[0]!.feedbackNote).toBe("v1 里的版本号字段写错了");
    expect(v1Rows[0]!.feedbackAt).toBe(nextDay);
    expect(v1Rows[0]!.createdAt).toBe(originalDeliveryTime);
    expect(v2Rows[0]!.userFeedback).toBe("unknown");
    expect(v2Rows[0]!.feedbackNote).toBe("v2 unrelated draft");
  });

  test("R07 & R08: external SHA-256 conflict dual-copy, malformed/escalation/delete guards, and crash-safe index self-heal", () => {
    const dataDir = makeTempDir("pa-pr2a-r07-r08-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const vault = new MarkdownVault(dataDir);
    const index = new CognitiveIndex(db, vault);

    const created = index.upsertRuleAndSync({
      key: "writing.tone",
      scope: { projectId: "webox" },
      visibility: { kind: "project", id: "webox" },
      body: "保持简洁克制。",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const readHash = created.document.contentHash;
    const ruleFile = created.document.filePath;

    // R07(a): external editor modifies the file between Alcor's read and write -> preserve external file + write .conflict.<ts>.md
    const externalEdited = fs.readFileSync(ruleFile, "utf8").replace("保持简洁克制。", "用户手动在 Obsidian 改成了偏轻松口语。");
    fs.writeFileSync(ruleFile, externalEdited, "utf8");

    const conflictWrite = index.upsertRuleAndSync({
      id: created.document.id,
      key: "writing.tone",
      scope: { projectId: "webox" },
      visibility: { kind: "project", id: "webox" },
      body: "Alcor 拟写入的新版本。",
      expectedHash: readHash,
    });
    expect(conflictWrite.ok).toBe(false);
    if (!conflictWrite.ok) {
      expect(conflictWrite.conflict).toBe(true);
      if (conflictWrite.conflict) {
        expect(fs.existsSync(conflictWrite.conflictPath)).toBe(true);
        expect(fs.readFileSync(conflictWrite.conflictPath, "utf8")).toContain("Alcor 拟写入的新版本");
      }
    }
    // User's external edit is 100% preserved untouched!
    expect(fs.readFileSync(ruleFile, "utf8")).toContain("偏轻松口语");

    // R07(b): external editor corrupts frontmatter -> sync pauses delivery with diagnostic without crashing
    fs.writeFileSync(ruleFile, "---\nnot_valid_frontmatter_at_all\n---\nbody", "utf8");
    const syncMalformed = index.syncFromVault();
    expect(syncMalformed.malformed).toBe(1);
    const malformedRes = resolveConstraints(index, { conversationId: "main", projectId: "webox" }, "worker");
    expect(malformedRes.applied).toHaveLength(0);

    // R07(c): external file deletion pauses delivery WITHOUT writing permanent revocations.jsonl (§6.1)
    fs.writeFileSync(ruleFile, externalEdited, "utf8");
    index.syncFromVault();
    fs.unlinkSync(ruleFile);
    const syncDel = index.syncFromVault();
    expect(syncDel.pausedDeleted).toBe(1);
    expect(index.getItem(created.document.id)?.state).toBe("paused_external_delete");
    expect(vault.readRevocations()).toHaveLength(0);

    // R08: MD atomic write succeeds, SQLite index update throws -> disk preserves v2, restart syncFromVault self-heals to single active v2
    const r8a = index.upsertRuleAndSync({
      key: "release_note.format",
      scope: { projectId: "webox", taskKind: "release_note" },
      visibility: { kind: "project", id: "webox" },
      body: "v1 格式要求",
    });
    expect(r8a.ok).toBe(true);
    index.injectNextIndexFailure("Simulated SQLite disk busy on index update");
    const r8b = index.upsertRuleAndSync({
      key: "release_note.format",
      scope: { projectId: "webox", taskKind: "release_note" },
      visibility: { kind: "project", id: "webox" },
      body: "v2 格式要求（已落盘）",
    });
    expect(r8b.ok).toBe(true);
    expect(r8b.syncPending).toBe(true);
    // Index still has v1 before restart, while disk already has v2
    if (r8a.ok) {
      expect(index.getItem(r8a.document.id)?.version).toBe(1);
      expect(fs.readFileSync(r8a.document.filePath, "utf8")).toContain("v2 格式要求（已落盘）");
    }
    db.close();

    // Simulate process restart & startup reconciliation
    const db2 = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const vault2 = new MarkdownVault(dataDir);
    const index2 = new CognitiveIndex(db2, vault2);
    index2.syncFromVault();
    const activeAfterRestart = index2.listItems({ kind: "rule", state: "active" }).filter((r) => r.ruleKey === "release_note.format");
    expect(activeAfterRestart).toHaveLength(1);
    expect(activeAfterRestart[0]!.version).toBe(2);
    expect(activeAfterRestart[0]!.body).toContain("v2 格式要求（已落盘）");
    db2.close();
  });

  test("2A client compatibility bridge + Budget pending_settlement + independent task_revision fence", async () => {
    const dataDir = makeTempDir("pa-pr2a-bridge-");
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true },
    );
    apps.push(app);

    // 2A /api/memories projection & stable-ID in-place edit via /api/memories/:id/correct
    const created = app.cognitiveIndex.upsertRuleAndSync({
      key: "release_note.section_order",
      scope: { projectId: "webox", taskKind: "release_note" },
      visibility: { kind: "project", id: "webox" },
      body: "先写影响范围，再写验证步骤。",
    });
    expect(created.ok).toBe(true);
    const ruleId = created.ok ? created.document.id : "";

    const memListRes = await fetch(`${app.server!.url}/api/memories`);
    expect(memListRes.status).toBe(200);
    const memList = (await memListRes.json()) as { memories: Array<{ id: string; kind: string; scope: string | null; content: string }> };
    const projected = memList.memories.find((m) => m.id === ruleId);
    expect(projected).toBeDefined();
    expect(projected!.kind).toBe("preference");
    expect(projected!.scope).toBe("webox / release_note");

    const editRes = await fetch(`${app.server!.url}/api/memories/${ruleId}/correct`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ correctedTruth: "先写验证步骤，再写影响范围。" }),
    });
    expect(editRes.status).toBe(200);
    const edited = (await editRes.json()) as { corrected: { id: string; content: string }; replacement: { id: string; content: string } };
    expect(edited.corrected.id).toBe(ruleId);
    expect(edited.replacement.id).toBe(ruleId);
    expect(app.cognitiveIndex.getItem(ruleId)?.version).toBe(2);

    // Red-Team P0-7: operational updateSessionTaskSpec increments `revision` but MUST NOT bump `taskRevision`!
    const work = app.db.createSession({ kind: "work", title: "Revision Fence Check", channel: "work" });
    expect(work.revision).toBe(1);
    expect(work.taskRevision).toBe(1);
    const afterOp = app.db.updateSessionTaskSpec(work.id, JSON.stringify({ goal: "test", parentSessionId: null, pendingUpdates: [], pauseReason: "paused" }));
    expect(afterOp.revision).toBe(2);
    expect(afterOp.taskRevision).toBe(1);
    const bumped = app.db.bumpSessionTaskRevision(work.id);
    expect(bumped).toBe(2);
    expect(app.db.getSession(work.id)?.taskRevision).toBe(2);

    // Red-Team P1-3: stale_recovered budget reservations surface honestly as pendingSettlementUsd (not silently $0)
    const budget = new BudgetLedger(app.db, { dailyLimitUsd: 5, turnLimitUsd: 1 });
    budget.reserve({ sessionId: work.id, provider: "openai", model: "gpt-5", reserveUsd: 0.12 });
    runStartupRecovery(app.db);
    const summary = budget.getSummary();
    expect(summary.reservedUsd).toBe(0);
    expect(summary.pendingSettlementUsd).toBe(0.12);
    expect(summary.pendingSettlementCount).toBe(1);
  });
});
