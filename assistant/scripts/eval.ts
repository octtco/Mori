import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DecisionPointRunner } from "../src/agent/eval/decision_point_runner.ts";
import { DecisionPointStore } from "../src/agent/eval/decision_point_store.ts";
import { COMPANION_GROUNDING_PROTOCOL } from "../src/agent/identity/kernel_prompt.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { toolAllowedInSession } from "../src/agent/core/context_builder.ts";

function parseArgs(argv: string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function usage(): void {
  console.log([
    "Alcor Decision-Point Continuation Eval CLI (TraceDance-Lite)",
    "",
    "Usage:",
    "  bun run eval list [--behavior <id>] [--all] [--limit N] [--json]",
    "  bun run eval pin --session <sid> --message <mid> --expect <text> [--behavior <id>] [--title <text>] [--json]",
    "  bun run eval seed-from-history [--days 14] [--limit 15] [--min-severity 3] [--json]",
    "  bun run eval run [--limit 20] [--behavior <id>] [--model <modelId>] [--judge-model <modelId>] [--concurrency 2] [--json]",
    "  bun run eval compare [--base-ref <gitRef>] [--head-ref <gitRef>] [--model-a <id>] [--model-b <id>] [--judge-model <id>] [--limit 15] [--behavior <id>] [--concurrency 2] [--json]",
    "",
    "Global options:",
    "  --data-dir <path>   Override data directory (default: ../data/assistant or $ASSISTANT_DATA_DIR)",
  ].join("\n"));
}

async function loadCompanionProtocolFromGitRef(repoRoot: string, ref: string): Promise<{ protocol: string; legacyOrder: boolean }> {
  const trimmed = ref.trim();
  if (trimmed === "WORKING_TREE" || trimmed === "LOCAL") {
    return { protocol: COMPANION_GROUNDING_PROTOCOL, legacyOrder: false };
  }

  // Fast path: standalone kernel_prompt.ts exists at ref (zero imports, instant import).
  const showKernel = spawnSync("git", ["-C", repoRoot, "show", `${trimmed}:assistant/src/agent/identity/kernel_prompt.ts`], {
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
  if (showKernel.status === 0 && showKernel.stdout.includes("COMPANION_GROUNDING_PROTOCOL")) {
    const tmpFile = path.join(os.tmpdir(), `alcor_kernel_prompt_${crypto.randomUUID().slice(0, 8)}.ts`);
    fs.writeFileSync(tmpFile, showKernel.stdout, "utf8");
    try {
      const mod = await import(`${tmpFile}?t=${Date.now()}`);
      if (typeof mod.COMPANION_GROUNDING_PROTOCOL === "string") {
        return { protocol: mod.COMPANION_GROUNDING_PROTOCOL, legacyOrder: false };
      }
    } finally {
      try { fs.unlinkSync(tmpFile); } catch { /* ignore temp cleanup */ }
    }
  }

  // Fallback for commits prior to kernel_prompt.ts extraction (e.g. c43357c): detached worktree import.
  const tmpWorktree = path.join(os.tmpdir(), `alcor_eval_wt_${crypto.randomUUID().slice(0, 8)}`);
  const addRes = spawnSync("git", ["-C", repoRoot, "worktree", "add", "--detach", "--quiet", tmpWorktree, trimmed], {
    encoding: "utf8",
  });
  if (addRes.status !== 0) {
    throw new Error(`Failed to checkout git ref '${trimmed}': ${addRes.stderr || addRes.stdout}`);
  }
  try {
    const storePath = path.join(tmpWorktree, "assistant", "src", "agent", "identity", "identity_store.ts");
    const mod = await import(`${storePath}?t=${Date.now()}`);
    if (typeof mod.COMPANION_GROUNDING_PROTOCOL !== "string") {
      throw new Error(`COMPANION_GROUNDING_PROTOCOL not exported at ref '${trimmed}'`);
    }
    const rawSource = fs.readFileSync(storePath, "utf8");
    const legacyOrder = !rawSource.includes("[USER-CONFIGURABLE IDENTITY — SUBORDINATE TO KERNEL PROTOCOL]");
    return { protocol: mod.COMPANION_GROUNDING_PROTOCOL, legacyOrder };
  } finally {
    spawnSync("git", ["-C", repoRoot, "worktree", "remove", "--force", tmpWorktree], { encoding: "utf8" });
  }
}

function compileInstructionsForVariant(
  identity: ReturnType<typeof bootstrapAssistant>["identity"],
  protocol: string,
  legacyOrder: boolean,
  publicOnly: boolean,
): string {
  if (!legacyOrder) {
    const compiled = identity.compileSystemInstructions(protocol, "bot");
    return publicOnly ? compiled.replace(/\n\n\[USER\.md\][\s\S]*$/u, "") : compiled;
  }
  // Reproduce pre-c5091c6 order where user identity docs preceded COMPANION_GROUNDING_PROTOCOL.
  const parts = ["SOUL.md", "STYLE.md", ...(publicOnly ? [] : ["USER.md"])]
    .map((k) => `[${k}]\n${identity.read(k as "SOUL.md" | "STYLE.md" | "USER.md")}`);
  return [...parts, protocol].join("\n\n");
}

function getHeadShortSha(repoRoot: string): string | null {
  const res = spawnSync("git", ["-C", repoRoot, "rev-parse", "--short", "HEAD"], { encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() || null : null;
}

const { positionals, flags } = parseArgs(process.argv.slice(2));
const cmd = positionals[0];
if (!cmd || cmd === "help" || flags.help === true) {
  usage();
  process.exit(0);
}

const repoRoot = path.resolve(import.meta.dir, "../..");
const baseConfig = loadConfig();
const dataDir = typeof flags["data-dir"] === "string"
  ? path.resolve(flags["data-dir"])
  : baseConfig.dataDir;
const asJson = flags.json === true;

const app = bootstrapAssistant(
  { ...baseConfig, dataDir },
  { disableHttpServer: true, disableBackgroundTimers: true, repoRoot },
);

try {
  const store = app.decisionPointStore ?? new DecisionPointStore(dataDir, app.db);
  const companionTools = app.toolGateway.listDescriptors().filter((t) => toolAllowedInSession(t.name, "bot"));

  if (cmd === "list") {
    const items = store.list({
      status: flags.all === true ? "all" : "active",
      behaviorId: typeof flags.behavior === "string" ? flags.behavior : undefined,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : 100,
    });
    if (asJson) {
      console.log(JSON.stringify({ total: items.length, cases: items }, null, 2));
    } else if (items.length === 0) {
      console.log("决策点回归集为空。可运行 `bun run eval seed-from-history --days 14` 从本地历史对话抽取，或用 `bun run eval pin` 手动钉住翻车现场。");
    } else {
      console.log(`决策点回归集（共 ${items.length} 条，文件：${store.filePath}）:\n`);
      for (const c of items) {
        const pin = c.pinned ? " [PIN]" : "";
        console.log(`- ${c.id}${pin} [${c.rubric.behaviorId}] (${c.source}) ${c.title}`);
        console.log(`  session=${c.origin.sessionId} msg=${c.origin.assistantMessageId} signals=${c.origin.signals.join(",") || "-"}`);
        console.log(`  期望：${c.rubric.expectation}`);
      }
    }
  } else if (cmd === "pin") {
    const sessionId = typeof flags.session === "string" ? flags.session.trim() : "";
    const messageId = typeof flags.message === "string" ? flags.message.trim() : "";
    const expect = typeof flags.expect === "string" ? flags.expect.trim() : "";
    if (!sessionId || !messageId || !expect) {
      console.error("Error: --session, --message, and --expect are required.");
      process.exit(1);
    }
    const res = store.captureFromMessage({
      sessionId,
      assistantMessageId: messageId,
      source: "manual_pin",
      pinned: true,
      title: typeof flags.title === "string" ? flags.title : undefined,
      capturedHeadSha: getHeadShortSha(repoRoot),
      availableToolNames: companionTools.map((t) => t.name),
      rubric: {
        ...(typeof flags.behavior === "string" && flags.behavior.trim() ? { behaviorId: flags.behavior.trim() } : {}),
        expectation: expect,
      },
    });
    if (!res.captured || !res.item) {
      console.error(`Failed to pin decision point: ${res.skippedReason ?? "unknown"}`);
      process.exit(1);
    }
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${res.updated ? "已更新" : "已钉住"}决策点 ${res.item.id} [${res.item.rubric.behaviorId}]：${res.item.title}`);
    }
  } else if (cmd === "seed-from-history") {
    const days = typeof flags.days === "string" ? Math.max(1, Math.min(60, Number(flags.days) || 14)) : 14;
    const limit = typeof flags.limit === "string" ? Math.max(1, Math.min(60, Number(flags.limit) || 15)) : 15;
    const minSeverity = typeof flags["min-severity"] === "string" ? Math.max(1, Number(flags["min-severity"]) || 3) : 3;
    const episodes = app.dreamingService.collectUxFrictionEpisodes(days * 24);
    const eligible = episodes.filter((ep) => ep.sessionId && ep.messageId && ep.severity >= minSeverity);
    const headSha = getHeadShortSha(repoRoot);
    const captured: string[] = [];
    const updated: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];

    for (const ep of eligible) {
      if (captured.length + updated.length >= limit) break;
      const res = store.captureFromMessage({
        sessionId: ep.sessionId!,
        assistantMessageId: ep.messageId!,
        source: "history_seed",
        traceId: ep.traceId,
        capturedHeadSha: headSha,
        signals: ep.signals,
        reason: ep.summary,
        availableToolNames: companionTools.map((t) => t.name),
      });
      if (res.captured && res.item) {
        if (res.updated) updated.push(res.item.id);
        else captured.push(res.item.id);
      } else {
        skipped.push({ id: ep.id, reason: res.skippedReason ?? "unknown" });
      }
    }

    if (asJson) {
      console.log(JSON.stringify({
        days,
        scannedEpisodes: episodes.length,
        eligibleEpisodes: eligible.length,
        capturedCount: captured.length,
        updatedCount: updated.length,
        skippedCount: skipped.length,
        capturedIds: captured,
        updatedIds: updated,
        skipped,
        storePath: store.filePath,
      }, null, 2));
    } else {
      console.log(`扫描过去 ${days} 天历史：发现 ${episodes.length} 条体验摩擦片段（高优先级 ${eligible.length} 条）。`);
      console.log(`本次新入库 ${captured.length} 条，更新 ${updated.length} 条，跳过 ${skipped.length} 条。`);
      console.log(`回归集路径：${store.filePath}`);
    }
  } else if (cmd === "run") {
    const limit = typeof flags.limit === "string" ? Math.max(1, Number(flags.limit) || 20) : 20;
    const concurrency = typeof flags.concurrency === "string" ? Math.max(1, Number(flags.concurrency) || 2) : 2;
    const cases = store.list({
      status: "active",
      behaviorId: typeof flags.behavior === "string" ? flags.behavior : undefined,
      limit,
    });
    if (cases.length === 0) {
      console.error("没有可运行的决策点用例。请先运行 `bun run eval seed-from-history` 或 `bun run eval pin`。");
      process.exit(1);
    }
    const modelOverride = typeof flags.model === "string" ? flags.model.trim() : undefined;
    const judgeOverride = typeof flags["judge-model"] === "string" ? flags["judge-model"].trim() : undefined;
    const candidateProvider = modelOverride ? app.modelSettings.createTransientProvider("companion", modelOverride) : null;
    const judgeProvider = judgeOverride ? app.modelSettings.createTransientProvider("companion", judgeOverride) : null;
    const scope = app.gateway.getChannelDataScope("companion");
    const instructions = compileInstructionsForVariant(app.identity, COMPANION_GROUNDING_PROTOCOL, false, scope === "public_only");

    const runner = new DecisionPointRunner({
      dataDir,
      db: app.db,
      gateway: app.gateway,
      judgeProvider,
    });
    const report = await runner.runEvaluation(
      cases,
      {
        label: modelOverride ? `HEAD (${modelOverride})` : "HEAD (current)",
        instructions,
        tools: companionTools,
        provider: candidateProvider,
      },
      {
        concurrency,
        onProgress: asJson
          ? undefined
          : (done, total, r) => {
              const tools = r.continuation.toolCalls.map((t) => t.name).join(",") || "none";
              console.log(`[${done}/${total}] ${r.judgment.verdict.toUpperCase().padEnd(7)} ${r.caseId} [${r.behaviorId}] tools=${tools} (${r.continuation.latencyMs}ms)`);
            },
      },
    );

    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`\n完成：通过 ${report.passed}/${report.totalCases} (${(report.passRate * 100).toFixed(1)}%)，平均分 ${(report.avgScore * 100).toFixed(1)}%`);
      console.log(`报告：${report.reportMarkdownPath}`);
    }
  } else if (cmd === "compare") {
    const limit = typeof flags.limit === "string" ? Math.max(1, Number(flags.limit) || 15) : 15;
    const concurrency = typeof flags.concurrency === "string" ? Math.max(1, Number(flags.concurrency) || 2) : 2;
    const baseRef = typeof flags["base-ref"] === "string" ? flags["base-ref"].trim() : "HEAD";
    const headRef = typeof flags["head-ref"] === "string" ? flags["head-ref"].trim() : "WORKING_TREE";
    const modelA = typeof flags["model-a"] === "string" ? flags["model-a"].trim() : undefined;
    const modelB = typeof flags["model-b"] === "string" ? flags["model-b"].trim() : undefined;
    const judgeOverride = typeof flags["judge-model"] === "string" ? flags["judge-model"].trim() : undefined;

    const cases = store.list({
      status: "active",
      behaviorId: typeof flags.behavior === "string" ? flags.behavior : undefined,
      limit,
    });
    if (cases.length === 0) {
      console.error("没有可对比的决策点用例。请先运行 `bun run eval seed-from-history` 或 `bun run eval pin`。");
      process.exit(1);
    }

    const scope = app.gateway.getChannelDataScope("companion");
    const publicOnly = scope === "public_only";
    const baseLoaded = await loadCompanionProtocolFromGitRef(repoRoot, baseRef);
    const headLoaded = await loadCompanionProtocolFromGitRef(repoRoot, headRef);
    const baseInstructions = compileInstructionsForVariant(app.identity, baseLoaded.protocol, baseLoaded.legacyOrder, publicOnly);
    const headInstructions = compileInstructionsForVariant(app.identity, headLoaded.protocol, headLoaded.legacyOrder, publicOnly);

    const providerA = modelA ? app.modelSettings.createTransientProvider("companion", modelA) : null;
    const providerB = modelB ? app.modelSettings.createTransientProvider("companion", modelB) : null;
    const judgeProvider = judgeOverride ? app.modelSettings.createTransientProvider("companion", judgeOverride) : null;

    const runner = new DecisionPointRunner({
      dataDir,
      db: app.db,
      gateway: app.gateway,
      judgeProvider,
    });

    if (!asJson) {
      console.log(`开始决策点 A/B 对比（${cases.length} 条用例）：`);
      console.log(`  Base: ${baseRef}${modelA ? ` / ${modelA}` : ""}`);
      console.log(`  Head: ${headRef}${modelB ? ` / ${modelB}` : ""}\n`);
    }

    const report = await runner.compareVariants(
      cases,
      {
        label: modelA ? `${baseRef} (${modelA})` : baseRef,
        instructions: baseInstructions,
        tools: companionTools,
        provider: providerA,
      },
      {
        label: modelB ? `${headRef} (${modelB})` : headRef,
        instructions: headInstructions,
        tools: companionTools,
        provider: providerB,
      },
      { concurrency },
    );

    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Base 通过率：${(report.basePassRate * 100).toFixed(1)}% (平均分 ${(report.baseAvgScore * 100).toFixed(1)}%)`);
      console.log(`Head 通过率：${(report.headPassRate * 100).toFixed(1)}% (平均分 ${(report.headAvgScore * 100).toFixed(1)}%)`);
      console.log(`变化统计：修好 ${report.fixedCount} ｜ 改善 ${report.improvedCount} ｜ 持平 ${report.unchangedCount} ｜ 退化 ${report.regressedCount}\n`);
      for (const d of report.deltas) {
        console.log(`- [${d.outcome.toUpperCase().padEnd(9)}] ${d.caseId} [${d.behaviorId}] ${d.baseVerdict} -> ${d.headVerdict} | head_tools=${d.headTools.join(",") || "none"}`);
        console.log(`  Base: ${d.baseReason}`);
        console.log(`  Head: ${d.headReason}`);
      }
      console.log(`\n完整报告：${report.reportMarkdownPath}`);
    }
  } else {
    console.error(`Unknown subcommand: ${cmd}`);
    usage();
    process.exit(1);
  }
} finally {
  app.shutdown();
}
