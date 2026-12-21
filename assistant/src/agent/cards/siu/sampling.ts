import { LIMIT, type FormulaScopeEntry, type FormulaEvalOk } from "./expression.ts";
import { checkNumericFieldValue, sliderScale } from "./numeric-fields.ts";
import type { CardElement } from "./types.ts";
export const rows = Symbol("samples");
export type Sample = { x: number; label: string; current: boolean; values: (number | null)[] };
type Env = Map<string, FormulaScopeEntry>;
export function sample(
  nodes: CardElement[],
  slots: Map<number, number[]>,
  scope: Env,
  calculate: (env: Env, slots: number[]) => void,
  run: (slot: number, env: Env) => FormulaEvalOk | undefined,
  hidden: readonly string[],
) {
  let left = 300;
  const charts = nodes.flatMap((e, i) => {
    if (e.tag !== "trend" || !e.formula_series || !e.x_field) return [];
    const { x_field: key, x_from: a, x_to: b } = e;
    if (hidden.includes(key)) return [];
    if (typeof a !== "number" || typeof b !== "number" || Math.abs(a) > 1e9 || Math.abs(b) > 1e9 || a >= b) return [];
    const field = nodes.find((f) => "name" in f && f.name === key);
    if (
      !field ||
      !(field.tag === "slider" || field.tag === "rating" || field.tag === "input") ||
      [a, b].some((v) => checkNumericFieldValue(field, v, { strict: true }))
    )
      return [];
    const scale =
      field.tag === "slider" ? sliderScale(field) : field.tag === "rating" ? sliderScale({ min: 1, max: 5 }) : undefined;
    const value = scope.get(key),
      current =
        value?.status === "value" && typeof value.value === "number" && value.value >= a && value.value <= b
          ? value.value
          : undefined;
    const width = e.formula_series.length,
      max = Math.min(e.x_points ?? 40, scale ? scale.index(b) - scale.index(a) + 1 : Infinity);
    left -= (current !== undefined && current !== a && current !== b ? 3 : 2) * width;
    return [{ e, i, a, b, key, scale, current, width, max, count: 2 }];
  });
  if (left < 0) throw LIMIT;
  for (let more = true; more; ) {
    more = false;
    for (const chart of charts)
      if (chart.count < chart.max && left >= chart.width) {
        chart.count++;
        left -= chart.width;
        more = true;
      }
  }
  for (const { e, i, a, b, key, scale, current, count } of charts) {
    const xValues = new Set([a, b]);
    for (let j = 1; j < count - 1; j++) {
      const t = j / (count - 1);
      xValues.add(scale ? scale.value(Math.round(scale.index(a) + (scale.index(b) - scale.index(a)) * t)) : a + (b - a) * t);
    }
    if (current !== undefined) xValues.add(current);
    const series = slots.get(i) ?? [];
    const table: Sample[] = [...xValues]
      .sort((x, y) => x - y)
      .map((x) => {
        const env = new Map(scope);
        env.set(key, { status: "value", value: x });
        calculate(env, series);
        const values = series.map((slot) => {
          const v = run(slot, env)?.value;
          return typeof v === "number" ? v : null;
        });
        return { x, label: x.toLocaleString("en-US", { maximumSignificantDigits: 16 }), current: x === current, values };
      });
    Object.assign(e, { [rows]: table });
    e.series = e.formula_series!.map(({ label }, k) => ({
      label,
      points: table.map((r) => ({ label: r.label, value: r.values[k] ?? null })),
    }));
  }
}

export function niceTrendTicks(from: number, to: number, maxTicks = 6): number[] {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
  if (from === to) return [from];
  const lo = Math.min(from, to),
    hi = Math.max(from, to),
    span = hi - lo;
  const target = Math.min(12, Math.max(2, Math.floor(maxTicks)));
  const unit = 10 ** Math.floor(Math.log10(span / (target - 1)));
  for (const m of [1, 2, 5, 10, 20, 50]) {
    const step = m * unit,
      start = Math.ceil(lo / step),
      end = Math.floor(hi / step);
    if (!Number.isFinite(step) || step <= 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) break;
    if (end - start >= target) continue;
    const ticks = [lo];
    for (let i = 0; i < 12 && start + i <= end; i++) {
      const x = Number(((start + i) * step).toPrecision(13));
      if (!Number.isFinite(x)) return [from, to];
      if (x > ticks.at(-1)! && x < hi) ticks.push(x);
    }
    ticks.push(hi);
    if (ticks.length <= target) return from < to ? ticks : ticks.reverse();
  }
  return [from, to];
}
