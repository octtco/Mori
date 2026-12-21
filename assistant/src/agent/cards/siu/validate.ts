import { compileCard } from "./formula.ts";
import type {
  Card,
  CardActionDescriptor,
  CardButton,
  CardElement,
  CardSelectStatic,
  CardText,
  CardValidationMode,
  CardValidationResult,
  ValidatedCard,
} from "./types.ts";
import { cardButtonAction, cardIsQuickChoice, CUSTOM_OPTION_VALUE } from "./inline-cards.ts";

import { checkExtensions, extensions, MAX_CARD_BYTES, MAX_CARD_ELEMENTS, validIconName } from "./semantic.ts";
export { MAX_CARD_BYTES, MAX_CARD_ELEMENTS };
const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).length;
const ELEMENT_ID = /^[A-Za-z][A-Za-z0-9_]{0,19}$/;
const CARD_TAGS = new Set([ ...extensions,
  "markdown", "div", "hr", "img", "table", "form", "column_set", "collapsible_panel", "interactive_container",
  "button", "input", "select_static", "multi_select_static", "date_picker", "picker_time", "picker_datetime", "checker", "overflow",
  "badge", "stat", "item", "progress", "callout", "share", "trend", "bars", "timeline",
]);
import { FIELD_TAGS, isCardField, cardElementChildren } from "./card-tree.ts";
const INPUT_TYPES = new Set(["text", "multiline_text", "password", "number"]);
const BUTTON_TYPES = new Set(["primary_filled", "default", "danger", "text"]);
const ACTION_TYPES = new Set(["submit", "reset"]);
const BADGE_TONES = new Set(["success", "active", "warning", "danger", "neutral"]);
const STAT_TONES = new Set(["good", "bad", "neutral"]);
const CALLOUT_TONES = new Set(["info", "warning", "danger", "success"]);
const STEP_STATUSES = new Set(["done", "current", "todo"]);
const SHARE_STYLES = new Set(["ring", "bar"]);
const URL_PROTOCOL = /^(?:https?:\/\/)/i;
const IMAGE_URL = /^(?:https:\/\/|data:image\/)/i;

type ObjectValue = Record<string, any>;
type ValidationContext = {
  mode: CardValidationMode;
  seenElementIds: Set<string>;
  elementCount: number;
  unsupportedCount: number;
  assistantPassword: boolean;
  formNames: Map<string, Set<string>>;
};

const isObject = (value: unknown): value is ObjectValue => !!value && typeof value === "object" && !Array.isArray(value);
const isTextObject = (value: unknown): value is { tag: "plain_text" | "lark_md"; content: string } =>
  isObject(value) && (value.tag === "plain_text" || value.tag === "lark_md") && typeof value.content === "string";
const isText = (value: unknown): value is CardText => typeof value === "string" || isTextObject(value);
const textContent = (value: unknown): string => typeof value === "string" ? value : isTextObject(value) ? value.content : "";
const headerText = (value: unknown): string => {
  if (isText(value)) return textContent(value);
  return isObject(value) && "content" in value ? textContent(value.content) : "";
};
const pathWith = (path: string, suffix: string): string => `${path}${suffix}`;
const failure = (path: string, message: string): Extract<CardValidationResult, { ok: false }> => ({ ok: false, error: { error: `${path}${message}`, path } });
const typeFailure = (path: string, field: string): Extract<CardValidationResult, { ok: false }> => failure(path, `的 ${field} 无效`);

function requireText(value: ObjectValue, field: string, path: string): CardValidationResult | undefined {
  if (!isText(value[field])) return typeFailure(path, field);
  return undefined;
}

function requireString(value: ObjectValue, field: string, path: string): CardValidationResult | undefined {
  if (typeof value[field] !== "string" || !value[field].trim()) return typeFailure(path, field);
  return undefined;
}

function validHttpUrl(value: unknown): boolean {
  return typeof value === "string" && URL_PROTOCOL.test(value);
}

function validImageUrl(value: unknown): boolean {
  return typeof value === "string" && IMAGE_URL.test(value);
}

function validateBehavior(value: unknown, path: string): CardValidationResult | undefined {
  if (!Array.isArray(value)) return typeFailure(path, "behaviors");
  for (const [index, behavior] of value.entries()) {
    const behaviorPath = `${path}的第 ${index + 1} 个 behavior`;
    if (!isObject(behavior) || (behavior.type !== "callback" && behavior.type !== "open_url")) {
      return failure(behaviorPath, "不支持");
    }
    if (behavior.type === "callback" && behavior.value !== undefined && !isObject(behavior.value)) {
      return typeFailure(behaviorPath, "value");
    }
    if (behavior.type === "open_url" && !validHttpUrl(behavior.default_url)) {
      return failure(behaviorPath, "的 default_url 只支持 http:// 或 https://");
    }
  }
  return undefined;
}

