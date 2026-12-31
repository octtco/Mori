# Alcor（Personal Agent）后端重构方向与目标对齐简报（供跨模型评审）

> **文档日期**：2026-12-16  
> **当前仓库分支**：`refactor/minimal-core`（尚未动代码，处于“彻底讨论清楚再动工”阶段）  
> **文档用途**：汇总本轮围绕「实现一个真正越用越好用的个人助手」达成的目标、现状诊断、SDK/Harness 边界与整体骨架草案，便于交给 GPT 等外部模型做独立挑刺、压力测试与下一步深水区设计。

---

## 一、项目现状与核心痛点（基于当前仓库代码实测）

### 1. 当前形态与工程基线
- **产品形态**：本地优先、单用户常驻的个人伴侣与后台事务助理 **Alcor**，包含 Bun + TypeScript 后端（`assistant/src/`）与原生 macOS SwiftUI 客户端（`apps/MacApp/` + `apps/CompanionKit/`，Mac 59 + 61 版星轨拨盘 UI 刚重构收官）。
- **范围边界**：7×24 Apple Watch 录音与 HealthKit 采集管线（`pipeline/`、`apps/WatchApp/`、`apps/CompanionApp/`）**本轮暂冻结、不纳入本次后端重构范围**。
- **后端实测体量（32 个 TS 文件 / 8,547 行）**：
  - `src/kernel/`（严格 4 文件 / 1,832 行，不可自改底座）：`db.ts`（6 张 SQLite 表 + `VACUUM INTO` 热备与恢复暂停态）、`gateway.ts`（预算原子预留 + 隐私出站矩阵 + Prompt Cache 分车道）、`tool_gateway.ts`（权限策略 + 副作用状态机 + `unknown` 核实 + SSRF/密钥硬拦）、`cred_broker.ts`（macOS Keychain 凭证代理）。
  - `src/agent/core/`（1,490 行）：手写主循环 `turn_loop.ts`、`context_builder.ts`（含单调 Prompt Cache 工具清理水位线）、`tool_executor.ts`、`rolling_context.ts`、`chat_controls.ts`。
  - `src/agent/providers/`（883 行）：0 第三方 npm 依赖手写 3 套协议（`openai_responses` / `anthropic` / `chat_completions` + `mock`；Gemini 目前走兼容协议，无原生 Google GenAI 适配）。
  - `src/agent/identity/` + `memory/`（632 行）：磁盘真源 `SOUL.md / STYLE.md / USER.md / AGENTS.md` + `FileMemory V1`（`memories.md` + `corrections.md` + Git 快照）。
  - `src/agent/execution/` + `tools/` + `server/`（3,064 行）：旁聊 `SideChat`、后台 `WorkSession`、定时 `Routines`、通知/Bark、`workspace`、`macos_pim`、`web_tools`、`browser_tools`（`EgoLiteBrowserAdapter`）、HTTP + WebSocket。
  - **门禁现状**：`bun test` 199 项全绿，含 `arch_guard.test.ts` 永久守卫（4 文件 kernel 单向依赖、0 第三方 npm 依赖、最多 6 表、TS↔Swift DTO 与 WS 契约校验）。

### 2. 历史教训与当前断层
- **历史两极教训**：
  1. 早期 v0.2 曾一次性铺开十几个模块（MCP、Skills、Spaces、Moments、Fast Path、Multi-Bot、Telemetry、LabRunner），结果陷入“写后不读、前后端 DTO 漂移、滑动窗口反复打穿 Prompt Cache、异步状态机竞态”（详见 `docs/ENGINEERING_RETROSPECTIVE.md`）。
  2. 2026-12-11 大瘦身收拢为 `minimal-core`（6 表 + 0 依赖）后系统变得干净可靠，但**几乎裁空了所有“越用越好用”的成长引擎**。
