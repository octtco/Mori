import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { TraceBlobSourceRef } from "../../types.ts";
import { stripTaskSourceBlock } from "../execution/work_sources.ts";
import { redactUnknown } from "./redaction.ts";
import { isValidTraceId } from "./trace_context.ts";
import type { TraceStore } from "./trace_store.ts";

export interface AcpRawFrameEvent {
  direction: "outbound" | "inbound" | "meta";
  rpcId?: string | number | null;
  method?: string | null;
  eventKind?: string;
  payload: unknown;
  at?: string;
}

export interface AcpPersistedFrame {
  seq: number;
  at: string;
  direction: "outbound" | "inbound" | "meta";
  rpcId: string | number | null;
  method: string | null;
  eventKind?: string;
  payloadHash: string;
  payload: unknown;
}

export interface AcpRecorderFinalizeSummary {
  filePath: string;
  frameCount: number;
  criticalFrameCount: number;
  coalescedFrameCount: number;
  lastFrameSeq: number;
  lastFrameMethod: string | null;
  lastFrameEventKind: string | null;
  framesBlobHash: string | null;
}

const CRITICAL_METHODS = new Set([
  "initialize",
  "session/new",
  "session/load",
  "session/prompt",
  "session/request_permission",
  "permission_response",
  "session/cancel",
]);

const CRITICAL_EVENT_KINDS = new Set([
  "permission_request",
  "permission_response",
  "rpc_error",
  "rpc_timeout",
  "process_exit",
  "attempt_start",
  "attempt_finish",
  "worktree_snapshot",
  "stderr",
  "stdout_non_json",
  "recovery_detected",
]);

const BUFFER_FLUSH_BYTES = 32 * 1024;
const BUFFER_FLUSH_INTERVAL_MS = 350;
export const MAX_STORED_NDJSON_BYTES = 512 * 1024;

function isCriticalLine(line: string): boolean {
  try {
    const obj = JSON.parse(line) as Partial<AcpPersistedFrame>;
    if (typeof obj.method === "string" && CRITICAL_METHODS.has(obj.method)) return true;
    if (typeof obj.eventKind === "string" && CRITICAL_EVENT_KINDS.has(obj.eventKind)) return true;
    if (obj.rpcId !== undefined && obj.rpcId !== null) return true;
    // Preserve tool_call & terminal/failed tool_call_update frames for post-mortem diagnosis.
    if (obj.method === "session/update" && obj.payload && typeof obj.payload === "object") {
      const upd = (obj.payload as { update?: { sessionUpdate?: string; status?: string } }).update;
      if (upd?.sessionUpdate === "tool_call") return true;
      if (upd?.sessionUpdate === "tool_call_update" && (upd.status === "completed" || upd.status === "failed" || upd.status === "error")) {
        return true;
      }
    }
  } catch (parseErr) {
    void parseErr;
  }
  return false;
}

function shrinkSingleJsonLine(line: string, maxLineBytes: number): string {
  if (Buffer.byteLength(line, "utf8") <= maxLineBytes) return line;
  try {
    const parsed = JSON.parse(line);
    const compacted = JSON.stringify(
      redactUnknown(parsed, { maxStringChars: Math.max(128, Math.floor(maxLineBytes / 4)), markTruncated: true }).value,
    );
    if (Buffer.byteLength(compacted, "utf8") <= maxLineBytes) return compacted;
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    return JSON.stringify({
      seq: obj.seq ?? null,
      at: obj.at ?? null,
      direction: obj.direction ?? "meta",
      method: obj.method ?? null,
      eventKind: obj.eventKind ?? null,
      _truncated: true,
      originalBytes: Buffer.byteLength(line, "utf8"),
    });
  } catch (parseErr) {
    void parseErr;
    return JSON.stringify({
      _rawMalformedLine: true,
      _truncated: true,
      text: line.slice(0, Math.max(64, Math.min(512, maxLineBytes - 80))),
    });
  }
}

/**
 * Compacts oversized NDJSON (>512KB default) strictly on valid JSONL line boundaries while preserving:
 * - head window (~12.5% budget, e.g. attempt_start & initialize),
 * - critical middle frames (permission requests/responses, tool calls/errors, RPC errors, stderr, up to ~20% budget),
 * - tail window (~67.5% budget, guaranteeing process_exit & attempt_finish / recovery_detected are NEVER cut off).
 * Never slices mid-JSON!
 */
