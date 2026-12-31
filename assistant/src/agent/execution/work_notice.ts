import { isEditAcpRequest, SHELL_TOOL_KINDS, SHELL_TOOL_NAMES } from "./acp_action.ts";

export type WorkActionKind = "git_commit" | "git_push" | "git_commit_push" | "script" | "file_write" | "command" | "unknown";

export interface WorkNotice {
  version: 1;
  code: string;
  summary: string;
  actionKind?: WorkActionKind;
  nextAction?: "resume" | "retry" | "review" | "open_work";
  diagnosticId?: string;
}

const labels: Record<WorkActionKind, string> = {
  git_commit: "提交代码", git_push: "推送代码", git_commit_push: "提交并推送",
  script: "脚本执行", file_write: "文件写入", command: "命令执行", unknown: "本次操作",
};

export function isWorkActionKind(value: unknown): value is WorkActionKind {
  return typeof value === "string" && Object.hasOwn(labels, value);
}

// Only inspect command heads. Quoted messages and script bodies cannot introduce another action.
export function classifyWorkAction(rawCommandOrTitle?: string | null, toolKind = ""): WorkActionKind {
  const kind = toolKind.toLowerCase();
  if (isEditAcpRequest(kind, "") || isEditAcpRequest("other", kind) || kind === "file_write") return "file_write";
  if (kind === "script") return "script";
  const raw = rawCommandOrTitle?.trim() ?? "";
  const generic = SHELL_TOOL_KINDS.has(kind) || SHELL_TOOL_NAMES.has(kind) ? "command" : "unknown";
  if (!raw || raw.includes("\0")) return generic;
  const masked = raw.replace(/'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]/g, "_");
  if (/['"|#]/.test(masked)) return generic;
  const heads = masked.split(/&&|[;\n]/).map(s => s.trim()).filter(Boolean);
  let commit = false, push = false;
  for (const head of heads) {
    const cmd = head.replace(/^(?:\/[^\s/]+)+\//, "");
    if (/^cd\s+\S+$/.test(cmd)) continue;
    if (/^(?:python(?:[23](?:\.\d+)?)?|node|bun|deno|ruby|perl|bash|sh|zsh)\s+(?:-[ce]\b|\S+\.(?:py|[cm]?js|ts|rb|pl|sh)\b)/.test(cmd)) return "script";
    const sub = /^git\s+(?:(?:-C|-c)\s+\S+\s+)*(commit|push|add)(?:\s|$)/.exec(cmd)?.[1];
    if (!sub) return generic;
    if (sub === "commit") commit = true;
    if (sub === "push") push = true;
  }
  if (commit && push) return "git_commit_push";
  if (commit) return "git_commit";
  if (push) return "git_push";
  return generic;
}

export function parseWorkNotice(raw: WorkNotice | undefined): WorkNotice | undefined {
  if (raw?.version !== 1 || typeof raw.code !== "string") return;
  const deviceId = raw.code === "device_offline" && typeof raw.summary === "string"
    ? /^等待设备「([a-zA-Z0-9._-]{1,24})」上线后将自动继续。$/.exec(raw.summary)?.[1]
    : undefined;
  const notice = buildWorkNotice(raw.code, isWorkActionKind(raw.actionKind) ? raw.actionKind : undefined, deviceId);
  if (typeof raw.diagnosticId === "string" && /^[a-f0-9]{32}$/.test(raw.diagnosticId)) notice.diagnosticId = raw.diagnosticId;
  return notice;
}

export function buildWorkNotice(code: string, actionKind?: WorkActionKind, deviceId?: string): WorkNotice {
  const label = labels[actionKind ?? "unknown"];
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(code)) code = "failed";
  const notice = (summary: string, nextAction: WorkNotice["nextAction"] = "open_work"): WorkNotice =>
    ({ version: 1, code, summary, actionKind, nextAction });
  switch (code) {
    case "approval_required": return notice(label + "需要审批，请核对操作详情。", "review");
    case "approval_expired": return notice(label + "的审批已过期，任务已暂停。", "review");
    case "permission_denied": return notice(label + "被权限拦截，任务已暂停。", "review");
    case "restricted_egress": return notice("受限任务尚未授权交给外部代理，已暂停。", "review");
    case "scope_violation": return notice("文件修改越界，任务已暂停，请核对改动。", "review");
    case "isolation_unavailable": return notice("无法确认执行环境已隔离，任务已暂停。");
    case "device_offline": {
      const safeDevice = deviceId && deviceId !== "any_online" && /^[a-zA-Z0-9._-]{1,24}$/.test(deviceId) ? deviceId : null;
      return notice(safeDevice ? `等待设备「${safeDevice}」上线后将自动继续。` : "执行设备已离线，设备上线后将自动继续。");
    }
    case "background_paused": return notice("后台执行已暂停，恢复后可继续任务。");
    case "exhausted_steps": return notice("已达到本轮操作步数上限，进度已保存，可恢复继续。", "resume");
    case "output_truncated": return notice("输出达到长度上限，任务已暂停，可恢复继续。", "resume");
    case "browser_handoff": return notice("浏览器已交由用户接管，处理后可恢复任务。", "resume");
    case "acp_idle_stall":
      return notice("外部代理长时间无输出（可能正在生成大文件或上游卡顿），已暂停并保留进度，可直接恢复。", "resume");
    case "acp_execution_timeout": case "execution_timeout": case "timeout":
      return notice("任务执行超时，请先核对已完成的操作。");
    case "unknown": return notice("操作结果未知，请先核实外部结果，避免重复执行。", "review");
    case "no_change": return notice("本次执行未产生有效改动，请核对任务。", "review");
    case "needs_human": return notice("任务已暂停，请查看详情并确认下一步。", "review");
    case "clarification_required": return notice("任务需要你补充信息，已暂停等待回复。");
    case "resume_failed": return notice("任务恢复失败，请核对执行条件后再继续。");
    case "acp_permission_bridge_error": return notice("权限请求处理失败，请打开任务查看详情。", "review");
    case "acp_refusal": return notice("执行代理拒绝了本次请求，任务未完成。");
    case "acp_shutdown": case "acp_provider_cancelled": case "execution_interrupted":
      return notice("任务执行中断，请核对进度后再继续。");
    case "process_restart":
      return notice("后端进程重启导致任务暂停，请核对进度后再继续。", "resume");
    default: return notice("任务执行失败，请打开任务查看详情。");
  }
}

// Old pending deliveries may contain arbitrary argv, paths or multi-line errors. Never echo a substring.
export function sanitizePauseSummary(text?: string): string {
  const raw = text ?? "";
  if (/审批.*(?:过期|失效)/s.test(raw)) return buildWorkNotice("approval_expired").summary;
  if (/权限.*(?:拒绝|拦截)/s.test(raw)) return buildWorkNotice("permission_denied").summary;
  if (/结果未知|核实外部结果/.test(raw)) return buildWorkNotice("unknown").summary;
  if (/后端进程重启|进程重启/.test(raw)) return buildWorkNotice("process_restart").summary;
  if (/acp_idle_stall|连续.*无响应|长时间无输出/i.test(raw)) return buildWorkNotice("acp_idle_stall").summary;
  if (/超时|timed out/i.test(raw)) return buildWorkNotice("execution_timeout").summary;
  return buildWorkNotice("needs_human").summary;
}
