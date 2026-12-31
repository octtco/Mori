import { redactSecretString } from "../observability/redaction.ts";
import type { ModelProjection } from "../../types.ts";
import { resolveSideChatCapabilities } from "../cognition/side_chat_policy.ts";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern, resolveEffectiveDataClass } from "../../kernel/gateway.ts";
import { classifyLocalSensitivity, type KernelToolGateway } from "../../kernel/tool_gateway.ts";
import type {
  ChannelDataScope, ContextManifest, ContextManifestDynamicBlock, ContextManifestMemoryCandidate,
  ContextManifestRuleCandidate, MessageImageAttachment, MessageRecord, ModelConversationItem, ModelInputMessage,
  PersistedToolTraceEntry, SessionRecord, StoredDataClass, SupportedImageMime, ToolDescriptor, TraceBlobSourceRef, WireImagePart,
} from "../../types.ts";
import type { ContextContributor } from "../extensions/types.ts";
import { INLINE_CARDS_PROMPT_SECTION, projectAssistantContentForHistory } from "../cards/inline_cards_service.ts";
import { COMPANION_GROUNDING_PROTOCOL, NEUTRAL_WORK_SESSION_INSTRUCTIONS, type IdentityStore } from "../identity/identity_store.ts";
import { applyTurnContextEnvelope, formatUserMessageEnvelope } from "../model_wire/turn_envelope.ts";
import { estimateTokens } from "../model_wire/token_estimation.ts";
import { formatLocalTimestamp } from "../model_wire/time.ts";
import { parseToolArguments, reserveToolCallId } from "../model_wire/tool_calls.ts";
import { readToolReplay, removeToolReplay } from "../replay/tool_replay_store.ts";
import type { ContextWorkingState } from "./segmented_context.ts";

// --- Image Attachment Storage & Validation ---

export const MAX_IMAGE_UPLOAD_BYTES = 8 * 1024 * 1024;
const IMAGE_DIR = "inbox_images";
const IMAGE_EXT: Record<SupportedImageMime, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const IMAGE_SIGS = [
  ["image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ["image/jpeg", Buffer.from([0xff, 0xd8, 0xff])],
  ["image/gif", Buffer.from("GIF87a")],
  ["image/gif", Buffer.from("GIF89a")],
] as const;

export function detectImageMime(bytes: Uint8Array): SupportedImageMime | null {
  for (const [mime, sig] of IMAGE_SIGS) if (sig.every((b, i) => b === bytes[i])) return mime;
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString("latin1") === "RIFF"
    && Buffer.from(bytes.subarray(8, 12)).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

function imageDirectory(workspaceDir: string, create = false): string {
  const root = path.join(fs.realpathSync(workspaceDir), IMAGE_DIR);
  if (create) {
    try { fs.mkdirSync(root, { mode: 0o700 }); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  }
  if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== root) throw new Error("Unsafe workspace image directory.");
  return root;
}

export function saveUploadedImage(workspaceDir: string, input: { filename: string; dataBase64: string }): MessageImageAttachment {
  const encoded = input.dataBase64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
  if (!encoded || encoded.length > 4 * Math.ceil(MAX_IMAGE_UPLOAD_BYTES / 3)) throw new Error("Image upload must be between 1 byte and 8 MB.");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("Invalid image base64.");
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > MAX_IMAGE_UPLOAD_BYTES) throw new Error("Image upload must be between 1 byte and 8 MB.");
  const canonical = bytes.toString("base64");
  if (encoded !== canonical && encoded !== canonical.replace(/=+$/, "")) throw new Error("Invalid image base64.");
  const mimeType = detectImageMime(bytes);
  if (!mimeType) throw new Error("Unsupported image signature.");
  const stem = path.parse(path.posix.basename(input.filename.replaceAll("\\", "/"))).name
    .replace(/[^\p{L}\p{N}._-]/gu, "").replace(/\.{2,}/g, ".").replace(/^\.+/, "");
  const safeName = Array.from(stem).slice(0, 60).reduce((n, c) => (Buffer.byteLength(n + c) <= 180 ? n + c : n), "") || "image";
  const basename = `${safeName}.${IMAGE_EXT[mimeType]}`;
  const filename = `${Date.now()}-${randomUUID().slice(0, 8)}-${basename}`;
  fs.writeFileSync(path.join(imageDirectory(workspaceDir, true), filename), bytes, { flag: "wx", mode: 0o600 });
  return { workspacePath: `${IMAGE_DIR}/${filename}`, basename, mimeType, sizeBytes: bytes.length };
}

export function readWorkspaceImage(workspaceDir: string, workspacePath: string, withBytes: boolean) {
  if (!workspacePath.startsWith(`${IMAGE_DIR}/`) || /\.\.|[\\\0]/.test(workspacePath)) throw new Error("Invalid workspace image path.");
  const root = imageDirectory(workspaceDir);
  let candidate = root;
  for (const seg of workspacePath.slice(IMAGE_DIR.length + 1).split("/")) {
    if (!seg || seg === ".") throw new Error("Invalid workspace image path.");
    candidate = path.join(candidate, seg);
    if (fs.lstatSync(candidate).isSymbolicLink()) throw new Error("Workspace image symlinks are not allowed.");
  }
  const resolved = fs.realpathSync(candidate);
  if (resolved !== candidate || !resolved.startsWith(root + path.sep)) throw new Error("Unsafe workspace image path.");
  // O_NOFOLLOW prevents TOCTOU symlink swaps between realpath and open.
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > MAX_IMAGE_UPLOAD_BYTES) throw new Error("Invalid workspace image file.");
    const bytes = Buffer.alloc(withBytes ? stat.size : Math.min(stat.size, 12));
    let len = 0;
    while (len < bytes.length) {
      const n = fs.readSync(fd, bytes, len, bytes.length - len, len);
      if (!n) throw new Error("Incomplete workspace image file.");
      len += n;
    }
    const mimeType = detectImageMime(bytes);
    if (!mimeType) throw new Error("Unsupported image signature.");
    const basename = path.basename(resolved).replace(/^\d+-[0-9a-f]{8}-/, "");
    return { resolved, attachment: { workspacePath, basename, mimeType, sizeBytes: stat.size } satisfies MessageImageAttachment, bytes };
  } finally {
    fs.closeSync(fd);
  }
}

export function resolveSafeWorkspaceImagePath(workspaceDir: string, workspacePath: string): string {
  return readWorkspaceImage(workspaceDir, workspacePath, false).resolved;
}

export function materializeWireImages(workspaceDir: string, attachments: readonly MessageImageAttachment[]): WireImagePart[] {
  return attachments.flatMap(({ workspacePath }) => {
    try {
      const { attachment, bytes } = readWorkspaceImage(workspaceDir, workspacePath, true);
      return [{ mimeType: attachment.mimeType, basename: attachment.basename, dataBase64: bytes.toString("base64") }];
    } catch {
      return [];
    }
  });
}

export function isImageInputRejectionError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { status, body, message } = err as { status?: number; body?: string; message?: string };
  return (status === 400 || status === 422) && /\b(?:image|vision|multimodal|input_image|image_url)\b/i.test([body, message].join("\n"));
}

// --- Turn Prompt, History, Tool-Clear Watermark & Dynamic Context Builder ---

const RECENT_TOOL_TRACE_MESSAGES = 4;
const PROMPT_CACHE_WARM_WINDOW_MS = 15 * 60_000;
const TOOL_CLEAR_COLD_THRESHOLD_CHARS = 4_000;
const TOOL_CLEAR_HOT_THRESHOLD_CHARS = 40_000;
export const EXCLUDE_CLEAR_TOOLS = new Set(["memory_search", "conversation_history", "context_read_range", "context_outline"]);
export const PRIVATE_SCOPE_TOOLS = new Set([
  "local_fs_read",
  "local_fs",
  "local_exec",
  "memory_search",
  "memory_write",
  "memory_forget",
  "memory_save_raw",
  "conversation_history",
  "rule_write",
  "rule_revoke",
  "runtime_audit_inspect",
  "browser_read",
  "browser_act",
  "work_distill",
  "self_evolution_manage",
  "acp_agent_manage",
  "compress_context",
  "working_state_update",
  "context_outline",
  "context_read_range",
]);
export const COMPANION_ONLY_TOOLS = new Set([
  "identity_write",
  "memory_forget",
  "memory_save_raw",
  "rule_write",
  "rule_revoke",
  "self_evolution_manage",
  "acp_agent_manage",
  "work_session",
  "compress_context",
  "working_state_update",
  "context_outline",
  "context_read_range",
]);
export type ContextMessage = MessageRecord & { role: ModelInputMessage["role"] };

