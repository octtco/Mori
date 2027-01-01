import { compileCard, defaults, evaluateCard, staticCard, visible, unavailable, type Policy } from "./formula.ts";
import type { Card, CardActionResult, CardElement, CardState } from "./types.ts";
import { collectCardControls as collect } from "./card_actions.ts";
import { checkNumericFieldValue } from "./numeric-fields.ts";
import { isCardField, type CardField as Field } from "./card-tree.ts";
import {
  textOf, computeSharePercentages, formatSharePercent, formatShareValue, prepareBarItems,
} from "./card_charts.ts";

export interface CardIssue {
  severity: "warning" | "error";
  code: string;
  /** 给模型看的说明：哪里写错了、该怎么写 */
  message: string;
}

/** 回复切开的一段：文字照旧是气泡，卡片用 CardView。 */
export type ReplySegment =
  | { type: "text"; text: string }
  | {
      type: "card";
      card: Card;
      issues: CardIssue[];
      /** 还在写：没闭合、最后一个标签可能没写完 */
      streaming: boolean;
      /** Runtime-only guard for a closed card in a still-streaming reply. */
      readonly replyStreaming?: true;
      /** 卡片是否真的闭合（写了 </card> 或自闭合 <card …/>） */
      closed: boolean;
      /** 解析或自动修复是否影响了字段、按钮等交互语义；为 true 时交互部分只读、不建记录 */
      interactionBroken: boolean;
      /** 这张卡在回复里的原文摘要，用来与记录里的 source 核对归属 */
      digest: string;
      /**
       * Runtime-only (not serialized). Where this card sits in the reply, as `[start, end)` offsets into the source with
       * line endings normalized to `\n`. Replacing this slice swaps in a rewritten card.
       */
      readonly range: readonly [number, number];
      /**
       * Runtime-only (not serialized). True when the fallback is visible to the user: a half-written tag was cut off,
       * fields or buttons fell back to read-only, or component markup ended up as text.
       * Missing `</card>` tags, unknown attributes and similar slips that render as
       * intended stay false. Always false while the card is still streaming.
       */
      readonly degraded: boolean;
    };

const MAX_CARD_ISSUES_CHARS = 2000;
const MAX_CARD_ISSUES_LINES = 10;
const MAX_CARD_ISSUES_PER_CODE = 2;

/** 把写法问题写成给模型看的一两句：下一轮随上下文送给它，不另开一轮。没有问题返回空串；条目太多时合并同类错误并限制总长。 */
export function formatCardIssues(issues: CardIssue[]): string {
  if (!issues.length) return "";
  const header = "上一条回复里的卡片已经尽量显示给用户了，有几处写法可以改对：\n";
  // 1. 先按完全相同的 (code, message) 去重计数
  const deduped: { code: string; message: string; count: number }[] = [];
  const exactIndex = new Map<string, number>();
  for (const item of issues) {
    const key = `${item.code}\0${item.message}`;
    const idx = exactIndex.get(key);
    if (idx !== undefined) {
      deduped[idx]!.count += 1;
    } else {
      exactIndex.set(key, deduped.length);
      deduped.push({ code: item.code, message: item.message, count: 1 });
    }
  }
  const formatEntry = (entry: { message: string; count: number }) =>
    entry.count > 1 ? `- ${entry.message}（共 ${entry.count} 处）` : `- ${entry.message}`;

  let lines = deduped.map(formatEntry);
  let output = `${header}${lines.join("\n")}`;

  // 2. 仍然过长或条目过多时，按 code 合并同类错误（每类保留前 2 条示例，其余汇总条数）
  if (lines.length > MAX_CARD_ISSUES_LINES || output.length > MAX_CARD_ISSUES_CHARS) {
    const byCode = new Map<string, { code: string; message: string; count: number }[]>();
    for (const entry of deduped) {
      const group = byCode.get(entry.code);
      if (group) group.push(entry);
      else byCode.set(entry.code, [entry]);
    }
    const grouped: string[] = [];
    for (const [code, entries] of byCode.entries()) {
      const kept = entries.slice(0, MAX_CARD_ISSUES_PER_CODE);
      for (const entry of kept) grouped.push(formatEntry(entry));
      const omittedCount = entries.slice(MAX_CARD_ISSUES_PER_CODE).reduce((sum, entry) => sum + entry.count, 0);
      if (omittedCount > 0) grouped.push(`- ……另有 ${omittedCount} 处同类问题（${code}）`);
    }
    lines = grouped;
    output = `${header}${lines.join("\n")}`;
  }

  // 3. 兜底硬上限，防止单条超长或种类过多把反馈撑爆
  if (output.length > MAX_CARD_ISSUES_CHARS) {
    const kept: string[] = [];
    let used = header.length;
    let remaining = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const tailReserve = 40;
      if (used + line.length + 1 + tailReserve > MAX_CARD_ISSUES_CHARS) {
        remaining = lines.length - i;
        break;
      }
      kept.push(line);
      used += line.length + 1;
    }
    if (remaining > 0) kept.push(`- ……其余 ${remaining} 条同类问题已省略`);
    output = `${header}${kept.join("\n")}`;
    if (output.length > MAX_CARD_ISSUES_CHARS) output = `${output.slice(0, MAX_CARD_ISSUES_CHARS - 1)}…`;
  }
  return output;
}

