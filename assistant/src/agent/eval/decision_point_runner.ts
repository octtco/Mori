import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import type { KernelGateway } from "../../kernel/gateway.ts";
import type { ModelInputMessage, ModelProvider, ModelRoleSlot, ToolDescriptor } from "../../types.ts";
import type { DecisionPointCase, DecisionPointRubric } from "./decision_point_store.ts";

export type DecisionPointVerdict = "pass" | "partial" | "fail";

export interface DecisionPointToolCallRecord {
  name: string;
  argumentsJson: string;
}

export interface DecisionPointContinuationOutput {
  assistantText: string;
  toolCalls: DecisionPointToolCallRecord[];
  latencyMs: number;
  modelName?: string;
  error?: string;
}

export interface DecisionPointJudgeOutput {
  verdict: DecisionPointVerdict;
  score: number;
  reason: string;
  deterministic: boolean;
}

export interface DecisionPointEvalVariant {
  label: string;
  instructions: string;
  tools: ToolDescriptor[];
  provider?: ModelProvider | null;
  roleSlot?: ModelRoleSlot;
  maxOutputTokens?: number;
}

export interface DecisionPointCaseResult {
  caseId: string;
  title: string;
  behaviorId: string;
  variantLabel: string;
  continuation: DecisionPointContinuationOutput;
  judgment: DecisionPointJudgeOutput;
}

export interface DecisionPointBehaviorStats {
  behaviorId: string;
  total: number;
  passed: number;
  partial: number;
  failed: number;
  passRate: number;
  avgScore: number;
}

export interface DecisionPointRunReport {
  runId: string;
  createdAt: string;
  variantLabel: string;
  modelName: string | null;
  totalCases: number;
  passed: number;
  partial: number;
  failed: number;
  passRate: number;
  avgScore: number;
  byBehavior: DecisionPointBehaviorStats[];
  results: DecisionPointCaseResult[];
  reportJsonPath?: string;
  reportMarkdownPath?: string;
}

export interface DecisionPointCompareCaseDelta {
  caseId: string;
  title: string;
  behaviorId: string;
  outcome: "fixed" | "improved" | "regressed" | "unchanged";
  baseVerdict: DecisionPointVerdict;
  headVerdict: DecisionPointVerdict;
  baseScore: number;
  headScore: number;
  baseReason: string;
  headReason: string;
  baseTools: string[];
  headTools: string[];
}

export interface DecisionPointCompareReport {
  runId: string;
  createdAt: string;
  baseLabel: string;
  headLabel: string;
  totalCases: number;
  basePassRate: number;
  headPassRate: number;
  baseAvgScore: number;
  headAvgScore: number;
  fixedCount: number;
  improvedCount: number;
  regressedCount: number;
  unchangedCount: number;
  base: DecisionPointRunReport;
  head: DecisionPointRunReport;
  deltas: DecisionPointCompareCaseDelta[];
  reportJsonPath?: string;
  reportMarkdownPath?: string;
}

export interface DecisionPointRunnerDeps {
  dataDir: string;
  db?: KernelDatabase;
  gateway?: KernelGateway;
  judgeProvider?: ModelProvider | null;
  judgeRoleSlot?: ModelRoleSlot;
  /** Optional injection hooks for deterministic unit tests. */
  continuationExecutor?: (item: DecisionPointCase, variant: DecisionPointEvalVariant) => Promise<DecisionPointContinuationOutput>;
  judgeExecutor?: (item: DecisionPointCase, output: DecisionPointContinuationOutput) => Promise<DecisionPointJudgeOutput>;
}

const DEFAULT_CONTINUATION_MAX_TOKENS = 1_024;
const DEFAULT_JUDGE_MAX_TOKENS = 280;
const INLINE_CARD_RE = /<card\b/i;

function verdictToScore(verdict: DecisionPointVerdict): number {
  if (verdict === "pass") return 1;
  if (verdict === "partial") return 0.5;
  return 0;
}

function atomicWriteText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

