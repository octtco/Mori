# D004: 自进化 `apply_blocked` 持久化与三态 `MERGE_HEAD`

> 涉及：`assistant/src/agent/orchestration/{self_evolution_service,evolution_git}.ts`、`assistant/src/agent/server/routes/{approvals,evolution}.ts` | 状态：生效（2026-12-31，commits `b022ec2` / `3e76d42` / `fe7c914`）

## 决定
- 自进化提案审批后若应用门禁失败，统一持久化 `status = "apply_blocked"` 并写审计事件；用户处理完工作区现场后走同一 `applyApprovedProposal` 安全重试路径。
- 检查 `MERGE_HEAD` 严格区分 `present`、`absent`、`error` 三态；git 查询出错时直接 fail-closed 阻断，仅当 `MERGE_HEAD` 匹配本次提交时才执行合并清理。

## 为什么不换回旧方案
- **不直接退回 `draft`/`rejected` 或抛错不落盘**：会丢失已审批状态，导致前后端脱节、无法安全重试。
- **不用布尔 `hasMergeHead()` 把命令报错当 `false`**：`.git` 异常时会被误判为“无合并冲突”，引发误合并或误清用户现场。

## 什么时候可以改
自进化改为完全脱离宿主工作树的远程 PR/分支合并流程时。
