# 成熟与先锋 Agent Harness 体验工程深度拆解（2025–2026）

> **调研日期**：2026-12-16 · **研究范围**：Claude Code、OpenAI Codex CLI（`codex-rs`）、Pi（`earendil-works/pi`）、Amp（Sourcegraph）、Cursor、Cline、OpenCode、Windsurf、Manus、DeepSeek Super-agent、OpenClaw、Gemini CLI、Goose、Devin 2.0  
> **核心问题**：**除了常规的「LLM → Tool Call → 写回结果」循环之外，这些成熟 Harness 在提升用户体验（流畅、冷静、可控、可信、少打扰）方面到底下了哪些暗功夫？哪些应该直接搬进 Alcor，哪些必须果断拒绝？**

---

## 一、总览：拉开体感差距的 8 大「体验工程原语」

所有让用户觉得“这东西用起来极其顺手、冷静、像真伙伴而不是笨机器人”的 Harness，背后都收敛到了同一组 8 项非显性工程机制：

| 体验原语 | 行业最佳范本 | 底层核心机制 | 给用户带来的真实体感 |
| :--- | :--- | :--- | :--- |
| **1. Prompt Cache 优先架构** | Claude Code、Codex、Manus、Mastra | 字节级静态前缀冻结、`<system-reminder>` 尾端注入、`clear_at_least` 批量清理、Cache-Safe Fork 压缩、禁止动态增删工具定义 | 多轮对话首字延迟（TTFT）从几秒压到亚秒，费用直降 ~90% |
| **2. 飞行中双意图书写（Steer vs Queue）** | Codex（`Enter` 插话 / `Tab` 排队）、Pi（`steer` / `followUp`）、Claude Code（灰显队列 + `↑` 撤回编辑） | 区分「当前工具完立即改向（带 `expectedTurnId` 防竞态）」与「本轮自然结束后接力」 | 用户再也不必盯着转圈傻等，也不用怕一打断就废掉前 10 步成果 |
| **3. 可逆与外科手术式回退** | Claude Code（4 选 1 `/rewind`）、Cline（独立 Shadow Git 3 选 1）、OpenCode（`/undo` 自动把原提示词放回输入框） | 与用户仓库解耦的写前快照 + 对话节点配对；*反例：Codex 2026 删掉 `/undo` 避免污染脏工作区* | 彻底消除“怕它改烂东西”的焦虑，敢放手让它干活 |
| **4. 消灭审批疲劳的三层信任栈** | Claude Code（OS 沙箱降 **84%** 弹窗 + **Reasoning-Blind** 审批分类器）、Codex（Seatbelt 读写分离 + Starlark `prefix_rule` 内置单测） | 读/安全写靠内核沙箱零弹窗；规则走 Token 数组而非脆弱正则；高阶代审剥离模型自我辩护防注入 | 破解 Anthropic 实测的「93% 盲点同意」困局，既省点击又真安全 |
| **5. 工具大输出无损溢出 + 头尾预览** | Claude Code（`<persisted-output>` 落盘 + 2KB 预览 + 路径）、DeepSeek（~8KB Inline / Spill 句柄）、Codex（头尾截断保留最终报错） | 超阈值原文落盘留句柄，模型默认拿头+尾预览，需要时再切片/搜索 | 既不撑爆上下文和 HTTP 413，又不丢关键报错栈尾 |
| **6. 丝滑的分支、交接与防腐卫生** | Pi（`/tree` + `branch_summary`）、Amp（`Handoff` 提炼可编辑新草稿 + `read_thread` 异步读旧线程）、OpenClaw（压缩前静默 `NO_REPLY` 刷写记忆） | 跑偏/换方向时把提炼结论带回主线，不让 40 轮试错脏污主对话；压缩前强制落盘防失忆 | 主对话用半年依然干净清晰，旧旁聊随时按 ID 调取不膨胀 |
| **7. 克制的后台自治与通知迟滞** | DeepSeek Super-agent（≤100 字原则 + Watchdog + 订阅直通）、OpenClaw（`HEARTBEAT_OK` 静默协议 + `activeHours`）、Claude Code（**6 秒通知迟滞**） | 默认沉默、按需开口；等用户超过 6 秒或窗口失焦才发系统通知；后台失败先静默重试再简明上报 | 后台并行跑 5 件事也不会变成弹窗骚扰机 |
| **8. 透明无感的能力分级与细节打磨** | Amp（`Oracle` 只读重推理工具 + 砍掉冗余 TODO）、Goose（连续失败 N=2 自动升 Lead 救场）、Codex（`item/started` 精准动作流 + `unified_exec` 持久 PTY）、Claude Code（`/btw` 暖缓存侧边快问 + `/context` 占比视图） | 日常快响应，遇难自动借脑；进度只报真实动作与对象，不编造阶段；`@` 极速引用 | 平时轻快如聊天，关键时刻顶得上资深工程师 |

