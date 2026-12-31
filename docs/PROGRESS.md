# Alcor（Personal Agent）— 项目进度文档

> **最后更新**：2026-12-18  
> **当时分支**：iPhone 05 重构分支（自 `refactor/backend-v1` @ `cfd382f` 切出；前置签名解耦已提交 `e4ae9db`，Phase A 检查点已提交 `9825547`；`origin/refactor/backend-v1` @ `cfd382f` / `81fd0e1` 保持完整）\
> **当前阶段**：**Phase B 动态思考能力档位（`ReasoningCapability`）+ 原型双层天空胶囊波形 + Bark 防呆与 502 保活修复收口 → 进入真机日常试用期**  
> **配套活跃文档**：[项目入口 README](../README.md) · [Alcor 双端设计规范](./ALCOR_DESIGN_SYSTEM.md) · [架构改造与待讨论总清单](./DISCUSSION_BACKLOG.md) · [全仓工程复盘与 10 条铁律](./ENGINEERING_RETROSPECTIVE.md) · [外部 Coding Agent 编排方案](./WORKER_ORCHESTRATION_PROPOSAL.md) · [采集管线设计（冻结）](../DESIGN.md) · [历史文档归档索引](./archive/README.md)

---

## 一、项目各层现状明细

### 1. 后端底座与核心能力（`assistant/src/`，52 个 TS 文件 / 22,580 行 / 0 第三方 npm 运行时依赖；测试套 `assistant/tests/` 40 个文件 / 14,995 行）