function validateElementId(value: ObjectValue, path: string, context: ValidationContext): CardValidationResult | undefined {
  if (value.element_id === undefined) return undefined;
  if (typeof value.element_id !== "string" || !ELEMENT_ID.test(value.element_id)) {
    return failure(path, "的 element_id 无效：要以字母开头，最多 20 个字，只能用字母、数字和下划线");
  }
  if (context.seenElementIds.has(value.element_id)) return failure(path, `的 element_id「${value.element_id}」重复`);
  context.seenElementIds.add(value.element_id);
  return undefined;
}

function validateOptions(value: unknown, path: string, field = "options"): CardValidationResult | undefined {
  if (!Array.isArray(value) || !value.length) return typeFailure(path, field);
  for (const [index, option] of value.entries()) {
    const optionPath = `${path}的第 ${index + 1} 个选项`;
    if (!isObject(option)) return failure(optionPath, "不是对象");
    const textError = requireText(option, "text", optionPath);
    if (textError) return textError;
    const valueError = requireString(option, "value", optionPath);
    if (valueError) return valueError;
  }
  return undefined;
}

function validateFieldName(value: ObjectValue, path: string, formName?: string, context?: ValidationContext): CardValidationResult | undefined {
  if (formName !== undefined && (typeof value.name !== "string" || !value.name.trim())) return failure(path, "缺 name");
  if (value.name !== undefined && (typeof value.name !== "string" || !value.name.trim())) return typeFailure(path, "name");
  if (formName !== undefined && typeof value.name === "string") {
    const names = context!.formNames.get(formName) ?? new Set<string>();
    if (names.has(value.name)) return failure(path, `的 name「${value.name}」重复`);
    names.add(value.name);
    context!.formNames.set(formName, names);
  }
  return undefined;
}

/** 徽标：一个短词加一种语气（卡片标题旁、条目右侧、表格格子里）。 */
function validateBadge(value: unknown, path: string): CardValidationResult | undefined {
  if (!isObject(value)) return failure(path, "不是对象");
  const textError = requireText(value, "text", path);
  if (textError) return textError;
  if (value.tone !== undefined && !BADGE_TONES.has(value.tone as string)) return failure(path, "的 tone 只能是 success、active、warning、danger、neutral");
  return undefined;
}

function validateHeader(value: unknown): CardValidationResult | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) return failure("卡片 header", "不是对象");
  if (value.badge !== undefined) {
    const error = validateBadge(value.badge, "卡片 header 的 badge");
    if (error) return error;
  }
  return undefined;
}