export function toolAllowedInSession(name: string, kind: SessionRecord["kind"]): boolean {
  return kind === "bot" ? name !== "work_request_clarification" : !COMPANION_ONLY_TOOLS.has(name);
}

export function deriveSafeTitle(content: string, sessionId: string, isRestricted: boolean): string {
  if (isRestricted) return `受限会话 #${sessionId.slice(-4)}`;
  const firstLine = content.split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return "新对话";
  const chars = Array.from(firstLine);
  return chars.length > 26 ? `${chars.slice(0, 26).join("")}…` : firstLine;
}

export function traceArguments(raw: string): string {
  if (detectInlineSecretPattern([raw])) return '{"_redacted":true}';
  return raw.length <= 4_000 && parseToolArguments(raw) ? raw : JSON.stringify({ _truncated: true, preview: raw.slice(0, 240) });
}

export function readFallbackIdentityHashes(dataDir: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  const dir = path.join(dataDir, "identity");
  for (const name of ["SOUL.md", "STYLE.md", "USER.md", "AGENTS.md"]) {
    try {
      const f = path.join(dir, name);
      if (fs.lstatSync(f).isFile()) hashes[name] = createHash("sha256").update(fs.readFileSync(f)).digest("hex");
    } catch { /* Identity files may not exist in bare kernel unit tests. */ }
  }
  return hashes;
}

export function buildStaticInstructions(params: {
  identityStore?: IdentityStore; dataDir: string; sessionKind: SessionRecord["kind"]; scope: ChannelDataScope;
}): { instructions: string; identityHashes: Record<string, string> } {
  const baseProtocol = params.sessionKind === "work" ? NEUTRAL_WORK_SESSION_INSTRUCTIONS : COMPANION_GROUNDING_PROTOCOL;
  let instructions = params.identityStore ? params.identityStore.compileSystemInstructions(baseProtocol, params.sessionKind) : baseProtocol;
  if (params.scope !== "full_trust") instructions = instructions.replace(/(?:^|\n)\[USER\.md\][\s\S]*?(?=\n\[|$)/, "");
  if (params.sessionKind === "bot") {
    instructions = `${instructions}\n\n${INLINE_CARDS_PROMPT_SECTION}`;
  }
  return { instructions, identityHashes: params.identityStore?.getHashes() ?? readFallbackIdentityHashes(params.dataDir) };
}

function shortHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/** Minimum snapshot security version proving Wiki directory & conflict rules propagated restricted dataClass (Phase 1 P0 #2). */
export const TURN_CONTEXT_SNAPSHOT_SECURITY_VERSION = 2;

/** Persisted clean dynamic turn context snapshot on `userMessage.metadata.turnContextSnapshot` for append-only cross-turn KV-cache stability. */
export interface PersistedTurnContextSnapshot {
  securityVersion?: number;
  envelope: string;
  dataClass: "public" | "personal";
  blockHashes: Record<string, string>;
  sourceRefs?: string[];
  cognitiveIds?: string[];
}

export interface DynamicBlockEntry {
  name: string;
  text: string;
  contentHash: string;
  dataClass: StoredDataClass;
  deduplicatable: boolean;
  receiptIds?: string[];
}

export interface DynamicTurnContextResult {
  blocks: string[];
  recalledMemoryIds: string[];
  dataClasses: StoredDataClass[];
  dynamicBlocks: ContextManifestDynamicBlock[];
  memoryCandidates: ContextManifestMemoryCandidate[];
  rules: ContextManifestRuleCandidate[];
  sourceRefs: TraceBlobSourceRef[];
  blockEntries?: DynamicBlockEntry[];
}

interface RevocationIndexCacheEntry {
  mtimeNs: bigint;
  size: bigint;
  revokedItems: Set<string>;
  revokedSources: Set<string>;
}
const revocationFileCache = new Map<string, RevocationIndexCacheEntry>();

function loadRevocationSets(dataDir: string): { revokedItems: Set<string>; revokedSources: Set<string> } {
  const revPath = path.join(dataDir, "memory_meta", "revocations.jsonl");
  const stat = fs.lstatSync(revPath, { bigint: true, throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    revocationFileCache.delete(revPath);
    return { revokedItems: new Set(), revokedSources: new Set() };
  }
  const cached = revocationFileCache.get(revPath);
  if (cached && cached.mtimeNs === stat.mtimeNs && cached.size === stat.size) {
    return cached;
  }
  const revokedItems = new Set<string>();
  const revokedSources = new Set<string>();
  try {
    const raw = fs.readFileSync(revPath, "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as { itemId?: unknown; sourceRefs?: unknown; scopeValue?: unknown };
        if (typeof entry.itemId === "string" && entry.itemId) revokedItems.add(entry.itemId);
        if (typeof entry.scopeValue === "string" && entry.scopeValue) revokedSources.add(entry.scopeValue);
        if (Array.isArray(entry.sourceRefs)) {
          for (const ref of entry.sourceRefs) {
            if (typeof ref === "string" && ref) revokedSources.add(ref);
          }
        }
      } catch (err) {
        void err; /* Skip malformed JSONL line */
      }
    }
  } catch (err) {
    void err; /* Revocation read error falls back to empty set */
  }
  const next: RevocationIndexCacheEntry = { mtimeNs: stat.mtimeNs, size: stat.size, revokedItems, revokedSources };
  revocationFileCache.set(revPath, next);
  return next;
}

export function parsePersistedTurnContextSnapshot(raw: unknown): PersistedTurnContextSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.envelope !== "string" || !obj.envelope.startsWith("[TURN CONTEXT")) return null;
  if (obj.dataClass !== "public" && obj.dataClass !== "personal") return null;
  const blockHashes: Record<string, string> = {};
  if (obj.blockHashes && typeof obj.blockHashes === "object" && !Array.isArray(obj.blockHashes)) {
    for (const [k, v] of Object.entries(obj.blockHashes as Record<string, unknown>)) {
      if (typeof v === "string") blockHashes[k] = v;
    }
  }
  const sourceRefs = Array.isArray(obj.sourceRefs)
    ? obj.sourceRefs.filter((r): r is string => typeof r === "string" && r.length > 0)
    : undefined;
  const cognitiveIds = Array.isArray(obj.cognitiveIds)
    ? obj.cognitiveIds.filter((r): r is string => typeof r === "string" && r.length > 0)
    : undefined;
  const securityVersion = typeof obj.securityVersion === "number" && Number.isInteger(obj.securityVersion)
    ? obj.securityVersion
    : undefined;
  return {
    ...(securityVersion !== undefined ? { securityVersion } : {}),
    envelope: obj.envelope,
    dataClass: obj.dataClass,
    blockHashes,
    ...(sourceRefs?.length ? { sourceRefs } : {}),
    ...(cognitiveIds?.length ? { cognitiveIds } : {}),
  };
}

function isSideChatStillEligibleForMainReplay(db: KernelDatabase, sessionId: string): boolean {
  if (!resolveSideChatCapabilities(db.getSession(sessionId)).allowMainReplay) return false;
  try {
    const row = db.raw
      .query<{ status: string; data_class: string }, [string]>(
        `SELECT sc.status, s.data_class
         FROM side_chats sc
         JOIN sessions s ON s.id = sc.session_id
         WHERE sc.session_id = ?
         LIMIT 1`,
      )
      .get(sessionId);
    if (!row) return true; // Not a side-chat session.
    if (row.status !== "active" || row.data_class === "restricted") return false;
    const hasRestrictedMsg = db.raw
      .query<{ found: number }, [string]>(
        "SELECT 1 AS found FROM messages WHERE session_id = ? AND data_class = 'restricted' LIMIT 1",
      )
      .get(sessionId);
    return !hasRestrictedMsg;
  } catch {
    return false;
  }
}

