# Alcor 后端工程与架构代码规范

> 目标：守住「零环分层 DAG、薄路由、分阶段启动、零运行期三方依赖、零僵尸代码」的长期演进底线。所有能由机器拦截的规则已编入 `assistant/tests/arch_guard.test.ts` 与 `bun run verify`，本文档明确人与 Agent 新增代码时的归位与风格约定。
>
> Apple 客户端配套规范见兄弟仓 `../personal-agent-apps/docs/CODING_STANDARDS.md`；架构取舍历史见 [generation/README.md](../generation/README.md)。

---

## 1. 不可妥协的架构红线（自动化门禁已锁死）

1. **内核单向边界（`kernel ← agent`）**：`assistant/src/kernel/` 严格固定为 5 个核心文件（`cred_broker.ts`、`db.ts`、`gateway.ts`、`process_control.ts`、`tool_gateway.ts`），严禁新增文件或反向依赖 `agent/`、`bootstrap/`、`main.ts`。
2. **严格零环分层 DAG**：运行期、顶层与全源码（含 `import("...").Type`）均须保持 **SCC = 0**，且遵守 [module_boundaries.ts](../assistant/tests/support/architecture/module_boundaries.ts) 中的依赖分层；**禁止向 `module_boundaries.ts` 重新加入豁免名单**。
3. **零运行期第三方依赖**：`assistant/src/` 与 `assistant/scripts/` 仅允许使用 Node/Bun 内置模块与仓内源码，禁止引入 npm 运行期包。
4. **全量文件归属**：`assistant/src/` 下每个源码文件必须有明确的架构模块归属（新增顶层目录前先在 `module_boundaries.ts` 显式分层登记，禁止散落游离文件）。

---

## 2. 新代码放哪里（目录落位决策表）

新增功能时先决定模块职责，**不要顺手塞进就近的大文件**：

| 代码性质 | 正确位置 | 严禁做法 |
| --- | --- | --- |
| 跨层共享接口、事件/审批/执行契约（纯类型或常量） | `src/agent/contracts/` | 在 `orchestration/` 定义类型再让 `execution/` 反向导入 |
| 协议线格式（时间、工具调用、消息信封、Token 估算） | `src/agent/model_wire/` | 放进 `providers/` 或 `core/` 导致双向依赖 |
| 外部执行器能力声明与策略注册表 | `src/agent/policy/` | 在 `execution_policy.ts` / `execution_boundary.ts` 里硬编码 `agentId` |
| 模型厂商适配、重试、SSE、槽位注册 | `src/agent/providers/` | 导入 `core/`、`execution/` 或 `orchestration/` |
| 链路追踪、脱敏、归档、诊断查询 | `src/agent/observability/` | 导入 `core/`、`execution/` 或 `orchestration/` |
| 跨轮 Wire-Exact 工具回放存储 | `src/agent/replay/` | 绕过回放存储私自改写历史消息 |
| 长期认知（MarkdownVault、检索、约束解析） | `src/agent/cognition/` | 绕过 `MarkdownVault` 直接手写记忆文件 |
| 对话主循环、上下文构建、分段压缩、权限策略 | `src/agent/core/` | 直接依赖 `orchestration/` 或 HTTP 层 |
| 领域执行逻辑（Work、SideChat、Persona、Routines、审批） | `src/agent/execution/` | 依赖 `orchestration/`、`server/` 或 `main.ts` |
| 后台编排（Dreaming、Self-Evolution、ACP 执行器、设备节点） | `src/agent/orchestration/` | 依赖 `server/` 或 `main.ts` |
| HTTP 通用原语（参数解析、错误处理、追踪、恢复） | `src/agent/server/http/` | 在具体域路由里重复写参数校验和错误响应 |
| REST 域路由表（按领域拆分，只拿窄 `Pick` 依赖） | `src/agent/server/routes/<domain>.ts` | 把新接口塞回 `routes.ts` 或直接透传完整 `ApiRouterDeps` |
| 启动装配与依赖接线（12 阶段组合根） | `src/bootstrap/<stage>.ts` | 把 `new XxxService(...)` 或工具注册堆回 `main.ts` |
| 纯计算/解析/格式化/校验/Git 与路径围栏子引擎 | 与所属服务同目录的独立无状态文件（如 `*_parser.ts`、`*_codec.ts`、`*_report.ts`） | 把几百行纯函数继续堆进已有状态机大文件 |

---

## 3. 文件体积与内聚警戒线

- **理想体积**：纯引擎 / 域路由 / 启动阶段文件保持 **100–400 行**。
- **预警线（800 行）**：单文件超过 800 行且混杂「状态编排 + 纯规则/解析/格式化/SQL Schema」时，新增逻辑前先抽无状态兄弟模块。
- **硬红线（1,200 行）**：**禁止新建超过 1,200 行的单文件**；对存量核心编排大文件（如 `work_sessions.ts`、`dreaming_service.ts`、`acp_executor.ts`、`trace_store.ts`），**只减不增**——新增规则、报表、解析器一律独立成文件。
- **薄入口守恒**：
  - `src/agent/server/routes.ts` 保持薄汇总入口（仅做依赖校验与 18 张域路由表装配，不写业务逻辑）。
  - `src/main.ts` 保持薄启动入口（仅串接 `src/bootstrap/*` 阶段与生命周期信号）。

