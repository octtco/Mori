# Alcor 后端架构规格书 V1.3（定稿 · 已拍板 `1C + 2A + 3A`）

> **日期**：2026-12-16 · **分支**：`refactor/backend-v1` · **状态**：已定稿（已融合 V1.2、独立红队 8 P0 + 4 P1 修复，以及用户拍板的 **`1C` 纯 Markdown 真源 + `2A` Phase 1 纯后端零破坏 + `3A` 锚定滞后窗口**）  
> **配套文档**：[晨间总览](./MORNING_BRIEFING_2026-12-16.md) · [前沿记忆调研](./research/MEMORY_ARCHITECTURES_2026.md) · [Harness UX 拆解](./research/HARNESS_UX_ENGINEERING_TEARDOWN.md) · [红队审计台账](./research/RED_TEAM_AUDIT_V1.3.md)  
> **适用范围**：Bun + TypeScript 后端与现有 Mac/iOS 原生客户端契约（`CompanionKit` / `MacApp`）。Watch 录音、HealthKit 与手机采集管线维持冻结现状。

---

## 01　已拍板核心决策与首版交付体验

### 1.1 已锁定的三大最终取舍（`1C + 2A + 3A`）
1. **`1C` · 纯 Obsidian-First Markdown 记忆真源（彻底消灭双向同步）**：
   - **全部长期记忆资产（规则、LLM Wiki 页面、笔记、技能、旁聊私密笔记）均以磁盘 `.md` 文件为唯一可写真源**；
   - **取消 SQLite `memory_claims` / `claim_evidence` 真源表**，SQLite 仅存：① 机器运行态真源表（6 旧 + 3 新）；② 可随时删表重建的只读派生索引表（`cognitive_index`、`lexical_terms` / FTS5），严格从 `.md` 和 `messages` 单向同步；
   - 明确并接受 `1C` 的清晰工程边界：可见性隔离与版本快照以**单个 `.md` 文件（按可见范围目录物理分区）**为基本粒度，遗忘某条聚合页内经历时重写页面并清理含该经历的历史快照。
2. **`2A` · Phase 1 纯后端零破坏平滑交付**：
   - Phase 1A / 1B **不改动 Swift 客户端代码**，由 `server/routes.ts` 提供向后兼容 DTO 投影（`/api/memories`、`/api/inbox`、工作执行状态），确保现有 Mac/iOS 客户端零错误编译与运行；
   - 依赖 Swift 改造的体验升级（`If-Match` 冲突对比 UI、`rail_user_prefs` 耐久固定、`AlcorRecents` 稳定文件 ID、Mac 本地 6 秒焦点通知迟滞、排队编辑胶囊）统一收口至紧随其后的 **Phase 1.5 客户端联动批次**。
3. **`3A` · 锚定滞后窗口 + 压缩前静默入队（保 Prompt Cache）**：
   - 废除每轮滑动丢弃最老一条的 `LIMIT 40`（会永久打穿历史缓存），改用按 `(session_id, created_at, rowid) > anchor` 的**持久化锚定窗口**；
   - 窗口从 20 条**纯追加增长**到 ~60 条（40 轮内历史前缀字节稳定），达上限时（优先在缓存冷窗 >5 分钟）整批推进锚点并先静默把未落账线索写入 `learning_outbox`；按会话观察日志（Mastra OM）留待 Phase 2+ 可选评估。

### 1.2 两组同等重要的首版核心体验
1. **约定可靠执行（Rule Execution）**：主聊说「以后 WeBox 发版说明先写影响范围，再写验证步骤」→ 隔天后台派单自动遵守 → 临时改口「给老板看只写一句」仅改当前交付 → 下次正式发版自动恢复原顺序 → 换到 Alcor 项目不串台。
2. **经历自然接续（Episodic & Wiki Continuity）**：聊过「我最后买了 Nut75，最喜欢那个羽毛」→ 日后问「我那把键盘想换静音轴」自然接上 Nut75，且不把“喜欢羽毛”过泛化到无关购物 → 后续说「我已经换掉那把键盘了（未说型号）」时，Nut75 退入历史记录，当前键盘记为未知。

### 1.3 沿用的产品与安全边界（敏感度去耦合 + 字段预留）
- **首版不做自然语言内容敏感度判定（`V01`）**：
  - **保留**：结构化已知凭证/密钥硬拦（`sk-`、`gh[pousr]_`、`AKIA`、私钥 PEM 头、`Bearer ` 长令牌、Keychain 托管密钥值）+ SSRF 硬拦 + 工具权限矩阵 + 副作用审批；收紧 `tool_gateway.ts` 的 `明文口令赋值` 正则，确保讨论「如何设计密码输入框」绝不误拦；
  - **移除**：`RESTRICTED_PATTERNS`（`病历`/`体检报告`/`银行卡号` 等自然语言关键词拦截）、`routes.ts` 的 `needsRestrictedConfirm` 拦截、`file_memory.ts` 写入时自动升级 `restricted` 与按内容切模型的出站矩阵；
  - **字段预留（零逻辑、保兼容）**：既有 SQLite 表与 Swift DTO（含非空 `RoutineDTO.dataClass`）原样保留 `data_class`/`dataClass` 默认值 `"personal"`；新 Markdown frontmatter 与 `cognitive_index` 保留可选预留字段 `classification?: null`（首版省略/`null`，零读写判定，不新增分级设置页）。
