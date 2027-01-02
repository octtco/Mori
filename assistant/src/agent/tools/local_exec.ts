import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolHandler } from "../../kernel/tool_gateway.ts";
import { decideIntent, scopeResult, toolTaskContext, type ActionIntent, type PermissionPolicyManager } from "../core/permission_policy.ts";
import { classifyLocalShellRisk, READ_DIAGNOSTICS } from "../execution/execution_boundary.ts";
import { scrubLocal } from "./local_paths.ts";

interface LocalExecOptions {
  policy?: PermissionPolicyManager;
  getDynamicSecrets?: () => readonly string[];
  disableSandbox?: boolean;
  tempDir?: string;
  maxOutputBytes?: number;
}

const sandbox = "/usr/bin/sandbox-exec";
const systemPath = "/usr/bin:/bin:/usr/sbin:/sbin";
// /usr/bin/python3 is an xcrun shim that needs process-fork, which stays denied.
const macPythonDirs = ["/Library/Developer/CommandLineTools/usr/bin", "/Applications/Xcode.app/Contents/Developer/usr/bin"];
const profile = `(version 1)
(deny default)
(allow process-exec sysctl-read file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/System/Library") (subpath "/Library/Developer")
  (subpath "/Applications/Xcode.app/Contents/Developer") (subpath "/private/var/db/timezone")
  (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/private/etc/localtime"))
(allow file-read* file-write* (subpath (param "ROOT")))
(allow file-write-data (literal "/dev/null"))`;
const modes: Record<string, string[]> = {
  system: ["uname", "-a"], disk: ["df", "-h"], processes: ["ps", "-axo", "pid,ppid,pcpu,pmem,comm"],
  network: process.platform === "darwin" ? ["scutil", "--nwi"] : ["netstat", "-rn"],
};

function run(argv: string[], cwd: string, timeoutMs: number, limit: number, secrets: readonly string[]) {
  return new Promise<{ exitCode: number | null; timedOut: boolean; truncated: boolean; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { HOME: cwd, TMPDIR: cwd, PATH: systemPath, LANG: "C", LC_ALL: "C" },
    });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let timedOut = false, truncated = false;
    const stop = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const collect = (dest: Buffer[]) => {
      // Keep a bounded lookahead so a secret crossing the output cutoff is still redacted.
      let remaining = limit + 4096;
      return (chunk: Buffer) => {
        if (chunk.length > remaining) truncated = true;
        if (remaining > 0) dest.push(chunk.subarray(0, remaining));
        remaining = Math.max(0, remaining - chunk.length);
      };
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", stop);
    child.once("close", exitCode => {
      clearTimeout(timer);
      const clean = (chunks: Buffer[]) => scrubLocal(Buffer.concat(chunks).toString("utf8"), () => secrets);
      const out = clean(stdout), err = clean(stderr);
      const budget = Buffer.allocUnsafe(limit);
      const outBytes = budget.write(out, 0, limit - Math.min(Buffer.byteLength(err), Math.floor(limit / 4)), "utf8");
      const errBytes = budget.write(err, outBytes, limit - outBytes, "utf8");
      resolve({ exitCode, timedOut, truncated: truncated || outBytes < Buffer.byteLength(out) || errBytes < Buffer.byteLength(err),
        stdout: budget.toString("utf8", 0, outBytes), stderr: budget.toString("utf8", outBytes, outBytes + errBytes) });
    });
  });
}

