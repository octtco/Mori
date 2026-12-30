import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWebTools } from "../src/agent/tools/web_tools.ts";
import { loadConfig } from "../src/main.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { PermissionPolicyStore } from "../src/kernel/tool_gateway.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { KernelToolGateway } from "../src/kernel/tool_gateway.ts";
import { bootstrapAssistant } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function setupApp(replyFn: (req: ModelProviderRequest) => string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pa-overhaul-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const requests: ModelProviderRequest[] = [];
  const provider: ModelProvider = {
    name: "capture",
    model: "test",
    isMock: true,
    async *stream(req) {
      requests.push(req);
      yield {
        type: "completed",
        text: replyFn(req),
        usage: { inputTokens: 40, cachedTokens: 10, outputTokens: 12, estimatedCostUsd: 0 },
      };
    },
  };
  const app = bootstrapAssistant(
    {
      ...loadConfig([], {}),
      dataDir: path.join(root, "data"),
      migrationsDir: MIGRATIONS_DIR,
      host: "127.0.0.1",
      port: 0,
      providerMode: "mock",
    },
    {
      provider,
      disableBackgroundTimers: true,
      env: { ASSISTANT_PIM_BACKEND: "memory" },
      secretStore: { kind: "local_file", get: () => null, set: () => {}, delete: () => {} },
    }
  );
  cleanups.push(app.shutdown);
  return { app, root, requests };
}

describe("Core flows: Side Chat anchor & auto-distill, Worker clarification & Inbox resume, Web tools", () => {
  test("Side Chat injects anchor message & auto-distills; Worker resumes on clarification & Inbox approval", async () => {
    const { app, requests } = setupApp((req) => {
      if (req.messages.at(-1)?.content.includes("旁聊记录提炼")) {
        return "自动总结结论：采用渐进式迁移方案，优先替换核心表单。";
      }
      return "已收到处理";
    });

    const primary = app.db.getOrCreatePrimaryBotSession();
    const anchor = app.db.insertMessage({ sessionId: primary.id, role: "user", content: "我们把认证模块拆出来吧", status: "committed" });
    const side = app.sideChats.createSideChat({ parentSessionId: primary.id, anchorMessageId: anchor.id, topic: "认证拆分" });
    await app.runtime.sendMessage({ sessionId: side.sessionId, content: "具体怎么拆？" }).completion;
    const sideUserItem = requests.at(-1)?.messages.at(-1)?.content ?? "";
    expect(sideUserItem).toContain("[SIDE CHAT ANCHOR]");
    expect(sideUserItem).toContain("我们把认证模块拆出来吧");

    const distilled = await app.sideChats.distillSideChatAuto(side.sessionId, { toMemory: true });
    expect(distilled.status).toBe("distilled");
    expect(distilled.distilledSummary).toContain("采用渐进式迁移方案");

    const { workSession, completion } = app.workSessions.spawnWorkSession({
      parentSessionId: primary.id,
      title: "缓存重构",
      goal: "检查缓存前缀漂移",
      fromCompanionTool: true,
    });
    await completion;

    app.db.updateSessionStatus(workSession.id, "active");
    const clar = app.workSessions.requestClarification(workSession.id, {
      question: "要保留旧接口兼容吗？",
      objective: false,
      reversible: false,
    });
    expect(clar.status).toBe("paused");
    expect(app.db.getSession(workSession.id)?.status).toBe("paused");

    const replyTurn = await app.runtime.sendMessage({ sessionId: primary.id, content: "缓存重构：需要保留旧接口兼容" }).completion;
    expect(replyTurn.error).toBeUndefined();
    expect(requests.at(-1)?.messages.at(-1)?.content ?? "").toContain("CLARIFICATION TARGET MATCHED");
    // UX4: Natural-language prefix highlights target for Companion without blind regex auto-resume; explicit control API resumes deterministically.
    const resumeRes = await fetch(`${app.server.url}/api/work/${workSession.id}/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "resume",
        note: "需要保留旧接口兼容",
        expectedTaskRevision: app.db.getSession(workSession.id)?.taskRevision ?? 1,
      }),
    });
    expect(resumeRes.status).toBe(200);
    await app.runtime.waitForSessionIdle(workSession.id);
    expect(app.db.getSession(workSession.id)?.status).not.toBe("paused");

    app.toolGateway.policy.setRule(app.toolGateway.getDescriptor("calendar_create_event")!, { mode: "single_approval", enabled: true });
    const queued = await app.toolGateway.invoke(
      "calendar_create_event",
      { calendarName: "Work", title: "架构评审", startIso: "2026-12-09T10:00:00+08:00", endIso: "2026-12-09T11:00:00+08:00" },
      { sessionId: workSession.id, channel: "work", contextDataClasses: ["personal"] }
    );
    expect(queued.approval).toBeTruthy();
    const approveRes = await fetch(`${app.server.url}/api/inbox/${queued.approval!.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ continueInChat: true }),
    });
    const approveJson = (await approveRes.json()) as { resumedWork?: boolean; continuedSessionId?: string };
    expect(approveRes.status).toBe(200);
    expect(approveJson.resumedWork).toBe(true);
    expect(approveJson.continuedSessionId).toBe(workSession.id);
    await app.runtime.waitForSessionIdle(workSession.id);
  });

  test("web_search extracts real DuckDuckGo snippets and web_fetch distillation drops redundant raw text", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-web-fix-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new KernelDatabase({ dataDir: dir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());
    const gw = new KernelToolGateway(db, new PermissionPolicyStore(db), new SideEffectLedger(db));
    const ddgHtml = `
      <div class="result">
        <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpost">Example Title</a>
        <a class="result__snippet">This is the real search snippet describing the benchmark results.</a>
      </div>`;
    const articleHtml = `<html><head><title>Long Article</title></head><body><p>${"Detail sentence. ".repeat(300)}</p></body></html>`;
    const tools = createWebTools({
      fetchImpl: (async (url: string | URL | Request) =>
        new Response(String(url).includes("duckduckgo") ? ddgHtml : articleHtml, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        })) as unknown as typeof fetch,
      ssrfOptions: { resolveDns: async () => ["93.184.216.34"] },
      distillWithUtility: async () => "Concise distilled summary: key result is 42%.",
    });
    for (const t of tools) gw.registerTool(t);
    const sess = db.createSession({ kind: "bot", dataClass: "public" });

    const search = await gw.invoke("web_search", { query: "benchmark" }, { sessionId: sess.id, channel: "web", contextDataClasses: ["public"] });
    expect(search.outputText).toContain("This is the real search snippet describing the benchmark results.");

    const fetched = await gw.invoke("web_fetch", { url: "https://example.com/post" }, { sessionId: sess.id, channel: "web", contextDataClasses: ["public"] });
    const payload = JSON.parse(fetched.outputText).data;
    expect(payload.distilled).toBe(true);
    expect(payload.summary).toContain("key result is 42%");
    expect(payload.text).toBeUndefined();
    expect(payload.textPreview.length).toBeLessThanOrEqual(600);
  });
});
