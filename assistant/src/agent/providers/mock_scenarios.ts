import type { ModelToolCall, ToolDescriptor } from "../../types.ts";

interface Scenario {
  text: string;
  finishReason?: "length";
  calls?: ModelToolCall[];
}

const menu = [
  "## 离线演示",
  "- `/demo long-stream` 长文、代码与流程图",
  "- `/demo cards` 数据卡和交互控件",
  "- `/demo ui-tables` 表格简写与原生表格回退",
  "- `/demo truncation` 截断与继续生成",
  "- `/demo tool-burst` 连续两次只读调用",
  "- `/demo reminder` 提醒草稿",
  "- `/demo markdown-edge` Markdown 边界样例",
].join("\n");

function longStream(): string {
  const sections = [
    ["首屏", "打开一段包含图片和表格的旧对话，记录第一段正文出现的时间。"],
    ["跟随", "停留在底部，观察每个增量到达后最后一行的位置。"],
    ["回看", "向上滚动两屏，让新内容继续抵达，检查阅读位置是否保持。"],
    ["换行", "逐步缩窄窗口，让中英文混排的段落重新计算行高。"],
    ["代码", "横向滚动代码块，再选择其中两行并复制。"],
    ["表格", "切换字号，确认长列不会把正文挤出阅读区域。"],
    ["图表", "等待流程图完成布局，检查上下两段的间距。"],
    ["恢复", "切换到其他会话后返回，核对未读标记和末尾文本。"],
  ];
  return [
    "# 对话阅读体验 · 验收记录",
    "以下是离线样例。让回复继续生成，试着往回翻一页，再点回到底部。",
    "```mermaid\nflowchart LR\n  A[收到增量] --> B{接近底部?}\n  B -->|是| C[跟随]\n  B -->|否| D[保留锚点]\n```",
    "```swift\nstruct Anchor {\n    let messageID: String\n    let offset: Double\n}\n```",
    ...sections.map(([title, task], i) => [
      "## " + (i + 1) + ". " + title,
      task,
      "- 桌面端\n  - 在紧凑窗口与全屏下各跑一遍。\n  - 保留当前选区，避免滚动动画打断复制。",
      "- 移动端\n  - 弹出键盘，再切换横竖屏。\n  - 确认返回底部后可以继续跟随。",
      "| 样例 | 首次布局 | 增量更新 |\n| --- | ---: | ---: |\n| Mac | " + (12 + i) + " ms | 4 ms |\n| iOS | " + (17 + i) + " ms | 6 ms |",
    ].join("\n\n")),
    "```typescript\nfunction shouldFollow(distance: number, dragging: boolean) {\n  return !dragging && distance < 48;\n}\n```",
    "**验收结束。** 回到底部后，这一行应完整可见。",
  ].join("\n\n");
}

const cards = `<card title="周末步行计划">
<stat label="累计里程" value="18 km" note="本周" />
<bars title="路线比较" unit="km">
  <part label="河滨" value="8" />
  <part label="公园" value="6" />
  <part label="老城" value="4" />
</bars>
<trend title="每日里程" labels="周一|周二|周三|周四|周五" values="2|4|3|4|5" unit="km" />
<choice name="route" label="选择路线" options="河滨|公园|老城" required />
<checklist title="出发准备">
  <toggle name="water" label="带水" checked />
  <toggle name="map" label="下载离线地图" />
</checklist>
<button primary submit>确认路线</button>
</card>`;

const uiTables = [
  ["bars", "路线距离", "路线 | 公里", "河滨 | 8", "公园 | 6"],
  ["share", "路面占比", "路面 | 占比", "林道 | 60%", "石板 | 40%"],
  ["trend", "步数变化", "日期 | 步数", "昨天 | 3,200", "今天 | 4,500", "明天目标 | 5,000"],
  ["timeline", "出行计划", "时间 | 活动", "09:00 | 集合", "10:00 | 休息"],
  ["checks", "准备情况", "物品 | 状态", "水 | pass", "雨伞 | warn"],
  ["custom-fallback", "集合点", "地点 | 备注", "北门 | 地铁口", "南门 | 停车场"],
].map(([kind, title, headers, ...rows]) =>
  ["```ui " + kind, "title: " + title, headers, "--- | ---", ...rows, "```"].join("\n")
).join("\n\n");

const edge = [
  "## 中文与组合字符 👩🏽‍💻 👨‍👩‍👧‍👦 🇨🇳 e\u0301",
  "", "````markdown", "```swift", "print(\"你好 👋\")", "```", "````", "",
  "| 名称 | 标识符 | 原始数据 | 说明 | 状态 | 时间 | 备注 |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  "| 宽表 | " + "abcdefghij".repeat(12) + " | a\\|b | 换行 | ✔️ | 12:00 | 测试 |",
  "", "行内 <em>HTML</em> 和 <svg width=\"16\" height=\"16\"><circle cx=\"8\" cy=\"8\" r=\"6\"/></svg>。",
].join("\r\n");

function tool(name: string, args: Record<string, unknown>): ModelToolCall {
  return { name, callId: "demo_" + crypto.randomUUID(), argumentsJson: JSON.stringify(args) };
}

export function mockScenario(message: string, tools: readonly ToolDescriptor[] = [], outputs: number): Scenario | null {
  const match = /^\/demo(?:\s+(\S+))?$/.exec(message.trim());
  if (!match) return null;
  switch (match[1]) {
    case "long-stream": return { text: longStream() };
    case "ui-tables": return { text: uiTables };
    case "cards": return { text: cards };
    case "truncation": return { text: "## 阅读报告\n\n第一项检查通过。第二项需要在窗口缩小时，确认表格的最后一列能", finishReason: "length" };
    case "markdown-edge": return { text: edge };
    case "tool-burst": {
      if (outputs) return { text: "收到 " + outputs + " 条只读工具回执。可展开执行记录核对结果。" };
      const read = tools.find(t => !t.sideEffect && ["workspace_list", "workspace_read"].includes(t.name));
      if (!read) return { text: "当前没有可用的只读工作区工具。" };
      const args = read.name === "workspace_read" ? { action: "list" } : {};
      return { text: "", calls: [tool(read.name, args), tool(read.name, { ...args, dir: "." })] };
    }
    case "reminder": {
      if (outputs) return { text: "已收到提醒草稿回执，请在卡片中核对时间和内容。" };
      if (!tools.some(t => t.name === "reminder_propose")) return { text: "当前工具集中 reminder_propose 不可用，未创建提醒。" };
      const dueIso = new Date(Date.now() + 60 * 60_000).toISOString();
      return { text: "", calls: [tool("reminder_propose", { title: "出门散步", notes: "带水，沿河滨走一圈。", dueIso })] };
    }
    case undefined:
    case "help": return { text: menu };
    default: return { text: "未找到此演示。\n\n" + menu };
  }
}
