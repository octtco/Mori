# Alcor 全链路可回溯方案（Traceability, Forensics & Replay Spec V1.1）

> **共创评审记录**：基于 Alcor `refactor/backend-v1`（`cfd382f`）源码实查，并与 **Codex `gpt-6.3-astra`** 完成两轮深度对抗推演（Round 1 方案拍板 + Round 2 六项隐患攻防收敛），并在 V1.1 补充**「效果优先、消除纯浪费写盘」**的默认策略后定稿。\
> **核心目标**：用一套零第三方依赖、零主库污染的本地可回溯架构，同时打通 **5 秒线上排障**（Root-Cause Forensics）与 **迭代升级防回退**（Update Safety & Deterministic Replay）两条闭环。

> [!IMPORTANT]
> **一句话架构共识**
> 跨持久化队列使用最小 `_trace` 载体做恢复锚点，跨延迟用户动作新建 `traceId` 并用 `trace_links` 建有界因果 DAG；正常对话存全量 **Context Manifest**（含 `included`/`suppressed` 候选与淘汰原因），异常时默认开启 **`errors_only` 脱敏请求现场捕获**；ACP 运行态采用崩溃安全的未压缩 NDJSON，T6 旧备份恢复合并当前 tombstone 后自动清洗，**`runtime_fingerprints` 从 P0 起绑定每条 trace** 以直接支撑版本升级前后指标对比。

---

## 一、现状实查：Alcor 当前最致命的 6 个排障断点

在动手设计前，我们对 `assistant/src/` 与 `data/assistant/` 做了全仓核查，定位出 6 个直接拖慢排障与更新的真实断层：