- **四条非内容硬防线**：① `Visibility`（未共享旁聊/项目隔离）与 `Scope`（适用范围）；② 绝不静默切换模型服务商（`learning_outbox` 锁定原任务 `(provider, model, roleSlot)`，不可用则跳过归纳保留本地记录，`V03`）；③ Bark 仅发固定状态文案与本机深链（`V04`），外部执行器可拿经密钥脱敏的宿主绑定的主聊当轮非 restricted 任务原话、约定正文与授权工作材料，绝不透传无关历史纠错对话、未共享旁聊、`restricted` 内容与其他记忆（`V06.1`）；④ 存量旧 `restricted` 记录保守留在本地，不因迁移自动开放（`V05`）。

---

## 02　纯 Markdown 记忆真源（`1C`）与可重建 SQLite 索引

**总原则：每类信息只有一个可写来源；所有长期记忆资产唯一真源为磁盘 `.md` 文件（按 `Visibility` 目录物理隔离）；绝不使用整仓 `.git` 存个人记忆；SQLite 仅存机器运行态与可随时删表重建的单向派生索引。**

### 2.1 目录分区全景（按 `Visibility` 物理隔离，杜绝越权串台）

```text
data/assistant/
├── identity/                              # 【MD 真源】SOUL.md / STYLE.md / USER.md / AGENTS.md + snapshots/
├── memory/                                # 【唯一长期记忆 MD 真源 · 人类与 Obsidian 直接可读可编辑】
│   ├── rules/                             # 明确长期约定（1 规则 = 1 文件，如 r17.md，同步写完才确认「记住了」）
│   ├── wiki/                              # 编译型 LLM Wiki 页面（含 [[wikilinks]]、## 当前 / ## 历史、sourceRefs）
│   │   ├── global/                        # visibility = global（如 entities/keyboard.md、preferences/writing.md）
│   │   └── projects/<projectId>/          # visibility = project:<id>（项目级经历、决定与背景，物理隔离不串项目）
│   ├── notes/                             # 用户手写自由笔记（Alcor 不未经确认静默改写）
│   ├── side_chats/<sideChatId>.md         # 未共享旁聊专属隔离区（绝不合入 global/ 或 projects/，守住 A09/R04/V02）
│   ├── candidates/<id>.md                 # 单次推断候选暂存（state: candidate；不自动升格为强制规则或全局偏好）
│   └── skills/<slug>.md                   # 【Phase 3】经重复验证与审阅的可复用技能（trigger_scope + 禁用条件）
├── memory_history/<itemId>/v<N>.md        # 按文件独立轻快照（默认保留最近 5 版，支持单条精准回滚与遗忘粉碎）
├── memory_meta/revocations.jsonl          # 备份外最小撤销墓碑（仅存对象/来源 ID 与哈希，零敏感正文）
├── work_artifacts/<artId>.v<N>.md         # 不可覆盖的版本化任务产物正文
├── tool_spills/<spillId>.txt              # 超大工具输出无损落盘句柄（绑定会话 ACL）
└── assistant.sqlite                       # 【SQLite：极简 9 张运行态真源表 + 2 张可重建派生索引表】
    ├── 既有运行态真源（6）：sessions / messages / side_chats / approvals_executions / budget_ledger / turn_traces
    ├── 新增运行态真源（3）：work_attempts / delivery_feedback / learning_outbox
    └── 可随时删表重建的派生索引（2）：cognitive_index / lexical_terms (+ FTS5 虚表，覆盖 messages 与 memory/**/*.md)
```

