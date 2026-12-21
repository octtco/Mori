import { MERMAID_SUMMARY_EN, MERMAID_SUMMARY_ZH } from "./mermaid.ts";

/**
 * 卡片速查（中文原稿）：放进系统提示词，够模型一轮直接写出常见卡片。
 */
export const CARD_CHEATSHEET_ZH_BASE = [
  "回复正文里直接写 `<card title=\"…\" subtitle=\"…\" badge=\"…\" tone=\"…\">…</card>` 出卡片，和前后的文字按写的顺序一起显示。卡片里照常写 Markdown（段落、列表、表格、`---`、图片），再加上这些组件：",
  "- 关键数字：`<stat label=\"名\" value=\"数\" note=\"说明\" tone=\"good|bad\" trend=\"…\" />`（要一眼看到的几个数，连写横排；有近几期的数，写进 trend 画成小走势线）",
  "- 徽标：`<badge tone=\"success|info|warning|danger|neutral\">词</badge>`（短状态词，可放在标题、条目、表格单元格里）",
  "- 条目：`<item icon=\"doc\" title=\"题\" sub=\"小字\" badge=\"状态\" tone=\"…\" />`（同类成组，常用 icon：`check`/`alert`/`clock`/`user`/`doc`/`file`/`star`/`info`）；右侧只写一样：`badge`、`value`、`rating` 或子 `<button>`。",
  "- 进度：`<progress steps=\"步1|步2|步3\" current=\"2\" />`（走到第几步）或 `<progress value=\"8\" total=\"12\" />`（几个里的几个）；没有依据的百分比不画",
  "- 占比：`<share unit=\"单位\" style=\"ring|bar\"><part label=\"名\" value=\"数\" sub=\"小字\" /></share>`（几样东西加起来是一个整体，要看各占多少，卡片算占比）",
  "- 趋势：`<trend labels=\"1月|2月|3月\" values=\"12|15|11\" unit=\"单位\" style=\"line|bar\" />`（一个数随时间怎么变）",
  "- 条形：`<bars unit=\"单位\" sort=\"desc\"><part label=\"名\" value=\"数\" sub=\"小字\" /></bars>`（几样各自独立的数放在一起比大小，它们不组成一个整体）",
  "- 时间线：`<timeline><event time=\"时间\" title=\"发生了什么\" sub=\"一两句说明\" tone=\"success|warning|danger\" /></timeline>`（几件事按时间先后发生，每件一两句；固定的几步走到第几步，用进度）",
  "- 提示框：`<callout tone=\"info|success|warning|danger\" title=\"题\">内容</callout>`（要特别留意的提醒或风险）",
  "- `<details><summary>题</summary>…</details>` 收起次要细节。",
  "- 交互：`<input name=\"…\" label=\"…\" />`、`<choice name=\"…\" label=\"…\" options=\"A|B|C\" required />`（加 `multiple` 多选、`allow-custom` 允许自己写）、`<date name=\"…\" label=\"…\" />`、`<time name=\"…\" label=\"…\" />`、`<toggle name=\"…\" label=\"…\" />`，每个字段有不重复的 `name`；`<button primary submit>动作</button>` 是用户回话的地方",
  "- `tabs` 切只读内容，`carousel` 比较图片，`collage` 拼贴，`flashcards` 翻卡自测。浏览只在本地，图片和内嵌链接用 HTTPS。",
  "- 数值用 `slider`，整星评分用 `rating`，成组勾选用 `checklist`，逐题填写用 `card paged`，末尾放提交按钮。",
  "- 改值只更新字段。回话按钮交回整卡，链接只导航。只有一道单选且无回话按钮时，点选即答。长材料用文件或页面。",
  "用 `{n*2}` 引用同卡字段，`<calc name=\"v\" value=\"{n*2}\" />` 定义中间量。`<when test=\"{n>0}\">…</when>` 和 `<steps><step title=\"…\">…</step></steps>` 只放展示内容。曲线用 `<trend x=\"n\" from=\"0\" to=\"100\"><series value=\"{v}\" /></trend>`。",
].join("\n");