export function compactNdjsonForArchive(rawText: string, maxBytes = MAX_STORED_NDJSON_BYTES): string {
  const originalBytes = Buffer.byteLength(rawText, "utf8");
  if (originalBytes <= maxBytes) return rawText;

  const rawLines = rawText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (rawLines.length === 0) return "";

  const markerReserve = 280;
  const usable = Math.max(512, maxBytes - markerReserve);
  const maxSingleLineBytes = Math.max(256, Math.floor(usable * 0.45));
  const lines = rawLines.map((l) => shrinkSingleJsonLine(l, maxSingleLineBytes));

  // If shrinking oversized nested strings brought total within maxBytes, keep all lines intact!
  const rejoined = `${lines.join("\n")}\n`;
  if (Buffer.byteLength(rejoined, "utf8") <= maxBytes) return rejoined;

  const headBudget = Math.floor(usable * 0.125);
  const middleCriticalBudget = Math.floor(usable * 0.2);
  const tailBudget = usable - headBudget - middleCriticalBudget;

  const headLines: string[] = [];
  let headUsed = 0;
  let headEnd = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const lineBytes = Buffer.byteLength(lines[i]!, "utf8") + 1;
    if (headLines.length > 0 && headUsed + lineBytes > headBudget) break;
    headLines.push(lines[i]!);
    headUsed += lineBytes;
    headEnd = i + 1;
  }

  const tailLinesRev: string[] = [];
  let tailUsed = 0;
  let tailStart = lines.length;
  for (let i = lines.length - 1; i >= headEnd; i -= 1) {
    const lineBytes = Buffer.byteLength(lines[i]!, "utf8") + 1;
    if (tailLinesRev.length > 0 && tailUsed + lineBytes > tailBudget) break;
    tailLinesRev.push(lines[i]!);
    tailUsed += lineBytes;
    tailStart = i;
  }
  const tailLines = tailLinesRev.reverse();

  const middleCriticalLines: string[] = [];
  let midUsed = 0;
  let omittedLines = 0;
  for (let i = headEnd; i < tailStart; i += 1) {
    const line = lines[i]!;
    if (isCriticalLine(line)) {
      const lineBytes = Buffer.byteLength(line, "utf8") + 1;
      if (midUsed + lineBytes <= middleCriticalBudget) {
        middleCriticalLines.push(line);
        midUsed += lineBytes;
        continue;
      }
    }
    omittedLines += 1;
  }

  const marker = JSON.stringify({
    truncated: true,
    originalBytes,
    omittedLines,
    preservedHeadLines: headLines.length,
    preservedMiddleCriticalLines: middleCriticalLines.length,
    preservedTailLines: tailLines.length,
  });

  return [...headLines, ...middleCriticalLines, marker, ...tailLines].join("\n") + "\n";
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 80);
  return cleaned || fallback;
}

function hashPayload(value: unknown): string {
  try {
    return createHash("sha256").update(JSON.stringify(value ?? null), "utf8").digest("hex").slice(0, 16);
  } catch {
    return "unhashable";
  }
}

function isCriticalFrame(ev: AcpRawFrameEvent): boolean {
  if (ev.method && CRITICAL_METHODS.has(ev.method)) return true;
  if (ev.eventKind && CRITICAL_EVENT_KINDS.has(ev.eventKind)) return true;
  if (ev.rpcId !== undefined && ev.rpcId !== null) return true;
  return false;
}

/**
 * Crash-safe uncompressed NDJSON recorder for live ACP attempts (V1.1 §3.3 Hop 5):
 * - Critical frames (session lifecycle, prompt, permission request/response, cancel, RPC errors/timeouts, process exit)
 *   are written synchronously to OS page cache (`writeSync`) without per-frame `fsync` write amplification.
 * - High-frequency `tool_call_update` progress frames keep first frame, status-transition frames, and last frame;
 *   ordinary chunks are buffered and flushed every 350ms or 32KB.
 * - On terminal state (`finalize`), performs ONE `fsyncSync`, archives gzipped frames into `trace_blobs` (7d TTL),
 *   and removes the live `.acp.ndjson` file.
 */
