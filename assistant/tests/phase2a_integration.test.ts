import { completedReview } from "./fixtures/evolution_review.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildStaticInstructions,
  collectDynamicTurnContext,
  createDreamNoticeContextContributor,
  formatDreamNoticeBlock,
  PRIVATE_SCOPE_TOOLS,
  toolAllowedInSession,
} from "../src/agent/core/context_builder.ts";
import { AssistantRuntime } from "../src/agent/core/turn_loop.ts";
import { IdentityStore } from "../src/agent/identity/identity_store.ts";
import { InMemoryPimBackend } from "../src/agent/tools/macos_pim.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import { KernelToolGateway, PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import { type BootstrappedAssistant, bootstrapAssistant, loadConfig } from "../src/main.ts";
import type { ModelProvider, ModelProviderRequest, ModelStreamChunk } from "../src/types.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../migrations");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeCaptureProvider(requests: ModelProviderRequest[], reply = "ok"): ModelProvider {
  return {
    name: "mock-capture",
    model: "mock-p2a-1",
    isMock: true,
    async *stream(request: ModelProviderRequest): AsyncGenerator<ModelStreamChunk, void, unknown> {
      requests.push(request);
      yield {
        type: "completed",
        text: reply,
        usage: { inputTokens: 20, cachedTokens: 10, outputTokens: 5, estimatedCostUsd: 0 },
      };
    },
  };
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Alcor Test",
      GIT_AUTHOR_EMAIL: "test@alcor.local",
      GIT_COMMITTER_NAME: "Alcor Test",
      GIT_COMMITTER_EMAIL: "test@alcor.local",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function createTempGitRepo(): string {
  const repoDir = makeTempDir("pa-p2a-repo-");
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Alcor Test"]);
  runGit(repoDir, ["config", "user.email", "test@alcor.local"]);
  fs.mkdirSync(path.join(repoDir, "assistant", "src", "agent"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "assistant", "src", "kernel"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "assistant", "src", "agent", "placeholder.ts"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "assistant", "src", "kernel", "db.ts"), "// kernel immutable\n", "utf8");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "initial commit"]);
  return repoDir;
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${route}`, init);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function createBootstrappedApp(opts: {
  provider?: ModelProvider;
  repoRoot?: string;
  withHttpServer?: boolean;
  verifyOk?: boolean;
  verifyOutput?: string;
} = {}): BootstrappedAssistant<any> {
  const dataDir = makeTempDir("pa-p2a-app-");
  const config = {
    ...loadConfig(["--data-dir", dataDir, "--port", "0", "--provider", "mock"], {}),
    migrationsDir: MIGRATIONS_DIR,
  };
  const baseOverrides = {
    provider: opts.provider,
    pimBackend: new InMemoryPimBackend(),
    secretStore: new LocalFileSecretStore(dataDir),
    disableBackgroundTimers: true,
    repoRoot: opts.repoRoot,
    dreamingGitDiffRunner: () => ({ headSha: "1111111111111111111111111111111111111111", diffStat: " 1 file changed" }),
    selfEvolutionVerifyRunner: async () => ({
      ok: opts.verifyOk !== false,
      exitCode: opts.verifyOk !== false ? 0 : 1,
      output: opts.verifyOutput ?? (opts.verifyOk !== false ? "ALL VERIFY GATES PASSED" : "verify failed"),
      durationMs: 12,
    }),
  };
  const app = opts.withHttpServer
    ? bootstrapAssistant(config, { ...baseOverrides, disableHttpServer: false })
    : bootstrapAssistant(config, { ...baseOverrides, disableHttpServer: true });
  cleanups.push(async () => {
    await app.shutdownGracefully(1000);
  });
  return app;
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 2A — Context Builder Dynamic Tail Dream Notices", () => {
  test("formatDreamNoticeBlock formats deduplicated bullet lines, strips secrets, and omits when empty", () => {
    expect(formatDreamNoticeBlock(null)).toBeNull();
    expect(formatDreamNoticeBlock([])).toBeNull();
    expect(formatDreamNoticeBlock(["   ", "\n"])).toBeNull();

    const formatted = formatDreamNoticeBlock([
      "Dreaming promoted 2 preferences and detected codex version change",
      "- Dreaming promoted 2 preferences and detected codex version change",
      "Self-evolution applied fix evo_123\nwith extra line",
      "Leaked key sk-proj-1234567890abcdefghijklmnop should never enter prompt",
    ]);
    expect(formatted).toBe(
      [
        "[BACKGROUND MEMORY & DREAM UPDATES]",
        "- Dreaming promoted 2 preferences and detected codex version change",
        "- Self-evolution applied fix evo_123 with extra line",
        "[/BACKGROUND MEMORY & DREAM UPDATES]",
      ].join("\n"),
    );
  });

  test("collectDynamicTurnContext injects dream notices ONLY for primary non-side-chat bot sessions outside public_only without consuming on blocked turns", () => {
    const dataDir = makeTempDir("pa-p2a-ctx-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());

    const botSession = db.getOrCreatePrimaryBotSession();
    const sideChatSession = db.createSession({ kind: "bot", channel: "web_sidechat", title: "Private Side Chat" });
    const secondaryBotSession = db.createSession({ kind: "bot", channel: "native", title: "Secondary Bot Chat" });
    const restrictedBotSession = db.createSession({ kind: "bot", channel: "native", title: "Restricted Bot", dataClass: "restricted" });
    const workSession = db.createSession({ kind: "work", title: "Background work" });
    const botMsg = db.insertMessage({ sessionId: botSession.id, role: "user", content: "早安", dataClass: "personal" });
    const sideMsg = db.insertMessage({ sessionId: sideChatSession.id, role: "user", content: "私密提问", dataClass: "personal" });
    const secMsg = db.insertMessage({ sessionId: secondaryBotSession.id, role: "user", content: "次级提问", dataClass: "personal" });
    const resMsg = db.insertMessage({ sessionId: restrictedBotSession.id, role: "user", content: "受限提问", dataClass: "restricted" });
    const workMsg = db.insertMessage({ sessionId: workSession.id, role: "user", content: "执行任务", dataClass: "personal" });

    let consumeCalls = 0;
    const consume = (_sessionId: string) => {
      consumeCalls += 1;
      return ["Nightly dreaming promoted 1 preference"];
    };

    const pubRes = collectDynamicTurnContext({
      db,
      session: botSession,
      userMessage: botMsg,
      scope: "public_only",
      consumeDreamNotices: consume,
      contextContributors: [],
    });
    expect(consumeCalls).toBe(0);
    expect(pubRes.blocks).toEqual([]);

    const workRes = collectDynamicTurnContext({
      db,
      session: workSession,
      userMessage: workMsg,
      scope: "full_trust",
      consumeDreamNotices: consume,
      contextContributors: [],
    });
    expect(consumeCalls).toBe(0);
    expect(workRes.blocks).toEqual([]);

    // P1-3: A06 private side chats, secondary non-primary bot sessions, and restricted sessions MUST NOT receive or consume global dream notices.
    const sideRes = collectDynamicTurnContext({
      db,
      session: sideChatSession,
      userMessage: sideMsg,
      scope: "full_trust",
      consumeDreamNotices: consume,
      contextContributors: [],
    });
    expect(consumeCalls).toBe(0);
    expect(sideRes.blocks.join("\n")).not.toContain("[BACKGROUND MEMORY & DREAM UPDATES]");

    const secRes = collectDynamicTurnContext({
      db,
      session: secondaryBotSession,
      userMessage: secMsg,
      scope: "full_trust",
      consumeDreamNotices: consume,
      contextContributors: [],
    });
    expect(consumeCalls).toBe(0);
    expect(secRes.blocks).toEqual([]);

    const restrictedRes = collectDynamicTurnContext({
      db,
      session: restrictedBotSession,
      userMessage: resMsg,
      scope: "full_trust",
      consumeDreamNotices: consume,
      contextContributors: [],
    });
    expect(consumeCalls).toBe(0);
    expect(restrictedRes.blocks).toEqual([]);

    const botRes = collectDynamicTurnContext({
      db,
      session: botSession,
      userMessage: botMsg,
      scope: "full_trust",
      consumeDreamNotices: consume,
      contextContributors: [],
    });
    expect(consumeCalls).toBe(1);
    expect(botRes.blocks).toHaveLength(1);
    expect(botRes.blocks[0]).toContain("[BACKGROUND MEMORY & DREAM UPDATES]");
    expect(botRes.blocks[0]).toContain("- Nightly dreaming promoted 1 preference");
    expect(botRes.blocks[0]).toContain("[/BACKGROUND MEMORY & DREAM UPDATES]");
    expect(botRes.dynamicBlocks.some((b) => b.name === "dream_notices" && b.included)).toBe(true);
  });

  test("createDreamNoticeContextContributor preserves static System Prompt prefix hash, consumes once on primary bot, and blocks A06 web_sidechat & non-primary bots", async () => {
    const dataDir = makeTempDir("pa-p2a-cache-");
    const db = new KernelDatabase({ dataDir, migrationsDir: MIGRATIONS_DIR });
    cleanups.push(() => db.close());

    const requests: ModelProviderRequest[] = [];
    const provider = makeCaptureProvider(requests, "收到");
    const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 1, researchDailyLimitUsd: 1 });
    const gateway = new KernelGateway({ db, budget, provider, maxOutputTokensCap: 2048 });
    const sideEffects = new SideEffectLedger(db);
    const toolGateway = new KernelToolGateway(db, new PermissionPolicyStore(db), sideEffects);
    const identity = new IdentityStore(db, sideEffects);

    const consumedBySession = new Set<string>();
    const consumeCalledFor: string[] = [];
    const fakeDreamingSource = {
      consumePendingTailNotices(sessionId: string): string[] {
        consumeCalledFor.push(sessionId);
        if (consumedBySession.has(sessionId)) return [];
        consumedBySession.add(sessionId);
        return ["Dreaming run drm_01 consolidated 2 preference candidates"];
      },
    };

    const runtime = new AssistantRuntime({
      db,
      gateway,
      identityStore: identity,
      toolGateway,
      contextContributors: [createDreamNoticeContextContributor(fakeDreamingSource, { db })],
    });
    const primarySession = db.getOrCreatePrimaryBotSession();
    const sideChatSession = db.createSession({ kind: "bot", channel: "web_sidechat", title: "A06 Private Side Chat" });
    const secondaryBot = db.createSession({ kind: "bot", title: "Second Bot Chat" });

    const baselineInstructions = buildStaticInstructions({
      identityStore: identity,
      dataDir,
      sessionKind: "bot",
      scope: "full_trust",
    }).instructions;
    const baselineHash = sha256(baselineInstructions);

    // Send a turn in A06 private side chat FIRST: must NOT see or consume global notices!
    await runtime.sendMessage({ sessionId: sideChatSession.id, content: "私密旁聊问题", userAuthored: true }).completion;
    // Send a turn in non-primary secondary bot chat: must NOT see or consume global notices!
    await runtime.sendMessage({ sessionId: secondaryBot.id, content: "另一会话", userAuthored: true }).completion;
    // Send two turns in primary bot session: turn 1 receives notice, turn 2 does not!
    await runtime.sendMessage({ sessionId: primarySession.id, content: "你好", userAuthored: true }).completion;
    await runtime.sendMessage({ sessionId: primarySession.id, content: "继续", userAuthored: true }).completion;

    expect(requests).toHaveLength(4);
    for (const req of requests) {
      expect(sha256(req.instructions)).toBe(baselineHash);
      expect(req.instructions).not.toContain("[BACKGROUND MEMORY & DREAM UPDATES]");
    }

    // Side chat and secondary bot NEVER received global dream notices AND never invoked consumePendingTailNotices.
    expect(requests[0]!.messages.at(-1)!.content).not.toContain("[BACKGROUND MEMORY & DREAM UPDATES]");
    expect(requests[1]!.messages.at(-1)!.content).not.toContain("[BACKGROUND MEMORY & DREAM UPDATES]");
    expect(consumeCalledFor).not.toContain(sideChatSession.id);
    expect(consumeCalledFor).not.toContain(secondaryBot.id);

    // Primary bot receives notice once on turn 1, omitted on turn 2.
    const turn1UserMsg = requests[2]!.messages.at(-1)!.content;
    expect(turn1UserMsg).toContain("[TURN CONTEXT");
    expect(turn1UserMsg).toContain(
      "[BACKGROUND MEMORY & DREAM UPDATES]\n- Dreaming run drm_01 consolidated 2 preference candidates\n[/BACKGROUND MEMORY & DREAM UPDATES]",
    );
    expect(requests[3]!.messages.at(-1)!.content).not.toContain("[BACKGROUND MEMORY & DREAM UPDATES]");
  });

  test("tool gating isolates work_distill and self_evolution_manage from public_only and keeps self_evolution_manage companion-only", () => {
    expect(PRIVATE_SCOPE_TOOLS.has("work_distill")).toBe(true);
    expect(PRIVATE_SCOPE_TOOLS.has("self_evolution_manage")).toBe(true);
    expect(toolAllowedInSession("work_distill", "bot")).toBe(true);
    expect(toolAllowedInSession("self_evolution_manage", "bot")).toBe(true);
    expect(toolAllowedInSession("self_evolution_manage", "work")).toBe(false);
  });
});

describe("Phase 2A — End-to-End REST Control Plane, Tool Wiring & Daily Maintenance", () => {
  test("Dreaming REST endpoints validate inputs, run consolidation, serve reports, and emit cache-safe tail notices", async () => {
    const requests: ModelProviderRequest[] = [];
    const app = createBootstrappedApp({ provider: makeCaptureProvider(requests, "已了解"), withHttpServer: true });
    const baseUrl = app.server.url;

    // Initial status
    const st0 = await apiJson<any>(baseUrl, "GET", "/api/dreaming/status");
    expect(st0.status).toBe(200);
    expect(st0.data.enabled).toBe(true);
    expect(st0.data.lastRunAt).toBeNull();
    expect(st0.data.pendingNoticeCount).toBe(0);

    // Input validation
    expect((await apiJson(baseUrl, "POST", "/api/dreaming/run", { force: "yes" })).status).toBe(400);
    expect((await apiJson(baseUrl, "POST", "/api/dreaming/run", { windowHours: 500 })).status).toBe(400);
    expect((await apiJson(baseUrl, "POST", "/api/dreaming/run", "[]")).status).toBe(400);
    expect((await apiJson(baseUrl, "GET", "/api/dreaming/reports?limit=0")).status).toBe(400);
    expect((await apiJson(baseUrl, "GET", "/api/dreaming/reports?limit=abc")).status).toBe(400);
    expect((await apiJson(baseUrl, "GET", "/api/dreaming/reports/dream_missing_123")).status).toBe(404);

    // Seed promotable user preference candidate with 2 independent user observations
    app.cognitiveIndex.upsertCandidateAndSync({
      scope: { domain: "沟通" },
      visibility: { kind: "global" },
      title: "先给结论再展开",
      body: "复盘和汇报先给出核心结论。",
      evidence: { sourceRef: "message:p2a_m1", occurredAt: "2026-12-19T08:00:00.000Z", origin: "user", role: "support" },
    });
    app.cognitiveIndex.upsertCandidateAndSync({
      scope: { domain: "沟通" },
      visibility: { kind: "global" },
      title: "先给结论再展开",
      body: "长内容先把关键结论列在前面。",
      evidence: { sourceRef: "message:p2a_m2", occurredAt: "2026-12-20T08:00:00.000Z", origin: "user", role: "support" },
    });

    // Trigger dreaming run
    const runRes = await apiJson<any>(baseUrl, "POST", "/api/dreaming/run", { force: true, windowHours: 24 });
    expect(runRes.status).toBe(200);
    expect(runRes.data.ran).toBe(true);
    expect(runRes.data.report.promotedPreferences).toHaveLength(1);
    expect(runRes.data.report.oneLineNotice).toBeTruthy();

    const runId = runRes.data.report.runId as string;
    const reportsRes = await apiJson<any>(baseUrl, "GET", "/api/dreaming/reports?limit=5");
    expect(reportsRes.status).toBe(200);
    expect(reportsRes.data.reports.some((r: any) => r.runId === runId)).toBe(true);

    const detailRes = await apiJson<any>(baseUrl, "GET", `/api/dreaming/reports/${encodeURIComponent(runId)}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.data.report.runId).toBe(runId);

    // Second non-forced run immediately hits cooldown
    const skipRes = await apiJson<any>(baseUrl, "POST", "/api/dreaming/run", {});
    expect(skipRes.status).toBe(200);
    expect(skipRes.data.ran).toBe(false);
    expect(skipRes.data.skippedReason).toBe("cooldown");

    // P1-3: A newly created A06 private web_sidechat MUST NEVER receive global Dreaming/Evolution tail notices!
    const main = app.db.getOrCreatePrimaryBotSession();
    app.dreamingService.enqueueTailNotice({
      id: "evo_side_isolation_canary",
      source: "evolution",
      text: "EVO_TAIL_CANARY_NEVER_IN_SIDECHAT",
    });
    const sideChat = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "私密旁聊隔离验证" });
    await app.runtime.sendMessage({ sessionId: sideChat.sessionId, content: "旁聊首条消息", userAuthored: true }).completion;
    expect(requests).toHaveLength(1);
    expect(requests[0]!.messages.at(-1)!.content).not.toContain("[BACKGROUND MEMORY & DREAM UPDATES]");
    expect(requests[0]!.messages.at(-1)!.content).not.toContain(runRes.data.report.oneLineNotice as string);
    expect(requests[0]!.messages.at(-1)!.content).not.toContain("EVO_TAIL_CANARY_NEVER_IN_SIDECHAT");

    // Verify wired Companion primary session STILL consumes the dreaming + evolution notices ONCE without changing static instructions hash
    await app.runtime.sendMessage({ sessionId: main.id, content: "今天有什么更新？", userAuthored: true }).completion;
    await app.runtime.sendMessage({ sessionId: main.id, content: "还有吗？", userAuthored: true }).completion;
    expect(requests).toHaveLength(3);
    expect(sha256(requests[1]!.instructions)).toBe(sha256(requests[2]!.instructions));
    expect(requests[1]!.instructions).not.toContain("[BACKGROUND MEMORY & DREAM UPDATES]");
    expect(requests[1]!.messages.at(-1)!.content).toContain("[BACKGROUND MEMORY & DREAM UPDATES]");
    expect(requests[1]!.messages.at(-1)!.content).toContain("EVO_TAIL_CANARY_NEVER_IN_SIDECHAT");
    expect(requests[2]!.messages.at(-1)!.content).not.toContain("[BACKGROUND MEMORY & DREAM UPDATES]");
  });

  test("POST /api/work/distill enforces A06/V05 guards & redacts secrets, and work_distill tool is auto-allowed read-only", async () => {
    const app = createBootstrappedApp({ withHttpServer: true });
    const baseUrl = app.server.url;
    const main = app.db.getOrCreatePrimaryBotSession();

    // Input validation & secret rejection
    expect((await apiJson(baseUrl, "POST", "/api/work/distill", { sinceHours: "bad" })).status).toBe(400);
    expect((await apiJson(baseUrl, "POST", "/api/work/distill", { allowRestricted: "true" })).status).toBe(400);
    const secretFocus = await apiJson<any>(baseUrl, "POST", "/api/work/distill", {
      focusQuestion: "Use sk-proj-1234567890abcdefghijklmnop to check auth",
    });
    expect(secretFocus.status).toBe(400);
    expect(JSON.stringify(secretFocus.data)).not.toContain("sk-proj-1234567890abcdefghijklmnop");

    // Create a completed main-chat work session with artifact & secret that must be redacted
    const mainWork = app.db.createSession({
      kind: "work",
      title: "Refactor routing",
      parentSessionId: main.id,
      dataClass: "personal",
      taskSpecJson: JSON.stringify({
        goal: "Add rate limit middleware and tests",
        parentSessionId: main.id,
        changedFiles: ["assistant/src/agent/server/routes.ts"],
        diffSummary: "1 file changed, 20 insertions(+)",
      }),
    });
    app.db.updateSessionStatus(mainWork.id, "completed");
    app.workSessions.saveArtifact({
      sessionId: mainWork.id,
      title: "Implementation Summary",
      kind: "markdown",
      content: "## Rate Limiter Design\nSwitched to token bucket.\nDebug key sk-proj-9999999999abcdefghijkl should be redacted.",
    });

    const okDistill = await apiJson<any>(baseUrl, "POST", "/api/work/distill", {
      workSessionId: mainWork.id,
      callerSessionId: main.id,
      focusQuestion: "关键设计决策是什么？",
    });
    expect(okDistill.status).toBe(200);
    expect(okDistill.data.changedFiles).toContain("assistant/src/agent/server/routes.ts");
    expect(okDistill.data.markdown).not.toContain("sk-proj-9999999999abcdefghijkl");
    expect(okDistill.data.evidenceRefs.length).toBeGreaterThan(0);

    // A06: Side-chat work session blocked from main chat AND from unattributed REST call, allowed from owning side chat
    const sideChat = app.sideChats.createSideChat({ parentSessionId: main.id, topic: "Secret Research" });
    const sideWork = app.db.createSession({
      kind: "work",
      title: "Side chat work",
      parentSessionId: sideChat.sessionId,
      dataClass: "personal",
      taskSpecJson: JSON.stringify({ goal: "Private side chat exploration", parentSessionId: sideChat.sessionId }),
    });
    app.db.updateSessionStatus(sideWork.id, "completed");

    const crossMain = await apiJson<any>(baseUrl, "POST", "/api/work/distill", {
      workSessionId: sideWork.id,
      callerSessionId: main.id,
    });
    expect(crossMain.status).toBe(403);
    expect(crossMain.data.code).toBe("A06_VISIBILITY_DENIED");

    const unattributed = await apiJson<any>(baseUrl, "POST", "/api/work/distill", {
      workSessionId: sideWork.id,
    });
    expect(unattributed.status).toBe(403);
    expect(unattributed.data.code).toBe("A06_VISIBILITY_DENIED");

    const ownerAllowed = await apiJson<any>(baseUrl, "POST", "/api/work/distill", {
      workSessionId: sideWork.id,
      callerSessionId: sideChat.sessionId,
    });
    expect(ownerAllowed.status).toBe(200);

    // V05: Restricted work session blocked without allowRestricted: true
    const restrictedWork = app.db.createSession({
      kind: "work",
      title: "Restricted tax work",
      parentSessionId: main.id,
      dataClass: "restricted",
      taskSpecJson: JSON.stringify({ goal: "Analyze private medical/tax files", parentSessionId: main.id }),
    });
    app.db.updateSessionStatus(restrictedWork.id, "completed");

    const blockedRestricted = await apiJson<any>(baseUrl, "POST", "/api/work/distill", {
      workSessionId: restrictedWork.id,
      callerSessionId: main.id,
    });
    expect(blockedRestricted.status).toBe(403);
    expect(blockedRestricted.data.code).toBe("V05_RESTRICTED_DENIED");

    const allowedRestricted = await apiJson<any>(baseUrl, "POST", "/api/work/distill", {
      workSessionId: restrictedWork.id,
      callerSessionId: main.id,
      allowRestricted: true,
    });
    expect(allowedRestricted.status).toBe(200);

    // ToolGateway registration & read-only auto_allow check
    const desc = app.toolGateway.getDescriptor("work_distill");
    expect(desc).toBeTruthy();
    expect(desc?.defaultPermission).toBe("auto_allow");
    expect(desc?.sideEffect).toBe(false);

    const toolRes = await app.toolGateway.invoke(
      "work_distill",
      { workSessionId: mainWork.id },
      {
        sessionId: main.id,
        channel: main.channel,
        contextDataClasses: ["personal"],
        channelDataScope: "full_trust",
      },
    );
    expect(toolRes.execution.status).toBe("completed");
    expect(toolRes.approval).toBeUndefined();
    expect(toolRes.outputText).toContain("Refactor routing");
  });

  test("Self-Evolution REST lifecycle, approval gating, Inbox reject sync, onProposalApplied tail notice & tool safety", async () => {
    const repoRoot = createTempGitRepo();
    const requests: ModelProviderRequest[] = [];
    const app = createBootstrappedApp({
      provider: makeCaptureProvider(requests, "已收到演进通知"),
      repoRoot,
      withHttpServer: true,
      verifyOutput: "ALL VERIFY GATES PASSED\nLEAKED_KEY=sk-proj-restverifycanary12345678",
    });
    const baseUrl = app.server.url;
    const main = app.db.getOrCreatePrimaryBotSession();

    // Validation & red-line rejection
    expect((await apiJson(baseUrl, "GET", "/api/evolution/proposals?status=invalid_status")).status).toBe(400);
    expect((await apiJson(baseUrl, "GET", "/api/evolution/proposals/evo_missing_001")).status).toBe(404);
    expect((await apiJson(baseUrl, "POST", "/api/evolution/proposals", { title: "No evidence", summary: "s", rationale: "r", evidenceRefs: [] })).status).toBe(400);
    expect(
      (
        await apiJson(baseUrl, "POST", "/api/evolution/proposals", {
          title: "Touch kernel",
          summary: "forbidden",
          rationale: "test fence",
          evidenceRefs: ["trace:t1"],
          targetFiles: ["assistant/src/kernel/db.ts"],
        })
      ).status,
    ).toBe(400);

    // Secret in proposal payload blocked without echoing secret
    const secretProp = await apiJson<any>(baseUrl, "POST", "/api/evolution/proposals", {
      title: "Secret leak test",
      summary: "key sk-proj-8888888888abcdefghijkl",
      rationale: "should block",
      evidenceRefs: ["trace:t2"],
    });
    expect(secretProp.status).toBe(400);
    expect(JSON.stringify(secretProp.data)).not.toContain("sk-proj-8888888888abcdefghijkl");

    // 1. Happy path: create -> prepare-worktree -> commit safe change -> verify -> review -> request-approval -> approve -> apply
    const created = await apiJson<any>(baseUrl, "POST", "/api/evolution/proposals", {
      title: "Add safe helper in agent layer",
      summary: "Introduces helper module under assistant/src/agent/",
      rationale: "Backed by trace error cluster tr_p2a_1",
      category: "agent_code_fix",
      evidenceRefs: ["trace:tr_p2a_1"],
      implementerAgentId: "claude_code",
      targetFiles: ["assistant/src/agent/p2a_helper.ts"],
      sessionId: main.id,
    });
    expect(created.status).toBe(201);
    const propId = created.data.proposal.id as string;

    const listRes = await apiJson<any>(baseUrl, "GET", "/api/evolution/proposals?status=draft");
    expect(listRes.status).toBe(200);
    expect(listRes.data.proposals.some((p: any) => p.id === propId)).toBe(true);

    const prep = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(propId)}/prepare-worktree`);
    expect(prep.status).toBe(200);
    expect(prep.data.proposal.status).toBe("implementing");
    const wtPath = prep.data.proposal.worktreePath as string;
    expect(fs.existsSync(wtPath)).toBe(true);

    // Commit safe file inside worktree
    fs.writeFileSync(path.join(wtPath, "assistant", "src", "agent", "p2a_helper.ts"), "export const p2aApplied = true;\n", "utf8");
    runGit(wtPath, ["add", "assistant/src/agent/p2a_helper.ts"]);
    runGit(wtPath, ["commit", "-m", "feat(agent): add p2a helper"]);

    const verified = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(propId)}/verify`);
    expect(verified.status).toBe(200);
    expect(verified.data.proposal.status).toBe("reviewing");
    expect(verified.data.proposal.verifyPassed).toBe(true);
    // P1-1: Verify output returned over REST API is redacted!
    expect(verified.data.proposal.verifySummary.outputPreview).not.toContain("sk-proj-restverifycanary12345678");
    expect(verified.data.proposal.verifySummary.outputPreview).toContain("[REDACTED:API_KEY]");

    // Same-agent self-review blocked
    const selfRev = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(propId)}/review`, {
      reviewerAgentId: "claude_code",
      verdict: "approved",
      summary: "LGTM self",
    });
    expect(selfRev.status).toBe(400);

    // P1-2: Passing allowSameAgentFallback on REST review endpoint is strictly rejected with 400!
    const fallbackRev = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(propId)}/review`, {
      reviewerAgentId: "claude_code",
      verdict: "approved",
      summary: "Attempt self-review via REST fallback",
      allowSameAgentFallback: true,
    });
    expect(fallbackRev.status).toBe(400);
    expect(JSON.stringify(fallbackRev.data)).toMatch(/allowSameAgentFallback/i);

    // P1-2: Creating a proposal without implementerAgentId via REST cannot verify or advance to review/approval!
    const noImplCreated = await apiJson<any>(baseUrl, "POST", "/api/evolution/proposals", {
      title: "Omitted implementer REST test",
      summary: "Missing implementerAgentId",
      rationale: "Ensure REST cannot bypass cross-review",
      evidenceRefs: ["trace:p1_2_rest"],
      sessionId: main.id,
    });
    expect(noImplCreated.status).toBe(201);
    const noImplId = noImplCreated.data.proposal.id as string;
    const noImplPrep = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(noImplId)}/prepare-worktree`);
    const noImplWt = noImplPrep.data.proposal.worktreePath as string;
    fs.writeFileSync(path.join(noImplWt, "assistant", "src", "agent", "no_impl_rest.ts"), "export const Z = 1;\n", "utf8");
    runGit(noImplWt, ["add", "assistant/src/agent/no_impl_rest.ts"]);
    runGit(noImplWt, ["commit", "-m", "commit without implementer"]);
    const noImplVer = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(noImplId)}/verify`);
    expect(noImplVer.status).toBe(200);
    expect(noImplVer.data.proposal.status).toBe("failed");
    expect(noImplVer.data.proposal.verifyPassed).toBe(false);
    expect(noImplVer.data.proposal.failureReason).toMatch(/implementerAgentId/i);
    await apiJson(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(noImplId)}/reject`, { reason: "cleanup" });

    // Phase 2: Spoofing POST /review without a verified completed readonly workSessionId is rejected with 400!
    const spoofedRev = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(propId)}/review`, {
      reviewerAgentId: "codex",
      verdict: "approved",
      summary: "Attempt spoofed review without real readonly session",
    });
    expect(spoofedRev.status).toBe(400);

    const verifiedRevSessionId = completedReview(
      app.db, app.selfEvolution.getProposal(propId)!, "Clean isolated helper with zero red-line violations.",
    ).workSessionId;
    const crossRev = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(propId)}/review`, {
      reviewerAgentId: "codex",
      verdict: "approved",
      summary: "Clean isolated helper with zero red-line violations.",
      workSessionId: verifiedRevSessionId,
    });
    expect(crossRev.status).toBe(200);
    expect(crossRev.data.proposal.crossReview.verdict).toBe("approved");

    // Request Inbox approval
    const reqAppr = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(propId)}/request-approval`, {});
    expect(reqAppr.status).toBe(201);
    expect(reqAppr.data.proposal.status).toBe("awaiting_approval");
    const approvalId = reqAppr.data.approval.id as string;

    // Apply BEFORE approval must fail
    const preApply = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(propId)}/apply`, {});
    expect(preApply.status).toBe(400);

    // Approve via POST /api/approvals/:id/resolve (does NOT auto-apply unless applyNow: true)
    const approvedRes = await apiJson<any>(baseUrl, "POST", `/api/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      action: "approve",
      note: "Looks good",
    });
    expect(approvedRes.status).toBe(200);
    expect(approvedRes.data.approval.status).toBe("approved");
    expect(approvedRes.data.applied).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, "assistant", "src", "agent", "p2a_helper.ts"))).toBe(false);

    // Now apply cleanly via POST /api/evolution/proposals/:id/apply
    const appliedRes = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(propId)}/apply`, {});
    expect(appliedRes.status).toBe(200);
    expect(appliedRes.data.proposal.status).toBe("applied");
    expect(fs.existsSync(path.join(repoRoot, "assistant", "src", "agent", "p2a_helper.ts"))).toBe(true);

    // Verify onProposalApplied enqueued a 1-line [evolution] tail notice delivered ONCE in Companion [TURN CONTEXT]
    expect(app.dreamingService.peekPendingTailNotices(main.id).some((n) => n.includes(propId) && n.includes("[evolution]"))).toBe(true);
    await app.runtime.sendMessage({ sessionId: main.id, content: "代码合并完成了吗？", userAuthored: true }).completion;
    await app.runtime.sendMessage({ sessionId: main.id, content: "下个问题", userAuthored: true }).completion;
    expect(requests).toHaveLength(2);
    expect(sha256(requests[0]!.instructions)).toBe(sha256(requests[1]!.instructions));
    expect(requests[0]!.messages.at(-1)!.content).toContain("[BACKGROUND MEMORY & DREAM UPDATES]");
    expect(requests[0]!.messages.at(-1)!.content).toContain(propId);
    expect(requests[1]!.messages.at(-1)!.content).not.toContain("[BACKGROUND MEMORY & DREAM UPDATES]");

    // 2. Rejecting an Inbox self-evolution approval via /api/approvals/:id/resolve AND /api/inbox/:id/reject marks linked proposal "rejected"
    const setupPendingProposal = async (suffix: string) => {
      const c = await apiJson<any>(baseUrl, "POST", "/api/evolution/proposals", {
        title: `Reject test ${suffix}`,
        summary: `Summary ${suffix}`,
        rationale: `Evidence ${suffix}`,
        evidenceRefs: [`trace:rej_${suffix}`],
        implementerAgentId: "claude_code",
        sessionId: main.id,
      });
      const id = c.data.proposal.id as string;
      const p = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(id)}/prepare-worktree`);
      const wt = p.data.proposal.worktreePath as string;
      fs.writeFileSync(path.join(wt, "assistant", "src", "agent", `rej_${suffix}.ts`), `export const x = "${suffix}";\n`, "utf8");
      runGit(wt, ["add", `assistant/src/agent/rej_${suffix}.ts`]);
      runGit(wt, ["commit", "-m", `test reject ${suffix}`]);
      await apiJson(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(id)}/verify`);
      const revSid = completedReview(app.db, app.selfEvolution.getProposal(id)!, "Reviewed").workSessionId;
      await apiJson(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(id)}/review`, {
        reviewerAgentId: "codex",
        verdict: "approved",
        summary: "Reviewed",
        workSessionId: revSid,
      });
      const ra = await apiJson<any>(baseUrl, "POST", `/api/evolution/proposals/${encodeURIComponent(id)}/request-approval`, {});
      return { proposalId: id, approvalId: ra.data.approval.id as string };
    };

    const p2 = await setupPendingProposal("resolve_route");
    const rej2 = await apiJson<any>(baseUrl, "POST", `/api/approvals/${encodeURIComponent(p2.approvalId)}/resolve`, {
      action: "reject",
      note: "Declined via resolve route",
    });
    expect(rej2.status).toBe(200);
    expect(rej2.data.approval.status).toBe("rejected");
    expect(rej2.data.proposal.status).toBe("rejected");
    const get2 = await apiJson<any>(baseUrl, "GET", `/api/evolution/proposals/${encodeURIComponent(p2.proposalId)}`);
    expect(get2.data.proposal.status).toBe("rejected");

    const p3 = await setupPendingProposal("inbox_route");
    const rej3 = await apiJson<any>(baseUrl, "POST", `/api/inbox/${encodeURIComponent(p3.approvalId)}/reject`, {
      note: "Declined via inbox route",
    });
    expect(rej3.status).toBe(200);
    expect(rej3.data.approval.status).toBe("rejected");
    expect(rej3.data.proposal.status).toBe("rejected");

    // 3. ToolGateway safety: self_evolution_manage registered, can list, CANNOT invoke "apply"
    const evoDesc = app.toolGateway.getDescriptor("self_evolution_manage");
    expect(evoDesc).toBeTruthy();
    const actionEnum = (evoDesc?.parameters.properties.action?.enum ?? []) as readonly string[];
    expect(actionEnum).not.toContain("apply");
    expect(actionEnum).not.toContain("merge");
    expect(actionEnum).not.toContain("approve");

    const blockedApply = await app.toolGateway.invoke(
      "self_evolution_manage",
      { action: "apply", proposalId: propId },
      {
        sessionId: main.id,
        channel: main.channel,
        contextDataClasses: ["personal"],
        channelDataScope: "full_trust",
      },
    );
    expect(blockedApply.execution.status).toBe("failed");

    const listTool = await app.toolGateway.invoke(
      "self_evolution_manage",
      { action: "list" },
      {
        sessionId: main.id,
        channel: main.channel,
        contextDataClasses: ["personal"],
        channelDataScope: "full_trust",
      },
    );
    expect(listTool.execution.status).toBe("completed");
    expect(listTool.outputText).toContain(propId);
  });

  test("P2-2: runMaintenanceTick persists last_auto_dream_at ONLY after runDream succeeds with ran=true, guards in-flight ticks, and allows retry on failure", async () => {
    const app = createBootstrappedApp({ withHttpServer: false });

    // Pause guard skips backup, trace GC, and dreaming
    app.db.setState("pause_all_background", "true");
    const paused = app.runMaintenanceTick({ now: new Date("2026-12-20T09:00:00.000Z") });
    expect(paused.skippedReason).toBe("background_paused");
    expect(paused.backupCreated).toBe(false);
    expect(paused.traceGcRan).toBe(false);
    expect(paused.dreamTriggered).toBe(false);
    expect(paused.dreamRan).toBe(false);

    // Unpause -> first tick triggers async dreaming without prematurely persisting last_auto_dream_at
    app.db.setState("pause_all_background", "false");
    const t0 = new Date("2026-12-20T09:00:00.000Z");
    const r1 = app.runMaintenanceTick({ now: t0 });
    expect(r1.skippedReason).toBeUndefined();
    expect(r1.backupCreated).toBe(true);
    expect(r1.traceGcRan).toBe(true);
    expect(r1.dreamTriggered).toBe(true);
    expect(r1.dreamRan).toBe(false);
    expect(app.db.getState("last_auto_dream_at")).toBeNull();

    // Concurrent tick while dream is still in-flight MUST NOT double-launch!
    const rConcurrent = app.runMaintenanceTick({ now: new Date(t0.getTime() + 1000) });
    expect(rConcurrent.dreamTriggered).toBe(false);
    expect(rConcurrent.dreamTask).toBeUndefined();

    // Once async runDream resolves with ran === true, last_auto_dream_at is persisted
    const res1 = await r1.dreamTask;
    expect(res1?.ran).toBe(true);
    expect(r1.dreamRan).toBe(true);
    expect(app.db.getState("last_auto_dream_at")).toBe(t0.toISOString());
    expect(app.db.getState("last_auto_dream_error")).toBeNull();

    // 2 hours later -> all three no-op
    const r2 = app.runMaintenanceTick({ now: new Date("2026-12-20T11:00:00.000Z") });
    expect(r2.backupCreated).toBe(false);
    expect(r2.traceGcRan).toBe(false);
    expect(r2.dreamTriggered).toBe(false);
    expect(r2.dreamRan).toBe(false);

    // 25 hours later with NO new changes -> runDream skips (unchanged_fingerprint, ran: false), so last_auto_dream_at MUST NOT advance!
    const tNext = new Date(t0.getTime() + 25 * 60 * 60 * 1000);
    const r3 = app.runMaintenanceTick({ now: tNext });
    expect(r3.backupCreated).toBe(true);
    expect(r3.traceGcRan).toBe(true);
    expect(r3.dreamTriggered).toBe(true);
    const res3 = await r3.dreamTask;
    expect(res3?.ran).toBe(false);
    expect(res3?.skippedReason).toBe("unchanged_fingerprint");
    expect(r3.dreamRan).toBe(false);
    expect(app.db.getState("last_auto_dream_at")).toBe(t0.toISOString());

    // Failure case: rejecting runDream does NOT update last_auto_dream_at, records redacted last_auto_dream_error, and remains retryable!
    const origRunDream = app.dreamingService.runDream.bind(app.dreamingService);
    app.dreamingService.runDream = async () => {
      throw new Error("Simulated dream crash with secret sk-proj-dreamfailcanary123456");
    };
    const rFail = app.runMaintenanceTick({ now: new Date(tNext.getTime() + 60_000) });
    expect(rFail.dreamTriggered).toBe(true);
    const resFail = await rFail.dreamTask;
    expect(resFail).toBeNull();
    expect(rFail.dreamRan).toBe(false);
    expect(app.db.getState("last_auto_dream_at")).toBe(t0.toISOString());
    const storedErr = app.db.getState("last_auto_dream_error");
    expect(storedErr).toBeTruthy();
    expect(storedErr!).toContain("Simulated dream crash");
    expect(storedErr!).not.toContain("sk-proj-dreamfailcanary123456");

    // Restore runDream and add new evidence -> retry immediately succeeds, updates last_auto_dream_at, and clears last_auto_dream_error!
    app.dreamingService.runDream = origRunDream;
    app.cognitiveIndex.upsertCandidateAndSync({
      scope: { domain: "coding" },
      visibility: { kind: "global" },
      title: "P2-2 重试新候选",
      body: "验证失败后重试可成功落盘 last_auto_dream_at。",
      evidence: { sourceRef: "message:p22_retry_1", occurredAt: tNext.toISOString(), origin: "user", role: "support" },
    });
    const tRetry = new Date(tNext.getTime() + 120_000);
    const rRetry = app.runMaintenanceTick({ now: tRetry });
    expect(rRetry.dreamTriggered).toBe(true);
    const resRetry = await rRetry.dreamTask;
    expect(resRetry?.ran).toBe(true);
    expect(rRetry.dreamRan).toBe(true);
    expect(app.db.getState("last_auto_dream_at")).toBe(tRetry.toISOString());
    expect(app.db.getState("last_auto_dream_error")).toBeNull();
  }, 15_000);
});
