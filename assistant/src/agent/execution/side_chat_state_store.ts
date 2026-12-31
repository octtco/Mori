import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { KernelDatabase } from "../../kernel/db.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { SideChatPrivacyMode as Domain } from "../../types.ts";
import { validSideId } from "../cognition/side_chat_policy.ts";

export interface SideChatScene {
  location: string;
  timeAtmosphere: string;
  ongoingActivity: string;
  characterStates: Record<string, string>;
}
export interface SideChatStateEvent {
  id: string;
  refs: string[];
  batchRange: [string, string];
  text: string;
  secret?: boolean;
}
export interface StateSource {
  sessionId: string;
  mode: "chat_only" | "group_chat";
  privacyMode: Domain;
  participantPersonaIds: string[];
  bindingScope: string;
}
export interface SideChatStateDocument extends StateSource {
  version: 1;
  generation: string;
  revision: number;
  cursorMessageId: string | null;
  // Clearing or forgetting must survive a later regeneration that rewinds the extraction cursor.
  historyFloorId?: string;
  updatedAt: string;
  scene: SideChatScene;
  summary: string;
  events: SideChatStateEvent[];
}
export interface ForgetStateInput {
  sessionIds: ReadonlySet<string>;
  messageIds: ReadonlySet<string>;
  matchTokens: readonly string[];
}

export class SideChatStateCorruptError extends Error {}
export class SideChatStateUnavailableError extends Error {}
export class SideChatStatePreconditionError extends Error {}

const domains = ["local_only", "standard"] as const;
const maxBytes = 64 * 1024;
const maxEvents = 24;
export const emptyScene = (): SideChatScene => ({ location: "", timeAtmosphere: "", ongoingActivity: "", characterStates: {} });
export const containsCredential = (s: string) => classifyLocalSensitivity(s).level === "secret";
function ensure(ok: unknown): asserts ok {
  if (!ok) throw new SideChatStateCorruptError("Invalid or unsafe side chat state.");
}
function safeText(value: unknown, limit: number): value is string {
  return typeof value === "string" && [...value].length <= limit && !/\p{Cc}|[\u2028\u2029]/u.test(value) && !containsCredential(value);
}
function validateEvent(e: SideChatStateEvent) {
  ensure(e && validSideId(e.id) && Array.isArray(e.refs) && e.refs.length > 0 && e.refs.length <= 12 && e.refs.every(validSideId)
    && Array.isArray(e.batchRange) && e.batchRange.length === 2 && e.batchRange.every(validSideId)
    && safeText(e.text, 180) && e.text.trim() && (e.secret === undefined || typeof e.secret === "boolean"));
  ensure(Object.keys(e).every(k => ["id", "text", "refs", "batchRange", "secret"].includes(k)));
}

const header = "# Side chat state\n\n```json\n";
const footer = "\n```\n";
export function formatSideChatStateMarkdown(doc: SideChatStateDocument) {
  return header + JSON.stringify(doc, null, 2) + footer;
}
export function parseSideChatStateMarkdown(raw: string, sessionId: string, domain: Domain): SideChatStateDocument {
  ensure(raw.startsWith(header) && raw.endsWith(footer) && Buffer.byteLength(raw) <= maxBytes && !containsCredential(raw));
  let d: SideChatStateDocument;
  try { d = JSON.parse(raw.slice(header.length, -footer.length)); }
  catch { throw new SideChatStateCorruptError(); }
  ensure(d && d.version === 1 && validSideId(d.sessionId) && d.sessionId === sessionId && d.privacyMode === domain && domains.includes(domain));
  ensure(Object.keys(d).every(k => ["version", "sessionId", "mode", "privacyMode", "participantPersonaIds", "bindingScope",
    "generation", "revision", "cursorMessageId", "historyFloorId", "updatedAt", "scene", "events", "summary"].includes(k)));
  const ids = d.participantPersonaIds;
  ensure(Array.isArray(ids) && ids.length > 0 && ids.length <= 4 && ids.every(validSideId) && new Set(ids).size === ids.length);
  ensure(d.mode === "group_chat" || (d.mode === "chat_only" && ids.length === 1));
  ensure(validSideId(d.generation) && validSideId(d.bindingScope) && Number.isSafeInteger(d.revision) && d.revision >= 0
    && (d.cursorMessageId === null || validSideId(d.cursorMessageId)) && (d.historyFloorId === undefined || validSideId(d.historyFloorId))
    && typeof d.updatedAt === "string" && Number.isFinite(Date.parse(d.updatedAt)));
  const s = d.scene;
  ensure(s && Object.keys(s).length === 4 && safeText(s.location, 120) && safeText(s.timeAtmosphere, 120) && safeText(s.ongoingActivity, 240));
  ensure(s.characterStates && typeof s.characterStates === "object" && !Array.isArray(s.characterStates));
  const characters = Object.entries(s.characterStates);
  ensure(characters.length <= 12 && characters.every(([k, v]) => k.trim() && safeText(k, 120) && safeText(v, 160)));
  ensure(safeText(d.summary, 600) && Array.isArray(d.events) && d.events.length <= maxEvents);
  for (const e of d.events) validateEvent(e);
  return d;
}

