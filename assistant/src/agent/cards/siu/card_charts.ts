import type { CardBarItem, CardShareItem, CardText, CardTrendSeries, CardTrendStyle } from "./types.ts";

/** 卡片里的文本（字符串或 { content }）取成普通字符串。 */
export const textOf = (value: CardText | undefined): string => (typeof value === "string" ? value : value?.content ?? "");

const SHARE_VALUE_RE = /^([+-]?\d[\d,]*(?:\.\d+)?)\s*(%)?$/;
/** 占比组件最多单独展示的项数：超过时前 7 项照常画，后面的合成「其他」。 */
export const SHARE_MAX_VISIBLE = 8;

/** 解析占比项的数值：支持整数、小数、千分位逗号和末尾 %；负数或非数字返回 null。 */
export function parseShareNumber(raw: string | undefined): { num: number; raw: string; percent: boolean } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const m = trimmed.match(SHARE_VALUE_RE);
  if (!m) return null;
  const num = Number(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(num)) return null;
  return { num, raw: trimmed, percent: Boolean(m[2]) };
}

/** 按最大余数法算整数百分比，保证合计 100%；原值 > 0 但四舍五入为 0 的项，显示层另标 `<1%`。 */
export function computeSharePercentages(values: number[]): number[] {
  const total = values.reduce((sum, v) => sum + (v > 0 ? v : 0), 0);
  if (total <= 0) return values.map(() => 0);
  const exact = values.map((v) => (v > 0 ? (v / total) * 100 : 0));
  const floors = exact.map((x) => Math.floor(x));
  let remainder = 100 - floors.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, idx) => ({ idx, frac: Math.round((x - floors[idx]!) * 1e9), val: values[idx]! }))
    .filter((entry) => entry.val > 0)
    .sort((a, b) => b.frac - a.frac || b.val - a.val || a.idx - b.idx);
  for (let k = 0; k < order.length && remainder > 0; k += 1) {
    floors[order[k]!.idx]! += 1;
    remainder -= 1;
  }
  return floors;
}

/** 格式化百分比文字：非零极小项显示 `<1%`，避免把真实占比画成 `0%`。 */
export function formatSharePercent(pct: number, value: number): string {
  if (value > 0 && pct === 0) return "<1%";
  return `${pct}%`;
}

/** 格式化数字（去掉浮点尾噪，按千分位排版）。 */
export function formatShareNumber(value: number): string {
  const clean = Number(value.toFixed(6));
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(clean);
}

/** 格式化占比项的数值：照模型写的原样显示，不重复拼单位。 */
export function formatShareValue(item: { value: number; raw_value?: string }, unit?: string): string {
  const base = item.raw_value?.trim() || formatShareNumber(item.value);
  const u = unit?.trim();
  if (!u) return base;
  if (base.endsWith(u)) return base;
  if (u === "%" || u === "‰" || u.startsWith("°")) return `${base}${u}`;
  return `${base} ${u}`;
}

export interface ShareDisplayItem {
  label: string;
  value: number;
  raw_value?: string;
  note?: string;
  pct: number;
  pctText: string;
  valueText: string;
  /** 是否为超过 8 项后合并出来的「其他」 */
  merged?: boolean;
  /** 合并了多少项 */
  mergedCount?: number;
}

/** 解析一个数值写法：数字可带千分位、正负号，后面可跟 % 或单位；取数字部分，原文留着照原样显示。 */
export function parseNumericToken(raw: string | undefined): { num: number; raw: string; suffix: string } | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const m = trimmed.match(/^([+-]?\d[\d,]*(?:\.\d+)?)\s*(.*)$/);
  if (!m) return null;
  const num = Number(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(num)) return null;
  return { num, raw: trimmed, suffix: (m[2] ?? "").trim() };
}

export interface TrendPointDisplay {
  label: string;
  value: number | null;
  raw_value?: string;
  valueText: string;
}

export interface TrendSeriesDisplay {
  label?: string;
  points: TrendPointDisplay[];
}

/** 把多条线的标签按原有先后合并成一条横轴，不打乱任何一条线里的顺序。 */
export function mergeTrendLabels(sequences: string[][]): string[] {
  const axis: string[] = [];
  for (const seq of sequences) {
    for (let i = 0; i < seq.length; i += 1) {
      const label = seq[i]!;
      if (axis.includes(label)) continue;
      let insertAt = -1;
      for (let j = i + 1; j < seq.length; j += 1) {
        const pos = axis.indexOf(seq[j]!);
        if (pos !== -1) { insertAt = pos; break; }
      }
      if (insertAt === -1) axis.push(label);
      else axis.splice(insertAt, 0, label);
    }
  }
  return axis;
}

