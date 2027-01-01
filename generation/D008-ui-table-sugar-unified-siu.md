# D008: `ui` 表格简写统一编译入 SIU `<card>` 与零损降级边界

> 涉及：`assistant/src/agent/cards/siu/{ui_table_sugar,inline-cards}.ts`、`assistant/src/agent/cards/siu/prompt/guide.ts`、`assistant/src/agent/providers/mock_scenarios.ts`、`assistant/tests/ui_table_sugar.test.ts` | 状态：生效（2027-01-01）

## 决定
- 不另起第二套卡片渲染引擎：` ```ui <kind> `（`bars` / `share` / `trend` / `stat` / `timeline` / `checks` / `steps` / `facts`）由纯函数 `ui_table_sugar.ts` 与前端 `UiTableCardSugar.swift` 双端同构编译为既有 SIU `<card>` 语法，与原 `<card>` 共用 `parseReply`、`replyHistoryText` 与渲染链路。
- `inline-cards.ts` 对每个 ` ```ui ` 围栏按原位独立展开，确保展开后的 XML 长度变化**绝不偏移后续交互 `<card>` 的原文 `range` 坐标**。
- SIU `parseAttrs` 与前端 `host.js` 不解码 XML 实体，因此 `ui_table_sugar.ts` 与 `UiTableCardSugar.swift` 使用原文双/单引号属性，遇到换行、`</card`、尾反斜杠或同时含单双引号时无损回退 Markdown 原表（零改 `host.js`）；图表数值解析要求全部行单位后缀一致（自动推导 `unit`），混合单位直接回退原表避免量纲失真。
- 未知类型、非数值图表行、显式 `ui table` 或流式未完整行一律无损回退为标准 Markdown 表格（仅重写元信息区 `title:`，并转义 `<card` 防止标签注入），绝不丢字；说明仅放入按需工具 `card_authoring_guide`，不膨胀主静态系统提示词前缀（守住 [D001](./D001-markdown-sot-and-hysteresis.md) Prompt Cache）。

## 为什么不换回旧方案
- **不并行维护两套卡片协议**：会分裂解析器、历史投影、安全转义与前端主题适配。
- **不在整文先全局替换再切段**：会破坏同条回复中后续 `<card>` 的 `range` 与交互记录绑定。
- **不把新语法塞进常驻静态提示词**：会抬高每轮基础 Token 成本并击穿既有缓存前缀。

## 什么时候可以改
`simple-intelligent-ui` 原生内置同构表格简写语法且前后端同步升级到统一解析器时，可移除双端语法糖适配层并保持同等零损回退单测。