> **为何这套 `1C` 架构比“SQLite 声明 + 双向编辑 Wiki”干净一个量级？**
> - **零双向同步冲突**：磁盘 `.md` 是唯一真源；你在 Obsidian 或 Mac 改完保存，Alcor 下次启动/同步只需单向重解析 frontmatter 与正文刷新 SQLite 派生索引，永远不会出现“两份库打架”或“拿正则反解析自由散文回写 SQLite”；
> - **严格守住全部 4 类认知边界**：
>   - **明确约定** → `memory/rules/<id>.md`（`authority: user_explicit`，同步写入，按 `(visibility, scope, key)` 精确解析）；
>   - **情景与实体状态（Nut75 / 换键盘）** → `memory/wiki/{global|projects/<id>}/entities/<slug>.md`（frontmatter 显式记录 `entityKey / currentStatus / validFrom / validTo`，正文分 `## 当前` 与 `## 历史`，更新时把 Nut75 移入 `## 历史` 并置 `currentStatus: unknown`）；
>   - **单次推断/观察（喜欢羽毛 / 流程线索）** → 严格留在 `memory/candidates/<id>.md`（`state: candidate`，含 `evidence[]` 的 `support`/`counterexample`），**不混进 `rules/` 也不污染无关购物推荐**；跨任务独立验证且无反例后才晋升为 Wiki/Skill 并记 `promotedTo` 去重；
>   - **未共享旁聊记忆** → 物理隔离在 `memory/side_chats/<sideChatId>.md`（仅该旁聊可见，用户显式共享某条约定后才在目标目录生成新条目）。

### 2.2 标准 Markdown 文件契约示例

**① 明确约定 `memory/rules/r17.md`**（不冗余存原始纠错对话，按 `sourceRefs` 回查）：
```markdown
---
id: r17
version: 2
kind: rule
key: release_note.section_order
scope: { projectId: webox, taskKind: release_note }
visibility: { kind: project, id: webox }
authority: user_explicit
state: active
sourceRefs: ["message:msg_820"]
supersedes: "r17@1"
---

WeBox 发版说明先写「影响范围」，再写「验证步骤」。
```

**② 实体/经历 LLM Wiki 页 `memory/wiki/global/entities/keyboard.md`**（同时满足人类 Obsidian 阅读编辑与 `R02/R03` 状态演化）：
```markdown
---
id: wiki_keyboard
version: 3
kind: episode
entityKey: hardware:keyboard
scope: { domain: hardware/keyboard }
visibility: { kind: global }
authority: inferred
state: active
currentStatus: unknown
validFrom: "2026-12-16"
sourceRefs: ["message:msg_401", "message:msg_712"]
updatedAt: "2026-12-16T01:30:00+08:00"
---

# 键盘

## 当前
- 当前主力型号：未知（用户已更换此前键盘，尚未说明新型号；来源 `message:msg_712`）

## 历史
- 2026-01 – 2026-12：曾购买并使用 **Nut75**，喜欢键盘上的羽毛设计（仅限键盘单品喜好，来源 `message:msg_401`）

## 关联
- [[projects/desk-setup]]
```

**③ 单次推断候选 `memory/candidates/cand_09.md`**（防过泛化，`R02` / `D03`）：
```markdown
---
id: cand_09
version: 1
kind: observation             # observation | lesson
scope: { domain: hardware/keyboard }
visibility: { kind: global }
authority: inferred
state: candidate              # candidate | active | disabled | superseded
promotedTo: null
evidence:
  - { sourceRef: "message:msg_401", occurredAt: "2026-01-12T10:00:00Z", origin: "user", role: "support" }
---

用户在机械键盘上偏爱带有羽毛设计元素的质感风格（单次线索，暂不外推至其他品类）。
```

---

## 03　统一 Companion 层、上下文装配与 Topic 软索引

### 3.1 统一 Companion 层（Router 与 Companion 合一）+ 0ms 确定性控制快路径
取消独立前置 Router 模型层，Companion 是唯一常驻前台层；在 L3 `companion_orchestrator.ts` 消息进入 `steerSession` / `queueTurn` **之前**，设一道 **0ms 确定性控制快路径**：
1. **触发条件**：仅当用户输入是简短独立控制句（有字数上限、匹配明确停止/取消模式、排除引号或写作元语句如「帮我写一段话意思是别发了」），**且**存在活跃可控对象（待批操作、在途后台任务或流式回合）时触发；
2. **立即动作**：短事务内撤销 `waiting` 审批（`approvalState = 'revoked'`）、目标唯一时递增 `taskRevision` 并协议取消在途尝试、仅当目标为前台时中止当前流，输出确定性回执（不傻等 30 秒流式结束，满足 `C09`）；存在多目标歧义则发 1 行澄清确认，绝不瞎猜；
3. **序数定位快照（`R05`）**：Companion 在对话中展示任务列表时，在会话元数据持久化 `last_presented_task_list_json`（固定有序 `[{ index, taskId, title, presentedAt }]`）；「刚才第二个不用了」严格按该快照定位，不按最新排序重猜。

