import { createHash } from "node:crypto";
import type { PermissionPolicyManager, TrustProfile } from "../core/permission_policy.ts";
import type { TaskExecutionRequest } from "../extensions/types.ts";
import type { ResolvedAcpAgentConfig } from "../orchestration/executors/acp_executor.ts";
import { getAcpAgentPreset } from "../orchestration/executors/acp_registry.ts";
import type { ExecutionModeIntent } from "./execution_boundary.ts";

export type ExecutionSource = "user_turn" | "routine" | "api" | "evolution" | "evolution_review";

export interface ResolvedExecutionPolicy {
  source: ExecutionSource;
  agentId: string;
  canonicalCwd: string;
  workspaceStrategy: "original" | "managed" | "provided";
  executionMode: ExecutionModeIntent;
  trustedModeCandidates?: readonly string[];
  trustProfile: TrustProfile;
  sandbox: boolean;
  dangerouslySkipPermissions: boolean;
  requireVerifiedBoundary: boolean;
  enforceRoots: boolean;
  policyRevision: string;
}

export function resolveExecutionPolicy(
  request: TaskExecutionRequest, agent: ResolvedAcpAgentConfig, canonicalCwd: string, policy?: PermissionPolicyManager,
): ResolvedExecutionPolicy {
  const source = request.sourceKind ?? "api";
  const evolution = source === "evolution" || source === "evolution_review";
  const readonly = source === "evolution_review" || request.executionModeIntent === "readonly" || agent.mode === "plan";
  const forced = evolution || request.requireVerifiedBoundary === true;
  const isolate = agent.worktreeIsolation || request.executionModeIntent === "workspace_write" || (forced && !readonly);
  const workspaceStrategy = request.worktreePath ? "provided" : isolate ? "managed" : "original";
  const snapshot = policy?.getSnapshot();
  const trustProfile = snapshot?.profile ?? "balanced";
  const tool = policy?.toolRule("acp");
  const restricted = snapshot?.rules.some(rule => rule.decision !== "allow")
    || (tool && (!tool.enabled || tool.mode === "deny" || tool.mode === "single_approval"));
  const preset = getAcpAgentPreset(agent.agentId);
  const trustedModes = preset.trustedModeCandidates ?? [];
  // A resumed exact grant must pass through the permission callback to be consumed.
  const trusted = source === "user_turn" && trustProfile === "autonomous" && !restricted && !readonly && !forced && !request.approvalGrantId
    && workspaceStrategy === "original" && request.executionModeIntent !== "host_default"
    && trustedModes.length > 0;
  let executionMode: ExecutionModeIntent = "host_default";
  if (readonly) executionMode = "readonly";
  else if (workspaceStrategy !== "original") executionMode = "workspace_write";
  else if (trusted) executionMode = "trusted";

  return {
    source, agentId: agent.agentId, canonicalCwd, workspaceStrategy, executionMode,
    ...(trusted ? { trustedModeCandidates: trustedModes } : {}),
    trustProfile,
    sandbox: !trusted && (forced || agent.sandbox),
    dangerouslySkipPermissions: trusted && preset.supportsSkipPermissionsFlag === true,
    requireVerifiedBoundary: forced || readonly || request.executionModeIntent === "workspace_write" || workspaceStrategy === "provided",
    enforceRoots: forced || readonly || request.executionModeIntent === "workspace_write" || agent.worktreeIsolation,
    policyRevision: createHash("sha256").update(JSON.stringify([snapshot, tool, agent])).digest("hex"),
  };
}
