import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecretString } from "../observability/redaction.ts";
import { isWorkActionKind, type WorkActionKind } from "./work_notice.ts";

export interface WorkDiagnostic {
  command?: string;
  errorMessage?: string;
  stack?: string;
  exitCode?: number;
  stopReason?: string;
  truncated?: boolean;
  actionKind?: WorkActionKind;
  code?: string;
  createdAt: string;
}

export type DiagnosticInput = Omit<WorkDiagnostic, "createdAt">;
const workIdPattern = /^[a-zA-Z0-9_-]{1,80}$/;
const diagnosticIdPattern = /^[a-f0-9]{32}$/;
const limits = { command: 32_768, errorMessage: 8192, stack: 8192, stopReason: 256, code: 128 };

// Redact before clipping, including secrets straddling the limit.
function cleanDiagnostic(input: DiagnosticInput, secrets?: readonly string[]): DiagnosticInput {
  const result: DiagnosticInput = {};
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
    const raw = input[key];
    if (typeof raw !== "string" || !raw) continue;
    const clean = redactSecretString(raw, secrets).value;
    if (clean.length > limits[key]) result.truncated = true;
    result[key] = clean.slice(0, limits[key]);
  }
  if (input.truncated === true) result.truncated = true;
  if (Number.isSafeInteger(input.exitCode)) result.exitCode = input.exitCode;
  if (isWorkActionKind(input.actionKind)) result.actionKind = input.actionKind;
  return result;
}

export class WorkDiagnosticStore {
  private readonly root: string;

  constructor(dataDir: string, private readonly secrets?: () => readonly string[]) {
    this.root = path.join(fs.realpathSync(dataDir), "work-diagnostics");
  }

  private directory(workId: string, create: boolean) {
    const dir = path.join(this.root, workId);
    for (const folder of [this.root, dir]) {
      if (create) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return null;
    }
    return dir;
  }

  write(workId: string, input: DiagnosticInput): string {
    if (!workIdPattern.test(workId)) throw new Error("Invalid work id.");
    const dir = this.directory(workId, true);
    if (!dir) throw new Error("Unsafe diagnostic directory.");
    const id = randomUUID().replaceAll("-", "");
    const tmp = path.join(dir, "." + id);
    const data = { workId, diagnosticId: id, ...cleanDiagnostic(input, this.secrets?.()), createdAt: new Date().toISOString() };
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(data));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, path.join(dir, id + ".json"));
    } finally { fs.rmSync(tmp, { force: true }); }
    return id;
  }

  readForWork(workId: string, diagnosticId: string): WorkDiagnostic | null {
    if (!workIdPattern.test(workId) || !diagnosticIdPattern.test(diagnosticId)) return null;
    const dir = this.directory(workId, false);
    if (!dir) return null;
    const file = path.join(dir, diagnosticId + ".json");
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 320_000 || fs.realpathSync(file) !== file) return null;
        const data = JSON.parse(fs.readFileSync(fd, "utf8"));
        if (data?.workId !== workId || data.diagnosticId !== diagnosticId || typeof data.createdAt !== "string"
          || !Number.isFinite(Date.parse(data.createdAt)) || new Date(data.createdAt).toISOString() !== data.createdAt) return null;
        return { ...cleanDiagnostic(data, this.secrets?.()), createdAt: data.createdAt };
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if (error instanceof SyntaxError || ["ENOENT", "ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
  }
}