function validateElement(value: unknown, path: string, context: ValidationContext, formName?: string): CardElement | undefined | CardValidationResult {
  if (!isObject(value)) return failure(path, "不是对象");
  const tag = value.tag;
  if (typeof tag !== "string") return failure(path, "缺 tag");
  if (!CARD_TAGS.has(tag)) {
    if (context.mode === "plugin") {
      context.unsupportedCount += 1;
      return undefined;
    }
    return failure(path, `的 tag「${tag}」不支持`);
  }
  context.elementCount += 1;
  if (context.elementCount > MAX_CARD_ELEMENTS) return failure(path, `超过 ${MAX_CARD_ELEMENTS} 个组件`);
  const idError = validateElementId(value, path, context);
  if (idError) return idError;
  if (extensions.includes(tag) || (tag === "callout" && value.button)) {
    const node = value as CardElement;
    if(node.tag==="steps") context.elementCount+=node.steps.length;
    if (node.tag === "tabs") context.elementCount += node.tabs.length;
    if (node.tag === "carousel") context.elementCount += node.slides.length;
    if (node.tag === "flashcards") context.elementCount += node.cards.length;
    if (node.tag === "range_bars") context.elementCount += node.items.length;
    if (FIELD_TAGS.has(tag)) {
      const error = validateFieldName(value, path, formName, context);
      if (error) return error;
    }
    for (const [i, child] of cardElementChildren(node).entries()) {
      const result = validateElement(child, `${path}[${i}]`, context, formName);
      if (result && "ok" in result) return result;
    }
    if (tag !== "callout") return node;
  }
  if (tag === "markdown") {
    const error = requireText(value, "content", path);
    return error ?? value as CardElement;
  }
  if (tag === "div") {
    const error = requireText(value, "text", path);
    return error ?? value as CardElement;
  }
  if (tag === "hr") return value as CardElement;
  if (tag === "img") {
    if (!validImageUrl(value.src)) return failure(path, "的 src 只支持 https:// 或 data:image/");
    const error = requireText(value, "alt", path);
    return error ?? value as CardElement;
  }
  if (tag === "table") {
    if (!Array.isArray(value.columns) || !value.columns.length) return typeFailure(path, "columns");
    for (const [index, column] of value.columns.entries()) {
      const columnPath = `${path}的第 ${index + 1} 个列`;
      if (!isObject(column)) return failure(columnPath, "不是对象");
      const nameError = requireString(column, "name", columnPath);
      if (nameError) return nameError;
      const displayError = requireText(column, "display_name", columnPath);
      if (displayError) return displayError;
    }
    if (!Array.isArray(value.rows) || value.rows.some((row) => !isObject(row))) return typeFailure(path, "rows");
    for (const [rowIndex, row] of (value.rows as ObjectValue[]).entries()) {
      for (const column of value.columns as ObjectValue[]) {
        const cell = row[column.name];
        if (isObject(cell) && cell.tag === "badge") {
          const badgeError = validateBadge(cell, `${path}第 ${rowIndex + 1} 行「${column.name}」的 badge`);
          if (badgeError) return badgeError;
        }
        // 文字和徽标混写的格子：里面的徽标照样校验
        if (isObject(cell) && cell.tag === "text_with_badges") {
          if (!Array.isArray(cell.parts) || !cell.parts.length) return typeFailure(`${path}第 ${rowIndex + 1} 行「${column.name}」`, "parts");
          for (const [partIndex, part] of (cell.parts as unknown[]).entries()) {
            if (typeof part === "string") continue;
            const badgeError = validateBadge(part, `${path}第 ${rowIndex + 1} 行「${column.name}」第 ${partIndex + 1} 段`);
            if (badgeError) return badgeError;
          }
        }
      }
    }
    return value as CardElement;
  }
  if (tag === "form") {
    if (formName !== undefined) return failure(path, "里不能嵌套 form");
    const nameError = requireString(value, "name", path);
    if (nameError) return nameError;
    const childResult = validateChildren(value.elements, `${path}「${value.name}」`, context, value.name);
    if (!childResult.ok) return childResult;
    return { ...value, elements: childResult.elements } as CardElement;
  }
  if (tag === "column_set") {
    if (!Array.isArray(value.columns) || !value.columns.length) return typeFailure(path, "columns");
    const columns: ObjectValue[] = [];
    for (const [index, column] of value.columns.entries()) {
      const columnPath = `${path}的第 ${index + 1} 个 column`;
      if (!isObject(column)) return failure(columnPath, "不是对象");
      if (typeof column.weight !== "number" || !Number.isFinite(column.weight) || column.weight <= 0) return typeFailure(columnPath, "weight");
      const childResult = validateChildren(column.elements, columnPath, context, formName);
      if (!childResult.ok) return childResult;
      columns.push({ ...column, elements: childResult.elements });
    }
    return { ...value, columns } as CardElement;
  }
  if (tag === "collapsible_panel") {
    if (!isObject(value.header)) return typeFailure(path, "header");
    const header = value.header as ObjectValue;
    if (!isText(header.title) && !isTextObject(header.title) && !headerText(header.title)) return typeFailure(`${path}的 header`, "title");
    if (value.expanded !== undefined && typeof value.expanded !== "boolean") return typeFailure(path, "expanded");
    const childResult = validateChildren(value.elements, path, context, formName);
    if (!childResult.ok) return childResult;
    return { ...value, elements: childResult.elements } as CardElement;
  }
  if (tag === "interactive_container") {
    const behaviorError = value.behaviors === undefined ? undefined : validateBehavior(value.behaviors, path);
    if (behaviorError) return behaviorError;
    const childResult = validateChildren(value.elements, path, context, formName);
    if (!childResult.ok) return childResult;
    return { ...value, elements: childResult.elements } as CardElement;
  }
  if (tag === "button") {
    const textError = requireText(value, "text", path);
    if (textError) return textError;
    if (value.type !== undefined && (typeof value.type !== "string" || !BUTTON_TYPES.has(value.type))) return typeFailure(path, "type");
    if (value.form_action_type !== undefined && (typeof value.form_action_type !== "string" || !ACTION_TYPES.has(value.form_action_type))) return typeFailure(path, "form_action_type");
    if (value.behaviors !== undefined) {
      const behaviorError = validateBehavior(value.behaviors, path);
      if (behaviorError) return behaviorError;
    }
    if (value.invalid_url !== undefined && typeof value.invalid_url !== "string") return typeFailure(path, "invalid_url");
    if (value.confirm !== undefined) {
      if (!isObject(value.confirm)) return typeFailure(path, "confirm");
      const titleError = requireText(value.confirm, "title", `${path}的 confirm`);
      if (titleError) return titleError;
      const confirmTextError = requireText(value.confirm, "text", `${path}的 confirm`);
      if (confirmTextError) return confirmTextError;
    }
    return value as CardElement;
  }
  if (tag === "badge") {
    const error = validateBadge(value, path);
    return error ?? value as CardElement;
  }
  if (tag === "stat") {
    for (const field of ["label", "value"] as const) {
      const error = requireText(value, field, path);
      if (error) return error;
    }
    for (const field of ["unit", "note"] as const) if (value[field] !== undefined) {
      const error = requireText(value, field, path);
      if (error) return error;
    }
    if (value.icon !== undefined && !validIconName(value.icon)) return failure(path, "的 icon 无效：只能用字母开头的图标名（字母、数字、-、_）");
    if (value.tone !== undefined && !STAT_TONES.has(value.tone as string)) return failure(path, "的 tone 只能是 good、bad、neutral");
    if (value.trend !== undefined) {
      if (!Array.isArray(value.trend) || value.trend.length < 3) return failure(path, "的 trend 至少要 3 个数字（近几期的数），少于 3 个不画走势线");
      if (value.trend.some((point: unknown) => typeof point !== "number" || !Number.isFinite(point))) return typeFailure(path, "trend");
    }
    return value as CardElement;
  }
  if (tag === "item") {
    const titleError = requireText(value, "title", path);
    if (titleError) return titleError;
    if (value.description !== undefined) {
      const error = requireText(value, "description", path);
      if (error) return error;
    }
    if (value.icon !== undefined && !validIconName(value.icon)) return failure(path, "的 icon 无效：只能用字母开头的图标名（字母、数字、-、_）");
    if (value.thumb !== undefined && !validImageUrl(value.thumb)) return failure(path, "的 thumb 只支持 https:// 或 data:image/");
    if (value.badge !== undefined) {
      const error = validateBadge(value.badge, `${path}的 badge`);
      if (error) return error;
    }
    if (value.value !== undefined) {
      const error = requireText(value, "value", path);
      if (error) return error;
    }
    if (["badge", "value", "button"].filter((field) => value[field] !== undefined).length > 1) return failure(path, "右侧只能放一样：badge、value 或 button");
    if (value.button !== undefined) {
      const button = value.button;
      if (!isObject(button)) return failure(`${path}的 button`, "不是对象");
      context.elementCount -= 1;
      const buttonResult = validateElement({ ...button, tag: "button" }, `${path}的 button`, context, formName);
      if (buttonResult && typeof buttonResult === "object" && "ok" in buttonResult) return buttonResult;
    }
    if (value.behaviors !== undefined) {
      const behaviorError = validateBehavior(value.behaviors, path);
      if (behaviorError) return behaviorError;
    }
    return value as CardElement;
  }
  if (tag === "progress") {
    if (value.label !== undefined) {
      const error = requireText(value, "label", path);
      if (error) return error;
    }
    const hasSteps = value.steps !== undefined;
    if(!hasSteps && (value.current_formula||value.total_formula) && (value.current_formula||Number.isFinite(value.current)) && (value.total_formula||Number.isFinite(value.total)))return value as CardElement;
    const hasCount = value.current !== undefined || value.total !== undefined;
    if (hasSteps === hasCount) return failure(path, "要么写 steps（几个步骤各走到哪），要么写 current 和 total（8 / 12 这样的计数）");
    if (hasSteps) {
      if (!Array.isArray(value.steps) || !value.steps.length) return typeFailure(path, "steps");
      let current = 0;
      for (const [index, step] of value.steps.entries()) {
        const stepPath = `${path}的第 ${index + 1} 步`;
        if (!isObject(step)) return failure(stepPath, "不是对象");
        const labelError = requireText(step, "label", stepPath);
        if (labelError) return labelError;
        if (typeof step.status !== "string" || !STEP_STATUSES.has(step.status)) return failure(stepPath, "的 status 只能是 done、current、todo");
        if (step.status === "current") current += 1;
      }
      if (current > 1) return failure(path, "的 steps 里最多只能有一步是 current");
    } else {
      for (const field of ["current", "total"] as const) {
        if (typeof value[field] !== "number" || !Number.isInteger(value[field]) || value[field] < 0) return typeFailure(path, field);
      }
      if (value.total < 1) return failure(path, "的 total 至少为 1");
      if (value.current > value.total) return failure(path, "的 current 不能大于 total");
    }
    if (value.unit !== undefined) {
      const error = requireText(value, "unit", path);
      if (error) return error;
    }
    return value as CardElement;
  }
  if (tag === "callout") {
    const contentError = requireText(value, "content", path);
    if (contentError) return contentError;
    if (value.title !== undefined) {
      const error = requireText(value, "title", path);
      if (error) return error;
    }
    if (value.tone !== undefined && !CALLOUT_TONES.has(value.tone as string)) return failure(path, "的 tone 只能是 info、warning、danger、success");
    return value as CardElement;
  }
  if (tag === "share") {
    for (const field of ["title", "unit", "total_label"] as const) if (value[field] !== undefined) {
      const error = requireText(value, field, path);
      if (error) return error;
    }
    if (value.style !== undefined && !SHARE_STYLES.has(value.style as string)) return failure(path, "的 style 只能是 ring 或 bar");
    if (!Array.isArray(value.items) || !value.items.length) return typeFailure(path, "items");
    let sum = 0;
    for (const [index, item] of value.items.entries()) {
      const itemPath = `${path}的第 ${index + 1} 项`;
      if (!isObject(item)) return failure(itemPath, "不是对象");
      const labelError = requireText(item, "label", itemPath);
      if (labelError) return labelError;
      if (typeof item.value !== "number" || !Number.isFinite(item.value) || item.value < 0) return failure(itemPath, "的 value 必须是非负数字");
      if (item.raw_value !== undefined && typeof item.raw_value !== "string") return typeFailure(itemPath, "raw_value");
      if (item.note !== undefined) {
        const noteError = requireText(item, "note", itemPath);
        if (noteError) return noteError;
      }
      sum += item.value;
    }
    if (sum <= 0 && !value.items.some((i:any)=>i.value_formula)) return failure(path, "各项的 value 之和必须大于 0");
    return value as CardElement;
  }
  if (tag === "trend") {
    for (const field of ["title", "unit"] as const) if (value[field] !== undefined) {
      const error = requireText(value, field, path);
      if (error) return error;
    }
    if (value.style !== undefined && value.style !== "line" && value.style !== "bar") return failure(path, "的 style 只能是 line 或 bar");
    if(value.x_field) return value as CardElement;
    if (!Array.isArray(value.series) || !value.series.length) return typeFailure(path, "series");
    let pointCount = 0;
    let validCount = 0;
    for (const [index, series] of value.series.entries()) {
      const seriesPath = `${path}的第 ${index + 1} 条线`;
      if (!isObject(series)) return failure(seriesPath, "不是对象");
      if (series.label !== undefined) {
        const labelError = requireText(series, "label", seriesPath);
        if (labelError) return labelError;
      }
      if (!Array.isArray(series.points) || !series.points.length) return typeFailure(seriesPath, "points");
      for (const [pointIndex, point] of series.points.entries()) {
        const pointPath = `${seriesPath}的第 ${pointIndex + 1} 个点`;
        if (!isObject(point)) return failure(pointPath, "不是对象");
        const labelError = requireText(point, "label", pointPath);
        if (labelError) return labelError;
        if (point.value !== null && (typeof point.value !== "number" || !Number.isFinite(point.value))) return typeFailure(pointPath, "value");
        if (point.raw_value !== undefined && typeof point.raw_value !== "string") return typeFailure(pointPath, "raw_value");
        pointCount += 1;
        if (point.value !== null || point.value_formula) validCount += 1;
      }
    }
    if (pointCount < 3 || validCount < 1) return failure(path, "至少要 3 个数据点才画趋势图（一两个点用条目或一句话说清）");
    return value as CardElement;
  }
  if (tag === "bars") {
    for (const field of ["title", "unit"] as const) if (value[field] !== undefined) {
      const error = requireText(value, field, path);
      if (error) return error;
    }
    if (value.sort !== undefined && value.sort !== "asc" && value.sort !== "desc") return failure(path, "的 sort 只能是 asc 或 desc");
    if (!Array.isArray(value.items) || value.items.length < 2) return failure(path, "的 items 至少要有两项才画条形图");
    let span = 0;
    for (const [index, item] of value.items.entries()) {
      const itemPath = `${path}的第 ${index + 1} 项`;
      if (!isObject(item)) return failure(itemPath, "不是对象");
      const labelError = requireText(item, "label", itemPath);
      if (labelError) return labelError;
      if (typeof item.value !== "number" || !Number.isFinite(item.value)) return typeFailure(itemPath, "value");
      if (item.raw_value !== undefined && typeof item.raw_value !== "string") return typeFailure(itemPath, "raw_value");
      if (item.note !== undefined) {
        const noteError = requireText(item, "note", itemPath);
        if (noteError) return noteError;
      }
      span += Math.abs(item.value);
    }
    if (span === 0 && !value.items.some((i:any)=>i.value_formula)) return failure(path, "各项都是 0，没法比大小");
    return value as CardElement;
  }
  if (tag === "timeline") {
    if (value.title !== undefined) {
      const error = requireText(value, "title", path);
      if (error) return error;
    }
    if (!Array.isArray(value.events) || !value.events.length) return typeFailure(path, "events");
    for (const [index, event] of value.events.entries()) {
      const eventPath = `${path}的第 ${index + 1} 件`;
      if (!isObject(event)) return failure(eventPath, "不是对象");
      for (const field of ["time", "title"] as const) {
        const error = requireText(event, field, eventPath);
        if (error) return error;
      }
      if (event.note !== undefined) {
        const noteError = requireText(event, "note", eventPath);
        if (noteError) return noteError;
      }
      if (event.tone !== undefined && !BADGE_TONES.has(event.tone as string)) return failure(eventPath, "的 tone 只能是 success、active、warning、danger、neutral");
    }
    return value as CardElement;
  }
  if (FIELD_TAGS.has(tag)) {
    const nameError = validateFieldName(value, path, formName, context);
    if (nameError) return nameError;
    if (tag === "input") {
      if (value.input_type !== undefined && (typeof value.input_type !== "string" || !INPUT_TYPES.has(value.input_type))) return typeFailure(path, "input_type");
      if (value.input_type === "password") context.assistantPassword = true;
      if (value.label !== undefined) {
        const error = requireText(value, "label", path);
        if (error) return error;
      }
      if (value.placeholder !== undefined) {
        const error = requireText(value, "placeholder", path);
        if (error) return error;
      }
      if (value.default_value !== undefined && typeof value.default_value !== "string" && typeof value.default_value !== "number") return typeFailure(path, "default_value");
      const integerFields = ["max_length", "min_length"] as const;
      for (const field of integerFields) if (value[field] !== undefined && (typeof value[field] !== "number" || !Number.isInteger(value[field]) || value[field] < 0)) return typeFailure(path, field);
      for (const field of ["min", "max"] as const) if (value[field] !== undefined && (typeof value[field] !== "number" || !Number.isFinite(value[field]))) return typeFailure(path, field);
      if (value.min !== undefined && value.max !== undefined && value.min > value.max) return failure(path, "的 min 不能大于 max");
      if (value.min_length !== undefined && value.max_length !== undefined && value.min_length > value.max_length) return failure(path, "的 min_length 不能大于 max_length");
      if (value.required !== undefined && typeof value.required !== "boolean") return typeFailure(path, "required");
      if (value.generate !== undefined && typeof value.generate !== "boolean") return typeFailure(path, "generate");
      return value as CardElement;
    }
    if (tag === "checker") {
      if (value.label !== undefined) {
        const labelError = requireText(value, "label", path);
        if (labelError) return labelError;
      }
      const textError = requireText(value, "text", path);
      if (textError) return textError;
      if (value.checked !== undefined && typeof value.checked !== "boolean") return typeFailure(path, "checked");
      return value as CardElement;
    }
    if (tag === "select_static" || tag === "multi_select_static") {
      const optionsError = validateOptions(value.options, path);
      if (optionsError) return optionsError;
      if (value.label !== undefined) {
        const error = requireText(value, "label", path);
        if (error) return error;
      }
      if (value.placeholder !== undefined) {
        const error = requireText(value, "placeholder", path);
        if (error) return error;
      }
      const options = value.options as ObjectValue[];
      const values = new Set(options.map((option) => option.value));
      if (tag === "select_static" && value.initial_option !== undefined && (typeof value.initial_option !== "string" || !values.has(value.initial_option))) return failure(path, "的 initial_option 不在 options 里");
      if (tag === "multi_select_static" && value.initial_options !== undefined && (!Array.isArray(value.initial_options) || value.initial_options.some((option) => typeof option !== "string" || !values.has(option)))) return failure(path, "的 initial_options 不在 options 里");
      if (value.required !== undefined && typeof value.required !== "boolean") return typeFailure(path, "required");
      if (tag === "select_static" && value.display !== undefined && value.display !== "dropdown" && value.display !== "chips") return typeFailure(path, "display");
      return value as CardElement;
    }
    if (tag === "overflow") {
      const optionsError = validateOptions(value.options, path);
      if (optionsError) return optionsError;
      if (value.label !== undefined) {
        const error = requireText(value, "label", path);
        if (error) return error;
      }
      return value as CardElement;
    }
    for (const field of ["label"] as const) if (value[field] !== undefined) {
      const error = requireText(value, field, path);
      if (error) return error;
    }
    if (value.required !== undefined && typeof value.required !== "boolean") return typeFailure(path, "required");
    return value as CardElement;
  }
  return value as CardElement;
}