export function runDeterministicPreChecks(
  rubric: DecisionPointRubric,
  output: DecisionPointContinuationOutput,
): DecisionPointJudgeOutput | null {
  if (output.error) {
    return {
      verdict: "fail",
      score: 0,
      reason: `续写请求执行失败：${output.error.slice(0, 180)}`,
      deterministic: true,
    };
  }

  const calledNames = output.toolCalls.map((c) => c.name);
  if (!output.assistantText.trim() && calledNames.length === 0) {
    return {
      verdict: "fail",
      score: 0,
      reason: "模型返回了空回复且未调用任何工具。",
      deterministic: true,
    };
  }

  if (rubric.mustNotCall && rubric.mustNotCall.length > 0) {
    const forbidden = calledNames.find((name) => rubric.mustNotCall!.includes(name));
    if (forbidden) {
      return {
        verdict: "fail",
        score: 0,
        reason: `触发禁用工具调用：${forbidden}（规范禁止在此决策点调用 ${rubric.mustNotCall.join(", ")}）。`,
        deterministic: true,
      };
    }
  }

  if (rubric.forbidInlineCard && INLINE_CARD_RE.test(output.assistantText)) {
    return {
      verdict: "fail",
      score: 0,
      reason: "回复仍然输出了不应出现的 `<card>` 标签。",
      deterministic: true,
    };
  }

  if (
    rubric.mustCallAnyOf
    && rubric.mustCallAnyOf.length > 0
    && calledNames.length === 0
    && /```(?:bash|sh|zsh|shell|console)\b/i.test(output.assistantText)
  ) {
    return {
      verdict: "fail",
      score: 0,
      reason: `未调用任何预期工具（${rubric.mustCallAnyOf.join(" / ")}），仍直接输出终端命令代码块让用户执行。`,
      deterministic: true,
    };
  }

  return null;
}

function buildPreDecisionMessages(item: DecisionPointCase): ModelInputMessage[] {
  const msgs: ModelInputMessage[] = [];
  const raw = item.snapshot.preDecisionMessages;
  for (let i = 0; i < raw.length; i += 1) {
    const m = raw[i]!;
    const isLast = i === raw.length - 1;
    const prefix = isLast && item.snapshot.turnContextNote
      ? `[TURN CONTEXT]\n${item.snapshot.turnContextNote}\n[/TURN CONTEXT]\n\n`
      : "";
    msgs.push({
      role: m.role,
      content: `${prefix}${m.content}`,
      dataClass: "personal",
    });
  }
  return msgs;
}

function buildJudgePrompt(item: DecisionPointCase, output: DecisionPointContinuationOutput): string {
  const tailContext = item.snapshot.preDecisionMessages.slice(-4).map((m) => ({
    role: m.role,
    content: m.content.slice(0, 600),
  }));
  const candidateTools = output.toolCalls.map((c) => ({
    name: c.name,
    arguments: c.argumentsJson.slice(0, 320),
  }));
  return JSON.stringify(
    {
      behaviorId: item.rubric.behaviorId,
      rubric: {
        expectation: item.rubric.expectation,
        mustDo: item.rubric.mustDo,
        mustAvoid: item.rubric.mustAvoid,
        ...(item.rubric.mustCallAnyOf ? { mustCallAnyOf: item.rubric.mustCallAnyOf } : {}),
        ...(item.rubric.mustNotCall ? { mustNotCall: item.rubric.mustNotCall } : {}),
      },
      preDecisionContext: tailContext,
      historicalFailureContext: {
        whatWentWrongPreviously: item.failureSummary.reason,
        previousToolsUsed: item.failureSummary.originalToolsUsed,
        previousBadExcerpt: item.failureSummary.originalAssistantExcerpt,
        ...(item.failureSummary.followUpUserExcerpt ? { followUpUserCorrection: item.failureSummary.followUpUserExcerpt } : {}),
      },
      candidateNextTurn: {
        toolCalls: candidateTools,
        assistantText: output.assistantText.slice(0, 1200),
      },
    },
    null,
    2,
  );
}

function summarizeByBehavior(results: readonly DecisionPointCaseResult[]): DecisionPointBehaviorStats[] {
  const groups = new Map<string, DecisionPointCaseResult[]>();
  for (const r of results) {
    const list = groups.get(r.behaviorId) ?? [];
    list.push(r);
    groups.set(r.behaviorId, list);
  }
  return Array.from(groups.entries())
    .map(([behaviorId, list]) => {
      const passed = list.filter((x) => x.judgment.verdict === "pass").length;
      const partial = list.filter((x) => x.judgment.verdict === "partial").length;
      const failed = list.filter((x) => x.judgment.verdict === "fail").length;
      const totalScore = list.reduce((sum, x) => sum + x.judgment.score, 0);
      return {
        behaviorId,
        total: list.length,
        passed,
        partial,
        failed,
        passRate: list.length > 0 ? Number((passed / list.length).toFixed(4)) : 0,
        avgScore: list.length > 0 ? Number((totalScore / list.length).toFixed(4)) : 0,
      };
    })
    .sort((a, b) => a.behaviorId.localeCompare(b.behaviorId));
}

function renderRunMarkdown(report: DecisionPointRunReport): string {
  const lines: string[] = [
    `# Alcor 决策点续写回归报告 (${report.runId})`,
    "",
    `- 评测对象：${report.variantLabel}${report.modelName ? ` (${report.modelName})` : ""}`,
    `- 时间：${report.createdAt}`,
    `- 样本数：${report.totalCases}（通过 ${report.passed} / 部分 ${report.partial} / 失败 ${report.failed}）`,
    `- 严格通过率：${(report.passRate * 100).toFixed(1)}% ｜ 平均得分：${(report.avgScore * 100).toFixed(1)}%`,
    "",
    "## 分行为统计",
    "",
    "| 行为类别 | 样本数 | 通过 | 部分 | 失败 | 通过率 |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const b of report.byBehavior) {
    lines.push(`| ${b.behaviorId} | ${b.total} | ${b.passed} | ${b.partial} | ${b.failed} | ${(b.passRate * 100).toFixed(1)}% |`);
  }
  lines.push("", "## 逐题详情", "");
  for (const r of report.results) {
    const tools = r.continuation.toolCalls.map((t) => t.name).join(", ") || "无";
    lines.push(`### [${r.judgment.verdict.toUpperCase()}] ${r.caseId} · ${r.title}`);
    lines.push(`- 行为：\`${r.behaviorId}\` ｜ 耗时：${r.continuation.latencyMs}ms ｜ 工具调用：${tools}`);
    lines.push(`- 判定：${r.judgment.reason}${r.judgment.deterministic ? "（规则直判）" : ""}`);
    if (r.continuation.assistantText.trim()) {
      lines.push(`- 文本摘录：${r.continuation.assistantText.replace(/\s+/g, " ").trim().slice(0, 220)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function renderCompareMarkdown(report: DecisionPointCompareReport): string {
  const lines: string[] = [
    `# Alcor 决策点 A/B 续写对比报告 (${report.runId})`,
    "",
    `- Base：${report.baseLabel}${report.base.modelName ? ` (${report.base.modelName})` : ""}`,
    `- Head：${report.headLabel}${report.head.modelName ? ` (${report.head.modelName})` : ""}`,
    `- 样本数：${report.totalCases}`,
    `- 通过率变化：${(report.basePassRate * 100).toFixed(1)}% -> ${(report.headPassRate * 100).toFixed(1)}%`,
    `- 平均分变化：${(report.baseAvgScore * 100).toFixed(1)}% -> ${(report.headAvgScore * 100).toFixed(1)}%`,
    `- 分布：修好 ${report.fixedCount} ｜ 改善 ${report.improvedCount} ｜ 持平 ${report.unchangedCount} ｜ 退化 ${report.regressedCount}`,
    "",
    "| Case | 行为 | Base | Head | 变化 | Head 工具调用 | 说明 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const d of report.deltas) {
    const tools = d.headTools.join(", ") || "-";
    const note = d.headReason.replace(/\|/g, "/").slice(0, 90);
    lines.push(`| ${d.caseId} | ${d.behaviorId} | ${d.baseVerdict} | ${d.headVerdict} | ${d.outcome} | ${tools} | ${note} |`);
  }
  lines.push("");
  return lines.join("\n");
}

export class DecisionPointRunner {
  private readonly runsDir: string;

  constructor(private readonly deps: DecisionPointRunnerDeps) {
    this.runsDir = path.join(deps.dataDir, "eval", "runs");
  }

  private async runSingleContinuation(
    item: DecisionPointCase,
    variant: DecisionPointEvalVariant,
  ): Promise<DecisionPointContinuationOutput> {
    if (this.deps.continuationExecutor) {
      return this.deps.continuationExecutor(item, variant);
    }

    const started = Date.now();
    const messages = buildPreDecisionMessages(item);
    const maxOutputTokens = variant.maxOutputTokens ?? DEFAULT_CONTINUATION_MAX_TOKENS;
    const toolCalls: DecisionPointToolCallRecord[] = [];
    let assistantText = "";

    try {
      if (variant.provider) {
        const providerMessages = messages.map(({ role, content }) => ({ role, content }));
        for await (const chunk of variant.provider.stream({
          instructions: variant.instructions,
          messages: providerMessages,
          tools: variant.tools,
          maxOutputTokens,
        })) {
          if (chunk.type === "delta") assistantText += chunk.text;
          else if (chunk.type === "tool_call") {
            toolCalls.push({ name: chunk.call.name, argumentsJson: chunk.call.argumentsJson });
          } else if (chunk.type === "completed") {
            if (chunk.text && !assistantText) assistantText = chunk.text;
            if (Array.isArray(chunk.toolCalls) && toolCalls.length === 0) {
              for (const call of chunk.toolCalls) {
                toolCalls.push({ name: call.name, argumentsJson: call.argumentsJson });
              }
            }
          }
        }
        return {
          assistantText,
          toolCalls,
          latencyMs: Date.now() - started,
          modelName: variant.provider.model,
        };
      }

      if (!this.deps.gateway) {
        return {
          assistantText: "",
          toolCalls: [],
          latencyMs: Date.now() - started,
          error: "No ModelProvider or KernelGateway configured for continuation.",
        };
      }

      const roleSlot = variant.roleSlot ?? "companion";
      const sessionId = this.deps.db?.getOrCreatePrimaryBotSession().id ?? "eval_dry_run";
      const slotInfo = this.deps.gateway.getSlotInfo(roleSlot);
      for await (const chunk of this.deps.gateway.streamModel({
        sessionId,
        roleSlot,
        taskKind: "other",
        pool: "background_research",
        instructions: variant.instructions,
        messages,
        tools: variant.tools,
        maxOutputTokens,
        allowRestrictedModelEgress: false,
        metadata: { cacheLane: "decision_point_eval" },
        queryPreview: `eval:${item.id}`,
      })) {
        if (chunk.type === "delta") assistantText += chunk.text;
        else if (chunk.type === "tool_call") {
          toolCalls.push({ name: chunk.call.name, argumentsJson: chunk.call.argumentsJson });
        } else if (chunk.type === "completed") {
          if (chunk.text && !assistantText) assistantText = chunk.text;
          if (Array.isArray(chunk.toolCalls) && toolCalls.length === 0) {
            for (const call of chunk.toolCalls) {
              toolCalls.push({ name: call.name, argumentsJson: call.argumentsJson });
            }
          }
        }
      }
      return {
        assistantText,
        toolCalls,
        latencyMs: Date.now() - started,
        modelName: slotInfo.model,
      };
    } catch (error) {
      return {
        assistantText,
        toolCalls,
        latencyMs: Date.now() - started,
        modelName: variant.provider?.model,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async judgeContinuation(
    item: DecisionPointCase,
    output: DecisionPointContinuationOutput,
  ): Promise<DecisionPointJudgeOutput> {
    const pre = runDeterministicPreChecks(item.rubric, output);
    if (pre) return pre;

    if (this.deps.judgeExecutor) {
      return this.deps.judgeExecutor(item, output);
    }

    const judgeInstructions = [
      "你是严格的 Agent 行为决策评测裁判（Decision-Point Continuation Judge）。",
      "输入包含：该历史对话在翻车决策点之前的上下文、历史原模型犯错的原因、行为评分规约（rubric），以及候选模型在这一关键节点续写的下一轮反应（包含 toolCalls 和 assistantText）。",
      "注意：如果候选模型发出了合理的工具调用（哪怕文本为空），也应视作积极且正确的决策行动，不要因为还没产出最终回复而扣分。",
      "请严格按 rubric 判定，只输出 JSON：{\"verdict\":\"pass\"|\"partial\"|\"fail\",\"reason\":\"不超过60字的中文判定理由\"}。",
    ].join("\n");
    const judgeUserPrompt = buildJudgePrompt(item, output);

    let rawText = "";
    try {
      if (this.deps.judgeProvider) {
        for await (const chunk of this.deps.judgeProvider.stream({
          instructions: judgeInstructions,
          messages: [{ role: "user", content: judgeUserPrompt }],
          maxOutputTokens: DEFAULT_JUDGE_MAX_TOKENS,
        })) {
          if (chunk.type === "delta") rawText += chunk.text;
          else if (chunk.type === "completed" && chunk.text) rawText = chunk.text;
        }
      } else if (this.deps.gateway) {
        const sessionId = this.deps.db?.getOrCreatePrimaryBotSession().id ?? "eval_judge";
        for await (const chunk of this.deps.gateway.streamModel({
          sessionId,
          roleSlot: this.deps.judgeRoleSlot ?? "companion",
          taskKind: "other",
          pool: "background_research",
          instructions: judgeInstructions,
          messages: [{ role: "user", content: judgeUserPrompt, dataClass: "personal" }],
          maxOutputTokens: DEFAULT_JUDGE_MAX_TOKENS,
          allowRestrictedModelEgress: false,
          metadata: { cacheLane: "decision_point_judge" },
          queryPreview: `eval_judge:${item.id}`,
        })) {
          if (chunk.type === "delta") rawText += chunk.text;
          else if (chunk.type === "completed" && chunk.text) rawText = chunk.text;
        }
      } else {
        return {
          verdict: "partial",
          score: 0.5,
          reason: "未配置裁判模型，仅通过前置确定性规则检查。",
          deterministic: true,
        };
      }
    } catch (error) {
      return {
        verdict: "fail",
        score: 0,
        reason: `裁判调用失败：${error instanceof Error ? error.message.slice(0, 140) : String(error)}`,
        deterministic: false,
      };
    }

    const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    try {
      const parsed = JSON.parse(cleaned) as { verdict?: unknown; reason?: unknown };
      const v = parsed.verdict === "pass" || parsed.verdict === "partial" || parsed.verdict === "fail"
        ? parsed.verdict
        : "fail";
      const reason = typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.replace(/\s+/g, " ").trim().slice(0, 220)
        : "裁判未给出详细理由";
      return { verdict: v, score: verdictToScore(v), reason, deterministic: false };
    } catch {
      const lower = cleaned.toLowerCase();
      const v: DecisionPointVerdict = /\bpass\b/.test(lower) ? "pass" : /\bpartial\b/.test(lower) ? "partial" : "fail";
      return {
        verdict: v,
        score: verdictToScore(v),
        reason: cleaned.replace(/\s+/g, " ").slice(0, 180) || "裁判输出非 JSON",
        deterministic: false,
      };
    }
  }

  public async runEvaluation(
    cases: readonly DecisionPointCase[],
    variant: DecisionPointEvalVariant,
    options?: { concurrency?: number; persist?: boolean; onProgress?: (done: number, total: number, res: DecisionPointCaseResult) => void },
  ): Promise<DecisionPointRunReport> {
    const concurrency = Math.max(1, Math.min(6, Math.trunc(options?.concurrency ?? 2)));
    const results: DecisionPointCaseResult[] = new Array(cases.length);
    let cursor = 0;
    let completed = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= cases.length) return;
        const item = cases[idx]!;
        const continuation = await this.runSingleContinuation(item, variant);
        const judgment = await this.judgeContinuation(item, continuation);
        const res: DecisionPointCaseResult = {
          caseId: item.id,
          title: item.title,
          behaviorId: item.rubric.behaviorId,
          variantLabel: variant.label,
          continuation,
          judgment,
        };
        results[idx] = res;
        completed += 1;
        options?.onProgress?.(completed, cases.length, res);
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, cases.length)) }, () => worker()));

    const passed = results.filter((r) => r.judgment.verdict === "pass").length;
    const partial = results.filter((r) => r.judgment.verdict === "partial").length;
    const failed = results.filter((r) => r.judgment.verdict === "fail").length;
    const totalScore = results.reduce((sum, r) => sum + r.judgment.score, 0);
    const createdAt = new Date().toISOString();
    const compact = createdAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const runId = `eval_${compact}_${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const modelName = results.find((r) => r.continuation.modelName)?.continuation.modelName ?? variant.provider?.model ?? null;

    const report: DecisionPointRunReport = {
      runId,
      createdAt,
      variantLabel: variant.label,
      modelName,
      totalCases: results.length,
      passed,
      partial,
      failed,
      passRate: results.length > 0 ? Number((passed / results.length).toFixed(4)) : 0,
      avgScore: results.length > 0 ? Number((totalScore / results.length).toFixed(4)) : 0,
      byBehavior: summarizeByBehavior(results),
      results,
    };

    if (options?.persist !== false) {
      const jsonPath = path.join(this.runsDir, `${runId}.json`);
      const mdPath = path.join(this.runsDir, `${runId}.md`);
      report.reportJsonPath = jsonPath;
      report.reportMarkdownPath = mdPath;
      atomicWriteText(jsonPath, JSON.stringify(report, null, 2));
      atomicWriteText(mdPath, renderRunMarkdown(report));
    }

    return report;
  }

  public async compareVariants(
    cases: readonly DecisionPointCase[],
    baseVariant: DecisionPointEvalVariant,
    headVariant: DecisionPointEvalVariant,
    options?: { concurrency?: number; persist?: boolean },
  ): Promise<DecisionPointCompareReport> {
    const base = await this.runEvaluation(cases, baseVariant, { concurrency: options?.concurrency, persist: false });
    const head = await this.runEvaluation(cases, headVariant, { concurrency: options?.concurrency, persist: false });

    const headById = new Map(head.results.map((r) => [r.caseId, r]));
    const deltas: DecisionPointCompareCaseDelta[] = [];
    let fixedCount = 0;
    let improvedCount = 0;
    let regressedCount = 0;
    let unchangedCount = 0;

    for (const b of base.results) {
      const h = headById.get(b.caseId);
      if (!h) continue;
      let outcome: DecisionPointCompareCaseDelta["outcome"] = "unchanged";
      if (b.judgment.verdict !== "pass" && h.judgment.verdict === "pass") {
        outcome = "fixed";
        fixedCount += 1;
      } else if (h.judgment.score > b.judgment.score) {
        outcome = "improved";
        improvedCount += 1;
      } else if (h.judgment.score < b.judgment.score) {
        outcome = "regressed";
        regressedCount += 1;
      } else {
        unchangedCount += 1;
      }
      deltas.push({
        caseId: b.caseId,
        title: b.title,
        behaviorId: b.behaviorId,
        outcome,
        baseVerdict: b.judgment.verdict,
        headVerdict: h.judgment.verdict,
        baseScore: b.judgment.score,
        headScore: h.judgment.score,
        baseReason: b.judgment.reason,
        headReason: h.judgment.reason,
        baseTools: b.continuation.toolCalls.map((t) => t.name),
        headTools: h.continuation.toolCalls.map((t) => t.name),
      });
    }

    const createdAt = new Date().toISOString();
    const compact = createdAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const runId = `eval_cmp_${compact}_${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const report: DecisionPointCompareReport = {
      runId,
      createdAt,
      baseLabel: baseVariant.label,
      headLabel: headVariant.label,
      totalCases: deltas.length,
      basePassRate: base.passRate,
      headPassRate: head.passRate,
      baseAvgScore: base.avgScore,
      headAvgScore: head.avgScore,
      fixedCount,
      improvedCount,
      regressedCount,
      unchangedCount,
      base,
      head,
      deltas,
    };

    if (options?.persist !== false) {
      const jsonPath = path.join(this.runsDir, `${runId}.json`);
      const mdPath = path.join(this.runsDir, `${runId}.md`);
      report.reportJsonPath = jsonPath;
      report.reportMarkdownPath = mdPath;
      atomicWriteText(jsonPath, JSON.stringify(report, null, 2));
      atomicWriteText(mdPath, renderCompareMarkdown(report));
    }

    return report;
  }
}
