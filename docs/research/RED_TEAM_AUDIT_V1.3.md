# V1.3 架构规格书独立红队审计记录与处置台账

> **审计日期**：2026-12-16 · **审计方式**：独立上下文、严格反附和红队主架构师子代理，直接对照仓库实测代码（`001_core.sql`、`db.ts`、`gateway.ts`、`tool_gateway.ts`、`turn_loop.ts`、`context_builder.ts`、`tool_executor.ts`、`work_sessions.ts`、`file_memory.ts`、`BackendModels.swift`、`InlineApprovalCard.swift`、`AlcorReader.swift`、`AlcorRecents.swift`、`arch_guard.test.ts`）与 V1.2 / `Alcor_Replay_Cases.jsonl` 逐条交叉核验。

---

## 一、全部 8 项 P0 架构漏洞与处置状态（均已在 V1.3 修订版关闭）

| 编号 | 红队查出的真实漏洞（附源码实证） | 处置结果（已落入 `BACKEND_ARCHITECTURE_SPEC.md` V1.3） |
| :--- | :--- | :--- |
| **P0-1** | **双阶段「SQLite 热声明 + 可自由编辑 Wiki Markdown」实为隐形双向同步引擎**：热写与闲时编译之间存在双份权威；用户在 Obsidian 删 `[claim:c_41]` 标签或改散文时，L1 `cognition/` 无法在不违背依赖方向/不调模型的情况下反向解析回双时态 SQLite。 | ✅ **已修复（§02）**：严禁反向解析自由散文回 SQLite。Phase 1 严守单一写源（规则/手写笔记在 MD，高频双时态声明在 SQLite + 只读 Wiki 视图）；Phase 2 若做混合可编辑 Wiki 强制使用显式机器围栏 `<!-- alcor:claims:start/end -->` 与人类笔记区物理隔离，并列为**明早决策点 #1** 交用户最终拍板。 |
| **P0-2** | **自相矛盾：`U03`（外部删一行即静默写永久墓碑）与 §6.1 / V1.2 §6.1（外部删文件仅暂停投递不永久遗忘，且外部改文件不可静默提权）直接冲突**。 | ✅ **已修复（§6.1、§09）**：删除 `U03` 的静默撤销与自动 `user_override` 提权机制；统一为外部删改仅置 `paused_external_edit` 暂停投递并提示确认，绝不静默生成永久墓碑或越权升级。 |
| **P0-3** | **把「当前动态焦点」放进静态前缀 `MEMORY.md` 同时造成范围泄漏（`A04/A09/V02/V05/V06`）与每轮打穿 Prompt Cache（`instructions_changed`）**。 | ✅ **已修复（§2.1）**：Phase 1 不把动态焦点塞进系统前缀；明确动态焦点只进按 `Visibility/Scope` 过滤后的尾端 `[TURN CONTEXT]`；静态全局索引页须像 `USER.md` 一样在 `work`/外部执行器剥离，且仅缓存冷窗（>5 分钟）重写。 |
| **P0-4** | **滑动 40 条尾窗（`LIMIT 40`）在第 41 轮后每轮踢出最老一条，导致历史前缀 100% 失配、彻底打穿 Prompt Cache**；且无上限追加 `observations/<convId>.md` 3 个月会撑爆窗口且与 T5 遗忘冲突。 | ✅ **已修复（§3.2）**：改用**锚定滞后窗口**（`WHERE (created_at, rowid) > anchor`，20→60 纯追加增长，攒够 40 条一批推进锚点），既保持 $O(\text{window})$ 有界内存又保住连续 40 轮 Prompt Cache；`observations/` 移至 Phase 2/3 并强制带 Reflector 上限与 T5 清洗。 |
| **P0-5** | **现库 `approvals_executions` 是多态双行（`execution` + `approval` 经 `linked_execution_id` 关联），且 Swift 端（`InlineApprovalCard.swift`、`AlcorRecents.swift:233`、`BackendModels.swift:793`）硬编码 `status == "pending"` 并把 `not_started`/`dispatching` 全判成 `.unknown`（「未知外部副作用」报警！）**。 | ✅ **已修复（§5.1、§7.3）**：明确 `execution` 行为执行态权威、`approval` 行 1:1 关联同步；恢复 V1.2 §08 的线协议兼容投影（`waiting→pending`、`not_started→planned`、`dispatching→pending`），Mac/iOS 零报错零误报。 |
| **P0-6** | **Companion 与 Router 合一后暴露两处运行时缺口**：① 流式输出 30 秒中途用户发「别发了」会卡在 `pendingSteers`（`turn_loop.ts:487`），且 `R05`（「刚才第二个不用了」）缺少持久化的展示列表快照；② 前台回合 `resolveConstraints()` 跑在模型提出 `taskKind` 之前，导致 `R01` 因果死锁（V1.3 误删了 V1.2 §3.1 的候选规则注入）。 | ✅ **已修复（§3.1、§3.2）**：增补 L3 0ms 确定性控制快路径 + `last_presented_task_list_json` 持久化快照；恢复 V1.2 §3.1 前台 `unknown` 时注入带标记候选规则机制。 |
| **P0-7** | **`db.ts:427` `updateSessionTaskSpec` 每次写 `task_spec_json`（包括 `pauseReason`、`pendingUpdates`、`clarificationCount`）都会无条件自增 `sessions.revision`**！若直接拿它当 `taskRevision`，正常执行与重试就会误杀合法 attempt 与活跃审批！ | ✅ **已修复（§04）**：独立新增 `sessions.task_revision` 列，仅在用户改目标/改约束/临时覆盖/取消时递增，与操作元数据写彻底脱钩。 |
| **P0-8** | **多声明聚合 Wiki 页破坏单条 5 版快照、混合多可见性风险，且 T5 遗忘漏掉了 `Task Brief`、`MEMORY.md`、`observations/` 与 `tool_spills/`**。 | ✅ **已修复（§2.1、§6.2 T5）**：Wiki 视图按 `Visibility` 根路径物理隔离（不混放私密旁聊）；T5 遗忘全链路补齐上述所有派生存储，并明确聚合页遗忘时同步清理含该声明的旧快照。 |

