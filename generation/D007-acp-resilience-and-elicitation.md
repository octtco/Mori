# D007: ACP 弹性自愈、表单提问（Elicitation）与 MCP 风险注解边界

> 涉及：`assistant/src/agent/contracts/acp.ts`、`assistant/src/agent/policy/acp_registry.ts`、`assistant/src/agent/orchestration/executors/{acp_client,acp_executor,acp_resilience}.ts`、`assistant/src/agent/execution/{approval_coordinator,execution_boundary}.ts`、`assistant/tests/arch_guard.test.ts` | 状态：生效（2027-01-01）

## 决定
- 延续 [D003](./D003-acp-boundaries-and-stall.md)：`supportsFormElicitation`、`detectPoisonedModelTable`、`earlyUsageBeforeToolCall` 全部集中声明在 `policy/acp_registry.ts`，`arch_guard.test.ts` 同步将 `acp_executor.ts` 与 `acp_resilience.ts` 纳入禁止散写预设字面量守卫。
- 入站 `elicitation/create` 在无处理器、Schema 非法、无人值守 `evolution`/`evolution_review` 任务或回调异常时一律回 `{ action: "decline" }`，绝不回 JSON-RPC `-32601`；表单题数/选项设上限并脱敏，必填与合法选项在审批事务提交前经 `execution/elicitation_answer.ts` 严格校验（非法回 400 保持 pending），`elicitation_response` 诊断帧仅记 `action`/`fieldCount` 不落明文 `content`，拒绝续聊说明亦与 `public` 审计备注隔离。
- 模型表毒化自愈最多自动重试 1 次，且仅在尚未发生任何权限交互、表单提问或工具调用时触发；重建期间过户同一 `worktree` 所有权并在失权/中止时显式清理托管工作树。
- 外部 MCP 注解**只升不降**：仅允许 `destructiveHint: true` 将风险抬升为 `destructive`（禁自动放行、禁 `canRemember`/`allowSimilar`），严禁从 `annotations`/`rawInput._meta`/`rawOutput._meta` 读取 `readOnlyHint` 将未知工具降级为 `read` 或 `sideEffect: false`；非 Shell 工具的嵌入式命令仅做危险拦截不授予只读 Shell 权限。

## 为什么不换回旧方案
- **不对 `elicitation/create` 返回 `-32601`**：`agy` 会将 RPC 报错视为致命中断直接中止整轮，而非优雅跳过提问。
- **不在已产生副作用后重试毒化进程**：会引发写文件/发命令重复执行；不移交 `worktree` 所有权则会误删进行中的工作树。
- **不放过 `destructiveHint: true` 或 `.npmrc`/OAuth 凭据文件**：会允许外部 MCP 工具借只读/同名逃逸自动执行破坏性或窃密操作。

## 什么时候可以改
上游 ACP 协议统一标准化错误码、模型表握手与破坏性注解约束，且所有受支持代理均通过实机探针验证后，再评估收敛特化开关。