### 3.2 前台上下文装配、锚定滞后窗口（`3A`）与 Prompt Cache
1. **入库与排队**：消息校验后落库 `messages`；非快路径控制消息进单会话串行队列（运行中走 `steer`）。
2. **可见范围先行**：按 `conversationId`、项目、`side_chat` 与显式共享关系限定可见集合（项目未知不靠词面跨项目；未共享旁聊绝不穿透）。
3. **统一约束解析 + 前台候选规则（解决 `R01` 因果死锁）**：
   - 主聊、旁聊、后台共用 `resolveConstraints(snapshot, audience)`：查 `cognitive_index`（同步自 `memory/rules/*.md`）→ 剔除不可见/停用/撤销/过期 → 处理当前 `taskRevision` 临时覆盖与跨 key 组合压制（记录 `suppressed`）→ 同 key 严格子集优先 → 交叉范围冲突仅影响交付时问一次；
   - 前台回合若已知 `projectId` 但 `taskKind = unknown`，额外返回少量该项目的候选任务类型规则，显式标记 `[CANDIDATE RULE — 仅当意图匹配该任务类型时采用]`，使 Companion 单回合内直接决定 `taskKind` 并遵循约定，无需前置分类调用；发起后台任务时程序按确定的 `taskKind` 二次精确解析；
   - 同步从可见范围内的 `wiki/` 与活跃 `messages` 按实体短词别名 + 中文二元词倒排 + FTS5 检出少量相关经历（不把 `candidates/` 当强制规则注入，仅在强相关且无反例时作弱参考）。
4. **锚定滞后窗口（`3A` · 保 Prompt Cache + 10 万条 $O(\text{window})$ 性能）**：
   - 从会话持久化锚点 `windowAnchorMessageId`（或 `compaction.cutoffMessageId`）之后按 `(session_id, created_at, rowid) > (?, ?)` 索引正序读取；
   - 窗口从 20 条**纯追加增长**到 ~60 条（40 轮内历史前缀字节完全不变，Prompt Cache 稳定命中，`U02`）；达上限（优先等缓存 >5 分钟冷窗）才整批压缩/推进锚点（40 条一批），并在压缩前先把未落账线索静默写入 `learning_outbox`；
   - 窗口边缘强制补齐 `tool_call` / `tool_output` 配对并清理损坏思考签名；保留并调优现有 `context_builder.ts` 单调工具清理水位线（冷窗或攒够大块可清字符一次批量清理）；
   - **静态前缀纪律**：系统指令 + `SOUL/STYLE/USER` + 排序稳定的工具表固定在前缀，**严禁放秒级实时时间、动态焦点或中途改工具定义**；所有动态约束与检索证据一律追加在尾端 `[TURN CONTEXT]`。
5. **工具输出 Spill + 头尾预览 + 带 ACL `spill_read`（`U01`）**：
   - 超阈值工具输出统一落盘 `tool_spills/<spillId>.txt`，向模型返回「头部 + 尾部预览 + 不透明 `spillId`（**绝不泄露宿主机绝对路径**）+ 行/字节数」；保留失败工具轨迹不洗白；
   - 新增只读工具 `spill_read(spillId, offset, maxChars)`，落盘时绑定 `(sessionId, visibility)` 元数据，读取前强校验会话归属与可见性，T5 遗忘同步清理关联 spill 文件。

### 3.3 `Topic` 软关联索引（严格 5 轴隔离 · 独立于 Phase 1 纯后端）
- **5 轴隔离**：`Visibility`（硬）≠ `Scope`（硬）≠ `WorkSession`（硬）≠ `SideChat`（硬，保留既有 `side_chats.topic` 字段作展示标题保 Swift 兼容）≠ `TopicCluster`（软、可重建）。
- **核心边界**：保留唯一连续主对话与可长期回访旁聊；1 条消息可关联 `0..N` 话题；Topic 只提供**有上限排序加权（`β_max ≤ 0.20`）**与右栏柔和分组，绝不整包灌入历史、绝不激活规则或扩大权限、绝不屏蔽跨话题联想（保留 1–2 个忽略 Topic 的全局多样性槽位）；**右栏可见 ≠ 注入模型**。
- **分期落地**：
  - **Phase 1（纯后端）**：稳定运行**无 Topic 基线**；
  - **Phase 1.5（客户端联动 PR）**：补齐 `object_registry`（工作区文件稳定 `file_<id>` 取代 `AlcorRecents.swift` 路径主键）、`object_links`（耐久 M:N 引用边）与 `rail_user_prefs`（耐久固定/隐藏）；
  - **Phase 3（Topic 门禁）**：上线可重建 `topics` / `topic_memberships` / `conversation_focus_state`（含 `suspendedStack` 挂起栈 + 2 轮 `pendingSwitchCandidate` 迟滞 + 互异锚点禁合护栏 + 右栏详情/旁聊焦点冻结），**必须通过 3 臂离线回放（无 Topic vs 软 Topic vs Oracle）与 `T01–T04` 对抗集门禁**（中断续接 Recall@K ≥ +8%、跨话题衰减 ≤ 2%、误切 FSR < 5%、右栏 Hit@4 ≥ +15%、前景延迟 ≤ +20ms、Cache 命中零劣化）才默认启用，否则永久保留无 Topic 基线。