---

## 二、全部 4 项 P1 缺陷与处置状态

| 编号 | 红队查出的问题 | 处置结果 |
| :--- | :--- | :--- |
| **P1-1** | **Phase 1 严重膨胀**：初稿把 12 张新表与 17 个子系统全塞进 Phase 1A+1B（含大量需改 Swift 端的特性如 `rail_user_prefs`、6s 窗口焦点迟滞、Auto-Dream 编译器、Phase 2 才用的 `process_control.ts`）。 | ✅ **已瘦身（§08）**：将客户端联动项抽入独立 Phase 1.5，`process_control.ts` 移回 Phase 2，Phase 1A/1B 回归纯后端零破坏极简闭环；并列为**明早决策点 #2**。 |
| **P1-2** | **Mac/iOS 客户端契约细节**：`MemoryDTO.scope` 为 `String?`、`AlcorReader.swift` 仅认 4 种旧 `kind`、保存走 `POST /api/memories/:id/correct` 且 `file_memory.ts:240` 会换新 ID（导致 `AlcorLibrary` 详情折叠）并拉黑整段旧文本；`arch_guard.test.ts` 三条旧断言会挂。 | ✅ **已修复（§7.3）**：补齐 `/api/memories` 兼容投影（保留稳定 ID 不换新 ID/不整段拉黑）与分阶段 `arch_guard.test.ts` 演进契约。 |
| **P1-3** | **5 处隐蔽的 V1.2 防线回退**：未拆清 `tool_gateway.ts` 哪些正则留/删；丢了“SQLite 写事务外做 I/O”硬纪律与现 `gateway.ts:76` 把崩溃 `stale_recovered` 预算静默归零的 Bug；`delivery_feedback` 契约过简；T6 备份漏了 `state.json`（存工具权限规则！）与 `audit.jsonl`。 | ✅ **已修复（§1.3、§6.2、§7.2）**：全部恢复并补全（`pending_settlement` 独立列账、T6 清单纳入 `state.json` + `audit.jsonl`、`delivery_feedback` 三态契约）。 |
| **P1-4** | **4 处运维安全契约缺失**：`tool_spills/` 缺 `spill_read` 工具/会话 ACL 且现 `tool_executor.ts:94` 泄露宿主机绝对路径；`learning_outbox` 未锁 `(provider, model, roleSlot)` 致 `V03` 易失效；`lexical_terms` 未声明同步索引 `messages`（替换 `db.ts:519` 全表 JS 扫描）；`C09` 在 Phase 1A 依赖 mock 夹具未注明。 | ✅ **已修复（§3.2、§7.1、§7.2、§08）**：补齐 `spill_read` + ACL + 去宿主机路径、`learning_outbox` 模型锁定列、双源 `lexical_terms` 与 `C09` 夹具说明。 |