- **为什么现在“能用，但还不会越用越好用”（已核实代码事实）**：
  1. **学习闭环空挂**：`main.ts` 给 `AssistantRuntime` 预留了 `lifecycleHooks`（`onTurnCompleted` / `onIdle`），但生产启动未挂载任何消费逻辑；`db.ts` 的 `updateTurnTraceSignal` 全仓 0 处调用，`turn_traces.outcome_signal` 永远停留在 `"normal"`，记了 `recalledMemoryIds` 却从不验证召回是否真的帮上忙。
  2. **记忆停留在静态 2-gram 文本**：`FileMemory` 仅靠中英文 2-gram / 子串匹配召回、依赖模型临场调 `memory_write`；`scope` 字段仅拼进关键词搜索文本，没有适用范围/时效控制（无法防止一次性要求污染长期偏好）；且后台 `work` 会话默认只召回 `["task_lesson", "fact"]`，**不召回 `preference`**，主聊里纠过的偏好传不到干活的执行器。
  3. **缺少程序性能力复利**：旧 `skills` 撤出后，重复成功的复杂流程、工具排障经验、输出模板无法沉淀为可复用/可淘汰的技能或工作流。
  4. **主聊与执行边界未彻底收口，且长历史可扩展性不足**：主聊与 Worker 工具集仍高度重叠；历史读取仍整会话读出再截断，缺乏面向万级/十万级消息的精准关联检索机制。

---

## 二、重构北极星目标与验收标准

### 1. 产品定位与优先级
- **第一优先级：好用（真实日常体感 > 理论洁癖）**。
- **定位重心**：**伴侣交互外壳 + 强执行编排内核**——平时是自然、连贯、懂你的个人伙伴（负责思考、记录、简单高隐私事务），交代复杂/工程/调研任务时能调度顶级执行器跨多轮可靠交付。
- **五大核心成长诉求（全部纳入长期蓝图，按飞轮逐层落地）**：
  1. **更懂我、少重复交代**：偏好/背景/纠错分清适用范围（全局长期 vs 某类任务/项目 vs 一次性要求），且主聊与干活的执行层都能稳定用上。
  2. **做事更省心、能力复利**：复杂流程、项目约定与踩坑经验沉淀为可复用、可淘汰的技能/工作流，重复任务越做越快越稳。
  3. **长期记忆与跨话题连贯**：积累到数万条消息 + 大量文件与旁聊后，仍能精准接上旧话题与旧结论，且不串台、不拖慢。
  4. **克制的高价值主动性**：记住未闭环事项（open loops）与关键状态变化，该提醒/推进时自然开口，没价值时保持沉默。
  5. **研究型自演化（RSI）**：建设量化归因与离线消融能力，探索受控改进自身策略（但明确接受现实权衡：**“好用”高于绝对实验纯净度**，不因防外源能力“污染”而放弃各家最强原生 Harness）。

### 2. 统一心智模型：唯一复利飞轮
避免再做成 5 个平行膨胀的功能模块，后端所有能力收束到同一条闭环数据流：

```text
交互 / 任务 / 外部事件
   ↓
① 精准上下文装配（只给此刻最相关的偏好、旧事、文件、技能，保护前缀缓存）
   ↓
② 分层执行（Companion 自然对话与高隐私轻事务 ｜ 编排层调度各家原生 Harness 干重活）
   ↓
③ 真实信号捕获（工具成败、用户显式纠错、编辑重发、采纳/忽略、产物修改、未闭环追踪）
   ↓
④ 异步消化与结晶（带范围/时效的认知记忆、可复用 Skill/Workflow、Open Loops、可重建索引）
   ↓
⑤ 归因、评测与淘汰（验证哪条记忆/技能真降低了返工 → 晋升有效的、降权或淘汰无用/添乱的）
   └──→ 回到 ①，形成复利
```

### 3. 可验收的北极星指标与反劣化红线
采用 **「高频真实场景对照（5–10 个标杆任务，第 1 次 vs 纠错后第 3–5 次）」+「离线历史回放定量指标」** 双轨验收：