| 子模块 | 源码位置 | 当前状态 | 已实现内容与边界说明 |
| :--- | :--- | :--- | :--- |
| **不可自改 Kernel（严格 5 文件）** | `assistant/src/kernel/`（`db.ts`、`gateway.ts`、`tool_gateway.ts`、`cred_broker.ts`、`process_control.ts`） | ✅ 已稳固 | 3 份增量 SQLite 迁移（`001_core.sql` → `002_phase1a_runtime.sql` → `003_phase15_objects_rail.sql`，严格 12 张运行时真源表 + 2 张可重建派生索引表 + `cognitive_fts`）、`VACUUM INTO` 一致性热备与升级前自动备份、进程组强杀与 Git Worktree 隔离、四协议模型网关与 Prompt Cache 分车道、原子预算预留（含 `pending_settlement` 硬上限扣占）、工具权限策略与预 I/O 原子 `claimExecutionForDispatch` 副作用状态机、macOS Keychain 凭证代理、多设备稳定副本身份与 HLC 混合逻辑时钟。 |
| **L1 认知与长期记忆（1C MarkdownVault）** | `assistant/src/agent/cognition/`（`markdown_vault.ts`、`cognitive_index.ts`、`constraint_resolver.ts`、`feedback_ledger.ts`、`rule_tools.ts`）+ `assistant/src/agent/memory/vault_memory_adapter.ts` | ✅ 已稳固 | 唯一可写真源 `MarkdownVault`（规则 / Wiki 实体页 / 笔记 / 候选 / 技能，5 版本快照、`If-Match` 冲突保护、`revocations.jsonl` 独立墓碑防复生）；`CognitiveIndex` 单向派生索引（支持 2-gram 中文消息检索、`domain` SQL 下推 + 翻页防挤出、活跃实体目录 `[ACTIVE WIKI DIRECTORY]` 与滑出窗口历史召回）；`VaultMemoryModule` 统一接管旧 `FileMemory`（首次启动无损迁移，旧文件只读保留）并提供统一 `memory_search`；分层规则裁决与产物版本反馈账本（严格锚定原始 `attemptId/version`）。 |
| **L2 主对话与上下文引擎（3A 滞回窗口）** | `assistant/src/agent/core/`（`turn_loop.ts`、`context_builder.ts`、`tool_executor.ts`、`rolling_context.ts`、`chat_controls.ts`） | ✅ 已稳固 | 统一 Companion 入口 + Worker 后台执行、3A `20→60` 纯追加滞回窗口（前移先于动态上下文组装，自动衔接滑出历史索引并入队 `pre_compaction_flush`）、每轮可控模型与全 7 档思考深度（`chat_controls.ts` 支持 `off/minimal/low/medium/high/xhigh/max`；`turn_loop.ts` 升级 HTTP 400 `isReasoningRejection` 覆盖中转 `level "..." not supported / valid levels` 并自动执行渐进降级 `max → xhigh → high → omit`、`minimal → low → omit`、`off → omit`；默认 `maxOutputTokens=4096`，压缩与汇报统一拦截 `finishReason` 截断并确定性兜底）、软覆盖编辑重发（`supersede` 联动失效派生事实）、插话转向（`steer`）、网页搜索前用户原话独立入队学习且严格隔离网页内容与不可信助手回复。 |
| **L3 编排、学习、恢复与 ACP 多执行器** | `assistant/src/agent/orchestration/`（`companion_orchestrator.ts`、`learning_worker.ts`、`recovery_watchdog.ts`、`forget_and_backup.ts`、`multi_device_sync.ts`、`object_registry.ts`、`executors/acp_*.ts`、`executor_router.ts`） | ✅ 已稳固 | 0ms 控制快路径严格拆分「暂停止血（`停一下 / 先别发 / 暂停一下`）」与「终态取消（`取消`）」及系统确定性编号消歧；全异步 LLM JSON 提案驱动 `LearningWorker`（零正则门禁、5 秒防抖合批、目标消息 8,000 字完整覆盖与超长分段聚合、确定性安全闸门）；`RecoveryWatchdog`（含审批过期回调解除 ACP 阻塞）；T5 全链路遗忘清洗（含 Swift UI 删除路由）与 T6 SHA-256 清单快照备份/恢复（含 `state.json`、`routines.json`、`identity/`、`memory/`、`work_artifacts/` 与内存自动重载）；统一 **ACP v1** 编排（原生接通 `agy acp` 1.5.32 并预留 `claude_code / codex / opencode / custom`，支持 Worktree 隔离、实时权限审批卡、Bark 推送、运行中 `steer`、会话续跑复用与进程组强杀）；新增 **ACP 智能权限策略与实时执行追踪**（`acp_executor.ts` + `acp_permission_policy.test.ts`：Shell 词法级只读安全命令自动放行、敏感文本脱敏预览、按 `workSessionId` 作用域生效的 `allowSimilar`「本次任务放行同类」、以及将 ACP 执行步骤/参数/结果实时持久化至 SQLite `tool_executions`）；多设备离线双向同步预留层与稳定对象注册表。 |
| **旁聊、后台事务、定时任务与通知** | `assistant/src/agent/execution/`（`side_chats.ts`、`work_sessions.ts`、`routines.ts`、`notifications.ts`） | ✅ 已稳固 | 旁聊严格可见性隔离（未共享内容绝不泄漏主聊）、锚点原文注入与 AI 自动摘要带回；后台 `WorkSession` 任务派发与控制（彻底移除自然语言澄清正则自动恢复，改为 Companion 语义判断 + `update` 默认保留未答问题 + UI 按钮直达；移除自由文本候选正则升级，仅复用任务内已确认记录；`work_sessions.ts` 支持按时间序读取 `tool_executions` 实时执行明细与 `allowSimilar` / `optionId` 决策回传）；文件化可审计 `RoutineManager`（支持恢复重载）；Bark 推送（监听 `inbox.updated` 覆盖 ACP 权限审批、严格遵守 V04 固定脱敏文案、安静时段、冷却限频与 `personalagent://` 深链；`notifications.ts` 新增完整 Bark URL 自动提取短 `Device Key`、拦截 64 位十六进制 APNs `Device Token` 误填及脱敏回传 HTTP 400 真实诊断提示）。 |
| **内置工具集与 REST/WS 接口** | `assistant/src/agent/tools/`（`workspace.ts`、`conversation_history.ts`、`macos_pim.ts`、`web_tools.ts`、`browser_tools.ts`、`ego_script.ts`、`spill_read.ts`、`runtime_inspect.ts`）+ `assistant/src/agent/server/` | ✅ 已稳固 | 可逆沙箱工作区（规范化路径后大小写不敏感严格判定 `private/` 受限隔离）；新增只读同会话 `conversation_history`（`search / read / recent_drafts`）；本机日历/提醒；联网搜索与蒸馏；可插拔 `EgoLiteBrowserAdapter`；80KB+ 大输出无损落盘 `spill_read`；全量 REST API（含 `routes.ts` 升级 `GET /api/work/:id` 时间序返回实时执行追踪与 `allowSimilar` 审批参数、`server.ts` 配置 `Bun.serve` `idleTimeout: 120` 配合 `ops-huawei` Caddy `keepalive 30s` 根治长空闲复用死连接 HTTP 502）与带 `eventSeq` 重放的 WebSocket 实时事件流。 |
| **多协议模型与扩展插槽** | `assistant/src/agent/providers/`（含 `reasoning_capability.ts`、`model_settings.ts`、`openai.ts`、`anthropic.ts`、`chat_completions.ts`）、`assistant/src/agent/extensions/types.ts` | ✅ 已稳固 | 4 协议手写适配（OpenAI Responses / Anthropic / Chat Completions / Mock）与三槽位独立配置；新增 **`reasoning_capability.ts` 动态思考能力推断引擎**（`off/minimal/low/medium/high/xhigh/max` 7 档超集，覆盖 `o1/o3/o4`/`Gemini 3-4`/`pro` 无 `off`、`gpt-5`/`codex`/`gpt-6`、Claude 固定预算与自适应、DeepSeek 开关与非推理模型，支持 `reasoningSupportedEfforts` 自定义覆写/清除、最近档位自动钳制与三协议全 7 档/`max` 透传，配套 `reasoning_capability.test.ts`）；完整保留 `MemoryModule`、`ContextContributor`、`LifecycleHooks`、`TaskExecutor`、`SyncTransportAdapter`、`TopicBoostSlot` 扩展预留位。 |

