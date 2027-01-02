# D012：后台任务本机时间锚点与 `local_exec` macOS Seatbelt 沙箱基线

- **日期**：2027-01-02
- **状态**：已落地并验收

## 决定

1. **只向后台任务 user 提示词与 `calendar_list_events` 返回值注入本机时间锚点**：通过 `model_wire/time.ts` 的 `getLocalTimeAnchor` / `formatLocalTimeAnchor`，在 `work_sessions.ts` 的当次 user 任务消息（`当前本机时间：...`）与 `macos_pim.ts` 的 `calendar_list_events` 输出（`nowIso` / `today` / `weekday` / `timeZone`）提供完整日期、星期与时区；静态 System Prompt 前缀保持零动态时间（遵守 D001/D002）。
2. **`local_exec` Seatbelt 最小可行隔离规则**：在 `tools/local_exec.ts` 的 `(deny default)` profile 中保留强隔离（禁 `process-fork`、禁网、禁读 `$HOME`/`/Users`/`/etc/passwd`、仅允许写临时 `ROOT` 与 `/dev/null`），仅补齐三项 macOS 反直觉硬依赖：
   - `(allow file-read-data (literal "/"))`：现代 macOS `dyld`/`libSystem` 启动刚需，缺失会导致 `sandbox-exec` 直接 `SIGABRT`（exit 134），使 `canSandbox()` 恒为 `false` 并全量误降级为 `host` 弹审批。
   - `(subpath "/private/var/db/timezone")`：`/private/etc/localtime` 为指向该目录的软链，缺失会导致沙箱内 `date`/`python3` 静默回退到 UTC（`+0000`）。
   - `(subpath "/Applications/Xcode.app/Contents/Developer")` + `darwin` 下 `python3` 优先直连 CLT/Xcode 二进制：绕开依赖 `process-fork` 的 `/usr/bin/python3` `xcrun` shim。

## 为什么不换回旧方案

- 把时间放进 System Prompt 会每分钟击穿 Prompt Cache；只改 `date` 白名单会掩盖 `sandbox-exec` 失效，导致所有其他安全沙箱脚本继续误退化到 `host` 弹审批；为了跑 `/usr/bin/python3` 而放开 `process-fork` 会显著扩大沙箱攻击面。

## 什么时候可以改

- 仅当 Apple 废弃 `sandbox-exec` 并切换到新的受管容器/虚拟机隔离实现，且保持同等级别的零网络、禁写宿主与单测门禁验证时再替换。
