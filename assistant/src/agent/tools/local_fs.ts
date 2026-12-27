import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IndeterminateSideEffectError, type ToolHandler } from "../../kernel/tool_gateway.ts";
import { decideIntent, scopeResult, toolTaskContext, type ActionIntent, type PermissionPolicyManager } from "../core/permission_policy.ts";
import { isInsideRoot, resolveWritePath } from "./local_paths.ts";

interface LocalFsOptions {
  homeDir?: string;
  allowedWriteRoots?: string[];
  backupDir?: string;
  policy?: PermissionPolicyManager;
  getTaskAuthorization?: (targets: readonly string[]) => boolean;
}

const actions = ["mkdir", "write", "copy", "move", "rename", "delete"];
type Entry = { action: string; path: string; to?: string; backup?: string; version?: string };
const fields = {
  action: { type: "string", enum: actions },
  path: { type: "string", minLength: 1, maxLength: 1024 },
  to: { type: "string", minLength: 1, maxLength: 1024 },
  content: { type: "string", maxLength: 1_000_000 },
  overwrite: { type: "boolean" },
} as const;

function version(file: string) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return "absent";
  if (st.isDirectory()) return `dir:${st.dev}:${st.ino}`;
  if (!st.isFile() || st.nlink !== 1) throw new Error("Expected a regular, unlinked file");
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

function resolveLayout(rawHome: string, allowedWriteRoots?: string[], backupDir?: string) {
  const home = fs.realpathSync(rawHome);
  const canonical = (file: string) => isInsideRoot(file, rawHome) ? path.resolve(home, path.relative(rawHome, file)) : file;
  const roots = (allowedWriteRoots ?? ["Desktop", "Downloads", "Documents"].map(d => path.join(home, d)))
    .map(r => canonical(path.resolve(home, r)));
  const backup = backupDir ?? path.join(home, ".alcor-undo");
  const store = path.join(fs.realpathSync(path.dirname(backup)), path.basename(backup));
  return { home, roots, store, canonical };
}