---

### 2. macOS 原生客户端（`apps/MacApp/` 11 文件 / 5,991 行 + 共享 `apps/CompanionKit/` 39 文件 / 32,618 行，含 `iOS/` 13 文件）

**状态：✅ Mac 59 + 61 版星轨跃下拨盘 UI + V1.3 后端对齐（1C Vault 冲突解决、对象固定、`If-Match`、ACP 外部执行器配置与「本次任务放行同类」、截断回复续写提示）+ 与 iOS 共享动态思考能力（`AlcorReasoningCapability` / 原生英文档位）、全还原 `AlcorThinking` 与 `AlcorSkyWavePalette` 双层天空胶囊波形（`AlcorDepthWave` / `AlcorRuler` / `AlcorModelsDialStage`），0 error 编译通过。**

| 区域 / 页面 | 核心文件 | 当前实现状态 |
| :--- | :--- | :--- |
| **品牌、动效与三栏框架** | `CompanionKit/Design/Alcor/{AlcorStyle,AlcorMark,AlcorMotion,AlcorReminder,AlcorShared}.swift`、`AlcorMacShell.swift`、`AlcorMenu.swift` | ✅ 统一 `Alcor` 视觉体系（共享引擎已从 `MacApp/Shell/` 提炼至 `CompanionKit/Design/Alcor/`）、三断点响应式三栏框架、6 套主题色、全还原 `AlcorThinking`（3 模式）、`AlcorSkyWavePalette` 原型双层天空胶囊波形（2–7 档动态刻度、顶部居中原生英文读数、底部极简刻度点/胶囊与深墨色 Alcor）、平滑 `AlcorTabs` 复位滑动、减弱动态效果适配与全键盘快捷键支持。 |
| **主对话、审批卡与截断续写** | `DialogueStreamView.swift`、`AlcorConversation.swift`、`InlineApprovalCard.swift`、`SystemErrorNoticeView.swift`、`BackendModels.swift` | ✅ 动态 2–7 档思考深度拨盘（自动隐藏不支持思考模型、对无 `off` 模型提示说明）、两层聚焦阴影输入框、文件结果卡、无边框审批卡（含 ACP 权限审批、「本次任务放行同类」与「回复此任务」直达按钮）、`isTruncated` 截断提示与一键「继续生成」、错误克制行与隐藏滚动条。 |
| **旁聊、全局搜索、右栏与工作区** | `SideChatSheetView.swift`、`AlcorSearch.swift`、`AlcorReminder.swift`、`AlcorRecents.swift`、`AlcorWorkspace.swift`、`AlcorWorkInspector.swift` | ✅ 旁聊输入法保护与自动沉淀、全局多分组搜索、右栏持久固定（对接 `object_registry` + `rail_user_prefs` 跨重命名保活）、原地任务详情（含实时执行步骤与参数/结果明细）与 `paintRuler35` 双层天空提醒标尺。 |
| **文件、记忆、Vault 冲突与设置窗口** | `AlcorLibrary.swift`、`AlcorReader.swift`、`AlcorSettings.swift` | ✅ 档案/工作区/记忆中间栏原地编辑（含 `If-Match` 外部编辑冲突解决）、1C Vault 视图、7 大分类真实配置（含动态 2–7 档天空波形 `AlcorModelsDialStage`、`AlcorProviderEditor`「自动识别 / 自定义」7 档覆写 UI、外部 ACP 执行器预设/探针/模式/沙箱/Worktree 开关、自动学习开关、T6 清单快照备份/恢复、Bark 推送与工具权限矩阵）。 |