/** 卡片的文字版：复制、收藏、搜索历史和给模型看的摘要都用它。 */
const t = (v: unknown): string => (typeof v === "string" ? v : v && typeof v === "object" && "content" in v ? t((v as { content?: unknown }).content) : "");

/** 表格单元格的文字版：徽标写成 `[词]`，混写的按先后排。 */
function tableCellText(value: unknown): string {
  if (typeof value !== "object" || value === null) return String(value ?? "");
  if ((value as { tag?: unknown }).tag === "text_with_badges") {
    return ((value as { parts?: unknown[] }).parts ?? []).map((part) => (typeof part === "string" ? part : `[${t((part as { text?: unknown }).text)}]`)).join(" ");
  }
  return `[${t((value as { text?: unknown }).text)}]`;
}

export interface CardPlainTextOptions extends Policy {
  /**
   * 明确指定使用哪一份内容：
   * - `"original"`（默认）：只用原始卡片定义（用于历史搜索、收藏和原始历史，不混入后来的用户答案）
   * - `"current"`：未定格卡片复制时使用当前字段值 `values`
   * - `"snapshot"`：已定格卡片复制时使用提交时的定格快照 `result`
   */
  mode?: "original" | "current" | "snapshot";
  values?: Record<string, unknown>;
  result?: CardActionResult;
  status?: CardState["status"];
}

