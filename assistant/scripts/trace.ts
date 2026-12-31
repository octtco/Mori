import fs from "node:fs";
import path from "node:path";
import { TraceQueryService } from "../src/agent/observability/trace_queries.ts";
import { TraceStore } from "../src/agent/observability/trace_store.ts";
import type { AuditEventRecord } from "../src/types.ts";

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

function readTailAudit(dataDir: string, limit = 200): AuditEventRecord[] {
  const auditPath = path.join(dataDir, "audit.jsonl");
  if (!fs.existsSync(auditPath)) return [];
  try {
    const stat = fs.statSync(auditPath);
    const maxBytes = 2 * 1024 * 1024;
    const readLen = Math.min(stat.size, maxBytes);
    const fd = fs.openSync(auditPath, "r");
    try {
      const buf = Buffer.allocUnsafe(readLen);
      fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
      const lines = buf.toString("utf8").split("\n").filter((l) => l.trim().length > 0);
      if (stat.size > maxBytes && lines.length > 1) lines.shift();
      const out: AuditEventRecord[] = [];
      for (const line of lines.slice(-limit).reverse()) {
        try { out.push(JSON.parse(line) as AuditEventRecord); } catch { /* skip */ }
      }
      return out;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

function usage(): void {
  console.log([
    "Alcor End-to-End Trace CLI (P0/P1)",
    "",
    "Usage:",
    "  bun run trace show <traceId> [--payloads] [--depth N] [--json]",
    "  bun run trace timeline <traceId> [--payloads] [--depth N] [--json]",
    "  bun run trace find [--message <id>] [--session <id>] [--task <id>] [--approval <id>] [--error <code>] [--limit N] [--json]",
    "  bun run trace errors [--code <code>] [--limit N] [--json]",
    "  bun run trace fingerprints [--limit N] [--json]",
    "  bun run trace compare --from <fpA|gitShaA> --to <fpB|gitShaB> [--json]",
    "  bun run trace gc [--dry-run] [--days N] [--json]",
    "",
    "Global options:",
    "  --data-dir <path>   Override data directory (default: ../data/assistant or $ASSISTANT_DATA_DIR)",
  ].join("\n"));
}

const { positionals, flags } = parseArgs(process.argv.slice(2));
const cmd = positionals[0];
if (!cmd || cmd === "help" || flags.help === true) {
  usage();
  process.exit(0);
}

const repoRoot = path.resolve(import.meta.dir, "../..");
const dataDir = typeof flags["data-dir"] === "string"
  ? path.resolve(flags["data-dir"])
  : process.env.ASSISTANT_DATA_DIR
    ? path.resolve(process.env.ASSISTANT_DATA_DIR)
    : path.join(repoRoot, "data", "assistant");

const asJson = flags.json === true;
const store = new TraceStore({ dataDir });
const queries = new TraceQueryService(store, (lim) => readTailAudit(dataDir, lim));

try {
  if (cmd === "show" || cmd === "timeline") {
    const traceId = positionals[1];
    if (!traceId) {
      console.error("Error: traceId is required.");
      process.exit(1);
    }
    const res = queries.getTimeline(traceId, {
      depth: typeof flags.depth === "string" ? Number(flags.depth) : 1,
      includePayloads: flags.payloads === true,
    });
    if (!res) {
      console.error(`Trace not found: ${traceId}`);
      process.exit(1);
    }
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Trace: ${res.run.traceId}  [${res.run.status}]  kind=${res.run.rootKind}  fp=${res.run.fingerprintId ?? "-"}`);
      console.log(`Window: ${res.run.rootAt} -> ${res.run.lastAt}  session=${res.run.sessionId ?? "-"}  msg=${res.run.messageId ?? "-"}`);
      console.log(`\nSpans (${res.spans.length}${res.truncatedSpans ? "+" : ""}):`);
      for (const s of res.spans) {
        const dur = s.durationMs != null ? `${s.durationMs}ms` : "-";
        const err = s.errorCode ? ` err=${s.errorCode}` : "";
        console.log(`  #${s.eventSeq} [${s.status}] ${s.kind} ${s.name} (${dur})${err} span=${s.spanId}`);
      }
      if (res.blobs.length) {
        console.log(`\nBlobs (${res.blobs.length}):`);
        for (const b of res.blobs) {
          console.log(`  - role=${b.role} kind=${b.kind} size=${b.sizeBytes}B hash=${b.blobHash.slice(0, 12)} tombstoned=${b.tombstoned}`);
        }
      }
      if (res.linkedTraces.length) {
        console.log(`\nLinked traces (${res.linkedTraces.length}):`);
        for (const l of res.linkedTraces) {
          console.log(`  - [d${l.depth} ${l.direction}] ${l.relation} -> ${l.run.traceId} (${l.run.rootKind}, ${l.run.status}, ${l.spanCount} spans)`);
        }
      }
    }
  } else if (cmd === "find") {
    const traces = queries.findTraces({
      messageId: typeof flags.message === "string" ? flags.message : undefined,
      sessionId: typeof flags.session === "string" ? flags.session : undefined,
      taskId: typeof flags.task === "string" ? flags.task : undefined,
      approvalId: typeof flags.approval === "string" ? flags.approval : undefined,
      errorCode: typeof flags.error === "string" ? flags.error : undefined,
      fingerprintId: typeof flags.fingerprint === "string" ? flags.fingerprint : undefined,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : 20,
    });
    if (asJson) {
      console.log(JSON.stringify({ traces }, null, 2));
    } else {
      console.log(`Found ${traces.length} trace(s):`);
      for (const t of traces) {
        console.log(`  ${t.traceId}  [${t.status}]  ${t.rootKind}  spans=${t.spanCount}  errs=${t.errorCount}${t.lastErrorCode ? ` (${t.lastErrorCode})` : ""}  at=${t.rootAt}`);
      }
    }
  } else if (cmd === "errors") {
    const errors = queries.listRecentErrors({
      code: typeof flags.code === "string" ? flags.code : undefined,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : 20,
    });
    if (asJson) {
      console.log(JSON.stringify({ errors }, null, 2));
    } else {
      console.log(`Recent error spans (${errors.length}):`);
      for (const e of errors) {
        const status = e.summary.httpStatus != null ? ` HTTP=${e.summary.httpStatus}` : "";
        const reqId = typeof e.summary.providerRequestId === "string" ? ` reqId=${e.summary.providerRequestId}` : "";
        console.log(`  ${e.startedAt}  ${e.traceId}  ${e.name}  code=${e.errorCode ?? "-"}${status}${reqId}`);
      }
    }
  } else if (cmd === "fingerprints") {
    const fps = queries.listFingerprints(typeof flags.limit === "string" ? Number(flags.limit) : 20);
    if (asJson) {
      console.log(JSON.stringify({ fingerprints: fps }, null, 2));
    } else {
      console.log(`Runtime fingerprints (${fps.length}):`);
      for (const f of fps) {
        console.log(`  ${f.fingerprintId.slice(0, 12)}  git=${f.gitSha}${f.dirtyTree ? "*" : ""}  runs=${f.runCount}  schema=${f.schemaVersion}  at=${f.createdAt}`);
      }
    }
  } else if (cmd === "compare") {
    const from = typeof flags.from === "string" ? flags.from : "";
    const to = typeof flags.to === "string" ? flags.to : "";
    if (!from || !to) {
      console.error("Error: --from <fpA|gitShaA> and --to <fpB|gitShaB> are required.");
      process.exit(1);
    }
    const report = queries.compareFingerprints(from, to);
    if (!report) {
      console.error(`Could not resolve fingerprints for from=${from}, to=${to}`);
      process.exit(1);
    }
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Compare ${report.from.fingerprintId.slice(0, 12)} (${report.from.gitSha}) -> ${report.to.fingerprintId.slice(0, 12)} (${report.to.gitSha})`);
      console.log(`  Runs:           ${report.from.runCount} -> ${report.to.runCount}`);
      console.log(`  Model Error:    ${(report.from.modelErrorRate * 100).toFixed(2)}% -> ${(report.to.modelErrorRate * 100).toFixed(2)}% (delta ${(report.delta.modelErrorRateDelta * 100).toFixed(2)}%)`);
      console.log(`  Retry Rate:     ${(report.from.retryRate * 100).toFixed(2)}% -> ${(report.to.retryRate * 100).toFixed(2)}%`);
      console.log(`  Truncation:     ${(report.from.truncationRate * 100).toFixed(2)}% -> ${(report.to.truncationRate * 100).toFixed(2)}%`);
      console.log(`  Cache Hit:      ${(report.from.cacheHitRate * 100).toFixed(2)}% -> ${(report.to.cacheHitRate * 100).toFixed(2)}%`);
      console.log(`  TTFT p50 / p95: ${report.from.ttftP50Ms ?? "-"}ms / ${report.from.ttftP95Ms ?? "-"}ms -> ${report.to.ttftP50Ms ?? "-"}ms / ${report.to.ttftP95Ms ?? "-"}ms`);
    }
  } else if (cmd === "gc") {
    const report = store.runGc({
      dryRun: flags["dry-run"] === true,
      traceRetentionDays: typeof flags.days === "string" ? Number(flags.days) : undefined,
    });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Trace GC (${report.dryRun ? "dry-run" : "applied"}):`);
      console.log(`  Runs deleted:           ${report.deletedRuns}`);
      console.log(`  Spans deleted:          ${report.deletedSpans}`);
      console.log(`  Blobs deleted:          ${report.deletedBlobs} (files: ${report.deletedBlobFiles})`);
      console.log(`  Run files deleted:      ${report.deletedRunFiles}`);
      console.log(`  Fixture blobs kept:     ${report.preservedFixtureBlobs}`);
      console.log(`  Incremental vacuum ran: ${report.incrementalVacuumRan}`);
    }
  } else {
    console.error(`Unknown subcommand: ${cmd}`);
    usage();
    process.exit(1);
  }
} finally {
  store.close();
}
