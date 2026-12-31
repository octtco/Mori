# Alcor（Personal Agent）— 最小黄金核功能地图

> 本地优先、单用户常驻、零第三方 npm 运行时依赖的个人伴侣与后台事务助理后端（Bun + SQLite + 不可自改 Kernel）。原生 Apple SwiftUI 客户端（macOS / iOS / watchOS）已拆分为独立仓库 `../personal-agent-apps`。

## 文档导航

| 文档 | 用途 |
| :--- | :--- |
| [docs/PROGRESS.md](docs/PROGRESS.md) | **项目进度总览**（当前阶段、已完成里程碑、验证基线与下一步计划） |
| [docs/ALCOR_DESIGN_SYSTEM.md](docs/ALCOR_DESIGN_SYSTEM.md) | **Alcor 双端设计规范**（Mac 59 + 61 拨盘 / iPhone 05 视觉、交互与动效标准） |
| [docs/DISCUSSION_BACKLOG.md](docs/DISCUSSION_BACKLOG.md) | **架构待办与讨论清单**（最小黄金核暂退模块与未拍板演进方向） |
| [docs/ENGINEERING_RETROSPECTIVE.md](docs/ENGINEERING_RETROSPECTIVE.md) | **全仓工程复盘与 10 条铁律**（防再犯底线） |
| [docs/WORKER_ORCHESTRATION_PROPOSAL.md](docs/WORKER_ORCHESTRATION_PROPOSAL.md) | **外部 Coding Agent 编排方案**（Backlog #14 专项草案） |
| [DESIGN.md](DESIGN.md) | **物理冻结采集管线说明**（`pipeline/`、Watch 与 HealthKit 脱敏链路） |
| [docs/archive/README.md](docs/archive/README.md) | **历史文档归档**（早期 v0.2 / v5.4 架构、圆桌纪要与旧版 UI 规范） |

---

## 1. 快速启动与一键验证

```bash
# 启动本地后端（默认监听 http://127.0.0.1:3789；支持 --port / --data-dir / --provider=auto|openai|mock）
cd assistant && bun run start

# 开发热重载 / 手动一致性热备
cd assistant && bun run dev
cd assistant && bun run backup

# 一键全量确定性门禁（tsc + 轻量 lint + 全量 bun test 含 arch_guard 契约守卫）
cd assistant && bun run verify

# 如需同时跨仓编译兄弟前端目录 personal-agent-apps：
cd assistant && ALCOR_APPS_DIR=../personal-agent-apps bun run scripts/verify.ts --only=swift

# 冻结区 Python 音频/脱敏管线回归测试
.venv/bin/pytest -q
```

- **独立前端仓库**：Apple 客户端位于同级目录 `../personal-agent-apps`（根目录直接包含 `PersonalAgentCapture.xcodeproj`、`project.yml`、`CompanionKit/`、`MacApp/`、`CompanionApp/`、`WatchApp/`，通过 `./scripts/verify.sh` 一键验证 macOS & iOS 编译）。
- **前后端契约守卫**：后端 [contracts/wire_contract_v1.json](contracts/wire_contract_v1.json) 固化核心 DTO 与 WebSocket 事件契约；当本机存在 `../personal-agent-apps`（或设置 `ALCOR_APPS_DIR`）时，`arch_guard.test.ts` 会自动额外做 TS ↔ Swift 双向实时校验。
- **常用环境变量**：`ASSISTANT_DATA_DIR`（默认 `data/assistant`）、`ASSISTANT_HOST`（默认 `127.0.0.1`）、`ASSISTANT_PORT`（默认 `3789`）、`ASSISTANT_PROVIDER`（`auto` / `openai` / `mock`）、`ASSISTANT_API_TOKEN`（可选 Bearer 鉴权）、`ASSISTANT_DAILY_BUDGET_USD`（默认 `5.0`）、`ASSISTANT_RESEARCH_BUDGET_USD`（默认 `0.20`）。模型 API Key 存放在 macOS Keychain（`CredentialBroker`），不在日志或状态接口中回传明文。

---

## 2. 目录与核心入口