export function cardPlainText(card: Card, options: CardPlainTextOptions = {}): string {
  const mode = options.mode ?? "original";
  const useState = mode === "current" || mode === "snapshot";
  const plan=compileCard(card,options);
  const hidden = new Set(options.hiddenExtraFieldKeys);
  const values = mode==='snapshot' ? options.values ?? options.result?.values ?? options.result?.fields : useState ? options.values : undefined;
  const fields=mode==='snapshot'?(options.result?.action?.kind==='ended'?{}:options.result?.values??values??{}):{...defaults(plan.card),...values};
  card=(plan.enabled?evaluateCard(plan,fields):staticCard(plan)).card;
  const hasVal = (name?: string): boolean => Boolean(useState && name && values && Object.prototype.hasOwnProperty.call(values, name));
  const valOf = (name?: string): unknown => (name && values ? values[name] : undefined);

  const title = card.header?.title ? t(card.header.title) : "";
  const subtitle = card.header?.subtitle ? t(card.header.subtitle) : "";
  const ended = mode === "snapshot" && (!options.result || options.result.action?.kind === "ended");
  const badgeText = mode === "snapshot" && options.status === "done"
    ? (ended ? "已结束" : "已提交")
    : card.header?.badge ? t(card.header.badge.text) : "";
  const headerLine = title && badgeText ? `${title} [${badgeText}]` : title || (badgeText ? `[${badgeText}]` : "");
  const lines: string[] = [];
  if (headerLine) lines.push(headerLine);
  if (subtitle) lines.push(subtitle);

  const visit = (elements: CardElement[]) => {
    for (const el of elements) {
      if(isCardField(el) && el.name && hidden.has(el.name)) continue;
      if((el as any)[unavailable]) {lines.push('—');continue}
      switch (el.tag) {
        case 'calc':break;
        case 'when':if((el as any)[visible])visit(el.elements);break;
        case 'steps':for(const step of el.steps){lines.push(t(step.title));visit(step.elements)}break;
        case "tabs": for (const tab of el.tabs) { lines.push(t(tab.label)); visit(tab.elements); } break;
        case "stats": visit(el.elements); break;
        case "collage": visit(el.images); break;
        case "carousel":
          if (el.title) lines.push(t(el.title));
          for (const slide of el.slides) lines.push([slide.title, slide.alt, slide.source, slide.subtitle, ...(slide.points ?? []), slide.value, slide.rating !== undefined ? `★ ${slide.rating}/5` : "", slide.badge?.text, slide.button?.text].map(t).filter(Boolean).join(" · "));
          break;
        case "flashcards": if (el.title) lines.push(t(el.title)); lines.push(...el.cards.map(c => t(c.front))); break;
        case "range_bars":
          if (el.title) lines.push(t(el.title));
          for (const row of el.items) lines.push(`${t(row.label)} ${row.min} – ${row.max} ${t(el.unit)} ${t(row.note)}`.trim());
          break;
        case "slider": case "rating": {
          const value = hasVal(el.name) ? valOf(el.name) : mode === "snapshot" ? undefined : el.default_value ?? (el.tag === "slider" ? el.min ?? 0 : "");
          const unit = el.tag === "rating" ? "/5" : el.unit ? ` ${t(el.unit)}` : "";
          lines.push(`${t(el.label)}：${typeof value === "number" && !checkNumericFieldValue(el, value, { strict: false }) ? value + unit : "______"}`);
          break;
        }
        case "checklist": {
          const done = el.elements.filter(c => hasVal(c.name) ? valOf(c.name) === true : mode !== "snapshot" && c.checked).length;
          lines.push([t(el.title), !ended && `${done}/${el.elements.length}`].filter(Boolean).join(" "));
          visit(el.elements);
          break;
        }
        case "markdown": lines.push(t(el.content)); break;
        case "div": lines.push(t(el.text)); break;
        case "stat": lines.push(`${t(el.label)}：${t(el.value)}${el.unit ? ` ${t(el.unit)}` : ""}${el.note ? `（${t(el.note)}）` : ""}${el.badge ? ` [${t(el.badge.text)}]` : ""}`); break;
        case "badge": lines.push(`[${t(el.text)}]`); break;
        case "item": lines.push(`- ${t(el.title)}${el.description ? `：${t(el.description)}` : ""}${el.badge ? ` [${t(el.badge.text)}]` : el.value ? ` ${t(el.value)}${el.value_sub ? ` ${t(el.value_sub)}` : ""}` : el.rating !== undefined ? ` ★ ${el.rating}/5` : el.button ? ` ${t(el.button.text)}` : ""}`); break;
        case "progress": lines.push(`${el.label ? `${t(el.label)}：` : ""}${el.steps ? el.steps.map((s) => `${t(s.label)}${s.status === "done" ? "✓" : s.status === "current" ? "●" : "○"}`).join(" → ") : `${el.current ?? 0} / ${el.total ?? 0}`}`); break;
        case "share": {
          if (el.title) lines.push(t(el.title));
          const u = el.unit ? t(el.unit) : undefined;
          const pcts = computeSharePercentages(el.items.map((item) => item.value));
          el.items.forEach((item, idx) => {
            const valText = formatShareValue(item, u);
            const pctText = formatSharePercent(pcts[idx]!, item.value);
            lines.push(`${t(item.label)} ${valText}（${pctText}）`);
          });
          break;
        }
        case "callout": lines.push(`${el.title ? `${t(el.title)}：` : ""}${t(el.content)}${el.badge ? ` [${t(el.badge.text)}]` : ""}${el.button ? ` ${t(el.button.text)}` : ""}`); break;
        case "trend": {
          if (el.title) lines.push(t(el.title));
          const u = el.unit ? t(el.unit) : undefined;
          for (const item of el.series) {
            const name = item.label ? `${t(item.label)}：` : "";
            lines.push(`${name}${item.points.map((point) => `${t(point.label)} ${point.value === null ? "—" : formatShareValue({ value: point.value, raw_value: point.raw_value }, u)}`).join("、")}`);
          }
          break;
        }
        case "bars": {
          if (el.title) lines.push(t(el.title));
          const u = el.unit ? t(el.unit) : undefined;
          const { display } = prepareBarItems(el.items, u, el.sort);
          for (const item of display) lines.push(`${item.label} ${item.valueText}${item.note ? `（${item.note}）` : ""}`);
          break;
        }
        case "timeline": {
          if (el.title) lines.push(t(el.title));
          for (const event of el.events) lines.push(`${t(event.time)} ${t(event.title)}${event.note ? `：${t(event.note)}` : ""}`);
          break;
        }
        case "table": lines.push(el.columns.map((c) => t(c.display_name)).join(" | ")); for (const row of el.rows) lines.push(el.columns.map((c) => tableCellText(row[c.name])).join(" | ")); break;
        case "img": lines.push(t(el.alt)); break;
        case "hr": break;
        case "form":
          if (el.paged && mode === "snapshot") {
            for (const q of el.elements) {
              if (isCardField(q) && (ended || !hasVal(q.name) || valOf(q.name) === "")) lines.push(`${q.tag === "checker" ? t(q.text) : t(q.label)}：______`);
              else visit([q]);
            }
          } else visit(el.elements);
          break;
        case "column_set": for (const c of el.columns) visit(c.elements); break;
        case "collapsible_panel": lines.push(typeof el.header.title === "string" ? el.header.title : t(el.header.title.content)); visit(el.elements); break;
        case "input": {
          const v = hasVal(el.name) ? valOf(el.name) : mode==="snapshot"?undefined:el.default_value;
          const empty = v === undefined || v === null || String(v) === "";
          const shown = el.input_type === "password" ? (empty ? "______" : "••••••") : (empty ? "______" : String(v));
          lines.push(`${t(el.label) || el.name || ""}：${shown}`);
          break;
        }
        case "select_static":
        case "overflow": {
          const label = t(el.label) || el.name || "";
          if (useState) {
            const raw = hasVal(el.name) ? valOf(el.name) : (el.tag === "select_static" ? el.initial_option : undefined);
            if (raw === "__custom__") {
              const customText = el.name && values && !hidden.has(`${el.name}__custom`) ? String(values[`${el.name}__custom`] ?? "").trim() : "";
              lines.push(`${label}：${customText || "（没填）"}`);
              break;
            }
            if (raw !== undefined && raw !== null && String(raw) !== "") {
              const matched = el.options.find((o) => o.value === String(raw));
              lines.push(`${label}：${matched ? t(matched.text) : String(raw)}`);
              break;
            }
          }
          lines.push(`${label}：${el.options.map((o) => t(o.text)).join(" / ")}`);
          break;
        }
        case "multi_select_static": {
          const label = t(el.label) || el.name || "";
          if (useState) {
            const raw = hasVal(el.name) ? valOf(el.name) : el.initial_options;
            if (Array.isArray(raw) && raw.length) {
              const chosen = raw.map((v) => {
                const matched = el.options.find((o) => o.value === String(v));
                return matched ? t(matched.text) : String(v);
              });
              lines.push(`${label}：${chosen.join("、")}`);
              break;
            }
            if (typeof raw === "string" && raw) {
              lines.push(`${label}：${raw}`);
              break;
            }
          }
          lines.push(`${label}：${el.options.map((o) => t(o.text)).join(" / ")}`);
          break;
        }
        case "date_picker":
        case "picker_time":
        case "picker_datetime": {
          const init = el.tag === "date_picker" ? el.initial_date : el.tag === "picker_time" ? el.initial_time : el.initial_datetime;
          const v = hasVal(el.name) ? valOf(el.name) : mode==="snapshot"?undefined:init;
          const shown = v !== undefined && v !== null && String(v) !== "" ? String(v) : "______";
          lines.push(`${t(el.label) || el.name || ""}：${shown}`);
          break;
        }
        case "checker": {
          const checked = hasVal(el.name) ? valOf(el.name) === true : mode !== "snapshot" && Boolean(el.checked);
          lines.push(`${checked ? "☑" : "☐"} ${t(el.text) || t(el.label) || ""}`);
          break;
        }
        case "button": if (el.form_action_type !== "submit") lines.push(`［${t(el.text)}］`); break;
        case "interactive_container": visit(el.elements); break;
      }
    }
  };
  visit(card.body.elements);
  if (mode === "snapshot" && options.result?.buttonText) {
    const btnLine = `［${options.result.buttonText}］`;
    if (!lines.includes(btnLine)) lines.push(btnLine);
  }
  return lines.filter((l) => l.trim()).join("\n");
}

