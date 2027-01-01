# D007: ACP 弹性自愈、表单提问（Elicitation）与 MCP 风险注解边界

> 涉及：`assistant/src/agent/contracts/acp.ts`、`assistant/src/agent/policy/acp_registry.ts`、`assistant/src/agent/orchestration/executors/{acp_client,acp_executor,acp_resilience}.ts`、`assistant/src/agent/execution/{approval_coordinator,execution_boundary}.ts`、`assistant/tests/arch_guard.test.ts` | 状态：生效（2027-01-01）

## 决定
- 延续 [D003](./D003-acp-boundaries-and-stall.md)：`supportsFormElicitation`、`detectPoisonedModelTable`、`earlyUsageBeforeToolCall` 全部集中声明在 `policy/acp_registry.ts`，`arch_guard.test.ts` 同步将 `acp_executor.ts` 与 `acp_resilience.ts` 纳入禁止散写预设字面量守卫。
- 入站 `elicitation/create` 在无处理器、Schema 非法或回调异常时一律回 `{ action: "decline" }`，绝不回 JSON-RPC `-32601`；等待人工回答期间暂停 `softStallMs`/`hardStallMs`/`timeoutMs` 计时。
- 模型表毒化自愈最多自动重试 1 次，且仅在无挂起审批、未取消、**无已执行副作用工具**时触发，重建进程期间原地过户同一 `worktree` 所有权。
- 识别 MCP 工具注解 `destructiveHint` / `readOnlyHint` 并扩充高置信凭据路径；凡 `destructiveHint: true`、删除类、硬红线或敏感路径均标 `riskLevel: "destructive"`，禁止自动放行、禁用 `canRemember` 与 `allowSimilar`。

## 为什么不换回旧方案
- **不对 `elicitation/create` 返回 `-32601`**：`agy` 会将 RPC 报错视为致命中断直接中止整轮，而非优雅跳过提问。
- **不在已产生副作用后重试毒化进程**：会引发写文件/发命令重复执行；不移交 `worktree` 所有权则会误删进行中的工作树。
- **不放过 `destructiveHint: true` 或 `.npmrc`/OAuth 凭据文件**：会允许外部 MCP 工具借只读/同名逃逸自动执行破坏性或窃密操作。

## 什么时候可以改
上游 ACP 协议统一标准化错误码、模型表握手与破坏性注解约束，且所有受支持代理均通过实机探针验证后，再评估收敛特化开关。