---

## 二、头部双雄深度拆解：Claude Code vs. OpenAI Codex CLI

### 1. 延迟、流式与缓存工程（真正决定「快不快」）
- **Claude Code**：
  - **字节级前缀纪律**（Anthropic 工程师 Thariq Shihipar 公开复盘）：系统提示 → 静态工具 → 项目上下文 → 历史 → 易变尾端严格排序；缓存命中率下跌被视为线上事故（SEV）。
  - **`<system-reminder>` 尾端注入**：CWD 变化、Plan 模式切换、日期变化、`CLAUDE.md` 更新绝不改写顶部 System Prompt，全部包成 `<system-reminder>` 附在当前轮消息尾端，保住前 N 万 Token 的字节一致性。
  - **三级压缩管线**：① **Microcompact**（剥离/落盘超大旧工具输出）；② **服务端 Context Editing**（`clear_tool_uses_20250919` / `clear_thinking_20251015` 配合 **`clear_at_least` 批量清理**，攒够一大块再清一次，避免每轮微小清理反复打穿缓存）；③ **Cache-Safe Fork Auto-Compact**（自动压缩调用刻意复用父会话完全相同的系统提示与工具前缀，让压缩本身吃满热 KV Cache，并配连续失败熔断器）。
  - **状态区分与 `/btw` 暖缓存快问**：区分“正在生成（token 计数跳动）”与“Waiting for API response（卡住，提示可按 Esc）”；`/btw <问题>` 复用热前缀（禁工具）开一次性只读浮窗回答顺手小问题，零污染主历史；`/fast` 同权重切换高吞吐路径实现 ~2.5× 输出速度。
- **OpenAI Codex CLI（`codex-rs`）**：
  - **无状态 Responses API + 确定性前缀**（OpenAI 2026-01 *"Unrolling the Codex agent loop"*）：关闭服务端状态（`store: false` 兼容 ZDR），传稳定 `prompt_cache_key`，严格固定 `instructions → 排序稳定的 tools（防 MCP 列表乱序）→ developer → user`，沙箱或目录变更一律发新消息不改前缀。
  - **服务端不透明压缩（`/responses/compact`）**：达到阈值返回加密的 `encrypted_content` 压缩项，在无状态循环里保留深层轨迹状态。
  - **双向结构化流协议（`codex app-server`，2026-02）**：JSON-RPC 2.0 按 `item/started → delta → item/completed` 精准推送每步推理摘要、命令输出与 Diff，支持 `generate-ts` 自动生成零漂移 TypeScript 类型定义。

### 2. 打断、转向与回退（真正决定「敢不敢用」）
- **双模插话**：Codex v0.163.0 起默认 **`Enter` = `turn/steer`**（带 `expectedTurnId` 乐观并发校验，防止插到刚结束的旧轮次），**`Tab` = 排队下一轮**；Claude Code 运行中输入按 `Enter` 灰显入队在当前工具批后注入，按 **`↑` 方向键可直接把排队消息拉回编辑框修改或撤回**。
- **外科手术式回退 vs. 血泪反例**：
  - **Claude Code `/rewind`（`Esc Esc`）**：记录自身文件工具的写前快照（留 100 步 / 30 天），提供 **4 选 1**：① 回退代码+对话 ② 仅回退对话 ③ 仅回退代码（保留排查结论！） ④ 从此处局部压缩。且诚实声明不覆盖 raw Bash 副作用。
  - **Codex `/undo` 移除教训（Issues #8804 / #9203）**：Codex 曾做后台 `ghost_commit` + `/undo`，但在 2026 年初**主动砍掉了 `/undo`**——原因是在用户已有未提交修改/未跟踪文件的脏工作区上做隐式 Git 回退，极易造成静默丢代码与目录膨胀。**这直接印证了 Alcor Phase 2 采用「独立 Git worktree / APFS 写时复制克隆 + 显式 Diff 审阅」而不是在用户原目录做隐式回退有多正确！**