/**
 * 复制当前卡片记录的文字版：
 * - 已定格（status === "done"）：显式使用 `mode: "snapshot"`（定格时的 `record.result` 快照）；
 * - 未定格（status === "open"）：显式使用 `mode: "current"`（当前用户已改的值 `record.values`）。
 */
export function cardRecordPlainText(record: Pick<CardState, "card" | "status" | "values" | "result">,policy:Policy={}): string {
  if (record.status === "done") {
    const snapshotValues = { ...record.result?.fields,...record.result?.values };
    const fields: Field[] = [];
    const checked=compileCard(record.card,policy);
    if(checked.invalid)return '…';
    collect(checked.card.body.elements, fields, []);
    for (const field of fields) {
      const label = textOf(field.label) || (field.tag === "checker" ? textOf(field.text) : "");
      if (field.name && label && !policy.hiddenExtraFieldKeys?.includes(label) && !Object.hasOwn(snapshotValues, field.name) && Object.hasOwn(snapshotValues, label)) snapshotValues[field.name] = snapshotValues[label];
    }
    return cardPlainText(record.card, {
      ...policy,mode: "snapshot",
      values: snapshotValues,
      result: record.result,
      status: "done",
    });
  }
  return cardPlainText(record.card, {
    ...policy,mode: "current",
    values: record.values,
    status: "open",
  });
}

