/**
 * Strict, generic structured review & acceptance contract.
 *
 * Used by Self-Evolution independent cross-model review (Phase 2) and designed
 * cleanly for direct reuse in general Work deliverable acceptance (Phase 4A):
 * - Parses ONLY `finalMessageText` via strict `JSON.parse` (zero Markdown/prose/brace heuristics).
 * - Rejects model-authored `verdict` fields; the host deterministically computes
 *   `approved = blockers.length === 0`.
 * - Separates `blocker` (blocks merge/completion, feeds revision) from `advisory`
 *   (preserved for human visibility without blocking approval).
 */

export type StructuredFindingSeverity = "blocker" | "advisory";

export interface StructuredReviewFinding {
  id: string;
  severity: StructuredFindingSeverity;
  file?: string;
  line?: number;
  issue: string;
  evidence: string;
  fix?: string;
}

export interface StructuredReviewReport {
  version: 1;
  summary: string;
  findings: StructuredReviewFinding[];
}

export type ReviewParseErrorCode =
  | "empty_final_message"
  | "invalid_json"
  | "invalid_root_type"
  | "unexpected_field"
  | "invalid_version"
  | "missing_summary"
  | "summary_too_long"
  | "invalid_findings_type"
  | "too_many_findings"
  | "invalid_finding_item";

export type StrictReviewParseResult =
  | { ok: true; report: StructuredReviewReport }
  | { ok: false; errorCode: ReviewParseErrorCode; error: string };

export interface ReviewProvenance {
  reviewerAgentId?: string | null;
  implementerAgentId?: string | null;
  workSessionId?: string | null;
  attemptId?: string | null;
  headSha?: string | null;
  patchSha256?: string | null;
  readonlyBoundaryVerified?: boolean;
}

export interface ReviewProvenanceRequirements {
  implementerAgentId?: string | null;
  expectedHeadSha?: string | null;
  expectedPatchSha256?: string | null;
  requireIndependentReviewer?: boolean;
  requireReadonlyVerified?: boolean;
}

export interface EvaluatedStructuredReview {
  ok: boolean;
  approved: boolean;
  verdict: "approved" | "changes_requested";
  protocolError: boolean;
  errorCode?: string;
  summary: string;
  findings: StructuredReviewFinding[];
  blockers: StructuredReviewFinding[];
  advisories: StructuredReviewFinding[];
  findingSummaries: string[];
  blockerSummaries: string[];
  advisorySummaries: string[];
  report?: StructuredReviewReport;
}

const ALLOWED_ROOT_KEYS = new Set(["version", "summary", "findings"]);
const ALLOWED_FINDING_KEYS = new Set(["id", "severity", "file", "line", "issue", "evidence", "fix"]);

const MAX_SUMMARY_CHARS = 2000;
const MAX_FINDINGS_DEFAULT = 50;
const MAX_ID_CHARS = 80;
const MAX_FILE_CHARS = 300;
const MAX_ISSUE_CHARS = 500;
const MAX_EVIDENCE_CHARS = 800;
const MAX_FIX_CHARS = 500;

