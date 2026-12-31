import type {
  DreamEvolutionProposalDraft, DreamTracePainPoint, DreamUxFrictionEpisode, DreamUxReflectionFinding,
  DreamingAuditResult,
} from "./dreaming_contracts.ts";
import { sanitizeSingleLine } from "./dreaming_diagnostics.ts";

export interface DreamPromotedPreference {
  candidateId: string;
  wikiId: string;
  title: string;
  supportCount: number;
}

export interface DreamAcpResearchItem {
  agentId: string;
  nodeId: string;
  version: string | null;
  previousVersion: string | null;
  versionChangedAt: string | null;
}

export interface DreamAcpLowPassItem {
  agentId: string;
  nodeId: string;
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  reworkCount: number;
  passRate: number;
}

export interface DreamFeedbackSignal {
  id: string;
  source: "delivery_feedback" | "audit_event" | "turn_trace";
  taskId: string | null;
  ruleId: string | null;
  artifactId: string | null;
  kind: string;
  note: string | null;
  at: string;
}

export interface DreamReportSummary {
  runId: string;
  createdAt: string;
  windowHours: number;
  inputFingerprint: string;
  headSha: string | null;
  promotedCount: number;
  painPointCount: number;
  acpResearchCount: number;
  proposalCount: number;
  uxFrictionCount?: number;
  oneLineNotice: string | null;
}

export interface DreamReport {
  runId: string;
  traceId?: string | null;
  createdAt: string;
  windowHours: number;
  inputFingerprint: string;
  headSha: string | null;
  gitDiffStat: string;
  promotedPreferences: DreamPromotedPreference[];
  mergedCandidateGroups: number;
  supersededCandidateIds: string[];
  tracePainPoints: DreamTracePainPoint[];
  feedbackSignals: DreamFeedbackSignal[];
  acpResearchNeeded: DreamAcpResearchItem[];
  acpLowPassAgents: DreamAcpLowPassItem[];
  evolutionProposals: DreamEvolutionProposalDraft[];
  suggestions?: DreamEvolutionProposalDraft[];
  uxFrictionEpisodes?: DreamUxFrictionEpisode[];
  uxReflectionSummary?: string | null;
  uxReflectionFindings?: DreamUxReflectionFinding[];
  agenticAuditMeta?: {
    stepsUsed: number;
    toolCallsUsed: number;
    healthScore: number | null;
    truncated?: boolean;
    reportTruncated?: boolean;
    reportTruncationReason?: string;
    structuredRecovered?: boolean;
    structuredRecoveryFailed?: boolean;
    structuredExtractionTruncated?: boolean;
    structuredExtractionTruncationReason?: string;
  };
  capturedDecisionPointIds?: string[];
  oneLineNotice: string | null;
  notes: string[];
  reportJsonPath: string;
  reportMarkdownPath: string;
  reflectionMarkdownPath?: string;
}

function describeTruncationStatus(reason: string | undefined, target: "prose" | "extraction"): string {
  const normalized = reason?.trim().toLowerCase();
  const subject = target === "prose" ? "正文" : "结构化 JSON 补提取";
  switch (normalized) {
    case "length":
    case "max_tokens":
    case "max_output_tokens":
      return target === "prose" ? "正文输出触及上限已截断" : "结构化 JSON 补提取触及上限截断";
    case "model_context_window_exceeded":
      return `${subject}因模型上下文窗口超限已截断`;
    case "content_filter":
      return `${subject}因触发内容安全过滤已截断`;
    default:
      return target === "prose" ? "正文输出已截断" : "结构化 JSON 补提取已截断";
  }
}

function describeTruncationCauseForNote(reason?: string): string {
  switch (reason?.trim().toLowerCase()) {
    case "length":
    case "max_tokens":
    case "max_output_tokens":
      return "触及 token 上限";
    case "model_context_window_exceeded":
      return "触及模型上下文窗口上限";
    case "content_filter":
      return "触发内容安全过滤";
    default:
      return "发生截断";
  }
}

export function formatAgenticAuditCompleteness(audit: DreamingAuditResult): string | null {
  const reportTruncated = audit.reportTruncated ?? (audit.truncated === true && !audit.structuredExtractionTruncated);
  const structuredExtractionTruncated = audit.structuredExtractionTruncated === true;
  const structuredRecovered = audit.structuredRecovered === true;
  const structuredRecoveryFailed = audit.structuredRecoveryFailed === true;
  if (!reportTruncated && !structuredExtractionTruncated && !structuredRecovered && !structuredRecoveryFailed) {
    return null;
  }
  const proseStatus = reportTruncated
    ? describeTruncationStatus(audit.reportTruncationReason, "prose")
    : "正文完整";
  if (structuredExtractionTruncated) {
    const extractStatus = describeTruncationStatus(audit.structuredExtractionTruncationReason, "extraction");
    if (structuredRecovered) {
      return `${proseStatus}；${extractStatus}（部分恢复）`;
    }
    return `${proseStatus}；${extractStatus}，补提取失败（未完整恢复）`;
  }
  if (structuredRecovered) {
    return `${proseStatus}；结构化 JSON 已通过补提取恢复`;
  }
  if (structuredRecoveryFailed) {
    return `${proseStatus}；结构化 JSON 补提取失败（未完整恢复）`;
  }
  return `${proseStatus}；未触发结构化补提取，末尾结构化内容可能不完整`;
}

