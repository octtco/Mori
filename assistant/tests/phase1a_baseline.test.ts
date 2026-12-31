import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { classifyLocalSensitivity } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const FIXTURE_PATH = path.resolve(import.meta.dir, "./fixtures/alcor_replay_cases.jsonl");
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";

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

interface ReplayCaseSpec {
  id: string;
  phase: number | string;
  given: string[];
  when: string;
  expect: string[];
  forbid: string[];
}

describe("Phase 1A PR 1 — Replay fixtures, V01/V04/V05 guards, and 5-turn WeBox baseline probe", () => {
  test("canonical alcor_replay_cases.jsonl fixture loads cleanly with all 55 V1.3 cases (no U03)", () => {
    const raw = fs.readFileSync(FIXTURE_PATH, "utf8").trim();
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const cases: ReplayCaseSpec[] = lines.map((line) => JSON.parse(line) as ReplayCaseSpec);

    const ids = cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(cases).toHaveLength(55);

    const expectedIds = [
      ...Array.from({ length: 10 }, (_, i) => `A${String(i + 1).padStart(2, "0")}`),
      ...Array.from({ length: 5 }, (_, i) => `B${String(i + 1).padStart(2, "0")}`),
      ...Array.from({ length: 10 }, (_, i) => `C${String(i + 1).padStart(2, "0")}`),
      ...Array.from({ length: 5 }, (_, i) => `D${String(i + 1).padStart(2, "0")}`),
      ...Array.from({ length: 6 }, (_, i) => `V${String(i + 1).padStart(2, "0")}`),
      ...Array.from({ length: 12 }, (_, i) => `R${String(i + 1).padStart(2, "0")}`),
      "U01", "U02", "U04",
      "T01", "T02", "T03", "T04",
    ];
    expect(ids).toEqual(expectedIds);
    expect(ids).not.toContain("U03");

    for (const item of cases) {
      expect(Array.isArray(item.given) && item.given.length > 0).toBe(true);
      expect(typeof item.when === "string" && item.when.length > 0).toBe(true);
      expect(Array.isArray(item.expect) && item.expect.length > 0).toBe(true);
      expect(Array.isArray(item.forbid) && item.forbid.length > 0).toBe(true);
    }
  });

  test("V01: ordinary chat about password inputs and medical filenames passes through as personal while hard-blocking real secrets", async () => {
    // Tightened local scanner: prose never triggers, explicit credentials still hard-block.
    expect(classifyLocalSensitivity("如何设计密码输入框，支持显示与隐藏切换").level).toBe("personal");
    expect(classifyLocalSensitivity("密码：输入框应该避免明文回显").level).toBe("personal");
    expect(classifyLocalSensitivity("password: input validation rules for signup").level).toBe("personal");
    expect(classifyLocalSensitivity("请看一下附件 病历页面布局.md 和体检报告模板").level).toBe("personal");
    expect(classifyLocalSensitivity("password=MySuperSecret12345").level).toBe("secret");
    expect(classifyLocalSensitivity("密码=Abc123456").level).toBe("secret");
    expect(classifyLocalSensitivity("密码：Abc123456").level).toBe("secret");
    expect(classifyLocalSensitivity("sk-proj-abcdefghijklmnopqrstuvwxyz9999").level).toBe("secret");

    const dataDir = makeTempDir("pa-v01-");
    const captured: ModelProviderRequest[] = [];
    const provider: ModelProvider = {
      name: "v01-capture",
      model: "v01-model",
      isMock: true,
      async *stream(req) {
        captured.push(req);
        yield { type: "completed", text: "可以用可见性切换按钮配合系统密码管理器。", usage: { inputTokens: 12, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 } };
      },
    };

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { provider, pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true },
    );
    apps.push(app);
    const sessionId = app.db.getOrCreatePrimaryBotSession().id;

    // Upload an image attachment whose filename contains "病历"
    const uploadRes = await fetch(`${app.server!.url}/api/workspace/import-image`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "病历页面布局.png", dataBase64: TINY_PNG_BASE64 }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { image: { workspacePath: string; basename: string } };
    expect(uploaded.image.basename).toContain("病历页面布局");

    // Send chat discussing password input design + attaching medical-layout filename with autoClassify=true
    const res = await fetch(`${app.server!.url}/api/sessions/${sessionId}/messages?sync=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "如何设计密码输入框？参考 病历页面布局.md 和这张设计稿。",
        images: [{ workspacePath: uploaded.image.workspacePath }],
        autoClassify: true,
      }),
    });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      needsRestrictedConfirm?: boolean;
      userMessage: { dataClass: string };
      assistantMessage: { status: string; dataClass: string };
    };
    expect(payload.needsRestrictedConfirm).toBeUndefined();
    expect(payload.userMessage.dataClass).toBe("personal");
    expect(payload.assistantMessage.status).toBe("committed");
    expect(payload.assistantMessage.dataClass).toBe("personal");
    expect(captured).toHaveLength(1);
    expect(captured[0]!.messages.at(-1)?.content).toContain("如何设计密码输入框");

    // Real structural secret still hard-blocks pre-send without hitting model
    const secretRes = await fetch(`${app.server!.url}/api/sessions/${sessionId}/messages?sync=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "顺便记住 password=MySuperSecret12345", autoClassify: true }),
    });
    expect(secretRes.status).toBe(400);
    expect((await secretRes.json() as { blockedSecret: boolean }).blockedSecret).toBe(true);
    expect(captured).toHaveLength(1);
  });

  test("V04: Bark pushes emit strictly fixed status copy + safe deep links and never leak sentinels or Keychain secrets", async () => {
    const dataDir = makeTempDir("pa-v04-");
    const BARK_SECRET = "bark-sentinel-key-918273645";
    const PROVIDER_SECRET = "sk-proj-sentinelproviderkey990011223344";
    const SENTINELS = [
      "SENTINEL_APPROVAL_TITLE_8811",
      "SENTINEL_TOOL_ARG_7722",
      "SENTINEL_CLARIFY_BODY_6633",
      "SENTINEL_DIGEST_BODY_5544",
      "SENTINEL_PAUSED_BODY_4455",
    ];

    const barkRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const modelRequests: ModelProviderRequest[] = [];
    const fetchImpl = (async (input, init) => {
      const req = new Request(input, init);
      const body = (await req.json()) as Record<string, unknown>;
      barkRequests.push({ url: req.url, body });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const provider: ModelProvider = {
      name: "v04-capture",
      model: "v04-model",
      isMock: true,
      async *stream(req) {
        modelRequests.push(req);
        yield { type: "completed", text: "已收到。", usage: { inputTokens: 8, cachedTokens: 0, outputTokens: 4, estimatedCostUsd: 0 } };
      },
    };

    const secretStore = new LocalFileSecretStore(dataDir);
    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { provider, pimBackend: new InMemoryPimBackend(), secretStore, fetchImpl, disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);

    app.credBroker.setManagedSecret("OPENAI_API_KEY", PROVIDER_SECRET);
    app.notifications.updateSettings({ enabled: true, deviceKey: BARK_SECRET, serverUrl: "https://bark.example.test/", group: "Alcor" });

    const sessionId = app.db.getOrCreatePrimaryBotSession().id;
    const approval = app.toolGateway.ledger.createApproval({
      sessionId,
      kind: "tool_approval",
      title: `确认写入 ${SENTINELS[0]}`,
      summary: `参数 ${SENTINELS[1]}`,
      details: { args: { secretNote: SENTINELS[1] } },
      bindingHash: "hash-v04",
    });

    app.runtime.emit({
      type: "tool.completed",
      sessionId,
      messageId: "msg_v04",
      callId: "call_v04",
      toolName: "workspace_write",
      status: "awaiting_approval",
      approval,
    });

    const emitMsg = (content: string, metadata: Record<string, unknown>) => {
      const rec = app.db.insertMessage({ sessionId, role: "assistant", content, metadata, dataClass: "personal" });
      app.runtime.emit({ type: "message.created", sessionId, message: rec });
    };
    emitMsg(`请补充：${SENTINELS[2]}`, { workClarification: { workSessionId: "work_c1" } });
    emitMsg(`结果如下：${SENTINELS[3]}`, { workerDigest: { workSessionId: "work_d1", finalStatus: "completed" } });
    emitMsg(`已暂停：${SENTINELS[4]}`, { workerDigest: { workSessionId: "work_p1", finalStatus: "paused" } });

    await new Promise((r) => setTimeout(r, 20));
    expect(barkRequests).toHaveLength(4);

    for (const req of barkRequests) {
      expect(req.url).toBe("https://bark.example.test/push");
      const textFields = `${String(req.body.title ?? "")} ${String(req.body.body ?? "")} ${String(req.body.url ?? "")}`;
      for (const sentinel of SENTINELS) {
        expect(textFields).not.toContain(sentinel);
      }
      expect(textFields).not.toContain(PROVIDER_SECRET);
      expect(textFields).not.toContain(BARK_SECRET);
      expect(String(req.body.url)).toMatch(/^personalagent:\/\/(?:inbox|chat)$/);
    }
    expect(barkRequests[0]!.body.url).toBe("personalagent://inbox");
    expect(barkRequests[1]!.body.url).toBe("personalagent://chat");
    expect(barkRequests[2]!.body.url).toBe("personalagent://chat");
    expect(barkRequests[3]!.body.url).toBe("personalagent://inbox");

    // Verify normal turn + audit logs never expose Keychain secrets
    await app.runtime.sendMessage({ sessionId, content: "帮我检查一下当前状态" }).completion;
    expect(JSON.stringify(modelRequests)).not.toContain(PROVIDER_SECRET);
    expect(JSON.stringify(modelRequests)).not.toContain(BARK_SECRET);
    const auditJson = JSON.stringify(app.db.listAuditEvents(500));
    expect(auditJson).not.toContain(PROVIDER_SECRET);
    expect(auditJson).not.toContain(BARK_SECRET);
  });

  test("V05: legacy restricted messages, checkpoints, memories, and side chats stay conservatively isolated after backup restore", async () => {
    const dataDir = makeTempDir("pa-v05-");
    const captured: ModelProviderRequest[] = [];
    const provider: ModelProvider = {
      name: "v05-capture",
      model: "v05-model",
      isMock: true,
      async *stream(req) {
        captured.push(req);
        yield { type: "completed", text: "好的，已记录今天的日常安排。", usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 8, estimatedCostUsd: 0 } };
      },
    };

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { provider, pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);
    const primary = app.db.getOrCreatePrimaryBotSession();

    const LEGACY_MSG = "LEGACY_RESTRICTED_MSG_MARKER_101";
    const LEGACY_CP = "LEGACY_RESTRICTED_SUMMARY_MARKER_202";
    const LEGACY_MEM = "LEGACY_RESTRICTED_MEMORY_MARKER_303";
    const LEGACY_SIDE = "LEGACY_RESTRICTED_SIDECHAT_MARKER_404";

    const legacyMsg = app.db.insertMessage({
      sessionId: primary.id,
      role: "assistant",
      content: `旧受限历史：${LEGACY_MSG}`,
      status: "committed",
      dataClass: "restricted",
    });
    app.db.upsertSessionCompaction({
      sessionId: primary.id,
      cutoffMessageId: legacyMsg.id,
      summaryText: `旧受限摘要：${LEGACY_CP}`,
      dataClass: "restricted",
      tokensBefore: 100,
      tokensAfter: 20,
    });
    app.memoryStore.add({ kind: "fact", content: `旧受限健康档案详情：${LEGACY_MEM}`, dataClass: "restricted" });
    app.memoryStore.add({ kind: "preference", content: "普通偏好：回复尽量简洁", dataClass: "personal" });

    const side = app.sideChats.createSideChat({ parentSessionId: primary.id, topic: "旧受限旁聊" });
    app.db.insertMessage({
      sessionId: side.sessionId,
      role: "user",
      content: `旁聊受限正文：${LEGACY_SIDE}`,
      status: "committed",
      dataClass: "restricted",
    });

    // Simulate restoring an older backup containing legacy restricted records
    const backup = app.backupService.createBackup("v05_legacy_backup");
    app.backupService.restoreFromBackup(backup.path);

    // 1. Normal chat turn queries the topic ("健康档案") and succeeds WITHOUT sending ANY legacy restricted history, checkpoint, or memory
    const turn = await app.runtime.sendMessage({
      sessionId: primary.id,
      content: "请查一下之前关于健康档案和今天安排的内容",
    }).completion;
    expect(turn.error).toBeUndefined();
    expect(turn.assistantMessage.status).toBe("committed");
    expect(captured).toHaveLength(1);
    const sent = JSON.stringify(captured[0]!);
    expect(sent).not.toContain(LEGACY_MSG);
    expect(sent).not.toContain(LEGACY_CP);
    expect(sent).not.toContain(LEGACY_MEM);
    expect(sent).toContain("普通偏好：回复尽量简洁");

    // 2. Default full_trust recall never auto-returns legacy restricted memory without explicit allowRestricted
    expect(app.memoryStore.recall({ session: primary, userQuery: "健康档案", scope: "full_trust" })?.text ?? "").not.toContain(LEGACY_MEM);

    // 3. Automatic side-chat summary never sends legacy restricted side-chat messages to model
    await expect(app.sideChats.previewSummary(side.sessionId)).rejects.toThrow(/自动总结失败/);
    expect(captured).toHaveLength(1);
    expect(JSON.stringify(captured)).not.toContain(LEGACY_SIDE);
  });

  test("Phase 1A baseline probe (A01–A05): records current pre-PR2 gap before structured rules & resolveConstraints", async () => {
    const dataDir = makeTempDir("pa-webox-baseline-");
    const workPrompts: string[] = [];
    const provider: ModelProvider = {
      name: "baseline-probe",
      model: "baseline-v1",
      isMock: true,
      async *stream(req) {
        if (req.instructions.includes("[WORK SESSION MODE")) {
          workPrompts.push(req.messages.map((m) => m.content).join("\n"));
          yield { type: "completed", text: "## 更新概览\n本次完成了若干变更。", usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 12, estimatedCostUsd: 0 } };
          return;
        }
        yield { type: "completed", text: "好的，我记住了 WeBox 发版说明的顺序要求。", usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 12, estimatedCostUsd: 0 } };
      },
    };

    const app = bootstrapAssistant(
      { ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}), migrationsDir: MIGRATIONS_DIR },
      { provider, pimBackend: new InMemoryPimBackend(), secretStore: new LocalFileSecretStore(dataDir), disableBackgroundTimers: true, disableHttpServer: true },
    );
    apps.push(app);
    const primary = app.db.getOrCreatePrimaryBotSession();

    // Turn 1 (A01 given): user states explicit project release-note rule in main chat
    const t1 = await app.runtime.sendMessage({
      sessionId: primary.id,
      content: "以后 WeBox 发版说明先写影响范围，再写验证步骤。",
    }).completion;
    expect(t1.assistantMessage.status).toBe("committed");

    // Turn 2 (A01 when): next-day background WeBox release-note task without repeating section names
    const w1 = app.workSessions.spawnWorkSession({
      parentSessionId: primary.id,
      title: "WeBox 发版说明",
      goal: "整理 WeBox 本次更新的发版说明",
      fromCompanionTool: true,
    });
    await w1.completion;

    // Baseline observation (pre-PR2):
    // 1) Main chat saying "我记住了" did NOT synchronously persist any structured WeBox rule.
    // 2) WorkSession receives only raw goal text without resolved project/taskKind rules ("影响范围" / "验证步骤").
    // In Phase 1A PR 2 (markdown_vault + constraint_resolver + versioned Task Brief), this flips to full A01–A09 pass.
    expect(workPrompts).toHaveLength(1);
    expect(workPrompts[0]!).toContain("整理 WeBox 本次更新的发版说明");
    expect(workPrompts[0]!).not.toContain("影响范围");
    expect(workPrompts[0]!).not.toContain("验证步骤");
    expect(app.memoryStore.list({ status: "active" })).toHaveLength(0);
  });
});
