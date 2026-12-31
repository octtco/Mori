# 早安！Alcor 后端深度调研与 V1.3 架构定稿晨间总览（2026-12-16）

> **执行纪律确认**：严格遵守「今天先不改」，**0 行业务代码变动**，所有产出均沉淀为 `refactor/backend-v1` 分支上的结构化研究报告与架构规格书。  
> **协作方式说明**：检查右侧三方圆桌当前未连 ChatGPT 网页，因此改由 **4 路并行专业调研子代理** 完成一手联网/源码调研，再用 **1 路独立反附和红队主架构师子代理** 对 V1.3 初稿做全量代码级压力测试，并已将查出的全部 8 项 P0 + 4 项 P1 漏洞修复落地。

---

## 一、交付物直达导航（按推荐阅读顺序）

1. **本文档 · 晨间 3 分钟总览**（先看核心发现 + 3 个需要你拍板的取舍）
2. **[BACKEND_ARCHITECTURE_SPEC.md](./BACKEND_ARCHITECTURE_SPEC.md)（V1.3 · 红队修订版）**：整合 V1.2 + Companion/Router 合一 + Topic 软索引 + 记忆存储边界 + Harness UX 原语 + 红队全量修复后的权威规格书
3. **[MEMORY_ARCHITECTURES_2026.md](./research/MEMORY_ARCHITECTURES_2026.md)**：2025–2026 年 4 大流派 15 套前沿/实用个人 Agent 记忆架构一手调研与 Alcor 选型蓝图
4. **[HARNESS_UX_ENGINEERING_TEARDOWN.md](./research/HARNESS_UX_ENGINEERING_TEARDOWN.md)**：Claude Code / Codex CLI / Pi / Amp / Cursor / Cline / OpenCode / Manus / DeepSeek Super-agent / OpenClaw / Gemini CLI / Goose / Devin 2.0 体验工程深度拆解 + Alcor Mac 59/61 专属过滤清单
5. **[RED_TEAM_AUDIT_V1.3.md](./research/RED_TEAM_AUDIT_V1.3.md)**：独立红队对 V1.3 初稿查出的 8 项 P0 + 4 项 P1 代码级漏洞原始台账与关闭记录

---

## 二、昨晚最震撼、最具杠杆的 6 条硬核发现

### 1. 记忆领域 2026 的真正分水岭：Prompt Cache 友好度 + 类型隔离 + 双时态
- **Mastra Observational Memory** 证明了传统每轮 Top-K RAG 往系统前缀塞片段既伤效果又每轮打穿 Prompt Cache；用**追加式带日期观察日志**（三日期模型 + 🔴/🟡/🔵 重要度）在 LongMemEval 上跑出 **94.87%** 且成本最高降 **10×**。
- **Claude Code Auto-Memory / Auto-Dream**（`MEMORY.md` 严格 ≤200 行/25KB + 4 阶段空闲整理）与 **OpenClaw + QMD**（Markdown + SQLite FTS5 + `sqlite-vec` + 压缩前静默 `NO_REPLY` 刷写）是本地 Mac 最稳的工程范式；**Karpathy LLM Wiki** 宏观综合强但存在“幻觉复利”与“丢失精确细节”，必须锚定 `sourceRefs` + 原文 FTS5 兜底。
- **Zep/Graphiti（四时间戳双时态）+ Hindsight（四网络分离）+ Supermemory（Static/Dynamic & Fact/Derivation）** 共同印证了解决「买了 Nut75 → 换了键盘」与「喜欢羽毛不污染无关购物」的铁律：历史情景不可变、当前状态用 `valid_to` 关闭、单次推断留候选不混同明确规则。
- **反面警示**：放弃用整仓 `.git` 存个人记忆（单条彻底遗忘会炸掉无关历史），改按条目保留 5 版轻快照 + 备份外最小撤销墓碑。

### 2. 成熟 Harness 拉开体感差距的不是 Loop，而是 8 项“暗功夫”
- **审批疲劳的硬数据**：Anthropic 实测人工逐条弹窗会被盲点同意 **~93%**；给 Bash 加上 OS 级沙箱（macOS Seatbelt + Unix Socket 代理）直接砍掉 **84%** 弹窗；高阶 Auto Mode 用 **Reasoning-Blind 分类器**（只看用户消息 + 工具原参数，彻底剥离模型辩解与外部网页正文）防注入。
- **血泪反例直接帮 Alcor 避坑**：
  - OpenAI Codex 在 2026 年初**砍掉了 `/undo`（Issues #8804/#9203）**——在用户脏工作区做隐式 Git 回退极易丢代码，**彻底印证了 Alcor 走独立 Git worktree / APFS 克隆的正确性**；
  - Manus 复盘持续重写 `todo.md` 吃掉 **~30% Token**，Amp 更是直接删掉了 TODO 控件（*"TODOs Are Done"*）；
  - Claude Code 的 **6 秒通知迟滞**（盯着屏幕点同意时不弹烦人通知）、**`<persisted-output>` 落盘 + Codex 头尾预览**、**`Enter` Steer vs `Tab/⌥Return` Follow-Up + `↑` 撤回编辑队列**、**`clear_at_least` 批量清理**，全都是极低成本、极高体感的金矿。

### 3. Topic 软索引与现有代码的 2 个隐蔽脱节
- 核查 Swift 源码发现：`AlcorRecents.swift` 目前用**文件路径**作为文件 ID 且固定/隐藏仅存窗口内存（重命名就断链、重启丢固定）；且 `side_chats.topic` 已被用作旁聊标题（不可冲突）。
- 完整设计了 **5 轴隔离（`Visibility` / `Scope` / `WorkSession` / `SideChat` 硬边界 ≠ `TopicCluster` 软索引）**、多轨挂起栈 + 2 轮迟滞缓冲、互异文件锚点禁合护栏、有上限加权（`β_max ≤ 0.20`）+ 全局多样性保底槽，并以 **3 臂离线回放（无 Topic vs 软 Topic vs Oracle）** 作为上线硬门禁。

