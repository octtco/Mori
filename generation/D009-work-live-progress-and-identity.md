# D009：后台任务实时进度流、代理身份与先扫后截脱敏

- **状态**：生效
- **涉及**：`assistant/src/types.ts`、`assistant/src/agent/execution/work_{contracts,sessions}.ts`、`assistant/src/agent/orchestration/executors/{acp_executor,remote_node_executor,executor_router}.ts`、`assistant/src/agent/server/routes/work.ts`

## 决定

1. `WorkLiveProgressSnapshot`（向后兼容可选字段）携带 `agentId`、`agentLabel`、`executor`、`title`、`toolSummary`、`startedAt`；任务启动时立即发首条 `stage: "starting"` 的 `work.updated`，并经 `GET /api/work` 暴露 `liveProgress` 内存快照供重连恢复。
2. 内置 `RuntimeTaskExecutor` 订阅 `runtime` 事件经 `queueMicrotask`（带 `active` 守卫）转发进度；`AcpExecutor` 在 `finally` 立刻置 `turnActive = false` 并 `setHandlers({})` 解绑热池回调，配合 `runWorkPass` 的 `progressOpen` 守卫彻底杜绝迟到帧复活幽灵进度。
3. 所有实时进度摘要必须先按完整原文做 `classifyLocalSensitivity` + `redactSecretString`（含动态密钥）再截断，全域不广播 `textSnippet`/`thoughtSnippet`；`dataClass === "restricted"` 任务（含运行中提级）一律强制投影为脱敏骨架（匿名标题、零 `toolSummary`）。

## 为什么不换回旧方案

- 旧方案里内置 Worker 从不上报 `onProgress`，且启动首字前无推送、`GET /api/work` 无内存快照，导致主聊结束后客户端陷入盲等。
- 若在 `runtime.subscribe` 同步回调中直接 `runtime.emit("work.updated")`，会让进度事件抢在原始事件完成广播前拿到更高的 `eventSeq`；`queueMicrotask` 彻底避免序号反序。
- 先截断再脱敏会漏掉横跨分片或截断边界的凭证。

## 什么时候可以改

- 当后台任务拆分为独立实时通道（如按 task 订阅的 SSE/WS 流）且支持客户端重连自动补全进行中进度时，可重新评估 `work.updated` 与 `/api/work` 快照分工。
