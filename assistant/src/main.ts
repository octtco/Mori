import path from "node:path";
import { DEFAULT_MAX_TOOL_STEPS, DEFAULT_MAX_WORKER_TOOL_STEPS } from "./agent/core/turn_loop.ts";
import { DEFAULT_ACP_HARD_STALL_SEC, DEFAULT_ACP_SOFT_STALL_SEC } from "./agent/orchestration/executors/acp_client.ts";
import { MobilePairingManager } from "./agent/server/mobile_pairing.ts";
import type { ApiRouterDeps } from "./agent/server/routes.ts";
import { createAssistantServer, type RunningAssistantServer } from "./agent/server/server.ts";
import { createCognition } from "./bootstrap/cognition.ts";
import { createContributors } from "./bootstrap/contributors.ts";
import { createEvolution } from "./bootstrap/evolution.ts";
import { createExecution } from "./bootstrap/execution.ts";
import { createFoundation } from "./bootstrap/foundation.ts";
import { startLifecycle } from "./bootstrap/lifecycle.ts";
import { createModelsAndTools } from "./bootstrap/models_and_tools.ts";
import { createSessionServices } from "./bootstrap/session_services.ts";
import type { AssistantConfig, BootstrappedAssistant, BootstrapOverrides, ProviderMode } from "./bootstrap/types.ts";
import { BackupService, KernelDatabase } from "./kernel/db.ts";

export { getLatestDailyDreamSlotStart, isDailyDreamDue } from "./bootstrap/maintenance.ts";
export type { BootstrappedAssistant, BootstrapOverrides } from "./bootstrap/types.ts";

const MAX_TOOL_STEPS_CAP = 200;
const MAX_WORKER_TOOL_STEPS_CAP = 300;
const MAX_ACP_STALL_SEC = 1800;

function parseAcpStallSec(value: string | undefined, fallback: number): number {
  const raw = value?.trim();
  return raw && /^\d+$/.test(raw) ? Math.min(Number(raw), MAX_ACP_STALL_SEC) : fallback;
}

function posInt(value: string | undefined, fallback: number, cap: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, cap) : fallback;
}

const posNum = (v: string | undefined, fb: number) => { const n = Number(v); return v && Number.isFinite(n) && n > 0 ? n : fb; };
const nonNeg = (v: string | undefined, fb: number) => { const n = Number(v); return v?.trim() && Number.isFinite(n) && n >= 0 ? n : fb; };
const parsePort = (v: string | undefined, fb: number) => { const n = Number(v); return v && Number.isInteger(n) && n >= 0 && n <= 65535 ? n : fb; };
const parseMode = (v: string | undefined): ProviderMode => (v === "openai" || v === "mock" ? v : "auto");

export function loadConfig(argv: string[] = process.argv.slice(2), env: Record<string, string | undefined> = process.env): AssistantConfig {
  const assistantRoot = path.resolve(import.meta.dir, "..");
  const repoRoot = path.resolve(assistantRoot, "..");
  let dataDir = env.ASSISTANT_DATA_DIR ? path.resolve(env.ASSISTANT_DATA_DIR) : path.join(repoRoot, "data", "assistant");
  let host = env.ASSISTANT_HOST ?? "127.0.0.1";
  let port = parsePort(env.ASSISTANT_PORT, 3789);
  let providerMode = parseMode(env.ASSISTANT_PROVIDER);
  let backupOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === "--data-dir" && argv[i + 1]) dataDir = path.resolve(argv[++i]!);
    else if (a.startsWith("--data-dir=")) dataDir = path.resolve(a.slice(11));
    else if (a === "--port" && argv[i + 1]) port = parsePort(argv[++i], port);
    else if (a.startsWith("--port=")) port = parsePort(a.slice(7), port);
    else if (a === "--host" && argv[i + 1]) host = argv[++i]!;
    else if (a.startsWith("--host=")) host = a.slice(7);
    else if (a === "--provider" && argv[i + 1]) providerMode = parseMode(argv[++i]);
    else if (a.startsWith("--provider=")) providerMode = parseMode(a.slice(11));
    else if (a === "--backup-only") backupOnly = true;
  }

  const acpHardStallSec = parseAcpStallSec(env.ASSISTANT_ACP_HARD_STALL_SEC, DEFAULT_ACP_HARD_STALL_SEC);
  const halfHardStallSec = Math.floor(acpHardStallSec / 2);
  let acpSoftStallSec = parseAcpStallSec(env.ASSISTANT_ACP_SOFT_STALL_SEC, Math.min(DEFAULT_ACP_SOFT_STALL_SEC, halfHardStallSec));
  if (acpHardStallSec > 0 && acpSoftStallSec >= acpHardStallSec) acpSoftStallSec = halfHardStallSec;

  return {
    dataDir, migrationsDir: path.join(assistantRoot, "migrations"), host, port, providerMode,
    acpHardStallSec, acpSoftStallSec,
    openaiModel: env.OPENAI_MODEL ?? "gpt-4.1",
    openaiBaseUrl: (env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, ""),
    dailyBudgetUsd: posNum(env.ASSISTANT_DAILY_BUDGET_USD, Number.POSITIVE_INFINITY),
    researchDailyBudgetUsd: nonNeg(env.ASSISTANT_RESEARCH_BUDGET_USD, Number.POSITIVE_INFINITY),
    turnBudgetUsd: posNum(env.ASSISTANT_TURN_BUDGET_USD, Number.POSITIVE_INFINITY),
    maxOutputTokens: Math.floor(posNum(env.ASSISTANT_MAX_OUTPUT_TOKENS, 16384)),
    maxToolSteps: posInt(env.ASSISTANT_MAX_TOOL_STEPS, DEFAULT_MAX_TOOL_STEPS, MAX_TOOL_STEPS_CAP),
    maxWorkerToolSteps: posInt(env.ASSISTANT_MAX_WORKER_TOOL_STEPS, DEFAULT_MAX_WORKER_TOOL_STEPS, MAX_WORKER_TOOL_STEPS_CAP),
    maxBackups: Math.floor(posNum(env.ASSISTANT_MAX_BACKUPS, 10)),
    maxConcurrentSessions: Math.max(2, Math.floor(posNum(env.ASSISTANT_MAX_CONCURRENT_SESSIONS, 3))),
    backupOnly,
  };
}

