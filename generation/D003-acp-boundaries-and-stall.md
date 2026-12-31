# D003: ACP 执行分层边界与 `420s/180s` 空闲超时

> 涉及：`assistant/src/agent/policy/acp_registry.ts`、`assistant/src/agent/orchestration/executors/acp_*.ts`、`assistant/src/agent/execution/{execution_policy,execution_boundary,acp_action,work_notice}.ts` | 状态：生效（2026-12-31，commits `34c6b45` / `09c890c`）

## 决定
- 代理能力经实机探测后集中声明在 `policy/acp_registry.ts`（`orchestration/executors/acp_registry.ts` 保留兼容转导出）；前台用户 `autonomous` 无显式 `deny/ask` 时原仓高信任执行，无人值守 `evolution` 强制 `requireVerifiedBoundary: true` + worktree，`evolution_review` 仅认真实只读模式。
- `acp_action.ts` 做结构化只读 Shell 判定，只对真实路径操作数查敏感路径，不确定操作透传 `ask` + `pause_and_release`。
- `acp_client.ts` 导出单一默认超时真源 `DEFAULT_ACP_HARD_STALL_SEC = 420`、`DEFAULT_ACP_SOFT_STALL_SEC = 180`，并在 `work_notice.ts` 区分可恢复的 `acp_idle_stall` 与超时失败。

## 为什么不换回旧方案
- **不对前台任务一刀切强加 worktree/严审**：会频繁卡死在审批黑洞，日常开发没法用。
- **不让 `evolution` 继承全局 `autonomous`**：无人值守可能越界改主仓或 `kernel/`。
- **不用 60–90s 短 stall 超时或全文正则拦敏感路径**：长推理/大文件写入会被误杀，搜索正则/脚本正文会被误判为 `sensitive_path`。

## 什么时候可以改
上游 ACP 协议普遍支持工具写入期间细粒度心跳时，可适当下调默认 stall 阈值。