function syncDir(dir: string) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function readSafe(file: string) {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SideChatStateCorruptError();
  }
  try {
    const stat = fs.fstatSync(fd);
    ensure(stat.isFile() && stat.nlink === 1 && stat.size <= maxBytes && fs.realpathSync(file) === file);
    if ((stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}
function atomicWrite(file: string, text: string) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, ".scs-tmp-" + randomUUID());
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
      ensure(fs.fstatSync(fd).nlink === 1 && fs.realpathSync(tmp) === tmp);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    syncDir(dir);
  } finally { fs.rmSync(tmp, { force: true }); }
}
function directory(parent: string, name: string, create: boolean) {
  const dir = path.join(parent, name);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) {
    if (!create) return null;
    fs.mkdirSync(dir, { mode: 0o700 });
    syncDir(parent);
  } else {
    ensure(stat.isDirectory() && fs.realpathSync(dir) === dir);
    if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  }
  return dir;
}

export function sameStateSource(a: StateSource, b: StateSource) {
  return a.sessionId === b.sessionId && a.mode === b.mode && a.privacyMode === b.privacyMode && a.bindingScope === b.bindingScope
    && a.participantPersonaIds.length === b.participantPersonaIds.length && a.participantPersonaIds.every(id => b.participantPersonaIds.includes(id));
}

export class SideChatStateStore {
  private restoring = false;
  private swapped = false;
  constructor(private readonly db: KernelDatabase) {
    const root = this.root(false);
    if (!root) return;
    if (this.isRestoring()) this.finishRestore(true);
    for (const dir of [root, ...domains.map(domain => this.dir(domain, false))]) {
      if (!dir) continue;
      for (const file of fs.readdirSync(dir)) {
        if (file.startsWith(".scs-tmp-")) fs.unlinkSync(path.join(dir, file));
      }
    }
  }

  private root(create: boolean) {
    const root = directory(fs.realpathSync(this.db.dataDir), "side_chat_states", create);
    if (root && create) {
      const ignore = path.join(root, ".gitignore");
      const raw = readSafe(ignore);
      if (raw === null) atomicWrite(ignore, "*\n");
      else ensure(raw.trim() === "*");
    }
    return root;
  }
  private dir(domain: Domain, create: boolean) {
    ensure(domains.includes(domain));
    const root = this.root(create);
    return root && directory(root, domain, create);
  }
  private marker() {
    const root = this.root(false);
    return root ? readSafe(path.join(root, ".restoring")) : null;
  }
  isRestoring() { return this.restoring || this.marker() !== null; }
  private assertReady() {
    if (this.isRestoring()) throw new SideChatStateUnavailableError();
  }
  beginRestore() {
    if (!this.isRestoring()) atomicWrite(path.join(this.root(true)!, ".restoring"), "pre_swap");
    this.restoring = true;
  }
  markRestoreSwapped() {
    this.restoring = true;
    this.swapped = true;
    atomicWrite(path.join(this.root(true)!, ".restoring"), "swapped");
  }
  finishRestore(clearDerived: boolean) {
    const root = this.root(false);
    if (!clearDerived && (this.swapped || (this.marker() ?? "pre_swap") !== "pre_swap")) return;
    if (clearDerived) {
      for (const domain of domains) {
        const dir = this.dir(domain, false);
        if (!dir) continue;
        for (const f of fs.readdirSync(dir)) {
          if (f.endsWith(".md") || f.startsWith(".scs-tmp-")) fs.unlinkSync(path.join(dir, f));
        }
        syncDir(dir);
      }
    }
    if (root) {
      fs.rmSync(path.join(root, ".restoring"), { force: true });
      syncDir(root);
    }
    this.restoring = false;
    this.swapped = false;
  }

