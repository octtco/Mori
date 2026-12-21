/**
 * Single-sentence outer-layer Mermaid summary (Chinese), interpolated into
 * CARD_GUIDE_ZH and CARD_CHEATSHEET_ZH so the outer prompt stays single-source.
 */
export const MERMAID_SUMMARY_ZH =
  "要表达流程、先后、状态、结构这类关系，卡片组件表达不出来时，可以写 `mermaid` 代码块，它会渲染成一张图；首次画图或画不常见的类型时先读 `references/mermaid-zh.md`。";

/**
 * Single-sentence outer-layer Mermaid summary (English), interpolated into
 * CARD_GUIDE_EN and CARD_CHEATSHEET_EN so the outer prompt stays single-source.
 */
export const MERMAID_SUMMARY_EN =
  "To show flows, order, states, or structure that card components cannot express, write a `mermaid` code block to render a diagram; read `references/mermaid.md` before your first diagram or for less common types.";

/**
 * On-demand Mermaid diagram reference (Chinese).
 */
export const MERMAID_GUIDE_ZH = `# Mermaid 图示参考

首次画图、挑选图类，或使用不太熟悉的 Mermaid 语法时可以查阅本文档。

## 渲染与外观

- 在正文里直接写 \`\`\`mermaid 代码块，前端会把它渲染成一张独立卡片。
- 需要给图加上标题、副标题、徽标，或搭配指标、提示框、交互按钮时，把 \`\`\`mermaid 代码块放进 \`<card title="…">…</card>\`。
- 浅深色主题、字体和配色都会跟随卡片自动适配，直接写标准 Mermaid 语法即可，无需额外配置主题。
- 图示本身是只读的，文字标签写纯文本；需要用户填写或点击操作时，把控件放在外层 \`<card>\` 里。

## 各类图适合表达什么

数字指标、占比、单指标趋势、简单时间线、线性步骤和表单交互，用原生卡片组件排版更清晰，也支持悬停读数和交互。信息重点落在**分支流程、先后顺序、状态变化、层次结构、多级流向、并行排期或二维定位**时，用 Mermaid 更直观。

常用图类与准确首行关键字：

- **流程与先后**：\`flowchart TD\`（或 \`graph LR\` / \`flowchart-elk TD\`）表达分支流转；\`sequenceDiagram\` 表达多角色来回协作；\`stateDiagram-v2\`（兼容 \`stateDiagram\`）表达状态切换；\`journey\` 表达体验阶段；\`swimlane-beta\` 表达跨角色泳道；\`eventmodeling\` 表达事件驱动过程；\`agentflow\` 表达分支编排。
- **结构与建模**：\`classDiagram\`（兼容 \`classDiagram-v2\`）和 \`erDiagram\` 表达对象与实体关系；\`architecture-beta\`、\`C4Context\` / \`C4Container\` / \`C4Component\` / \`C4Dynamic\` / \`C4Deployment\` 表达分层与上下文结构；\`block-beta\` 表达分区布局；\`requirementDiagram\` 表达需求追踪；\`packet-beta\` 表达定长字段结构；\`usecase-beta\` 表达角色与用例。
- **排期、流向与多维对比**：\`gantt\` 表达并行排期；\`sankey-beta\` 表达多级流向汇总；\`radar-beta\` 表达多维度对比；\`quadrantChart\` 表达二维优先级定位；\`kanban\` 表达列式任务板；\`mindmap\` 与 \`treemap-beta\` 表达层级展开与面积构成；\`gitGraph\`、\`timeline\`、\`pie\`、\`xychart-beta\` 也可按需使用。
- **专题分析与语法**：\`venn-beta\` 表达集合交集；\`ishikawa-beta\` 表达鱼骨归因；\`treeView-beta\` 表达目录树；\`cynefin-beta\` 表达问题域分类；\`wardley-beta\` 表达演化定位；\`railroad-beta\`（及 \`railroad\` / \`railroad-ebnf\` / \`railroad-abnf\` / \`railroad-peg\`）表达语法规则。

几处容易踩坑的语法细节：

- \`eventmodeling\` 内部不接受 \`title\` 行，标题放在外层 \`<card title="…">\` 里。
- \`sankey-beta\` 头部后留一行空行，下面直接写三列 CSV（\`来源,去向,数值\`），中文标签可直接写。
- 图面保持聚焦（远小于 32 KB、600 行和 500 条边），信息量大时拆成两张小图更好读。

## 手机与聊天窗口的写法

- 流程图、状态图优先竖排 \`TD\`，在手机窄屏上文字更清楚，不容易缩成细长一条。
- 节点标签尽量简短，每格留核心词；展开解释写在图外面的气泡或卡片正文里。
- 层次多、节点多时，按主题拆成两张聚焦的小图，比全塞进一张大图更好扫读。

## 非常见图类模板

### C4 上下文（\`C4Context\` / \`C4Container\` / \`C4Component\` / \`C4Dynamic\` / \`C4Deployment\`）

\`\`\`mermaid
C4Context
  title 校园借书与配送
  Person(student, "学生", "在线查找并预约图书")
  System(bookshop, "图书借阅平台", "管理馆藏与预约记录")
  System_Ext(courier, "校园驿站", "负责跨校区取送书")
  Rel(student, bookshop, "提交预约", "网页")
  Rel(bookshop, courier, "派发取书单", "通知")
\`\`\`

### 分层结构（\`architecture-beta\`）

\`\`\`mermaid
architecture-beta
  group hub(cloud)[配送中枢]
  service portal(internet)[下单入口] in hub
  service dispatch(server)[分拣调度] in hub
  service ledger(database)[运单档案]
  portal:R --> L:dispatch
  dispatch:B --> T:ledger
\`\`\`

### 雷达对比（\`radar-beta\`）

\`\`\`mermaid
radar-beta
  title 徒步路线对比
  axis view["风景"], access["交通"], budget["花费"], food["补给"], pace["轻松度"]
  curve a["山谷环线"]{90, 72, 85, 70, 78}
  curve b["海岸步道"]{82, 92, 74, 88, 90}
  max 100
  min 0
\`\`\`

### 桑基流向（\`sankey-beta\`）

\`\`\`mermaid
sankey-beta

农场采收,社区团购,460
农场采收,农贸摊位,310
农场采收,烘焙工坊,180
社区团购,生鲜配送,320
社区团购,果酱礼盒,140
\`\`\`

### 看板（\`kanban\`）与四象限（\`quadrantChart\`）

\`\`\`mermaid
kanban
  todo[待准备]
    t1[提前腌制烤鸡]
  doing[进行中]
    t2[揉面发酸种面包]
  done[已完成]
    t3[冰镇柠檬苏打水]
\`\`\`

\`\`\`mermaid
quadrantChart
  title 居家整理优先级
  x-axis 耗时少 --> 耗时多
  y-axis 改善小 --> 改善大
  quadrant-1 值得周末安排
  quadrant-2 顺手先做
  quadrant-3 以后再看
  quadrant-4 暂缓投入
  书桌换护眼灯: [0.22, 0.84]
  厨房重做吊柜: [0.80, 0.88]
\`\`\`

### 需求追踪（\`requirementDiagram\`）与字段布局（\`packet-beta\`）

\`\`\`mermaid
requirementDiagram
  requirement "生鲜冷链温控" {
    id: "REQ-01"
    text: "浆果运输全程保持 2 到 6 度"
    risk: high
    verifymethod: inspection
  }
  element "保温冷箱" {
    type: "包装"
  }
  "保温冷箱" - satisfies -> "生鲜冷链温控"
\`\`\`

\`\`\`mermaid
packet-beta
  0-7: "片区码"
  8-15: "班次"
  16-31: "重量克数"
  32-63: "包裹编号"
\`\`\`

### 块图（\`block-beta\`）、矩形树图（\`treemap-beta\`）与树形目录（\`treeView-beta\`）

\`\`\`mermaid
block-beta
  columns 3
  mix["和面台"] proof["发酵箱"] oven["烤炉"]
  rack["晾凉冷却架"]:3
\`\`\`

\`\`\`mermaid
treemap-beta
"生鲜区": 620
  "水果": 360
  "蔬菜": 260
"烘焙区": 280
  "欧包": 170
  "点心": 110
\`\`\`

\`\`\`mermaid
treeView-beta
  "秋季旅行"
    "行李清单"
      "换洗衣物"
      "证件与车票"
    "行程备忘"
      "第一天路线"
\`\`\`

### 维恩（\`venn-beta\`）、鱼骨（\`ishikawa-beta\`）、Cynefin（\`cynefin-beta\`）与沃德利（\`wardley-beta\`）

\`\`\`mermaid
venn-beta
  title 社团成员交集
  set A["合唱团"]: 12
  set B["话剧社"]: 10
  union A,B["音乐剧组"]: 4
\`\`\`

\`\`\`mermaid
ishikawa-beta
  面包组织偏实
    面团发酵
      发酵时间不足
      水温偏低
    烘烤环境
      预热温度不够
      炉内缺少蒸汽
\`\`\`

\`\`\`mermaid
cynefin-beta
  title 门店高峰应对
  clear
    "补足菜单与餐具"
  complicated
    "调整烤箱分批出炉"
  complex
    "节假日客流突增"
  chaotic
    "暴雨导致外摆撤场"
\`\`\`

\`\`\`mermaid
wardley-beta
  title 咖啡馆运营要素
  evolution "尝鲜" -> "自制" -> "成熟品" -> "日常原料"
  anchor "顾客体验" [0.95, 0.55]
  component "当季特调" [0.72, 0.42] label [-30, -10] (build)
  component "过滤净水" [0.22, 0.86] label [-30, -10] (market)
  "顾客体验" -> "当季特调"
  "当季特调" -> "过滤净水"
\`\`\`

### 事件建模（\`eventmodeling\`）、泳道（\`swimlane\`）、用例（\`usecase\`）与流程编排（\`agentflow\`）

\`\`\`mermaid
eventmodeling
  entity Guest
  entity FrontDesk
  tf 01 ui Guest.BookRoom "提交订房"
  tf 02 cmd FrontDesk.ConfirmStay ->> 01 "确认房态"
  tf 03 evt FrontDesk.RoomReserved ->> 02 "房间已锁定"
  tf 04 rmo FrontDesk.ArrivalBoard ->> 03 "入住排班表"
\`\`\`

\`\`\`mermaid
swimlane-beta LR
  subgraph Buyer[顾客]
    a[打包退货] --> d[收到退款]
  end
  subgraph Depot[仓库]
    a --> b[验货入库]
    b --> d
  end
\`\`\`

\`\`\`mermaid
usecase-beta
  direction LR
  actor Student(学生)
  systemBoundary Library(校园图书馆)
    UC1(检索书目)
    UC2(办理借阅)
  end
  Student --> UC1
  Student --> UC2
\`\`\`

\`\`\`mermaid
agentflow
  a[选定晚餐菜谱] --> b[盘点冰箱食材]
  b --> c{材料齐全?}
  c -->|齐全| d[直接下锅]
  c -->|缺料| e[生成采购清单]
\`\`\`

### 铁路语法图（\`railroad\` / \`railroad-ebnf\` / \`railroad-abnf\` / \`railroad-peg\`）

\`\`\`mermaid
railroad-beta
  title 菜谱配料写法
  Item = sequence(nonterminal("用量"), choice(terminal("克"), terminal("毫升")), nonterminal("食材"));
\`\`\`
`;