1. **`traceId` 形同虚设**：[types.ts](../assistant/src/types.ts#L597) 和 [gateway.ts](../assistant/src/kernel/gateway.ts#L437) 虽已预留 `traceId`，但全仓 **0 处调用方传入**，每条 `turn_traces.metadata_json.traceId` 均为 `null`；HTTP/WS、Routine、Watchdog、Tool、ACP、LearningWorker 之间没有因果串接。
2. **`turn_traces` 无法还原模型真实输入**：[context_builder.ts](../assistant/src/agent/core/context_builder.ts) 只输出 `blocks` 和 `recalledMemoryIds`，不记录**被抑制的记忆/规则及其抑制原因**、instructions/tools hash、历史消息顺序、compaction 锚点与 egress 决策——记忆漏召回时无法区分「没搜到 / 被排序压低 / 被 visibility 过滤 / 被 compaction 截断」。
3. **Provider 错误细节被过度丢弃**：[gateway.ts](../assistant/src/kernel/gateway.ts) 仅记录 `err.name` 与 `retryCount`，丢弃了 `ProviderHttpError` 中的 HTTP status、provider error code、`x-request-id`、`retry-after`、`finish_reason` 与脱敏错误体（导致像近期线上 `gateway.model_error` 只能看到一条空泛错误）。
4. **ACP 缺少帧级可恢复留痕**：[acp_client.ts](../assistant/src/agent/orchestration/executors/acp_client.ts) 仅在内存保留最近 60 段 / ~2000 字符 stderr，丢弃非 JSON stdout 且不持久化 JSON-RPC 往返帧；一旦 `agy acp` 卡死或审批无响应，无法判断卡在 Alcor bridge 还是外部子进程。
5. **`audit.jsonl` 存在性能与遗忘合规双重隐患**：[db.ts](../assistant/src/kernel/db.ts#L581-L584) 用 `readFileSync` 全量加载整份文件且无轮转；更关键的是 [forget_and_backup.ts](../assistant/src/agent/orchestration/forget_and_backup.ts) 的 T5 `forget()` 不会清洗 `audit.jsonl`，旧备份还原时存在残留风险。
6. **缺少版本归因与“线上 Trace → 离线回放”闭环**：更新 Prompt、检索排序、路由策略或 `agy` CLI 版本时，无法按版本指纹对比报错率/缓存命中率/截断率，也无法把一条真实线上事故一键脱敏转为回归用例。

---

## 二、总体架构与边界拍板

### 2.1 存储分层拓扑

```mermaid
flowchart LR
  subgraph Entry["入口层 (Client / Routine / Watchdog)"]
    C["Mac / iOS Client\nX-Client-Request-Id"]
    R["Routine / Watchdog"]
  end

  subgraph Core["主业务域 (SoT 边界不变)"]
    API["HTTP / WS Routes\n生成 root traceId\n回传 X-Trace-Id"]
    TL["TurnLoop + ContextBuilder\nToolExecutor + Orchestrator"]
    GW["kernel/gateway.ts\nKernelTraceSink 单向回调"]
    DB["assistant.sqlite\n12 SoT 表 + 2 派生索引\n仅在现有 JSON 写入 _trace"]
    AUD["audit.jsonl\n低容量安全审计\n尾部流式读 + Forget 压缩"]
  end

  subgraph Sidecar["可回溯侧车域 (data/assistant/trace/)"]
    Q["Fail-Open 内存批队列\n正常直入 SQLite · 异常降级 spool"]
    TS["trace.sqlite\n8 张表 + <16KB 压缩载荷内联"]
    ND["runs/tr_x/at_x.acp.ndjson\n运行态页缓存直写 -> 终态 gzip"]
    BL["blobs/aa/sha256.json.gz\n>=16KB 组件级大 Blob + source taint"]
    EX["exports/Alcor_Replay_Cases.jsonl\n脱敏离线回放基线"]
  end

  C --> API
  R --> TL
  API --> TL
  TL --> GW
  TL --> DB
  GW --> Q
  TL --> Q
  API --> Q
  Q --> TS
  TL --> ND
  Q --> BL
  TS --> EX
  DB -. "T5 Forget / T6 Restore\n双向合并 tombstones.jsonl" .-> TS
  DB -. "受控压缩" .-> AUD
```

### 2.2 硬边界守恒（严格满足 `arch_guard.test.ts`）

| 约束维度 | 最终拍板 |
| :--- | :--- |
| **主库 `assistant.sqlite`** | **不新增任何 trace 表、不改现有 12 张 SoT 表列结构**；保留现有 `turn_traces` 作轻量兼容投影，避免撑大 WAL 与 `VACUUM INTO` 热备。 |
| **5 个 `kernel/` 文件** | **不新增第 6 个 kernel 文件**；仅做两处最小单向改动：<br>1. `kernel/gateway.ts` 新增可选 `traceSink?: KernelTraceSink` 回调（kernel 零依赖 agent）；<br>2. `kernel/db.ts` 让 `appendAuditEvent` 支持可选 `traceId`/`spanId`，并把 `listAuditEvents` 改为尾部流式读取。 |
| **第三方依赖** | **0 新增 npm 运行时依赖**，全部复用 `bun:sqlite` 与 Node/Bun 内置 `node:zlib`、`node:crypto`、`node:fs`。 |
| **Swift 核心 DTO** | **不修改受 `arch_guard` 保护的 Swift 核心结构体必填字段**；通过 `MessageDTO.metadata["traceId"]` 与 `X-Trace-Id` 响应头零破坏透传。 |

### 2.3 磁盘目录布局

```text
data/assistant/
  assistant.sqlite               # 业务 SoT（保持轻量）
  state.json
  audit.jsonl                    # 低容量安全审计（尾部流式读 + 轮转 + Forget 受控压缩）

  trace/                         # 独立可回溯侧车（可独立 TTL 清理与故障自愈）
    trace.sqlite                 # 8 张因果索引、指纹与墓碑表
    tombstones.jsonl             # 跨备份/跨恢复合并的便携墓碑日志
    spool/                       # Fail-open 落盘缓冲（防止 sidecar 锁/损坏丢关键事件）
      2026-12-18/
        events-001.jsonl
    runs/                        # 活跃 attempt 的未压缩崩溃安全帧流
      <traceId>/
        <attemptId>.acp.ndjson
        <attemptId>.provider.ndjson
    blobs/                       # 组件级内容寻址脱敏压缩 Blob
      <2-hex>/
        <sha256>.json.gz
    exports/
      Alcor_Replay_Cases.jsonl    # 一键导出的脱敏回归回放集
```

---

## 三、核心数据模型与六跳因果串联

### 3.1 统一 ID 体系与跨重启传播规则

- **`traceId`（`tr_<uuid>`）**：永远仅由 Alcor 本地服务端生成（**绝不信任客户端传入的 `X-Trace-Id` 作为主键**，客户端上报的 trace ID 仅用于 `/api/client-diagnostics` 关联原始请求）。
- **`spanId`（`sp_<16hex>`）+ `parentSpanId`**：标识单次可计时操作（模型调用、工具执行、审批等待、ACP 请求、学习提议、推送投递）。
- **因果排序**：严禁依赖墙上时间 `createdAt` 判序，使用侧车持久化的 **`trace-local eventSeq`**。

**跨持久化边界 `_trace` 最小载体**（写进主库现有 4 个 JSON 列，不改表结构）：

```json
{
  "_trace": {
    "schemaVersion": 1,
    "traceId": "tr_019b...",
    "originSpanId": "sp_a1b2c3d4e5f60718",
    "rootKind": "user_turn",
    "createdAt": "2026-12-18T02:30:00.000Z"
  }
}
```

- 落点：`messages.metadata_json._trace`、`approvals_executions.details_json._trace`、`work_attempts.brief_json._trace`（**必须从 Task Brief 展示、hash 与 ACP prompt 构造中剥离**）、`learning_outbox.payload_json._trace`。
- 启动时执行 **Carrier Reconciliation**：扫描未完成的 learning/approval/attempt，若 sidecar 缺失则补建 orphan span；若 `_trace` 损坏仅记录 `trace_carrier_invalid`，绝不阻断业务恢复。

**同一 `traceId` 复用 vs 新建 `traceId` + `trace_links` 裁决**：

| 场景 | 策略 | 因果边 `relation` 枚举 |
| :--- | :--- | :--- |
| 同轮模型调用内的 tool、retry、compaction、in-flight steer | 复用原 `traceId` | （父子 `parentSpanId`） |
| `LearningWorker` 跨队列 / 跨重启消费 | **新建 `traceId`** | `learning_derived_from` |
| 用户延迟批准/拒绝 Inbox 或 ACP 权限 | **新建 `traceId`** | `approval_resolution` |
| 用户对既有任务补充说明 / 插话续跑 | **新建 `traceId`** | `task_followup` |
| Worker 完工回传摘要并触发主聊二次生成 | **新建 `traceId`** | `handoff_from` |
| Bark / macOS 通知投递 | **新建 `traceId`** | `notification_for` |
| 消息重试 / 重新生成 | **新建 `traceId`** | `retry_of` |
| 离线回归回放 | **新建 `traceId`** | `replay_of` |
| 客户端上报 WS 断连 / 解码错误 | **新建 `traceId`** | `client_reported_for` |

> [!TIP]
> **因果图有界保护**：`trace_links` 严格约束为 DAG（拒绝自环与反向时间边）；查询 API 默认仅展开 **1 层**，显式深度展开上限为 **4 层** 且限制最大 span 返回数，防止长链路查询爆炸。

### 3.2 侧车 `trace.sqlite` 8 张表设计

| 表名 | 核心职责与关键列 |
| :--- | :--- |
| `runtime_fingerprints` | **P0 即落地**。按版本与策略去重的运行指纹：`fingerprint_id`（SHA-256 前 32 hex）、`full_hash`、`git_sha`、`dirty_tree`、`app_version`、`bun_version`、`schema_version`、`prompt_protocol_hash`、`context_policy_hash`、`memory_ranking_hash`、`router_policy_hash`、`learning_protocol_hash`、`model_slots_json`、`acp_agents_json`、`feature_flags_hash`、`redaction_version`。**严禁纳入密钥、正文、绝对路径、会话 ID 或时间戳**。 |
| `trace_runs` | 每次根执行一条：`trace_id`、`fingerprint_id`、`root_kind`、`root_at`、`last_at`、`status`、`client_request_id`、`session_id`、`message_id`、`task_id`、`task_revision`、`redaction_version`、`deleted_at`。 |
| `trace_spans` | 因果时间线节点：`span_id`、`trace_id`、`parent_span_id`、`event_seq`、`kind`、`name`、`status`、`started_at`、`ended_at`、`session_id`、`message_id`、`task_id`、`task_revision`、`attempt_id`、`operation_id`、`approval_id`、`learning_event_id`、`error_code`、`error_class`、`summary_json`。 |
| `trace_links` | 跨 trace 有向无环因果边：`from_trace_id`、`to_trace_id`、`from_span_id`、`to_span_id`、`relation`、`created_at`、`metadata_json`。 |
| `trace_refs` | 任意入口反查索引：`(trace_id, span_id, ref_type, ref_id)`（支持 `message`、`session`、`task`、`attempt`、`approval`、`operation`、`cognitive_doc`、`learning_event`、`client_request`、`provider_request`、`acp_request`）。 |
| `trace_blobs` | 内容寻址 Blob 元数据与内联小载荷：`blob_hash`、`kind`、`mime`、`compression`、`size_bytes`、`payload`（`< 16 KB` 压缩后直接内联，避免海量碎文件）、`file_rel_path`（`>= 16 KB` 落 `blobs/`）、`data_class`、`redaction_version`、`created_at`、`expires_at`、`tombstoned_at`。 |
| `trace_blob_refs` | **组件级 Source Taint 索引**：`(blob_hash, span_id, role, source_kind, source_id, source_version, sensitive)`，让 Forget 精准定位到组件级 Blob 而不做全文扫描、不误伤无关静态块。 |
| `trace_tombstones` | 在线墓碑索引（与 `trace/tombstones.jsonl` 镜像同步）：`tombstone_id`、`scope_kind`、`scope_value`、`source_ref`、`created_at`、`reason`。 |

### 3.3 六跳关键留痕契约

1. **Hop 1（客户端 Mac / iOS）**：
   - 客户端用 `X-Alcor-Client-Request-Id` 和 `X-Alcor-Device-Id` 标识请求和设备。请求 ID 也支持 `X-Client-Request-Id` 和 `Idempotency-Key`。服务端对有追踪记录的响应同时返回 `X-Trace-Id` 和 `X-Alcor-Trace-Id`，并将对话 trace ID 写入 `message.metadata.traceId`。
   - 新增限流接口 `POST /api/client-diagnostics`（仅接收结构化枚举：`errorKind`、decode/network/WS 状态、脱敏摘要、`clientRequestId`、`traceId` 引用；拒收正文与原始 URL query）。
2. **Hop 2（Context Manifest — 默认不重复存正文）**：
   - 每次模型调用必录一份轻量 `ContextManifest`：
     - `instructions`: `contentHash` + 身份文档版本/hash 列表 + `protocolHash`
     - `history`: `windowAnchorMessageId`、`compactionCutoffMessageId`、`messageIds[]`、`itemOrderHash`、`currentTurnItemStart`
     - `memoryCandidates[]` & `rules[]`: 同时记录 **`included` 与 `suppressed`**（含 `id`、`version`、`contentHash`、`score`、`rank`、`decision`、`reason`、`dataClass`）
     - `dynamicBlocks[]`（各 `ContextContributor` 的 hash 与 token 估算）、`tools[]`（`name`、`schemaHash`、`effectiveMode`）、`tokenEstimate`、`egress` 决策、`wireInputHash`。
   - **完整 `wire_request` 捕获开关（效果优先默认 `errors_only`）**：`debug_wire_capture = off | errors_only | 24h`，**默认 `errors_only`**——正常轮次不重复写历史正文，一旦发生 `gateway.model_error`、超时、截断或 ACP 异常，自动落盘脱敏后的组件级请求现场（72h 自动过期），避免偶发事故无法复现；开启 `24h` 模式则全量捕获并在到期后自动关闭。捕获时拆成**组件级 Blob**（`instructions_blob`、`tools_blob`、`message_component_blobs[]`、`cognitive_component_blobs[]` + 清单），每个组件独立登记 `trace_blob_refs` source taint。
3. **Hop 3（ModelGateway & Provider 诊断）**：
   - 必录 HTTP status、provider error code、`providerRequestId`、retry attempt/backoff/`retry-after`、`responseId`、`finish_reason`、TTFT、total latency、cached tokens、cache lane、cache prefix drift、partial output length、stream premature end、脱敏错误体 blob hash。
   - Header 严格白名单：`x-request-id`、`request-id`、`retry-after`、`openai-processing-ms`；严禁记录 `Authorization`、`Cookie`、API Key、Bearer Token。
4. **Hop 4（ToolExecutor + SideEffectLedger + Approvals）**：
   - 记录工具参数 hash 与脱敏摘要、权限规则命中来源、审批单创建→用户决策→桥接恢复各段耗时、`tool_spills` 引用与执行终态。
5. **Hop 5（WorkSessions + AcpExecutor 崩溃安全帧流）**：
   - 在 `acp_client.ts` 的 `writeFrame` / `handleLine` 记录每帧 NDJSON（`seq`、`at`、`direction`、`rpcId`、`method`、`payloadHash`、脱敏 payload），按 attempt 写入 `trace/runs/<traceId>/<attemptId>.acp.ndjson`。
   - **关键帧立即写盘（防进程崩溃不丢帧，零逐帧 `fsync` 写放大）**：`session/new`、`session/load`、`session/prompt`、`session/request_permission`、`permission_response`、`session/cancel`、`RPC error`、`timeout`、`process exit` 立即 `write()` 到 OS 页缓存（Alcor/Bun 进程崩或 `SIGKILL` 均完整留存）；普通 `tool_call_update` 保留首帧、状态变迁帧与末帧，按 250–500ms 或 32KB 批量追加。
   - Attempt 达终态后统一 `fsync` 一次 → 异步压缩为 `.acp.ndjson.gz` 登记进 `trace_blobs`；启动时扫描未闭合的 `.acp.ndjson`，自动标为 `orphaned` 并补记 `recovery_detected`。
   - 同步记录 worktree `baseSha` / `headSha` / `diffstat`、child PID、exit code/signal 与 stderr hash。
6. **Hop 6（LearningWorker + MarkdownVault + Feedback + Notifications）**：
   - 每次学习事件新建 `learning_derived_from` trace，记录输入 packet hash、学习 LLM 调用 span、每条 proposal 的采纳/拒绝/跳过原因、写入的 `cognitiveDocId@version`；推送服务记录 Bark/Mac 通知的 sent/failed/suppressed 结果与响应状态。

---

## 四、性能隔离、脱敏与 T5 Forget / T6 Restore / TTL 一致性

### 4.1 单线程 Bun 严格 Fail-Open 与 SSD 友好写入纪律（效果不打折，消除纯浪费写盘）

```text
正常路径：业务路径 -> 内存有界队列 -> 单写入者按 500ms / 轮次结束合并 1 次 WAL 事务入 trace.sqlite
降级路径：trace.sqlite 锁超时/损坏时 -> 降级写入 trace/spool/YYYY-MM-DD/events-*.jsonl -> 恢复后重放
```

- **效果不打折 + 写盘不浪费的四条铁律**：
  1. **空转 0 写入（No-op tick 不建 trace）**：`Routine`(30s) / `Watchdog`(60s) / `Learning`(45s) 只有在确实发现到期任务、异常恢复项或待学事件时才创建 `trace_run`，既消除 6,240 次/天待机写盘，又避免日志噪音。
  2. **正常路径单写、异常才写 `spool`**：消除健康路径下的双写放大，同时保留崩溃/锁冲突兜底。
  3. **`< 16 KB` 压缩载荷内联 SQLite，`>= 16 KB` 落独立文件**：避免 APFS 上海量 1–3KB 碎文件的 inode 元数据写放大；GC 采用 `PRAGMA auto_vacuum = INCREMENTAL` + `incremental_vacuum` 代替整库 `VACUUM`。
  4. **全天逻辑写入量控制在 ~2–6 MB/天（< 512GB SSD 5 年 TBW 的 0.001%）**，且不牺牲任何一根因果链、Context Manifest 候选证据或报错现场。
- **绝不丢弃事件**：`trace start`、`model error`、`approval request/response`、`ACP permission/error`、`process exit`、`turn complete`。
- **背压可合并/丢弃**：高频 `message.delta`、重复 `tool_call_update` progress、心跳。
- **损坏自愈**：若 `trace.sqlite` 出现 corruption / disk full / lock timeout / schema mismatch，立刻重命名为 `trace.sqlite.corrupt.<ts>` 并重建空库，保留 spool 后台重建，在 `/api/status` 暴露 `traceDegraded: true`，**绝不阻塞任何聊天、审批或 ACP 任务**。

### 4.2 T5 Full Forget 与 T6 Manifest Restore 闭环

- **T5 Forget 扩展顺序**：
  1. 暂停受影响 trace 写入 → 写入 `trace/tombstones.jsonl` + `trace_tombstones`；
  2. 通过 `trace_refs` 与 `trace_blob_refs` 精准命中所有关联的 component blob（不依赖全文搜索）；
  3. 物理覆写/删除命中 Blob 并标记 `tombstoned_at`（保留上层 span 骨架，被忘槽位显示 `[redacted: forgotten_source]`；若任何共享 Blob 含被忘内容则整体 tombstone）；
  4. 清理命中的未压缩 `.acp.ndjson`，并移除 `Alcor_Replay_Cases.jsonl` 和旧版回放文件中的对应条目；
  5. 在 quiesce 状态下对 `audit.jsonl` 做一次受控压缩重写，剔除命中敏感事件，仅追加纯计数的公共审计记录（如 `deletedTraceCount`、`deletedBlobCount`），严禁回写被忘原文或 `sourceRef`。
- **T6 Restore 兼容策略（不破坏旧备份可恢复性）**：
  1. 允许正常恢复早于 Forget 的旧备份并进入 `restorePaused: true`；
  2. 恢复前先读取并保留当前机器的 `memory_meta/revocations.jsonl` 与 `trace/tombstones.jsonl`，与旧备份中的墓碑取**并集**；
  3. 依次清洗认知文档、派生索引、`audit.jsonl`、`trace.sqlite`、Blob 与运行态 NDJSON；对找不到主库对应对象的历史 trace 标为 `orphaned_after_restore`；
  4. 恢复前强制做路径安全校验（拒绝 `..`、符号链接、超限文件与解压炸弹，校验 sha256）。

### 4.3 默认 TTL 与 Mark-and-Sweep GC

| 类别 | 默认 TTL | 说明 |
| :--- | ---: | :--- |
| `trace_runs` / `trace_spans` / `trace_refs` / `trace_links` | 30 天 | `runtime_fingerprints` 与 `trace_tombstones` 永久保留 |
| `ContextManifest` / Provider 错误体 / `wire_capture`（若开启） | 14 天（`24h` debug 捕获仅 72h） | 过期后自动回收无引用 Blob |
| ACP raw frames / stderr | 7 天 | 压缩归档后按期清理 |
| Replay Fixtures & 用户 Pin 基线 | 手动删除 | GC 跳过仍被 fixture 引用的 Blob |

---

## 五、双闭环使用方式（排障 + 安全更新）

### 5.1 5 秒日常排障入口

- **CLI**：
  - `bun run trace show <traceId>` / `bun run trace timeline <traceId>`
  - `bun run trace find --message <id> | --session <id> | --task <id> | --approval <id> | --error gateway.model_error`
  - `bun run trace compare --from <fpA> --to <fpB>`（升级前后指标对比）
  - `bun run trace export <traceId> --fixture` / `bun run trace gc`
- **HTTP API**：`GET /api/traces/:traceId/timeline`、`GET /api/traces/by-message/:id`、`GET /api/traces/by-task/:id`、`GET /api/traces/by-approval/:id`、`GET /api/traces/errors`、`POST /api/traces/:traceId/export`、`POST /api/client-diagnostics`。
- **Alcor 自检工具**：`runtime_audit_inspect` 新增 `traceId`、`messageId`、`taskId`、`approvalId`、`errorCode`、`since`/`until`、`includePayload`（默认 `false`）。

**三条高频 5 秒排障路径**：
- **模型报错（如 `gateway.model_error`）**：`messageId -> traceId -> model span` 直接看到 HTTP status、error code、`x-request-id`、重试序列、`finish_reason`、TTFT、脱敏错误体与前一轮 `instructionsHash`/`cachePrefixDrift` 差异。
- **记忆漏召回 / 错召回**：打开该轮 `ContextManifest`，一眼分清是「未进入 `memoryCandidates`（检索失败）」「`suppressed` + 具体 `reason`（排序/可见性/预算淘汰）」「`compaction` 丢失」还是「`egress` 剪裁」。
- **ACP 卡死 / 审批没送达**：`taskId -> attemptId -> traceId` 查看 `.acp.ndjson` 最后一帧与 `approvalId ↔ acpRequestId` 时间戳：已批但无 outbound 帧 = Alcor bridge 问题；有 outbound 帧但无 inbound 帧 = 外部 `agy` 子进程问题。

### 5.2 后续更新安全闭环

1. **升级前/后指标对比（P0 起可用）**：`bun run trace compare --from <旧fp> --to <新fp>` 自动对比 `gateway.model_error` 率、retry 率、截断率、TTFT p50/p95、cache hit rate、token 均值、memory included/suppressed 分布、ACP 失败/超时率与审批平均等待时长。
2. **线上事故一键沉淀为离线回归用例（P2）**：`bun run trace export <traceId> --fixture` 导出脱敏 JSONL（记录 `fixtureVersion`、`sourceTraceId`、`fingerprint`、`redactionVersion`、`contextManifest`、`expected` 断言），在离线 Replay Runner 中**严禁真实网络、真实工具副作用与真实 ACP 写入**（全 mock + 固定随机种子），精确比对：
   - 严格一致项：Context item 顺序、included/suppressed 决策、tool name & args hash、`finish_reason`、学习写入决策；
   - 允许浮动项：provider response ID、可配置阈值内的 token 计数、通过结构化断言验证的自由文本。

---

## 六、明确否决的首版过度设计

以下能力在本方案中**明确不做**，避免复杂度反噬日常可用性：

- 不把 trace 或 blob 写进主业务库 `assistant.sqlite`；
- 不引入 OpenTelemetry Collector、Jaeger 或任何外部 SaaS / npm 依赖；
- 不把每个流式 token delta 写成一条 SQLite 行；
- 不做跨设备分布式 trace 合并协议（单机本地侧车优先）；
- 不默认长期保存未脱敏完整 prompt、完整请求头或完整环境变量；
- 不允许离线回放触发任何真实网络请求、工具副作用或 ACP 写入；
- 不通过全文扫描 blob 来实现 T5 Forget。

---

## 七、分阶段施工路线与验收标准

### P0：建立可追溯骨架 + 版本指纹对比（预计 2–3 天）
- **新增模块**：`assistant/src/agent/observability/{trace_context.ts, trace_store.ts, redaction.ts, fingerprint.ts, trace_queries.ts}`。
- **核心改动**：
  - `kernel/gateway.ts` 增加 `KernelTraceSink` 并透传完整 `ProviderHttpError`（status / error code / retry / `x-request-id` / `finish_reason` / 脱敏错误体）；
  - `kernel/db.ts` 支持 `audit.jsonl` 尾部流式读取与 `traceId`/`spanId` 字段；
  - HTTP/WS/Routine/Watchdog 生成根 `traceId`，`_trace` carrier 写入 4 个既有 JSON 字段，`trace_links` 建边；
  - 侧车 `trace.sqlite` + `runtime_fingerprints` + Fail-open 队列/spool/损坏自愈；
  - `message.metadata.traceId` + `X-Trace-Id` 响应头 + `POST /api/client-diagnostics`；
  - `/api/traces/:traceId/timeline`、`runtime_audit_inspect` 升级、`bun run trace show / find / compare`。
- **验收**：`bun run verify` 与 `arch_guard.test.ts` 全绿（5 个 kernel 文件、12 张主库表不变）；任意对话与 `gateway.model_error` 均可在 5 秒内定位到 HTTP status / error code / retry 序列；脱敏测试验证 API Key / Bearer / Bark Key 零泄露。

### P1：补齐六跳链路 + 崩溃安全 ACP + T5/T6 遗忘闭环（预计 3–4 天）
- **核心改动**：
  - `ContextBuilder` 输出完整 `ContextManifest`（含 `included`/`suppressed` 记忆与规则原因）；
  - 组件级 Blob + `trace_blob_refs` source taint + `debug_wire_capture` 开关；
  - `ToolExecutor` / `SideEffectLedger` / Approval span 串联；
  - `acp_client.ts` / `acp_executor.ts` 运行态未压缩 `.acp.ndjson` + 关键帧刷盘 + 终态异步 gzip + 启动 orphan 恢复 + worktree base/head SHA；
  - `LearningWorker` + `MarkdownVault` + `NotificationService` 全部建 span 与 `trace_links`；
  - `ForgetAndBackupService` 接入 T5 sidecar/blob/audit 清洗与 T6 tombstone 并集恢复 + TTL GC。
- **验收**：记忆漏召回可 100% 区分检索/排序/过滤/拼接环节；ACP 审批与卡死可精确到最后一帧；Forget 后 sidecar/blob/audit/fixture 零残留，且恢复旧 T6 备份不会导致被忘内容复活。

### P2：更新安全回放引擎 + Mac/iOS 诊断体验（预计 2–3 天）
- **核心改动**：
  - `Trace -> Alcor_Replay_Cases.jsonl` 一键脱敏导出器 + 全 mock 离线 Replay Runner（Prompt / Memory / Router / LearningWorker diff 报告）；
  - Mac/iOS 单消息「复制诊断 ID」与「导出脱敏排障包」（含 SHA-256 校验和）+ 可选轻量 Trace Detail 视图；
  - 失败 trace 基线 pin 与版本对比报告。
- **验收**：任意线上异常 trace 可一键生成脱敏回归用例，离线重放零真实外部副作用，改动 Prompt/检索/路由后能直接输出结构化 Diff。
