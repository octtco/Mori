import type { KernelDatabase } from "../../kernel/db.ts";
import type { SideChatPrivacyMode as Domain } from "../../types.ts";
import { validSideId } from "../cognition/side_chat_policy.ts";
import { domains, hasSecret, PrivateJsonStore, versionToken } from "./private_json_store.ts";

export type LorebookEntryKind = "always" | "keyword" | "stage";
export interface LorebookStageRange { min: 1 | 2 | 3; max?: 1 | 2 | 3 }
export interface LorebookEntry {
  id: string;
  title: string;
  kind: LorebookEntryKind;
  personaId?: string;
  keywords?: string[];
  stageRange?: LorebookStageRange;
  priority: number;
  content: string;
  enabled: boolean;
}
export interface LorebookDocument {
  version: 1;
  id: string;
  name: string;
  privacyMode: Domain;
  scope: "bound" | "global";
  enabled: boolean;
  personaIds: string[];
  entries: LorebookEntry[];
  revision: number;
  updatedAt: string;
}

export class LorebookValidationError extends Error {}
export class LorebookNotFoundError extends Error {}
export class LorebookPreconditionError extends Error {}
export class LorebookCorruptError extends Error {}
export class LorebookUnavailableError extends Error {}

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new LorebookValidationError();
}
function fields(value: unknown, keys: string[]) {
  ensure(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k)));
}
function text(value: unknown, limit: number) {
  ensure(typeof value === "string" && value.trim() && Array.from(value).length <= limit && !hasSecret(value));
}
function validateEntry(e: LorebookEntry) {
  fields(e, ["id", "title", "kind", "personaId", "keywords", "stageRange", "priority", "content", "enabled"]);
  ensure(validSideId(e.id) && (e.personaId === undefined || validSideId(e.personaId)));
  ensure(["always", "keyword", "stage"].includes(e.kind) && typeof e.enabled === "boolean" && Number.isSafeInteger(e.priority));
  text(e.title, 120);
  text(e.content, 4000);
  if (e.kind === "keyword") {
    ensure(Array.isArray(e.keywords) && e.keywords.length && e.keywords.length <= 32);
    for (const k of e.keywords) text(k, 80);
  } else ensure(e.keywords === undefined);
  if (e.kind === "stage") {
    const r = e.stageRange;
    fields(r, ["min", "max"]);
    ensure(r && [1, 2, 3].includes(r.min) && (r.max === undefined || [1, 2, 3].includes(r.max)) && r.min <= (r.max ?? 3));
  } else ensure(e.stageRange === undefined);
}

const keys = ["id", "name", "privacyMode", "scope", "enabled", "personaIds", "entries", "version", "revision", "updatedAt"];

export class LorebookStore extends PrivateJsonStore<LorebookDocument> {
  constructor(db: Pick<KernelDatabase, "dataDir">) {
    super(db.dataDir, "lorebooks", ".lb-tmp-", LorebookCorruptError, LorebookUnavailableError);
  }

  protected validate(doc: LorebookDocument, domain: Domain, id: string) {
    fields(doc, keys);
    ensure(doc.version === 1 && validSideId(doc.id) && doc.id === id && domains.includes(domain) && doc.privacyMode === domain);
    ensure(Number.isSafeInteger(doc.revision) && doc.revision > 0 && typeof doc.updatedAt === "string" && Number.isFinite(Date.parse(doc.updatedAt)));
    text(doc.name, 120);
    ensure(typeof doc.enabled === "boolean" && Array.isArray(doc.personaIds) && doc.personaIds.every(validSideId));
    ensure(new Set(doc.personaIds).size === doc.personaIds.length);
    ensure(doc.scope === "bound" || (doc.scope === "global" && !doc.personaIds.length));
    ensure(Array.isArray(doc.entries) && doc.entries.length <= 200);
    for (const entry of doc.entries) validateEntry(entry);
    ensure(new Set(doc.entries.map(e => e.id)).size === doc.entries.length);
  }

  list(domain: Domain) { return [...this.documents(domain)]; }
  get(domain: Domain, id: string) {
    ensure(validSideId(id));
    const doc = this.load(domain, id);
    if (!doc) throw new LorebookNotFoundError();
    return doc;
  }
  versionToken(doc: LorebookDocument) { return versionToken(doc); }

  private write(input: object, id: string, domain: Domain, revision: number) {
    fields(input, keys);
    ensure(!hasSecret(JSON.stringify(input)));
    const doc = { ...input, id, privacyMode: domain, version: 1, revision, updatedAt: new Date().toISOString() } as LorebookDocument;
    return this.save(domain, id, doc, LorebookValidationError);
  }
  create(input: object) {
    const { privacyMode, id = crypto.randomUUID() } = input as Partial<LorebookDocument>;
    ensure(privacyMode && domains.includes(privacyMode) && validSideId(id));
    if (this.load(privacyMode, id)) throw new LorebookValidationError();
    return this.write(input, id, privacyMode, 1);
  }
  private check(domain: Domain, id: string, token?: string) {
    const doc = this.get(domain, id);
    if (token !== undefined && token !== versionToken(doc)) throw new LorebookPreconditionError();
    return doc;
  }
  update(domain: Domain, id: string, input: object, expectedVersionToken?: string) {
    const current = this.check(domain, id, expectedVersionToken);
    const body = input as Partial<LorebookDocument>;
    ensure((body.id === undefined || body.id === id) && (body.privacyMode === undefined || body.privacyMode === domain));
    return this.write(body, id, domain, current.revision + 1);
  }
  delete(domain: Domain, id: string, expectedVersionToken?: string) {
    this.check(domain, id, expectedVersionToken);
    this.remove(domain, id);
  }

  onPersonaDeleted(personaId: string) {
    ensure(validSideId(personaId));
    for (const domain of domains) {
      for (const doc of this.documents(domain)) {
        if (!doc.personaIds.includes(personaId) && !doc.entries.some(e => e.personaId === personaId)) continue;
        doc.personaIds = doc.personaIds.filter(id => id !== personaId);
        doc.entries = doc.entries.filter(e => e.personaId !== personaId);
        // Empty bound books stay dormant. Scope can only change via an explicit edit.
        this.write(doc, doc.id, domain, doc.revision + 1);
      }
    }
  }
  scrubForForgetSync(matchTokens: readonly string[]) {
    const tokens = matchTokens.filter(Boolean).map(t => t.toLowerCase());
    if (!tokens.length) return;
    const matches = (s: string) => tokens.some(t => s.toLowerCase().includes(t));
    for (const domain of domains) {
      for (const doc of this.documents(domain)) {
        if (matches(doc.name)) {
          this.remove(domain, doc.id);
          continue;
        }
        const entries = doc.entries.filter(e => ![e.title, e.content, ...e.keywords ?? []].some(matches));
        if (entries.length !== doc.entries.length) this.write({ ...doc, entries }, doc.id, domain, doc.revision + 1);
      }
    }
  }
}