export function createLocalExecTool(options: LocalExecOptions = {}): ToolHandler {
  const temp = fs.realpathSync(options.tempDir ?? os.tmpdir());
  let native: boolean | undefined;
  const canSandbox = () => native ??= !options.disableSandbox && process.platform === "darwin"
    && spawnSync(sandbox, ["-D", "ROOT=/var/empty", "-p", profile, "/usr/bin/true"],
      { env: { PATH: systemPath }, timeout: 1500, stdio: "ignore" }).status === 0;
  const prepare = (args: Record<string, unknown>) => {
    const raw = args.diagnostic ? modes[String(args.diagnostic)] : args.argv;
    if (!Array.isArray(raw) || !raw.length || raw.length > 48 || (args.diagnostic && args.argv)
      || !raw.every(x => typeof x === "string" && !x.includes("\0") && x.length <= 16384)) throw new Error("Invalid argv");
    const argv: string[] = [...raw];
    const command = argv.join(" ");
    const read = READ_DIAGNOSTICS.has(command) && argv.every(x => x && !/\s/.test(x));
    const bin = argv[0]!;
    if (!read && !["python3", "echo", "printf", "sleep", "date", "wc", "uname", "false", "true"].includes(bin)) {
      throw new Error("Unsupported executable. Use structured diagnostics or python3 -I -c.");
    }
    if (bin === "python3" && (argv[1] !== "-I" || argv[2] !== "-c" || !argv[3]?.trim())) throw new Error("Expected python3 -I -c SCRIPT");
    const dirs = systemPath.split(":");
    if (process.platform === "darwin" && bin === "python3") dirs.unshift(...macPythonDirs);
    const executable = dirs.map(root => path.join(root, bin)).find(file => fs.existsSync(file));
    if (!executable) throw new Error(`Unavailable executable: ${bin}`);
    const risk = classifyLocalShellRisk(command);
    const environment = !read && canSandbox() ? "isolated" : "host";
    const intent: ActionIntent = {
      capability: "process", toolName: "local_exec", targets: [`process:${bin}`, JSON.stringify(argv)],
      effect: read ? "read" : "execute", environment, authorization: "none",
      interaction: toolTaskContext.getStore()?.interaction ?? "foreground",
      hardDeny: risk.level === "hard_red_line" ? risk.reason : undefined,
      requiresConfirmation: !read && environment === "host",
    };
    const verdict = options.policy?.evaluateIntent(intent) ?? decideIntent(intent, "balanced");
    return { argv: [executable, ...argv.slice(1)], environment, verdict };
  };

  return {
    descriptor: {
      name: "local_exec", defaultPermission: "scoped", sideEffect: true, resultDataClass: "personal", egressTarget: "local",
      description: "只读诊断 diagnostic=system/disk/processes/network，或短时结构化 argv，如 ['python3','-I','-c','print(42)']。禁用 shell。检查 kind、exitCode、timedOut、truncated。",
      nonSandboxWarning: "未隔离的脚本可访问宿主，请检查完整 argv。",
      parameters: { type: "object", additionalProperties: false, properties: {
        diagnostic: { type: "string", enum: Object.keys(modes) },
        argv: { type: "array", items: { type: "string", maxLength: 16384 } },
        timeoutMs: { type: "integer", minimum: 10, maximum: 15000 },
      } },
    },
    checkScope(args) {
      try { return scopeResult(prepare(args).verdict); }
      catch (error) { return { allowed: false, reason: String(error) }; }
    },
    getTargetVersion: args => prepare(args).environment,
    async execute(args, ctx) {
      if (ctx.channelDataScope === "public_only") throw new Error("Private tool");
      const { argv, environment, verdict } = prepare(args);
      if (verdict.decision !== "allow" && (verdict.decision !== "ask"
        || !options.policy?.isApprovedDispatch("local_exec", args, ctx, environment))) throw new Error(verdict.reasonCode);
      const cwd = fs.mkdtempSync(path.join(temp, "alcor-exec-"));
      try {
        const cmd = environment === "isolated" ? [sandbox, "-D", `ROOT=${cwd}`, "-p", profile, ...argv] : argv;
        const timeout = Math.max(10, Math.min(15000, Number(args.timeoutMs) || 5000));
        const limit = Math.max(1, Math.min(65536, options.maxOutputBytes ?? 32768));
        const { exitCode, timedOut, truncated, ...text } = await run(cmd, cwd, timeout, limit, options.getDynamicSecrets?.() ?? []);
        const evidence = { environment, exitCode, timedOut, truncated };
        if (timedOut || exitCode !== 0) throw new Error(JSON.stringify({ kind: "failed",
          reason: timedOut ? "timeout" : "nonzero_exit", ...evidence, ...text }));
        return { output: { kind: "succeeded", ...evidence, ...text, evidence }, dataClass: "personal" };
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    },
  };
}
