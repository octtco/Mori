# D011：旁聊酒馆式世界书与角色阶段物理门禁

- **状态**：生效
- **涉及**：`assistant/src/agent/execution/{private_json_store,lorebook_store,lorebook_prompt,persona_stage_store,persona_stage_model,group_chat_orchestrator}.ts`、`assistant/src/agent/orchestration/lorebook_service.ts`、`assistant/src/agent/server/routes/{lorebooks,personas,side_chats}.ts`

## 决定

1. **物理门禁与零标签注入**：`lorebook_prompt.ts` 按 `privacyMode`、`speakerId`、`currentStage` 与近 3 轮窗口关键词筛选条目，未解锁阶段条目物理不进入 prompt；格式化器永不拼接 `id`/`title`/阶段编号，仅剥离正文中意外混入的内部阶段标记（`S1/S2/S3`、`stage=N`、`阶段N`），严禁把自然语言 `title` 从正文反删。
2. **代码层防抢跑与 `historyFloors` 围栏**：阶段按「角色 × 用户 × 隐私域」跨会话共享存储于 `persona_stages/<privacyMode>/<personaId>.json`；自动评估走独立缓存车道 `cacheLane: "persona_stage"`（`local_only` 严格仅走本地回环 `streamLocalPresetInference`），在代码层硬拦单次最多 `+1`、最少有效用户轮次（默认 `4/3`）、`locked`/`autoAdvance` 及真实 `committed` 用户证据 `refs`；重置/手动切换/遗忘时持久化私有 `historyFloors`（不暴露给 REST），防止旧消息在下次评估时重新触发晋级。
3. **双域隐私隔离与不变量**：`lorebooks` 与 `persona_stages` 均登记为 `device_local_only` 且禁止 `local_paths` 工具读取；`bound` 世界书在最后一个绑定角色删除时保持 `scope: "bound"` + 空 `personaIds: []` 静默休眠（绝不降级成 `global`）；数据库恢复保留用户手写世界书并清除派生阶段文件。

## 为什么不换回旧方案

- 仅靠提示词“请不要提前透露阶段二设定”对 9B 本地模型极易失守且浪费上下文预算，且正文中误删与 `title` 同名词汇会直接破坏地点/角色描写。
- 没有独立 `historyFloors` 时，`DELETE /stage` 重置或 `forget` 清空 `lastEvaluatedCursorBySession` 后，下次评估会重扫历史旧对话把阶段立刻推回原位。

## 什么时候可以改

- 当后续需要支持超过 3 级阶段、多分支关系图谱或跨设备端到端加密同步世界书时，可扩展 `version: 2` 文档结构与对应校验规则，但未解锁内容物理隔离与代码层硬门槛原则不变。