export function bootstrapAssistant(config: AssistantConfig, overrides: BootstrapOverrides & { disableHttpServer: true }): BootstrappedAssistant<null>;
export function bootstrapAssistant(config?: AssistantConfig, overrides?: BootstrapOverrides & { disableHttpServer?: false }): BootstrappedAssistant<RunningAssistantServer>;
export function bootstrapAssistant(config: AssistantConfig = loadConfig(), overrides: BootstrapOverrides = {}): BootstrappedAssistant<RunningAssistantServer | null> {
  const {
    startedAt, env, db, backupService, interrupted, recoveryReport, credBroker, getDynamicSecrets,
    traceStore, traceQueries, bindGateway, bindExecutorRouter,
  } = createFoundation(config, overrides);

  const {
    budgetLedger, gateway, modelSettings, sideEffectLedger, permissionPolicy, toolGateway, repoRoot,
    workspace, browserAdapter, continuations, resolveBrowserSessionKey, deviceNodeHub, pimBackend,
  } = createModelsAndTools({
    config, overrides, env, db, credBroker, traceStore, traceQueries, getDynamicSecrets, bindGateway,
    defaultRepoRoot: path.resolve(import.meta.dir, "../.."),
  });

  const {
    markdownVault, cognitiveIndex, feedbackLedger, memoryStore, legacyMemoryMigration, segmentedContext,
    identity, bindForgetAndBackup,
  } = createCognition({
    config, overrides, db, traceStore, toolGateway, sideEffectLedger,
  });

  const shutdownController = new AbortController();
  const { signal } = shutdownController;

  const {
    buildContextContributors, lifecycleHooks, cancelLearningDrain,
    bindAcpCapabilityStore, bindDreamingService, bindLearningWorker,
  } = createContributors({
    overrides, db, memoryStore, cognitiveIndex, deviceNodeHub, segmentedContext, traceQueries, signal,
  });

  const {
    localImageService, runtime, worktreesBaseDir, acpExecutor, executorRouter, acpCapabilityStore, workSessions, approvals,
  } = createExecution({
    config, overrides, env, db, gateway, workspace, identity, toolGateway, traceStore,
    segmentedContext, memoryStore, budgetLedger, continuations, resolveBrowserSessionKey,
    cognitiveIndex, buildContextContributors, lifecycleHooks,
    sideEffectLedger, permissionPolicy, modelSettings, deviceNodeHub, feedbackLedger, getDynamicSecrets,
    bindExecutorRouter, bindAcpCapabilityStore,
  });

  const {
    decisionPointStore, dreamingAuditor, dreamingService, unsubscribeDeviceNodes, daemonReloader,
    workDistillation, selfEvolution, autoEvolutionRunner,
  } = createEvolution({
    config, overrides, env, db, gateway, traceQueries, traceStore, repoRoot, getDynamicSecrets, cognitiveIndex,
    feedbackLedger, acpCapabilityStore, deviceNodeHub, runtime, workSessions, signal, sideEffectLedger,
    identity, toolGateway, executorRouter, bindDreamingService,
  });

  let server: RunningAssistantServer | null = null;
  const {
    orchestrator, learningWorker, recoveryWatchdog, forgetAndBackup, multiDeviceSync, objectRegistry,
    sideChats, personaMemory, sideChatState, lorebook, connections, notifications, routines, inlineCards,
  } = createSessionServices({
    config, overrides, db, toolGateway, runtime, workSessions, acpExecutor, cognitiveIndex, feedbackLedger,
    gateway, traceStore, identity, modelSettings, segmentedContext, markdownVault, decisionPointStore,
    memoryStore, localImageService, credBroker, worktreesBaseDir, approvals, interrupted,
    bindLearningWorker, bindForgetAndBackup,
    hasFocusedDevice: () => server?.hasFocusedDevice() ?? false,
  });

  const apiToken = env.ASSISTANT_API_TOKEN?.trim() || undefined;
  const apiDeps: ApiRouterDeps = {
    mobilePairing: new MobilePairingManager(() => db.getLocalDeviceIdentity(), apiToken),
    notifications, routines, browserAdapter, inlineCards, permissionPolicy,
    db, backupService, credBroker, gateway, toolGateway, workspace, runtime, workSessions, orchestrator, memoryStore,
    cognitiveIndex, feedbackLedger, learningWorker, recoveryWatchdog, forgetAndBackup, multiDeviceSync, objectRegistry,
    executorRouter, acpCapabilityStore, deviceNodeHub,
    dreamingService, decisionPointStore, workDistillation, selfEvolution, autoEvolutionRunner, segmentedContext,
    traceStore, traceQueries,
    getConnectedDevices: () => server?.getConnectedDevices() ?? [],
    identity, modelSettings, sideChats, localImageService, personaMemory, sideChatState, lorebook, ...connections,
    recoveryReport, startedAt,
  };

  server = overrides.disableHttpServer ? null : createAssistantServer({
    host: config.host, port: config.port, deps: apiDeps, apiToken,
  });

  const { runMaintenanceTick, shutdown, shutdownGracefully } = startLifecycle({
    config, overrides, db, routines, deviceNodeHub, recoveryWatchdog, learningWorker,
    toolGateway, workSessions, executorRouter,
    notifications, sideChatState, lorebook, personaMemory, browserAdapter, runtime, traceStore, server, sideEffectLedger,
    forgetAndBackup, selfEvolution, dreamingService, autoEvolutionRunner,
    shutdownController, unsubscribeDeviceNodes, cancelLearningDrain, daemonReloader,
  });

  return {
    config, db, backupService, credBroker, budgetLedger, gateway, toolGateway, permissionPolicy, workspace, pimBackend,
    memoryStore, markdownVault, cognitiveIndex, feedbackLedger, identity, modelSettings, sideChats, localImageService,
    personaMemory, sideChatState, lorebook, runtime, workSessions, orchestrator, learningWorker, recoveryWatchdog, forgetAndBackup,
    multiDeviceSync, objectRegistry, acpExecutor, executorRouter, acpCapabilityStore, deviceNodeHub,
    dreamingService, dreamingAuditor, decisionPointStore, workDistillation, selfEvolution, autoEvolutionRunner, segmentedContext,
    legacyMemoryMigration, server, recoveryReport,
    notifications, routines, inlineCards, browserAdapter, traceStore, traceQueries,
    runMaintenanceTick, shutdown, shutdownGracefully,
  };
}

