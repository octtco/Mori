# D001: 1C 纯 Markdown 记忆真源与 `20→60` 滞回窗口

> 涉及：`assistant/src/agent/cognition/`、`assistant/src/agent/core/turn_loop.ts`、`assistant/src/kernel/db.ts` | 状态：生效（2026-12-16）

## 决定
- 所有长期记忆（`rules/wiki/notes/side_chats/candidates/skills`）以磁盘 `.md` 为唯一可写真源；SQLite 只存运行态表与可删表重建的单向派生索引（仅 `cognitive_index.ts` 可写）。
- 主对话上下文用持久化锚点从 `20` 条纯追加增长到 `60` 条，达上限再整批推进并入队 `learning_outbox`。

## 为什么不换回旧方案
- **不做 SQLite + MD 双向同步**：人类在 Obsidian 手改散文后反解析回写 SQLite 必然产生冲突与覆盖。
- **不用每轮 `LIMIT 40` 滑动窗口**：每轮挤掉最老一条会让前缀开头持续变化，KV Cache 基本全失效。
- **不用整仓 Git 管个人记忆**：遗忘清洗要重写历史且难按可见性隔离，改为按文件轻快照 + `revocations.jsonl`。

## 什么时候可以改
放弃“人类自由编辑 `.md` 真源”，或模型服务端全面支持非前缀任意片段缓存时。