/**
 * On-demand Mermaid diagram reference (English).
 */
export const MERMAID_GUIDE_EN = `# Mermaid Diagram Reference

Read this guide when drawing your first diagram, picking a diagram family, or checking syntax for a less common type.

## Rendering & Styling

- A fenced \`\`\`mermaid block in normal reply text renders automatically as a standalone card.
- Wrap \`\`\`mermaid inside \`<card title="…">…</card>\` when you want a title, subtitle, badge, summary metrics, callout, or action buttons alongside the diagram.
- Light/dark themes, fonts, and palette follow the card automatically, so plain Mermaid syntax blends in without theme configuration.
- Diagrams are read-only visuals—use plain text for labels, and place any interactive controls in the surrounding \`<card>\`.

## Choosing a Diagram Type

Native card components (\`<share>\`, \`<trend>\`, \`<bars>\`, \`<timeline>\`, \`<progress>\`, \`<steps>\`, tables, and forms) give crisper typography, exact value inspection, and interactivity for numbers, simple timelines, linear steps, and user input. Mermaid works well when the meaning lives in **branching flows, sequences, state transitions, hierarchy, multi-stage flows, parallel schedules, or 2D positioning**.

Supported families and exact opening keywords:

- **Flows & sequences**: \`flowchart TD\` (\`graph LR\`, \`flowchart-elk TD\`) for branching flows; \`sequenceDiagram\` for multi-actor exchanges; \`stateDiagram-v2\` (\`stateDiagram\`) for state transitions; \`journey\` for experience stages; \`swimlane-beta\` for cross-role lanes; \`eventmodeling\` for event-driven slices; \`agentflow\` for decision paths.
- **Structure & modeling**: \`classDiagram\` (\`classDiagram-v2\`) and \`erDiagram\` for object and entity relationships; \`architecture-beta\` and \`C4Context\` / \`C4Container\` / \`C4Component\` / \`C4Dynamic\` / \`C4Deployment\` for layered context; \`block-beta\` for zoned layouts; \`requirementDiagram\` for requirement traceability; \`packet-beta\` for fixed-width field layouts; \`usecase-beta\` for actors and use cases.
- **Schedules, flows & multi-axis views**: \`gantt\` for parallel timelines; \`sankey-beta\` for multi-stage flow breakdown; \`radar-beta\` for multi-axis comparison; \`quadrantChart\` for 2D priority mapping; \`kanban\` for column boards; \`mindmap\` and \`treemap-beta\` for hierarchy and area breakdown; \`gitGraph\`, \`timeline\`, \`pie\`, and \`xychart-beta\` are also available.
- **Analysis & grammar**: \`venn-beta\` for set overlap; \`ishikawa-beta\` for cause-and-effect trees; \`treeView-beta\` for directory outlines; \`cynefin-beta\` for problem-domain framing; \`wardley-beta\` for evolution maps; \`railroad-beta\` (\`railroad\`, \`railroad-ebnf\`, \`railroad-abnf\`, \`railroad-peg\`) for grammar diagrams.

Helpful syntax notes:

- \`eventmodeling\` omits an inner \`title\` line; place the title on an outer \`<card title="…">\`.
- \`sankey-beta\` expects a blank line after the header followed by 3-column CSV (\`Source,Target,Value\`), and supports non-ASCII labels directly.
- Keep each diagram focused (well within 32 KB, 600 lines, and 500 edges); splitting dense graphs into two smaller ones keeps them clear.

## Readability in Chat & Mobile

- Prefer vertical \`TD\` over wide \`LR\` for flowcharts and state machines so labels stay legible on narrow phone screens.
- Keep node labels short and concrete; put longer explanations in the surrounding chat bubble or card body.
- Two focused diagrams are easier to scan than one crowded graph.

## Templates for Less Common Types

### C4 (\`C4Context\` / \`C4Container\` / \`C4Component\` / \`C4Dynamic\` / \`C4Deployment\`)

\`\`\`mermaid
C4Context
  title Campus Book Pickup
  Person(student, "Student", "Searches and reserves books")
  System(bookshop, "Library Portal", "Tracks catalog and holds")
  System_Ext(courier, "Campus Locker", "Handles cross-campus pickup")
  Rel(student, bookshop, "Reserves book", "Web")
  Rel(bookshop, courier, "Sends pickup slip", "Notice")
\`\`\`

### Layered Structure (\`architecture-beta\`)

\`\`\`mermaid
architecture-beta
  group hub(cloud)[Delivery Hub]
  service portal(internet)[Order Portal] in hub
  service dispatch(server)[Sorting Desk] in hub
  service ledger(database)[Parcel Ledger]
  portal:R --> L:dispatch
  dispatch:B --> T:ledger
\`\`\`

### Radar (\`radar-beta\`)

\`\`\`mermaid
radar-beta
  title Trail Comparison
  axis view["Scenery"], access["Access"], budget["Budget"], food["Stops"], pace["Ease"]
  curve a["Valley Loop"]{90, 72, 85, 70, 78}
  curve b["Coastal Path"]{82, 92, 74, 88, 90}
  max 100
  min 0
\`\`\`

### Sankey (\`sankey-beta\`)

\`\`\`mermaid
sankey-beta

Farm Harvest,Community Box,460
Farm Harvest,Market Stall,310
Farm Harvest,Bakery,180
Community Box,Fresh Delivery,320
Community Box,Jam Jars,140
\`\`\`

### Kanban (\`kanban\`) & Quadrant (\`quadrantChart\`)

\`\`\`mermaid
kanban
  todo[To Prep]
    t1[Marinate roast chicken]
  doing[In Kitchen]
    t2[Proof sourdough loaf]
  done[Ready]
    t3[Chill lemon soda]
\`\`\`

\`\`\`mermaid
quadrantChart
  title Home Refresh Priorities
  x-axis Low Effort --> High Effort
  y-axis Low Impact --> High Impact
  quadrant-1 Weekend Projects
  quadrant-2 Quick Wins
  quadrant-3 Later
  quadrant-4 Reconsider
  Desk Lamp Upgrade: [0.22, 0.84]
  Kitchen Cabinet Rebuild: [0.80, 0.88]
\`\`\`

### Requirement (\`requirementDiagram\`) & Field Layout (\`packet-beta\`)

\`\`\`mermaid
requirementDiagram
  requirement "Fresh Berry Cold Chain" {
    id: "REQ-01"
    text: "Keep berries between 2 and 6 C in transit"
    risk: high
    verifymethod: inspection
  }
  element "Insulated Crate" {
    type: "Packaging"
  }
  "Insulated Crate" - satisfies -> "Fresh Berry Cold Chain"
\`\`\`

\`\`\`mermaid
packet-beta
  0-7: "Zone"
  8-15: "Route"
  16-31: "Weight (g)"
  32-63: "Parcel Serial"
\`\`\`

### Block (\`block-beta\`), Treemap (\`treemap-beta\`), and Tree View (\`treeView-beta\`)

\`\`\`mermaid
block-beta
  columns 3
  mix["Mixing"] proof["Proofing"] oven["Oven"]
  rack["Cooling Rack"]:3
\`\`\`

\`\`\`mermaid
treemap-beta
"Produce": 620
  "Fruit": 360
  "Vegetables": 260
"Bakery": 280
  "Bread": 170
  "Pastry": 110
\`\`\`

\`\`\`mermaid
treeView-beta
  "Autumn Trip"
    "Packing List"
      "Clothes"
      "Tickets and ID"
    "Itinerary"
      "Day 1 Walk"
\`\`\`

### Venn (\`venn-beta\`), Ishikawa (\`ishikawa-beta\`), Cynefin (\`cynefin-beta\`), and Wardley (\`wardley-beta\`)

\`\`\`mermaid
venn-beta
  title School Club Overlap
  set A["Choir"]: 12
  set B["Drama"]: 10
  union A,B["Musical"]: 4
\`\`\`

\`\`\`mermaid
ishikawa-beta
  Dense Sourdough Loaf
    Fermentation
      Under-proofed dough
      Cold mixing water
    Baking
      Oven too cool
      Missing steam
\`\`\`

\`\`\`mermaid
cynefin-beta
  title Cafe Rush Handling
  clear
    "Restock napkins"
  complicated
    "Stagger oven batches"
  complex
    "Holiday crowd wave"
  chaotic
    "Sudden patio storm"
\`\`\`

\`\`\`mermaid
wardley-beta
  title Coffee Shop Operations
  evolution Novel -> Custom -> Product -> Commodity
  anchor GuestCup [0.95, 0.55]
  component SeasonalRoast [0.72, 0.42] label [-25, -10] (build)
  component FilteredWater [0.22, 0.86] label [-30, -10] (market)
  GuestCup -> SeasonalRoast
  SeasonalRoast -> FilteredWater
\`\`\`

### Event Modeling (\`eventmodeling\`), Swimlane (\`swimlane\`), Use Case (\`usecase\`), and Flow (\`agentflow\`)

\`\`\`mermaid
eventmodeling
  entity Guest
  entity FrontDesk
  tf 01 ui Guest.BookRoom "Book Room"
  tf 02 cmd FrontDesk.ConfirmStay ->> 01 "Confirm Stay"
  tf 03 evt FrontDesk.RoomReserved ->> 02 "Room Reserved"
  tf 04 rmo FrontDesk.ArrivalBoard ->> 03 "Arrival Board"
\`\`\`

\`\`\`mermaid
swimlane-beta LR
  subgraph Buyer[Customer]
    a[Pack Return] --> d[Receive Refund]
  end
  subgraph Depot[Warehouse]
    a --> b[Inspect Parcel]
    b --> d
  end
\`\`\`

\`\`\`mermaid
usecase-beta
  direction LR
  actor Student(Student)
  systemBoundary Library(Campus Library)
    UC1(Search Catalog)
    UC2(Borrow Book)
  end
  Student --> UC1
  Student --> UC2
\`\`\`

\`\`\`mermaid
agentflow
  a[Pick Dinner Recipe] --> b[Check Pantry]
  b --> c{Have Everything?}
  c -->|Yes| d[Start Cooking]
  c -->|No| e[Build Shopping List]
\`\`\`

### Railroad Grammar (\`railroad\` / \`railroad-ebnf\` / \`railroad-abnf\` / \`railroad-peg\`)

\`\`\`mermaid
railroad-beta
  title Ingredient Entry
  Item = sequence(nonterminal("Amount"), choice(terminal("g"), terminal("ml")), nonterminal("Ingredient"));
\`\`\`
`;
