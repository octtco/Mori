---
trigger: model_decision
description: 修改 ACP 执行器、自进化流水线、SQL 查询过滤或权限鉴权时加载。
---

# ACP、自进化与查询安全要点

- **ACP 能力集中声明**：新代理能力实测后记在 `agent/policy/acp_registry.ts`，不往策略文件里散写 `agentId` 硬编码；详见 `docs/ACP_ONBOARDING_STANDARD.md`。
- **前台与无人值守分层**：前台用户 `autonomous` 可走原仓高信任；后台 `evolution` 必须强制隔离（`requireVerifiedBoundary: true` + worktree），不继承高信任权限；`evolution_review` 仅认真实只读模式。
- **审批与失败态透明**：不确定安全的 Shell 操作优先透传 `ask` + `pause_and_release` 而非静默硬拒；自进化审批后失败持久化为 `apply_blocked`，区分 `MERGE_HEAD` 不存在与 git 报错。
- **SQL 先 `WHERE` 再 `LIMIT`**：状态/作用域过滤放进 SQL，去重和内部一致性逻辑不复用带截断 `LIMIT` 的列表查询；鉴权白名单默认 fail-closed。
- 相关取舍见 `generation/D003-acp-boundaries-and-stall.md`、`generation/D004-evolution-apply-blocked.md`。