---

## 4. 路由、启动与跨仓契约规范

### 4.1 HTTP 路由（`src/agent/server/`）
- 所有新接口必须通过 `server/http/router.ts` 的声明式路由注册（享受编译期路径参数类型推导与启动期重复/遮蔽路由检测）。
- 每个域路由文件必须通过显式窄接口（`Pick<ApiRouterDeps, ...>`）声明所需依赖，不拿多余服务引用。
- 敏感路径与鉴权默认 **fail-closed**；写接口注意校验输入边界、会话归属与隐私域隔离（未共享旁聊绝不泄漏给主聊、工作流或外部执行器）。

### 4.2 启动顺序与工具注册（`src/bootstrap/`）
- 增删工具、工具别名或上下文贡献者时，必须确认注册顺序意图并同步更新 [bootstrap_order.test.ts](../assistant/tests/bootstrap_order.test.ts) 快照，严禁破坏静态 System Prompt 前缀稳定性（D001/D002）。

### 4.3 跨仓契约对齐（TS ↔ Swift）
- 新增或修改核心 DTO 字段、WebSocket `RuntimeEvent` 事件类型或 REST 协议时，**同一轮必须同步**：
  1. 后端 `src/types.ts` 与 `contracts/wire_contract_v1.json`
  2. 前端 `../personal-agent-apps/CompanionKit/Core/Models/` 与 `API/WebSocket/`
  3. 跑通跨仓 `bun run verify`（确保 `arch_guard.test.ts` 的 TS ↔ Swift 契约检查和 `PersonalAgentMac` 联编全绿）。

---

## 5. 编码质量、安全与 Prompt Cache 底线

- **严禁空 `catch {}`**：吞异常必须有明确降级处理或说明注释（`bun run lint` 自动拦截裸空 catch）。
- **SQL 先过滤再截断**：状态、可见性与作用域条件写进 `WHERE`，再 `LIMIT`；内部去重与一致性校验禁止复用带截断 `LIMIT` 的 UI 列表查询。
- **LLM 调用必须显式车道（D002）**：除 `kernel/gateway.ts` 与 `side_chat_model.ts` 外，所有 `streamModel({ ... })` 调用必须带 `metadata.cacheLane` 或 `metadata.contextCompaction`（`arch_guard` 自动守卫）。
- **测试隔离（零副作用）**：单测严禁触碰真实 macOS Keychain、真实用户数据目录或外部网络；临时目录用 `os.tmpdir()` 并在 `finally` 清理。
- **测试命名避坑**：普通源码文件不要以 `*_spec.ts` 或 `*_test.ts` 结尾，否则 `bun test` 会将其误扫为测试文件（统一用 `*_parser.ts` / `*_contracts.ts`）。

---

## 6. 反死代码与清洁卫生规范

1. **最小导出原则**：只被当前文件使用的辅助函数、常量和中间类型**不要加 `export`**；只有确有跨文件调用方（或作为明确对外契约）才导出。
2. **禁止留置永久兼容转发壳**：重构搬迁符号时，若临时保留了 `export { ... } from "..."` 或 1 行兼容转接文件，应在**同一重构分支或紧随其后的清理提交**中把引用方迁到新路径并删掉转接壳，避免堆积僵尸门面。
3. **删除功能要端到端清干净**：下线或替换某个能力时，同步清理对应 `routes/` 处理器、Service 方法、`types.ts` 孤立类型、前端 `AssistantAPI` / `CompanionStore` 调用及废弃测试夹具，不留「以后可能有用」的 0 调用代码。
4. **定期无用符号体检**：大改动后建议加跑一次严格无用检查：
   ```bash
   ~/.cache/personal-agent-typecheck/node_modules/.bin/tsc \
     -p assistant/tsconfig.json --noEmit --noUnusedLocals --noUnusedParameters \
     --typeRoots ~/.cache/personal-agent-typecheck/node_modules/@types --types bun
   ```

---

## 7. 架构决策沉淀与提交前自检（Definition of Done）

- **何时写 `generation/D0XX-*.md`**：仅在拍板多方案架构取舍或落地反直觉防回归约束时，用 ~15 行记明「决定 / 为什么不换回旧方案 / 什么时候可以改」，并登记到 [generation/README.md](../generation/README.md)（普通功能改动不记）。
- **合入/推送前必过门禁**：
  ```bash
  cd assistant && bun run verify   # tsc + lint + 全量单测（含零环 DAG、契约、D002/D003/D005、文档完整性）+ Swift Mac 联编
  ```
