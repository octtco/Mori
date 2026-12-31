# 2025–2026 前沿与实用个人 Agent 记忆架构深度调研与 Alcor 选型蓝图

> **调研日期**：2026-12-16 · **适用目标**：Alcor（本地优先、单用户常驻、Bun/TS + 原生 MacApp，偏好可读可编辑 Markdown + SQLite 派生索引）\
> **核查声明**：文中所有论文编号、开源仓库、机制细节与评测数据均于 2026-12-16 经一手来源联网核实；涉及评测争议或不可用于实时的实验型打榜配置均已明确标注。

---

## 一、全局对比矩阵：四大流派 15 套代表方案横评

| 方案 / 流派 | 核心存储形态 | 状态变更与时间演化<br>（例：买了 Nut75 → 后来换了键盘） | 范围边界与防过泛化<br>（例：喜欢键盘羽毛 ≠ 购物全推羽毛） | Prompt Cache 友好度 | 一手评测 / 生产信号 | 对 Alcor 本地 Mac 的契合度 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Karpathy LLM Wiki (2026.04)** | `raw/` 原文 + `wiki/*.md` 互链页面 + `index.md` + `log.md` | Ingest/Lint 时 LLM 改写实体页（隐患：静默遗漏旧页导致矛盾漂移） | 按实体/主题拆页天然隔离，但依赖 schema 纪律 | **高**（固定 `index.md`，页面按需工具读） | 宏观综合强；2026 压力测试暴露“精炼丢精确引文”与“幻觉复利” | **极高**（人类可读知识编译层的最佳蓝图，须配原文回退） |
| **2. Claude Code Auto Memory + Auto-Dream (2026)** | `MEMORY.md`（硬限 ≤200 行/25KB 索引）+ 主题 `.md` | 4 阶段空闲整理（Orient→Gather→Consolidate→Prune），相对时间转绝对日期 | 按项目目录 + 主题文件拆离 | **极高**（会话启动固定 `MEMORY.md`，主题页尾端工具读） | Claude Code 大规模生产验证；每 ≥24h 且 ≥5 会话触发 `/dream` | **极高**（有界索引上限 + 空闲整理节奏的工业标杆） |
| **3. OpenClaw + QMD (`tobi/qmd`)** | `MEMORY.md` + `daily/YYYY-MM-DD.md` + SQLite FTS5 & `sqlite-vec` | 日志追加 + 压缩前静默 Flush（自动失效弱，新旧记录易同屏） | 仅区分私聊/群聊，单用户块内易跨场景 | **高**（静态启动前缀 + 工具按需 `memory_search`/`memory_get`） | 本地优先生产基线；QMD 用本地 GGUF + BM25/向量 + 交叉重排大幅降噪 | **原生同构**（Bun/TS + Markdown + SQLite FTS5 + `sqlite-vec`） |
| **4. Letta Context Repos (MemFS) + Sleep-Time** | 本地 Git 仓库（`system/` 目录即置顶前缀） | Git Commit 完整审计 + 独立 worktree 夜间整理（defrag）合并 | 目录层级分区 | **高**（仅在会话边界/睡眠合并时改 `system/`） | `arXiv:2504.13171`：推理算力降 **~5×**，睡眠计算增 **+13–18%** | **高**（借其睡眠隔离与版本回滚思想；但 Alcor 须避开单仓 Git 破坏单条彻底遗忘） |
| **5. Mastra Observational Memory (OM, 2026)** | **无向量库**：前缀为追加式带日期观察日志 + 尾端活跃消息 | **三日期模型**（观察日/提及日/相对日）+ Reflector 垃圾回收 | 保留紧凑场景语境，不把偏好抽成失真三元组 | **断层第一**（完全追加式前缀，实测成本最高降 **10×**） | **LongMemEval 94.87%**（GPT-5-mini），**84.23%**（GPT-4o，超越 Oracle） | **极高**（天然适合单条主对话的滚动长期记忆，且可落为 `.md`！） |
| **6. SimpleMem (`arXiv:2601.02553`)** | 语义无损压缩原子单元 + **三视图索引**（向量/BM25/符号） | 显式符号时间戳 + 在线递归语义合成 | 符号元数据（实体/时间/硬约束）显式收窄 | **中**（若改写系统前缀伤缓存；改工具按需查则高） | **LoCoMo 43.24 F1**（GPT-4.1-mini，对比 Mem0 34.20），省 **30×** Token | **高**（三视图 1:1 映射到 SQLite FTS5 + 关系列 + 可选向量） |
| **7. DeepSeek Super-agent (Context-as-a-Cache)** | Spill 落盘存储 + 稳定 ID 关联图（`dsh-recall`） | 不可变落盘记录 + 因果链 ID 逐跳追溯 | 线程/触发器 ID 硬隔离 | **极高**（大输出一律 Spill，历史靠稳定 ID 尾端跳查） | `deepseek-harness` 生产级长程架构范式 | **极高**（解决大工具输出污染与跨月精确跳查的底座） |
| **8. Zep / Graphiti (`arXiv:2501.13956`)** | 三层时序知识图谱（情景/实体/社区） | **双时态金标准**：事件时间 `[t_valid, t_invalid]` + 入库时间 `[t_created, t_expired]` 自动边失效 | 实体绑定边（偏好挂在键盘节点而非全局） | **低–中**（每轮塞前缀伤缓存；改工具查则高） | LongMemEval **71.2%** vs 60.2%（GPT-4o），DMR **94.8%**（2025 与 Mem0 有评测口径争议） | **中（拆用思想极高）**：弃 Neo4j，直接把**四时间戳双时态 Schema** 搬进 SQLite |
| **9. Hindsight (`arXiv:2512.12818`)** | **四网络隔离**：World / Experience / Opinion / Observation | TEMPR 4 路并行检索 + Opinion 证据演化 | 严格区分客观事实与带把握度的主观推断 | **中–高**（`recall`/`reflect` 工具化即保缓存） | LongMemEval **91.4%**（大图）/ **83.6%**（20B），**LoCoMo 89.61%** | **高**（四类型隔离 + SQLite 4 路 RRF 融合极适合 Alcor） |
| **10. HippoRAG 2 (`arXiv:2502.14802`, ICML'25)** | 段落节点与 KG 三元组深度耦合图 + **PPR 个性化 PageRank** | 非原生双时态，需叠加边有效期 | 识别记忆过滤 + 原文段落锚定 | **中**（检索器角色） | MuSiQue **74.7 F1**、NarrativeQA **78.2 F1**、PopQA **51.7 F1** | **中–高**（个人级数千节点在纯 TS + SQLite 上跑 PPR 仅 **<5ms**） |
| **11. Mem0 / Mem0g (`arXiv:2504.19413`)** | 扁平原子事实字符串 + 向量（Mem0g 另加 Neo4j） | LLM 判 `ADD/UPDATE/DELETE`（原地覆写丢历史谱系） | **弱**：脱离场景的扁平事实极易过泛化与膨胀 | **低–中**（常见 SDK 写法每轮塞顶部毁缓存） | 论文省 >90% Token；生产审计普遍吐槽提取丢细节、垃圾堆积、Neo4j 过重 | **低**（反面教材价值大于引入价值） |
| **12. A-MEM (`arXiv:2502.12110`, NeurIPS'25)** | 卡片盒（Zettelkasten）原子笔记 + 动态语义链 | **回溯记忆演化**：新笔记可更新旧笔记的上下文摘要、标签与链接 | 每卡自带 `context/keywords/tags` 明确域 | **中** | 多跳关联推理提升显著 | **高**（天然 1:1 映射 YAML Frontmatter 原子 Markdown；演化须移至空闲批处理防热路径失控） |
| **13. MemOS / EverMemOS / MemoryOS** | MemCube / `MemCell→MemScene` / OS 分页热度 | 生命周期整理 + 基于访问热度（频次×近因）升降级与衰减 | 主题场景（MemScene）与分段页 | **中–高** | EverMemOS：**LoCoMo 93.05%**、**LongMemEval 83.00%**（GPT-4.1-mini） | **中**（借 `MemCell→MemScene` 分层与热度衰减，弃重型 Python 底座） |
| **14. Supermemory** | **静态画像 + 动态画像** + 非破坏性向量图 | 非破坏 `UPDATES / EXTENDS / DERIVES` 边 + 动态衰减 | **显式区分 Fact 与 Derivation**、Static 与 Dynamic | **高**（Static 稳定进缓存，Dynamic 低频刷新） | 生产 LongMemEval **81.6%**（GPT-4o）/ **85.2%**（Gemini-3 Pro）；*注：~99% ASMR 为 12 并发 70s 刷榜实验，不可用于实时* | **高**（`static` vs `dynamic` + 事实与推断隔离极简极有效） |
| **15. 程序性记忆（Voyager / Reflexion / ExpeL / AWM / Memp）** | 可执行技能库 / 参数化工作流 / 失败反思 | **Memp (`2508.06433`)**：Build–Retrieve–Update + 命中/纠错计数器淘汰 | 强制声明 `when_to_apply` 与 `when_NOT_to_apply` | **极高**（前缀只放极简技能名录，正文按需读） | WebArena / Mind2Web (AWM)、TravelPlanner / ALFWorld (Memp) | **极高**（直接指导 Alcor `memory/skills/*.md` 候选→验证→淘汰防污染闭环） |

---

## 二、五大关键技术洞见（改变 Alcor 架构判断的核心发现）

### 洞见 1：传统每轮 Top-K RAG 正在被「Prompt Cache 友好型记忆」降维打击
- **为什么传统 RAG（如早期 Mem0/向量库写法）既贵又容易掉智？** 每轮对话往 System Prompt 顶部注入不同的 Top-K 记忆片段，会导致 Anthropic/OpenAI 的 **KV-Cache 前缀哈希每轮全部失配**，输入费用放大 ~10× 且 TTFT 暴增；同时脱离上下文的扁平片段（如 `用户喜欢羽毛`）极易触发过泛化。
- **2026 的两大高分破局范式**：
  1. **Mastra Observational Memory（追加式观察日志）**：把活跃对话超过阈值（如 20–30k tokens）的旧轮次压缩成**带三日期与 🔴/🟡/🔵 重要度标记的追加式观察日志**放在前缀中，旧日志只追加不篡改，前缀几乎 100% 命中缓存，在 LongMemEval 上甚至跑出 94.87%（超过喂真实答案会话的 GPT-4o Oracle！）。
  2. **Claude Code / OpenClaw / DeepSeek 模式（极简有界静态索引 + 尾端工具按需调取）**：启动前缀只放严格限长（≤200 行 / 25KB）的 `MEMORY.md` 地图 + 明确规则；所有深层跨会话检索（Wiki 页面、旧情景、Spill 落盘正文）都作为**工具调用结果追加在对话尾端**，前缀纹丝不动！

### 洞见 2：Karpathy LLM Wiki 惊艳但有「两个致命盲区」，不能裸用
2026 年 4 月 Karpathy 提出 `raw/` + `wiki/*.md` + `index.md` + `log.md` 后，社区大量实测暴露了纯 LLM Wiki 的两处真实短板：
1. **幻觉复利（Compounding Poisoning）**：如果编译后的 Wiki 页面反复作为下一次总结的输入而脱离不可变原文，轻微理解偏差会在几周内滚雪球放大；
2. **精确细节丢失（Needle Recall Loss）**：宏观综述变强，但精确型号、报价、报错码、原话措辞会被摘要磨平。
- **Alcor 解法**：所有编译后的 Wiki `.md` 页**强制携带不可变 `sourceRefs` 指针**，且 SQLite 派生检索同时覆盖「编译 Wiki 页 + 原始 `messages` / `raw/` FTS5 + 短词别名表」，宏观靠 Wiki，微观精确细节靠原文兜底！

### 洞见 3：「状态演化（换键盘）」与「防过泛化（喜欢羽毛）」必须靠类型分离 + 双时态
纵观 Hindsight（四网络分离）、Zep/Graphiti（双时态边失效）、Supermemory（Static/Dynamic + Fact/Derivation）、V1.2（明确约定 / 个人认知 / 情景记忆 / 程序性经验），所有在 LongMemEval / LoCoMo 真正高分的系统都得出完全一致的结论：
- **绝不能把所有记忆揉成同一种扁平记录**：
  - 发生过的事（**Episode / 情景**：“1 月买了 Nut75，喜欢上面的羽毛”）是不可变历史；
  - 当前持有状态（**World Fact / 双时态声明**：`[valid_from, valid_to]`）在用户说“我已经换掉键盘了”时把旧声明的 `valid_to` 置为今天（**不删历史**，同时新建“当前键盘=未知”）；
  - 单次猜测（**Observation / Derivation 候选**：“可能喜欢羽毛元素”）绝不能直接晋升为长期全局偏好；
  - 明确指令（**Explicit Rule**：“WeBox 发版先写影响范围再写验证步骤”）走独立高权威通道与精确 `scope` 匹配，不和模糊记忆混排。

### 洞见 4：离线整理必须「双节奏 + 物理隔离」，且绝不拿整仓 Git 存个人隐私记忆
- **热路径（快节奏）**：用户显式“记住这个”走同步落盘；普通长对话达到上下文水位或压缩前走 **Pre-Compaction Flush / Mastra Observer**，不阻塞用户。
- **空闲/夜间整理（慢节奏 · Auto-Dream / Sleep-Time）**：像 Claude Code 4 阶段 `/dream` + Codex `memories/` 阶段 2 那样在空闲批处理做**相对日期转绝对日期、去重、矛盾检查、Wiki 增量编译、技能计数器审计、把 `MEMORY.md` 修剪回 ≤200 行**。
- **为什么 Alcor 放弃 Letta 的单仓 Git 而改用「单条目 5 版本快照 + 临时隔离写 + `If-Match` 哈希校验」？** 因为单用户个人助手必须支持**单条精准彻底遗忘（V1.2 R11）**——整仓 Git 一旦写进敏感经历，彻底清除单条记录要么破坏全仓历史（如当前 `FileMemory.purge()` 暴力 `rmSync(.git)`），要么运维极重。按条目保留独立轻快照 + 备份外最小撤销墓碑，既保住完整回滚与审阅体验，又让单条遗忘做到物理彻底！

### 洞见 5：真实评测陷阱警告（远离「刷榜幻觉」）
- **Zep vs. Mem0 争议（2025）**：同一批 LoCoMo 数据因角色映射、时间戳字段与 LLM-as-a-Judge 提示词微小差异，分数可差 10–20 个百分点；
- **Supermemory ASMR（~99%）**：靠 12 个并行 Agent、每题 70+ 秒、10,000+ Token 换来的基准测试上限，完全不可用于交互式个人助手；
- **对 Alcor 的启示**：**别迷信外部榜单数字**，坚持 V1.2 的「固定历史快照 + 逐例断言（A/B/C/D/V/R 全集）+ 5 个真实日常场景第 1 次 vs 第 3–5 次对照 + 10 万条本地延迟/缓存命中实测」。

---

## 三、核心矛盾终极裁决：Markdown / LLM Wiki vs. V1.2 SQLite 存储

结合你「记忆同样用 `.md` 文件」、[ALCOR_DESIGN_SYSTEM.md](../ALCOR_DESIGN_SYSTEM.md)「LLM Wiki 方向」与 GPT V1.2 对 R02/R03/R04/R07/R08/R09/R11 的工程防守，我们对比了 3 种落地路线：

| 对比项 | 方案 1：全量纯 Markdown 真源 | **方案 2（强烈推荐）：双阶段「SQLite 热证据暂存 + 可双向编辑 LLM-Wiki Markdown 页」+ 派生索引** | 方案 3：V1.2 分拆 + 只读 MD 镜像 |
| :--- | :--- | :--- | :--- |
| **人类读写体验（Mac `AlcorLibrary` / Obsidian）** | 全是 `.md`，但充斥半成品推断候选与难看 JSON 注释，频繁触发外部编辑冲突 | **最佳**：所有人类可读的长期记忆（规则、实体/项目/设备/偏好 Wiki 页、已验证技能）全是干净可编辑的 `.md`（含 `[[wikilinks]]` 与 `sourceRefs`）；外部/Mac 修改永远胜出！ | 差：遵循 Logseq DB 踩过的坑，只读镜像一改就被覆盖，违背你“记忆用 md”的初衷 |
| **高频写入与并发冲突（R07）** | 差：后台每轮学习直写 `.md`，开着 Obsidian 必然高频撞哈希产生冲突副本 | **优**：单次未证实的 `candidate` 观察、证据增补、双时态审计、未共享 `side_chat` 暂留 SQLite 热暂存；仅在用户显式保存或空闲整理时低频编译进 `.md`（且 Mac 正在编辑时自动退让） | 优（代价是放弃可编辑 MD） |
| **R02/R03（Nut75 + 羽毛 + 换键盘）** | 脆弱：容易把“可能喜欢羽毛”混进页面正文或靠易碎注释隐藏 | **极稳**：SQLite 双时态账本原子关闭 Nut75 的 `valid_to`，Wiki 编译器把 `wiki/entities/keyboard.md` 中 Nut75 从 `## 当前` 移至 `## 历史` 并标 `当前：未知`；单次“喜欢羽毛”留在 SQLite `candidate` 不污染购物偏好 | 稳（但看不到可读 Wiki） |
| **R04 / V02（未共享旁聊隔离）** | 高危：未共享旁聊若落入共享目录易穿透 | **零风险**：未共享旁聊线索严格留在 SQLite（`visibility: side_chat:<id>`），**绝不编译进项目/全局 Wiki `.md`**，直到用户显式共享 | 零风险 |
| **R08/R09/R11（崩溃恢复 / 遗忘防复活）** | 复杂且弱 | **全绿**：SQLite `learning_outbox`（按事件独立状态/重试）+ 备份外 `revocation_tombstones` + 单条目快照粉碎；用户在 `.md` 删除某事也会反向落 `user_override`/`revocation` 防止后台重抽复活 | 全绿 |

---

## 四、Alcor 融合记忆架构总图（零外部服务 · 纯本地 Bun + Markdown + SQLite）

```text
data/assistant/
├── identity/                         # 【MD 真源】SOUL.md / STYLE.md / USER.md / AGENTS.md
├── memory/                           # 【MD 真源 · 人类可读、Mac 原地编辑 & Obsidian 双向同步】
│   ├── MEMORY.md                     # 硬上限 ≤200 行 / 25KB：静态画像 + 当前动态焦点 + Wiki/技能目录索引
│   ├── rules/                        # 明确用户约定（r17.md：YAML frontmatter + 约定正文，同步写）
│   ├── wiki/                         # 编译型 LLM Wiki 页面（entities/ projects/ preferences/，双向链 + Current/History + sourceRefs）
│   ├── skills/                       # 已验证程序性技能（SKILL.md：trigger_scope + 禁用条件 + 验收步骤，Phase 3）
│   └── observations/                 # 【主对话专属】按 conversationId 隔离的追加式观察日志（Mastra OM 三日期 + 🔴/🟡/🔵）
├── memory_history/<item_id>/vN.md    # 按条目独立轻快照（默认保留最近 5 版，替代整仓 Git，支持单条精准粉碎）
├── memory_meta/revocations.jsonl     # 备份外最小撤销墓碑（仅存对象/来源标识与哈希，无敏感正文）
└── assistant.sqlite                  # 【SQLite】
    ├── 运行态与热暂存真源：sessions / messages / side_chats / approvals_executions / budget_ledger /
    │                     turn_traces / work_attempts / delivery_feedback / learning_outbox /
    │                     memory_claims (hot staging & bi-temporal) / claim_evidence / object_registry / object_links / rail_user_prefs
    └── 可随时删表重建的派生索引：cognitive_index / wiki_fts (FTS5) / lexical_terms (实体别名+中文二元词) / [Phase 3 可选 sqlite-vec & topics]
```

**三步演进节奏（拒绝一次性过度工程）**：
- **Phase 1A**：`MarkdownVaultStore`（`identity/*.md` + `memory/rules/*.md`）+ 共享 `resolveConstraints` + 稳定 ID `object_registry`/`object_links`/`rail_user_prefs`；
- **Phase 1B**：上线**热 SQLite 证据暂存 + 双时态 `memory_claims` + 可双向编辑 `memory/wiki/*.md` + 派生 `cognitive_index`/`lexical_terms`/FTS5 + `MEMORY.md`（≤200 行）**，跑绿 Nut75（R02/R03）、冲突双份（R07）、崩溃自愈（R08）、独立重试（R09）、遗忘恢复（R11）；
- **Phase 2–3**：按需接入主对话**追加式观察日志（Mastra OM 模式替代粗暴滚动摘要，大幅拉高缓存命中率）**、空闲 4 阶段整理（**Auto-Dream**：相对日期转绝对日期 + 矛盾/孤页 Lint + 动态焦点衰减）、技能影子验证晋升、以及按真实漏召回数据决定是否叠加 `sqlite-vec` 4 路 RRF 与轻量本地重排（QMD 模式）。

---

## 五、核查来源索引

1. Karpathy LLM Wiki (2026-04): `https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f`
2. Claude Code Memory & Auto-Dream (2026): `https://code.claude.com/docs/en/memory`
3. OpenClaw & QMD: `https://github.com/openclaw/openclaw` · `https://github.com/tobi/qmd`
4. Letta Sleep-Time Compute (`arXiv:2504.13171`) & Context Repositories: `https://arxiv.org/abs/2504.13171` · `https://www.letta.com`
5. Mastra Observational Memory (2026): `https://mastra.ai/blog/observational-memory`
6. SimpleMem (`arXiv:2601.02553`): `https://arxiv.org/abs/2601.02553` · `https://github.com/aiming-lab/SimpleMem`
7. DeepSeek Harness / Super-agent: `https://github.com/deepseek-ai/deepseek-harness` · `https://github.com/deepseek-ai/dsh-superagent-prototype`
8. Zep / Graphiti (`arXiv:2501.13956`): `https://arxiv.org/abs/2501.13956` · `https://github.com/getzep/graphiti`
9. Hindsight (`arXiv:2512.12818`): `https://arxiv.org/abs/2512.12818` · `https://github.com/vectorize-io/hindsight`
10. HippoRAG 2 (`arXiv:2502.14802`): `https://arxiv.org/abs/2502.14802` · `https://github.com/OSU-NLP-Group/HippoRAG`
11. Mem0 (`arXiv:2504.19413`): `https://arxiv.org/abs/2504.19413` · `https://github.com/mem0ai/mem0`
12. A-MEM (`arXiv:2502.12110`): `https://arxiv.org/abs/2502.12110` · `https://github.com/WujiangXu/AgenticMemory`
13. MemOS / EverMemOS / MemoryOS: `arXiv:2505.22101` · `arXiv:2601.02163` · `arXiv:2506.06326`
14. Supermemory: `https://supermemory.ai` · `https://github.com/supermemoryai/supermemory`
15. Procedural Memory: Reflexion (`2303.11366`) · Voyager (`2305.16291`) · ExpeL (`2308.10144`) · AWM (`2409.07429`) · Memp (`2508.06433`)