### 4. 红队审计救下的 4 个致命隐蔽 Bug（未动一行代码前就掐死！）
1. **滑动 40 条尾窗是 Prompt Cache 杀手**：第 41 轮起每轮踢出最老 1 条会造成历史前缀 100% 失配 → 已在 V1.3 改为**锚定滞后窗口（20→60 纯追加，每 40 条批压缩一次）**，同时满足十万条 $O(\text{window})$ 性能与高缓存命中。
2. **`sessions.revision` 不能直接当 `taskRevision`**：现 [db.ts](file:///Users/lelele/Documents/01_Projects/personal-agent/assistant/src/kernel/db.ts#L427) 每次写 `pauseReason`/`pendingUpdates` 都会自增 `sessions.revision`，直接复用会误杀合法尝试与活跃审批 → 已拆出独立 `sessions.task_revision`。
3. **现库 `approvals_executions` 是多态双行且 Swift 硬编码 `status == "pending"`**：直出 `"waiting"`/`"dispatching"` 会让 Mac UI 隐藏审批卡并把正常工具误报成「未知外部副作用」→ 已在 V1.3 明确行归属并恢复 `routes.ts` 兼容投影。
4. **Companion 与 Router 合一后的两个竞态漏洞**：流式输出中途说「别发了」会卡在 `pendingSteers` 等 30 秒，且前台未知 `taskKind` 会导致 `R01` 因果死锁 → 已在 V1.3 补齐 L3 0ms 确定性控制快路径 + `last_presented_task_list_json` + 前台候选规则注入。

---

## 三、需要你早起拍板的 3 个关键产品取舍（拍完即可启动 Phase 1A）

红队把真正没有唯一标准答案的 3 个权衡摊开了，每个只需选 A/B/C：

### 取舍 1 · 记忆 Markdown 的写入边界（杜绝隐形双向同步）
- **方案 A（Phase 1 推荐 · 严守单一写源）**：`identity/*.md`、`memory/rules/*.md` 与用户手写 `memory/notes/*.md` 是可编辑 Markdown 真源；自动学到的情景/双时态声明（如 Nut75 / 换键盘）严格由 SQLite `memory_claims` 独占写入，同时提供**只读编译的 `memory/wiki_view/*.md`** 供你浏览、搜索与导出（绝不反向解析自由散文回 SQLite）。**最稳、零双写冲突、Phase 1 最快落地。**
- **方案 B（Phase 2 围栏混合 Wiki）**：`memory/wiki/*.md` 用显式围栏 `<!-- alcor:claims:start/end -->` 把机器声明区与你手写的 `## 我的笔记` 物理隔开——后台整理只刷围栏内，你在 Obsidian/Mac 随便写围栏外，纠正机器声明走 Alcor UI 或对话。
- **方案 C（纯 Obsidian-First LLM Wiki）**：放弃 SQLite `memory_claims` 存长期事实，全盘纯 Markdown 为真源（Karpathy 风格），接受更粗粒度的文件级可见性、遗忘与双时态约束（会弱化 R03/A10 精度）。

### 取舍 2 · Phase 1 是「纯后端零破坏平滑升级」还是「后端 + MacApp 同步改」？
- **方案 A（推荐 · 纯后端先跑通 Phase 1A/1B）**：通过 `routes.ts` 兼容投影保证现版 MacApp/iOS **零改动直接编译可用**，先以最快速度把 `A/B/C/D/V/R` 核心后端回放全跑绿；需要改 Swift 的体验项（`If-Match` 冲突界面、`rail_user_prefs` 耐久固定、`AlcorRecents` 稳定文件 ID、本地 6s 焦点通知迟滞、排队胶囊）收拢到紧随其后的 **Phase 1.5 客户端联动批次**。
- **方案 B（Phase 1 后端 + Swift 同步演进）**：在 Phase 1 同步改造 `CompanionKit` 与 `MacApp` 吃透全部新 DTO 与交互，体验一步到位但 Phase 1 周期拉长约 2–3×。

### 取舍 3 · 超长主对话（几个月/数万条）上下文机制
- **方案 A（Phase 1 推荐 · 锚定滞后窗口 + 压缩前静默刷写）**：窗口从 20 条纯追加到 60 条，满批再压缩推进锚点（优先等缓存 >5 分钟冷窗），压缩前自动把关键线索推入 `learning_outbox`。实现简单、缓存命中率高、T5 遗忘干净。
- **方案 B（Phase 2 叠加按会话隔离的 Mastra 观察日志）**：在方案 A 跑稳后，Phase 2 把粗粒度摘要升级为 `observations/<convId>.md`（三日期 + 🔴/🟡/🔵 + Reflector 硬上限 + T5 清洗规则），冲击更强的长程记忆与缓存效率。

---

> 💡 **早上醒来只需回复一句**（例如：`取舍 1A + 2A + 3A，先把 Alcor_Replay_Cases.jsonl 收进仓库并开始 Phase 1A PR 1`），或者把 [BACKEND_ARCHITECTURE_SPEC.md](./BACKEND_ARCHITECTURE_SPEC.md) + [RED_TEAM_AUDIT_V1.3.md](./research/RED_TEAM_AUDIT_V1.3.md) 丢给 GPT 再过一眼，我们随时开干！