---

## 04　一个会话，多项任务（独立 `task_revision` 围栏）

| 标识 | 存储位置 | 更新条件 |
| :--- | :--- | :--- |
| `conversationId` | `sessions.id`（主聊/旁聊） | 新开主聊或旁聊时创建 |
| `taskId` | 复用工作会话 `sessions.id`（补 `parent_session_id`） | 新委托时创建 |
| **`taskRevision`** | **独立列 `sessions.task_revision`**（绝不复用被 `updateSessionTaskSpec` 每次自增的 `sessions.revision`！） | **仅用户改目标、改约束、临时覆盖或取消该任务时递增**；纯技术重试、`pauseReason` 或排干更新绝不递增 |
| `attemptId` | `work_attempts.id` | 派发、重启恢复或重跑时更换 |
| `ownerGeneration` | `work_attempts.owner_generation` | 服务重启或所有权转移时递增 |
| `operationId` | `approvals_executions.operation_id` | 同一外部业务动作重试沿用；用户明确再做一次才新生成 |

- 派单写入 `work_attempts` 与版本化 **Task Brief**（目标、交付标准、有效规则正文、临时覆盖、授权材料、已完成/未核实动作；V06.1 原话仅临时注入，按主聊当轮触发、已吸收插话和明确更新/恢复绑定消息，派发时重验权限、撤销与密钥脱敏。外部禁止未共享旁聊、restricted、历史纠错和无关记忆，public_only 仅限 public）。执行器显式声明 `budgetCapMode: "hard_cap" | "observable" | "unknown"`，硬预算任务拒选后两类（`C08`）。产物先写独立不可覆盖文件 `work_artifacts/<artId>.v<N>.md`，提交当前产物指针、完成态与学习事件前在事务内校验 `runToken + taskRevision + activeAttemptId + ownerGeneration + status=active`（`R10`）；取消任务 B 只递增 B 的 `taskRevision`，不影响同对话 A/C（`R05`）。

---

## 05　审批、执行与故障恢复（双行归属 + Swift 向后兼容投影）

现有 `approvals_executions` 表对受控工具存两行（`record_kind = 'execution'` 与 `record_kind = 'approval'`，经 `linked_execution_id` 关联；提醒草案与身份提案仅有 `'approval'` 行）。明确单点归属与线协议兼容：
- **`execution` 行**为执行态权威真相，新增列：`operation_id / task_id / task_revision / attempt_id / execution_state / approval_state / target_version / expires_at`；
- **`approval` 行**作为收件箱/对话审批卡（1:1 关联 `linked_execution_id` 或独立确认卡），通过单一短事务辅助函数同步状态跃迁；
- **客户端零破坏兼容投影（`2A` 铁律）**：`server/routes.ts` 保留旧字段兼容映射并附可选新字段：
  - `approvalState`: `not_required | waiting | approved | rejected | expired | revoked` → 旧 `ApprovalDTO.status` 映射 `waiting → "pending"`、`revoked → "expired"`；
  - `executionState`: `not_started | dispatching | succeeded | failed | unknown | cancelled` → 旧 `WorkExecutionDTO.status` 映射 `not_started → "planned"`、`dispatching → "pending"`、`succeeded → "completed"`（防止 Swift `InlineApprovalCard` 藏卡或 `TraceStepStatus` 误报「未知外部副作用」）。
- **执行与恢复铁律**：
  1. 待批保持 `waiting + not_started`，期间绝不持 DB 写事务或资源锁；
  2. 批准走条件更新 `WHERE approval_state = 'waiting'` 保证双击只生效一次（`R06`）；跨休眠/跨小时点击先在事务外检查目标版本，提交前复查期限、原连接代次与版本，失效即关旧卡提示重提（`C02`）；
  3. 发外部 I/O 前短事务原子认领 `not_started → dispatching`（校验有效 `taskRevision + activeAttemptId` 与授权），提交后再发真实请求；
  4. 已批未认领重启复核授权不误报已发；**已认领未收结果或旧库裸 `pending` 缺证据一律保守进 `unknown` 按业务键核实，绝不盲重发（`C03`/`R06`）**；
  5. 首版单批工具串行：遇审批、浏览器接管或 `unknown` 立即落盘原因、关闭本批剩余许可、为后续调用返回配对「未执行」并优雅结束本轮（零多余 LLM 请求，`C01`）。

---

## 06　Markdown 文件编辑、一致性事务与完整备份遗忘

