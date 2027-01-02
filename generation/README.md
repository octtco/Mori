# `generation/` 决策记录（后端与跨仓）

记录“为什么选 A 不选 B”与反直觉防坑原因，防止新对话把旧坑重新改回来。**改核心逻辑或准备重构看似多余的防护代码前，先扫一眼下表。**

> 纯 Apple 客户端决策见 `../personal-agent-apps/generation/README.md`。

| ID | 涉及范围 | 决策一句话 | 防范什么坑 |
| :--- | :--- | :--- | :--- |
| [D001](./D001-markdown-sot-and-hysteresis.md) | `cognition/`, `turn_loop.ts`, `db.ts` | 1C 纯 Markdown 记忆真源 + `20→60` 滞回窗口 | 双向同步冲突、滑窗每轮打穿 KV Cache |
| [D002](./D002-wire-exact-tool-replay.md) | `replay/tool_replay_store.ts`, `context_builder.ts`, `gateway.ts` | 本地侧车字节级工具回放 + 诚实回执 + 缓存分道 | `item_mutated` 缓存失配、模型误判空读 |
| [D003](./D003-acp-boundaries-and-stall.md) | `acp_*.ts`, `policy/acp_registry.ts`, `execution_policy.ts`, `work_notice.ts` | 前台高信任与自进化强隔离分离 + `420s/180s` stall | 无人值守越权、短超时误杀大文件写入 |
| [D004](./D004-evolution-apply-blocked.md) | `self_evolution_service.ts`, `evolution_git.ts`, `server/routes/{approvals,evolution}.ts` | 审批后失败持久化 `apply_blocked` + 三态 `MERGE_HEAD` | 丢失审批态、把 git 报错误判为无合并冲突 |
| [D005](./D005-relay-502-idle-timeout.md) | `server/server.ts`, `ops-huawei` Caddy | `Bun.serve` `idleTimeout: 120` 配 Caddy `keepalive 30s` | 空闲 10s 后反向代理复用断链触发 POST 502 |
| [D006](./D006-zero-cycle-dag-and-modular-architecture.md) | `agent/{contracts,model_wire,policy,server/routes}/`, `bootstrap/`, `tests/support/architecture/` | AST 三图零环 DAG + 窄依赖领域路由 + 分阶段组合根 | 循环依赖回流、路由遮蔽、巨型入口高扇出耦合 |
| [D007](./D007-acp-resilience-and-elicitation.md) | `policy/acp_registry.ts`, `orchestration/executors/acp_*.ts`, `execution/execution_boundary.ts` | 注册表声明式 ACP 弹性开关 + 表单提问降级 `decline` + MCP 破坏性注解硬拦 | `-32601` 炸断整轮、副作用重放、破坏性 MCP 误放行 |
| [D008](./D008-ui-table-sugar-unified-siu.md) | `cards/siu/{ui_table_sugar,inline-cards}.ts`, `cards/siu/prompt/guide.ts` | `ui` 表格简写单围栏编译进 SIU `<card>` + 无损回退原表 + 零静态提示词膨胀 | 双引擎分裂、后续交互卡 `range` 偏移、Prompt Cache 膨胀 |
| [D009](./D009-work-live-progress-and-identity.md) | `execution/work_{contracts,sessions}.ts`, `executors/acp_executor.ts`, `server/routes/work.ts` | 内置/ACP 后台任务统一上报实时代理进度 + `/api/work` 内存快照 + 先扫后截脱敏 | 后台盲等、WS 序号反序、重连丢进度、跨分片密钥泄漏 |
| [D010](./D010-evolution-readonly-diff-binding.md) | `orchestration/evolution_diff.ts`, `self_evolution_service.ts`, `routes/evolution.ts` | 自进化只读 Diff 接口锁定已验证提交 + 硬链接/引号路径/二进制与先脱敏围栏 | 所审非所合、恢复补丁禁区/二进制绕过、本地路径无法审查 |
| [D011](./D011-lorebook-and-persona-stage-gate.md) | `execution/{lorebook_*,persona_stage_*}.ts`, `orchestration/lorebook_service.ts`, `routes/lorebooks.ts` | 世界书按需注入 + 角色 3 级物理门禁 + 代码层 `+1`/轮次/`historyFloors` 围栏 | 9B 提前剧透/出戏代号、重置后旧对话重放晋级、`bound` 误变 `global` |
| [D012](./D012-work-time-anchor-and-seatbelt-sandbox.md) | `model_wire/time.ts`, `execution/work_sessions.ts`, `tools/{macos_pim,local_exec}.ts` | 后台任务/日历本机时间锚点 + Seatbelt 最小 `/` 与时区/直连 `python3` 规则 | 跨天日程触发 `date`、`sandbox-exec` SIGABRT 误降级 `host` 弹审批与 UTC 时区偏移 |

## 怎么记（保持轻量）

只在遇到**多方案取舍**或**踩坑后的反直觉修复**时，在当前目录新增 `D0XX-<topic>.md` 并补一行到上表，15 行左右即可：写清 **决定**、**为什么不换回旧方案**、**什么时候可以改**。旧决策过期时标 `状态：已替代 (D0YY)` 即可，不必删除。