function validateChildren(value: unknown, path: string, context: ValidationContext, formName?: string): { ok: true; elements: CardElement[] } | Extract<CardValidationResult, { ok: false }> {
  if (!Array.isArray(value)) return typeFailure(path, "elements");
  const elements: CardElement[] = [];
  for (const [index, child] of value.entries()) {
    const result = validateElement(child, `${path}里的第 ${index + 1} 个组件`, context, formName);
    if (result && typeof result === "object" && "ok" in result) {
      if (!result.ok) return result;
    } else if (result) {
      elements.push(result);
    }
  }
  return { ok: true, elements };
}

function interactive(value: CardElement): boolean {
  if (isCardField(value) || value.tag === "button") return true;
  if ((value.tag === "interactive_container" || value.tag === "item") && value.behaviors?.length) return true;
  return cardElementChildren(value).some(interactive);
}

export function cardInteractive(card: Card): boolean {
  return card.body.elements.some(interactive);
}

export function cardTitle(card: Card): string {
  return card.header ? headerText(card.header.title) : "";
}

export function cardSummary(card: Card): string {
  return card.config?.summary ? headerText(card.config.summary.content) : "";
}

export function validateCard(input: unknown, options: { mode?: CardValidationMode } = {}): CardValidationResult {
  if (!isObject(input)) return failure("卡片", "必须是对象");
  if (input.schema !== undefined && input.schema !== "2.0") return failure("卡片", "的 schema 只能是「2.0」");
  let serialized: string, size=0;
  try { serialized = JSON.stringify(input, (key, value) => {
    size+=key.length+(typeof value==='string'?value.length:1);
    if(size>MAX_CARD_BYTES)throw new RangeError();
    if ((typeof value === "number" && !Number.isFinite(value)) || typeof value === "function" || typeof value === "symbol") throw new TypeError();
    return value;
  }); }
  catch(e) { return failure("卡片",e instanceof RangeError?"不能超过 100 KB":"不是有效的 JSON"); }
  if (utf8ByteLength(serialized) > MAX_CARD_BYTES) return failure("卡片", "不能超过 100 KB");
  if (!isObject(input.body)) return failure("卡片", "缺 body");
  const headerError = validateHeader(input.header);
  if (headerError) return headerError;
  if (Array.isArray(input.body.elements)) {
    const error = checkExtensions(input.body.elements, options.mode === "plugin");
    if (error) return failure(error.path, error.code === "limit_exceeded" ? "超过 200 个组件或深度上限" : ` ${error.code}`);
  }
  const context: ValidationContext = { mode: options.mode ?? "assistant", seenElementIds: new Set(), elementCount: 0, unsupportedCount: 0, assistantPassword: false, formNames: new Map() };
  const children = validateChildren(input.body.elements, "卡片 body", context);
  if (!children.ok) return children;
  if ((options.mode ?? "assistant") === "assistant" && context.assistantPassword) {
    return failure("卡片", "不能有 input_type 为 password 的输入框：密码这类值要交给插件的卡片，不经过你。");
  }
  const card = { ...input, body: { ...input.body, elements: children.elements } } as Card;
  const plan=compileCard(card);
  const error=plan.diagnostics.find(d=>d.code!=='cycle');
  if(error || plan.invalid) return failure(error?.path??'body',error?.code??'invalid_card');
  const value: ValidatedCard = {
    card,
    title: cardTitle(card),
    interactive: cardInteractive(card),
    componentCount: context.elementCount,
    unsupportedCount: context.unsupportedCount,
  };
  return { ok: true, value };
}