type PlainRecord = Pick<CardState, "card" | "status" | "values" | "result"> | undefined;
export type ReplyPlainTextRecords = ReadonlyArray<PlainRecord> | Readonly<Record<string, PlainRecord>>;

/**
 * 一条回复的文字版：气泡照旧，卡片换成文字。
 * 不传 `records` 时只用原始卡片定义（历史搜索、收藏等不混入后来的答案）；
 * 传入 `records`（复制当前消息时）对有记录的卡片显式按当前值或定格快照输出。
 */
export function replyPlainText(
  segments: readonly ReplySegment[],
  records?: ReplyPlainTextRecords,
  policy: Policy = {},
): string {
  const recordArray = Array.isArray(records) ? (records as ReadonlyArray<PlainRecord>) : undefined;
  const recordMap = records && !recordArray ? (records as Readonly<Record<string, PlainRecord>>) : undefined;
  let cardIdx = 0;
  return segments.map((s) => {
    if (s.type === "text") return s.text;
    const idx = cardIdx++;
    const record = recordArray
      ? recordArray[idx]
      : recordMap && Object.prototype.hasOwnProperty.call(recordMap, s.digest)
        ? recordMap[s.digest]
        : undefined;
    return record ? cardRecordPlainText(record, policy) : cardPlainText(s.card, policy);
  }).join("\n\n");
}

/** 给模型看的摘要：一行标题，再加卡片里最要紧的一两句（和旧卡片的历史行一样）。 */
export function cardHistorySummary(card: Card,policy:Policy={}): string {
  const plain = cardPlainText(card,policy).split("\n").map((l) => l.trim()).filter(Boolean);
  const header = card.header?.title ? t(card.header.title) : "";
  if (!plain.length) return header ? `（卡片「${header}」）` : "（一张卡片）";
  const body = header ? plain.slice(1) : plain;
  const summary = body.slice(0, 2).join("；");
  return `（卡片「${header || "未命名卡片"}」${summary ? `：${summary}` : ""}）`;
}

/** 回复给模型看的历史：卡片只留一行摘要。 */
export function replyHistoryText(segments: readonly ReplySegment[], policy: Policy = {}): string {
  return segments.map((s) => (s.type === "text" ? s.text : cardHistorySummary(s.card,policy))).join("\n\n");
}
