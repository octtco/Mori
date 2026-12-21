import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import type { KernelToolGateway } from "../../kernel/tool_gateway.ts";
import type {
  ChannelDataScope, ContextManifest, ContextManifestDynamicBlock, ContextManifestMemoryCandidate,
  ContextManifestRuleCandidate, MessageImageAttachment, MessageRecord, ModelConversationItem, ModelInputMessage,
  SessionRecord, StoredDataClass, SupportedImageMime, ToolDescriptor, TraceBlobSourceRef, WireImagePart,
} from "../../types.ts";
import type { ContextContributor } from "../extensions/types.ts";
import { INLINE_CARDS_PROMPT_SECTION, projectAssistantContentForHistory } from "../cards/inline_cards_service.ts";
import { COMPANION_GROUNDING_PROTOCOL, NEUTRAL_WORK_SESSION_INSTRUCTIONS, type IdentityStore } from "../identity/identity_store.ts";
import { estimateTokens, formatLocalTimestamp, formatUserMessageEnvelope, parseToolArguments, reserveToolCallId } from "./rolling_context.ts";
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
const PROMPT_CACHE_WARM_WINDOW_MS = 5 * 60_000;
const TOOL_CLEAR_HOT_THRESHOLD_CHARS = 40_000;
export const EXCLUDE_CLEAR_TOOLS = new Set(["memory_search", "conversation_history", "context_read_range", "context_outline"]);
export const PRIVATE_SCOPE_TOOLS = new Set([
  "memory_search",
  "memory_write",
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
  "memory_save_raw",
  "rule_write",
  "rule_revoke",
  "self_evolution_manage",
  "acp_agent_manage",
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

export interface DynamicTurnContextResult {
  blocks: string[];
  recalledMemoryIds: string[];
  dataClasses: StoredDataClass[];
  dynamicBlocks: ContextManifestDynamicBlock[];
  memoryCandidates: ContextManifestMemoryCandidate[];
  rules: ContextManifestRuleCandidate[];
  sourceRefs: TraceBlobSourceRef[];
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
  const dynamicBlocks: ContextManifestDynamicBlock[] = [];
  const memoryCandidates: ContextManifestMemoryCandidate[] = [];
  const rules: ContextManifestRuleCandidate[] = [];
  const sourceRefs: TraceBlobSourceRef[] = [];
  const { db, session, userMessage, scope } = params;
  const allowRestricted = params.allowRestricted === true;

  if (session.kind === "bot" && params.onBeforeBotTurn) {
    try {
      const notice = params.onBeforeBotTurn(session, userMessage.content);
      if (notice) {
        blocks.push(notice);
        dataClasses.push("personal");
        dynamicBlocks.push({ name: "before_bot_turn", contentHash: shortHash(notice), tokenEstimate: estimateTokens(notice), dataClass: "personal", included: true });
      }
    } catch { /* Pre-turn hook never blocks a turn. */ }
  }

  if (session.kind === "bot" && session.channel === "web_sidechat" && scope !== "public_only") {
    try {
      const side = db.raw.query<{ parent_session_id: string; anchor_message_id: string | null; topic: string }, [string]>(
        "SELECT parent_session_id, anchor_message_id, topic FROM side_chats WHERE session_id = ?"
      ).get(session.id);
      if (side) {
        const lines = [`旁聊主题：${side.topic}`];
        let anchorClass: StoredDataClass = "personal";
        if (side.anchor_message_id) {
          // R13: Bounded O(window) query around anchor_message_id (zero full-table scan on 100k-message main chat!).
          const nearby = db.listMessagesAround(side.parent_session_id, [side.anchor_message_id], { before: 1, after: 1 })
            .filter((m) => m.status === "committed");
          const idx = nearby.findIndex((m) => m.id === side.anchor_message_id);
          if (idx >= 0) {
            for (const m of nearby.slice(Math.max(0, idx - 1), Math.min(nearby.length, idx + 2))) {
              if (m.dataClass === "restricted" && !allowRestricted) continue;
              if (m.dataClass === "restricted") anchorClass = "restricted";
              lines.push(`${m.id === side.anchor_message_id ? "[锚定消息]" : "[邻近上文]"} ${m.role === "user" ? "用户" : "助手"}：${m.content.slice(0, 1200)}`);
              sourceRefs.push({ sourceKind: "message", sourceId: m.id, sensitive: true });
            }
          }
        }
        const sideBlock = `[SIDE CHAT ANCHOR]\n${lines.join("\n")}\n[/SIDE CHAT ANCHOR]`;
        blocks.push(sideBlock);
        dataClasses.push(anchorClass);
        dynamicBlocks.push({ name: "side_chat_anchor", contentHash: shortHash(sideBlock), tokenEstimate: estimateTokens(sideBlock), dataClass: anchorClass, included: true });
      }
    } catch { /* Side chat lookup never blocks turn. */ }
  }

  if (session.kind === "bot" && scope !== "public_only") {
    const map = params.buildLiveWorkMap?.(session, scope, allowRestricted);
    if (map) {
      const mapText = typeof map === "string" ? map : map.text;
      const mapClass = typeof map === "string" ? "personal" : map.dataClass;
      blocks.push(mapText);
      dataClasses.push(mapClass);
      dynamicBlocks.push({ name: "live_work_map", contentHash: shortHash(mapText), tokenEstimate: estimateTokens(mapText), dataClass: mapClass, included: true });
    }
    let rawRoster: string | null | undefined = params.acpRosterText;
    if (rawRoster === undefined && params.getAcpRosterText) {
      try {
        rawRoster = params.getAcpRosterText();
      } catch {
        rawRoster = null;
      }
    }
    const rosterBlock = formatAcpRosterBlock(rawRoster);
    if (rosterBlock) {
      blocks.push(rosterBlock);
      dataClasses.push("public");
      dynamicBlocks.push({
        name: "acp_roster",
        contentHash: shortHash(rosterBlock),
        tokenEstimate: estimateTokens(rosterBlock),
        dataClass: "public",
        included: true,
        ...(!detectInlineSecretPattern([rosterBlock]) ? { publicPreview: rosterBlock.slice(0, 480) } : {}),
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
          blocks.push(extra.text);
          if (extra.recalledMemoryIds?.length) recalledMemoryIds.push(...extra.recalledMemoryIds);
          dataClasses.push(extra.dataClass);
          dynamicBlocks.push({
            name: c.name,
            contentHash: shortHash(extra.text),
            tokenEstimate: estimateTokens(extra.text),
            dataClass: extra.dataClass,
            included: true,
            ...(extra.dataClass === "public" && !detectInlineSecretPattern([extra.text])
              ? { publicPreview: extra.text.slice(0, 480) }
              : {}),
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
      } catch {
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
        blocks.push(extra.text);
        recalledMemoryIds.push(...extra.recalledMemoryIds);
        dataClasses.push(extra.dataClass);
        dynamicBlocks.push({
          name: "context_augmenter",
          contentHash: shortHash(extra.text),
          tokenEstimate: estimateTokens(extra.text),
          dataClass: extra.dataClass,
          included: true,
        });
      }
    }
    if (isSessionEligibleForDreamNotices(session, db)) {
      let rawDreamNotices: readonly string[] | null | undefined = params.dreamNotices;
      if (rawDreamNotices === undefined && params.consumeDreamNotices) {
        try {
          rawDreamNotices = params.consumeDreamNotices(session.id);
        } catch {
          rawDreamNotices = null;
        }
      }
      const dreamBlock = formatDreamNoticeBlock(rawDreamNotices);
      if (dreamBlock) {
        blocks.push(dreamBlock);
        dataClasses.push("personal");
        dynamicBlocks.push({
          name: "dream_notices",
          contentHash: shortHash(dreamBlock),
          tokenEstimate: estimateTokens(dreamBlock),
          dataClass: "personal",
          included: true,
        });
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
  return { blocks, recalledMemoryIds, dataClasses, dynamicBlocks, memoryCandidates, rules, sourceRefs };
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
}): ContextManifest {
  const baseProtocol = params.session.kind === "work" ? NEUTRAL_WORK_SESSION_INSTRUCTIONS : COMPANION_GROUNDING_PROTOCOL;
  const instructionsContentHash = shortHash(params.instructions);
  const protocolHash = shortHash(baseProtocol);
  const instructionsTokens = estimateTokens(params.instructions);
  const toolsTokens = estimateTokens(params.tools);
  const itemsTokens = estimateTokens(params.items);

  const itemShape = params.items.map((it) => {
    if (it.type === "message") return `m:${it.role}:${it.dataClass}:${shortHash(it.content)}:${it.images?.length ?? 0}`;
    if (it.type === "function_call") return `fc:${it.callId}:${it.name}:${shortHash(it.argumentsJson)}`;
    return `fco:${it.callId}:${shortHash(it.output)}`;
  });
  const itemOrderHash = shortHash(itemShape.join("|"));

  const toolEntries = params.tools.map((t) => ({
    name: t.name,
    schemaHash: shortHash(JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters })),
    effectiveMode: t.effectiveMode ?? t.defaultPermission,
  }));
  const toolsDigest = shortHash(JSON.stringify(toolEntries));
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

export function buildConversationItems(params: {
  db: KernelDatabase; toolGateway?: KernelToolGateway; session: SessionRecord; history: ContextMessage[];
  scope: ChannelDataScope; availableTools: ReadonlySet<string>; itemMessageIds: Map<ModelConversationItem, string>;
}): ModelConversationItem[] {
  const { db, toolGateway, session, history, scope, availableTools, itemMessageIds } = params;
  const traces = history.map((msg) => msg.role === "assistant"
    ? (msg.metadata.toolTrace ?? []).filter((e) => {
        const resolved = toolGateway?.resolveToolName(e.toolName) ?? e.toolName;
        return (availableTools.has(e.toolName) || availableTools.has(resolved)) && (scope !== "public_only" || (e.dataClass ?? msg.dataClass) === "public");
      })
    : []);

  // Monotonic Prompt-Cache-safe tool output clearing watermark: only advance when cache is cold (>5m) or savings >= ~10k tokens.
  const traceMsgIndices = traces.flatMap((t, i) => (t.length ? [i] : []));
  let cutoffIdx = session.toolClearCutoffMessageId ? history.findIndex((m) => m.id === session.toolClearCutoffMessageId) : -1;
  const eligibleIdx = traceMsgIndices.length > RECENT_TOOL_TRACE_MESSAGES ? traceMsgIndices[traceMsgIndices.length - RECENT_TOOL_TRACE_MESSAGES - 1]! : -1;
  if (eligibleIdx > cutoffIdx) {
    const lastMs = session.lastModelCallAt ? Date.parse(session.lastModelCallAt) : NaN;
    const cold = !Number.isFinite(lastMs) || (Date.now() - lastMs) > PROMPT_CACHE_WARM_WINDOW_MS;
    let clearableChars = 0;
    for (let i = cutoffIdx + 1; i <= eligibleIdx; i += 1) {
      for (const e of traces[i]!) {
        const res = toolGateway?.resolveToolName(e.toolName) ?? e.toolName;
        if (!EXCLUDE_CLEAR_TOOLS.has(e.toolName) && !EXCLUDE_CLEAR_TOOLS.has(res)) clearableChars += (e.outputPreview || e.errorText || "").length;
      }
    }
    if ((cold && clearableChars > 0) || clearableChars >= TOOL_CLEAR_HOT_THRESHOLD_CHARS) {
      cutoffIdx = eligibleIdx;
      db.updateSessionToolClearState(session.id, { cutoffMessageId: history[cutoffIdx]!.id });
    }
  }

  const usedCallIds = new Set<string>(), items: ModelConversationItem[] = [];
  for (const [msgIdx, msg] of history.entries()) {
    const start = items.length, pastWatermark = msgIdx <= cutoffIdx;
    for (const [callIdx, e] of traces[msgIdx]!.entries()) {
      const callId = reserveToolCallId(`hist_${msg.id}_${callIdx}_${e.callId}`, usedCallIds);
      const dataClass = e.dataClass ?? msg.dataClass;
      const res = toolGateway?.resolveToolName(e.toolName) ?? e.toolName;
      const clear = pastWatermark && !EXCLUDE_CLEAR_TOOLS.has(e.toolName) && !EXCLUDE_CLEAR_TOOLS.has(res);
      const output = clear
        ? `[tool output cleared; status=${e.status}${e.errorText ? `; error=${e.errorText.slice(0, 200)}` : ""}]`
        : (e.outputPreview || e.errorText || `[tool status=${e.status}]`).slice(0, 1_500);
      items.push(
        { type: "function_call", callId, name: e.toolName, argumentsJson: traceArguments(e.argumentsJson ?? e.argsPreview), vendorExtra: e.vendorExtra, dataClass },
        { type: "function_call_output", callId, output, dataClass },
      );
    }
    if (msg.content !== "") {
      const annotateUserMessages = session.kind === "bot" && scope !== "public_only";
      items.push({ type: "message", role: msg.role, content: formatHistoryMessageContent(msg, { annotateUserMessages }), dataClass: msg.dataClass, messageId: msg.id });
    }
    for (let i = start; i < items.length; i += 1) itemMessageIds.set(items[i]!, msg.id);
  }
  return items;
}

export function prepareWireItems(params: {
  workspaceDir: string; items: readonly ModelConversationItem[]; itemMessageIds: ReadonlyMap<ModelConversationItem, string>;
  imageAttachments: ReadonlyMap<string, MessageImageAttachment[]>; imagesDisabled: boolean;
}): ModelConversationItem[] {
  const imageItems = params.items.filter((i) => i.type === "message" && params.imageAttachments.has(params.itemMessageIds.get(i)!));
  const recent = new Set(imageItems.slice(-3));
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