---

### 3. iOS 伴侣端与物理冻结采集链路（双端 Swift 总计 57 文件 / 40,075 行）

| 模块 | 目录 | 当前状态 | 说明 |
| :--- | :--- | :--- | :--- |
| **iOS 原生客户端（`iPhone 05`）** | `apps/CompanionApp/`（7 文件 / 1,466 行）+ `apps/CompanionKit/iOS/`（13 文件 / 16,682 行，共享 `CompanionKit/{Core,Design,Views}`） | ✅ `iPhone 05` 全套原生 SwiftUI 重构 + Phase B 动态思考能力 + 原型双层天空波形打磨 | 完成 `iPhone 05` 规范全套原生落地并解耦签名配置（`apps/Signing.xcconfig`、`Info.plist` 保留 `personalagent://` 深链）；Light/Dark 全自适应、全站隐藏滚动条、CoreGraphics 4× 全还原思考动效、按模型动态适配的 2–7 档原生英文 `paintRuler35` 双层天空胶囊波形与设置页自定义档位覆写，完整保留冻结的 Watch/HealthKit/Outbox 采集桥接卡，`PersonalAgentCompanion` 在 iOS Simulator 下实测 0 error / 0 warning `BUILD SUCCEEDED`。 |
| **Apple Watch 采集端** | `apps/WatchApp/` | 🧊 物理冻结 | 原地保留，未改动。 |
| **Python 音频/生理/脱敏管线** | `pipeline/`、`tests/` | 🧊 物理冻结 | 原地保留，未改动（详细设计见根目录 [DESIGN.md](../DESIGN.md)）。 |

**`apps/CompanionKit/iOS/`（13 个模块 / 16,682 行）与双端共享 Alcor 引擎明细**：

