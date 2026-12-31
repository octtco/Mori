---
trigger: model_decision
description: 修改上下文构建、工具历史回放、缓存清理或后台 LLM 调用车道时加载。
---

# Prompt Cache 保护要点

- **历史前缀发出去就别改**：避免每轮滑动裁剪旧消息、改写旧 `callId` 或静默改动工具输出（会直接击穿云端 KV Cache）；窗口与清理走 `20→60` 滞回与单调水位线 `tool_clear_cutoff_message_id`。
- **工具回放保持一致且诚实**：跨轮回放走 `tool_replay_store.ts`；截断或已清理的内容给明确回执，别伪装成空结果。
- **后台任务独立 `promptCacheKey`**：压缩、唤醒、旁聊总结、人物记忆等带各自后缀，不和主对话混用；连续轮次内尽量不中途变动 `tools` 列表。
- 相关取舍见 `generation/D001-markdown-sot-and-hysteresis.md`、`generation/D002-wire-exact-tool-replay.md`。