function nonEmptyTrimmedString(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

/**
 * Strictly parses a `StructuredReviewReport` from the agent's clean `finalMessageText`.
 * Refuses Markdown code fences, surrounding prose, brace-scanning fallbacks, unknown fields,
 * and model-authored `verdict` fields so protocol ambiguity can never silently misclassify approval.
 */
export function parseStrictReviewReport(
  finalMessageText: string | null | undefined,
  options: { requireFile?: boolean; maxFindings?: number } = {},
): StrictReviewParseResult {
  const raw = typeof finalMessageText === "string" ? finalMessageText.trim() : "";
  if (!raw) {
    return {
      ok: false,
      errorCode: "empty_final_message",
      error: "评审最终回复为空（finalMessageText 为空，禁止回退读取过程叙述或历史消息）。",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errorCode: "invalid_json",
      error: `评审最终回复不是合法纯 JSON（禁止附带前后说明或 Markdown 代码块）：${msg}`,
    };
  }

  return validateStructuredReviewReport(parsed, options);
}

export function validateStructuredReviewReport(
  parsed: unknown,
  options: { requireFile?: boolean; maxFindings?: number } = {},
): StrictReviewParseResult {
  const requireFile = options.requireFile === true;
  const maxFindings = Math.max(1, Math.min(100, options.maxFindings ?? MAX_FINDINGS_DEFAULT));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      errorCode: "invalid_root_type",
      error: "评审 JSON 根节点必须是对象。",
    };
  }

  const root = parsed as Record<string, unknown>;
  for (const key of Object.keys(root)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      return {
        ok: false,
        errorCode: "unexpected_field",
        error: key === "verdict"
          ? "评审 JSON 禁止包含模型自报的 `verdict` 字段（审批结论必须由宿主基于 findings.severity 确定性计算）。"
          : `评审 JSON 包含未声明顶层字段 '${key}'。`,
      };
    }
  }

  if (root.version !== 1) {
    return {
      ok: false,
      errorCode: "invalid_version",
      error: `评审 JSON 的 version 必须为 1，实际为 ${JSON.stringify(root.version)}。`,
    };
  }

  if (typeof root.summary !== "string" || !root.summary.trim()) {
    return {
      ok: false,
      errorCode: "missing_summary",
      error: "评审 JSON 缺少非空字符串 summary。",
    };
  }
  const summary = root.summary.trim();
  if (summary.length > MAX_SUMMARY_CHARS) {
    return {
      ok: false,
      errorCode: "summary_too_long",
      error: `评审 summary 超出长度上限（${summary.length} > ${MAX_SUMMARY_CHARS}）。`,
    };
  }

  if (!Array.isArray(root.findings)) {
    return {
      ok: false,
      errorCode: "invalid_findings_type",
      error: "评审 JSON 的 findings 必须是数组。",
    };
  }
  if (root.findings.length > maxFindings) {
    return {
      ok: false,
      errorCode: "too_many_findings",
      error: `评审 findings 数量超限（${root.findings.length} > ${maxFindings}）。`,
    };
  }

  const findings: StructuredReviewFinding[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < root.findings.length; i += 1) {
    const item = root.findings[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, errorCode: "invalid_finding_item", error: `findings[${i}] 必须是对象。` };
    }
    const obj = item as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_FINDING_KEYS.has(key)) {
        return {
          ok: false,
          errorCode: "invalid_finding_item",
          error: `findings[${i}] 包含未声明字段 '${key}'。`,
        };
      }
    }
    const id = nonEmptyTrimmedString(obj.id, MAX_ID_CHARS);
    if (!id) {
      return { ok: false, errorCode: "invalid_finding_item", error: `findings[${i}].id 必须是非空字符串（≤${MAX_ID_CHARS} 字符）。` };
    }
    if (seenIds.has(id)) {
      return { ok: false, errorCode: "invalid_finding_item", error: `findings[${i}].id '${id}' 重复。` };
    }
    seenIds.add(id);

    if (obj.severity !== "blocker" && obj.severity !== "advisory") {
      return {
        ok: false,
        errorCode: "invalid_finding_item",
        error: `findings[${i}].severity 必须是 'blocker' 或 'advisory'，实际为 ${JSON.stringify(obj.severity)}。`,
      };
    }

    let file: string | undefined;
    if (obj.file !== undefined) {
      const cleanFile = nonEmptyTrimmedString(obj.file, MAX_FILE_CHARS);
      if (!cleanFile) {
        return { ok: false, errorCode: "invalid_finding_item", error: `findings[${i}].file 必须是非空字符串（≤${MAX_FILE_CHARS} 字符）。` };
      }
      file = cleanFile;
    } else if (requireFile) {
      return { ok: false, errorCode: "invalid_finding_item", error: `findings[${i}].file 在代码评审中为必填字段。` };
    }

    let line: number | undefined;
    if (obj.line !== undefined) {
      if (typeof obj.line !== "number" || !Number.isSafeInteger(obj.line) || obj.line < 1) {
        return { ok: false, errorCode: "invalid_finding_item", error: `findings[${i}].line 必须是正整数。` };
      }
      line = obj.line;
    }

    const issue = nonEmptyTrimmedString(obj.issue, MAX_ISSUE_CHARS);
    if (!issue) {
      return { ok: false, errorCode: "invalid_finding_item", error: `findings[${i}].issue 必须是非空字符串（≤${MAX_ISSUE_CHARS} 字符）。` };
    }

    const evidence = nonEmptyTrimmedString(obj.evidence, MAX_EVIDENCE_CHARS);
    if (!evidence) {
      return { ok: false, errorCode: "invalid_finding_item", error: `findings[${i}].evidence 必须是非空字符串（≤${MAX_EVIDENCE_CHARS} 字符）。` };
    }

    let fix: string | undefined;
    if (obj.fix !== undefined) {
      const cleanFix = nonEmptyTrimmedString(obj.fix, MAX_FIX_CHARS);
      if (!cleanFix) {
        return { ok: false, errorCode: "invalid_finding_item", error: `findings[${i}].fix 必须是非空字符串（≤${MAX_FIX_CHARS} 字符）。` };
      }
      fix = cleanFix;
    }

    findings.push({
      id,
      severity: obj.severity,
      ...(file !== undefined ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      issue,
      evidence,
      ...(fix !== undefined ? { fix } : {}),
    });
  }

  return {
    ok: true,
    report: {
      version: 1,
      summary,
      findings,
    },
  };
}

export function formatStructuredFindingLine(finding: StructuredReviewFinding): string {
  const loc = finding.file
    ? (finding.line ? `${finding.file}:${finding.line}` : finding.file)
    : "";
  const parts = [
    `[${finding.severity}]`,
    finding.id,
    loc ? `(${loc})` : "",
    finding.issue,
    finding.evidence ? `| 证据：${finding.evidence}` : "",
    finding.fix ? `| 建议：${finding.fix}` : "",
  ].filter(Boolean);
  return parts.join(" ");
}