  read(domain: Domain, sessionId: string) {
    this.assertReady();
    ensure(validSideId(sessionId));
    const dir = this.dir(domain, false);
    const raw = dir ? readSafe(path.join(dir, sessionId + ".md")) : null;
    return raw === null ? null : parseSideChatStateMarkdown(raw, sessionId, domain);
  }
  readAcrossDomains(sessionId: string) {
    return domains.map(d => this.read(d, sessionId)).filter(d => d !== null);
  }
  private *documents(domain: Domain, purgeCorrupt = false) {
    this.assertReady();
    const dir = this.dir(domain, false);
    if (!dir) return;
    for (const f of fs.readdirSync(dir)) {
      const id = f.slice(0, -3);
      if (!f.endsWith(".md") || !validSideId(id)) continue;
      try {
        const doc = this.read(domain, id);
        if (doc) yield doc;
      } catch (e) {
        if (!(e instanceof SideChatStateCorruptError)) throw e;
        if (purgeCorrupt) this.remove(domain, id);
      }
    }
  }
  listForPersona(domain: Domain, personaId: string) {
    ensure(validSideId(personaId));
    return [...this.documents(domain)].filter(d => d.participantPersonaIds.includes(personaId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  private save(doc: SideChatStateDocument, rotate = true) {
    this.assertReady();
    doc.revision++;
    if (rotate) doc.generation = randomUUID();
    doc.updatedAt = new Date().toISOString();
    const raw = formatSideChatStateMarkdown(doc);
    parseSideChatStateMarkdown(raw, doc.sessionId, doc.privacyMode);
    atomicWrite(path.join(this.dir(doc.privacyMode, true)!, doc.sessionId + ".md"), raw);
    return doc;
  }
  private fresh(src: StateSource): SideChatStateDocument {
    const { sessionId, privacyMode, participantPersonaIds, mode, bindingScope } = src;
    return { version: 1, sessionId, mode, privacyMode, participantPersonaIds, bindingScope, generation: randomUUID(),
      revision: 0, updatedAt: new Date().toISOString(), cursorMessageId: null, scene: emptyScene(), summary: "", events: [] };
  }
  registerSession(src: StateSource, historyFloorId?: string) {
    const doc = this.read(src.privacyMode, src.sessionId);
    if (doc && sameStateSource(doc, src)) return doc;
    return this.save({ ...this.fresh(src), historyFloorId });
  }
  commitUpdate(input: {
    domain: Domain; sessionId: string; expectedGeneration: string; expectedCursorId: string | null; expectedBindingScope: string;
    nextCursorId: string; scene: SideChatScene; newEvents: SideChatStateEvent[]; compactedSummary?: string;
    validateBeforeCommit: () => boolean;
  }) {
    const doc = this.read(input.domain, input.sessionId);
    if (!doc || doc.generation !== input.expectedGeneration || doc.cursorMessageId !== input.expectedCursorId
      || doc.bindingScope !== input.expectedBindingScope || !input.validateBeforeCommit()) return { committed: false };
    for (const event of input.newEvents) validateEvent(event);
    doc.scene = input.scene;
    doc.cursorMessageId = input.nextCursorId;
    doc.events.push(...input.newEvents);
    const removed = doc.events.splice(0, Math.max(0, doc.events.length - maxEvents));
    if (input.compactedSummary !== undefined) ensure(safeText(input.compactedSummary, 600));
    const summary = [input.compactedSummary ?? doc.summary, ...removed.map(e => e.text + (e.secret ? "（用户曾嘱咐保密）" : ""))];
    doc.summary = [...summary.filter(Boolean).join("；")].slice(-600).join("");
    this.save(doc, false);
    return { committed: true };
  }

  computeVersionToken(domain: Domain, sessionId: string, doc: SideChatStateDocument | null) {
    return createHash("sha256").update([domain, sessionId, doc?.generation, doc?.revision].join(":")).digest("hex").slice(0, 24);
  }
  getView(domain: Domain, sessionId: string, source?: StateSource) {
    const doc = this.read(domain, sessionId);
    if (doc && source) ensure(sameStateSource(doc, source));
    return { sessionId, privacyMode: domain, revision: doc?.revision ?? 0, updatedAt: doc?.updatedAt ?? null,
      scene: doc?.scene ?? emptyScene(), summary: doc?.summary ?? "", events: doc?.events ?? [],
      versionToken: this.computeVersionToken(domain, sessionId, doc) };
  }
  clearSession(domain: Domain, sessionId: string, expectedVersionToken?: string, source?: StateSource) {
    const doc = this.read(domain, sessionId);
    if (expectedVersionToken !== undefined && expectedVersionToken !== this.computeVersionToken(domain, sessionId, doc)) {
      throw new SideChatStatePreconditionError();
    }
    const src = source ?? doc;
    ensure(src && src.sessionId === sessionId && src.privacyMode === domain);
    const latest = this.db.listMessagesFromAnchor(sessionId, null, 1).messages[0];
    const next = this.save({ ...this.fresh(src), revision: doc?.revision ?? 0, historyFloorId: latest?.id });
    return { cleared: true as const, versionToken: this.computeVersionToken(domain, sessionId, next) };
  }

  private remove(domain: Domain, sessionId: string) {
    ensure(validSideId(sessionId));
    const dir = this.dir(domain, false);
    if (!dir) return;
    fs.rmSync(path.join(dir, sessionId + ".md"), { force: true });
    syncDir(dir);
  }
  deleteSession(sessionId: string) {
    this.assertReady();
    for (const domain of domains) this.remove(domain, sessionId);
  }
  onPersonaDeleted(personaId: string) {
    ensure(validSideId(personaId));
    for (const domain of domains) {
      for (const doc of this.documents(domain, true)) {
        if (!doc.participantPersonaIds.includes(personaId)) continue;
        doc.participantPersonaIds = doc.participantPersonaIds.filter(id => id !== personaId);
        if (!doc.participantPersonaIds.length) this.remove(domain, doc.sessionId);
        else this.save(doc);
      }
    }
  }

  private rewind(doc: SideChatStateDocument, ids: ReadonlySet<string>, matches: (s: string) => boolean, orderedIds: string[]) {
    const order = new Map(orderedIds.map((id, i) => [id, i]));
    const removed = orderedIds.flatMap((id, i) => ids.has(id) ? [i] : []);
    const events = doc.events.filter(e => {
      if (matches(e.text) || [...e.refs, ...e.batchRange].some(id => ids.has(id))) return false;
      const start = order.get(e.batchRange[0]), end = order.get(e.batchRange[1]);
      return start === undefined || end === undefined || !removed.some(i => start <= i && i <= end);
    });
    if (events.length === doc.events.length && !(doc.cursorMessageId && ids.has(doc.cursorMessageId))) return false;
    doc.events = events;
    doc.cursorMessageId = events.at(-1)?.batchRange[1] ?? null;
    if (!doc.cursorMessageId) {
      doc.scene = emptyScene();
      doc.summary = "";
    }
    return true;
  }
  onMessagesSuperseded(sessionId: string, supersededIds: readonly string[]) {
    const ids = new Set(supersededIds);
    for (const doc of this.readAcrossDomains(sessionId)) {
      const rows = this.db.raw.query<{ id: string }, [string]>(
        "SELECT id FROM messages WHERE session_id = ? ORDER BY created_at, rowid",
      ).all(sessionId);
      if (this.rewind(doc, ids, () => false, rows.map(r => r.id))) this.save(doc);
    }
  }
  scrubForForgetSync(input: ForgetStateInput) {
    const tokens = input.matchTokens.filter(Boolean).map(t => t.toLowerCase());
    const matches = (s: string) => tokens.some(t => s.toLowerCase().includes(t));
    const affected = new Set(input.sessionIds);
    for (const sid of input.sessionIds) if (validSideId(sid)) this.deleteSession(sid);
    for (const domain of domains) {
      for (const doc of this.documents(domain, true)) {
        const rows = this.db.listMessages(doc.sessionId, { includeSuperseded: true });
        const ids = new Set(input.messageIds);
        let sourceHit = false;
        for (const row of rows) {
          if (ids.has(row.id) || matches(row.content)) {
            ids.add(row.id);
            sourceHit = true;
          }
        }
        const rewound = this.rewind(doc, ids, matches, rows.map(row => row.id));
        const scene = doc.scene;
        const before = JSON.stringify(scene);
        for (const key of ["location", "timeAtmosphere", "ongoingActivity"] as const) if (matches(scene[key])) scene[key] = "";
        for (const [name, state] of Object.entries(scene.characterStates)) if (matches(name) || matches(state)) delete scene.characterStates[name];
        const summaryHit = matches(doc.summary);
        if (!rewound && !sourceHit && !summaryHit && before === JSON.stringify(scene)) continue;
        if (summaryHit || sourceHit) doc.summary = "";
        if (sourceHit) doc.scene = emptyScene();
        doc.historyFloorId = rows.at(-1)?.id;
        affected.add(doc.sessionId);
        this.save(doc);
      }
    }
    return affected;
  }
}