export class AcpFrameRecorder {
  public readonly filePath: string;
  private fd: number | null = null;
  private seq = 0;
  private criticalFrameCount = 0;
  private coalescedFrameCount = 0;
  private lastFrameMethod: string | null = null;
  private lastFrameEventKind: string | null = null;
  private bufferLines: string[] = [];
  private bufferBytes = 0;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  // Coalescing state for high-frequency `tool_call_update` and text/thought deltas.
  private readonly toolCallState = new Map<string, { lastStatus: string | null; pendingTail: AcpRawFrameEvent | null }>();
  private deltaAggregate: { textChars: number; thoughtChars: number; chunks: number } = { textChars: 0, thoughtChars: 0, chunks: 0 };

  constructor(private readonly params: {
    traceStore: TraceStore;
    traceId: string;
    spanId: string;
    workSessionId: string;
    attemptId: string;
    agentId: string;
    getSecrets?: () => string[];
  }) {
    const safeTrace = sanitizeSegment(params.traceId, "unknown_trace");
    const safeAttempt = sanitizeSegment(params.attemptId, "attempt");
    const runDir = path.join(params.traceStore.runsDir, safeTrace);
    this.filePath = path.join(runDir, `${safeAttempt}.acp.ndjson`);
    try {
      fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
      this.fd = fs.openSync(this.filePath, "a", 0o600);
    } catch {
      this.fd = null;
    }

    this.flushTimer = setInterval(() => {
      this.flushBuffered();
    }, BUFFER_FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();

    this.record({
      direction: "meta",
      eventKind: "attempt_start",
      method: "attempt/start",
      payload: {
        traceId: params.traceId,
        spanId: params.spanId,
        workSessionId: params.workSessionId,
        attemptId: params.attemptId,
        agentId: params.agentId,
      },
    });
  }

  private redactPayload(payload: unknown): unknown {
    const secrets = this.params.getSecrets?.() ?? [];
    return redactUnknown(payload, { extraSecrets: secrets, maxStringChars: 4000, markTruncated: true }).value;
  }

  private buildLine(ev: AcpRawFrameEvent): { line: string; frame: AcpPersistedFrame } {
    const payload = ev.direction === "outbound" && ev.method === "session/prompt"
      ? JSON.parse(JSON.stringify(ev.payload, (_key, value) =>
          typeof value === "string" ? stripTaskSourceBlock(value) : value))
      : ev.payload;
    const safePayload = this.redactPayload(payload);
    const frame: AcpPersistedFrame = {
      seq: ++this.seq,
      at: ev.at ?? new Date().toISOString(),
      direction: ev.direction,
      rpcId: ev.rpcId ?? null,
      method: ev.method ?? null,
      ...(ev.eventKind ? { eventKind: ev.eventKind } : {}),
      payloadHash: hashPayload(safePayload),
      payload: safePayload,
    };
    this.lastFrameMethod = frame.method;
    this.lastFrameEventKind = frame.eventKind ?? null;
    return { line: `${JSON.stringify(frame)}\n`, frame };
  }

  private writeRawSync(chunk: string): void {
    if (this.fd === null || !chunk) return;
    try {
      fs.writeSync(this.fd, chunk, null, "utf8");
    } catch { /* fail-open */ }
  }

  private flushDeltaAggregateIntoBuffer(): void {
    if (this.deltaAggregate.chunks === 0) return;
    const snap = { ...this.deltaAggregate };
    this.deltaAggregate = { textChars: 0, thoughtChars: 0, chunks: 0 };
    const { line } = this.buildLine({
      direction: "inbound",
      method: "session/update",
      eventKind: "agent_delta_batch",
      payload: snap,
    });
    this.bufferLines.push(line);
    this.bufferBytes += Buffer.byteLength(line, "utf8");
  }

  private flushPendingToolTailsIntoBuffer(): void {
    for (const state of this.toolCallState.values()) {
      if (!state.pendingTail) continue;
      const tail = state.pendingTail;
      state.pendingTail = null;
      const { line } = this.buildLine(tail);
      this.bufferLines.push(line);
      this.bufferBytes += Buffer.byteLength(line, "utf8");
    }
  }

  public flushBuffered(): void {
    if (this.closed) return;
    this.flushDeltaAggregateIntoBuffer();
    if (this.bufferLines.length === 0) return;
    const chunk = this.bufferLines.join("");
    this.bufferLines = [];
    this.bufferBytes = 0;
    this.writeRawSync(chunk);
  }

  public record(ev: AcpRawFrameEvent): void {
    if (this.closed) return;

    // Coalesce high-frequency streaming text/thought deltas so NDJSON stays compact.
    if (ev.direction === "inbound" && ev.method === "session/update" && ev.payload && typeof ev.payload === "object") {
      const p = ev.payload as { update?: { sessionUpdate?: string; toolCallId?: string; status?: string; content?: { text?: string } } };
      const u = p.update;
      if (u?.sessionUpdate === "agent_message_chunk" || u?.sessionUpdate === "agent_thought_chunk") {
        const len = typeof u.content?.text === "string" ? u.content.text.length : 0;
        if (u.sessionUpdate === "agent_message_chunk") this.deltaAggregate.textChars += len;
        else this.deltaAggregate.thoughtChars += len;
        this.deltaAggregate.chunks += 1;
        this.coalescedFrameCount += 1;
        return;
      }
      if (u?.sessionUpdate === "tool_call_update") {
        const tcId = typeof u.toolCallId === "string" && u.toolCallId ? u.toolCallId : "_default";
        const status = typeof u.status === "string" ? u.status : null;
        const prev = this.toolCallState.get(tcId);
        if (!prev) {
          // Always emit the FIRST frame for this toolCallId.
          this.toolCallState.set(tcId, { lastStatus: status, pendingTail: null });
        } else if (status !== prev.lastStatus) {
          // Status transition: flush prior tail (if any) and emit this transition frame immediately into buffer.
          if (prev.pendingTail) {
            const { line } = this.buildLine(prev.pendingTail);
            this.bufferLines.push(line);
            this.bufferBytes += Buffer.byteLength(line, "utf8");
            prev.pendingTail = null;
          }
          prev.lastStatus = status;
        } else {
          // Same-status intermediate progress: keep only the latest tail frame.
          prev.pendingTail = ev;
          this.coalescedFrameCount += 1;
          return;
        }
      }
    }

    if (isCriticalFrame(ev)) {
      this.criticalFrameCount += 1;
      this.flushDeltaAggregateIntoBuffer();
      this.flushPendingToolTailsIntoBuffer();
      const { line } = this.buildLine(ev);
      const pending = this.bufferLines.length ? this.bufferLines.join("") : "";
      this.bufferLines = [];
      this.bufferBytes = 0;
      this.writeRawSync(pending + line);
      return;
    }

    const { line } = this.buildLine(ev);
    this.bufferLines.push(line);
    this.bufferBytes += Buffer.byteLength(line, "utf8");
    if (this.bufferBytes >= BUFFER_FLUSH_BYTES) {
      this.flushBuffered();
    }
  }

  public finalize(meta: {
    status: "ok" | "error" | "aborted" | "paused";
    stopReason?: string | null;
    error?: string | null;
    exitCode?: number | null;
    exitSignal?: string | null;
    worktree?: { isolated: boolean; baseCommit: string | null; headCommit: string | null; changedFilesCount: number; diffStat: string } | null;
  }): AcpRecorderFinalizeSummary {
    if (this.closed) {
      return {
        filePath: this.filePath,
        frameCount: this.seq,
        criticalFrameCount: this.criticalFrameCount,
        coalescedFrameCount: this.coalescedFrameCount,
        lastFrameSeq: this.seq,
        lastFrameMethod: this.lastFrameMethod,
        lastFrameEventKind: this.lastFrameEventKind,
        framesBlobHash: null,
      };
    }

    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    this.flushDeltaAggregateIntoBuffer();
    this.flushPendingToolTailsIntoBuffer();
    const { line } = this.buildLine({
      direction: "meta",
      method: "attempt/finish",
      eventKind: "attempt_finish",
      payload: meta,
    });
    this.criticalFrameCount += 1;
    const chunk = (this.bufferLines.length ? this.bufferLines.join("") : "") + line;
    this.bufferLines = [];
    this.bufferBytes = 0;
    this.writeRawSync(chunk);

    if (this.fd !== null) {
      try { fs.fsyncSync(this.fd); } catch { /* ignore */ }
      try { fs.closeSync(this.fd); } catch { /* ignore */ }
      this.fd = null;
    }
    this.closed = true;

    let framesBlobHash: string | null = null;
    try {
      if (fs.existsSync(this.filePath)) {
        const rawText = compactNdjsonForArchive(fs.readFileSync(this.filePath, "utf8"));
        const sourceRefs: TraceBlobSourceRef[] = [
          { sourceKind: "work_attempt", sourceId: this.params.attemptId, sensitive: true },
          { sourceKind: "task", sourceId: this.params.workSessionId, sensitive: false },
          { sourceKind: "session", sourceId: this.params.workSessionId, sensitive: false },
        ];
        framesBlobHash = this.params.traceStore.putBlob({
          traceId: this.params.traceId,
          spanId: this.params.spanId,
          role: "acp_frames",
          kind: "acp_frames_ndjson",
          dataClass: "personal",
          ttlHours: 24 * 7,
          payload: {
            format: "ndjson",
            attemptId: this.params.attemptId,
            workSessionId: this.params.workSessionId,
            agentId: this.params.agentId,
            frameCount: this.seq,
            ndjson: rawText,
          },
          sourceRefs,
        });
        if (framesBlobHash) {
          // Commit blob metadata to SQLite BEFORE removing the live uncompressed `.acp.ndjson` file (crash-safe handoff).
          this.params.traceStore.flush();
          if (this.params.traceStore.isBlobPersisted(framesBlobHash)) {
            fs.rmSync(this.filePath, { force: true });
            const parent = path.dirname(this.filePath);
            try {
              if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* keep live .acp.ndjson on disk if archive fails */ }

    return {
      filePath: this.filePath,
      frameCount: this.seq,
      criticalFrameCount: this.criticalFrameCount,
      coalescedFrameCount: this.coalescedFrameCount,
      lastFrameSeq: this.seq,
      lastFrameMethod: this.lastFrameMethod,
      lastFrameEventKind: this.lastFrameEventKind,
      framesBlobHash,
    };
  }
}

/**
 * Startup orphan scanner (V1.1 §3.3 Hop 5):
 * Detects unclosed `trace/runs/<traceId>/<attemptId>.acp.ndjson` left by a hard crash / SIGKILL,
 * appends `recovery_detected`, archives the frames into `trace_blobs`, and records an `orphaned` span.
 */
export function recoverOrphanedAcpRuns(traceStore: TraceStore): { scanned: number; recovered: number } {
  let scanned = 0;
  let recovered = 0;
  const runsDir = traceStore.runsDir;
  if (!fs.existsSync(runsDir)) return { scanned, recovered };

  try {
    for (const traceEntry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!traceEntry.isDirectory() || traceEntry.isSymbolicLink()) continue;
      const traceDirPath = path.join(runsDir, traceEntry.name);
      for (const fileEntry of fs.readdirSync(traceDirPath, { withFileTypes: true })) {
        if (!fileEntry.isFile() || fileEntry.isSymbolicLink() || !fileEntry.name.endsWith(".acp.ndjson")) continue;
        scanned += 1;
        const fullPath = path.join(traceDirPath, fileEntry.name);
        const attemptId = fileEntry.name.slice(0, -".acp.ndjson".length);
        try {
          const raw = fs.readFileSync(fullPath, "utf8");
          const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
          let lastFrame: Partial<AcpPersistedFrame> | null = null;
          let parsedTraceId = isValidTraceId(traceEntry.name) ? traceEntry.name : null;
          let workSessionId: string | null = null;
          for (const line of lines) {
            try {
              const obj = JSON.parse(line) as Partial<AcpPersistedFrame>;
              lastFrame = obj;
              if (obj.eventKind === "attempt_start" && obj.payload && typeof obj.payload === "object") {
                const p = obj.payload as { traceId?: string; workSessionId?: string };
                if (!parsedTraceId && typeof p.traceId === "string" && isValidTraceId(p.traceId)) parsedTraceId = p.traceId;
                if (typeof p.workSessionId === "string") workSessionId = p.workSessionId;
              }
            } catch { /* ignore truncated crash tail line */ }
          }

          if (lastFrame?.eventKind === "attempt_finish") {
            if (traceStore.hasPersistedBlobForSource("work_attempt", attemptId, "acp_frames")) {
              // Already cleanly archived (left behind only because unlink failed); remove safely.
              fs.rmSync(fullPath, { force: true });
              continue;
            }
            // Attempt finished cleanly, but sidecar archival failed/crashed before SQLite commit — archive now before deleting!
            const now = new Date().toISOString();
            const runTraceId = parsedTraceId ?? traceStore.startRun({ rootKind: "watchdog_recovery", taskId: workSessionId }).traceId;
            if (parsedTraceId) {
              traceStore.startRun({ traceId: parsedTraceId, rootKind: "watchdog_recovery", taskId: workSessionId });
            }
            const spanId = traceStore.startSpan({
              traceId: runTraceId,
              kind: "acp_late_archived",
              name: "acp.late_archived",
              status: "ok",
              startedAt: now,
              endedAt: now,
              sessionId: workSessionId,
              taskId: workSessionId,
              attemptId,
              summary: { attemptId, workSessionId, frameCount: lines.length, lateArchivedAtStartup: true },
            });
            const lateBlobHash = traceStore.putBlob({
              traceId: runTraceId,
              spanId,
              role: "acp_frames",
              kind: "acp_frames_ndjson",
              dataClass: "personal",
              ttlHours: 24 * 7,
              payload: {
                format: "ndjson",
                attemptId,
                workSessionId,
                frameCount: lines.length,
                ndjson: compactNdjsonForArchive(raw),
              },
              sourceRefs: [
                { sourceKind: "work_attempt", sourceId: attemptId, sensitive: true },
                ...(workSessionId ? [{ sourceKind: "task", sourceId: workSessionId, sensitive: false }] : []),
              ],
            });
            if (lateBlobHash) {
              traceStore.finishSpan({ spanId, traceId: runTraceId, status: "ok", endedAt: now, summaryPatch: { framesBlobHash: lateBlobHash } });
              traceStore.flush();
              if (traceStore.isBlobPersisted(lateBlobHash)) {
                fs.rmSync(fullPath, { force: true });
              }
            }
            recovered += 1;
            continue;
          }

          const now = new Date().toISOString();
          const recoveryFrame: AcpPersistedFrame = {
            seq: (typeof lastFrame?.seq === "number" ? lastFrame.seq : lines.length) + 1,
            at: now,
            direction: "meta",
            rpcId: null,
            method: "attempt/recovery_detected",
            eventKind: "recovery_detected",
            payloadHash: hashPayload({ orphaned: true, attemptId }),
            payload: { orphaned: true, attemptId, recoveredAt: now },
          };
          const recoveredNdjson = `${raw.trimEnd()}\n${JSON.stringify(recoveryFrame)}\n`;
          const runTraceId = parsedTraceId ?? traceStore.startRun({ rootKind: "watchdog_recovery", taskId: workSessionId }).traceId;
          if (parsedTraceId) {
            traceStore.startRun({ traceId: parsedTraceId, rootKind: "watchdog_recovery", taskId: workSessionId });
          }
          const spanId = traceStore.startSpan({
            traceId: runTraceId,
            kind: "acp_orphan_recovered",
            name: "acp.orphan_recovered",
            status: "orphaned",
            startedAt: now,
            endedAt: now,
            sessionId: workSessionId,
            taskId: workSessionId,
            attemptId,
            errorCode: "acp_orphaned_run",
            summary: {
              attemptId,
              workSessionId,
              frameCount: lines.length + 1,
              lastFrameSeq: lastFrame?.seq ?? null,
              lastFrameMethod: lastFrame?.method ?? null,
              lastFrameEventKind: lastFrame?.eventKind ?? null,
              recoveryDetected: true,
            },
          });
          const blobHash = traceStore.putBlob({
            traceId: runTraceId,
            spanId,
            role: "acp_frames",
            kind: "acp_frames_ndjson",
            dataClass: "personal",
            ttlHours: 24 * 7,
            payload: {
              format: "ndjson",
              orphaned: true,
              attemptId,
              workSessionId,
              frameCount: lines.length + 1,
              ndjson: compactNdjsonForArchive(recoveredNdjson),
            },
            sourceRefs: [
              { sourceKind: "work_attempt", sourceId: attemptId, sensitive: true },
              ...(workSessionId ? [{ sourceKind: "task", sourceId: workSessionId, sensitive: false }] : []),
            ],
          });
          if (blobHash) {
            traceStore.finishSpan({ spanId, traceId: runTraceId, status: "ok", endedAt: now, summaryPatch: { framesBlobHash: blobHash, statusOverride: "orphaned" } });
            traceStore.flush();
            if (traceStore.isBlobPersisted(blobHash)) {
              fs.rmSync(fullPath, { force: true });
            }
          }
          recovered += 1;
        } catch { /* fail-open */ }
      }
      try {
        if (fs.existsSync(traceDirPath) && fs.readdirSync(traceDirPath).length === 0) fs.rmdirSync(traceDirPath);
      } catch { /* ignore */ }
    }
    if (recovered > 0) traceStore.flush();
  } catch { /* fail-open */ }

  return { scanned, recovered };
}