function isTurnContextSnapshotSafeToReplay(
  db: KernelDatabase,
  snap: PersistedTurnContextSnapshot,
  scope: ChannelDataScope,
): boolean {
  // Reject pre-Phase-1 snapshots that lack the verified security version gate (may contain downgraded restricted Wiki/rules).
  if (snap.securityVersion !== TURN_CONTEXT_SNAPSHOT_SECURITY_VERSION) return false;
  if (scope === "public_only" && snap.dataClass !== "public") return false;
  if (detectInlineSecretPattern([snap.envelope]) || classifyLocalSensitivity(snap.envelope).level === "secret") return false;
  const { revokedItems, revokedSources } = loadRevocationSets(db.dataDir);
  if (snap.cognitiveIds?.length) {
    for (const id of snap.cognitiveIds) {
      if (revokedItems.has(id) || revokedSources.has(id)) return false;
      try {
        const row = db.raw
          .query<{ classification: string | null; state: string }, [string]>(
            "SELECT classification, state FROM cognitive_index WHERE item_id = ? LIMIT 1",
          )
          .get(id);
        if (row && (row.classification === "restricted" || row.state === "revoked")) return false;
      } catch {
        return false;
      }
    }
  }
  if (snap.sourceRefs?.length) {
    for (const ref of snap.sourceRefs) {
      if (revokedSources.has(ref) || revokedItems.has(ref)) return false;
      if (ref.startsWith("message:")) {
        const msgId = ref.slice("message:".length);
        const referenced = db.getMessage(msgId);
        if (!referenced || referenced.metadata.superseded === true) return false;
        if (referenced.dataClass === "restricted") return false;
        if (scope === "public_only" && referenced.dataClass !== "public") return false;
        if (!isSideChatStillEligibleForMainReplay(db, referenced.sessionId)) return false;
      } else if (ref.startsWith("session:")) {
        const sessId = ref.slice("session:".length);
        if (!isSideChatStillEligibleForMainReplay(db, sessId)) return false;
      }
    }
  }
  return true;
}

const toolSchemaMetaCache = new WeakMap<
  ToolDescriptor["parameters"],
  { name: string; description: string; schemaHash: string; tokenEstimate: number }
>();

export function getCachedToolSchemaMeta(t: ToolDescriptor): { schemaHash: string; tokenEstimate: number } {
  const cached = toolSchemaMetaCache.get(t.parameters);
  if (cached && cached.name === t.name && cached.description === t.description) {
    return { schemaHash: cached.schemaHash, tokenEstimate: cached.tokenEstimate };
  }
  const serialized = JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters });
  const schemaHash = shortHash(serialized);
  const tokenEstimate = estimateTokens(t);
  toolSchemaMetaCache.set(t.parameters, { name: t.name, description: t.description, schemaHash, tokenEstimate });
  return { schemaHash, tokenEstimate };
}

export function formatAcpRosterBlock(rawText: string | null | undefined): string | null {
  const trimmed = typeof rawText === "string" ? rawText.trim() : "";
  if (!trimmed) return null;
  return trimmed.startsWith("[AVAILABLE ACP ROSTER]")
    ? trimmed
    : `[AVAILABLE ACP ROSTER]\n${trimmed}\n[/AVAILABLE ACP ROSTER]`;
}

export function createAcpRosterContextContributor(
  getAcpRosterText: () => string | null | undefined,
): ContextContributor {
  return {
    name: "acp_roster",
    contribute: ({ session, scope }) => {
      if (session.kind !== "bot" || scope === "public_only") return null;
      let raw: string | null | undefined;
      try {
        raw = getAcpRosterText();
      } catch {
        return null;
      }
      const text = formatAcpRosterBlock(raw);
      if (!text) return null;
      return { text, dataClass: "public" };
    },
  };
}

export function createDeviceNodesContextContributor(
  hub: { renderNodesForPrompt: (opts?: { maxChars?: number }) => string },
): ContextContributor {
  return {
    name: "device_nodes",
    contribute: ({ session, scope }) => {
      if (session.kind !== "bot" || scope === "public_only") return null;
      let raw: string;
      try {
        raw = hub.renderNodesForPrompt({ maxChars: 900 });
      } catch {
        // Device node status rendering never blocks a turn.
        return null;
      }
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      if (!trimmed || detectInlineSecretPattern([trimmed])) return null;
      const text = trimmed.startsWith("[DEVICE NODES]")
        ? trimmed
        : `[DEVICE NODES]\n${trimmed}\n[/DEVICE NODES]`;
      return { text, dataClass: "public" };
    },
  };
}

export type DreamNoticeSource =
  | { consumePendingTailNotices: (sessionId: string) => readonly string[] | null | undefined }
  | ((sessionId: string) => readonly string[] | null | undefined);

export function formatDreamNoticeBlock(notices: readonly string[] | null | undefined): string | null {
  if (!Array.isArray(notices) || notices.length === 0) return null;
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const raw of notices) {
    if (typeof raw !== "string") continue;
    const cleaned = raw
      .replace(/[\r\n]+/g, " ")
      .replace(/^\s*[-*•]\s+/, "")
      .replaceAll("[/BACKGROUND MEMORY & DREAM UPDATES]", "[/BACKGROUND MEMORY & DREAM UPDATES ESCAPED]")
      .trim();
    if (!cleaned || detectInlineSecretPattern([cleaned])) continue;
    const bounded = cleaned.length > 320 ? `${cleaned.slice(0, 319)}…` : cleaned;
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    lines.push(`- ${bounded}`);
    if (lines.length >= 10) break;
  }
  if (lines.length === 0) return null;
  return `[BACKGROUND MEMORY & DREAM UPDATES]\n${lines.join("\n")}\n[/BACKGROUND MEMORY & DREAM UPDATES]`;
}

export function isSessionEligibleForDreamNotices(session: SessionRecord, db?: KernelDatabase): boolean {
  if (session.kind !== "bot") return false;
  if (session.channel === "web_sidechat") return false;
  if (session.dataClass === "restricted") return false;
  if (!session.isPrimary) return false;
  if (db) {
    try {
      const side = db.raw
        .query<{ session_id: string }, [string]>("SELECT session_id FROM side_chats WHERE session_id = ?")
        .get(session.id);
      if (side) return false;
    } catch {
      // Fallback to channel/isPrimary guard if side_chats table is unavailable.
    }
  }
  return true;
}

export function createDreamNoticeContextContributor(
  source: DreamNoticeSource,
  options?: { db?: KernelDatabase },
): ContextContributor {
  return {
    name: "dream_notices",
    contribute: ({ session, scope }) => {
      if (scope === "public_only" || !isSessionEligibleForDreamNotices(session, options?.db)) return null;
      let raw: readonly string[] | null | undefined;
      try {
        raw = typeof source === "function" ? source(session.id) : source.consumePendingTailNotices(session.id);
      } catch {
        return null;
      }
      const text = formatDreamNoticeBlock(raw);
      if (!text) return null;
      return { text, dataClass: "personal" };
    },
  };
}

export interface WorkingStateStoreSource {
  getWorkingState(sessionId: string): ContextWorkingState;
  formatWorkingStateBlock(state: ContextWorkingState | null | undefined): string | null;
}

export function createWorkingStateContextContributor(store: WorkingStateStoreSource): ContextContributor {
  return {
    name: "working_state",
    contribute: ({ session, scope, allowRestricted }) => {
      if (session.kind !== "bot" || scope === "public_only") return null;
      let state: ContextWorkingState;
      let text: string | null;
      try {
        state = store.getWorkingState(session.id);
        const isRestricted = session.dataClass === "restricted" || state.dataClass === "restricted";
        if (isRestricted && !allowRestricted) return null;
        text = store.formatWorkingStateBlock(state);
      } catch {
        return null;
      }
      if (!text || detectInlineSecretPattern([text])) return null;
      const isRestricted = session.dataClass === "restricted" || state.dataClass === "restricted";
      return {
        text,
        dataClass: isRestricted ? "restricted" : "personal",
      };
    },
  };
}

