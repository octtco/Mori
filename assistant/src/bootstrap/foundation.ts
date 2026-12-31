import { resolveSideChatCapabilities } from "../agent/cognition/side_chat_policy.ts";
import type { WorkExecutorRouter } from "../agent/orchestration/executors/executor_router.ts";
import { AssistantBackupService } from "../agent/orchestration/forget_and_backup.ts";
import { reconcileEvolutionReloadOnStartup } from "../agent/orchestration/evolution_reload.ts";
import { getCurrentTraceContext } from "../agent/observability/trace_context.ts";
import { TraceQueryService } from "../agent/observability/trace_queries.ts";
import { TraceStore } from "../agent/observability/trace_store.ts";
import { CredentialBroker } from "../kernel/cred_broker.ts";
import { KernelDatabase, runStartupRecovery } from "../kernel/db.ts";
import type { KernelGateway } from "../kernel/gateway.ts";
import type { AssistantConfig, BootstrapOverrides } from "./types.ts";

export function createFoundation(
  config: AssistantConfig,
  overrides: Pick<BootstrapOverrides, "env" | "deviceIdentity" | "secretStore" | "debugWireCapture">,
) {
  const startedAt = new Date().toISOString();
  const env = overrides.env ?? process.env;

  const db = new KernelDatabase({
    dataDir: config.dataDir,
    migrationsDir: config.migrationsDir,
    maxBackups: config.maxBackups,
    getTraceContext: () => getCurrentTraceContext(),
  });
  reconcileEvolutionReloadOnStartup(db);
  db.ensureLocalDeviceIdentity({
    deviceId: overrides.deviceIdentity?.deviceId ?? env.ASSISTANT_DEVICE_ID?.trim(),
    label: overrides.deviceIdentity?.label ?? env.ASSISTANT_DEVICE_NAME?.trim(),
    platform: overrides.deviceIdentity?.platform,
  });
  const backupService = new AssistantBackupService(db, config.maxBackups);
  const interrupted = db.raw.query<{ id: string }, []>("SELECT id FROM sessions WHERE kind='work' AND status='active'").all();
  const recoveryReport = runStartupRecovery(db);
  const credBroker = new CredentialBroker(env, { store: overrides.secretStore, dataDir: config.dataDir });

  let gatewayRef: KernelGateway | null = null;
  let executorRouterRef: WorkExecutorRouter | null = null;
  const wireMode = env.ALCOR_TRACE_CAPTURE_WIRE ?? env.MORI_TRACE_CAPTURE_WIRE;
  const rawDebugWire = overrides.debugWireCapture ?? (wireMode === "off" || wireMode === "24h" ? wireMode : "errors_only");
  const getDynamicSecrets = (): string[] => {
    const vals = credBroker.getSecretsForRedaction();
    if (env.ASSISTANT_API_TOKEN?.trim()) vals.push(env.ASSISTANT_API_TOKEN.trim());
    return vals;
  };
  const traceStore = new TraceStore({
    allowGlobalDiagnostics: id => resolveSideChatCapabilities(db.getSession(id)).allowGlobalDiagnostics,
    dataDir: config.dataDir,
    debugWireCapture: rawDebugWire,
    getDynamicSecrets,
    fingerprintProvider: () => {
      const migrations = db.getAppliedMigrations().map((m) => String(m.version)).join(",") || "0";
      const slots: Record<string, { provider: string; model: string; scope: string; reasoningEffort?: string; inherited?: boolean }> = {};
      if (gatewayRef) {
        for (const slot of ["companion", "worker", "utility"] as const) {
          const info = gatewayRef.getSlotInfo(slot);
          slots[slot] = {
            provider: info.name,
            model: info.model,
            scope: info.channelDataScope,
            reasoningEffort: info.reasoningEffort,
            inherited: info.inherited,
          };
        }
      }
      const acpAgents: Record<string, { codingExecutor?: string; agentId: string; enabled?: boolean; nodeId?: string; roleTag?: string; mode?: string; sandbox?: boolean; worktreeIsolation?: boolean; version?: string | null; protocol?: string | null }> = {};
      if (executorRouterRef) {
        const execCfg = executorRouterRef.getSettings();
        for (const [agentId, profile] of Object.entries(execCfg.acpProfiles)) {
          if (!profile.enabled && agentId !== execCfg.acpAgentId) continue;
          acpAgents[agentId] = {
            codingExecutor: execCfg.codingExecutor,
            agentId,
            enabled: profile.enabled,
            nodeId: profile.nodeId,
            roleTag: profile.roleTag,
            mode: profile.mode,
            sandbox: profile.sandbox,
            worktreeIsolation: profile.worktreeIsolation,
          };
        }
      }
      return {
        schemaVersion: migrations,
        modelSlots: slots,
        acpAgents,
        featureFlags: {
          autoLearningEnabled: db.getState("auto_learning_enabled") !== "false",
          proactiveOutreachEnabled: db.getState("proactive_outreach_enabled") !== "false",
          webUtilityDistillation: db.getState("web_utility_distillation") === "true",
          debugWireCapture: rawDebugWire,
        },
      };
    },
  });
  const traceQueries = new TraceQueryService(traceStore, (lim) => db.listAuditEvents(lim));

  // Fingerprints are available during startup, before both live sources are attached.
  return {
    startedAt, env, db, backupService, interrupted, recoveryReport, credBroker, getDynamicSecrets, traceStore, traceQueries,
    bindGateway(gateway: KernelGateway) { gatewayRef = gateway; },
    bindExecutorRouter(router: WorkExecutorRouter) { executorRouterRef = router; },
  };
}