| 模块分组 | 核心源码文件（行数） | 已实现内容与打磨细节 |
| :--- | :--- | :--- |
| **壳层、路由、双向抽屉与搜索** | `AlcorIOSShell.swift` (1,845)、`AlcorIOSDrawers.swift` (1,669)、`AlcorIOSSearch.swift` (590)、`AlcorIOSRouter.swift` (265) | 4 实页原生导航（主对话 / 工作区 / 文件 / 记忆）、左右双抽屉（左栏档案/主聊/旁聊、右栏上下文/固定对象）、全站与旁聊搜索、底部面板与覆盖路由栈（含无 `off` 模型提示）、以及 `#if DEBUG` 视觉回归预览路由（含 `depthModes` 黎明/午后/暮色天空波形对照）。 |
| **主对话、输入区、固定审批栏与旁聊** | `AlcorIOSComposer.swift` (913)、`AlcorIOSMessageActions.swift` (393)、共享 `DialogueStreamView.swift` / `SideChatSheetView.swift` / `InlineApprovalCard.swift` | 无边框呼吸输入区、模型/动态思考深度（按 `AlcorReasoningCapability` 自动显隐与切模型钳制）/附件底部抽屉、消息长按动作（引用/复制/编辑/旁聊/删除）、底部固定待处理审批区（支持 ACP 权限审批与「本次任务放行同类」）、旁聊创建与结论带回主聊、放大版回复头（`24pt`/`16.5pt` + 表情解析）。 |
| **工作区、实时任务时间线与页内跳转** | `AlcorIOSWorkspace.swift` (1,861)、`AlcorIOSPages.swift` (790)、共享 `CompanionHubView.swift` | 后台事务筛选与详情页、对接 `GET /api/work/:id` 时间序 `tool_executions` 的实时执行时间线（含工具参数/结果/状态明细）、产物阅读页重设计、以及平滑 `AlcorIOSJumpTabs` 复位滑动（持久化前置占位 + `300ms` 缓动 + 跃迁标记 `.transaction` 解耦）。 |
| **文件、长期记忆与阅读/冲突编辑器** | `AlcorIOSLibrary.swift` (985)、`AlcorIOSReader.swift` (1,988) | 文件网格/列表切换与目录浏览、记忆分栏（默认定位「长期记忆」）、档案/认知文档/变更历史浏览、Markdown/图片/HTML（透明背景 `WKWebView`）阅读器与带 `If-Match` 冲突合并的原地编辑器。 |
| **7 大分类设置中心与采集桥接** | `AlcorIOSSettings.swift` (3,242)、`AlcorIOSModelsSettings.swift` (1,684)、`AlcorIOSDeviceSettings.swift` (457)、`PersonalAgentCompanionApp.swift` | 模型/记忆/外观/通用/通知/设备/隐私 7 大分类真实配置、三槽位模型与多协议设置（`AlcorIOSModelSlotSheet` 新增「思考档位：自动识别 / 自定义」7 档胶囊开关与 `AlcorMiniDepthWave` 动态刻度）、外观跟随系统/浅深切换与思考动效实时预览、Alcor 空气感 `IOSCaptureBridgeCard`（无损保留冻结 Watch/HealthKit/Outbox 绑定与 `CompanionContentView` 入口）。 |
| **双端共享动效、提醒标尺与滚动规范** | `CompanionKit/Design/Alcor/{AlcorMotion.swift,AlcorReminder.swift,AlcorShared.swift,AlcorStyle.swift,AlcorMark.swift}` | 统一跨平台 `AlcorReasoningCapability` 与原生英文 `AlcorEffortCatalog`（`off/on`、`minimal/low/medium/high/xhigh/max`）；全还原 `AlcorThinking`（CoreGraphics `4×` 离屏字形采样 146 朵重叠加花：`生长` 以 `destinationOut` 擦除笔画令文字本身绽放花丛 + 彗星/落瓣；`流动`/`共振` 背后的星环光晕 + 双向弧光火花 + `sourceIn` 五段扫光，支持 `#if DEBUG` `-alcor-thinking-t` 帧定格）；原型像素级 `AlcorSkyWavePalette` 双层天空胶囊波形（exact `verify.js` 18 色 `hues`/`hourColor` + `ruler.js` `alt(+94)` 双波浪内切胶囊 + 微像素尘 + 4 颗凹弧四角星 + 深墨色 Alcor + 顶部居中档位读数 + 底部极简刻度点/胶囊，统一覆盖 `AlcorDepthWave`、`AlcorRuler` 提醒标尺与 Mac `AlcorModelsDialStage`）；全量 `ScrollView`/`TextEditor` 隐藏滚动条。 |

---

## 二、项目里程碑记录

1. **2026-11-28 – 12-02 · 物理采集与脱敏管线基线**：搭建 Apple Watch 录音/打点 → iPhone 队列上传 → Mac 归档转写、生理对齐与三层脱敏日志管线（后划入物理冻结区）。
2. **2026-12-03 – 12-11 · 探索复盘与最小黄金核收敛（`pre-refactor-baseline`）**：完成三方圆桌收敛与 10 条工程铁律沉淀（[ENGINEERING_RETROSPECTIVE.md](./ENGINEERING_RETROSPECTIVE.md)），确立 Kernel/Agent 物理隔离、`arch_guard.test.ts` 与 `bun run verify` 永久门禁。
3. **2026-12-12 – 12-16 · 核心闭环与 Mac 59/61 原生 UI 重构**：完成 Worker 澄清/产物/游标分页/Bark/Routines/`EgoLiteBrowserAdapter` 与全套原生 macOS SwiftUI 重构。
4. **2026-12-16 · V1.3 后端大重构与统一 ACP 编排（`refactor/backend-v1` → `8af31ae`）**：落地 `1C MarkdownVault + 2A 规则裁决 + 3A 20→60 滞回窗口`、全异步 `LearningWorker` 与 `RecoveryWatchdog`、T5 遗忘与 T6 清单快照、多设备同步预留（HLC + `eventSeq` + 幂等键）、统一 ACP v1 执行器编排，以及 Mac 客户端 Phase 1.5 对齐。
5. **2026-12-17 · 6 轮独立对抗审查与体验专项收口（`b1d447a` → `f98b3ed` → `5e30fc1` → `787fb2d` → `330d032` → `78d7ebc` → `81fd0e1`）**：
   - 彻底去除基于正则的自动学习与自然语言澄清盲恢，全面切换为 LLM 提案 + 确定性代码闸门；
   - 关闭遗忘误删、旁聊泄漏、清单恢复状态重载、工作区 `./private/` V05 绕过、Watchdog/ACP 过期死锁、Bark 静默、Swift 删除路由绕过 T5、压缩/汇报截断静默污染、`停一下` 误触终态取消、`list` 序号误杀、指定 `domain` 检索被 `LIMIT` 挤出等全部核心缺陷；
   - 补齐 `UX1`（`conversation_history` + 滑出草稿索引）、`UX2`（统一 `memory_search` + 活跃实体目录）、`UX3`（长消息完整分段学习）、`UX5`（`4096` 默认上限 + Swift 截断续写 UI）、`UX6`（网页搜索前用户原话安全学习）；
   - 安装本机官方 `agy` CLI `1.5.32` 并跑通真实 `Alcor → agy acp` 端到端全链路（Worktree 隔离 + 实时权限审批 + Bark 推送 + 多轮续跑复用 + 运行中强杀回收）。
