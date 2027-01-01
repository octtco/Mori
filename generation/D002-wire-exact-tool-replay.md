# D002: Wire-Exact 工具回放侧车与缓存分道

> 涉及：`assistant/src/agent/replay/tool_replay_store.ts`（`core/tool_replay_store.ts` 保留兼容转导出）、`context_builder.ts`、`tool_executor.ts`、`assistant/src/kernel/gateway.ts` | 状态：生效（2026-12-28，commit `9d48073`）

## 决定
- 跨轮工具输出原文存在设备本地侧车 `tool_replay_store.ts`（`O_NOFOLLOW` + 作用域/密钥校验），保证跨轮发给模型的工具回放字节完全一致，且与遗忘/删除/恢复/7 天 GC 联动。
- 被截断、落盘或水位线清理的工具输出改为明确事实回执；后台/旁聊调用各自带独立 `promptCacheKey` 后缀。

## 为什么不换回旧方案
- **不在回放时改写 `callId` 或截断正文**：会导致 `item_mutated` 前缀漂移，击穿 Prompt Cache。
- **不改成空占位或模糊 `[cleared]`**：模型会误以为之前读取失败而重复调用工具或产生幻觉。
- **不把大工具原文全塞 SQLite**：会拖垮数据库体积与跨端同步载荷。

## 什么时候可以改
全量消息与工具载荷改用统一对象存储且能保证跨轮字节级确定性序列化时。