export function createLocalFsTool(options: LocalFsOptions = {}): ToolHandler {
  const rawHome = path.resolve(options.homeDir ?? os.homedir());
  const allowedWriteRoots = options.allowedWriteRoots?.slice();
  const backupDir = options.backupDir;
  let layout: ReturnType<typeof resolveLayout> | undefined;
  const getLayout = () => layout ??= resolveLayout(rawHome, allowedWriteRoots, backupDir);
  const resolve = (raw: unknown) => {
    const { home, roots, store, canonical } = getLayout();
    const target = resolveWritePath(typeof raw === "string" && path.isAbsolute(raw) && !raw.split("/").includes("..") ? canonical(raw) : raw, home, roots);
    if (isInsideRoot(target, store)) throw new Error("Protected backup directory");
    return target;
  };
  const copy = (source: string, dest: string) => fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
  const plan = (args: Record<string, unknown>) => {
    const { store } = getLayout();
    const undo = args.action === "undo";
    const id = undo ? String(args.undoId ?? "") : crypto.randomUUID();
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid undoId");
    const dir = path.join(store, id);
    const manifest = path.join(dir, "manifest.json");
    if (fs.lstatSync(store, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Invalid backup root");
    if (undo && (fs.realpathSync(manifest) !== manifest || !fs.lstatSync(manifest).isFile())) throw new Error("Invalid manifest");
    const raw = undo ? JSON.parse(fs.readFileSync(manifest, "utf8"))
      : args.action === "batch" ? args.operations : [args];
    if (!Array.isArray(raw) || !raw.length || raw.length > 100) throw new Error("Expected 1–100 operations");
    const entries: Entry[] = [];
    const versions = new Map<string, string>();
    let confirm = false;
    const contents: string[] = [];
    for (const [index, op] of raw.entries()) {
      if (!op || !actions.includes(op.action)) throw new Error("Invalid file action");
      const action = op.action === "rename" ? "move" : op.action;
      const file = resolve(op.path);
      const to = action === "copy" || action === "move" ? resolve(op.to) : undefined;
      const dest = to ?? file;
      const before = version(dest);
      if (versions.has(dest) || (to && (to === file || versions.has(file)))) throw new Error("Conflicting batch paths");
      versions.set(dest, before);
      if (to) versions.set(file, version(file));
      if (undo) {
        if (before !== op.version || (action === "move" && versions.get(file) !== "absent")) throw new Error("Undo target changed");
        if (op.backup && (op.backup !== String(index) || !fs.lstatSync(path.join(dir, op.backup)).isFile())) {
          throw new Error("Invalid backup");
        }
        entries.push({ action, path: file, to, backup: op.backup, version: op.version });
        continue;
      }
      if (action === "write" && (typeof op.content !== "string" || op.content.length > 1_000_000)) throw new Error("Missing content");
      const source = versions.get(file)!;
      if ((to || action === "delete") && (source === "absent" || source.startsWith("dir:"))) {
        throw new Error("Source must be a regular file");
      }
      if (before !== "absent") {
        if (before.startsWith("dir:") || (action !== "delete" && op.overwrite !== true)) throw new Error("Destination already exists");
        confirm = true;
      }
      entries.push({ action, path: file, to, backup: before === "absent" ? undefined : String(index) });
      contents.push(op.content);
    }
    if (undo) {
      for (const entry of entries) {
        if (entry.action !== "mkdir") continue;
        if (fs.readdirSync(entry.path).some(child => !versions.has(path.join(entry.path, child)))) {
          throw new Error("Undo would affect a non-empty directory");
        }
      }
    }
    const targets = [...versions.keys()];
    const context = toolTaskContext.getStore();
    const intent: ActionIntent = {
      capability: "fs", toolName: "local_fs", effect: entries.some(e => e.action === "delete") && !undo ? "delete" : "write",
      environment: "host", targets, requiresConfirmation: confirm,
      authorization: options.getTaskAuthorization
        ? (options.getTaskAuthorization(targets) ? "task" : "none")
        : context?.authorization ?? "none",
      interaction: context?.interaction ?? "foreground",
    };
    const verdict = options.policy?.evaluateIntent(intent) ?? decideIntent(intent, "balanced");
    const targetVersion = crypto.createHash("sha256").update(JSON.stringify([...versions])).digest("hex");
    return { id, dir, manifest, entries, contents, undo, verdict, targetVersion, versions };
  };

  return {
    descriptor: {
      name: "local_fs", defaultPermission: "scoped", sideEffect: true, resultDataClass: "personal", egressTarget: "local",
      description: "整理个人目录 Desktop、Downloads、Documents。mkdir 建目录，write 新建文本，copy/move/rename 文件到 to，delete 可恢复移除。默认不覆盖。batch 按顺序执行 operations，undo 传 undoId。读取用 local_fs_read。",
      parameters: { type: "object", required: ["action"], additionalProperties: false, properties: {
        ...fields, action: { type: "string", enum: [...actions, "batch", "undo"] }, undoId: { type: "string" },
        operations: { type: "array", items: { type: "object", properties: fields, required: ["action", "path"], additionalProperties: false } },
      } },
    },
    checkScope(args) {
      try { return scopeResult(plan(args).verdict); }
      catch (error) { return { allowed: false, reason: String(error) }; }
    },
    getTargetVersion: args => plan(args).targetVersion,
    async execute(args, ctx) {
      if (ctx.channelDataScope === "public_only") throw new Error("Private tool");
      const { id, dir, manifest, entries, contents, undo, verdict, versions, targetVersion } = plan(args);
      if (verdict.decision !== "allow" && (verdict.decision !== "ask"
        || !options.policy?.isApprovedDispatch("local_fs", args, ctx, targetVersion))) throw new Error(verdict.reasonCode);
      if (!undo) {
        const { store } = getLayout();
        fs.mkdirSync(store, { recursive: true, mode: 0o700 });
        fs.mkdirSync(dir, { mode: 0o700 });
      }
      const changed = new Set<string>();
      const completed: Entry[] = [];
      const save = () => {
        const temp = path.join(dir, "pending.json");
        fs.writeFileSync(temp, JSON.stringify(completed), { mode: 0o600, flag: "wx" });
        fs.renameSync(temp, manifest);
      };
      const reverse = (e: Entry) => {
        const dest = resolve(e.to ?? e.path);
        if (version(dest) !== e.version) throw new Error("Undo target changed");
        if (e.action === "mkdir") fs.rmdirSync(dest);
        else {
          if (e.action === "move") copy(dest, resolve(e.path));
          if (e.action !== "delete") fs.unlinkSync(dest);
          if (e.backup) copy(path.join(dir, e.backup), dest);
        }
      };
      if (undo) {
        completed.push(...entries);
        try {
          while (completed.length) {
            reverse(completed.at(-1)!);
            completed.pop();
            save();
          }
        } catch (error) {
          throw new IndeterminateSideEffectError(`Undo incomplete (${id}): ${error}`);
        }
      } else {
        try {
          for (const [i, e] of entries.entries()) {
            const dest = resolve(e.to ?? e.path);
            if (version(dest) !== versions.get(dest)) throw new Error("Destination changed");
            if (e.to && version(resolve(e.path)) !== versions.get(e.path)) throw new Error("Source changed");
            const staged = path.join(dir, "content");
            if (e.action === "write") fs.writeFileSync(staged, contents[i]!, { flag: "wx", mode: 0o600 });
            if (e.backup) {
              copy(dest, path.join(dir, e.backup));
              if (version(resolve(dest)) !== versions.get(dest)) throw new Error("Destination changed during backup");
              fs.unlinkSync(dest);
            }
            let created = false;
            try {
              if (e.action === "mkdir") fs.mkdirSync(dest, { mode: 0o700 });
              else if (e.action === "write") {
                copy(staged, dest);
                created = true;
                fs.unlinkSync(staged);
              }
              else if (e.to) {
                copy(resolve(e.path), dest);
                created = true;
                if (version(resolve(e.path)) !== versions.get(e.path)) throw new Error("Source changed during copy");
                if (e.action === "move") fs.unlinkSync(e.path);
              }
            } catch (error) {
              try {
                if (created) fs.unlinkSync(dest);
                if (e.backup) copy(path.join(dir, e.backup), dest);
              } catch (restore) {
                throw new IndeterminateSideEffectError(`Restore failed (${id}/${i}): ${restore}`);
              }
              throw error;
            }
            e.version = version(dest);
            completed.push(e);
          }
          save();
        } catch (error) {
          try {
            while (completed.length) {
              reverse(completed.at(-1)!);
              completed.pop();
            }
          } catch (rollback) {
            save();
            throw new IndeterminateSideEffectError(`Rollback incomplete (${id}): ${rollback}`);
          }
          if (!(error instanceof IndeterminateSideEffectError)) fs.rmSync(dir, { recursive: true, force: true });
          throw error;
        }
      }
      for (const e of entries) {
        changed.add(e.to ?? e.path);
        if (e.action === "move") changed.add(e.path);
      }
      if (undo) fs.rmSync(dir, { recursive: true, force: true });
      return { output: { kind: "succeeded", undoId: undo ? null : id, operations: entries,
        evidence: { source: "local_fs", changedFiles: [...changed] } }, dataClass: "personal" };
    },
  };
}