6. **2026-12-17 · iOS `iPhone 05` 原生重构、ACP 智能审批/实时明细与 8 轮真机打磨（iPhone 05 重构分支，前置签名提交 `e4ae9db`）**：
   - **签名解耦与深链固化**：将本地签名配置解耦至 `apps/Signing.xcconfig` / `LocalSigning.xcconfig.example`（`e4ae9db`），在 `apps/project.yml` 中为双端固化 `personalagent://` `CFBundleURLTypes`，确保 `xcodegen` 永不丢失深链配置；
   - **跨平台核心与设计系统收敛**：解除 `CompanionKit/Core` 与 `CompanionKit/Design` 的 macOS 限制，将 `AlcorMotion` / `AlcorReminder` / `AlcorShared` 提炼至双端共享层，统一 `AlcorStyle` 与 6 套 Light/Dark 自适应主题色，并修复 iOS `WKWebView` 暗色白底与多字体/字号同步；
   - **iOS `iPhone 05` 全量原生模块落地**：新增 13 个 `apps/CompanionKit/iOS/` 文件（16,336 行），完整交付主对话、旁聊、左右双抽屉、搜索、工作区、文件、长期记忆、阅读器、冲突编辑器与 7 大设置分类，物理冻结采集文件与 `WatchApp/` / `pipeline/` 保持 0 改动；
   - **后端 ACP 智能权限策略与实时执行追踪**：升级 `acp_executor.ts`、`work_sessions.ts`、`routes.ts` 并新增 `acp_permission_policy.test.ts`，落地 Shell 词法分析自动放行安全只读命令、按 `workSessionId` 作用域生效的 `allowSimilar`「本次任务放行同类」、预览脱敏以及 SQLite `tool_executions` 实时落库与时间序查询；
   - **8 轮真机体验与像素级动效打磨**：完成底部固定待处理审批栏、工作区实时执行时间线与产物阅读页重设计、iOS 回复头放大与情绪解析、全站 `ScrollView`/`TextEditor` 滚动条隐藏、平滑 `AlcorIOSJumpTabs` / Mac `AlcorTabs` 复位滑动、CoreGraphics `4×` 离屏采样的全还原 3 模式 `AlcorThinking`（`生长` 146 朵重叠加花替换笔画、`流动`/`共振` 星环与扫光），以及还原 `wave.js` `tone47` 衰减的峰值锚定连续渐变 `AlcorDepthWave`，全量通过 Light/Dark Simulator 实图与编译门禁验证。
