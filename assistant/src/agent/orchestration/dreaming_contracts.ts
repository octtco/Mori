import type { DecisionPointRubric } from "../eval/decision_point_store.ts";

export interface RootCause {
  rootCauseKey?: string;
  subsystem?: string;
  failureClass?: string;
  entrypoint?: string;
  invariant?: string;
}

export type DreamPainPointClassification =
  | "config_or_credential_error"
  | "expected_human_wait"
  | "provider_transient_error"
  | "client_connectivity"
  | "cache_efficiency_issue"
  | "runtime_bug";

export type DreamUxFrictionSignalKind =
  | "user_correction_or_frustration"
  | "high_step_or_empty_tool_loop"
  | "slow_user_turn"
  | "builtin_capability_web_lookup"
  | "defensive_policy_change"
  | "unacted_delegation_dump"
  | "repeated_identical_tool_error"
  | "truncated_claim_mismatch"
  | "unnecessary_inline_card";

export interface DreamUxFrictionEpisode {
  id: string;
  signals: DreamUxFrictionSignalKind[];
  sessionId: string | null;
  traceId: string | null;
  messageId: string | null;
  at: string;
  durationMs: number | null;
  toolCallCount: number;
  maxToolDurationMs: number | null;
  toolsUsed: string[];
  userSnippet: string | null;
  assistantSnippet: string | null;
  followUpUserSnippet: string | null;
  summary: string;
  severity: number;
}

export interface DreamUxReflectionFinding {
  title: string;
  blindSpot: string;
  minimalImprovement: string;
  evidenceRefs: string[];
  suggestedArea?: string;
}

export interface DreamDecisionPointCandidate {
  episodeId: string;
  title?: string;
  rubric: Partial<DecisionPointRubric>;
}

export interface DreamUxReflectionResult {
  summary: string | null;
  findings: DreamUxReflectionFinding[];
  decisionPointCandidates?: DreamDecisionPointCandidate[];
  truncated?: boolean;
}

export interface DreamTracePainPoint {
  key: string;
  traceId: string;
  traceIds: string[];
  errorCode: string;
  toolName: string | null;
  spanKind: string;
  spanName: string;
  count: number;
  avgDurationMs: number | null;
  sampleMessage: string | null;
  classification?: DreamPainPointClassification;
  approvalWaitMs?: number | null;
}

export type DreamProposalCategory = "memory_or_prompt" | "agent_code_fix" | "acp_routing";

export interface DreamEvolutionProposalDraft extends RootCause {
  occurrences?: number;
  title: string;
  category: DreamProposalCategory;
  summary: string;
  rationale: string;
  evidenceRefs: string[];
  suggestedFiles: string[];
}

export interface DreamingAuditRunInput {
  windowHours: number;
  nowDate: Date;
  headSha: string | null;
  painPoints?: readonly DreamTracePainPoint[];
  uxFrictionEpisodes?: readonly DreamUxFrictionEpisode[];
}

export interface DreamingAuditDecisionPointCandidate {
  sessionId: string;
  messageId: string;
  traceId?: string | null;
  title?: string;
  rubric: Partial<DecisionPointRubric>;
}

export interface DreamingAuditResult {
  ok: boolean;
  markdownReport: string | null;
  summary: string | null;
  healthScore: number | null;
  findings: DreamUxReflectionFinding[];
  decisionPointCandidates: DreamingAuditDecisionPointCandidate[];
  evolutionProposals: DreamEvolutionProposalDraft[];
  stepsUsed: number;
  toolCallsUsed: number;
  truncated?: boolean;
  reportTruncated?: boolean;
  reportTruncationReason?: string;
  structuredRecovered?: boolean;
  structuredRecoveryFailed?: boolean;
  structuredExtractionTruncated?: boolean;
  structuredExtractionTruncationReason?: string;
  error?: string;
}

export interface DreamAuditor {
  runAudit(input: DreamingAuditRunInput): Promise<DreamingAuditResult>;
}
