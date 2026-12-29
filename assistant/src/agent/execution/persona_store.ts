import fs from "node:fs";
import path from "node:path";
import type { KernelDatabase } from "../../kernel/db.ts";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import { detectInlineSecretPattern } from "../../kernel/gateway.ts";
import type { PersonaCard } from "../../types.ts";
import { parseSideChatSpec, validSideId } from "../cognition/side_chat_policy.ts";

export class PersonaConflict extends Error {}

const limits = { name: 80, avatar: 32, color: 32, tagline: 160, appearance: 400 };
type Field = keyof typeof limits;
type PersonaInput = Partial<Pick<PersonaCard, "id" | "name" | "content">> & {
  [K in Exclude<Field, "name">]?: string | null;
};
const fields = Object.keys(limits) as Field[];

function validateRaw(raw: string) {
  if (raw.length > 64_000 || raw.includes("\0") || classifyLocalSensitivity(raw).level === "secret"
    || detectInlineSecretPattern([raw])) {
    throw new Error("Invalid persona or embedded credentials.");
  }
}

function normalizeCard(id: string, input: PersonaInput): PersonaCard {
  if (typeof input.content !== "string" || !input.content.trim()) throw new Error("Persona content required.");
  const card: PersonaCard = { id, name: "", content: input.content };
  for (const key of fields) {
    const value = input[key];
    if (key !== "name" && value == null) continue;
    const forbidden = key === "appearance" ? /[\p{Cc}\u2028\u2029]/u : /[\r\n\0\u2028\u2029]/;
    if (typeof value !== "string" || forbidden.test(value) || value.length > limits[key] || (key === "name" && !value.trim())) {
      throw new Error(`Invalid persona ${key}.`);
    }
    if (value.trim()) card[key] = value.trim();
  }
  return card;
}

export function parseCard(id: string, raw: string): PersonaCard {
  validateRaw(raw);
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
  if (!match) throw new Error("Invalid persona frontmatter.");
  const header: Partial<Record<Field, string>> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const separator = line.indexOf(": ");
    const key = line.slice(0, separator) as Field;
    if (separator < 1 || !Object.hasOwn(limits, key) || Object.hasOwn(header, key)) {
      throw new Error("Invalid or duplicate persona field.");
    }
    header[key] = line.slice(separator + 2);
  }
  return normalizeCard(id, { ...header, content: match[2] });
}

export function formatCard(card: PersonaCard): string {
  const lines = fields.filter(key => card[key] !== undefined).map(key => `${key}: ${card[key]}`);
  const raw = ["---", ...lines, "---", card.content].join("\n");
  validateRaw(raw);
  return raw;
}

export class PersonaStore {
  private onBeforeDelete?: (personaId: string) => void;
  constructor(private readonly db: KernelDatabase, onBeforeDelete?: (personaId: string) => void) {
    this.onBeforeDelete = onBeforeDelete;
  }
  setOnBeforeDelete(hook: ((personaId: string) => void) | undefined) {
    this.onBeforeDelete = hook;
  }
  private directory() {
    const dir = path.join(fs.realpathSync(this.db.dataDir), "personas");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error("Unsafe persona directory.");
    return dir;
  }
  private filename(id: string) {
    if (!validSideId(id)) throw new Error("Invalid persona id.");
    return path.join(this.directory(), id + ".md");
  }
  private sync(dir: string) {
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  get(id: string) {
    const file = this.filename(id);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256_000 || fs.realpathSync(file) !== file) throw new Error("Unsafe persona file.");
      return parseCard(id, fs.readFileSync(fd, "utf8"));
    } finally { fs.closeSync(fd); }
  }
  list() {
    return fs.readdirSync(this.directory()).filter(f => f.endsWith(".md")).sort().map(f => this.get(f.slice(0, -3)));
  }
  save(input: PersonaInput, id?: string) {
    const previous = id ? this.get(id) : undefined;
    if (Object.keys(input).some(key => key !== "content" && key !== "id" && !Object.hasOwn(limits, key))) {
      throw new Error("Unknown persona field.");
    }
    const card = normalizeCard(id ?? crypto.randomUUID(), { ...previous, ...input });
    const raw = formatCard(card);
    const file = this.filename(card.id);
    const dir = path.dirname(file);
    const tmp = path.join(dir, "." + crypto.randomUUID());
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      try {
        fs.writeFileSync(fd, raw);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      this.sync(dir);
    } finally { fs.rmSync(tmp, { force: true }); }
    return card;
  }
  delete(id: string, force = false) {
    this.get(id);
    if (!force) {
      for (const session of this.db.listSessions("bot", { includeSideChats: true })) {
        if (session.channel !== "web_sidechat" || session.status !== "active") continue;
        const { spec } = parseSideChatSpec(session);
        if (spec?.personaId === id || spec?.participantPersonaIds?.includes(id)) throw new PersonaConflict("Persona is in use.");
      }
    }
    this.onBeforeDelete?.(id);
    const file = this.filename(id);
    fs.unlinkSync(file);
    this.sync(path.dirname(file));
  }
}