export function formatContextBudgetHint(occupancyRatio: number, uncompressedCount: number): string | null {
  if (!Number.isFinite(occupancyRatio) || occupancyRatio < 0.80) return null;
  const count = Number.isFinite(uncompressedCount) ? Math.max(0, Math.floor(uncompressedCount)) : 0;
  if (count <= 0) return null;
  const pct = Math.min(999, Math.round(occupancyRatio * 100));
  return `[CONTEXT BUDGET HINT] Context occupancy is ~${pct}% (${count} uncompressed messages). You may call context_outline and compress_context to fold wrapped-up earlier segments while preserving the latest turn and active working state.`;
}

export interface RuntimeHealthPulseItem {
  kind: "failure" | "approval" | "stalled_work";
  summary: string;
}

export interface RuntimeHealthPulseSource {
  db?: KernelDatabase;
  getRecentAnomalies?: (params: { sessionId: string; windowMinutes: number }) => readonly { message: string; code?: string | null; at?: string | null }[];
  listPendingApprovals?: () => readonly { id: string; title: string; sessionId?: string }[];
  listStalledWork?: () => readonly { workSessionId: string; title: string; status: string; reason?: string | null }[];
  windowMinutes?: number;
}

/**
 * Formats a compact, zero-noise runtime anomaly pulse (`null` when completely healthy -> 0 tokens added).
 */
export function formatRuntimeHealthPulseBlock(items: readonly RuntimeHealthPulseItem[] | null | undefined): string | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const cleaned = item.summary
      .replace(/[\r\n]+/g, " ")
      .replaceAll("[/RUNTIME HEALTH PULSE]", "[/RUNTIME HEALTH PULSE ESCAPED]")
      .trim();
    if (!cleaned || detectInlineSecretPattern([cleaned])) continue;
    const line = `- [${item.kind}] ${cleaned.length > 100 ? `${cleaned.slice(0, 99)}…` : cleaned}`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
    if (lines.length >= 3) break;
  }
  if (lines.length === 0) return null;
  const body = `[RUNTIME HEALTH PULSE]\n${lines.join("\n")}\n(如需排查详情，可先调用一次 runtime_audit_inspect(section="diagnose"))\n[/RUNTIME HEALTH PULSE]`;
  return body.length <= 420 ? body : `${body.slice(0, 390)}…\n[/RUNTIME HEALTH PULSE]`;
}

/**
 * Zero-noise proactive self-awareness contributor (P2-1):
 * Returns `null` (0 tokens, Prompt Cache untouched) whenever runtime is healthy;
 * emits a compact <=420-char notice ONLY when an unhandled recent failure, pending approval, or stalled worker exists.
 */
export function createRuntimeHealthPulseContextContributor(source: RuntimeHealthPulseSource): ContextContributor {
  const windowMinutes = Math.max(1, Math.min(24 * 60, source.windowMinutes ?? 30));
  return {
    name: "runtime_health_pulse",
    contribute: ({ session, scope }) => {
      if (session.kind !== "bot" || scope === "public_only") return null;
      const items: RuntimeHealthPulseItem[] = [];
      try {
        const anomalies = source.getRecentAnomalies?.({ sessionId: session.id, windowMinutes }) ?? [];
        for (const a of anomalies.slice(0, 2)) {
          const msg = [a.code ? `${a.code}:` : "", a.message].filter(Boolean).join(" ").trim();
          if (msg) items.push({ kind: "failure", summary: msg });
        }
      } catch (err) {
        void err; /* Health pulse never blocks a turn. */
      }
      try {
        const approvals = source.listPendingApprovals
          ? source.listPendingApprovals()
          : source.db
            ? source.db.raw
                .query<{ id: string; title: string; session_id: string }, []>(
                  "SELECT id, title, session_id FROM approvals_executions WHERE record_kind = 'approval' AND status = 'pending' ORDER BY created_at DESC LIMIT 3",
                )
                .all()
                .map((r) => ({ id: r.id, title: r.title, sessionId: r.session_id }))
            : [];
        if (approvals.length === 1) {
          items.push({ kind: "approval", summary: `1 项待审批：${approvals[0]!.title}` });
        } else if (approvals.length > 1) {
          items.push({ kind: "approval", summary: `${approvals.length} 项待审批（最新：${approvals[0]!.title}）` });
        }
      } catch (err) {
        void err; /* Approval check never blocks a turn. */
      }
      try {
        const stalled = source.listStalledWork
          ? source.listStalledWork()
          : source.db
            ? source.db.raw
                .query<{ id: string; title: string; status: string }, []>(
                  "SELECT id, title, status FROM sessions WHERE kind = 'work' AND status = 'paused' ORDER BY updated_at DESC LIMIT 2",
                )
                .all()
                .map((r) => ({ workSessionId: r.id, title: r.title, status: r.status, reason: null }))
            : [];
        for (const w of stalled.slice(0, 2)) {
          items.push({ kind: "stalled_work", summary: `后台任务暂停：「${w.title}」${w.reason ? `（${w.reason}）` : ""}` });
        }
      } catch (err) {
        void err; /* Work status check never blocks a turn. */
      }
      const text = formatRuntimeHealthPulseBlock(items);
      if (!text) return null;
      return { text, dataClass: "personal" };
    },
  };
}

const RECENT_ACTIVE_SIDE_CHAT_WINDOW_MS = 15 * 60_000;
const RECENT_ACTIVE_SIDE_CHAT_MAX_ITEMS = 3;
const RECENT_ACTIVE_SIDE_CHAT_MAX_CHARS = 200;

/**
 * Summarizes up to 3 non-restricted active side chats updated within the last 15 minutes
 * as a single compact <=200-char dynamic line for `main_chat` ONLY (never `side_chat`, never `public_only`).
 */