export function formatAgenticAuditNote(audit: DreamingAuditResult): string | null {
  const reportTruncated = audit.reportTruncated ?? (audit.truncated === true && !audit.structuredExtractionTruncated);
  const structuredExtractionTruncated = audit.structuredExtractionTruncated === true;
  const structuredRecovered = audit.structuredRecovered === true;
  const structuredRecoveryFailed = audit.structuredRecoveryFailed === true;
  if (!audit.truncated && !reportTruncated && !structuredExtractionTruncated && !structuredRecoveryFailed) {
    return null;
  }
  const proseCause = describeTruncationCauseForNote(audit.reportTruncationReason);
  const extractCause = describeTruncationCauseForNote(audit.structuredExtractionTruncationReason);
  if (reportTruncated && structuredRecovered && !structuredExtractionTruncated) {
    return `Agentic 审计正文输出${proseCause}（正文可能不完整），结构化 JSON 已通过补提取恢复。`;
  }
  if (reportTruncated && structuredExtractionTruncated) {
    return structuredRecovered
      ? `Agentic 审计正文输出${proseCause}且结构化补提取${extractCause}，正文可能不完整，结构化 JSON 仅部分恢复。`
      : `Agentic 审计正文输出${proseCause}且结构化补提取${extractCause}，补提取失败，结构化内容未完整恢复。`;
  }
  if (reportTruncated && structuredRecoveryFailed) {
    return `Agentic 审计正文输出${proseCause}（正文可能不完整），结构化 JSON 补提取失败，结构化内容未完整恢复。`;
  }
  if (!reportTruncated && structuredExtractionTruncated) {
    return structuredRecovered
      ? `Agentic 审计正文完整，但结构化补提取${extractCause}，结构化 JSON 仅部分恢复。`
      : `Agentic 审计正文完整，但结构化补提取${extractCause}且补提取失败，结构化内容未完整恢复。`;
  }
  if (!reportTruncated && structuredRecoveryFailed) {
    return "Agentic 审计正文完整，但结构化 JSON 补提取失败，结构化内容未完整恢复。";
  }
  return `Agentic 审计正文输出${proseCause}，未完成结构化补提取，正文及末尾结构化内容可能不完整。`;
}