### 6.1 Markdown 并发冲突与外部变更规则（`1C` 核心护栏）
- **写前哈希防覆盖（`R07`）**：读取记录 SHA-256 哈希与版本；内部写前二次核对磁盘哈希，若已被 Obsidian/外部编辑器改动，**完整保留用户外部版本，把 Alcor 拟写版本另存为 `<name>.conflict.<ts>.md` 并出诊断提示**，绝不用时间戳强覆；明确声明检查与替换间隙的外部 TOCTOU 边界，强一致走应用内编辑。
- **单向索引同步 + 防越权提权**：外部编辑 `.md` 经格式、ID 唯一性与归属校验后单向同步进 SQLite `cognitive_index` / `lexical_terms`；对比上次索引元数据，**禁止外部文件靠自行改写 `authority: user_explicit` 或把 `side_chat` 改成 `global` 静默提权/破界**（须在 Alcor 内确认）；格式损坏暂停该条投递并保留原文件诊断。
- **外部删除 ≠ 彻底遗忘**：外部编辑器删除 `.md` 仅标记 `paused_external_delete` 并暂停投递/移除索引，绝不静默写永久 `revocations.jsonl` 墓碑，防止编辑器临时替换或 Obsidian 跨文件剪切误毁历史。

### 6.2 6 条一致性边界与非阻塞 DB 原则
**全局硬铁律**：模型请求、网络、子进程与文件 `fsync` **严禁占用 SQLite 写事务**；预算预留后崩溃仅能证明未出站时释放，用量未知单列为 **`pending_settlement`** 呈现于 `BudgetSummary`（修复现 `gateway.ts:76` 静默把 `stale_recovered` 算 0 的 Bug）。

| 边界 | 原子提交内容 / 顺序 | 崩溃与失败兜底 |
| :--- | :--- | :--- |
| **T1 · 回合提交** | SQLite 短事务同提交：最终回复 + `delivery_feedback` + `learning_outbox`（锁定原 `(provider, model, roleSlot)`） | 事务后推送可重复；消费按 `eventId`/`idempotencyKey` 幂等 |
| **T2 · 任务修改** | SQLite 短事务：递增 `task_revision` + 撤销旧许可 + 更新 `activeAttemptId` / `ownerGeneration` | 旧执行器丧失提交权（`R10`） |
| **T3 · 内部写 `.md`** | 写单条旧快照（留最近 5 版）→ 临时文件写+`fsync` → 同目录原子 `rename` → 目录 `fsync` → 单向更新 SQLite 派生索引 | 文件成、索引败：报「已保存，待同步」，不重复创建，启动按文件版本/哈希自愈重建索引（`R08`） |
| **T4 · 外部动作** | 事务 1 认领 `dispatching` → 事务外真实 I/O → 事务 2 写终态 | 中断进 `unknown` 按业务键核实（`R06`） |
| **T5 · 彻底遗忘** | **反序**：先 `fsync` 落备份外 `revocations.jsonl` 墓碑 → 删目标 `.md`（聚合页部分遗忘则重写页面并清除含该来源的历史快照）+ 删单条快照 + 清 SQLite 派生索引、摘要、缓存、`learning_outbox`、已保存 `Task Brief` 与关联 `tool_spills/` | 中断后继续清理；过时学习作业提交前复核墓碑绝不复活（`A10`/`R09`）；允许未来新消息重建；不可核验副本诚实说明剩余范围 |
| **T6 · 一致性备份与恢复** | 暂停写入生成同批次清单快照：**SQLite `VACUUM INTO` + `state.json` + `audit.jsonl` + `identity/` + `memory/` + 必要产物及 SHA-256 清单**（`revocations.jsonl` 独立存于快照外）；恢复时暂停执行 → 恢复库与文件 → **优先加载墓碑清洗并隔离存量旧 `restricted` 记录（`V05`）** → 从 `.md` 与 `messages` 重建派生索引 → 缺失清单文件报错保持暂停（`R11`） | 杜绝权限失步（`state.json`）或已遗忘/旧受限数据复活 |

---

## 07　5 层严格无环模块划分、异步学习与客户端兼容桥

### 7.1 极简 5 层模块架构（`L0 ← L1 ← L2 ← L3 ← L4`）