- **5 项正向指标**：
  1. **同类纠错复发率 ↓ & 过泛化误伤率 ↓**（纠正一次不再重犯；一次性要求不污染无关任务）。
  2. **记忆/技能真实采用率 ↑**（召回后被实际采纳且减少返工的比例，不只看写入条数）。
  3. **重复任务摩擦成本 ↓**（用户补充说明字数、人工介入次数、执行步数与返工率显著下降）。
  4. **长周期精准接续 ↑**（万级/十万级消息 + 文件 + 旁聊规模下的跨周期回溯命中率与抗串台率）。
  5. **主动触达信噪比 ↑**（正向回应/采纳率高，打扰/忽略率低）。
- **3 条反劣化红线**：
  1. **规模不降速**：长历史下首屏与单轮上下文装配保持可控延迟与内存（不再全量扫会话）。
  2. **成本与 Prompt Cache 守底线**：静态前缀缓存稳定命中，后台消化与动态注入不频繁打穿主线缓存，预算硬控不失守。
  3. **安全、可信、可遗忘**：所有学到的偏好/记忆/技能必须可溯源、可纠错、可一键回滚或彻底遗忘；隐私出站与不可逆副作用审批不降级。

---

## 三、已收敛的核心架构方向与关键边界

### 1. 核心决断：不再盲目纯手搓，划清 SDK 与外部 Harness 边界

复盘历史经验，仅靠两个脑子纯手搓底层模型协议、Agent 循环与 Coding Agent 面临大量长尾边角（SSE 兼容、thinking/signature、工具中断竞态、沙箱隔离等），维护成本过高且无产品护城河。本轮拟**正式放开“0 第三方 npm 依赖”与“最多 6 张 SQLite 表”的阶段性束缚**（继续死守 `kernel ← agent` 安全隔离与 TS↔Swift 契约门禁），确立以下清晰分工：

| 层次 | 选型与策略 | 理由与边界 |
| :--- | :--- | :--- |
| **下边界 · 模型协议与基础设施** | 引入 **`pi-ai`**（`@earendil-works/pi-ai`，MIT）+ 官方 MCP SDK / 成熟本地检索组件 | **`pi-ai` 绝不魔改**：吃社区持续维护的 15+ 厂商 / 300+ 模型协议（含原生 OpenAI / Anthropic / Google GenAI / 本地模型），严格关在自研 `KernelGateway` 后，不绕过预算、Keychain 与密级出站矩阵。 |
| **主循环底座（Companion 层）** | 引入 **`pi-agent-core`**（MIT，原生跑 Bun） | **原版钩子优先，真撞墙才用 `bun patch` 维护几十行最小补丁，绝不直接 Fork 往里塞业务逻辑**：通过原生 `streamFn`、`transformContext`、`convertToLlm`、`beforeToolCall`/`afterToolCall`、`steer`/`followUp` 接入 Alcor 的安全、缓存水印与 trace；仅针对“审批卡/浏览器接管后优雅提前收尾、细粒度读写锁、步数耗尽精确状态”这 3 个窄点实测是否需要最小 patch。 |
| **为何不用 `Claude Agent SDK` 做本体** | 明确拒绝作为 Alcor 主体，仅可作侧边界可选执行器之一 | 单厂商锁死 Claude；底层子进程黑盒系统提示词与压缩破坏多模型自由、Prompt Cache 精控与消融可控性；Anthropic 条款禁止第三方编排器借用消费级 Pro/Max OAuth（需走商业 API Key / Console 额度）。 |
| **交互与路由范式** | 参考 **DeepSeek Harness 团队 Super-agent（`dsh-superagent-prototype`，2026-10）** | 吸收其四大核心思想：① 唯一常驻全双工 **Router / Companion** 解决人类注意力瓶颈；② **Context as a Cache**（热信息 Inline，大/旧内容 Spill 留指针，按稳定 ID 走 **Chain of Recall** 逐跳按需回溯）；③ 异步并行任务不阻塞主对话；④ 独立确定性 **Watchdog**（看门狗）防死锁、超限与僵尸状态。 |
| **简单且高隐私任务** | 留在 **Companion 层**（不抛给外部 Coding Harness） | 日历/提醒、`restricted` 私密笔记、`ego-browser` 人工接管、轻量工作区与个人检索留在 Companion 层处理（长步骤私密任务可用同构轻型后台子会话异步跑，复用同一套 `pi-agent-core` + `Kernel`，零额外框架维护成本）。 |
| **重度执行与编码（Worker → 编排层）** | **不做自研 Coding Agent**，改为编排层调用各家原生 Harness，借鉴 **`GUYI-AI/gugu`、`KettuAI/Kettu`、`Orca`、`T3 Code`** | 各家官方 Harness 对自家模型适配最好、效果上限最高。借鉴要点：<br>· **协议统一（`gugu` / `T3 Code`）**：优先用 **ACP（Agent Client Protocol，JSON-RPC 2.0 over stdio）** 统一驱动 `pi-acp` / `codex-acp` / `claude-agent-acp` / `OpenCode` 等，仅对关键原生能力（如 Codex 原生 OS 沙箱 Profile）做极薄扩展；<br>· **强隔离与熔断（`Orca`）**：代码任务按 **Git worktree** 隔离，本地目录任务做 **APFS 快照/副本**，配统一 `ask / reply / done` 协作闭环与熔断器；<br>· **统一资源与审阅门禁（`gugu` / `Kettu`）**：MCP / Skills 在 Alcor 侧统一配置后共享分发；高危动作与代码 Diff 统一转结构化 Human-in-the-Loop 审批卡。 |
| **真正护城河（100% 自研）** | **个人认知与复利引擎 + 不可自改 `Kernel`** | 没有任何通用 SDK/Harness 能替你做“越用越懂你”。记忆、偏好、技能、纠错、上下文装配与归因评测的唯一真源必须 100% 留在 Alcor 侧。 |