### 3. 权限、信任与反审批疲劳（真正决定「烦不烦」）
- **Anthropic 公开硬数据**：传统人工逐条审批下，用户因疲劳会**盲目点同意 ~93% 的请求**；给 Bash 加上 **OS 级沙箱**（macOS Seatbelt + Linux `bubblewrap` + 经 Unix Socket 强走本机域名代理）后，权限弹窗直接暴跌 **84%**。
- **Codex Starlark `.rules`（`prefix_rule`）**：按解析后的命令 Token 数组（非易碎正则）写 `allow/prompt/deny` 规则，且**内置 `match`/`not_match` 自测用例**，可在本地 CLI 预演校验。
- **Claude Code Auto Mode「Reasoning-Blind（盲于模型辩解）」安全架构**：自动审批分类器分两级（快初筛 → 慢复核），最关键的防注入设计是：**分类器只看「用户消息 + 待执行工具调用参数」，彻底剥离 Assistant 的所有正文、推理链和外部工具输出**！这样网页或代码库里的恶意注入文本永远无法通过洗脑 Agent 来游说分类器放行危险动作。

### 4. 指令、技能与记忆的渐进披露（真正决定「越久越清晰」）
- **分层按需加载**：Claude Code 子目录 `CLAUDE.md` 与带 `paths:` YAML 前置条件的 `.claude/rules/*.md` 平时休眠、碰触对应路径才加载；Codex 用 `AGENTS.md` + `AGENTS.override.md` 叠加 **32 KiB 字节硬顶**（`project_doc_max_bytes`）。
- **两级技能披露（行业完全收敛）**：`SKILL.md` 启动只加载 `name + description` 极简路由目录，命中任务再读正文与脚本。
- **两阶段后台记忆整理**：Claude Code 的 **Auto-Dream**（200 行/25KB `MEMORY.md` 硬顶 + 空闲 4 阶段整理）与 Codex `codex-rs/memories/`（Phase 1 轨迹抽提 → Phase 2 合并精炼）异曲同工。

### 5. 工具输出、崩溃恢复与通知迟滞
- **Claude Code `<persisted-output>` + Codex 头尾截断**：Claude Code 超 25K token / 30–50KB 写盘留 2KB 预览 + 路径句柄，杜绝截断丢信息；Codex 保留头+尾（但纯截断不落盘会丢中间报错）。**Alcor 应该两者兼取：全量落 `tool_spills/` + 返回“头+尾预览 + 句柄”！**
- **Claude Code JSONL 崩溃教训**：流式崩溃或截断若破坏 `tool_use`/`tool_result` 紧邻配对或损坏 extended-thinking 签名，会话将无法续跑——要求上下文装配器做严格线协议图修复。
- **6 秒通知迟滞（Notification Hysteresis）**：Claude Code 的 `permission_prompt` 钩子等 **~6 秒**才触发通知（`idle_prompt` 等 ~60 秒）——你正盯着屏幕秒点同意时绝不会多弹一条烦人系统通知！

---

## 三、其他先锋 Harness 精华拆解（补齐 CLI 之外的个人助手体验）

1. **Pi（`earendil-works/pi`，2026 已发布 1.0 & Pi Durable）**：
   - **树状会话（`/tree` + `branch_summary`）**：单份 JSONL 存成有向树，切换分支时把离开的那条试错分支自动浓缩成一个 `branch_summary` 节点挂在新分支上——不丢教训、不带噪音。
   - **跨厂商无缝换模型**：`pi-ai` 切换模型时自动把推理块转译为可移植 `<thinking>` 语义，不中断上下文。
   - **极简 `<1,000` Token 系统提示**：少写空洞指令，反而让前沿模型更听话。
2. **Amp（Sourcegraph）**：
   - **`Handoff` 替代盲目压缩**：围绕用户的「下一个目标」从长会话提炼精简决策+文件清单，填进新线程的**可编辑草稿框**（人审完再发）；2026 Amp Neo 在 90% 窗口重新加回自动压缩，但**切任务/清视野仍首选 Handoff**。
   - **`read_thread` 跨线程按需子代理**：引用旧线程 ID 时派独立轻量代理异步精读旧记录，只回传与当前相关的几句结论。
   - **`Oracle` 只读深思工具 + 砍掉 TODO（"TODOs Are Done"）**：快主循环遇难题才调重推理工具；前沿模型已能自跟踪步骤，主动删掉冗余 TODO 控件反升清爽度。
3. **Cline & OpenCode & Cursor**：
   - **Cline 独立 Shadow Git + 3 选 1 回退**（仅退文件 / 仅退对话 / 两者同退）+ 仅对比本任务改动的干净 Diff；
   - **OpenCode `/undo` 自动把你刚才发的话填回输入框**（微调两个字就能秒重发！）；
   - **Cursor `@` 精准引用 + 粘性固定（Pinned Context）+ Background Agents Inbox**（后台多任务完结统一收进冷静收件箱按需验收，不轰炸主对话）。