```text
assistant/src/
├── main.ts                 # 极薄装配入口与 CLI 启动
├── types.ts                # 核心线协议契约（由 tests/arch_guard.test.ts 与 Swift BackendModels 双向守卫）
├── kernel/                 # 【不可自改底座 · 严格 4 文件，单向依赖 kernel ← agent】
│   ├── db.ts               # 6 表 bun:sqlite（001_core.sql）+ VACUUM INTO 热备/安全恢复 + 旧库冷备迁移
│   ├── gateway.ts          # 多协议模型网关 + Prompt Cache 分车道 + 原子预算账本 + 出站密级矩阵
│   ├── tool_gateway.ts     # 工具注册表 + 权限策略 + 副作用状态机（含 unknown 核实）+ 密钥/SSRF 硬拦
│   └── cred_broker.ts      # macOS Keychain 凭证代理（security -i stdin 写入，不进 argv）
└── agent/                  # 【白盒可演化主体】
    ├── core/               # turn_loop / context_builder / tool_executor / rolling_context
    ├── identity/           # SOUL.md / STYLE.md / USER.md / AGENTS.md 磁盘真源、快照与审批提案
    ├── memory/             # FileMemory V1（本地 Markdown + corrections.md + Git 自动快照）
    ├── execution/          # Side Chats（支线旁聊与自动沉淀）+ Work Sessions（后台事务）
    ├── providers/          # 纯手搓 4 协议（openai / anthropic / chat_completions / mock）+ model_settings
    ├── tools/              # workspace（可逆沙箱工作区）/ web_tools / macos_pim（日历与提醒事项）
    ├── extensions/         # 4 个极薄扩展插槽定义（零空壳实现）
    └── server/             # 极简 HTTP + WebSocket 服务（仅服务唯一主力原生端）

contracts/
└── wire_contract_v1.json   # 前后端核心 DTO 与 WebSocket 事件契约快照
```

### 4 个极薄扩展插槽（`assistant/src/agent/extensions/types.ts`）
1. **`MemoryModule`**：独立可替换的认知记忆层（V1 默认实现 `FileMemory`，便于后续记忆研究与消融替换）。
2. **`ContextContributor`**：静态前缀之后的动态上下文追加点（预留接 `skills/` 等）。
3. **`LifecycleHooks`**：`onTurnCompleted` / `onIdle` 生命周期钩子（预留接唤醒、动态、反馈归因等）。
4. **`TaskExecutor`**：后台 `WorkSession` 执行后端插槽（内置 `RuntimeTaskExecutor`，预留接入外部 Coding Agent 如 `codex app-server`）。

---

## 3. 本地数据位置（默认 `data/assistant/`）

| 路径 | 职责与说明 |
| :--- | :--- |
| `assistant.sqlite` | 极薄 6 表运行态库：`sessions`、`messages`、`side_chats`、`approvals_executions`、`budget_ledger`、`turn_traces` |
| `state.json` | 轻量系统键值状态、工具权限规则与迁移记录（损坏时自动备份保留，不静默放宽权限） |
| `identity/*.md` | `SOUL.md`、`STYLE.md`、`USER.md`、`AGENTS.md` 及历史快照真源 |
| `memory/` | `FileMemory` 独立仓库：`memories.md`、`corrections.md` 与本地 Git 快照历史（隐私清除同步清理 Git 历史） |
| `work_artifacts/index.json` | 后台 `WorkSession` 版本化文本产出索引 |
| `workspace/` & `workspace_snapshots/` | 助理受限工作区及写前可逆快照 |
| `backups/` & `migration_archive/` | 轮转热备（`VACUUM INTO`）；旧多表库迁移冷备单独永久保留在 `migration_archive/`，不参与轮转淘汰 |
| `day0_baseline/` | 评测基线数据保留目录 |

> 恢复旧 SQLite 备份时会自动停止在途任务、先备份当前库再切换，并进入 `restore_paused` 安全暂停态，核实外部副作用与文件状态后在 Hub 解除暂停。

---

## 4. 物理冻结区（原地保留，不随主线重构改动）

- `pipeline/` & `tests/`：Python 音频/转写/生理对齐与脱敏管线（详见 [DESIGN.md](DESIGN.md)，回归命令 `.venv/bin/pytest -q`）。
- `apps/WatchApp/`：Apple Watch 分段录音与打点采集端。
- `apps/CompanionApp/`：iOS 采集与 HealthKit 同步端（与 `CompanionKit` 保持编译兼容，不改源码）。

---

## 5. 架构守卫与演进待办

- **永久工程门禁**：依赖方向（`kernel ← agent`）、0 第三方 npm 运行时依赖、6 表上限、TS↔Swift DTO 与 WebSocket 事件契约全部固化在 [assistant/tests/arch_guard.test.ts](assistant/tests/arch_guard.test.ts) 与 `bun run verify`。
- **暂退待办与后续演进**：本轮从主干撤出的进阶模块（`MCP`、`Skills`、`Spaces`、`Moments`、唤醒、`Fast Path`、`Telegram`、`Multi-Bot`、`Telemetry`、`life_log_query`、外部 Coding Agent 编排）均登记在 [docs/DISCUSSION_BACKLOG.md](docs/DISCUSSION_BACKLOG.md)，完整历史代码可通过 Git 标签 `pre-refactor-baseline` 随时查阅。
