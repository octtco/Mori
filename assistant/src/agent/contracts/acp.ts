export interface AcpSessionModeOption {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpElicitationRequest {
  requestId: string | number;
  sessionId: string;
  mode: string;
  message: string;
  requestedSchema: unknown;
  toolCallId?: string;
}

export type AcpElicitationResponse =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" | "cancel" };

export interface AcpStructuredQuestion {
  id: string;
  question: string;
  multiSelect: boolean;
  options: Array<{ value: string; label: string; description?: string }>;
  allowsText: boolean;
  required?: boolean;
  fieldRequired?: boolean;
  otherRequired?: boolean;
  fieldKey: string | null;
  otherKey: string | null;
}

export interface AcpToolCallInfo {
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  toolCallId?: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
  locations?: Array<{ path?: string; line?: number }>;
  content?: Array<{ type?: string; path?: string; oldText?: string; newText?: string; text?: string; content?: { type?: string; text?: string } }>;
}

export interface AcpPermissionRequest {
  requestId: string | number;
  sessionId: string;
  title?: string;
  description?: string;
  toolCall?: AcpToolCallInfo;
  options: AcpPermissionOption[];
}

export type AcpAgentPresetId = "agy" | "claude_code" | "codex" | "opencode" | "pi" | "custom";

export interface AcpAgentProfile {
  agentId: AcpAgentPresetId;
  enabled: boolean;
  nodeId: string; // default "local" (future multi-device hub-and-spoke ready)
  roleTag: string; // e.g. "general_coding", "architecture_plan", "strict_review", "fast_iteration"
  binaryPath: string;
  customArgs: string;
  mode: "default" | "accept-edits" | "auto" | "plan";
  model: string;
  effort: "" | "low" | "medium" | "high" | "xhigh" | "max";
  sandbox: boolean;
  worktreeIsolation: boolean;
  timeoutSec: number;
}

export interface AcpAgentPresetMeta {
  id: AcpAgentPresetId;
  displayName: string;
  protocol: "acp_v1";
  defaultCommand: string;
  defaultArgs: readonly string[];
  envBinKey: string | null;
  extraCandidatePaths?: readonly string[];
  supportsFormElicitation?: boolean;
  detectPoisonedModelTable?: boolean;
  earlyUsageBeforeToolCall?: boolean;
  allowGeminiApiKey?: boolean;
  supportsSandboxFlag?: boolean;
  supportsSkipPermissionsFlag?: boolean;
  supportsLoginStatusCheck?: boolean;
  /** Verified ACP mode IDs advertised for foreground `trusted` (`autonomous`) execution, in priority order. */
  trustedModeCandidates?: readonly string[];
  installCommand: string;
  description: string;
}

export interface AcpAgentCommandConfig {
  agentId: AcpAgentPresetId;
  binaryPath?: string;
  customArgs?: readonly string[];
  sandbox?: boolean;
  dangerouslySkipPermissions?: boolean;
  extraArgs?: readonly string[];
}

export type AcpExecutionMode = "default" | "accept-edits" | "auto" | "plan";
export type AcpEffortLevel = "" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ResolvedAcpAgentConfig {
  agentId: AcpAgentPresetId;
  enabled: boolean;
  nodeId: string;
  roleTag: string;
  binaryPath?: string;
  customArgs: string[];
  mode: AcpExecutionMode;
  model?: string;
  effort: AcpEffortLevel;
  sandbox: boolean;
  worktreeIsolation: boolean;
  timeoutSec: number;
  dangerouslySkipPermissions: boolean;
}