/**
 * Inline card cheatsheet (English): concise system-prompt reference covering the
 * core card syntax and components so models can author cards in a single turn.
 */
export const CARD_CHEATSHEET_EN_BASE = [
  "Write `<card title=\"…\" subtitle=\"…\" badge=\"…\" tone=\"…\">…</card>` inline between chat bubbles. Cards accept Markdown, tables, `---`, images and these components:",
  "- Key metrics: `<stat label=\"Name\" value=\"Value\" note=\"Note\" tone=\"good|bad\" trend=\"…\" />` (2–4 numbers to scan at a glance, auto-arranged horizontally; pass comma-separated recent numbers in `trend` for a sparkline)",
  "- Badge: `<badge tone=\"success|info|warning|danger|neutral\">Label</badge>` (short status word for card headers, items, lists, or table cells)",
  "- Item row: `<item icon=\"doc\" title=\"Title\" sub=\"Sub\" badge=\"Status\" tone=\"…\" />` (grouped list; common icons: `check`/`alert`/`clock`/`user`/`doc`/`file`/`star`/`info`); pick one right slot: `badge`, `value`, `rating`, or `<button>`.",
  "- Progress: `<progress steps=\"Step 1|Step 2|Step 3\" current=\"2\" />` (step progress) or `<progress value=\"8\" total=\"12\" />` (count progress); do not invent percentages without data",
  "- Share: `<share unit=\"unit\" style=\"ring|bar\"><part label=\"Name\" value=\"Num\" sub=\"Note\" /></share>` (parts of a whole; write raw numbers and let the card compute percentages; do not draw unsupported ratios)",
  "- Trend: `<trend labels=\"Jan|Feb|Mar\" values=\"12|15|11\" unit=\"unit\" style=\"line|bar\" />` (one metric changing over time; write raw values and let the card compute scales)",
  "- Bars: `<bars unit=\"unit\" sort=\"desc\"><part label=\"Name\" value=\"Num\" sub=\"Note\" /></bars>` (compare independent numbers side by side without implying a whole; write raw values)",
  "- Timeline: `<timeline><event time=\"Time\" title=\"What happened\" sub=\"Brief detail\" tone=\"success|warning|danger\" /></timeline>` (chronological sequence of events; use `<progress>` for fixed steps)",
  "- Callout: `<callout tone=\"info|success|warning|danger\" title=\"Title\">Content</callout>` (important notice or risk)",
  "- `<details><summary>Title</summary>…</details>` folds secondary details.",
  "- Interactive controls: `<input name=\"…\" label=\"…\" />`, `<choice name=\"…\" label=\"…\" options=\"A|B|C\" required />` (add `multiple` for multi-select, `allow-custom` for custom text), `<date name=\"…\" label=\"…\" />`, `<time name=\"…\" label=\"…\" />`, `<toggle name=\"…\" label=\"…\" />` — each field needs a unique `name`; `<button primary submit>Action</button>` is how the user replies",
  "- `tabs` switch read-only panels, `carousel` compares images, `collage` groups them and `flashcards` support self-study. Browsing is local. Use HTTPS for images and embedded links.",
  "- Use `slider` for numbers, `rating` for whole stars, `checklist` for grouped checks and `card paged` for one question per page with a final submit button.",
  "Use `{n*2}` with a field or define `<calc name=\"v\" value=\"{n*2}\" />`. Keep `<when test=\"{n>0}\">…</when>` and `<steps><step title=\"…\">…</step></steps>` display-only. Plot `<trend x=\"n\" from=\"0\" to=\"100\"><series value=\"{v}\" /></trend>`.",
  "- Edits update fields. A reply button sends the whole card. Links only navigate. A lone single choice without a reply button answers immediately. Put long material in files or pages.",
].join("\n");

export const CARD_CHEATSHEET_ZH = `${CARD_CHEATSHEET_ZH_BASE}\n- ${MERMAID_SUMMARY_ZH}`;
export const CARD_CHEATSHEET_EN = `${CARD_CHEATSHEET_EN_BASE}\n- ${MERMAID_SUMMARY_EN}`;