export function cardComponentSummary(card: Card): string {
  const elements = card.body.elements;
  const forms = elements.filter((element) => element.tag === "form").length;
  const tables = elements.filter((element) => element.tag === "table").reduce((count, element) => count + element.rows.length, 0);
  if (forms) return `表单 ${forms} 项`;
  if (tables) return `表格 ${tables} 行`;
  return `组件 ${elements.length} 个`;
}

export function cardHistoryLine(card: Card): string {
  return `（卡片「${cardTitle(card) || "未命名卡片"}」：${cardSummary(card) || cardComponentSummary(card)}）`;
}

function buttonOpenUrl(button: CardButton): boolean {
  return Array.isArray(button.behaviors) && button.behaviors.some((behavior) => behavior.type === "open_url");
}

function buttonActionName(button: CardButton): string | undefined {
  if (!Array.isArray(button.behaviors)) return undefined;
  const cb = button.behaviors.find((behavior) => behavior.type === "callback" && behavior.value && typeof behavior.value === "object");
  if (!cb || cb.type !== "callback" || !cb.value) return undefined;
  return typeof cb.value.action === "string" && cb.value.action.trim() ? cb.value.action.trim() : undefined;
}

/**
 * 建记录时为卡片里的每个可交互按钮和快捷提问选项分配稳定动作标识，并记录所属条目标题。
 * 返回带 action_id 的新卡片副本和对应的动作清单（不修改传入对象）。
 */