/**
 * Evaluates a structured review/acceptance output together with host execution status
 * and provenance requirements. Deterministic host verdict: `approved = blockers.length === 0`.
 */
export function evaluateStructuredReview(params: {
  finalMessageText: string | null | undefined;
  executionOk: boolean;
  executionFailureSummary?: string | null;
  requireFile?: boolean;
  provenance?: ReviewProvenance;
  requirements?: ReviewProvenanceRequirements;
}): EvaluatedStructuredReview {
  const fail = (
    errorCode: string,
    summary: string,
    protocolError: boolean,
  ): EvaluatedStructuredReview => ({
    ok: false,
    approved: false,
    verdict: "changes_requested",
    protocolError,
    errorCode,
    summary,
    findings: [],
    blockers: [],
    advisories: [],
    findingSummaries: [errorCode],
    blockerSummaries: [],
    advisorySummaries: [],
  });

  if (!params.executionOk) {
    return fail(
      "review_session_not_completed",
      params.executionFailureSummary?.trim() || "评审执行未正常完成。",
      false,
    );
  }

  const req = params.requirements;
  const prov = params.provenance;
  if (req?.requireIndependentReviewer) {
    const impl = (req.implementerAgentId ?? prov?.implementerAgentId ?? "").trim().toLowerCase();
    const rev = (prov?.reviewerAgentId ?? "").trim().toLowerCase();
    if (!rev || !impl || rev === impl) {
      return fail(
        "reviewer_not_independent",
        `独立评审者身份校验失败（implementer='${impl || "missing"}', reviewer='${rev || "missing"}'）。`,
        false,
      );
    }
  }

  if (req?.requireReadonlyVerified && prov?.readonlyBoundaryVerified !== true) {
    return fail(
      "readonly_boundary_unverified",
      "独立评审未在已验证只读边界（readonly）内运行，拒绝采信评审结果。",
      false,
    );
  }

  if (req?.expectedHeadSha && (!prov?.headSha || prov.headSha !== req.expectedHeadSha)) {
    return fail(
      "patch_provenance_mismatch",
      `评审补丁 HEAD 不一致或缺失（expected=${req.expectedHeadSha.slice(0, 8)}, actual=${prov?.headSha ? prov.headSha.slice(0, 8) : "missing"}）。`,
      false,
    );
  }
  if (req?.expectedPatchSha256 && (!prov?.patchSha256 || prov.patchSha256 !== req.expectedPatchSha256)) {
    return fail(
      "patch_provenance_mismatch",
      "评审补丁 patchSha256 缺失或与当前已验证补丁不一致。",
      false,
    );
  }

  const parsed = parseStrictReviewReport(params.finalMessageText, { requireFile: params.requireFile });
  if (!parsed.ok) {
    return fail(parsed.errorCode, parsed.error, true);
  }

  const findings = parsed.report.findings;
  const blockers = findings.filter((f) => f.severity === "blocker");
  const advisories = findings.filter((f) => f.severity === "advisory");
  const approved = blockers.length === 0;
  return {
    ok: true,
    approved,
    verdict: approved ? "approved" : "changes_requested",
    protocolError: false,
    summary: parsed.report.summary,
    findings,
    blockers,
    advisories,
    findingSummaries: findings.map(formatStructuredFindingLine),
    blockerSummaries: blockers.map(formatStructuredFindingLine),
    advisorySummaries: advisories.map(formatStructuredFindingLine),
    report: parsed.report,
  };
}

/**
 * Shared prompt contract instructing any reviewer/verifier agent (evolution code review or
 * future Work deliverable acceptance) to emit strictly parseable JSON as its final message.
 */
export function formatStructuredReviewPromptContract(options: { requireFile?: boolean } = {}): string {
  const fileSpec = options.requireFile === true
    ? '"file":"相对路径","line":1,'
    : '"file":"可选相关路径",';
  return [
    "【严格输出契约】最终回复必须只包含单个合法 JSON 对象（严禁前后解释文字、严禁 Markdown ```json 代码块、严禁输出 verdict 字段，审批结论由宿主基于 severity 自动计算）：",
    `{"version":1,"summary":"简明评审结论","findings":[{"id":"F1","severity":"blocker",${fileSpec}"issue":"具体问题","evidence":"可复现事实/代码位置/日志证据","fix":"可选修复建议"}]}`,
    "severity 仅允许 blocker 或 advisory。id 不可重复。line 和 fix 可省略。",
    "- blocker：可复现需求未满足、数据/安全/红线风险、核心不变量违规、测试失败或明确触发路径的回归；",
    "- advisory：风格偏好、非阻塞简化或范围外建议（不会阻断通过，将保留展示给人工）。若无任何问题，findings 传 []。",
  ].join("\n");
}