### 2. 目标架构全景与“防记忆割裂”桥接机制

为了防止“多 Harness 编排”导致你的偏好传不到外部执行器、踩坑经验随子进程销毁流失，确立 **「向下投影 + 受控只读 MCP 回查 + 向上回收」** 机制：

```mermaid
flowchart TB
    UI["Alcor 原生客户端 (Mac / 后续 iPhone)\n唯一连续主对话 · 旁聊 · 工作区产物/Diff · 审批收件箱 · 认知与记忆"]

    subgraph Brain["Alcor 核心大脑（100% 自研 · 唯一真源）"]
        Comp["Router / Companion 层\n(基于 pi-ai + pi-agent-core)\n日常陪伴 · 简单高隐私事务 · 任务分诊 · 自然汇报"]
        Ctx["Context as a Cache 装配器\nInline / Spill · Chain of Recall 跳查图 · Prompt Cache 水位线"]
        Cog["认知与复利引擎\nSOUL/STYLE/USER/AGENTS · 分层记忆 · Skill/Workflow 结晶\n信号捕获 · 异步消化 · 离线回放与归因淘汰"]
        Pro["克制主动性引擎\nOpen Loops 到期追踪 · 事件过滤 · 免打扰与退避护栏"]
    end

    subgraph Orch["重执行编排层（借鉴 gugu / Kettu / Orca / T3 Code）"]
        Adapter["ACP 统一协议客户端 + 薄原生扩展 + 隔离管理 (Git worktree / APFS)"]
        MCP["Alcor 受控只读上下文 MCP Server\n(仅按任务密级暴露相关历史/偏好/Skill 回查)"]
        Ext["各家原生 Harness\nCodex / Claude Code / Pi Coding Agent / OpenCode ..."]
    end

    subgraph Kernel["Trusted Kernel（100% 自研 · 不可自改）"]
        Store["真源存储 (SQLite + FTS/索引 + Markdown + Git/热备)"]
        Guard["隐私出站矩阵 · Keychain 凭证 · 原子预算 · 副作用状态机 & 审批 · Watchdog 看门狗"]
    end

    UI <--> Comp
    Comp <--> Ctx
    Ctx <--> Cog
    Pro --> Comp
    Comp -->|"① 派单前向下投影 Task Brief\n(偏好/约束/适用 Skill)"| Adapter
    Adapter <--> Ext
    Ext -.->|"② 执行中按需只读回查"| MCP
    MCP --> Ctx
    Adapter -->|"③ 收工后向上回收\n(完整产物 / Diff / ACP 事件流 / 验收反馈)"| Cog
    Adapter -->|"汇报素材"| Comp
    Comp <--> Kernel
    Adapter <--> Guard
    Cog <--> Store
```

