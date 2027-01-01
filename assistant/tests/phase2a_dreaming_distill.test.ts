import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CognitiveIndex } from "../src/agent/cognition/cognitive_index.ts";
import { FeedbackLedger } from "../src/agent/cognition/feedback_ledger.ts";
import { MarkdownVault } from "../src/agent/cognition/markdown_vault.ts";
import type { TaskExecutionRequest, TaskExecutionResult, TaskExecutor } from "../src/agent/extensions/types.ts";
import { TraceQueryService } from "../src/agent/observability/trace_queries.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import { AcpCapabilityStore } from "../src/agent/orchestration/acp_capability_store.ts";
import { DreamingService } from "../src/agent/orchestration/dreaming_service.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { AcpExecutor } from "../src/agent/orchestration/executors/acp_executor.ts";
import { WorkExecutorRouter } from "../src/agent/orchestration/executors/executor_router.ts";
import {
  createWorkDistillationTool,
  WorkDistillationAccessError,
  WorkDistillationService,
} from "../src/agent/orchestration/work_distillation.ts";
import type { ArtifactRecord } from "../src/agent/execution/work_sessions.ts";
import { MockModelProvider } from "../src/agent/providers/mock.ts";
import { CredentialBroker, LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";
import { BudgetLedger, KernelGateway } from "../src/kernel/gateway.ts";
import { KernelToolGateway, PermissionPolicyStore, SideEffectLedger } from "../src/kernel/tool_gateway.ts";
import type { ModelProvider, ModelStreamChunk, StoredDataClass } from "../src/types.ts";

const assistantDir = path.resolve(import.meta.dir, "..");
const migrationsDir = path.join(assistantDir, "migrations");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStubInternalExecutor(): TaskExecutor {
  return {
    name: "runtime_worker",
    budgetCapMode: "hard_cap",
    async execute(req: TaskExecutionRequest): Promise<TaskExecutionResult> {
      return { outputText: `OK:${req.prompt.slice(0, 24)}`, toolExecutions: [], aborted: false };
    },
  };
}

function createMockVersionedAcpBinary(dir: string, filename: string, versionFile: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const binPath = path.join(dir, filename);
  const escapedVersionFile = versionFile.replace(/'/g, "'\\''");
  const script = `#!/bin/sh
case "$*" in
  *--version*)
    if [ -f '${escapedVersionFile}' ]; then cat '${escapedVersionFile}'; else echo "1.0.0"; fi
    exit 0
    ;;
  *login*--status*)
    echo "Logged in as test@local"
    exit 0
    ;;
esac
exit 0
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

function createHarness(options: { provider?: ModelProvider; acpVersionFile?: string; acpBinPath?: string } = {}) {
  const dataDir = makeTempDir("alcor-p2a-dream-");
  const fakeHome = path.join(dataDir, "fake_home");
  fs.mkdirSync(fakeHome, { recursive: true });
  const secretStore = new LocalFileSecretStore(dataDir);
  const credBroker = new CredentialBroker({ ASSISTANT_DISABLE_KEYCHAIN: "1" }, { store: secretStore, dataDir });
  expect(credBroker.getStoreKind()).toBe("local_file");

  const db = new KernelDatabase({ dataDir, migrationsDir });
  const vault = new MarkdownVault(dataDir);
  const cognitiveIndex = new CognitiveIndex(db, vault);
  const feedbackLedger = new FeedbackLedger(db);
  const traceStore = new TraceStore({ dataDir, flushIntervalMs: 60_000 });
  const traceQueries = new TraceQueryService(traceStore, (lim) => db.listAuditEvents(lim));
  const budget = new BudgetLedger(db, { dailyLimitUsd: 5, turnLimitUsd: 0.5, researchDailyLimitUsd: 0.5 });
  const gateway = new KernelGateway({
    db,
    budget,
    provider: options.provider ?? new MockModelProvider(),
    maxOutputTokensCap: 4096,
  });

  // Isolate ACP CLI discovery from host machine binaries so tests never hang or depend on host PATH.
  const isolatedEnv: NodeJS.ProcessEnv = { HOME: fakeHome, PATH: "/usr/bin:/bin" };
  const acpExecutor = new AcpExecutor({
    agentId: "codex",
    mode: "accept-edits",
    worktreeIsolation: false,
    env: isolatedEnv,
  });
  const executorRouter = new WorkExecutorRouter(db, makeStubInternalExecutor(), acpExecutor);
  if (options.acpBinPath) {
    executorRouter.updateSettings({
      codingExecutor: "acp",
      acpAgentId: "codex",
      acpProfiles: {
        codex: {
          enabled: true,
          binaryPath: options.acpBinPath,
          args: [],
        },
      },
    });
  }

  const acpCapabilityStore = new AcpCapabilityStore(db, executorRouter, feedbackLedger, traceStore, cognitiveIndex);
  const policyStore = new PermissionPolicyStore(db);
  const sideEffectLedger = new SideEffectLedger(db);
  const toolGateway = new KernelToolGateway(db, policyStore, sideEffectLedger);

  const artifacts: ArtifactRecord[] = [];
  const workSessionsStub = {
    listArtifacts(sessionId?: string): ArtifactRecord[] {
      return sessionId ? artifacts.filter((a) => a.sessionId === sessionId) : artifacts.slice();
    },
    addArtifact(art: ArtifactRecord) {
      artifacts.unshift(art);
    },
  };

  return {
    dataDir,
    db,
    vault,
    cognitiveIndex,
    feedbackLedger,
    traceStore,
    traceQueries,
    gateway,
    executorRouter,
    acpCapabilityStore,
    toolGateway,
    workSessionsStub,
    cleanup() {
      traceStore.close();
      db.close();
    },
  };
}

function seedSideChat(db: KernelDatabase, parentSessionId: string, topic: string, dataClass: StoredDataClass = "personal") {
  const session = db.createSession({
    kind: "bot",
    channel: "web_sidechat",
    title: topic,
    dataClass,
  });
  const now = new Date().toISOString();
  db.raw.query(
    "INSERT INTO side_chats (session_id, parent_session_id, anchor_message_id, topic, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?)",
  ).run(session.id, parentSessionId, topic, now, now);
  return session;
}

describe("Phase 2A — DreamingService (Offline Consolidation, No-Op Gating & Tail Notices)", () => {
  test("async manual route acknowledges immediately, exposes progress and never queues a second forced run", async () => {
    const h = createHarness();
    const gate = Promise.withResolvers<void>();
    try {
      let runs = 0;
      h.acpCapabilityStore.refreshStatusesAsync = async () => {
        runs++;
        await gate.promise;
        return h.acpCapabilityStore.getRosterSnapshot();
      };
      const dreamingService = new DreamingService({ ...h, repoRoot: h.dataDir });
      const request = (body?: object) => {
        const url = new URL("http://localhost/api/dreaming/" + (body ? "run" : "status"));
        const req = new Request(url, body && { method: "POST", body: JSON.stringify(body) });
        return handleApiRequest(req, url, { dreamingService } as Parameters<typeof handleApiRequest>[2]);
      };
      const invalid = await request({ async: "true" });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: "`async` must be a boolean." });
      const body = { force: true, async: true };
      const first = await request(body);
      expect(first.status).toBe(202);
      expect(await first.json()).toMatchObject({ started: true, alreadyRunning: false, status: { inFlight: true } });
      expect(await (await request()).json()).toMatchObject({ inFlight: true });
      const second = await request(body);
      expect(second.status).toBe(202);
      expect(await second.json()).toMatchObject({ started: false, alreadyRunning: true, status: { inFlight: true } });
      const joined = dreamingService.runDream();
      gate.resolve();
      expect((await joined).ran).toBe(true);
      expect(await (await request()).json()).toMatchObject({ inFlight: false });
      expect(runs).toBe(1);
      expect(dreamingService.listReports()).toHaveLength(1);
      const sync = await request({ async: false });
      expect(sync.status).toBe(200);
      expect(await sync.json()).toMatchObject({ ran: false, skippedReason: "cooldown" });
    } finally {
      gate.resolve();
      h.cleanup();
    }
  });

  test("concurrent forced waiters serialize behind an async run and keep the slot occupied", async () => {
    const h = createHarness();
    const service = new DreamingService({ ...h, repoRoot: h.dataDir });
    const runs = Array.from({ length: 3 }, () => ({
      started: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>(),
    }));
    let count = 0, active = 0, peak = 0;
    service["executeDreamRun"] = async () => {
      const run = runs[count++]!;
      peak = Math.max(peak, ++active);
      run.started.resolve();
      await run.finish.promise;
      active--;
      return { ran: true };
    };
    try {
      expect(service.startDreamAsync({ force: true }).started).toBe(true);
      const first = service.runDream({ force: true });
      const second = service.runDream({ force: true });
      runs[0]!.finish.resolve();
      for (const run of runs.slice(1)) {
        await run.started.promise;
        expect(service.getStatus().inFlight).toBe(true);
        expect(service.startDreamAsync({ force: true })).toMatchObject({ started: false, alreadyRunning: true });
        run.finish.resolve();
      }
      await Promise.all([first, second]);
      expect(peak).toBe(1);
      expect(count).toBe(3);
      expect(service.getStatus().inFlight).toBe(false);
    } finally {
      for (const run of runs) run.finish.resolve();
      h.cleanup();
    }
  });

  test("detached rejection releases the dreaming slot without an unhandled rejection", async () => {
    const h = createHarness();
    try {
      const service = new DreamingService({ ...h, now: () => { throw new Error("clock failed"); } });
      expect(service.startDreamAsync({ force: true }).status.inFlight).toBe(true);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(service.getStatus().inFlight).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("enforces cooldown, unchanged_fingerprint zero-write gating, pause flags, and manual force bypass", async () => {
    const h = createHarness();
    try {
      let currentHead = "1111111111111111111111111111111111111111";
      let gitDiffCalls = 0;
      const dreaming = new DreamingService({
        dataDir: h.dataDir,
        db: h.db,
        cognitiveIndex: h.cognitiveIndex,
        feedbackLedger: h.feedbackLedger,
        acpCapabilityStore: h.acpCapabilityStore,
        traceQueries: h.traceQueries,
        repoRoot: h.dataDir,
        gitDiffRunner: (_root, sinceSha) => {
          gitDiffCalls += 1;
          return {
            headSha: currentHead,
            diffStat: sinceSha === currentHead ? "" : "1 file changed, 10 insertions(+)",
          };
        },
      });

      const t0 = new Date("2026-12-20T00:00:00.000Z");

      // Respects restore_paused and pause_all_background unless force === true.
      h.db.setState("restore_paused", "true");
      const pausedRestore = await dreaming.runDream({ now: t0 });
      expect(pausedRestore).toEqual({ ran: false, skippedReason: "restore_paused" });
      h.db.deleteState("restore_paused");

      h.db.setState("pause_all_background", "true");
      const pausedBg = await dreaming.runDream({ now: t0 });
      expect(pausedBg).toEqual({ ran: false, skippedReason: "pause_all_background" });
      h.db.deleteState("pause_all_background");

      // First run executes cleanly (quiet run -> oneLineNotice === null).
      const run1 = await dreaming.runDream({ now: t0 });
      expect(run1.ran).toBe(true);
      expect(run1.report).toBeDefined();
      expect(run1.report!.oneLineNotice).toBeNull();
      expect(run1.report!.headSha).toBe(currentHead);
      expect(fs.existsSync(run1.report!.reportJsonPath)).toBe(true);
      expect(fs.existsSync(run1.report!.reportMarkdownPath)).toBe(true);
      expect(dreaming.getStatus().lastReportId).toBe(run1.report!.runId);
      expect(dreaming.getStatus().lastFingerprint).toBe(run1.report!.inputFingerprint);
      expect(dreaming.getStatus().pendingNoticeCount).toBe(0);

      const reportsDir = path.join(h.dataDir, "dreaming", "reports");
      const fileCountAfterRun1 = fs.readdirSync(reportsDir).length;
      const stateAfterRun1 = h.db.getState("dreaming_state_v1");

      // Within 4h cooldown -> zero-write no-op skip (does not even invoke gitDiffRunner).
      const prevGitCalls = gitDiffCalls;
      const runCooldown = await dreaming.runDream({ now: new Date(t0.getTime() + 2 * 3_600_000) });
      expect(runCooldown).toEqual({ ran: false, skippedReason: "cooldown" });
      expect(gitDiffCalls).toBe(prevGitCalls);
      expect(fs.readdirSync(reportsDir).length).toBe(fileCountAfterRun1);
      expect(h.db.getState("dreaming_state_v1")).toBe(stateAfterRun1);

      // Past 4h cooldown (5h later) with identical inputs -> unchanged_fingerprint zero-write skip.
      const runUnchanged = await dreaming.runDream({ now: new Date(t0.getTime() + 5 * 3_600_000) });
      expect(runUnchanged.ran).toBe(false);
      expect(runUnchanged.skippedReason).toBe("unchanged_fingerprint");
      expect(fs.readdirSync(reportsDir).length).toBe(fileCountAfterRun1);
      expect(h.db.getState("dreaming_state_v1")).toBe(stateAfterRun1);

      // Manual force: true bypasses BOTH pause_all_background, cooldown, and unchanged_fingerprint!
      h.db.setState("pause_all_background", "true");
      const runForced = await dreaming.runDream({ now: new Date(t0.getTime() + 6 * 3_600_000), force: true });
      expect(runForced.ran).toBe(true);
      expect(runForced.report!.runId).not.toBe(run1.report!.runId);
      expect(dreaming.listReports(10).length).toBe(2);
      h.db.deleteState("pause_all_background");

      // Changing git HEAD after cooldown breaks fingerprint and triggers a fresh run.
      currentHead = "2222222222222222222222222222222222222222";
      const runNewCommit = await dreaming.runDream({ now: new Date(t0.getTime() + 11 * 3_600_000) });
      expect(runNewCommit.ran).toBe(true);
      expect(runNewCommit.report!.headSha).toBe(currentHead);

      // Path traversal guard on getReport.
      expect(dreaming.getReport("../dreaming_state_v1")).toBeNull();
      expect(dreaming.getReport(runNewCommit.report!.runId)?.runId).toBe(runNewCommit.report!.runId);
    } finally {
      h.cleanup();
    }
  });

  test("clusters real Trace errors, consolidates & promotes candidates, detects ACP version changes + low pass rate, and filters ungrounded proposals", async () => {
    const binDir = makeTempDir("alcor-p2a-acp-bin-");
    const versionFile = path.join(binDir, "codex.ver");
    fs.writeFileSync(versionFile, "1.2.0\n", "utf8");
    const binPath = createMockVersionedAcpBinary(binDir, "mock-codex-cli", versionFile);

    const h = createHarness({ acpBinPath: binPath });
    try {
      // 1) Initial ACP probe establishes v1.2.0 baseline, then bump CLI to v1.3.0 to trigger needsResearch.
      h.acpCapabilityStore.refreshStatuses();
      fs.writeFileSync(versionFile, "1.3.0\n", "utf8");

      // Record low empirical pass rate for codex (0/2 ok, 2 failed).
      h.acpCapabilityStore.recordWorkOutcome({
        workSessionId: "ws_fail_1",
        status: "failed",
        executor: "codex",
        agentId: "codex",
        errorText: "timeout",
      });
      h.acpCapabilityStore.recordWorkOutcome({
        workSessionId: "ws_fail_2",
        status: "failed",
        executor: "codex",
        agentId: "codex",
        errorText: "exit 1",
      });

      const tNow = new Date();
      const withinWindow = new Date(tNow.getTime() - 2 * 3_600_000).toISOString();
      const withinWindowLater = new Date(tNow.getTime() - 1 * 3_600_000).toISOString();
      const slowStart = new Date(tNow.getTime() - 60_000).toISOString();

      // 2) Seed 2 real Trace error spans (same tool + errorCode) + 1 slow trace.
      const { traceId: tr1 } = h.traceStore.startRun({ rootKind: "user_turn", sessionId: "sess_1", startedAt: withinWindow });
      const sp1 = h.traceStore.startSpan({
        traceId: tr1,
        kind: "tool",
        name: "tool.browser_act",
        status: "error",
        startedAt: withinWindow,
        endedAt: withinWindow,
        errorCode: "E_BROWSER_TIMEOUT",
        summary: { toolName: "browser_act", errorMessage: "Playwright selector timed out with key sk-proj-1234567890abcdef1234567890" },
      });
      h.traceStore.finishSpan({ spanId: sp1, traceId: tr1, status: "error", endedAt: withinWindow, errorCode: "E_BROWSER_TIMEOUT" });
      h.traceStore.finishRun(tr1, "error");

      const { traceId: tr2 } = h.traceStore.startRun({ rootKind: "user_turn", sessionId: "sess_1", startedAt: withinWindow });
      const sp2 = h.traceStore.startSpan({
        traceId: tr2,
        kind: "tool",
        name: "tool.browser_act",
        status: "error",
        startedAt: withinWindow,
        endedAt: withinWindow,
        errorCode: "E_BROWSER_TIMEOUT",
        summary: { toolName: "browser_act", errorMessage: "Selector timed out again" },
      });
      h.traceStore.finishSpan({ spanId: sp2, traceId: tr2, status: "error", endedAt: withinWindow, errorCode: "E_BROWSER_TIMEOUT" });
      h.traceStore.finishRun(tr2, "error");

      const { traceId: trSlow } = h.traceStore.startRun({ rootKind: "task_followup", sessionId: "ws_slow", taskId: "ws_slow", startedAt: slowStart });
      h.traceStore.finishRun(trSlow, "ok");
      h.traceStore.flush();

      // 3) Seed negative user feedback via FeedbackLedger.
      h.feedbackLedger.appendArtifactFeedback({
        taskId: "ws_fail_1",
        artifactId: "art_1",
        artifactVersion: 1,
        userFeedback: "corrected",
        feedbackNote: "不要在总结里省略验证步骤",
        feedbackAt: withinWindow,
      });

      // 4) Seed duplicate user preference candidates reaching minSupport: 2 so consolidation promotes them to Wiki!
      h.cognitiveIndex.upsertCandidateAndSync({
        title: "回复保持极简要点风格",
        body: "用户偏好回复用简洁要点列表呈现，不要长篇铺陈。",
        scope: { domain: "communication" },
        visibility: { kind: "global" },
        authority: "inferred",
        evidence: {
          sourceRef: "message:msg_obs_1",
          occurredAt: withinWindow,
          origin: "user",
          role: "support",
        },
      });
      h.cognitiveIndex.upsertCandidateAndSync({
        title: "回复保持极简要点风格",
        body: "用户再次强调希望要点式回答，结论先行。",
        scope: { domain: "communication" },
        visibility: { kind: "global" },
        authority: "inferred",
        evidence: {
          sourceRef: "message:msg_obs_2",
          occurredAt: withinWindowLater,
          origin: "user",
          role: "support",
        },
      });

      const dreaming = new DreamingService({
        dataDir: h.dataDir,
        db: h.db,
        cognitiveIndex: h.cognitiveIndex,
        feedbackLedger: h.feedbackLedger,
        acpCapabilityStore: h.acpCapabilityStore,
        traceQueries: h.traceQueries,
        repoRoot: h.dataDir, // Not a git repo -> must fail-open cleanly.
      });

      const res = await dreaming.runDream({
        now: tNow,
        synthesizer: async () => ({
          evolutionProposals: [
            // Ungrounded proposal MUST be stripped!
            {
              title: "Ungrounded hallucinated refactor",
              category: "agent_code_fix",
              summary: "No evidence",
              rationale: "None",
              evidenceRefs: [],
              suggestedFiles: ["assistant/src/agent/core/turn_loop.ts"],
            },
            { title: "仅改风格", failureClass: "style", category: "agent_code_fix", summary: "命名偏好",
              rationale: "风格建议", evidenceRefs: [`trace:${tr1}`], suggestedFiles: ["assistant/src/agent/core/turn_loop.ts"] },
            // Grounded proposal MUST be kept.
            {
              title: "为 browser_act 增加显式等待退避策略",
              category: "agent_code_fix",
              summary: "减少选择器偶发超时。",
              rationale: "已观测到两次 E_BROWSER_TIMEOUT。",
              evidenceRefs: [`trace:${tr1}`, `trace:${tr2}`],
              suggestedFiles: ["assistant/src/agent/tools/browser_tools.ts"],
            },
          ],
        }),
      });

      expect(res.ran).toBe(true);
      const report = res.report!;

      // Candidate consolidation & promotion verified.
      expect(report.promotedPreferences.length).toBe(1);
      expect(report.promotedPreferences[0]!.title).toContain("回复保持极简要点风格");
      expect(report.promotedPreferences[0]!.supportCount).toBe(2);

      // Trace pain point clustering + secret redaction verified.
      const timeoutPain = report.tracePainPoints.find((p) => p.errorCode === "E_BROWSER_TIMEOUT");
      expect(timeoutPain).toBeDefined();
      expect(timeoutPain!.count).toBe(2);
      expect(timeoutPain!.toolName).toBe("browser_act");
      expect(timeoutPain!.traceIds).toEqual([tr1, tr2].sort());
      expect(timeoutPain!.sampleMessage).not.toContain("sk-proj-1234567890abcdef1234567890");

      const slowPain = report.tracePainPoints.find((p) => p.errorCode === "slow_trace");
      expect(slowPain).toBeDefined();
      expect(slowPain!.traceId).toBe(trSlow);

      // ACP version change & low pass rate detected.
      expect(report.acpResearchNeeded.some((a) => a.agentId === "codex" && a.previousVersion === "1.2.0" && a.version === "1.3.0")).toBe(true);
      expect(report.acpLowPassAgents.some((a) => a.agentId === "codex" && a.passRate === 0)).toBe(true);

      // Negative feedback collected.
      expect(report.feedbackSignals.some((f) => f.source === "delivery_feedback" && f.kind === "corrected")).toBe(true);

      // Evidence-backed evolution proposals ONLY (ungrounded draft filtered out).
      expect(report.suggestions?.some(p => p.title === "仅改风格")).toBeTrue();
      expect(report.evolutionProposals.some(p => p.title === "仅改风格")).toBeFalse();
      expect(report.evolutionProposals.length).toBeGreaterThanOrEqual(3);
      expect(report.evolutionProposals.every((p) => p.evidenceRefs.length > 0)).toBe(true);
      expect(report.evolutionProposals.some((p) => p.title.includes("Ungrounded"))).toBe(false);
      expect(report.evolutionProposals.some((p) => p.title.includes("browser_act"))).toBe(true);

      // Non-git repo fail-open.
      expect(report.headSha).toBeNull();

      // Concise <=160-char single-line notice enqueued for sessions.
      expect(report.oneLineNotice).not.toBeNull();
      expect(report.oneLineNotice!.length).toBeLessThanOrEqual(160);
      expect(report.oneLineNotice!).not.toContain("\n");

      // Audit event appended.
      const completedAudit = h.db.listAuditEvents(20).find((e) => e.eventType === "dreaming.completed");
      expect(completedAudit).toBeDefined();
      expect(completedAudit!.payload.runId).toBe(report.runId);

      // Follow-up run 5h later with zero new events MUST skip via unchanged_fingerprint
      // even though the first run promoted a candidate!
      const followUp = await dreaming.runDream({ now: new Date(tNow.getTime() + 5 * 3_600_000) });
      expect(followUp.ran).toBe(false);
      expect(followUp.skippedReason).toBe("unchanged_fingerprint");
    } finally {
      h.cleanup();
    }
  });

  test("tail notice queue deduplicates, caps at 5 latest, and consumes strictly once per session", () => {
    const h = createHarness();
    try {
      const dreaming = new DreamingService({
        dataDir: h.dataDir,
        db: h.db,
        cognitiveIndex: h.cognitiveIndex,
        feedbackLedger: h.feedbackLedger,
        acpCapabilityStore: h.acpCapabilityStore,
      });

      dreaming.enqueueTailNotice({ id: "n1", source: "dreaming", text: "整理完成 #1" });
      // Duplicate id and duplicate (source, text) must be ignored.
      dreaming.enqueueTailNotice({ id: "n1", source: "dreaming", text: "重复 ID 忽略" });
      dreaming.enqueueTailNotice({ source: "dreaming", text: "整理完成 #1" });
      expect(dreaming.getStatus().pendingNoticeCount).toBe(1);

      // Enqueue 6 more -> ring buffer capped at 5 latest (n3..n7).
      for (let i = 2; i <= 7; i += 1) {
        dreaming.enqueueTailNotice({
          id: `n${i}`,
          source: i % 2 === 0 ? "evolution" : "memory",
          text: `更新通知 #${i}\n带换行与密钥 sk-proj-999999999999999999999999`,
        });
      }
      expect(dreaming.getStatus().pendingNoticeCount).toBe(5);

      // Peek does NOT consume.
      const peekA = dreaming.peekPendingTailNotices("sess_A");
      expect(peekA.length).toBe(5);
      expect(peekA[0]).toContain("#3");
      expect(peekA[4]).toContain("#7");
      expect(peekA.every((line) => !line.includes("\n") && !line.includes("sk-proj-999999999999999999999999"))).toBe(true);

      // Session A consumes once -> second consume returns [].
      const consumedA1 = dreaming.consumePendingTailNotices("sess_A");
      expect(consumedA1).toEqual(peekA);
      expect(dreaming.peekPendingTailNotices("sess_A")).toEqual([]);
      expect(dreaming.consumePendingTailNotices("sess_A")).toEqual([]);

      // Session B independently receives all 5 pending notices once.
      const consumedB1 = dreaming.consumePendingTailNotices("sess_B");
      expect(consumedB1).toEqual(peekA);
      expect(dreaming.consumePendingTailNotices("sess_B")).toEqual([]);

      // New notice #8 arrives -> both Session A and Session B receive ONLY #8 once.
      dreaming.enqueueTailNotice({ id: "n8", source: "evolution", text: "已应用演进提案 #8" });
      expect(dreaming.consumePendingTailNotices("sess_A")).toEqual(["[evolution] 已应用演进提案 #8"]);
      expect(dreaming.consumePendingTailNotices("sess_A")).toEqual([]);
      expect(dreaming.consumePendingTailNotices("sess_B")).toEqual(["[evolution] 已应用演进提案 #8"]);
      expect(dreaming.consumePendingTailNotices("sess_B")).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("bounds default git diff summary to 6KB on a real temporary git repo", async () => {
    const h = createHarness();
    const repoDir = makeTempDir("alcor-p2a-git-");
    try {
      const git = (args: string[]) => spawnSync("git", ["-C", repoDir, ...args], {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@local",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@local",
        },
        encoding: "utf8",
      });
      git(["init", "-q"]);
      fs.writeFileSync(path.join(repoDir, "base.ts"), "export const v = 1;\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "init"]);

      const dreaming = new DreamingService({
        dataDir: h.dataDir,
        db: h.db,
        cognitiveIndex: h.cognitiveIndex,
        feedbackLedger: h.feedbackLedger,
        acpCapabilityStore: h.acpCapabilityStore,
        repoRoot: repoDir,
      });

      const t0 = new Date("2026-12-20T01:00:00.000Z");
      const r1 = await dreaming.runDream({ now: t0 });
      expect(r1.ran).toBe(true);
      expect(r1.report!.headSha).toMatch(/^[0-9a-f]{40}$/);

      // Create many files to exceed 6KB of git diff --stat output.
      for (let i = 0; i < 160; i += 1) {
        fs.writeFileSync(path.join(repoDir, `very_long_module_filename_for_stat_bound_check_${String(i).padStart(3, "0")}.ts`), `export const n = ${i};\n`);
      }
      git(["add", "."]);
      git(["commit", "-q", "-m", "add many files"]);

      const r2 = await dreaming.runDream({ now: new Date(t0.getTime() + 5 * 3_600_000) });
      expect(r2.ran).toBe(true);
      expect(r2.report!.headSha).not.toBe(r1.report!.headSha);
      expect(Buffer.byteLength(r2.report!.gitDiffStat, "utf8")).toBeLessThanOrEqual(6 * 1024 + 64);
    } finally {
      h.cleanup();
    }
  });

  test("preserves concurrent enqueueTailNotice and consumePendingTailNotices mutations across async runDream", async () => {
    const h = createHarness();
    try {
      const dreaming = new DreamingService({
        dataDir: h.dataDir,
        db: h.db,
        cognitiveIndex: h.cognitiveIndex,
        feedbackLedger: h.feedbackLedger,
        acpCapabilityStore: h.acpCapabilityStore,
      });

      dreaming.enqueueTailNotice({ id: "pre_notice", source: "memory", text: "预置记忆提醒" });

      const res = await dreaming.runDream({
        force: true,
        synthesizer: async () => {
          // Simulate a chat turn consuming pre_notice AND an evolution merge enqueuing a new notice
          // while runDream is suspended inside async synthesis.
          const consumedMidFlight = dreaming.consumePendingTailNotices("sess_active");
          expect(consumedMidFlight).toEqual(["[memory] 预置记忆提醒"]);

          dreaming.enqueueTailNotice({
            id: "evo_mid_flight",
            source: "evolution",
            text: "已应用自演进提案 #42",
          });
          return { oneLineNotice: "后台整理完成：并发安全验证" };
        },
      });

      expect(res.ran).toBe(true);
      expect(res.report!.oneLineNotice).toBe("后台整理完成：并发安全验证");

      // sess_active MUST NOT receive pre_notice again, and MUST receive BOTH evo_mid_flight + dreaming notice once.
      const activePending = dreaming.consumePendingTailNotices("sess_active");
      expect(activePending).toEqual([
        "[evolution] 已应用自演进提案 #42",
        "[dreaming] 后台整理完成：并发安全验证",
      ]);
      expect(dreaming.consumePendingTailNotices("sess_active")).toEqual([]);

      // Fresh session sees all 3 notices in sequence (none overwritten).
      const freshPending = dreaming.consumePendingTailNotices("sess_fresh");
      expect(freshPending).toEqual([
        "[memory] 预置记忆提醒",
        "[evolution] 已应用自演进提案 #42",
        "[dreaming] 后台整理完成：并发安全验证",
      ]);
    } finally {
      h.cleanup();
    }
  });

  test("excludes restricted and private side-chat traces, feedback, audits, and candidates from global DreamReport and marks gateway notes personal", async () => {
    let gatewayCalled = 0;
    const captureProvider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(): AsyncGenerator<ModelStreamChunk> {
        gatewayCalled += 1;
        yield {
          type: "completed",
          text: "全局整理备注：仅基于允许的公开/主会话信号。",
          usage: { inputTokens: 80, cachedTokens: 0, outputTokens: 20, estimatedCostUsd: 0.0005 },
          finishReason: "stop",
        };
      },
    };

    const h = createHarness({ provider: captureProvider });
    try {
      const mainSession = h.db.getOrCreatePrimaryBotSession();
      const sideChat = seedSideChat(h.db, mainSession.id, "私密旁聊");
      const restrictedBot = h.db.createSession({
        kind: "bot",
        channel: "web",
        title: "受限对话",
        dataClass: "restricted",
      });
      const sideWork = h.db.createSession({
        kind: "work",
        title: "旁聊专属任务",
        channel: "work",
        dataClass: "personal",
        parentSessionId: sideChat.id,
        taskSpecJson: JSON.stringify({ goal: "SIDE_CANARY_GOAL", parentSessionId: sideChat.id, pendingUpdates: [] }),
      });
      const restrictedWork = h.db.createSession({
        kind: "work",
        title: "受限任务",
        channel: "work",
        dataClass: "restricted",
        parentSessionId: mainSession.id,
        taskSpecJson: JSON.stringify({ goal: "RESTRICTED_CANARY_GOAL", parentSessionId: mainSession.id, pendingUpdates: [] }),
      });
      const normalWork = h.db.createSession({
        kind: "work",
        title: "常规主任务",
        channel: "work",
        dataClass: "personal",
        parentSessionId: mainSession.id,
        taskSpecJson: JSON.stringify({ goal: "正常主会话目标", parentSessionId: mainSession.id, pendingUpdates: [] }),
      });

      const now = new Date();
      const withinWindow = new Date(now.getTime() - 10 * 60_000).toISOString();

      // 1) Restricted trace + side-chat trace + side-chat-owned work trace (ALL must be excluded).
      const { traceId: trRestricted } = h.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: restrictedBot.id,
        startedAt: withinWindow,
      });
      const spR = h.traceStore.startSpan({
        traceId: trRestricted,
        kind: "tool",
        name: "tool.restricted_tool",
        status: "error",
        sessionId: restrictedBot.id,
        startedAt: withinWindow,
        endedAt: withinWindow,
        errorCode: "E_RESTRICTED_CANARY",
        summary: { errorMessage: "RESTRICTED_TRACE_CANARY" },
      });
      h.traceStore.finishSpan({ spanId: spR, traceId: trRestricted, status: "error", endedAt: withinWindow, errorCode: "E_RESTRICTED_CANARY" });
      h.traceStore.finishRun(trRestricted, "error");

      const { traceId: trSideWork } = h.traceStore.startRun({
        rootKind: "task_followup",
        sessionId: sideWork.id,
        taskId: sideWork.id,
        startedAt: withinWindow,
      });
      const spS = h.traceStore.startSpan({
        traceId: trSideWork,
        kind: "tool",
        name: "tool.side_tool",
        status: "error",
        taskId: sideWork.id,
        startedAt: withinWindow,
        endedAt: withinWindow,
        errorCode: "E_SIDECHAT_CANARY",
        summary: { errorMessage: "SIDECHAT_TRACE_CANARY" },
      });
      h.traceStore.finishSpan({ spanId: spS, traceId: trSideWork, status: "error", endedAt: withinWindow, errorCode: "E_SIDECHAT_CANARY" });
      h.traceStore.finishRun(trSideWork, "error");

      // Positive control: normal main-chat error trace (MUST be included).
      const { traceId: trMain } = h.traceStore.startRun({
        rootKind: "user_turn",
        sessionId: mainSession.id,
        startedAt: withinWindow,
      });
      const spM = h.traceStore.startSpan({
        traceId: trMain,
        kind: "tool",
        name: "tool.web_fetch",
        status: "error",
        sessionId: mainSession.id,
        startedAt: withinWindow,
        endedAt: withinWindow,
        errorCode: "E_MAIN_VISIBLE",
        summary: { errorMessage: "Main chat timeout" },
      });
      h.traceStore.finishSpan({ spanId: spM, traceId: trMain, status: "error", endedAt: withinWindow, errorCode: "E_MAIN_VISIBLE" });
      h.traceStore.finishRun(trMain, "error");
      h.traceStore.flush();

      // 2) Negative delivery_feedback on restrictedWork, sideWork, and normalWork.
      h.feedbackLedger.appendArtifactFeedback({
        taskId: restrictedWork.id,
        artifactId: "art_r",
        artifactVersion: 1,
        userFeedback: "corrected",
        feedbackNote: "RESTRICTED_FEEDBACK_CANARY",
        feedbackAt: withinWindow,
      });
      h.feedbackLedger.appendArtifactFeedback({
        taskId: sideWork.id,
        artifactId: "art_s",
        artifactVersion: 1,
        userFeedback: "rejected",
        feedbackNote: "SIDECHAT_FEEDBACK_CANARY",
        feedbackAt: withinWindow,
      });
      h.feedbackLedger.appendArtifactFeedback({
        taskId: normalWork.id,
        artifactId: "art_m",
        artifactVersion: 1,
        userFeedback: "corrected",
        feedbackNote: "主会话可见纠偏",
        feedbackAt: withinWindow,
      });

      // 3) Audit events & turn traces on sideChat (must be excluded).
      h.db.appendAuditEvent({
        eventType: "user.correction",
        sessionId: sideChat.id,
        actor: "user",
        dataClass: "personal",
        payload: { note: "SIDECHAT_AUDIT_CANARY" },
      });
      h.db.insertTurnTrace({
        sessionId: sideChat.id,
        messageId: null,
        roleSlot: "companion",
        provider: "mock",
        model: "mock",
        identityHashes: {},
        recalledMemoryIds: [],
        queryPreview: "SIDECHAT_TURN_TRACE_CANARY",
        dataClass: "personal",
        inputTokens: 10,
        cachedTokens: 0,
        outputTokens: 10,
        costUsd: 0,
        latencyMs: 50,
        outcomeSignal: "user_corrected",
        metadata: {},
      });

      // 4) Side-chat-scoped candidates (must not surface in global DreamReport).
      h.cognitiveIndex.upsertCandidateAndSync({
        title: "SIDECHAT_CANDIDATE_CANARY",
        body: "旁聊私有偏好",
        scope: { domain: "private" },
        visibility: { kind: "side_chat", id: sideChat.id },
        authority: "inferred",
        evidence: { sourceRef: "message:side_1", occurredAt: withinWindow, origin: "user", role: "support" },
      });
      h.cognitiveIndex.upsertCandidateAndSync({
        title: "SIDECHAT_CANDIDATE_CANARY",
        body: "旁聊私有偏好第二次",
        scope: { domain: "private" },
        visibility: { kind: "side_chat", id: sideChat.id },
        authority: "inferred",
        evidence: { sourceRef: "message:side_2", occurredAt: withinWindow, origin: "user", role: "support" },
      });

      const dreaming = new DreamingService({
        dataDir: h.dataDir,
        db: h.db,
        cognitiveIndex: h.cognitiveIndex,
        feedbackLedger: h.feedbackLedger,
        acpCapabilityStore: h.acpCapabilityStore,
        traceQueries: h.traceQueries,
        gateway: h.gateway,
      });

      const res = await dreaming.runDream({ now, force: true });
      expect(res.ran).toBe(true);
      const report = res.report!;
      const serializedReport = JSON.stringify(report);

      // Positive controls present.
      expect(report.tracePainPoints.some((p) => p.errorCode === "E_MAIN_VISIBLE")).toBe(true);
      expect(report.feedbackSignals.some((f) => f.note?.includes("主会话可见纠偏"))).toBe(true);

      // ZERO leakage from restricted or side_chat data across entire DreamReport + Markdown!
      const reportMd = fs.readFileSync(report.reportMarkdownPath, "utf8");
      const combined = `${serializedReport}\n${reportMd}`;
      for (const canary of [
        "E_RESTRICTED_CANARY",
        "RESTRICTED_TRACE_CANARY",
        "E_SIDECHAT_CANARY",
        "SIDECHAT_TRACE_CANARY",
        "RESTRICTED_FEEDBACK_CANARY",
        "SIDECHAT_FEEDBACK_CANARY",
        "SIDECHAT_AUDIT_CANARY",
        "SIDECHAT_TURN_TRACE_CANARY",
        "SIDECHAT_CANDIDATE_CANARY",
      ]) {
        expect(combined).not.toContain(canary);
      }

      // Gateway synthesis note ran with dataClass === "personal" (not mislabeled "public").
      expect(gatewayCalled).toBe(1);
      const dreamingTrace = h.db.listTurnTraces(20).find((t) => t.queryPreview === "dreaming_synthesis");
      expect(dreamingTrace).toBeDefined();
      expect(dreamingTrace!.dataClass).toBe("personal");
    } finally {
      h.cleanup();
    }
  });

  test("P1-3: global tail notices are strictly restricted to primary bot sessions and never leak to A06 side chats, restricted, non-primary, or work sessions", () => {
    const h = createHarness();
    try {
      const dreaming = new DreamingService({
        dataDir: h.dataDir,
        db: h.db,
        cognitiveIndex: h.cognitiveIndex,
        feedbackLedger: h.feedbackLedger,
        acpCapabilityStore: h.acpCapabilityStore,
      });

      const primaryBot = h.db.getOrCreatePrimaryBotSession();
      const sideChat = seedSideChat(h.db, primaryBot.id, "私密旁聊");
      const nonPrimaryBot = h.db.createSession({ kind: "bot", channel: "native", title: "次级对话" });
      const restrictedBot = h.db.createSession({ kind: "bot", channel: "native", title: "受限对话", dataClass: "restricted" });
      const workSession = h.db.createSession({ kind: "work", channel: "work", title: "后台任务", parentSessionId: primaryBot.id });

      dreaming.enqueueTailNotice({ id: "g_dream_1", source: "dreaming", text: "主会话偏好「先给结论」已晋升" });
      dreaming.enqueueTailNotice({ id: "g_evo_1", source: "evolution", text: "自演进提案 evo_demo 已合并" });

      // Side chat, non-primary bot, restricted bot, and work sessions NEVER see or consume global tail notices.
      for (const blocked of [sideChat, nonPrimaryBot, restrictedBot, workSession]) {
        expect(dreaming.peekPendingTailNotices(blocked.id)).toEqual([]);
        expect(dreaming.consumePendingTailNotices(blocked.id)).toEqual([]);
      }

      // Primary bot session STILL receives all global tail notices once, then drains to [].
      expect(dreaming.peekPendingTailNotices(primaryBot.id)).toEqual([
        "[dreaming] 主会话偏好「先给结论」已晋升",
        "[evolution] 自演进提案 evo_demo 已合并",
      ]);
      expect(dreaming.consumePendingTailNotices(primaryBot.id)).toEqual([
        "[dreaming] 主会话偏好「先给结论」已晋升",
        "[evolution] 自演进提案 evo_demo 已合并",
      ]);
      expect(dreaming.consumePendingTailNotices(primaryBot.id)).toEqual([]);
    } finally {
      h.cleanup();
    }
  });
});