| 层级 | 核心职责与模块（Phase 1 精简版） | 允许依赖 |
| :--- | :--- | :--- |
| **L0 · `kernel/`**（不可自改底座） | `db.ts`、`gateway.ts`（已配置端点不静默改投 / `pending_settlement` 预算 / Cache 分车道 / `turn_traces`）、`tool_gateway.ts`（结构化密钥 & SSRF 硬拦 / 权限 / 双状态审批与认领）、`cred_broker.ts` *（`process_control.ts` 随 Phase 2 外部执行器引入）* | 仅 `types.ts` 与平台原语 |
| **L1 · `cognition/`** | `identity_store.ts`、`markdown_vault.ts`（`rules`/`wiki`/`notes`/`side_chats`/`candidates`/`skills` 统一原子读写、5 版快照、哈希冲突双份、墓碑遗忘与权限校验）、`cognitive_index.ts`（`.md` + `messages` → SQLite 可重建 `cognitive_index` + 覆盖**消息与记忆双源**的 `lexical_terms` 短词/二元词倒排 + FTS5）、`constraint_resolver.ts`（唯一 `resolveConstraints` + 前台候选规则）、`feedback_ledger.ts` | 仅 `kernel/` |
| **L2 · `runtime/`** | `providers/`（Phase 2 换 `pi-ai`）、`context_assembler.ts`（静态前缀 + `3A` 锚定滞后窗口 + 边缘线协议修复 + `resolveConstraints` + 批量水位线）、`turn_loop.ts`（Phase 2 零 Patch 验证 `pi-agent-core`）、`tool_executor.ts`（串行截停 + Spill 头尾预览 + 带 ACL `spill_read`）、`rolling_context.ts`（压缩前静默入队）、`chat_controls.ts` | `kernel/`、`cognition/` |
| **L3 · `orchestration/`** | `companion_orchestrator.ts`（统一 Companion 前台调度 + 0ms 确定性控制快路径 + 任务展示快照）、`work_manager.ts`（`WorkSession` + `WorkAttempt` + `Task Brief` + 汇报）、`executors/{types, internal_executor, codex_executor[P2], acp_executor[P3]}`、`learning_worker.ts`（按事件独立状态/重试/租约消费 `learning_outbox` + 本地归并 + 沿用锁定原模型写 `candidates/` 或更新 `wiki/`）、`recovery_watchdog.ts`（重启/休眠核实与失效审批清理）、`side_chats.ts`、`routines.ts`、`notifications.ts`（Bark 固定文案）、`tools/` | `kernel/`、`cognition/`、`runtime/` |
| **L4 · `server/`** | `server.ts`、`routes.ts`（含 `2A` Mac/iOS 向后兼容 DTO 投影适配层） | 应用服务接口 |

### 7.2 异步学习与最小反馈契约
- **语义归模型、边界归程序（强制架构约束）**：
  > 自然语言中的学习价值、事实归属、指代、时间、实体关系及偏好适用范围由模型结合上下文判断。关键词、正则和领域词典不得成为唯一的语义准入条件，也不得直接据此更新长期事实。程序负责来源、可见范围、明确授权、版本、撤销、幂等和持久化。模型无权自行提升可见范围或恢复已撤销来源。
  - 每条提交的自然用户消息按结构资格持久化 `learningEligible` 与来源引用 ID（不按内容关键词过滤、不在队列重复复制原文），关闭自动学习期间产生的消息默认不入队且不事后补学；后台构建按 `visibility` 严格隔离的上下文包交由事件绑定的原模型输出结构化提案，程序提交前逐条复核来源归属、消息活性、版本栅栏、撤销墓碑、可见性边界与时间序；
- **按事件独立消费（`R09`）**：`learning_outbox` 每行含 `event_id / status / retry_count / next_run_at / lease_until / idempotency_key / pinned_provider / pinned_model / pinned_slot`；事件 10 失败独立退避重试不阻塞事件 11；重启直接扫待处理或租约到期行，不依赖 `onIdle`；
- **锁定原模型（`V03`）**：归纳前校验 `pinned_provider + pinned_model` 可用且有凭证，不可用则仅留本地归并记录并跳过模型调用，绝不静默改投其他服务；后台费用单列；
- **提交前四重校验**：来源存在、版本未过期、未被 `revocations.jsonl` 撤销、多来源 `visibility` 取交集（无交集绝不合并；未共享旁聊线索只写入 `memory/side_chats/<id>.md`）；同一任务重试 20 次只计 1 次样本（`D03`）；网页正文永不可生成 `user_explicit` 规则（`B05`）；
- **最小 `delivery_feedback` 契约（`B01`/`B03`）**：记录 `taskId / taskRevision / attemptId / ruleId@version / audience / decision / artifactId@version / verified_followed / user_feedback`；区分入选、送达、产物符合；支持次日精准绑定历史产物 v1；用户沉默记 `unknown`；绝不按使用次数自动删除用户明确约定。

### 7.3 客户端零破坏兼容桥（`2A`）与 `arch_guard.test.ts` 演进
- **`/api/memories` 兼容投影**：将 `memory/rules/*.md` 与活跃 `memory/wiki/**/*.md` 投影为现有 `MemoryDTO`（`scope` 序列化为可读字符串如 `"webox / release_note"`、`kind` 兼容映射、`POST /api/memories/:id/correct` 原地更新同 ID 文件新版本而非换新 ID 导致 `AlcorLibrary` 折叠或把整页正文拉黑）；
- **`/api/inbox` 与工作执行兼容投影**：按 §05 将双状态映射回旧 `status` 枚举，确保现有 Mac/iOS 零改动编译与正常显示；
- **`arch_guard.test.ts` 演进**：按阶段更新显式表白名单（9 张运行态真源表 + 2 类可重建派生索引表）、确立 5 层单向依赖与唯一写源守卫（仅 `markdown_vault.ts` 可写 `memory/**/*.md`，仅 `cognitive_index.ts` 可写派生索引表），Phase 2 切受控依赖白名单。

