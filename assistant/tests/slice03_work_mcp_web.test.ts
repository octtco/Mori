import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { createWebTools } from "../src/agent/tools/web_tools.ts";
import { WorkSessionManager } from "../src/agent/execution/work_sessions.ts";
import { BudgetLedger } from "../src/kernel/gateway.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { KernelGateway } from "../src/kernel/gateway.ts";
import { PermissionPolicyStore } from "../src/kernel/tool_gateway.ts";
import { SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { assertSafeExternalUrl } from "../src/kernel/tool_gateway.ts";
import { KernelToolGateway } from "../src/kernel/tool_gateway.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Slice 03: SSRF guard, Web reader, Two-tier MCP stdio client & Work Sessions", () => {
  test("SSRF guard blocks localhost, private ranges, cloud metadata, DNS rebinding & unsafe redirects", async () => {
    await expect(assertSafeExternalUrl("http://localhost:3789/api/status")).rejects.toThrow();
    await expect(assertSafeExternalUrl("http://127.0.0.1:8080/")).rejects.toThrow();
    await expect(assertSafeExternalUrl("http://169.254.169.254/latest/meta-data/")).rejects.toThrow();
    await expect(assertSafeExternalUrl("http://192.168.1.1/admin")).rejects.toThrow();
    await expect(assertSafeExternalUrl("http://[::ffff:127.0.0.1]/")).rejects.toThrow();
    await expect(assertSafeExternalUrl("file:///etc/passwd")).rejects.toThrow();

    // DNS rebinding check
    await expect(
      assertSafeExternalUrl("https://evil.example.com/", {
        resolveDns: async () => ["127.0.0.1"],
      })
    ).rejects.toThrow(/SSRF/);

    // Public IP passes & redirect to localhost is blocked
    const dataDir = makeTempDir("pa-web-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const toolGw = new KernelToolGateway(db, new PermissionPolicyStore(db), new SideEffectLedger(db));
    const fakeFetch: typeof fetch = (async (url) => {
      if (String(url).includes("redirect-evil")) {
        return new Response("", { status: 302, headers: { Location: "http://127.0.0.1:3789/secret" } });
      }
      return new Response("<html><head><title>Doc</title></head><body><script>evil()</script><p>Hello World</p></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }) as typeof fetch;

    for (const t of createWebTools({
      fetchImpl: fakeFetch,
      ssrfOptions: { resolveDns: async () => ["93.184.216.34"] },
    })) {
      toolGw.registerTool(t);
    }

    const sess = db.createSession({ kind: "bot", title: "web", dataClass: "public" });
    const ok = await toolGw.invoke(
      "web_fetch",
      { url: "https://example.com/article" },
      { sessionId: sess.id, channel: "web", contextDataClasses: ["public"] }
    );
    expect(ok.execution.status).toBe("completed");
    expect(ok.untrustedOutput).toBe(true);
    expect(ok.outputText).toContain("_untrusted_data");
    expect(ok.outputText).toContain("Hello World");
    expect(ok.outputText).not.toContain("evil()");

    const redir = await toolGw.invoke(
      "web_fetch",
      { url: "https://example.com/redirect-evil" },
      { sessionId: sess.id, channel: "web", contextDataClasses: ["public"] }
    );
    expect(redir.execution.status).toBe("failed");
    expect(redir.execution.errorText).toContain("Blocked SSRF");
    db.close();
  });

  test("WorkSessionManager runs neutral background work, saves versioned artifacts, and discloses side effects on cancel", async () => {
    const dataDir = makeTempDir("pa-work-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    const ledger = new SideEffectLedger(db);
    const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1 });
    const gateway = new KernelGateway({
      db,
      budget,
      provider: new MockModelProvider({ chunkDelayMs: 5 }),
      maxOutputTokensCap: 512,
    });
    const runtime = new AssistantRuntime({ db, gateway });
    const workMgr = new WorkSessionManager(db, ledger, runtime);

    const botSess = db.createSession({ kind: "bot", title: "主对话" });
    const { workSession, completion } = workMgr.spawnWorkSession({
      parentSessionId: botSess.id,
      title: "竞品调研",
      goal: "整理核心方案要点",
    });

    await completion;
    await workMgr.flushPendingDeliveries();
    const detail = workMgr.getWorkSessionDetail(workSession.id);
    expect(detail.session.status).toBe("completed");
    expect(detail.artifacts.length).toBe(1);
    expect(detail.factCard.artifacts?.length).toBe(1);

    // Cancel on a session with an already-completed side effect MUST disclose it honestly
    const work2 = db.createSession({ kind: "work", title: "发通知任务" });
    ledger.createExecution({
      sessionId: work2.id,
      toolName: "reminder_agent_inbox",
      args: { action: "add", title: "test" },
      argsHash: "abc",
      permissionMode: "scoped",
      status: "completed",
      sideEffect: true,
      dataClass: "personal",
    });

    const cancelRes = workMgr.controlWorkSession(work2.id, "cancel");
    expect(cancelRes.session.status).toBe("cancelled");
    expect(cancelRes.disclosedSideEffects.length).toBe(1);
    expect(cancelRes.effectTiming).toContain("外部副作用");
    db.close();
  });
});