4. **Manus 上下文工程六律（含 2026 自我纠偏）**：
   - ① KV-Cache 命中率是第一指标（前缀严禁放秒级时间戳）；② 静态工具表 + 状态机门控而非中途删改工具定义；③ 文件系统即无限外部上下文；④ **保留错误轨迹在历史里**（擦掉失败记录会导致模型原地无限重试同一错法！）；⑤ 适当微调观察措辞防 Few-Shot 机械复读；⑥ **重要纠偏**：Manus 后来复盘持续重写 `todo.md` 吃掉了 **~30% Token**，已演进为按需结构化规划而非每步硬背待办单。
5. **OpenClaw & DeepSeek Super-agent & Goose**：
   - **OpenClaw**：压缩前触发隐藏 **`NO_REPLY` 静默刷写记忆**防失忆；后台定时检查走 **`HEARTBEAT_OK` 静默协议 + `activeHours`（联动 macOS 专注模式）+ `isolatedSession` + `lightContext`**。
   - **DeepSeek Super-agent**：主对话严格惜字如金（≤100 字汇报，详稿留在卡片/文件）；**订阅直通**（用户回复某后台任务卡直接路由给对应 Worker 不污染主线）；外部 **Watchdog** 先静默自愈再简洁上报。
   - **Goose**：确定性 **Lead/Worker 自动救场**（快速 Worker 连续失败 `N=2` 次时，在回合边界自动切 Lead 救场 2 轮再交回，严禁流式中途切模型）。

---

## 四、按 Alcor 设计哲学过滤后的专属落地清单

> **过滤基准**：对照 [ALCOR_DESIGN_SYSTEM.md](../ALCOR_DESIGN_SYSTEM.md)（*“第一眼简单精致，第二眼发现惊喜；只展示已知的动作和对象，不虚构进度、不展示内部推理或整段工具日志；不为每个工具单独造卡片”*）与当前 MacApp 已有能力（已有 `AlcorThinking`、文件进度行、`AlcorDepthWave`、提醒时间滚轮、旁聊与工作区卡片）。

### P0 · Phase 1 直接融入后端契约（低成本、体感跃升最大）
1. **工具输出「全量 Spill + 头尾预览 + 句柄」**（Claude Code + Codex + DeepSeek）→ `runtime/tool_executor.ts`：超过阈值落 `tool_spills/<id>.txt`，返回头部+尾部摘要（既看命令又看最终报错栈）+ 稳定 ID 句柄；同时**保留失败工具轨迹**（Manus 律，不洗白失败）。
2. **批量单调 Cache 清理水位线（`clear_at_least` 语义）+ 缓存命中率回归断言**（Claude Code + Manus）→ `runtime/context_assembler.ts`：攒够大块可清 Token（如 ≥20K）或冷窗期才推进水位线；前缀严禁放秒级时间戳；尾窗分页强制修复 `tool_call`/`tool_output` 配对与孤立思考签名。
3. **6 秒 / 窗口失焦通知迟滞**（Claude Code `Notification`）→ `orchestration/notifications.ts`：Mac 窗口正前台聚焦且审批/完成等待未满 6 秒不发系统/Bark 推送（仍保持 Bark 固定脱敏文案）。
4. **运行中双意图书写（`Return` 插话 Steer vs `⌥Return` 排队 Follow-Up + 可撤回编辑排队胶囊）**（Codex + Pi + Claude Code）→ 强化现有 `steerSession`（补 `expectedRevision` / `followUp` 队列与取消排队接口），Mac 端输入框上方挂极简淡灰胶囊，符合 Mac 59 克制美学。
5. **压缩前静默记忆刷写（`NO_REPLY` Pre-Compaction Flush）**（OpenClaw）→ `runtime/rolling_context.ts` + `learning_outbox`：主对话触发滚动压缩/观察日志折叠前，自动把尚未落账的明确约定与关键事实推入持久化学习事件，确保长对话永不失忆。

