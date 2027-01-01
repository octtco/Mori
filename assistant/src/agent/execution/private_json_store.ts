import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { classifyLocalSensitivity } from "../../kernel/tool_gateway.ts";
import type { SideChatPrivacyMode as Domain } from "../../types.ts";
import { validSideId } from "../cognition/side_chat_policy.ts";

export const domains = ["standard", "local_only"] as const;
export const maxFileBytes = 256 * 1024;
// The kernel classifier includes detectInlineSecretPattern as well as structural credential checks.
export const hasSecret = (text: string) => classifyLocalSensitivity(text).level === "secret";
export const versionToken = (doc: object) => createHash("sha256").update(JSON.stringify(doc)).digest("hex").slice(0, 24);

function syncDir(dir: string) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

type StoreError = new () => Error;

export abstract class PrivateJsonStore<T> {
  private readonly base: string;
  private restoring = false;
  private swapped = false;

  protected constructor(dataDir: string, private readonly rootName: "lorebooks" | "persona_stages",
    private readonly prefix: string, private readonly Corrupt: StoreError, private readonly Unavailable: StoreError) {
    this.base = fs.realpathSync(dataDir);
    const root = this.root(false);
    if (!root) return;
    for (const dir of [root, ...domains.map(d => this.directory(root, d, false))]) {
      if (!dir) continue;
      for (const f of fs.readdirSync(dir)) if (f.startsWith(prefix)) fs.unlinkSync(path.join(dir, f));
    }
    // An interrupted swap requires explicit recovery. Never silently reopen linked records.
    if (this.marker() === "pre_swap") this.finishRestore(false);
  }

  private directory(parent: string, name: string, create: boolean) {
    const dir = path.join(parent, name);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return null;
      fs.mkdirSync(dir, { mode: 0o700 });
      syncDir(parent);
    } else {
      if (!stat.isDirectory() || fs.realpathSync(dir) !== dir) throw new this.Corrupt();
      if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
    }
    return dir;
  }
  private root(create: boolean) {
    const dir = this.directory(this.base, this.rootName, create);
    if (dir && create) {
      const file = path.join(dir, ".gitignore");
      const raw = this.readSafe(file);
      if (raw === null) this.atomicWrite(file, "*\n");
      else if (raw !== "*\n") throw new this.Corrupt();
    }
    return dir;
  }
  private dir(domain: Domain, create: boolean) {
    if (!domains.includes(domain)) throw new this.Corrupt();
    const root = this.root(create);
    return root && this.directory(root, domain, create);
  }
  private readSafe(file: string) {
    let fd: number;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new this.Corrupt();
    }
    try {
      const s = fs.fstatSync(fd);
      if (!s.isFile() || s.nlink !== 1 || s.size > maxFileBytes || fs.realpathSync(file) !== file) throw new this.Corrupt();
      if ((s.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
      const raw = fs.readFileSync(fd, "utf8");
      if (Buffer.byteLength(raw) > maxFileBytes || hasSecret(raw)) throw new this.Corrupt();
      return raw;
    } finally { fs.closeSync(fd); }
  }
  private atomicWrite(file: string, raw: string) {
    const dir = path.dirname(file);
    const tmp = path.join(dir, this.prefix + randomUUID());
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      try {
        fs.writeFileSync(fd, raw);
        fs.fsyncSync(fd);
        if (fs.fstatSync(fd).nlink !== 1 || fs.realpathSync(tmp) !== tmp) throw new this.Corrupt();
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      syncDir(dir);
    } finally { fs.rmSync(tmp, { force: true }); }
  }

  private marker() {
    const root = this.root(false);
    return root && this.readSafe(path.join(root, ".restoring"));
  }
  isRestoring() { return this.restoring || this.marker() !== null; }
  private ready() {
    if (this.isRestoring()) throw new this.Unavailable();
  }
  beginRestore() {
    if (!this.isRestoring()) this.atomicWrite(path.join(this.root(true)!, ".restoring"), "pre_swap");
    this.restoring = true;
  }
  markRestoreSwapped() {
    this.restoring = this.swapped = true;
    this.atomicWrite(path.join(this.root(true)!, ".restoring"), "swapped");
  }
  finishRestore(clearDerived: boolean) {
    if (!clearDerived && (this.swapped || (this.marker() ?? "pre_swap") !== "pre_swap")) return;
    if (clearDerived && this.rootName === "persona_stages") {
      for (const domain of domains) {
        const dir = this.dir(domain, false);
        if (!dir) continue;
        for (const f of fs.readdirSync(dir)) {
          if (f.endsWith(".json") || f.startsWith(this.prefix)) fs.unlinkSync(path.join(dir, f));
        }
        syncDir(dir);
      }
    }
    const root = this.root(false);
    if (root) {
      fs.rmSync(path.join(root, ".restoring"), { force: true });
      syncDir(root);
    }
    this.restoring = this.swapped = false;
  }

  protected abstract validate(doc: T, domain: Domain, id: string): void;
  protected load(domain: Domain, id: string): T | null {
    this.ready();
    if (!validSideId(id)) throw new this.Corrupt();
    const dir = this.dir(domain, false);
    const raw = dir && this.readSafe(path.join(dir, id + ".json"));
    if (raw === null) return null;
    try {
      const doc = JSON.parse(raw);
      this.validate(doc, domain, id);
      return doc;
    } catch { throw new this.Corrupt(); }
  }
  protected save(domain: Domain, id: string, doc: T, Invalid: StoreError) {
    this.ready();
    this.validate(doc, domain, id);
    const raw = JSON.stringify(doc);
    if (hasSecret(raw) || Buffer.byteLength(raw) > maxFileBytes) throw new Invalid();
    this.atomicWrite(path.join(this.dir(domain, true)!, id + ".json"), raw);
    return doc;
  }
  protected remove(domain: Domain, id: string) {
    this.ready();
    if (!validSideId(id)) throw new this.Corrupt();
    const dir = this.dir(domain, false);
    if (!dir) return;
    fs.rmSync(path.join(dir, id + ".json"), { force: true });
    syncDir(dir);
  }
  protected *documents(domain: Domain) {
    this.ready();
    const dir = this.dir(domain, false);
    if (!dir) return;
    for (const name of fs.readdirSync(dir).sort()) {
      const id = name.slice(0, -5);
      if (!name.endsWith(".json") || !validSideId(id)) continue;
      const doc = this.load(domain, id);
      if (doc) yield doc;
    }
  }
}
