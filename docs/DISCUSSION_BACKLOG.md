# Personal Agent — 架构改造与待讨论总清单

> 本文件作为跨会话的统一总清单：后续凡是已敲定的改造项、本轮极简重构暂退待办的进阶模块、或暂存待讨论的想法，均持续汇总到本文件。  
> 当前各模块实时进度与已完成里程碑见 [PROGRESS.md](./PROGRESS.md)；全仓同类问题深度复盘与 10 条防再犯工程铁律已沉淀至 [ENGINEERING_RETROSPECTIVE.md](./ENGINEERING_RETROSPECTIVE.md)。

---

## 零、2026-12-11 最小黄金核重构收官与暂退待办清单

> **基线标签**：`pre-refactor-baseline`（重构前完整代码可随时按此 tag 找回）  
> **重构结果**：后端压至 `6,496` 行（26 文件 / 4 文件不可自改 `kernel/` / 6 表 SQLite / 0 第三方 npm 运行时依赖），原生 Swift（`CompanionKit` + `MacApp`）压至 `6,406` 行，永久门禁固化于 `cd assistant && bun run verify`（含 `arch_guard.test.ts` TS↔Swift 契约校验、101 项测试全绿 + 冻结区 19 项 `pytest` 全绿）。  
> **当前纪律**：**立即冻结重构，进入 2 周真实日常使用期**；以下暂退模块仅在真实日常使用暴露明确痛点时，按 4 个预留扩展插槽逐项插回。

| 暂退模块 / 能力 | 现状与撤出方式 | 未来接回插槽 / 入口 | 历史源码参考 |
| :--- | :--- | :--- | :--- |
| **MCP Client** | 已从主干后端与 Swift 设置面板撤出 | `KernelToolGateway.registerTool` | `pre-refactor-baseline` |
| **Skills 体系** | 已撤出旧 SQLite 2-gram 实现（方向仍按第 8 项重做） | `ContextContributor` + 工具注册 | `pre-refactor-baseline` |
| **Spaces / 她的书房** | 已撤出表结构、API 与 Hub 面板 | 独立领域模块 + `ContextContributor` | `pre-refactor-baseline` |
| **Moments / 顺风车唤醒 / Routines** | 已撤出空壳与独立调度器（`wake_traces` 噪音自然消除） | `LifecycleHooks`（`onTurnCompleted` / `onIdle`） | `pre-refactor-baseline` |
| **Fast Path / Jev 语义门禁** | 已撤出，保留第 4–6 项设计讨论 | 入口适配 + `LifecycleHooks` | `pre-refactor-baseline` |
| **Telegram 通道** | 已撤出，专注唯一主力原生 macOS 端 | `agent/server/` 或独立通道适配 | `pre-refactor-baseline` |
| **Multi-Bot 多机器人** | 切回单主 Companion（旧库非 primary 数据冷备于 `migration_archive/`） | 未来确需时再恢复多租户会话隔离 | `pre-refactor-baseline` |
| **重型 Telemetry & 旧 `src/eval/`** | 已撤出埋点面板与旧评测代码；保留 `turn_traces` 留痕与 `data/assistant/day0_baseline/` | 独立评测脚本 / `LifecycleHooks` | `pre-refactor-baseline` |
| **`life_log_query` 日志桥接** | 暂撤出主干，待第 11 项攻克 `pipeline/` 采集可用性后再接回 | `ContextContributor` + 只读工具 | `pre-refactor-baseline` |
| **外部 Coding Agent 编排（Codex）** | 暂未接入主干；`WorkSession` 已挂上 `TaskExecutor` 插槽 | `TaskExecutor`（先跑第 14 项阶段 0 独立探针） | [WORKER_ORCHESTRATION_PROPOSAL.md](./WORKER_ORCHESTRATION_PROPOSAL.md) |

> **本轮已永久清理（不再回退）**：`assistant/prototypes/`、`assistant/web-src/` + `assistant/web/` + `node_modules/`、`hermes/`、`PersonaStore`、`CodingTools`、`routines` 空壳分支；同时 **第 13 项 `web_distill` 分车道 Bug 已修复并纳入回归测试**。

---

## 一、已定方向（已完成第一阶段实施 ✅）

### 1. ✅ Companion / Worker 提示词与职责拆分（折中版）