describe("Phase 2A — WorkDistillationService & work_distill Tool (Evidence, A06, V05 & Redaction)", () => {
  test("distills completed work session with source request, spec, artifacts, 6-Hop trace timeline, and redacts inline secrets", async () => {
    const h = createHarness();
    try {
      const mainSession = h.db.getOrCreatePrimaryBotSession();
      const userReq = h.db.insertMessage({
        sessionId: mainSession.id,
        role: "user",
        status: "committed",
        dataClass: "personal",
        content: "帮我重构 ACP 重试逻辑，临时测试 token 是 sk-proj-secretvalue1234567890abcdef",
      });

      const ws = h.db.createSession({
        kind: "work",
        title: "重构 ACP 重试机制",
        channel: "work",
        dataClass: "personal",
        parentSessionId: mainSession.id,
        taskSpecJson: JSON.stringify({
          goal: "为 ACP 客户端增加指数退避与断开重连",
          parentSessionId: mainSession.id,
          executor: "codex",
          acpAgentId: "codex",
          worktreePath: "/tmp/wt/acp-retry",
          worktreeBranch: "feat/acp-retry",
          changedFiles: [
            "assistant/src/agent/orchestration/executors/acp_client.ts",
            "assistant/tests/phase2_acp_orchestration.test.ts",
          ],
          diffSummary: "2 files changed, 84 insertions(+), 12 deletions(-)\nAuthorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_secret",
          handoffFromWorkSessionId: "ws_prev_design",
          confirmedNotes: ["采用最大 3 次指数退避，绝不阻塞主对话回合"],
          pendingUpdates: [],
        }),
      });
      h.db.updateSessionStatus(ws.id, "completed");

      const att1 = h.db.createWorkAttempt({
        taskId: ws.id,
        taskRevision: 1,
        ownerGeneration: 1,
        executorName: "acp_orchestrator",
        budgetCapMode: "observable",
        briefJson: JSON.stringify({ agentId: "codex" }),
      });
      h.db.updateWorkAttempt(att1.id, { status: "failed", errorText: "ECONNRESET on first spawn" });

      const att2 = h.db.createWorkAttempt({
        taskId: ws.id,
        taskRevision: 1,
        ownerGeneration: 1,
        executorName: "acp_orchestrator",
        budgetCapMode: "observable",
        briefJson: JSON.stringify({ agentId: "codex" }),
      });
      h.db.updateWorkAttempt(att2.id, { status: "completed" });

      h.workSessionsStub.addArtifact({
        id: "art_acp_retry",
        sessionId: ws.id,
        title: "ACP 重试改造说明",
        kind: "markdown",
        version: 1,
        dataClass: "personal",
        content: [
          "# 指数退避与连接恢复",
          "- 决定采用 200ms/600ms/1800ms 三段退避。",
          "- 修复首次 ECONNRESET 导致句柄泄漏的问题。",
          "- 误贴凭证：ghp_1234567890abcdefghij1234567890ab 与 AKIAIOSFODNN7EXAMPLE 与 password=TopSecret99!",
        ].join("\n"),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Seed 6-Hop trace linked to this work session.
      const { traceId: tid } = h.traceStore.startRun({ rootKind: "task_followup", sessionId: ws.id, taskId: ws.id });
      const spErr = h.traceStore.startSpan({
        traceId: tid,
        kind: "acp_execute",
        name: "acp.spawn",
        status: "error",
        taskId: ws.id,
        sessionId: ws.id,
        errorCode: "ECONNRESET",
        summary: { errorMessage: "socket hang up" },
      });
      h.traceStore.finishSpan({ spanId: spErr, traceId: tid, status: "error", errorCode: "ECONNRESET" });
      const spOk = h.traceStore.startSpan({
        traceId: tid,
        kind: "tool",
        name: "sandbox_bash",
        status: "ok",
        taskId: ws.id,
        sessionId: ws.id,
        summary: { toolName: "sandbox_bash", retryCount: 1 },
      });
      h.traceStore.finishSpan({ spanId: spOk, traceId: tid, status: "ok" });
      h.traceStore.finishRun(tid, "ok");
      h.traceStore.flush();

      const service = new WorkDistillationService({
        db: h.db,
        workSessions: h.workSessionsStub,
        traceQueries: h.traceQueries,
        gateway: h.gateway,
      });

      const res = await service.distill({
        workSessionId: ws.id,
        callerSessionId: mainSession.id,
        focusQuestion: "指数退避是如何避免句柄泄漏的？",
      });

      expect(res.title).toContain("重构 ACP 重试机制");
      expect(res.changedFiles).toContain("assistant/src/agent/orchestration/executors/acp_client.ts");
      expect(res.evidenceRefs).toContain(`work:${ws.id}`);
      expect(res.evidenceRefs).toContain(`message:${userReq.id}`);
      expect(res.evidenceRefs).toContain("artifact:art_acp_retry@v1");
      expect(res.evidenceRefs).toContain(`trace:${tid}`);
      expect(res.evidenceRefs).toContain("handoff:ws_prev_design");
      expect(res.keyDecisions.some((d) => d.includes("feat/acp-retry"))).toBe(true);
      expect(res.pitfallsAndFixes.some((p) => p.includes("ECONNRESET"))).toBe(true);
      expect(res.conceptsToLearn.some((c) => c.includes("聚焦问题拆解"))).toBe(true);
      expect(res.markdown).toContain("## 关键决策");
      expect(res.markdown).toContain("## 踩坑与修复");
      expect(res.markdown).toContain("## 证据锚点");

      // Strict inline secret redaction across ALL fields!
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain("sk-proj-secretvalue1234567890abcdef");
      expect(serialized).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_secret");
      expect(serialized).not.toContain("ghp_1234567890abcdefghij1234567890ab");
      expect(serialized).not.toContain("AKIAIOSFODNN7EXAMPLE");
      expect(serialized).not.toContain("TopSecret99!");
      expect(serialized).toContain("[REDACTED:");

      // Trace-only distillation resolves linked work session cleanly too.
      const byTrace = await service.distill({ traceId: tid, callerSessionId: mainSession.id });
      expect(byTrace.evidenceRefs).toContain(`trace:${tid}`);
      expect(byTrace.evidenceRefs).toContain(`work:${ws.id}`);
    } finally {
      h.cleanup();
    }
  });

  test("enforces strict A06 cross-session & side-chat isolation across workSessionId, traceId, sinceHours, and tool", async () => {
    const h = createHarness();
    try {
      const mainA = h.db.getOrCreatePrimaryBotSession();
      const mainB = h.db.createSession({ kind: "bot", channel: "web", title: "主会话 B", dataClass: "personal" });
      const sideA = seedSideChat(h.db, mainA.id, "私密旁聊 A");
      const sideB = seedSideChat(h.db, mainA.id, "私密旁聊 B");

      const wsMainA = h.db.createSession({
        kind: "work",
        title: "主会话 A 任务",
        channel: "work",
        dataClass: "personal",
        parentSessionId: mainA.id,
        taskSpecJson: JSON.stringify({ goal: "mainA secret goal", parentSessionId: mainA.id, pendingUpdates: [] }),
      });
      const wsSideA = h.db.createSession({
        kind: "work",
        title: "旁聊 A 私密任务",
        channel: "work",
        dataClass: "personal",
        parentSessionId: sideA.id,
        taskSpecJson: JSON.stringify({ goal: "sideA private exploration", parentSessionId: sideA.id, pendingUpdates: [] }),
      });

      const { traceId: traceSideA } = h.traceStore.startRun({ rootKind: "task_followup", sessionId: wsSideA.id, taskId: wsSideA.id });
      h.traceStore.finishRun(traceSideA, "ok");
      h.traceStore.flush();

      const service = new WorkDistillationService({
        db: h.db,
        workSessions: h.workSessionsStub,
        traceQueries: h.traceQueries,
      });

      // 1) Main chat A CANNOT distill side chat A's work session or trace.
      await expect(service.distill({ workSessionId: wsSideA.id, callerSessionId: mainA.id })).rejects.toThrow(WorkDistillationAccessError);
      await expect(service.distill({ traceId: traceSideA, callerSessionId: mainA.id })).rejects.toThrow(WorkDistillationAccessError);

      // 2) Unscoped call (no callerSessionId) ALSO CANNOT distill private side-chat work session!
      await expect(service.distill({ workSessionId: wsSideA.id })).rejects.toThrow(WorkDistillationAccessError);

      // 3) Side chat A CANNOT distill main chat A's work session; side chat B CANNOT distill side chat A's.
      await expect(service.distill({ workSessionId: wsMainA.id, callerSessionId: sideA.id })).rejects.toThrow(WorkDistillationAccessError);
      await expect(service.distill({ workSessionId: wsSideA.id, callerSessionId: sideB.id })).rejects.toThrow(WorkDistillationAccessError);

      // 4) Main chat B CANNOT distill main chat A's work session.
      await expect(service.distill({ workSessionId: wsMainA.id, callerSessionId: mainB.id })).rejects.toThrow(WorkDistillationAccessError);

      // 5) Side chat A CAN distill its own work session; Main chat A CAN distill its own work session.
      const sideOwn = await service.distill({ workSessionId: wsSideA.id, callerSessionId: sideA.id });
      expect(sideOwn.evidenceRefs).toContain(`work:${wsSideA.id}`);

      // 6) sinceHours window mode for Main chat A MUST NOT include side chat A's work session!
      const windowMainA = await service.distill({ sinceHours: 24, callerSessionId: mainA.id });
      expect(windowMainA.evidenceRefs).toContain(`work:${wsMainA.id}`);
      expect(windowMainA.evidenceRefs).not.toContain(`work:${wsSideA.id}`);
      expect(windowMainA.markdown).not.toContain("sideA private exploration");

      // 7) work_distill tool registered on KernelToolGateway enforces A06 & rejects spoofing params.
      const tool = createWorkDistillationTool(service);
      expect(tool.descriptor.name).toBe("work_distill");
      expect(tool.descriptor.defaultPermission).toBe("auto_allow");
      expect(tool.descriptor.sideEffect).toBe(false);
      expect(tool.descriptor.egressTarget).toBe("local");
      expect(tool.descriptor.resultDataClass).toBe("personal");
      h.toolGateway.registerTool(tool);

      const blockedInvoke = await h.toolGateway.invoke(
        "work_distill",
        { workSessionId: wsSideA.id },
        { sessionId: mainA.id, channel: "web", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
      );
      expect(blockedInvoke.execution.status).toBe("failed");
      expect(blockedInvoke.execution.errorText).toContain("A06");

      // Spoofing callerSessionId in tool args MUST fail schema validation (`additionalProperties: false`).
      const spoofInvoke = await h.toolGateway.invoke(
        "work_distill",
        { workSessionId: wsSideA.id, callerSessionId: sideA.id },
        { sessionId: mainA.id, channel: "web", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
      );
      expect(spoofInvoke.execution.status).toBe("failed");
      expect(spoofInvoke.permissionSource).toBe("schema_invalid");

      // Authorized invoke succeeds cleanly.
      const okInvoke = await h.toolGateway.invoke(
        "work_distill",
        { workSessionId: wsMainA.id },
        { sessionId: mainA.id, channel: "web", contextDataClasses: ["personal"], channelDataScope: "full_trust" },
      );
      expect(okInvoke.execution.status).toBe("completed");
      expect(okInvoke.outputText).toContain(wsMainA.id);
    } finally {
      h.cleanup();
    }
  });

  test("enforces V05 restricted blocking, local-only restricted distillation (never calls cloud gateway), and public_only guard", async () => {
    let gatewayCallCount = 0;
    const nonMockProvider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(): AsyncGenerator<ModelStreamChunk> {
        gatewayCallCount += 1;
        yield {
          type: "completed",
          text: JSON.stringify({
            title: "润色后的工作学习笔记",
            summary: "基于真实证据的精炼复盘。",
            keyDecisions: ["保留确定性证据锚点"],
            pitfallsAndFixes: ["避免将敏感信息外发"],
            conceptsToLearn: ["V05 数据分级隔离"],
          }),
          usage: { inputTokens: 100, cachedTokens: 0, outputTokens: 60, estimatedCostUsd: 0.001 },
          finishReason: "stop",
        };
      },
    };

    const h = createHarness({ provider: nonMockProvider });
    try {
      const mainSession = h.db.getOrCreatePrimaryBotSession();

      const restrictedWs = h.db.createSession({
        kind: "work",
        title: "受限财务对账任务",
        channel: "work",
        dataClass: "restricted",
        parentSessionId: mainSession.id,
        taskSpecJson: JSON.stringify({
          goal: "核对受限账单数据",
          parentSessionId: mainSession.id,
          changedFiles: ["assistant/src/agent/tools/workspace.ts"],
          pendingUpdates: [],
        }),
      });

      const personalWs = h.db.createSession({
        kind: "work",
        title: "普通工程任务",
        channel: "work",
        dataClass: "personal",
        parentSessionId: mainSession.id,
        taskSpecJson: JSON.stringify({
          goal: "优化上下文窗口截断",
          parentSessionId: mainSession.id,
          changedFiles: ["assistant/src/agent/core/rolling_context.ts"],
          pendingUpdates: [],
        }),
      });
      h.workSessionsStub.addArtifact({
        id: "art_hidden_restricted",
        sessionId: personalWs.id,
        title: "隐藏受限附件",
        kind: "markdown",
        version: 1,
        dataClass: "restricted",
        content: "RESTRICTED_CANARY_DO_NOT_LEAK",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const publicWs = h.db.createSession({
        kind: "work",
        title: "公开文档整理",
        channel: "work",
        dataClass: "public",
        parentSessionId: mainSession.id,
        taskSpecJson: JSON.stringify({
          goal: "整理 README 架构图",
          parentSessionId: mainSession.id,
          changedFiles: ["docs/arch.md"],
          pendingUpdates: [],
        }),
      });

      const service = new WorkDistillationService({
        db: h.db,
        workSessions: h.workSessionsStub,
        traceQueries: h.traceQueries,
        gateway: h.gateway,
      });

      // 1) V05 blocks restricted work session by default.
      await expect(
        service.distill({ workSessionId: restrictedWs.id, callerSessionId: mainSession.id }),
      ).rejects.toThrow(WorkDistillationAccessError);
      expect(gatewayCallCount).toBe(0);

      // 2) Explicitly allowed restricted work session succeeds LOCALLY and NEVER calls non-mock gateway!
      const localRestricted = await service.distill({
        workSessionId: restrictedWs.id,
        callerSessionId: mainSession.id,
        allowRestricted: true,
      });
      expect(localRestricted.dataClass).toBe("restricted");
      expect(localRestricted.polishedByModel).toBe(false);
      expect(gatewayCallCount).toBe(0);

      // 3) Personal work session with a restricted artifact excludes that artifact when allowRestricted is false,
      // and CAN polish the non-restricted remainder via non-mock gateway without leaking the canary!
      const personalClean = await service.distill({
        workSessionId: personalWs.id,
        callerSessionId: mainSession.id,
      });
      expect(personalClean.markdown).not.toContain("RESTRICTED_CANARY_DO_NOT_LEAK");
      expect(personalClean.evidenceRefs).not.toContain("artifact:art_hidden_restricted@v1");
      expect(personalClean.polishedByModel).toBe(true);
      expect(personalClean.title).toBe("润色后的工作学习笔记");
      expect(gatewayCallCount).toBe(1);

      // 4) public_only caller scope blocks BOTH personal and restricted work sessions (even with allowRestricted: true),
      // while permitting public work sessions!
      await expect(
        service.distill({
          workSessionId: personalWs.id,
          callerSessionId: mainSession.id,
          callerScope: "public_only",
        }),
      ).rejects.toThrow(WorkDistillationAccessError);

      await expect(
        service.distill({
          workSessionId: restrictedWs.id,
          callerSessionId: mainSession.id,
          callerScope: "public_only",
          allowRestricted: true,
        }),
      ).rejects.toThrow(WorkDistillationAccessError);

      const publicRes = await service.distill({
        workSessionId: publicWs.id,
        callerSessionId: mainSession.id,
        callerScope: "public_only",
      });
      expect(publicRes.dataClass).toBe("public");
      expect(publicRes.evidenceRefs).toContain(`work:${publicWs.id}`);
    } finally {
      h.cleanup();
    }
  });

  test("fails open cleanly to deterministic distillation when non-mock gateway throws or returns invalid JSON", async () => {
    const failingProvider: ModelProvider = {
      name: "openai",
      model: "gpt-4.1",
      isMock: false,
      async *stream(): AsyncGenerator<ModelStreamChunk> {
        if (false) yield { type: "delta", text: "" };
        throw new Error("Simulated provider 503 outage");
      },
    };
    const h = createHarness({ provider: failingProvider });
    try {
      const mainSession = h.db.getOrCreatePrimaryBotSession();
      const ws = h.db.createSession({
        kind: "work",
        title: "故障降级验证任务",
        channel: "work",
        dataClass: "personal",
        parentSessionId: mainSession.id,
        taskSpecJson: JSON.stringify({
          goal: "确认模型异常时仍可输出确定性复盘笔记",
          parentSessionId: mainSession.id,
          changedFiles: ["assistant/src/agent/orchestration/work_distillation.ts"],
          pendingUpdates: [],
        }),
      });
      const service = new WorkDistillationService({
        db: h.db,
        workSessions: h.workSessionsStub,
        traceQueries: h.traceQueries,
        gateway: h.gateway,
      });
      const res = await service.distill({ workSessionId: ws.id, callerSessionId: mainSession.id });
      expect(res.polishedByModel).toBe(false);
      expect(res.title).toContain("故障降级验证任务");
      expect(res.changedFiles).toContain("assistant/src/agent/orchestration/work_distillation.ts");
      expect(res.evidenceRefs).toContain(`work:${ws.id}`);
    } finally {
      h.cleanup();
    }
  });
});