---

## 08　分期实施路线（极简精干 · 每步可独立回退）

| 阶段 | 本期精确范围 | 核心放行门禁 |
| :--- | :--- | :--- |
| **Phase 1A · 少重复交代（纯后端零破坏）** | ① 收进 `Alcor_Replay_Cases.jsonl` + 固定五轮基线失败测试；② 按 §1.3 精准取消自然语言敏感度拦截（保密钥/SSRF/旧限制隔离）+ Bark 固定文案；③ 迁移 `002`（独立 `task_revision`、`work_attempts`、`delivery_feedback`、`learning_outbox`、双状态 `approval_state/execution_state`、`cognitive_index`、`lexical_terms`）+ `routes.ts` 旧 DTO 兼容投影；④ `markdown_vault.ts`（`rules/*.md` 5 版快照 + 哈希冲突双份）+ 共享 `resolveConstraints`（含前台候选规则）+ 后台版本化 Brief；⑤ L3 0ms 确定性控制快路径 + `last_presented_task_list_json`；⑥ `tool_spills/` 头尾预览 + `spill_read` ACL | `A01–A09`、`B01`、`B03`、`C01–C03`、`C09`（假追加队列夹具）、`V01`、`V04`、`R01`、`R04–R08`、`R10`、`U01` 全绿；现有 Mac/iOS 零改动编译与回归全绿 |
| **Phase 1B · 接上旧事（纯后端 `1C` LLM Wiki）** | ① 扩展 `markdown_vault.ts` 支持 `wiki/{global,projects}/`、`notes/`、`side_chats/`、`candidates/` + 双时态当前/历史更新；② `learning_worker`（按事件独立状态重试 + 锁定原模型）+ `recovery_watchdog`；③ `cognitive_index.ts` 双源 `lexical_terms` 短词/二元词倒排（取代 `db.ts:519` 全表 JS 扫描）+ FTS5；④ **`3A` 锚定滞后窗口（20→60 纯追加批压缩）** + 边缘线协议修复 + 压缩前静默入队；⑤ T5 遗忘全链路（含 Brief & spill）+ T6 含 `state.json`/`audit.jsonl` 清单备份恢复 | `A10`、`B02`、`B04–B05`、`C04`、`D01–D02`、`D05`、`V02–V03`、`V05`、`R02–R03`、`R09`、`R11–R12`、`U02` 全绿；WeBox + Nut75 两组体验真实复现；10 万条热查/缓存指标达标 |
| **Phase 1.5 · Mac 客户端体验联动（独立批次）** | Swift `CompanionKit`/`MacApp`：`If-Match` 内容哈希与冲突对比 UI、本地 `NSApplication.isActive` 6 秒通知迟滞、`object_registry`（文件稳定 ID）+ `object_links` + `rail_user_prefs`（耐久固定）、`AlcorLibrary` Wiki/规则分栏编辑、`Steer` vs `Follow-Up` 排队胶囊 | 外部编辑冲突对比、重命名不丢固定、零误弹通知实测通过 |
| **Phase 2 · 引擎替换 + 首个外部执行器** | 独立 PR 换 `pi-ai`（验证 Keychain 拒绝零出网）→ 独立 PR 零 Patch 验证 `pi-agent-core`（`finishTurn` / `Steer` / `Follow-Up` / 步数上限）→ `kernel/process_control.ts` + `codex_executor.ts`（直连 `codex app-server` + Git worktree / APFS 隔离，绝不做脏目录 `/undo`）；确有高频缺材料痛点后再开受限只读 MCP | `C01–C10`、`V06`、`R05–R06`、`R10`、`U04` 在真实适配器与 Mac 真机休眠/断线/进程组残留实测通过 |
| **Phase 3 · 经验复用、Topic 门禁与克制主动性** | 技能候选影子验证与 `memory/skills/*.md` 晋升；用真实语料跑 **3 臂离线回放** 决定是否默认开启软 `Topic`（`T01–T04`）；克制主动性（`HEARTBEAT_OK` + 专注模式 + 窗口去重）；按真实缺口再评估第二个执行器（ACP）、`sqlite-vec` 4 路 RRF 或按会话观察日志 | `D01–D05`、`T01–T04` 全绿；5 个真实高频场景返工下降且每项增量可独立停用 |