7. **2026-12-18 · 动态思考能力档位（`ReasoningCapability`）、双层天空胶囊波形、Bark 防呆与中继 502 根治（iPhone 05 重构分支，继检查点 `9825547`）**：
   - **动态思考能力档位端到端闭环（Phase B）**：后端新增 `assistant/src/agent/providers/reasoning_capability.ts` 与 `tests/reasoning_capability.test.ts`，将 `ReasoningEffort` 扩展至 7 档超集（`off/minimal/low/medium/high/xhigh/max`），按模型家族自动推断能力（`o1/o3/o4`/`Gemini 3-4`/`pro` 去除 `off`、`gpt-5`/`codex` 6 档、`gpt-6` `off/low/medium/high/xhigh/max`、Claude 固定预算/自适应、DeepSeek 2 档开关、`gpt-4o`/`mock` 禁用），支持中转自定义覆写/清除、最近档位钳制、全三协议 7 档映射（含 `chat_completions` `max` 透传）及 `turn_loop.ts` 渐进 400 降级（含识别中转 `level "..." not supported / valid levels`）；双端共享 `AlcorReasoningCapability` / 原生英文 `AlcorEffortCatalog`（`off/on`、`minimal/low/medium/high/xhigh/max`）并在 iOS/macOS 设置中心落地「自动识别 / 自定义」覆写 UI，物理冻结与 `assistant/src/kernel/` 均保持 0 改动；
   - **原型像素级双层天空胶囊波形（`paintRuler35`）**：在 `AlcorMotion.swift` 提炼共享 `AlcorSkyWavePalette`（exact `verify.js` 18 色 `hues`/`hourColor` + `ruler.js` `alt(+94)` 双波浪内切胶囊 + 微像素尘 + 4 颗凹弧四角星 + 深墨色 `AlcorStyle.ink` Alcor + 顶部居中原生英文读数防手指遮挡 + 底部极简刻度点/胶囊），统一落地至 `AlcorDepthWave`、`AlcorRuler` 提醒时钟与 Mac `AlcorModelsDialStage`，通过 Light/Dark Simulator 实图（黎明/午后金珊瑚/暮色粉紫钴蓝）1:1 核验；
   - **Bark 推送防呆与中继 HTTP 502 根治**：`notifications.ts` 支持从完整 Bark 链接自动提取短 `Device Key`、拦截 64 位十六进制 APNs `Device Token` 误填并脱敏回传 HTTP 400 真实提示；`server.ts` 显式设置 `Bun.serve` `idleTimeout: 120` 配合 `ops-huawei` Caddy `keepalive 30s`（留存备份并平滑重载），彻底根治空闲 >10s 后 `POST` 复用已关闭连接触发的 HTTP 502，真机联调全链路通过。

---

## 三、当前未收口项与后续路线

### A. 阶段直行任务（基于 iPhone 05 重构分支 检查点）
- [x] **按模型能力动态适配思考深度档位（Dynamic Reasoning Capabilities / `ReasoningCapability`）**（✅ 2026-12-18 完成）：支持 `off / minimal / low / medium / high / xhigh / max` 完整超集，按模型真实能力自动去除不支持关闭模型的 `off` 选项，提供中转/自定义模型的能力覆写与渐进降级策略，并同步联动 iOS/macOS 原生英文档位与双层天空波形 `AlcorDepthWave` / `AlcorModelsDialStage` 动态刻度显示与档位选择。

### B. 真机日常试用与合入准备
- [ ] **1–2 周真实日常使用验证**：在真实在线大模型 + Mac App + iPhone 真机 + 真实 `agy acp` 编码任务下观察自动学习 Wiki 质量/费用（`UX7`）、记忆自然召回体感、任务详情/ACP 智能放行与截断续写交互。
- [ ] **真机稳定后决定是否合并 `refactor/backend-v1` 与 iPhone 05 重构分支 回主分支**。

### C. 已登记延后排期项（全部汇总于 [DISCUSSION_BACKLOG.md](./DISCUSSION_BACKLOG.md)）
- **多端与高规模加固（`787fb2d` 延后）**：`S02`（多端局部遗忘后哈希收敛与 `side_chats` 重同步更新）、`S03`（`listMessagesAround` 显式选 `rowid` 与宽批次拆桶）、`S09`（失败重试学习事件单独隔离不合批）、`S10`（10 万行会话下编辑/重发消除 `listMessages` 全表扫）。
- **体验与规则演进（`330d032` / `78d7ebc` 延后）**：`UX7`（5 秒防抖合批频率实测调参）、`E`（单次观察候选偏好召回策略升级）、`G`（冻结区 `pipeline/audio/processor.py` 语音短语过滤）。
- **产品中长期方向**：iPhone 端 `iPhone 05` UI 适配（✅ 已完成首版原生重构与 8 轮打磨，进入真机试用与后续细节演进）、Topic 软关联索引离线三臂回放对比（Backlog #15）、MCP / Skills 重做、以及冻结区手表采集链路可用性攻关。

---

## 四、仓库文档结构总览

