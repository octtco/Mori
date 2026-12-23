import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildStaticInstructions } from "../src/agent/core/context_builder.ts";
import {
  INLINE_CARDS_PROMPT_SECTION,
  initInlineCardRecords,
  projectAssistantContentForHistory,
} from "../src/agent/cards/inline_cards_service.ts";
import { bootstrapAssistant, loadConfig, type BootstrappedAssistant } from "../src/main.ts";
import type { RunningAssistantServer } from "../src/agent/server/server.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";

const tempDirs: string[] = [];
const runningApps: Array<BootstrappedAssistant<RunningAssistantServer | null>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class ScriptedProvider implements ModelProvider {
  public readonly name = "scripted";
  public readonly model = "scripted-v1";
  public readonly isMock = true;
  public calls: ModelProviderRequest[] = [];
  private index = 0;

  constructor(private readonly replies: string[]) {}

  public async *stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
    this.calls.push(request);
    const text = this.replies[Math.min(this.index++, this.replies.length - 1)] ?? "ok";
    yield { type: "delta", text };
    yield {
      type: "completed",
      text,
      finishReason: "stop",
      usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10, estimatedCostUsd: 0 },
    };
  }
}

afterEach(() => {
  while (runningApps.length) runningApps.pop()?.shutdown();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Inline Semantic Cards & Mermaid backend lifecycle", () => {
  test("injects static inline cards + Mermaid prompt only on bot sessions without breaking prefix invariance", () => {
    const dir = makeTempDir("pa-cards-prompt-");
    const bot1 = buildStaticInstructions({ dataDir: dir, sessionKind: "bot", scope: "full_trust" });
    const bot2 = buildStaticInstructions({ dataDir: dir, sessionKind: "bot", scope: "full_trust" });
    const work = buildStaticInstructions({ dataDir: dir, sessionKind: "work", scope: "work_only" });

    expect(bot1.instructions).toBe(bot2.instructions);
    expect(bot1.instructions).toContain("[INLINE SEMANTIC CARDS & MERMAID DIAGRAMS]");
    expect(bot1.instructions).toContain("IntelligentUI");
    expect(bot1.instructions).toContain("simple-intelligent-ui");
    expect(bot1.instructions).toContain("card_authoring_guide");
    expect(INLINE_CARDS_PROMPT_SECTION).toContain("<card");
    expect(INLINE_CARDS_PROMPT_SECTION).toContain("intelligentui");
    expect(INLINE_CARDS_PROMPT_SECTION).toContain("内置");
    expect(INLINE_CARDS_PROMPT_SECTION).toContain("ASCII");
    expect(work.instructions).not.toContain("[INLINE SEMANTIC CARDS & MERMAID DIAGRAMS]");
  });

  test("initializes open CardState records keyed by digest and projects compact history text", () => {
    const reply = [
      "请确认发布窗口：",
      "",
      '<card title="发布窗口" badge="待确认" tone="warning">',
      '<stat label="预计停机" value="12 分钟" tone="good" />',
      '<choice name="slot" label="时段" options="周六 02:00|周日 04:00" default="周六 02:00" required />',
      '<toggle name="notify" label="提前通知" checked />',
      '<button primary submit action="confirm">确认发布</button>',
      "</card>",
    ].join("\n");

    const records = initInlineCardRecords("msg_1", reply, "stop");
    expect(records).toBeDefined();
    const digests = Object.keys(records!);
    expect(digests.length).toBe(1);
    const rec = records![digests[0]!]!;
    expect(rec.status).toBe("open");
    expect(rec.version).toBe(0);
    expect(rec.source?.itemId).toBe("msg_1");
    expect(rec.source?.cardIndex).toBe(0);

    // Non-card text stays untouched; card replies project compact summary
    expect(projectAssistantContentForHistory("普通文本回复")).toBe("普通文本回复");
    const projected = projectAssistantContentForHistory(reply);
    expect(projected).toContain("发布窗口");
    expect(projected).not.toContain("<button");
  });

  test("supports silent draft persistence, version conflict 409, secret rejection, action submit freeze & auto-freeze on text reply", async () => {
    const dataDir = makeTempDir("pa-cards-e2e-");
    const cardReply = [
      "选一下你要的方案：",
      "",
      '<card title="方案选择">',
      '<choice name="plan" label="方案" options="快速版|完整版" default="快速版" required />',
      '<input name="note" label="备注" placeholder="可选" />',
      '<button primary submit action="pick">确认选择</button>',
      "</card>",
    ].join("\n");

    const secondCardReply = [
      "好的，那确认时间：",
      "",
      '<card title="时间确认">',
      '<choice name="when" options="今天|明天" />',
      "</card>",
    ].join("\n");

    const provider = new ScriptedProvider([cardReply, secondCardReply, "收到，按你的文字说明处理。"]);
    const cfg = loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {
      ASSISTANT_API_TOKEN: "cards-token",
    });
    const app = bootstrapAssistant(cfg, {
      provider,
      secretStore: new LocalFileSecretStore(dataDir),
      disableBackgroundTimers: true,
    });
    runningApps.push(app);
    const base = app.server!.url;
    const headers = { Authorization: "Bearer cards-token", "Content-Type": "application/json" };

    // 0. Check card_authoring_guide tool is registered
    const session = app.db.getOrCreatePrimaryBotSession();
    const guideRes = await app.toolGateway.invoke(
      "card_authoring_guide",
      { kind: "mermaid", locale: "zh" },
      {
        sessionId: session.id,
        messageId: "m_guide",
        channel: session.channel,
        contextDataClasses: ["public"],
        channelDataScope: "full_trust",
      },
    );
    expect(guideRes.execution.status).toBe("completed");
    expect(guideRes.outputText).toContain("Mermaid");

    // 1. Trigger first assistant turn with interactive <card>
    const h1 = app.runtime.sendMessage({ sessionId: session.id, content: "帮我出个方案选项" });
    const t1 = await h1.completion;
    const records1 = t1.assistantMessage.metadata.cardRecords as Record<string, {
      version: number;
      status: string;
      values?: Record<string, unknown>;
      actions?: Array<{ id: string; kind: string; label?: string }>;
    }>;
    const digest1 = Object.keys(records1)[0]!;
    const actionId1 = records1[digest1]!.actions?.[0]?.id ?? "";
    expect(records1[digest1]!.status).toBe("open");
    expect(actionId1).toBeTruthy();
    expect(provider.calls.length).toBe(1);
    expect(provider.calls[0]!.instructions).toContain("[INLINE SEMANTIC CARDS & MERMAID DIAGRAMS]");

    // 2. PATCH draft values silently (must NOT trigger model call)
    const draftRes = await fetch(
      `${base}/api/sessions/${encodeURIComponent(session.id)}/messages/${encodeURIComponent(t1.assistantMessage.id)}/cards/${encodeURIComponent(digest1)}/values`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ values: { plan: "完整版", note: "优先稳妥" }, version: 0 }),
      },
    );
    expect(draftRes.status).toBe(200);
    const draftJson = await draftRes.json() as { record: { version: number; values: Record<string, unknown> } };
    expect(draftJson.record.version).toBe(1);
    expect(draftJson.record.values.plan).toBe("完整版");
    expect(provider.calls.length).toBe(1); // Zero LLM wake!

    // 3. Stale version returns 409 with conflictRecord
    const conflictRes = await fetch(
      `${base}/api/sessions/${encodeURIComponent(session.id)}/messages/${encodeURIComponent(t1.assistantMessage.id)}/cards/${encodeURIComponent(digest1)}/values`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ values: { note: "stale" }, version: 0 }),
      },
    );
    expect(conflictRes.status).toBe(409);

    // 4. Secret value is rejected with 400
    const secretRes = await fetch(
      `${base}/api/sessions/${encodeURIComponent(session.id)}/messages/${encodeURIComponent(t1.assistantMessage.id)}/cards/${encodeURIComponent(digest1)}/values`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ values: { note: "sk-proj-1234567890abcdefghijklmnop" }, version: 1 }),
      },
    );
    expect(secretRes.status).toBe(400);

    // 5. POST card action submits, freezes card #1, and launches turn #2
    const actionRes = await fetch(
      `${base}/api/sessions/${encodeURIComponent(session.id)}/messages/${encodeURIComponent(t1.assistantMessage.id)}/cards/${encodeURIComponent(digest1)}/action`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: { tag: "button", value: { action: "pick" } },
          action_id: actionId1,
          button_text: "确认选择",
          form_value: { plan: "完整版", note: "优先稳妥" },
          version: 1,
        }),
      },
    );
    expect(actionRes.status).toBe(202);
    const actionJson = await actionRes.json() as { record: { status: string }; answerText: string };
    expect(actionJson.record.status).toBe("done");
    expect(actionJson.answerText).toContain("完整版");

    await app.runtime.waitForSessionIdle(session.id);
    expect(provider.calls.length).toBe(2);

    // 6. Second assistant turn created card #2; user sending a plain text reply auto-freezes card #2!
    const msgsAfter2 = app.db.listMessages(session.id);
    const secondAssistant = msgsAfter2.filter((m) => m.role === "assistant").at(-1)!;
    const records2 = secondAssistant.metadata.cardRecords as Record<string, { status: string }>;
    const digest2 = Object.keys(records2)[0]!;
    expect(records2[digest2]!.status).toBe("open");

    const h3 = app.runtime.sendMessage({ sessionId: session.id, content: "不用选了，改到下周" });
    await h3.completion;

    const reloadedSecond = app.db.getMessage(secondAssistant.id)!;
    const frozenRecords2 = reloadedSecond.metadata.cardRecords as Record<string, { status: string; feedback?: { unavailable?: string } }>;
    expect(frozenRecords2[digest2]!.status).toBe("done");
    expect(frozenRecords2[digest2]!.feedback?.unavailable).toBeTruthy();
  });
});