/** 供渲染使用：把趋势的点整理成显示文本，多条线按标签对齐（缺测保留 null），数值照模型写的原样拼上单位。 */
export function prepareTrendSeries(series: CardTrendSeries[], unit?: string): TrendSeriesDisplay[] {
  const raw: TrendSeriesDisplay[] = series.map((item) => ({
    ...(item.label ? { label: textOf(item.label) } : {}),
    points: item.points.map((point) => ({
      label: textOf(point.label),
      value: point.value === null ? null : point.value,
      ...(point.raw_value ? { raw_value: point.raw_value } : {}),
      valueText: point.value === null ? "—" : formatShareValue({ value: point.value, raw_value: point.raw_value }, unit),
    })),
  }));
  if (raw.length <= 1) return raw;
  const firstLabels = raw[0]!.points.map((p) => p.label);
  const alreadyAligned = raw.every(
    (item) => item.points.length === firstLabels.length && item.points.every((p, idx) => p.label === firstLabels[idx]),
  );
  if (alreadyAligned) return raw;
  const axis = mergeTrendLabels(raw.map((item) => item.points.map((p) => p.label)));
  return raw.map((item) => {
    const byLabel = new Map<string, TrendPointDisplay>();
    for (const pt of item.points) byLabel.set(pt.label, pt);
    return {
      ...(item.label ? { label: item.label } : {}),
      points: axis.map((label) => byLabel.get(label) ?? { label, value: null, valueText: "—" }),
    };
  });
}

/** 趋势图的纵轴范围：折线按数据的最小最大值上下留一点空；柱状模式的上下界一定包含 0（全负、混合、全零都在图里）。 */
export function trendDomain(
  series: Array<{ points: Array<{ value: number | null }> }>,
  style: CardTrendStyle = "line",
): { min: number; max: number } {
  const values = series
    .flatMap((item) => item.points.map((point) => point.value))
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (!values.length) return { min: 0, max: 1 };
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (min === 0 && max === 0) return { min: 0, max: 1 };
  if (style === "bar") return { min: Math.min(0, min), max: Math.max(0, max) };
  const pad = min === max ? Math.abs(min) * 0.1 || 1 : (max - min) * 0.12;
  // 单侧数据（包括以零为端点的曲线）的留白不跨越零点。
  return {
    min: min >= 0 ? Math.max(0, min - pad) : min - pad,
    max: max <= 0 ? Math.min(0, max + pad) : max + pad,
  };
}

/** 把刻度取成 1、2、5 乘 10 的幂这样的整数步长，上下各扩到这个步长的整数倍。 */
export function tidyTrendDomain(domain: { min: number; max: number }): { min: number; max: number } {
  const span = domain.max - domain.min;
  if (!(span > 0)) return domain;
  const rough = span / 4;
  const exp = Math.floor(Math.log10(rough));
  const base = rough / 10 ** exp;
  const step = (base <= 1 ? 1 : base <= 2 ? 2 : base <= 5 ? 5 : 10) * 10 ** exp;
  return { min: Math.floor(domain.min / step) * step || 0, max: Math.ceil(domain.max / step) * step || 0 };
}

/** 横轴标签最多显示几个：点太多时隔几个显示一个，第一个和最后一个总是显示。 */
export function trendLabelIndices(count: number, maxLabels = 6): number[] {
  if (count <= 0) return [];
  if (count <= maxLabels) return Array.from({ length: count }, (_, idx) => idx);
  const out = [0];
  const stride = Math.ceil((count - 1) / (maxLabels - 1));
  for (let idx = stride; idx < count - 1; idx += stride) out.push(idx);
  out.push(count - 1);
  return out;
}

/** 横轴标签（也是柱子）在绘图区里的横向位置，px：折线对着点，柱子对着柱子中心。 */
export function trendXPositions(count: number, plotWidth: number, style: CardTrendStyle, gap = 2): number[] {
  if (count <= 0) return [];
  if (style !== "bar") return Array.from({ length: count }, (_, index) => (count > 1 ? (index / (count - 1)) * plotWidth : plotWidth / 2));
  // 柱子是等宽槽位排的（槽位之间留 gap），每个标签对着自己那个槽位的中心
  const slot = Math.max(1, (plotWidth - (count - 1) * gap) / count);
  return Array.from({ length: count }, (_, index) => index * (slot + gap) + slot / 2);
}