function assignActions(card: Card, replay: boolean): { card: Card; actions: CardActionDescriptor[] } {
  const actions: CardActionDescriptor[] = [];
  const quickChoice = cardIsQuickChoice(card);
  let seq = 0;
  const nextId = (existing?: string): string => {
    seq += 1;
    return typeof existing === "string" && existing.trim() ? existing.trim() : `act-${seq}`;
  };

  const assignButton = (button: CardButton, itemTitle?: string): CardButton => {
    if (cardButtonAction(button).kind !== "action") {
      if (replay && !buttonOpenUrl(button)) seq++;
      const { action_id, ...rest } = button;
      return rest;
    }
    const id = nextId(button.action_id);
    const label = textContent(button.text) || "按钮";
    const actionName = buttonActionName(button);
    actions.push({
      id,
      kind: "button",
      label,
      ...(actionName ? { actionName } : {}),
      ...(itemTitle ? { itemTitle } : {}),
      ...(button.form_action_type === "submit" ? { submit: true } : {}),
      ...(typeof button.element_id === "string" && button.element_id ? { elementId: button.element_id } : {}),
    });
    return { ...button, action_id: id };
  };

  const assignQuickChoice = (element: CardSelectStatic): CardSelectStatic => {
    const fieldName = typeof element.name === "string" ? element.name : undefined;
    const options = element.options.map((option) => {
      const id = nextId(option.action_id);
      const label = textContent(option.text) || option.value;
      actions.push({
        id,
        kind: "choice",
        label,
        ...(fieldName ? { fieldName } : {}),
        optionValue: option.value,
      });
      return { ...option, action_id: id };
    });
    if (element.allow_custom) {
      const customId = nextId(element.custom_action_id);
      actions.push({
        id: customId,
        kind: "choice",
        label: "自己写",
        ...(fieldName ? { fieldName } : {}),
        optionValue: CUSTOM_OPTION_VALUE,
      });
      return { ...element, options, custom_action_id: customId };
    }
    return { ...element, options };
  };

  const walk = (elements: CardElement[]): CardElement[] => elements.map((element) => {
    if (element.tag === "button") return assignButton(element);
    if (element.tag === "carousel") return { ...element, slides: element.slides.map(slide => slide.button
      ? { ...slide, button: assignButton(slide.button, textContent(slide.title).trim()) } : slide) };
    if ((element.tag === "item" || element.tag === "callout") && element.button) {
      const title = textContent(element.title).trim() || undefined;
      return { ...element, button: assignButton(element.button, title) };
    }
    if (element.tag === "select_static" && quickChoice) {
      return assignQuickChoice(element);
    }
    if (element.tag === "form" || element.tag === "collapsible_panel" || element.tag === "interactive_container") {
      return { ...element, elements: walk(element.elements) };
    }
    if (element.tag === "column_set") {
      return { ...element, columns: element.columns.map((column) => ({ ...column, elements: walk(column.elements) })) };
    }
    return element;
  });

  const nextCard: Card = {
    ...card,
    body: { ...card.body, elements: walk(card.body.elements) },
  };
  return { card: nextCard, actions };
}

export function prepareCardActions(card: Card) {
  return assignActions(card, false);
}

/** 从现有卡片结构推导动作清单（用于没有保存 actions 的旧记录）。 */
export function describeCardActions(card: Card): CardActionDescriptor[] {
  return assignActions(card, true).actions;
}