export function renderReportMarkdown(report: DreamReport): string {
  const lines: string[] = [
    `# Alcor Dreaming Report · ${report.runId}`,
    "",
    `- Created At: ${report.createdAt}`,
    `- Window: past ${report.windowHours}h`,
    `- Input Fingerprint: \`${report.inputFingerprint}\``,
    `- Git HEAD: \`${report.headSha ?? "n/a"}\``,
    ...(report.oneLineNotice ? [`- One-Line Notice: ${report.oneLineNotice}`] : ["- One-Line Notice: (quiet run)"]),
    "",
  ];

  lines.push("## Promoted Preferences");
  if (report.promotedPreferences.length === 0) {
    lines.push("- (none)");
  } else {
    for (const p of report.promotedPreferences) {
      lines.push(`- **${p.title}** (\`${p.wikiId}\`, from \`${p.candidateId}\`, support=${p.supportCount})`);
    }
  }
  if (report.mergedCandidateGroups > 0) {
    lines.push(`- Merged duplicate candidate groups: ${report.mergedCandidateGroups} (superseded: ${report.supersededCandidateIds.join(", ") || "none"})`);
  }
  lines.push("");

  lines.push("## Trace Pain Points");
  if (report.tracePainPoints.length === 0) {
    lines.push("- (none)");
  } else {
    for (const tp of report.tracePainPoints) {
      const clsTag = tp.classification ? ` {${tp.classification}}` : "";
      const toolTag = tp.toolName ? ` tool=\`${tp.toolName}\`` : "";
      const avgTag = tp.avgDurationMs !== null ? ` avg=${tp.avgDurationMs}ms` : "";
      const waitTag = tp.approvalWaitMs ? ` approvalWait=${tp.approvalWaitMs}ms` : "";
      const sampleTag = tp.sampleMessage ? ` — ${tp.sampleMessage}` : "";
      lines.push(`- [${tp.errorCode}]${clsTag} (${tp.spanKind}/${tp.spanName}${toolTag}) x${tp.count}${avgTag}${waitTag} | traces: ${tp.traceIds.slice(0, 5).map((id) => `\`${id}\``).join(", ")}${sampleTag}`);
    }
  }
  lines.push("");

  const uxEpisodes = Array.isArray(report.uxFrictionEpisodes) ? report.uxFrictionEpisodes : [];
  const uxFindings = Array.isArray(report.uxReflectionFindings) ? report.uxReflectionFindings : [];
  const uxSummary = typeof report.uxReflectionSummary === "string" && report.uxReflectionSummary.trim()
    ? report.uxReflectionSummary.trim()
    : null;
  lines.push("## Conversation UX & Soft-Friction Review");
  if (uxEpisodes.length === 0 && uxFindings.length === 0 && !uxSummary) {
    lines.push("- (no soft-friction episodes detected)");
  } else {
    for (const ep of uxEpisodes) {
      const refs: string[] = [];
      if (ep.sessionId) refs.push(`session=\`${ep.sessionId}\``);
      if (ep.traceId) refs.push(`trace=\`${ep.traceId}\``);
      if (!ep.traceId && ep.messageId) refs.push(`msg=\`${ep.messageId}\``);
      if (refs.length === 0) refs.push(`ref=\`${ep.id}\``);
      const metrics: string[] = [];
      if (ep.toolCallCount > 0) metrics.push(`tools=${ep.toolCallCount}`);
      if (ep.maxToolDurationMs !== null && ep.maxToolDurationMs > 0) metrics.push(`maxTool=${ep.maxToolDurationMs}ms`);
      if (ep.durationMs !== null && ep.durationMs > 0) metrics.push(`dur=${ep.durationMs}ms`);
      const metricPart = metrics.length > 0 ? ` (${metrics.join(", ")})` : "";
      lines.push(`- [${ep.signals.join(", ")}] ${refs.join(" ")}${metricPart} — ${ep.summary}`);
      if (ep.userSnippet) {
        lines.push(`  - User: ${sanitizeSingleLine(ep.userSnippet, 240)}`);
      }
      if (ep.followUpUserSnippet) {
        lines.push(`  - Follow-up: ${sanitizeSingleLine(ep.followUpUserSnippet, 240)}`);
      }
    }
    if (uxSummary || uxFindings.length > 0) {
      lines.push("");
      lines.push("### UX Reflection Findings");
      if (uxSummary) {
        lines.push(`- Summary: ${uxSummary}`);
      }
      for (const f of uxFindings) {
        const areaTag = f.suggestedArea ? ` [${f.suggestedArea}]` : "";
        const evTag = f.evidenceRefs.length > 0 ? ` | evidence: ${f.evidenceRefs.map((r) => `\`${r}\``).join(", ")}` : "";
        lines.push(`- **${f.title}**${areaTag}${evTag}`);
        if (f.blindSpot) lines.push(`  - Blind spot: ${f.blindSpot}`);
        if (f.minimalImprovement) lines.push(`  - Minimal improvement: ${f.minimalImprovement}`);
      }
    }
  }
  lines.push("");

  lines.push("## ACP Capability Watchlist");
  if (report.acpResearchNeeded.length === 0 && report.acpLowPassAgents.length === 0) {
    lines.push("- (all tracked ACP agents stable)");
  } else {
    for (const item of report.acpResearchNeeded) {
      lines.push(`- Version changed: \`${item.nodeId}/${item.agentId}\` (${item.previousVersion ?? "unknown"} -> ${item.version ?? "unknown"})`);
    }
    for (const lp of report.acpLowPassAgents) {
      lines.push(`- Low empirical pass rate: \`${lp.nodeId}/${lp.agentId}\` (${lp.completedRuns}/${lp.totalRuns} ok = ${Math.round(lp.passRate * 100)}%, failed=${lp.failedRuns}, rework=${lp.reworkCount})`);
    }
  }
  lines.push("");

  if (report.suggestions?.length) {
    lines.push("## 建议池（仅供审阅）", ...report.suggestions.map(p => `- ${p.title} — ${p.summary} (${p.evidenceRefs.join(", ")})`), "");
  }
  lines.push("## Evidence-Backed Evolution Proposals");
  if (report.evolutionProposals.length === 0) {
    lines.push("- (none)");
  } else {
    for (const prop of report.evolutionProposals) {
      lines.push(`### [${prop.category}] ${prop.title}`);
      lines.push(`- Summary: ${prop.summary}`);
      lines.push(`- Rationale: ${prop.rationale}`);
      lines.push(`- Evidence: ${prop.evidenceRefs.map((r) => `\`${r}\``).join(", ")}`);
      if (prop.suggestedFiles.length > 0) {
        lines.push(`- Suggested Files: ${prop.suggestedFiles.map((f) => `\`${f}\``).join(", ")}`);
      }
      lines.push("");
    }
  }

  if (report.feedbackSignals.length > 0) {
    lines.push("## Recent Negative / Correction Feedback");
    for (const fb of report.feedbackSignals.slice(0, 15)) {
      lines.push(`- [${fb.source}/${fb.kind}] id=\`${fb.id}\`${fb.taskId ? ` task=\`${fb.taskId}\`` : ""}${fb.note ? ` — ${fb.note}` : ""}`);
    }
    lines.push("");
  }

  if (report.gitDiffStat.trim()) {
    lines.push("## Bounded Git Diff Summary");
    lines.push("```text");
    lines.push(report.gitDiffStat.trim());
    lines.push("```");
    lines.push("");
  }

  if (report.notes.length > 0) {
    lines.push("## Notes");
    for (const n of report.notes) {
      lines.push(`- ${n}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