### P1 · Phase 1B / Phase 2 高价值升级
6. **旁聊 / 切任务支持「Amp 式可编辑 Handoff 草稿 + Pi 式 `branch_summary` 带回 + `read_thread` 按需回查」**：现有 `SideChat` 已有锚点和带回总结，补齐「按需用工具精读历史旁聊 ID」与「开旁聊时自动提炼目标相关简报」，让主对话永远清清爽爽。
7. **撤回重发自动填回输入框（OpenCode）+ 工作区文件 3 选 1 精准回退（Claude Code / Cline）**：利用现有 `workspace_snapshots/` 与软覆盖 `supersede`，支持「仅退文件 / 仅退对话 / 同退」，且在文件被用户外部改过时显式提醒（吸取 Windsurf 反例）。
8. **Codex `app-server` 精准动作流 + 独立 Worktree 隔离 + Token 数组前缀授权规则**：把 `item/started` 直接映射为 Alcor 既有的克制状态行（“正在运行 `bun test`”），详细 Diff/日志藏在可展开二级抽屉（对应 Claude Code `Ctrl+O`）；外部编程一律走独立 worktree/APFS 克隆，绝不做 Codex 已废弃的脏目录 `/undo`。
9. **Mac 端 `If-Match` 内容哈希保存 + 在外部编辑器/访达直达**（Claude Code `Ctrl+G`）：完美配合 Alcor 的 Markdown 真源，`AlcorInlineEditor` 保存带内容哈希校验，冲突保留双份。

### P2 · Phase 2–3 进阶体验打磨
10. **旁聊「暖缓存零工具快问（`/btw` 模式）」**：借主对话热前缀亚秒级回答随口小问题，不写主历史。
11. **后台任务「安静协议 + 专注模式联动 + 失败 2 次自动升级模型救场」**（OpenClaw `HEARTBEAT_OK` + Goose `Lead/Worker`）：后台静默巡检零打扰，Worker 连挫自动在回合边界换强模型破局。
12. **安静的上下文预算透视卡（Hub 二级入口）+ `@` 极速对象引用**：不污染主聊天流，在二级弹窗透明展示 `身份 / 规则 / 观察日志 / 近轮 / 工具` Token 占比与今日费用，支持「按焦点整理上下文」。
13. **Reasoning-Blind 审批守卫**（仅当未来开启无人值守自动审批时启用）：复刻 Claude Code Auto Mode 的防注入铁律，只看用户目标 + 有效约束 + 工具原参数，彻底屏蔽模型辩解与外部网页正文。

### 明确拒绝的 6 大行业反模式（绝不引入 Alcor）
1. ❌ **每步重写 `todo.md` 塞进上下文**（Manus 实测烧掉 ~30% Token，Amp 已删除 TODO 控件）。
2. ❌ **花哨随机等待文案或把原始 CoT 推理流直接铺满主对话**（违背 Alcor「界面有教养、只报已知动作与对象」铁律）。
3. ❌ **在用户真实项目目录做隐式 Git `/undo` 或全局盲回退**（Codex `#8804` 丢数据教训 + Windsurf 覆写用户手改反例）。
4. ❌ **会话中途动态增删工具表或往系统前缀塞秒级实时时间**（KV-Cache 杀手）。
5. ❌ **后台任务往主对话刷进度流水账**（违背 DeepSeek 注意力预算与 OpenClaw 静默协议）。
6. ❌ **把外部 Harness 的原始数百行终端日志直接倒进主聊天流**（必须落盘为可点击产物卡片，由 Companion 精炼转述）。

---

## 五、核心一手来源索引

- **OpenAI Engineering**: *Unrolling the Codex agent loop* (2026-01-23) · *Unlocking the Codex harness: how we built the App Server* (2026-02-04) · `github.com/openai/codex` · `developers.openai.com/codex/{app-server,rules,security,guides/agents-md}`
- **Anthropic Engineering & Claude Code Docs**: *Claude Code Sandboxing* · *Claude Code Auto Mode* · *Effective Context Engineering for AI Agents* · *Lessons from Building Claude Code: Prompt Caching* (Thariq Shihipar) · `code.claude.com/docs/en/{checkpointing,sandboxing,memory}`
- **Pi (`earendil-works/pi`)**: `pi.dev` · `mariozechner.at` · `earendil.com`
- **Amp (Sourcegraph)**: `ampcode.com` (*Handoff*, *TODOs Are Done*, *Raising an Agent*, Amp Neo)
- **Manus**: *Context Engineering for AI Agents: Lessons from Building Manus* (`manus.im`)
- **DeepSeek Super-agent**: `github.com/deepseek-ai/dsh-superagent-prototype`
- **OpenClaw / Cline / OpenCode / Cursor / Gemini CLI / Goose / Devin**: `openclaw.ai` · `cline.bot` · `opencode.ai` · `cursor.com` · `geminicli.com` · `goose-docs.ai` · `cognition.com`