export interface BarDisplayItem {
  label: string;
  value: number;
  raw_value?: string;
  note?: string;
  valueText: string;
  /** 条形从零轴到数值端占整条轨道的比例（0..1） */
  ratio: number;
  /** 条形起点在轨道上的位置（0..1）；负数的条从零轴往左 */
  start: number;
}

/**
 * 供渲染使用：横向条形的长度按绝对值最大的那一项算满格，零轴按正负两侧的比例放。
 * 负数从零轴往左画；全是 0 时 span 为 0，调用方退回条目列表。
 */
export function prepareBarItems(items: CardBarItem[], unit?: string, sort?: "asc" | "desc"): { display: BarDisplayItem[]; span: number; zeroAt: number } {
  const ordered = sort
    ? [...items].sort((a, b) => (sort === "asc" ? a.value - b.value : b.value - a.value))
    : items;
  const posMax = Math.max(0, ...ordered.map((item) => item.value));
  const negAbs = Math.max(0, ...ordered.map((item) => -item.value));
  const span = posMax + negAbs;
  // 零轴在轨道上的位置：负数占左边，正数占右边
  const zeroAt = span > 0 ? negAbs / span : 0;
  const display = ordered.map((item) => {
    const ratio = span > 0 ? Math.abs(item.value) / span : 0;
    return {
      label: textOf(item.label),
      value: item.value,
      ...(item.raw_value ? { raw_value: item.raw_value } : {}),
      ...(item.note ? { note: textOf(item.note) } : {}),
      valueText: formatShareValue(item, unit),
      ratio,
      start: item.value >= 0 ? zeroAt : zeroAt - ratio,
    };
  });
  return { display, span, zeroAt };
}

/** 供渲染使用：超过 SHARE_MAX_VISIBLE（8）项时前 7 项照常，剩余项合成「其他」，再算百分比。 */
export function prepareShareItems(
  items: CardShareItem[],
  unit: string | undefined,
  otherLabel: string,
): { display: ShareDisplayItem[]; total: number; totalText: string } {
  const u = unit?.trim();
  const total = items.reduce((sum, item) => sum + (item.value > 0 ? item.value : 0), 0);
  const allPercentRaw = items.length > 0 && items.every((item) => item.raw_value?.trim().endsWith("%"));
  // 环形中间的总数也带上单位（写了 unit 的话），和图例里的数一致，不用看图例才知道是什么单位
  const totalText = u === "%" || (!u && allPercentRaw)
    ? `${formatShareNumber(total)}%`
    : u ? `${formatShareNumber(total)} ${u}` : formatShareNumber(total);

  let grouped: Array<{ label: string; value: number; raw_value?: string; note?: string; merged?: boolean; mergedCount?: number }>;
  if (items.length > SHARE_MAX_VISIBLE) {
    const head = items.slice(0, SHARE_MAX_VISIBLE - 1).map((item) => ({
      label: textOf(item.label),
      value: item.value,
      raw_value: item.raw_value,
      note: item.note ? textOf(item.note) : undefined,
    }));
    const tail = items.slice(SHARE_MAX_VISIBLE - 1);
    const tailSum = tail.reduce((sum, item) => sum + (item.value > 0 ? item.value : 0), 0);
    grouped = [
      ...head,
      {
        label: otherLabel,
        value: tailSum,
        raw_value: allPercentRaw ? `${formatShareNumber(tailSum)}%` : formatShareNumber(tailSum),
        merged: true,
        mergedCount: tail.length,
      },
    ];
  } else {
    grouped = items.map((item) => ({
      label: textOf(item.label),
      value: item.value,
      raw_value: item.raw_value,
      note: item.note ? textOf(item.note) : undefined,
    }));
  }

  const pcts = computeSharePercentages(grouped.map((g) => g.value));
  const display: ShareDisplayItem[] = grouped.map((g, idx) => ({
    ...g,
    pct: pcts[idx]!,
    pctText: formatSharePercent(pcts[idx]!, g.value),
    valueText: formatShareValue(g, u),
  }));
  return { display, total, totalText };
}