---

## 四、尚未拍板的核心问题（欢迎 GPT 重点挑刺与一起深挖）

以下 6 组问题尚未进入最终方案定稿，最需要犀利反驳、漏洞排查与具体工程落地建议：

1. **整体架构压力测试**：
   - 这套「Super-agent Router/Companion + `pi-ai`/`pi-agent-core` + ACP 多 Harness 编排 + 自研认知复利引擎」是否存在**隐蔽的复杂度爆炸点**或过度设计？有没有更简洁的切分方式？
   - “简单且高隐私任务留在 Companion 层（含同构轻型后台子会话）”与“重度任务走外部 Harness 编排层”的路由判定，在真实日常里会不会经常出现模棱两可、分诊错位（该轻的派重了、该重的卡在主聊了）？
2. **「越用越好用」认知引擎的核心数据结构与机制（最核心待设计项）**：
   - **范围与时效分层**：怎样设计记忆 Schema 与写入/更新门禁，才能稳定区分“全局长期偏好”、“某项目/某类任务约定”和“本次一次性要求”，彻底避免**过泛化误伤**和**记忆互相打架**？
   - **程序性知识（Skill / Workflow / Task Lesson）闭环**：如何从一次成功任务或用户纠错中提炼出真正可用的技能/经验？触发检索靠什么（小规模进静态前缀目录 vs 语义/Jev 路由 vs Chain of Recall）？怎么量化验证并自动淘汰“没用甚至添乱”的经验？
   - **外部 Harness 轨迹“向上回收”**：Codex / Claude Code 跑完一个任务可能产生几百步工具日志，如何低成本、高信噪比地提炼出真正值得沉淀的长期经验，而不把一次性项目噪音写脏记忆库？
3. **Context as a Cache + Chain of Recall 在个人助手中的落地细节**：
   - Super-agent 论文中面向代码仓库（Issue/PR/Ticket/Worker）的 **Inline / Spill + Chain of Recall**，迁移到个人助手（连续十万条主对话 + 旁聊 + 工作区文件 + 记忆 + 后台任务）后，对象图（节点类型、边关系）与存储引擎（SQLite + FTS5 + 向量 vs 纯图指针 + Markdown）怎么设计最稳、最不破坏 Prompt Cache？
   - 长期对话中，何时应该用模型主动调工具做“Chain of Recall 跳查”，何时应该在请求前由装配器做低延迟预取？
4. **ACP 协议与多 Harness 编排的现实踩坑点**：
   - 当前 `codex-acp`、`claude-agent-acp`、`pi-acp` 等生态在实际落地中，在**中途 `steer`/补充要求、权限审批暂停与跨小时恢复、进程树强杀防孤儿、Mac 休眠/服务重启恢复**上有哪些已知限制？是否需要保留原生协议直连（如 `codex app-server`）作为主通道而非纯靠 ACP？
   - 外部 Harness 接入 **Alcor 只读上下文 MCP Server** 是否会引入新的间接提示词注入/隐私越权面，如何做最小权限隔离？
5. **`pi-agent-core` 集成细节**：
   - 用原版 `pi-agent-core` 承接 Companion 主循环时，上述 3 个潜在摩擦点（审批卡/浏览器接管后优雅提前结束循环、读写锁并发、步数上限精确状态）有没有更干净的零 patch 做法？
6. **分期落地与验收路线**：
   - 为了彻底杜绝 v0.2“一口气铺太大烂尾”的教训，**Phase 1 / Phase 2 / Phase 3 应该如何切分**，才能在最短周期内先拿到“真的比昨天更好用”的可感知正反馈，并跑通第一版高频真实场景对照 + 离线回放评测？