if (import.meta.main) {
  const config = loadConfig();
  if (config.backupOnly) {
    const db = new KernelDatabase({ dataDir: config.dataDir, migrationsDir: config.migrationsDir, maxBackups: config.maxBackups });
    console.log(JSON.stringify({ ok: true, backup: new BackupService(db, config.maxBackups).createBackup("cli_manual") }, null, 2));
    db.close();
    process.exit(0);
  }
  const app = bootstrapAssistant(config);
  const listeningAt = new Date().toISOString();
  app.db.appendAuditEvent({
    eventType: "runtime.started",
    actor: "kernel",
    dataClass: "public",
    payload: {
      pid: process.pid,
      startedAt: listeningAt,
      pausedWorkSessions: app.recoveryReport.pausedWorkSessions,
      pausedWorkSessionIds: app.recoveryReport.pausedWorkSessionIds ?? [],
      interruptedMessagesRecovered: app.recoveryReport.interruptedMessagesRecovered,
    },
  });
  console.log(`[personal-agent] ${listeningAt} Listening at ${app.server.url} (pid=${process.pid}, provider=${app.gateway.getProviderInfo().name}/${app.gateway.getProviderInfo().model})`);
  let exiting = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (exiting) return;
    exiting = true;
    console.log(`\n[personal-agent] ${new Date().toISOString()} Received ${signal} (pid=${process.pid}), shutting down cleanly...`);
    void app.shutdownGracefully(2000, `signal:${signal}`).finally(() => process.exit(0));
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
}