- **目标**：解放 Companion 层的情绪表达与扮演连贯性，让 Worker 层专注中性执行，且 Worker 跑完必须把**完整结果**交回 Companion 消化后再对用户开口，彻底干掉写死的系统模板汇报。
- **具体改动点**：
  1. **分离两套 System Prompt**（[persona.ts](../assistant/src/agent/persona.ts)、[identity.ts](../assistant/src/agent/identity.ts)、[runtime.ts](../assistant/src/agent/runtime.ts)）
     - **Companion**：移出 `AGENTS.md`；去掉顶部“Persona 排最末 / `without defensive role-play`”和末尾 `[LOW-PRIORITY COGNITIVE MATERIAL]` 等压抑人设的措辞；仅保留极简事实底线（不编造未发生的工具动作与结果），把主舞台留给 `SOUL.md / STYLE.md / USER.md` 与派单判断。
     - **Worker**：保持中性执行协议 + `AGENTS.md` + `[SANDBOX RUNTIME]`，不注入人设文档。
  2. **收拢 Companion 工具集（折中版）+ 放开 Worker 被锁掉的执行工具**（[runtime.ts](../assistant/src/agent/runtime.ts#L146-L165)）
     - Companion 仅保留少量零副作用秒查 + 记忆 + 派单控制工具（如 `memory_search`、`memory_record`、`open_loop_manage`、`web_search`、`work_session_spawn`、`work_session_control`，动手前再逐个核定）。
     - 写操作、文件/代码读写、深抓取、编码沙箱与多步外部任务统一下沉给 Worker。
     - **关键依赖（已求证）**：当前默认 `balanced_sandbox` 模式下，`COMPANION_ONLY_TOOLS`（[runtime.ts](../assistant/src/agent/runtime.ts#L156-L157)）把 `workspace_*`、`calendar_*`、`reminder_agent_inbox` 对 Worker 硬编码禁掉了；下沉这些写操作给 Worker 时必须同步调整 `COMPANION_ONLY_TOOLS`（只保留 `identity_write`、`memory_save_raw` 等真正属于伴侣人格/认知的工具给 Companion）。
  3. **Worker 完整结果回流给 Companion 消化汇报**（[work_sessions.ts](../assistant/src/agent/work_sessions.ts#L174-L193)、[work_sessions.ts](../assistant/src/agent/work_sessions.ts#L467-L490)）
     - 替换掉当前直接往主对话硬插 `事务「xxx」已完成……详细真实状态见上方结构化事实卡片` 的写死模板。
     - Worker 结束后，将**完整产出内容 / Artifact 正文、执行状态、副作用与报错明细**完整交回 Companion 模型，结合主线上下文与人设自然转述给用户；同时继续附挂系统渲染的 `StructuredFactCard` 兜底事实准确性。
     - 同步处理派发时的硬编码播报消息，避免在对话流里出现机械系统句。
  4. **同步更新测试契约**（[persona_factuality.test.ts](../assistant/tests/persona_factuality.test.ts)、[step1_identity_muse_coding.test.ts](../assistant/tests/step1_identity_muse_coding.test.ts) 及 Work Session 相关测试）：保留事实准确性与 Worker 中性回归验证，补充“Worker 完整结果经 Companion 消化汇报”的端到端测试。

### 2. ✅ 主动搭话、每日简报与 Slow Path 唤醒：干掉硬编码，改为发挥主观能动性

- **当前问题（已求证源码）**：
  - [moments.ts](../assistant/src/agent/moments.ts#L168-L204) 的 `runEventDrivenWake()` 消费 `state_delta`（含 `open_loops / spaces / work` 状态变化和 Fast Path 送过来的 `slow_path_router` 外部线索）时，**完全不调模型**，直接硬塞固定模板句（`「${summary}」有新进展，要不要一起看看？` 或 `关于「${summary}」的状态有新变化，留在这里备查。`）。
  - [routines.ts](../assistant/src/agent/routines.ts#L450-L454) 的 `generateDailyBrief()` 也是写死的模板句，没有经过 Companion 开口。
  - [wake_scheduler.ts](../assistant/src/agent/wake_scheduler.ts#L91-L93) + [moments.ts](../assistant/src/agent/moments.ts#L169-L172)、[moments.ts](../assistant/src/agent/moments.ts#L223-L291)：模型通过 `schedule_wakeup` 定自设闹钟（`followup_timer`）时虽记录并透传了 `targetSessionId`，但到点进入 `runFreeWake()` 后仅有 6 个探索工具且输出 JSON 仅支持 `silent | note | moment | style | soul`，**没有任何往 `targetSessionId` 主动发消息或派发 Worker 的出口**。
- **目标改动**：
  1. **事件唤醒与自设闹钟交给 Companion 主观判断（兼补上真正的 Slow Path 语义层）**：收到合并后的 `state_delta` 线索或到期的 `followup_timer` 闹钟后，交给 Companion 结合近期对话氛围、`SOUL/STYLE/USER.md` 和免打扰/退避护栏自主决定：**保持沉默（忽略噪音）/ 记一条札记 / 发一条自然动态 / 直接往目标会话（`targetSessionId` 或主对话）用自己的语气主动开口 / 或直接派 Worker 并订阅该 Thread**，彻底废除硬编码模板。
  2. **每日简报同样改由 Companion 消化开口**：系统继续生成结构化 `daily_brief` 事实卡片兜底，但对话文字交给 Companion 结合当天日程/状态自然说出来，不再背诵固定早安模板。
  3. **保留硬门禁防骚扰**：免打扰时段、每日主动上限、未回复指数退避与全局后台暂停开关依然由代码层硬控（模型可以自由决定“想不想说、怎么说”，但不能突破硬护栏刷屏）。

### 3. ✅ 补齐全仓已查出的核心“断头路 / 弱实现”改造项

- **Side Chat 自动总结沉淀**（[side_chats.ts](../assistant/src/agent/side_chats.ts#L53-L66)、[SideChatSheetView.swift](../apps/CompanionKit/Views/SideChatSheetView.swift#L143-L187)）：当前沉淀强依赖用户手填 `summary` 再硬拼 `支线「xxx」结论：...`；改为默认由模型自动提炼旁聊记录（保留用户微调草稿能力），并让 Companion 自然承接回主线。
- **「动态」共鸣权重接入自由唤醒**（[moments.ts](../assistant/src/agent/moments.ts#L96-L98)、[moments.ts](../assistant/src/agent/moments.ts#L206-L241)）：用户点 `resonated / indifferent` 已持续写入 `moment_topic_weight:${topic}`，但全仓 0 处读取；将其真实喂给 `runFreeWake()` 作为探索与发动态的兴趣偏好信号。
- **后台 Worker 单次审批通过后自动续跑**（[routes_capabilities.ts](../assistant/src/agent/server/routes_capabilities.ts#L64-L79)）：当前 `continueInChat` 分支只处理 `targetSession.kind === "bot"`，后台 `Work Session` 卡审批后就算点“批准并继续”也不会唤醒 Worker 续跑；补齐对 `kind === "work"` 的审批后唤醒续执行。
- **自动记忆与经验提炼摆脱固定模板**（[memory.ts](../assistant/src/agent/memory.ts#L512-L565)）：当前 `learnFromCompletedTurn()` 仅在同轮“工具失败 + 成功”时用死模板拼 `task_lesson`，纯对话不自动沉淀；升级为结合语义提炼（并与下方 Jev 语义归因方案协同替代 [feedback.ts](../assistant/src/agent/feedback.ts#L8-L17) 的 7 条硬编码正则）。
- **`web_search` 补真实摘要 & `web_fetch` 蒸馏落到实处**（[web_tools.ts](../assistant/src/agent/tools/web_tools.ts#L121-L175)）：当前 `web_search` 扒 DuckDuckGo HTML 时 `snippet` 永远写死为空字符串 `""`，且 `web_fetch` 开启 `utility` 蒸馏后仍把完整原文 `text` 与 `summary` 一起返回未省上下文；补齐搜索摘要解析并优化蒸馏返回形态。
- **修复 90 秒热缓存顺风车（`warm_piggyback`）缓存失配隐患**（[main.ts](../assistant/src/main.ts#L293-L310)、[moments.ts](../assistant/src/agent/moments.ts#L223-L240)、[gateway.ts](../assistant/src/kernel/gateway.ts#L186-L192)）：当前 `runFreeWake()` 借用主对话 `primary.id` 但传了另一套 6 个工具列表（主对话是 11+1 个工具），在 Anthropic 等以 `tools` 为前缀起点的协议下会触发 `tools_changed` 缓存漂移，且反过来覆盖主对话的前缀指纹；需统一工具前缀或重新评估顺风车的缓存复用方式。
- **Side Chat 注入锚点消息原文**（[side_chats.ts](../assistant/src/agent/side_chats.ts#L33-L46)、[runtime.ts](../assistant/src/agent/runtime.ts)）：当前开启旁聊时存了 `anchorMessageId` 和 `spaceId`，但 `runtime.ts` 不查 `side_chats` 表，旁聊内模型完全看不到锚点消息原文；需在旁聊上下文组装时注入锚定消息原文（及必要的前后文）。
- **绑了 `spaceId` 的 Worker 自动注入 Space 背景与清单**（[runtime.ts](../assistant/src/agent/runtime.ts#L781-L796)、[spaces.ts](../assistant/src/agent/spaces.ts)）：当前 `runtime.ts` 只拿 `spaceId` 解析沙箱仓库路径，不注入 Space 的 `briefMarkdown`、`checklist` 与 `statusFields`；需在 Worker 上下文里按预算注入 Space 核心背景。
- **Fast Path `route_space` 不丢弃 `spaceId` 与 `contentPreview`**（[fast_path.ts](../assistant/src/agent/fast_path.ts#L241-L246)、[moments.ts](../assistant/src/agent/moments.ts#L173-L204)）：`runEventDrivenWake()` 消费 `state_delta` 时需保留并透传 `spaceId` 和正文预览，与第 2 项 Slow Path 语义唤醒一并接通。
- **`open_loops.dueAt` 到期检查闭环**（[memory.ts](../assistant/src/agent/memory.ts#L686-L699)、[routines.ts](../assistant/src/agent/routines.ts)）：当前设了 `dueAt` 全仓 0 处检查到期；补上到期扫描并入队 `wake_events` 交给 Companion 处理。
- **Worker 发起 `work_request_clarification` 后的回复续跑闭环**（[work_sessions.ts](../assistant/src/agent/work_sessions.ts#L254-L261)）：当前暂停 Worker 后只往主对话插了带 `metadata.workClarification` 的文本，客户端和 `runtime.ts` 均未消费；需补上用户回答后自动带回答案并恢复对应 Worker 的闭环。
- **内置工具按同类 `action` 合并压缩**（[wake_scheduler.ts](../assistant/src/agent/wake_scheduler.ts)、[work_sessions.ts](../assistant/src/agent/work_sessions.ts)、[memory.ts](../assistant/src/agent/memory.ts)、[workspace.ts](../assistant/src/agent/tools/workspace.ts)、[skills.ts](../assistant/src/agent/skills.ts)）：优先按“同权限档位 + 同 `sideEffect`”安全合并，避免破坏 `PermissionPolicyStore` 和 `ToolRwLock` 读写并发粒度（如 3 个闹钟工具合并为 `wakeup_manage`，`work_session_spawn/control` 合并，`memory_record/save_raw/lesson_feedback` 合并，`workspace` 5 个拆为读/写 2 个）。
- **`[LIVE WORK MAP]` 去掉每类硬截断 3 条的盲区**（[main.ts](../assistant/src/main.ts#L262-L268)）：当前活跃 `space / worker / pending_diff / thread` 每类写死 `.slice(0, 3)`，超过 3 项直接静默不可见；改为放宽上限或给出超限计数提示（如 `(+N more)`）并确保模型有查询全量的兜底入口。
- **多 Bot WebSocket 实时推送补带 `botId` 并支持切 Bot 重连**（[AssistantAPI.swift](../apps/CompanionKit/Core/AssistantAPI.swift#L584-L603)、[CompanionStore.swift](../apps/CompanionKit/Core/CompanionStore.swift#L326-L359)）：当前客户端连 `/ws` 未带 `?botId=` / `X-Bot-Id` 且切换 Bot 不重连 WS，导致非 `primary` Bot 收不到实时流式推送。
- **修复 iPhone `SyncUploader` 后台上传卡死（切片堆在手机非得盯着才发）**（[SyncUploader.swift](../apps/CompanionApp/SyncUploader.swift#L29-L48)、[L285-L376](../apps/CompanionApp/SyncUploader.swift#L285-L376)、[PhoneConnectivityManager.swift](../apps/CompanionApp/PhoneConnectivityManager.swift#L52-L97)）：
  1. 收到手表切片/打点唤醒的 `beginBackgroundTask`（~30s）窗口内，优先用普通 `URLSession.default` 直发 Cloudflare Tunnel（绕开 Apple 对后台发起 `URLSession.background` 强制 `isDiscretionary = true` 的拖延规则）；失败或超时再降级入 `URLSession.background` 兜底；
  2. 取消 `SyncUploader` 人为 4 任务截断，将待发项全量交给系统后台队列并改用 `httpMaximumConnectionsPerHost = 4` 控并发；
  3. 修复 `urlSessionDidFinishEvents` 未等异步任务完成即提前调用 `completionHandler()` 导致后续切片被系统挂起冻住的竞态 Bug。

---

## 二、待继续讨论（尚未拍板）

### 4. 引入 Jev（System One 非生成式决策模型）作为轻量语义决策层

- **核心思路**：用 **Jev**（TypeSafe AI 的非生成式决策模型，或社区开源复现如 `openjev` / `JEV-9B`）替代脆弱正则与高成本生成式 `bool` 分类，构建三段流水线：
  1. **0ms 代码硬保护**：`dedupeKey` 幂等去重、`senderIsBot` 防回声死循环、`cooldownSeconds` 冷却防刷屏；
  2. **Jev 毫秒级语义门禁与路由**：单次前向输出强类型 `Boolean` / `Choice` / `Score` + **RLCD 校准概率**做三段分流（如 `p < 0.15` 直接降噪丢弃、`p > 0.85` 直接放行/按 `Choice` 路由、`0.15 ~ 0.85` 模糊句送 Slow Path 给主模型复判）；
  3. **主模型 / Worker 深度执行**。
- **三个潜在靶点**：
  - [fast_path.ts](../assistant/src/agent/fast_path.ts)：补齐正则之后的第二层语义过滤与线程/Space 路由；
  - [feedback.ts](../assistant/src/agent/feedback.ts#L8-L17)：替换当前 7 条硬编码正则，更准区分 `disagreement`（观点分歧）、`requirement_change` 与 `factual_correction`；
  - **Companion / Worker 分流**：辅助判断当前输入应由 Companion 直接回复还是派发 Worker。
- **需拍板的约束**：
  - **隐私与部署模式**：TypeSafe 官方 Jev 为闭源云端托管（`api.typesafe.ai/v1/systemone` / OpenRouter，\$0.042 / 1M input、\$0 output、70–500ms），受 `ChannelDataScope` 约束不得直接发送 `restricted` 级别私密内容；若要求 100% 本地不出网，需评估 Mac 本机常驻社区开源 9B 复现的内存开销。
  - **协议适配**：非标准 Chat Completions 接口，需新增轻量 `DecisionAdapter`，不能直接复用 `chat_completions.ts`。

### 5. `trigger_events.dedupe_key` 多来源隔离收窄

- **现状隐患（已求证源码）**：[009_fast_path_events.sql](../assistant/migrations/009_fast_path_events.sql#L50) 和 [fast_path.ts](../assistant/src/agent/fast_path.ts#L178-L181) 对 `trigger_events` 建的是全局 `UNIQUE(dedupe_key)` 而非 `UNIQUE(source, dedupe_key)`，未来接入多个外部源若原始 ID 撞车会被误吞。
- **待定事项**：是否通过新迁移收窄为 `(source, dedupe_key)` 联合唯一，以及被 `filtered_noise` 丢弃的事件是否允许在规则修正后重推。

### 6. Fast Path 冷却节流改为可选「同内容去重 / 异内容保留」

- **现状问题（已求证源码）**：[fast_path.ts](../assistant/src/agent/fast_path.ts#L201-L207) 当前的 `cooldownSeconds` 是线程级硬丢弃（CD 内同 `(source, threadKey)` 一律标 `filtered_noise`），容易把真人连发补充信息或同线程里的新问题直接扔掉。
- **讨论方向**：
  - 规则增加可选冷却模式（如 `thread` 硬冷却防洪 vs `content` 冷却期内仅同内容丢弃、不同内容放行，配合下游已有的 `pendingUpdates` / `state_delta` 批处理合并）；
  - 明确“相同”的判定粒度（精确内容哈希 vs 近似相似度防时间戳抖动 vs 交给 Jev 语义去重）以及异内容防洪兜底上限。

### 7. 其余全仓审计发现的“半截骨架 / 未接通项”（待排期与取舍）

- **Routine 调度器剩余 3 类空壳**（[routines.ts](../assistant/src/agent/routines.ts#L376-L385)）：`user_task / reminder_check / exploration` 目前全落 `else` 返回死字符串，待决定哪些真做、哪些删掉收敛。
- **遗留 `/api/persona`（`PersonaStore`）去留**（[runtime.ts](../assistant/src/agent/runtime.ts#L563-L571)、[routes_core.ts](../assistant/src/agent/server/routes_core.ts#L345-L374)）：启用 `IdentityStore` 后 `persona_versions` 实际已不进入主对话 System Prompt，待决定下线清理还是重新映射。
- **Telegram 通知推送与 Web 鉴权闭环**（[telegram.ts](../assistant/src/agent/channels/telegram.ts#L97-L131)）：`formatSafeTaskNotification()` 0 处调用（`work.updated` 未接入推送），`verifyWebAuthToken()` 未标记一次性 `used_at` 也未接路由鉴权。
- **L3 评测接入本地真实记忆**（[lab_runner.ts](../assistant/src/eval/lab_runner.ts#L485)、[datasets.ts](../assistant/src/eval/datasets.ts#L29-L38)、[suites.ts](../assistant/src/eval/suites.ts#L38-L115)）：当前检索实验传了 `{ includeLocalHistory: false }` 仅测 8 条内置中文短句，四组消融各 1–3 条样例。
- **物理采集管线 `pipeline/` 与 `assistant/` 合流节奏**：当前 `assistant/src/` 对 `pipeline/`、`data/logs`、`redaction_map`、`pseudonym_vault` 引用为 0（完整方案与采集可用性前置问题已单列，见下方第 11 项）。
- **细粒度元数据与多 Bot 漏接项**：`skills_index.helpful_count / unhelpful_count` 只写不读（[skills.ts](../assistant/src/agent/skills.ts#L127-L135) 检索排序未参考）；`memories.tier` 的 `tentative` 0 处写入且无 `raw_material` 升格接口；`quiet_day_wake`（[main.ts](../assistant/src/main.ts#L549-L558)）只唤醒默认 `primary` Bot 漏掉新建 Bot；`work_session_spawn` 的 `profile: "coding"` 在默认 `balanced_sandbox` 模式下与 `general` 行为完全无差异。

### 8. Skill 体系重做（方向已定：放弃纯关键词匹配；具体方案延后细看）

- **已确认底线**：放弃当前 [skills.ts](../assistant/src/agent/skills.ts#L22-L26)、[skills.ts](../assistant/src/agent/skills.ts#L127-L135) 的 SQLite 2-gram 字面关键词匹配（换种口语就漏召回，且 `skill_search` 还被 `tool_search` 隐藏）。
- **延后细看的内容**：技能目录呈现方式（小规模进静态缓存前缀 vs 大规模接语义召回/Jev）、技能工具精简（`skill_search / load / upsert / run_script` 怎么合并）以及技能生命周期与反馈闭环，体量较大，后面单独过一遍再定。

### 9. 旧工具输出清理改为「冷缓存顺手清 + 阶梯式水位线 + `exclude_tools`」防打穿 Prompt Cache

- **现状问题（已求证源码）**：[runtime.ts](../assistant/src/agent/runtime.ts#L517-L529) 当前采用固定滑动窗口 `RECENT_TOOL_TRACE_MESSAGES = 4`；同一会话工具调用超过 4 轮后，第 5、6、7…轮每次都会把滑出窗口的那条旧工具输出改写为 `[tool output cleared]`，导致前半段历史每轮变化、**每轮都在打穿自己的热 Prompt Cache**。
- **讨论方向（跨供应商通用，借鉴 Anthropic `clear_tool_uses` 的 `trigger + clear_at_least + exclude_tools` 思路）**：
  - 改为持久化单调递增的清理水位线（如 `tool_clear_cutoff_message_id`），热缓存期间冻住历史不随新轮次滑动改写；
  - 仅在两类时机推进水位线：① 距上次模型调用已超过缓存保活窗口（如 > 5 分钟，缓存本已变凉，顺手一次性清理零损失）；② 热缓存期间可清理的旧工具输出累计达到较大门槛（`trigger` + `clear_at_least`，如一次性清掉 ≥ 8k–15k tokens），只打穿这一次以换取后续多轮连续命中；
  - 增加 `exclude_tools` 免清白名单（如 `memory_search`、`skill_load`、`knowledge_read`），避免关键记忆/知识结果被误清后触发模型重复调用；
  - *(注：Anthropic 的 `cache_edits` + `cache_reference` 为 Claude Code 私有未公开机制无法直接复用；若直连 Claude 官方 API，可按需评估是否额外接入公开 Beta 的 `clear_tool_uses_20250919`。)*

### 10. 上下文压缩架构取舍：入口统一 Spill + 跨模型明文 Checkpoint vs 按厂商接原生压缩

- **现状边界（已求证源码）**：
  - 当前大输出落盘仅做在 `sandbox_bash`（[sandbox_tools.ts](../assistant/src/agent/tools/sandbox_tools.ts#L76-L82)），`web_fetch / knowledge_read / workspace_read / MCP` 等未做统一可逆 Spill；
  - [rolling_context.ts](../assistant/src/agent/rolling_context.ts#L42-L45) 与 [gateway.ts](../assistant/src/kernel/gateway.ts#L174-L177) 的客户端滚动压缩仅压“当前用户消息之前的历史轮次”，且 `work_only` 模式下直接跳过（单次长任务跑几十步工具的 Worker 目前无法触发压缩）。
- **待讨论的减法方案（对比接多家厂商原生压缩）**：
  - **统一“写入即 Spill”**：在工具网关层对任意超阈值输出（如 > 2–4KB）直接落盘留路径句柄 + 预览，进历史后只追加不篡改（与第 9 项冷热清理水位线协同），减少压缩触发频率；
  - **一套跨模型明文 Checkpoint 兜底（覆盖长 Worker）**：坚持本地可读、可审计、切模型零迁移成本的统一明文 Checkpoint，补齐 Worker 单轮多步压缩盲区；
  - **厂商原生压缩定位为可选加速件**：暂不把 OpenAI Responses API `encrypted_content`（强绑定 OpenAI 且黑盒不可跨厂商）或 Anthropic `compact_20260112` 渗进核心 `runtime`，待实测明文 Checkpoint 确实扛不住长上下文时，再评估是否仅在单个 Provider 内部作为可丢弃缓存优化层接入。

### 11. 7×24 录音与健康数据：先攻克采集可用性 + 后台轻量模型实时提炼入外部笔记

- **现状与前置前提（实测反馈 + 源码核查）**：
  - 当前 `WatchApp → CompanionApp → pipeline/` 的采集与转写链路实测效果较差、处于几乎不可用状态，且 `assistant/src/` 目前对该管线及 `data/logs`、`pseudonym_vault` 0 引用。
  - **必须先补前端质量再谈下游智能**：在麦克风收音清晰度、后台掉线率、电量与 ASR 转写准确率达标之前（不排除重新评估采集形态或硬件方案），下游堆再多筛选模型都只会“垃圾进、垃圾出”。
- **已初步对齐的信息流向（“随身秘书”定位，不直写主对话上下文）**：
  - **否决“直接实时塞进 Companion 聊天上下文”**：5 分钟裸转写噪声极高、容易把日常闲聊话题污染成流水账，且会频繁改写历史打穿 Prompt Cache、挤占窗口。
  - **改为“后台轻量模型实时提炼 → 外部状态笔记本 → 主对话按需薄带入”**：
    1. **0 成本硬门槛**：静音/极短无效片段直接丢弃，按静默边界把连续对话拼成完整段落（避免 5 分钟硬切把一句话砍成两半）；
    2. **轻量旁路模型实时提炼**（可与第 4 项 Jev 或低成本小模型结合）：实时判断片段是否值得记录，将有价值信息（约定了什么、待办、关键对话要点、情绪/压力转折）追加/折叠进轻量外部笔记（如 `TODAY.md` 控制在 ~500–800 Token 的今日滚动简报 + 结构化 `open_loops` 待办）；
    3. **主对话按需消费**：平时 Companion 只在动态段 `[TURN CONTEXT]` 末尾极薄地带上 `TODAY.md` + 今日生理趋势摘要（不污染前半段静态缓存前缀），需要查原话时再通过工具按时间戳回查脱敏原始记录；仅显式打点/唤醒或明确紧急事件才走 Fast Path 主动打断。
- **待拍板细节**：
  - 前端采集方案怎么拉到“日常可用”（继续优化 Watch 端 + ASR/降噪，还是评估其他硬件/采集入口）；
  - 传输通道演进：当前本机已跑 Cloudflare Tunnel 实时加密透传（`r2_relay.enabled = false`），需评估是否补齐 Cloudflare R2 离线收件箱（解决 Mac 合盖休眠期间返 502/530 导致的堆积），以及是否试验“手表录音进程存活时优先直传 Tunnel、失败退回手机兜底”；
  - 旁路提炼模型选型（本地小模型保隐私 vs 云端轻量模型保理解质量，以及是否由 Jev 先做“值不值得记”的一级过滤）；
  - 出云隐私闸门档位（全量经 `pa-privacy` 假名映射+本地还原，还是按 `full_trust` 仅拦截密钥与 `#private` 片段）。

### 12. 免手持语音唤醒与语音回复（Watch 抬手场景 & iPhone 洗澡场景）

- **目标场景**：
  1. 双手拿着东西时，抬手通过 Apple Watch 语音唤醒并直接听手表语音回复；
  2. 洗澡等无法触屏场景，直接喊一声唤醒 iPhone 进行语音对话。
- **已核查的现状与系统硬边界**：
  - **仅手表端有录音，手机端 0 录音代码**：[CompanionApp/Info.plist](../apps/CompanionApp/Info.plist#L39-L43) 仅有 `fetch / processing` 后台模式，无麦克风采集逻辑；只有 [WatchApp/Info.plist](../apps/WatchApp/Info.plist#L23-L28) 声明了 `UIBackgroundModes: audio`。
  - **24h 录音 ≠ AOP 硬件级低功耗保活**：Apple 不向第三方开放 Always-On Processor（AOP）；[WatchAudioRecorder.swift](../apps/WatchApp/WatchAudioRecorder.swift#L560-L565) 的 `AVAudioEngine` 跑在主 CPU 上，`powerSavingEnabled` 只是静音时跳过编码/写盘/传输的软件省电，且后台随时可能被 watchOS 中断或暂停（见 [syncEngineHealth()](../apps/WatchApp/WatchAudioRecorder.swift#L489-L496)）。
  - **手表外放回复的硬件/会话约束**：当前手表会话设为只录不播的 `.record`（[WatchAudioRecorder.swift](../apps/WatchApp/WatchAudioRecorder.swift#L458)）；免蓝牙耳机直接从手表扬声器播报 TTS 需切 `.playAndRecord`、处理防自唤醒，且硬件要求 **Apple Watch Series 10 / Ultra 2 及以上（watchOS 11+）**。
- **候选落地路线（待拍板组合）**：
  - **iPhone 洗澡场景**：不建议为唤醒词常开 24h 后台录音；优先接入 **Siri `AppIntents`（`AppShortcutsProvider`）** 借苹果原生 AOP 在锁屏下免手持唤醒（受 Siri 约 30 秒超时与固定指令前缀限制，适合短问答与快派单），或辅以进浴室前手动开启的前台语音待命模式。
  - **Apple Watch 抬手场景**：
    - *路线 A（依赖系统入口，最稳省电）*：抬腕说话 / Hey Siri 走 `AppIntents`，或结合单手互点两下（Double Tap `.handGestureShortcut(.primaryAction)`）/ Ultra 操作按钮直接起录。
    - *路线 B（复用现有 24h PCM 流）*：前提是第 11 项先把手表的后台录音稳定性与续航跑通；在此基础上于现有 `installTap` 回调（过 `-38 dBFS` 阈值后）顺手挂极轻本地唤醒词检测，边际功耗低，但稳定性与 24h 录音强绑定。
  - **语音链路配套**：确定 TTS 合成位置（Mac 端生成流式音频回传 vs 端侧 `AVSpeechSynthesizer` 兜底）以及超时/长任务时的先语音回执再异步播报策略。

### 13. ✅ 已修复：`main.ts` 中 `web_distill` 的 `cacheLane` 分车道传递

- **已修复并入测试**：已将 `web_distill` 的 `cacheLane` 放入 `metadata: { cacheLane: "web_distill" }`，并在 [step4_polish_wave1.test.ts](../assistant/tests/step4_polish_wave1.test.ts) 补齐回归断言（确认发出 `${sessionId}:web_distill`）。

### 14. Worker 编排层演进：保留白盒通用 Worker + 接入外部 Coding Agent 与分级权限（已出方案草案，待跑阶段 0 探针）

- **完整方案文档**：[WORKER_ORCHESTRATION_PROPOSAL.md](./WORKER_ORCHESTRATION_PROPOSAL.md)（2026-12-09 三方圆桌第 1–10 轮收敛，尚未改业务代码）。
- **核心架构决断**：
  1. **不照搬 Orca / T3 Code 控制面，也不外包 Companion 主体**：主对话、人格、记忆、`CompanionKit` 界面与 `Kernel` 全部坚持自研留在自己应用内；保留复用 `AssistantRuntime` 的白盒内置 Worker 负责个人生活事务、PIM、FastPath 与可控消融；
  2. **薄编排层权责物理拆分**：确定性运行时外壳（进程生命周期、审批透传、禁区锁死、取消回收）归 `src/kernel/`（不可自演化）；编排策略（任务路由、上下文/经验 Brief 装配、结果反思）归 `src/agent/`（白盒可演化）；
  3. **分级权限与防翻车兜底**：Companion 权限由我们 `Kernel` 全权管；外部 Coding Agent 复用原生机制，读走黑名单（普通参考目录免审批直读，核心禁区 `"none"` 内核锁死）、写按用户授权范围，审批支持「人工审批 / 模型代审（原生 `auto_review`，定位提效而非硬防线）/ 放手自动」，叠加草稿副本或任务前恢复点（复用 [sandbox_workspace.ts](../assistant/src/agent/sandbox_workspace.ts)）；
  4. **L3 RSI 两阶段隔离与指标分账**：阶段 1 由外部 Coding Agent 在“家目录整棵 `"none"`、仅放开干净副本”的严格 Profile 下产出跨文件 `src/agent/**` 补丁，阶段 2 100% 回到现有断网 Seatbelt [lab_runner.ts](../assistant/src/eval/lab_runner.ts) 客观盲测与 `TrialGuard` 自动回滚；明确区分「内生 RSI / 工具辅助 RSI / 外源能力提升」。
- **下一步唯一前置（阶段 0 独立探针 · 零侵入）**：针对本机已装的 `codex-cli 0.147.0`（已实测原生 `-P` Profile 支持 `"/"="read"` + 工作区 `"write"` + 禁区 `"none"`）跑独立脚本验证 3 个悬案——① `auto_review` 是否会绕过 Adapter 内部直批 `unsandboxed` 脱离禁区；② 广泛写授权 + 禁区 `"none"` 防符号链接/子进程/MCP 逃逸；③ `codex app-server`（`[experimental]`）结构化审批透传、强杀取消与 L3 补丁直喂 `LabRunner`。

### 15. Topic 话题索引、上下文组装与 Mac 右栏（2026-12-14，方向已定，算法暂缓）

**已定边界**：保留一条连续的主对话和可长期回访的旁聊。Topic 是可重建的关联索引，不是独立会话、长期记忆或检索边界。一条消息可关联零个或多个话题。话题匹配只影响候选排序，不能整包载入同话题历史，也不能排除其他话题的相关内容。第 10 项解决上下文如何压缩，本项解决每轮选哪些内容。

**本轮重构只核对基础能力，不把自动分话题作为上线前提：**

- [ ] 核对主对话原文、旁聊及其锚点的持久化和稳定 ID；消息、文件、任务、旁聊、记忆页之间可按 ID 多对多关联。重建索引不改原文、不丢用户固定项。
- [ ] 保持上下文组装可替换。先建立无 Topic 基线：人设与用户画像、近期对话、按需检索的历史片段与 LLM Wiki 记忆，按相关性去重并控制预算。Topic 缺失、低置信或不可用时仍能正常对话。

**后续实现（Mac 第 31 版仅为交互原型）：**

- [ ] 区分延续、临时插话、切换和重回旧话题；不确定时允许暂不归类。模型建议语义关联，程序校验对象、维护任务状态和用户选择。是否随回复提取、异步分析或另用模型，留待评测。
- [ ] 右栏随话题更新文件、旁聊和相关记忆。手动固定项、未完成任务、待确认事项跨话题保留；无关项仅淡出，回来时恢复旁聊草稿与关联内容。阅读详情或输入旁聊时不强制切走。右栏可见不等于每轮都要注入模型。

**专项研究（积累真实对话后再决定是否启用）：**

- [ ] 用同一批对话回放对比「无 Topic」和「Topic 辅助排序」。记录相关信息召回、无关内容干扰、误切换、Token 消耗与响应延迟。若无稳定收益，保留无 Topic 方案。
- [ ] 覆盖误拆（同篇短文换称呼后继续写）、误合（两篇短文都在改标题）、临时插话（写作中问天气再回来）、跨话题联想（设计个人网站时沿用 Alcor 的审美偏好）。据此再评估自动合并、拆分、纠错与重建策略。

---

## 阶段落地速览（2026-12-14 更新；2026-12-16 实时进展见 [PROGRESS.md](./PROGRESS.md)）

- ✅ **极简黄金核大重构（Waves 1–4）**：已完成并冻结重构（见第零节与 [README.md](../README.md)），后端 `6,496` 行 / 6 表 / 0 npm 依赖，Swift `6,406` 行，`bun run verify`（101 项）+ `pytest`（19 项）全绿；正式转入 **2 周真实日常使用期**。
- ✅ **清单 1、3、13 核心主干能力**：Companion/Worker 拆分、Side Chat 锚点与自动沉淀、Worker 澄清与审批续跑（含失败/超时回传、`unknown_side_effect` 核实流、取消自动过期审批）、`web_distill` 分车道均留在最小黄金核内。
- ⏸ **清单 2、4–12、暂退进阶模块**：按第零节表格暂退待办（`pre-refactor-baseline` 留底），2 周日常使用后再按真实痛点通过 4 个扩展插槽逐项排期。
- 📋 **清单 14（外部 Agent 编排层与分级权限）**：已沉淀为 [WORKER_ORCHESTRATION_PROPOSAL.md](./WORKER_ORCHESTRATION_PROPOSAL.md)，底层 `TaskExecutor` 插槽已就位，后续可随时先跑零侵入「阶段 0 独立探针」。
- ⏸ **清单 15（Topic 与动态右栏）**：保留第 31 版交互方向；先核对无 Topic 基线，自动分话题和跨话题检索评测留待后续。

### 2026-12-15 · Mac 工作区细节（未定稿，暂缓）

- lelele 试用后不接受当前方案。保留现版作对照，后续对照 Mac 59 单独调整，不把这一版当作设计基准。
- 任务详情：第一眼看不清任务在做什么。重新梳理进展、补充、任务控制、来源与时间的主次。
- 「…已完成」反馈：先请 lelele 指认具体触发场景，区分系统通知、顶栏提示和提醒操作反馈，不要再用新建提醒弹窗代替这个问题。
- 新建提醒弹窗也未定稿；后续单独验证信息密度和确认流程，保留已认可的滚轮手感。

### 2026-12-16 · Mac 59 + 61 版 UI 重构收官补充

- 已完成 Mac 端按 Mac 59 基线 + 61 版星轨跃下深度拨盘的原生 SwiftUI 重构，并补齐全部 7 类真实配置项与「服务商」独立入口（详见 [PROGRESS.md](./PROGRESS.md)）。
- 上述 2026-12-15 的工作区任务详情主次、「…已完成」反馈触发场景与新建提醒弹窗信息密度仍保留为真机试用期重点观察项，待实际使用反馈后按需细调。

---

### 2026-12-17 · 第二轮对抗审查（`787fb2d`）延后排期项（`S02 / S03 / S09 / S10`）

> 说明：针对 `refactor/backend-v1` @ `787fb2d` 第二轮独立对抗审查的 10 项发现，已当轮修复并回归验收第 1 档 6 项（`S01` 工作区 `private/` 规范化受限隔离、`S04` Watchdog/ACP 过期审批防死锁与拒批、`S05` Bark 监听 `inbox.updated`、`S06` Swift UI 记忆删除/空纠偏接通 T5 清洗、`S07` 清单备份纳入 `routines.json` 并重载、`S08` 压缩与 Worker 汇报拦截截断 `finishReason`）。以下 4 项按产品节奏记入待办，后续按需排期收口：

- [ ] **`S02`（P1 · 多端同步）局部遗忘后语义收敛未对齐文件哈希 + 重同步不更新已有 `side_chats`**
  - **位置**：[markdown_vault.ts](../assistant/src/agent/cognition/markdown_vault.ts#L1371-L1391)、[db.ts](../assistant/src/kernel/db.ts#L910-L936)
  - **问题**：两端独立跑 `enforceRevocationsOnDisk()` 后内容语义一致但 `updatedAt`/`syncClock` 不同，导致磁盘 `contentHash` 分叉；`semanticSig` 仅返回 `unchanged` 不收敛哈希，下一次正常更新必触发假 `.conflict.*.md`。另 `importRemoteSessionIfMissing` 遇已有会话直接早退，不会同步更新对端 `side_chats` 标题、状态和蒸馏总结。
  - **验收方向**：`semanticSig` 命中时按确定性平局规则收敛至同一 `contentHash`（并将 `evidence` 纳入语义签名）；`importRemoteSessionIfMissing` 按较新 `updatedAt` 更新 `sessions.title/status` 与 `side_chats.topic/status/distilled_summary/distilled_refs_json`。
- [x] **`S03`（P1 · 自动学习上下文）`listMessagesAround` 漏选隐式 `rowid` 致同毫秒乱序 + 宽批次丢弃新消息紧邻上文**（已于 `feat/backend-observability` 修复并纳入 `foundation_hardening.test.ts`）
  - **位置**：[db.ts](../assistant/src/kernel/db.ts)、[learning_worker.ts](../assistant/src/agent/orchestration/learning_worker.ts)
  - **修复结果**：`listMessagesAround` 全部 4 条 SQL 显式 `SELECT rowid AS _rowid, *` 并按 `_rowid` 排序；`LearningWorker` 按消息数量（≤8）、时间间隔（≤30 分钟）与 `rowid` 跨度（≤40）拆桶，确保后一条短回答始终携带紧邻问句。
- [x] **`S09`（P2 · 自动学习容错）重试中的失败学习事件仍与健康新消息合并成批**（已于 `feat/backend-observability` 修复并纳入 `foundation_hardening.test.ts`）
  - **位置**：[learning_worker.ts](../assistant/src/agent/orchestration/learning_worker.ts)
  - **修复结果**：凡 `event.retryCount > 0` 的重试事件改走独立批次键 `retry:<eventId>` 隔离执行，不再与健康新消息合并成批。
- [ ] **`S10`（P2 · 10 万行性能）`reviseMessage` 与 `supersedeMessagesFrom` 仍全表扫 `db.listMessages`**
  - **位置**：[routes.ts](../assistant/src/agent/server/routes.ts#L243)、[db.ts](../assistant/src/kernel/db.ts#L922)
  - **问题**：在 10 万条消息的主会话中编辑/重试最后一条消息仍触发 2 次全表扫（加载 200,004 行，~370ms）。
  - **验收方向**：`reviseMessage` 改为 `db.getMessage(id)` + 有界索引邻近查询；`supersedeMessagesFrom` 直接按 `(created_at, rowid) >= (?, ?)` 做 SQL 范围更新。

### 2026-12-17 · 体验复审（`330d032`）观察项（`UX7`）

> 说明：`UX1–UX6` 已当轮落地修复（去正则澄清误恢复、统一 `memory_search` + 活跃实体目录、新增 `conversation_history` + 滑出草稿索引、长目标消息完整分段覆盖、网页搜索前用户原话独立入队学习与网页/助手回复隔离、默认输出上限提至 4096 + Swift 截断续写提示）。以下 1 项保留观察，待真实日常使用数据后再调参：

- [ ] **`UX7`（观察项 · 自动学习防抖合批频率）**
  - **位置**：[main.ts](../assistant/src/main.ts#L261)（默认 5 秒防抖合并窗口）
  - **现状**：快速连发 3 条合并为 1 批，间隔 > 5.6 秒则分批触发。先在真实日常聊天中收集延迟与模型费用，再决定是否调整窗口或按空闲触发。

### 2026-12-17 · 自然语言与硬编码规则专项审查（`78d7ebc`）后排项（`E / G`）

> 说明：专项审查的 `A`（停一下/先别发暂停止血 vs 取消终态拆分）、`B`（禁止模型自由 `list` 写入序号快路径）、`C`（删除 `hasPositiveContextEvidence` 正则升级，仅复用任务内已确认记录）、`D`（`update` 默认保留 `pendingClarification` 并支持 `remainingQuestion` / `clearPendingClarification`）与 `F`（`domain` SQL 下推 + 翻页防挤出）已当轮收口。以下 2 项按优先级记入待办：

- [ ] **`E`（候选偏好召回策略 · 词项数阈值）**
  - **位置**：[cognitive_index.ts](../assistant/src/agent/cognition/cognitive_index.ts#L548)
  - **现状**：未指定 `domain` 时短查询（1 词）比完整长句更容易命中单次观察 `candidate`（如“键盘”命中而“给我推荐一把键盘”未命中，“这件外套的羽毛图案怎么洗”反而命中）。后续结合物品类别/场景分类与反例机制统一升级，不硬补词表。
- [ ] **`G`（冻结区 `pipeline/` · MLX Whisper 幻觉短语过滤）**
  - **位置**：[processor.py](../pipeline/audio/processor.py#L512)（`is_hallucinated_segment`）
  - **现状**：含“字幕由”的高置信度正常口语（如“视频的字幕由小陈来做，周五交付。”）会被整段丢弃。因 `pipeline/` 处于冻结区暂不修改，后续解冻手表录音采集管线时改为将短语仅作辅助信号，结合静音、重复率与置信度联合判定。