| 路径 | 分类 | 职责说明 |
| :--- | :--- | :--- |
| [README.md](../README.md) | 活跃（根目录） | 项目功能地图、快速启动命令、数据目录说明与文档总导航 |
| [DESIGN.md](../DESIGN.md) | 活跃（根目录 · 冻结区） | 物理冻结的 `pipeline/` 音频/转写/生理对齐与三层脱敏设计文档 |
| [docs/PROGRESS.md](./PROGRESS.md) | 活跃（本文档） | **项目实时进度文档**：各模块状态、里程碑时间线、验证基线与后续计划 |
| [docs/ALCOR_DESIGN_SYSTEM.md](./ALCOR_DESIGN_SYSTEM.md) | 活跃 | Alcor 双端视觉、交互、动效规范（Mac 59 + 61 拨盘 / iPhone 05） |
| [docs/DISCUSSION_BACKLOG.md](./DISCUSSION_BACKLOG.md) | 活跃 | 架构改造、暂退模块、审计延后项与待讨论技术方向总清单 |
| [docs/ENGINEERING_RETROSPECTIVE.md](./ENGINEERING_RETROSPECTIVE.md) | 活跃 | 全仓 8 大类同类问题复盘与 10 条强制工程铁律 |
| [docs/WORKER_ORCHESTRATION_PROPOSAL.md](./WORKER_ORCHESTRATION_PROPOSAL.md) | 活跃专项方案 | 白盒通用 Worker + 外部 Coding Agent 分级权限编排方案 |
| [docs/archive/README.md](./archive/README.md) | 历史归档 | 早期调研、v0.2/v0.2.1/v5.4 架构、圆桌纪要与历史评审快照 |

---

## 五、最新验证基线（2026-12-18 实测 · iPhone 05 重构分支 Phase B + 天空波形 + 502 修复收口）

| 验证项 | 执行命令 | 实测结果 |
| :--- | :--- | :--- |
| 后端全量门禁（TypeScript + Lint + 单测 + `arch_guard` + macOS 构建） | `cd assistant && bun run verify` | ✅ **ALL PASS**（总耗时 `25.77s`：`typecheck` `0.20s` / `lint` 53 文件 `0.02s` / **296 pass, 0 fail**, 3,922 assertions, 40 files `24.69s`，含 `reasoning_capability.test.ts`、Bark URL/Token 防呆、`acp_permission_policy.test.ts` 与 `arch_guard.test.ts` 6/6 / `PersonalAgentMac` 编译通过 `0.86s`） |
| iOS 伴侣端 Simulator 构建 | `xcodebuild -project apps/PersonalAgentCapture.xcodeproj -scheme PersonalAgentCompanion -destination 'generic/platform=iOS Simulator' -configuration Debug build CODE_SIGNING_ALLOWED=NO` | ✅ **BUILD SUCCEEDED**（0 errors, 0 Swift warnings） |
| 物理冻结边界与深链守卫（对比 `e4ae9db`） | `git diff e4ae9db` 静态边界与 `Info.plist` 核查 | ✅ **FROZEN_BOUNDARIES=CLEAN**（`CompanionApp` 6 个采集文件、`WatchApp/`、`pipeline/`、`assistant/src/kernel/` 均 0 改动；`personalagent://` URL Scheme 完整保留；`docs/doc/` 与 `docs/doc.zip` 保持未跟踪） |
| 历史基线 · iPhone 05 重构分支 Phase A (`9825547`) 全量门禁 | `cd assistant && bun run verify` | ✅ **ALL PASS**（总耗时 `28.70s`：`typecheck` `0.24s` / `lint` 52 文件 `0.02s` / **282 pass, 0 fail**, 3,773 assertions, 39 files `27.16s` / `PersonalAgentMac` 编译通过 `1.29s`） |
| 历史基线 · `refactor/backend-v1` (`81fd0e1`) 全量门禁 | `cd assistant && bun run verify` | ✅ **ALL PASS**（`typecheck` 0.22s / `lint` 52 文件 / **272 pass, 0 fail**, 3,490 assertions, 38 files / `PersonalAgentMac` 编译通过） |
| 真实外部 ACP 代理端到端实测 | 本机 `/Users/lelele/.local/bin/agy` (`1.5.32`) 经 Alcor `AcpExecutor` 实跑 | ✅ **4/4 全通过**（探针就绪、Worktree 隔离修代码、严格模式权限审批卡 + V04 Bark 推送、多轮续跑会话复用、58ms 中途取消零残留进程） |
| 多轮独立对抗/体验回归套 | `787fb2d` 第 1 档、`5e30fc1 --bench`、`f98b3ed --bench`、`8af31ae` | ✅ **零回退**（第 1 档 `6/6`、`13/13`、`19/19`、`11/11` 全绿） |