export function buildRecentActiveSideChatHint(
  db: KernelDatabase,
  session: SessionRecord,
  nowMs: number = Date.now(),
): { text: string; sourceRefs: TraceBlobSourceRef[] } | null {
  if (!isSessionEligibleForDreamNotices(session, db)) {
    return null;
  }
  try {

    const cutoffIso = new Date(nowMs - RECENT_ACTIVE_SIDE_CHAT_WINDOW_MS).toISOString();
    const rows = db.raw
      .query<
        { session_id: string; topic: string; session_title: string; effective_updated_at: string },
        [string, string]
      >(
        `SELECT sc.session_id,
                sc.topic,
                s.title AS session_title,
                CASE WHEN s.updated_at > sc.updated_at THEN s.updated_at ELSE sc.updated_at END AS effective_updated_at
         FROM side_chats sc
         JOIN sessions s ON s.id = sc.session_id
         WHERE sc.parent_session_id = ?
           AND sc.status = 'active'
           AND s.data_class != 'restricted'
           AND NOT EXISTS (
             SELECT 1 FROM messages rm
             WHERE rm.session_id = sc.session_id AND rm.data_class = 'restricted'
           )
           AND (CASE WHEN s.updated_at > sc.updated_at THEN s.updated_at ELSE sc.updated_at END) >= ?
         ORDER BY effective_updated_at DESC`,
      )
      .all(session.id, cutoffIso)
      .filter(r => resolveSideChatCapabilities(db.getSession(r.session_id)).allowMainReplay).slice(0, 6);
    if (rows.length === 0) return null;

    const latestMsgStmt = db.raw.query<{ id: string; content: string }, [string]>(
      `SELECT id, content
       FROM messages
       WHERE session_id = ?
         AND role IN ('user', 'assistant')
         AND status = 'committed'
         AND data_class != 'restricted'
         AND (NOT json_valid(metadata_json) OR COALESCE(json_extract(metadata_json, '$.superseded'), 0) != 1)
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    );

    const prefix = "[RECENT SIDE CHATS] ";
    const entries: string[] = [];
    const sourceRefs: TraceBlobSourceRef[] = [];
    for (const row of rows) {
      if (entries.length >= RECENT_ACTIVE_SIDE_CHAT_MAX_ITEMS) break;
      const latestMsg = latestMsgStmt.get(row.session_id);
      const rawTitle = (row.topic || row.session_title || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
      if (!rawTitle || detectInlineSecretPattern([rawTitle]) || classifyLocalSensitivity(rawTitle).level === "secret") continue;
      if (!latestMsg && /^(?:新旁聊|new side chat)$/i.test(rawTitle)) continue;

      const cleanPreview = latestMsg
        ? latestMsg.content.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim()
        : "";
      if (cleanPreview && (detectInlineSecretPattern([cleanPreview]) || classifyLocalSensitivity(cleanPreview).level === "secret")) continue;

      const titleChars = Array.from(rawTitle);
      const shortTitle = titleChars.length > 18 ? `${titleChars.slice(0, 17).join("")}…` : rawTitle;
      const previewChars = Array.from(cleanPreview);
      const shortPreview = previewChars.length > 26 ? `${previewChars.slice(0, 25).join("")}…` : cleanPreview;
      const piece = shortPreview ? `${shortTitle}:${shortPreview}` : shortTitle;

      const candidateLine = `${prefix}${[...entries, piece].join(" | ")}`;
      if (candidateLine.length <= RECENT_ACTIVE_SIDE_CHAT_MAX_CHARS) {
        entries.push(piece);
        sourceRefs.push({ sourceKind: "session", sourceId: row.session_id, sensitive: false });
        if (latestMsg) sourceRefs.push({ sourceKind: "message", sourceId: latestMsg.id, sensitive: true });
      } else if (entries.length === 0) {
        const budget = Math.max(8, RECENT_ACTIVE_SIDE_CHAT_MAX_CHARS - prefix.length - 1);
        let truncated = "";
        for (const ch of Array.from(piece)) {
          if (truncated.length + ch.length > budget) break;
          truncated += ch;
        }
        if (truncated) {
          entries.push(`${truncated}…`);
          sourceRefs.push({ sourceKind: "session", sourceId: row.session_id, sensitive: false });
          if (latestMsg) sourceRefs.push({ sourceKind: "message", sourceId: latestMsg.id, sensitive: true });
        }
        break;
      } else {
        break;
      }
    }
    if (entries.length === 0) return null;
    const text = `${prefix}${entries.join(" | ")}`;
    return { text, sourceRefs };
  } catch {
    return null;
  }
}

export function collectDynamicTurnContext(params: {
  db: KernelDatabase; session: SessionRecord; userMessage: MessageRecord; scope: ChannelDataScope;
  allowRestricted?: boolean;
  onBeforeBotTurn?: (session: SessionRecord, userContent: string) => string | null;
  buildLiveWorkMap?: (session: SessionRecord, scope: ChannelDataScope, allowRestricted?: boolean) => string | { text: string; dataClass: StoredDataClass } | null;
  acpRosterText?: string | null;
  getAcpRosterText?: () => string | null | undefined;
  dreamNotices?: readonly string[] | null;
  consumeDreamNotices?: (sessionId: string) => readonly string[] | null | undefined;
  contextContributors: readonly ContextContributor[];
  contextAugmenter?: (p: { session: SessionRecord; userQuery: string; scope: ChannelDataScope; allowRestricted?: boolean }) => { text: string; recalledMemoryIds: string[]; dataClass: StoredDataClass } | null;
}): DynamicTurnContextResult {
  const blocks: string[] = [], recalledMemoryIds: string[] = [], dataClasses: StoredDataClass[] = [];
  const blockEntries: DynamicBlockEntry[] = [];
  const dynamicBlocks: ContextManifestDynamicBlock[] = [];
  const memoryCandidates: ContextManifestMemoryCandidate[] = [];
  const rules: ContextManifestRuleCandidate[] = [];
  const sourceRefs: TraceBlobSourceRef[] = [];
  const { db, session, userMessage, scope } = params;
  const allowRestricted = params.allowRestricted === true;
  const pushBlock = (
    name: string,
    text: string,
    dataClass: StoredDataClass,
    opts?: { deduplicatable?: boolean; publicPreview?: string; receiptIds?: string[] },
  ) => {
    const contentHash = shortHash(text);
    blocks.push(text);
    dataClasses.push(dataClass);
    blockEntries.push({ name, text, contentHash, dataClass, receiptIds: opts?.receiptIds, deduplicatable: opts?.deduplicatable ?? true });
    dynamicBlocks.push({
      name,
      contentHash,
      tokenEstimate: estimateTokens(text),
      dataClass,
      included: true,
      ...(opts?.publicPreview ? { publicPreview: opts.publicPreview } : {}),
    });
  };

  if (session.kind === "bot" && params.onBeforeBotTurn) {
    try {
      const notice = params.onBeforeBotTurn(session, userMessage.content);
      if (notice) {
        pushBlock("before_bot_turn", notice, "personal", { deduplicatable: false });
      }
    } catch (err) { void err; /* Pre-turn hook never blocks a turn. */ }
  }

  if (session.kind === "bot" && session.channel === "web_sidechat" && scope !== "public_only") {
    try {
      const side = db.raw.query<{ parent_session_id: string; anchor_message_id: string | null; topic: string }, [string]>(
        "SELECT parent_session_id, anchor_message_id, topic FROM side_chats WHERE session_id = ?"
      ).get(session.id);
      if (side) {
        const lines = [`旁聊主题：${side.topic}`];
        let anchorClass: StoredDataClass = "personal";
        const spec = resolveSideChatCapabilities(session).spec;
        const scene = spec?.scenePrompt;
        if (scene) {
          const level = classifyLocalSensitivity(scene).level;
          if (level !== "secret" && !detectInlineSecretPattern([scene]) && (level !== "restricted" || allowRestricted)) {
            pushBlock("side_chat_scene", `[SIDE CHAT SCENE]\n${JSON.stringify(scene)}\n[/SIDE CHAT SCENE]`,
              level === "restricted" ? "restricted" : "personal", { deduplicatable: false });
          }
        }
        if (side.anchor_message_id) {
          const radius = spec?.includeAnchorNeighbors === true ? 1 : 0;
          const nearby = db.listMessagesAround(side.parent_session_id, [side.anchor_message_id], { before: radius, after: radius })
            .filter(m => m.status === "committed" && !m.metadata.superseded && (m.dataClass !== "restricted" || allowRestricted));
          const anchor = nearby.find(m => m.id === side.anchor_message_id);
          if (!anchor || (spec?.anchorExcerpt && !anchor.content.includes(spec.anchorExcerpt))) {
            lines.push("[锚定原消息已变更或不可用，不再作为上下文注入]");
          } else {
            for (const m of nearby) {
              const target = m.id === anchor.id;
              if (!target && !radius) continue;
              const raw = target && spec?.anchorExcerpt ? spec.anchorExcerpt : m.content;
              const chars = Array.from(raw);
              const text = chars.length > 1200 ? chars.slice(0, 1200).join("") + "[已截取前 1200 字]" : raw;
              if (m.dataClass === "restricted") anchorClass = "restricted";
              lines.push(`${target ? "[锚定消息]" : "[邻近上文]"} ${m.role === "user" ? "用户" : "助手"}：${text}`);
              sourceRefs.push({ sourceKind: "message", sourceId: m.id, sensitive: true });
            }
          }
        }
        const sideBlock = `[SIDE CHAT ANCHOR]\n${lines.join("\n")}\n[/SIDE CHAT ANCHOR]`;
        pushBlock("side_chat_anchor", sideBlock, anchorClass);
      }
    } catch (err) { void err; /* Side chat lookup never blocks turn. */ }
  }

  if (session.kind === "bot" && scope !== "public_only") {
    const map = params.buildLiveWorkMap?.(session, scope, allowRestricted);
    if (map) {
      const mapText = typeof map === "string" ? map : map.text;
      const mapClass = typeof map === "string" ? "personal" : map.dataClass;
      pushBlock("live_work_map", mapText, mapClass);
    }
    let rawRoster: string | null | undefined = params.acpRosterText;
    if (rawRoster === undefined && params.getAcpRosterText) {
      try {
        rawRoster = params.getAcpRosterText();
      } catch (err) {
        void err;
        rawRoster = null;
      }
    }
    const rosterBlock = formatAcpRosterBlock(rawRoster);
    if (rosterBlock) {
      pushBlock("acp_roster", rosterBlock, "public", {
        publicPreview: !detectInlineSecretPattern([rosterBlock]) ? rosterBlock.slice(0, 480) : undefined,
      });
    }
  }

  if (scope !== "public_only") {
    for (const c of params.contextContributors) {
      try {
        const extra = c.contribute({ session, userQuery: userMessage.content, scope, allowRestricted });
        if (extra?.diagnostics?.memoryCandidates?.length) memoryCandidates.push(...extra.diagnostics.memoryCandidates);
        if (extra?.diagnostics?.rules?.length) rules.push(...extra.diagnostics.rules);
        if (extra?.diagnostics?.sourceRefs?.length) sourceRefs.push(...extra.diagnostics.sourceRefs);
        if (extra?.text) {
          if (extra.recalledMemoryIds?.length) recalledMemoryIds.push(...extra.recalledMemoryIds);
          const ids = new Set(extra.recalledMemoryIds);
          const receiptIds = extra.diagnostics?.memoryCandidates?.filter((item) =>
            item.decision === "included" && ids.has(item.id) && item.dataClass !== "restricted"
            && item.source !== "retired_history" && item.source !== "wiki_directory"
          ).map((item) => item.id) ?? [];
          const applied = new Set(extra.diagnostics?.rules?.filter((r) => r.decision === "applied" && r.dataClass !== "restricted").map((r) => r.id));
          for (const ref of extra.diagnostics?.sourceRefs ?? []) {
            if (ref.sourceKind === "cognitive_doc" && applied.has(ref.sourceId)) receiptIds.push(ref.sourceId);
          }
          const deduplicatable = c.name !== "dream_notices" && c.name !== "runtime_health_pulse";
          pushBlock(c.name, extra.text, extra.dataClass, {
            deduplicatable, receiptIds,
            publicPreview: extra.dataClass === "public" && !detectInlineSecretPattern([extra.text])
              ? extra.text.slice(0, 480)
              : undefined,
          });
        } else {
          dynamicBlocks.push({
            name: c.name,
            contentHash: "",
            tokenEstimate: 0,
            dataClass: extra?.dataClass ?? "public",
            included: false,
            reason: extra ? "empty_text" : "no_contribution",
          });
        }
      } catch (err) {
        void err;
        dynamicBlocks.push({
          name: c.name,
          contentHash: "",
          tokenEstimate: 0,
          dataClass: "public",
          included: false,
          reason: "contributor_error",
        });
      }
    }
    if (params.contextAugmenter) {
      const extra = params.contextAugmenter({ session, userQuery: userMessage.content, scope, allowRestricted });
      if (extra?.text) {
        recalledMemoryIds.push(...extra.recalledMemoryIds);
        pushBlock("context_augmenter", extra.text, extra.dataClass);
      }
    }
    if ((params.dreamNotices !== undefined || params.consumeDreamNotices !== undefined) && isSessionEligibleForDreamNotices(session, db)) {
      let rawDreamNotices: readonly string[] | null | undefined = params.dreamNotices;
      if (rawDreamNotices === undefined && params.consumeDreamNotices) {
        try {
          rawDreamNotices = params.consumeDreamNotices(session.id);
        } catch (err) {
          void err;
          rawDreamNotices = null;
        }
      }
      const dreamBlock = formatDreamNoticeBlock(rawDreamNotices);
      if (dreamBlock) {
        pushBlock("dream_notices", dreamBlock, "personal", { deduplicatable: false });
      }
    }
    if (isSessionEligibleForDreamNotices(session, db)) {
      const sideHint = buildRecentActiveSideChatHint(db, session);
      if (sideHint) {
        sourceRefs.push(...sideHint.sourceRefs);
        pushBlock("recent_active_side_chats", sideHint.text, "personal", { deduplicatable: true });
      }
    }
  } else {
    for (const c of params.contextContributors) {
      dynamicBlocks.push({
        name: c.name,
        contentHash: "",
        tokenEstimate: 0,
        dataClass: "public",
        included: false,
        reason: "public_only_scope",
      });
    }
  }
  return { blocks, recalledMemoryIds, dataClasses, dynamicBlocks, memoryCandidates, rules, sourceRefs, blockEntries };
}

export function selectContextHistoryWithDiagnostics(
  all: MessageRecord[], upToMessageId: string, scope: ChannelDataScope, afterIndex: number, maxMessages: number,
  includeRestricted = false,
): { history: ContextMessage[]; excludedMessageCount: number; excludedReasons: Record<string, number> } {
  const cutoff = all.findIndex((m) => m.id === upToMessageId);
  const limit = scope === "work_only" ? 1 : maxMessages;
  const ctx: ContextMessage[] = [];
  const excludedReasons: Record<string, number> = {};
  const bump = (reason: string) => { excludedReasons[reason] = (excludedReasons[reason] ?? 0) + 1; };
  if (afterIndex >= 0) excludedReasons.before_window_anchor = afterIndex + 1;

  const endIdx = cutoff < 0 ? all.length - 1 : cutoff;
  for (let i = endIdx; i > afterIndex; i -= 1) {
    const m = all[i]!;
    if (m.role !== "user" && m.role !== "assistant") { bump("non_dialogue_role"); continue; }
    const interrupted = m.status === "interrupted" && (m.content.trim().length > 0 || (m.role === "assistant" && Boolean(m.metadata.toolTrace?.length)));
    if (m.status !== "committed" && !interrupted) { bump(`status_${m.status}`); continue; }
    // V1.3 V05: legacy restricted history stays isolated locally unless explicitly opted in (keep current message so egress policy can audit/block it).
    if (!includeRestricted && m.dataClass === "restricted" && m.id !== upToMessageId) { bump("restricted_isolated"); continue; }
    if (ctx.length >= limit) { bump("max_messages_cutoff"); continue; }
    ctx.push({ ...m, role: m.role });
  }
  const reversed = ctx.reverse();
  const history = reversed.filter((m) => {
    if (scope === "public_only" && m.dataClass !== "public") {
      bump("public_only_filtered");
      return false;
    }
    return true;
  });
  const excludedMessageCount = Object.values(excludedReasons).reduce((acc, n) => acc + n, 0);
  return { history, excludedMessageCount, excludedReasons };
}

export function selectContextHistory(
  all: MessageRecord[], upToMessageId: string, scope: ChannelDataScope, afterIndex: number, maxMessages: number,
  includeRestricted = false,
): ContextMessage[] {
  return selectContextHistoryWithDiagnostics(all, upToMessageId, scope, afterIndex, maxMessages, includeRestricted).history;
}

export function buildContextManifest(params: {
  stepIndex: number;
  session: SessionRecord;
  instructions: string;
  identityHashes: Record<string, string>;
  compactionCutoffMessageId: string | null;
  history: readonly ContextMessage[];
  excludedMessageCount: number;
  excludedReasons: Record<string, number>;
  items: readonly ModelConversationItem[];
  currentTurnItemStart: number | null;
  dynamic: DynamicTurnContextResult;
  tools: ReadonlyArray<ToolDescriptor & { effectiveMode?: string }>;
  scope: ChannelDataScope;
  dataClass: StoredDataClass;
  allowRestricted: boolean;
  trustedConversation: boolean;
  segmentedContext?: ContextManifest["segmentedContext"];
  precomputedStatic?: {
    instructionsContentHash: string;
    instructionsTokens: number;
    toolEntries: Array<{ name: string; schemaHash: string; effectiveMode: string }>;
    toolsDigest: string;
    toolsTokens: number;
  };
}): ContextManifest {
  const baseProtocol = params.session.kind === "work" ? NEUTRAL_WORK_SESSION_INSTRUCTIONS : COMPANION_GROUNDING_PROTOCOL;
  const instructionsContentHash = params.precomputedStatic?.instructionsContentHash ?? shortHash(params.instructions);
  const protocolHash = shortHash(baseProtocol);
  const instructionsTokens = params.precomputedStatic?.instructionsTokens ?? estimateTokens(params.instructions);
  const toolEntries = params.precomputedStatic?.toolEntries ?? params.tools.map((t) => ({
    name: t.name,
    schemaHash: getCachedToolSchemaMeta(t).schemaHash,
    effectiveMode: t.effectiveMode ?? t.defaultPermission,
  }));
  const toolsTokens = params.precomputedStatic?.toolsTokens ?? params.tools.reduce((sum, t) => sum + getCachedToolSchemaMeta(t).tokenEstimate, 0);
  const itemsTokens = estimateTokens(params.items);

  const itemShape = params.items.map((it) => {
    if (it.type === "message") return `m:${it.role}:${it.dataClass}:${shortHash(it.content)}:${it.images?.length ?? 0}`;
    if (it.type === "function_call") return `fc:${it.callId}:${it.name}:${shortHash(it.argumentsJson)}`;
    return `fco:${it.callId}:${shortHash(it.output)}`;
  });
  const itemOrderHash = shortHash(itemShape.join("|"));

  const toolsDigest = params.precomputedStatic?.toolsDigest ?? shortHash(JSON.stringify(toolEntries));
  const wireInputHash = createHash("sha256")
    .update(JSON.stringify({
      instructionsContentHash,
      toolsDigest,
      itemOrderHash,
      currentTurnItemStart: params.currentTurnItemStart,
      scope: params.scope,
    }))
    .digest("hex")
    .slice(0, 32);

  return {
    schemaVersion: 1,
    stepIndex: params.stepIndex,
    instructions: {
      contentHash: instructionsContentHash,
      protocolHash,
      identityHashes: { ...params.identityHashes },
      tokenEstimate: instructionsTokens,
    },
    history: {
      windowAnchorMessageId: params.session.windowAnchorMessageId ?? null,
      compactionCutoffMessageId: params.compactionCutoffMessageId,
      messageIds: params.history.map((m) => m.id),
      excludedMessageCount: params.excludedMessageCount,
      excludedReasons: { ...params.excludedReasons },
      itemOrderHash,
      currentTurnItemStart: params.currentTurnItemStart,
    },
    memoryCandidates: params.dynamic.memoryCandidates,
    rules: params.dynamic.rules,
    dynamicBlocks: params.dynamic.dynamicBlocks,
    tools: toolEntries,
    tokenEstimate: {
      instructions: instructionsTokens,
      tools: toolsTokens,
      items: itemsTokens,
      total: instructionsTokens + toolsTokens + itemsTokens,
    },
    egress: {
      scope: params.scope,
      dataClass: params.dataClass,
      allowRestricted: params.allowRestricted,
      trustedConversation: params.trustedConversation,
    },
    ...(params.segmentedContext ? { segmentedContext: params.segmentedContext } : {}),
    wireInputHash,
  };
}

function formatHistoryMessageContent(msg: ContextMessage, options: { annotateUserMessages?: boolean } = {}): string {
  const meta = msg.metadata;
  const content = msg.role === "assistant" ? projectAssistantContentForHistory(msg.content) : msg.content;
  const source =
    meta.routineBrief === true ? "历史定时简报(routineBrief)"
    : meta.workerDigest != null ? "后台事务汇报(workerDigest)"
    : meta.sideChatDistillation != null ? "旁聊沉淀(sideChatDistillation)"
    : meta.factCard != null ? "系统事实卡片(factCard)"
    : null;
  if (!source) {
    if (
      options.annotateUserMessages
      && msg.role === "user"
      && !meta.compressedSegment
      && !meta.systemContinuation
      && content.trim().length > 0
    ) {
      return formatUserMessageEnvelope({ id: msg.id, createdAt: msg.createdAt, content });
    }
    return content;
  }

  const ts = msg.createdAt ? formatLocalTimestamp(msg.createdAt) : "unknown-time";
  const notes: string[] = [];
  const card = meta.factCard as { title?: unknown; status?: unknown; items?: Array<{ label?: unknown; status?: unknown; detail?: unknown }> } | undefined;
  if (card && typeof card === "object") {
    if (typeof card.title === "string" && card.title.trim()) notes.push(`卡片=${card.title.trim()}`);
    if (Array.isArray(card.items)) {
      const itemNotes = card.items
        .filter((it) => typeof it?.detail === "string" && it.detail.trim() && it.detail.trim() !== "暂无")
        .slice(0, 4)
        .map((it) => `${String(it.label ?? "项")}:${String(it.detail).trim()}`);
      if (itemNotes.length) notes.push(`明细=${itemNotes.join("; ")}`);
    }
  }
  const suffix = notes.length ? ` | ${notes.join(" | ")}` : "";
  return `[系统记录 · ${ts} · id=${msg.id} · 来源=${source}${suffix}]\n${content}`;
}

export function clearedToolOutput(entry: PersistedToolTraceEntry): string {
  const error = entry.errorText ? `; error=${entry.errorText.slice(0, 200)}` : "";
  if (entry.outputChars === undefined) return `[tool output cleared; status=${entry.status}${error}]`;
  const note = entry.status === "completed" && entry.outputChars > 0
    ? "original turn received tool output; this is not an empty or failed read"
    : "only the historical output was removed";
  return `[tool output cleared from history for context budget; tool=${entry.toolName}; status=${entry.status}; originalOutputChars=${entry.outputChars}; ${note}${error}]`;
}

export function sameProjection(value: unknown, current: ModelProjection): boolean {
  const prior = value as Partial<ModelProjection> | undefined;
  return !!prior && !!current.endpointFingerprint && prior.endpointFingerprint === current.endpointFingerprint
    && prior.model === current.model && prior.protocol === current.protocol && prior.trustRevision === current.trustRevision;
}

function projectedTool(trace: PersistedToolTraceEntry, original: StoredDataClass, allowRestricted: boolean) {
  const args = trace.argsPreview ?? "";
  const result = trace.outputPreview || trace.errorText || "";
  const level = classifyLocalSensitivity([args, result].join("\n")).level;
  const restricted = level === "restricted" || original === "restricted";
  const blocked = level === "secret" || detectInlineSecretPattern([args, result]) || (restricted && !allowRestricted);
  const summary = (text: string) => blocked ? "[已隐藏敏感内容]" : redactSecretString(text).value.slice(0, 600);
  return {
    argumentsJson: JSON.stringify({ summary: summary(args) }),
    output: JSON.stringify({ status: trace.status, summary: summary(result) }),
    dataClass: blocked ? "public" as const : restricted ? "restricted" as const : original,
  };
}

export function buildConversationItems(params: {
  projectionIdentity?: ModelProjection;
  allowLegacySameSlot?: boolean;
  allowRestricted?: boolean;
  db: KernelDatabase; toolGateway?: KernelToolGateway; session: SessionRecord; history: ContextMessage[];
  scope: ChannelDataScope; availableTools: ReadonlySet<string>; itemMessageIds: Map<ModelConversationItem, string>;
  /** Current turn's user message ID (never replays an older turnContextSnapshot onto itself). */
  currentUserMessageId?: string;
  /** Optional output map populated with the latest replayed blockHashes across active history turns. */
  replayedWindowBlockHashes?: Record<string, string>;
}): ModelConversationItem[] {
  const { db, toolGateway, session, history, scope, availableTools, itemMessageIds } = params;
  // Offline cache inspection has no egress destination. Every live model turn supplies its projection.
  const exact = history.map(({ metadata }) => {
    if (!params.projectionIdentity) return true;
    if (metadata.modelProjection == null) return params.allowLegacySameSlot === true;
    return sameProjection(metadata.modelProjection, params.projectionIdentity);
  });
  const traces = history.map((msg) => msg.role === "assistant"
    ? (msg.metadata.toolTrace ?? []).filter((e) => {
        const resolved = toolGateway?.resolveToolName(e.toolName) ?? e.toolName;
        return (availableTools.has(e.toolName) || availableTools.has(resolved)) && (scope !== "public_only" || (e.dataClass ?? msg.dataClass) === "public");
      })
    : []);

  const clearable = (name: string) => !EXCLUDE_CLEAR_TOOLS.has(name) && !EXCLUDE_CLEAR_TOOLS.has(toolGateway?.resolveToolName(name) ?? name);

  // Monotonic Prompt-Cache-safe tool output clearing watermark: only advance when cache is cold (>15m) with >=4k clearable chars, or hot savings >= ~10k tokens.
  const traceMsgIndices = traces.flatMap((t, i) => (t.length ? [i] : []));
  let cutoffIdx = session.toolClearCutoffMessageId ? history.findIndex((m) => m.id === session.toolClearCutoffMessageId) : -1;
  const eligibleIdx = traceMsgIndices.length > RECENT_TOOL_TRACE_MESSAGES ? traceMsgIndices[traceMsgIndices.length - RECENT_TOOL_TRACE_MESSAGES - 1]! : -1;
  if (eligibleIdx > cutoffIdx && traces.every((t, i) => !t.length || exact[i])) {
    const lastMs = session.lastModelCallAt ? Date.parse(session.lastModelCallAt) : NaN;
    const cold = !Number.isFinite(lastMs) || (Date.now() - lastMs) > PROMPT_CACHE_WARM_WINDOW_MS;
    let clearableChars = 0;
    for (let i = cutoffIdx + 1; i <= eligibleIdx; i += 1) {
      for (const e of traces[i]!) {
        if (clearable(e.toolName)) clearableChars += e.outputChars ?? (e.outputPreview || e.errorText || "").length;
      }
    }
    if ((cold && clearableChars >= TOOL_CLEAR_COLD_THRESHOLD_CHARS) || clearableChars >= TOOL_CLEAR_HOT_THRESHOLD_CHARS) {
      db.updateSessionToolClearState(session.id, { cutoffMessageId: history[eligibleIdx]!.id });
      for (let i = cutoffIdx + 1; i <= eligibleIdx; i++) {
        for (const e of history[i]!.metadata.toolTrace ?? []) {
          if (e.replayId && clearable(e.toolName)) removeToolReplay(db.dataDir, e.replayId);
        }
      }
      cutoffIdx = eligibleIdx;
    }
  }

  const usedCallIds = new Set<string>(), items: ModelConversationItem[] = [];
  for (const [msgIdx, msg] of history.entries()) {
    const start = items.length, pastWatermark = msgIdx <= cutoffIdx;
    const entries = traces[msgIdx]!;
    const outputs: ModelConversationItem[] = [];
    let contentStart = 0;
    for (const [index, e] of entries.entries()) {
      const callId = reserveToolCallId(exact[msgIdx] ? e.callId : "history_" + msgIdx + "_" + index, usedCallIds);
      const original = e.dataClass ?? msg.dataClass;
      const projected = exact[msgIdx] ? undefined : projectedTool(e,
        msg.dataClass === "restricted" ? "restricted" : original, params.allowRestricted === true);
      const dataClass = projected?.dataClass ?? original;
      const clear = pastWatermark && clearable(e.toolName);
      const output = projected ? projected.output : clear ? clearedToolOutput(e)
        : readToolReplay(db.dataDir, session.id, msg.id, e, dataClass, scope)
          ?? (e.outputPreview || e.errorText || `[tool status=${e.status}]`);
      if (e.stepTextRange && msg.role === "assistant") {
        const [from, to] = e.stepTextRange;
        if (from >= contentStart && to > contentStart && to <= msg.content.length) {
          const rawSlice = contentStart > 0
            ? msg.content.slice(contentStart, to).replace(/^\n{1,2}/, "")
            : msg.content.slice(0, to);
          const content = projectAssistantContentForHistory(rawSlice);
          if (content) items.push({ type: "message", role: "assistant", content, dataClass: msg.dataClass, messageId: msg.id });
          contentStart = to;
        }
      }
      items.push({ type: "function_call", callId, name: e.toolName, argumentsJson: projected?.argumentsJson ?? traceArguments(e.argumentsJson ?? e.argsPreview), ...(projected ? {} : { vendorExtra: e.vendorExtra }), dataClass });
      outputs.push({ type: "function_call_output", callId, output, dataClass });
      // Match executeToolBatch's calls-first order. Old ungrouped traces remain pairs.
      if (e.batchStep === undefined || e.batchStep !== entries[index + 1]?.batchStep) {
        items.push(...outputs);
        outputs.length = 0;
      }
    }
    const remaining = contentStart ? msg.content.slice(contentStart).replace(/^\n{1,2}/, "") : msg.content;
    if (remaining !== "") {
      const annotateUserMessages = session.kind === "bot" && scope !== "public_only";
      let content = formatHistoryMessageContent(contentStart ? { ...msg, content: remaining } : msg, { annotateUserMessages });
      let itemDataClass: StoredDataClass = msg.dataClass;
      // Append-only cross-turn prefix preservation: replay prior turns' clean dynamic turnContextSnapshot verbatim
      // at its original chronological position until anchor rollover/compaction (skipping revoked/restricted snapshots).
      if (
        msg.role === "user"
        && exact[msgIdx] && session.channel !== "web_sidechat"
        && msg.id !== params.currentUserMessageId
        && !msg.metadata.compressedSegment
        && session.kind === "bot"
      ) {
        const snap = parsePersistedTurnContextSnapshot(msg.metadata.turnContextSnapshot);
        if (snap && isTurnContextSnapshotSafeToReplay(db, snap, scope)) {
          content = applyTurnContextEnvelope(content, snap.envelope);
          itemDataClass = resolveEffectiveDataClass([itemDataClass, snap.dataClass]) as StoredDataClass;
          if (params.replayedWindowBlockHashes) {
            for (const k of Object.keys(params.replayedWindowBlockHashes)) delete params.replayedWindowBlockHashes[k];
            Object.assign(params.replayedWindowBlockHashes, snap.blockHashes);
          }
        }
      }
      items.push({ type: "message", role: msg.role, content, dataClass: itemDataClass, messageId: msg.id });
    }
    for (let i = start; i < items.length; i += 1) itemMessageIds.set(items[i]!, msg.id);
  }
  return items;
}

export function prepareWireItems(params: {
  workspaceDir: string; items: readonly ModelConversationItem[]; itemMessageIds: ReadonlyMap<ModelConversationItem, string>;
  imageAttachments: ReadonlyMap<string, MessageImageAttachment[]>; imagesDisabled: boolean;
  /** Maximum materialized image messages to retain in wire items (defaults to 3; raised while warm to avoid mid-window prefix mutation). */
  maxMaterializedImages?: number;
}): ModelConversationItem[] {
  const keepCount = Math.max(1, Math.trunc(params.maxMaterializedImages ?? 3));
  const imageItems = params.items.filter((i) => i.type === "message" && params.imageAttachments.has(params.itemMessageIds.get(i)!));
  const recent = new Set(imageItems.slice(-keepCount));
  return params.items.map((item): ModelConversationItem => {
    if (item.type !== "message") return item;
    const attachments = params.imageAttachments.get(params.itemMessageIds.get(item)!);
    if (!attachments?.length) return item;
    const names = attachments.map(({ basename }) => basename).join(", ");
    if (!recent.has(item)) return { ...item, content: `${item.content}\n[历史图片已省略: ${names}]` };
    if (params.imagesDisabled) return { ...item, content: `${item.content}\n[当前模型不支持图片输入，已移除附带图片: ${names}]` };
    const images = materializeWireImages(params.workspaceDir, attachments);
    return images.length ? { ...item, images } : { ...item, content: `${item.content}\n[图片文件不可用: ${names}]` };
  });
}
