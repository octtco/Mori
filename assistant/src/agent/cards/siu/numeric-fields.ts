type NumericField = { tag: "slider" | "rating" | "input"; required?: boolean; min?: number; max?: number; step?: number };
export type NumericFieldError = "required" | "number" | "range" | "step";

/** Round-trip through a fixed decimal representation to reject hidden precision. */
export function decimal(value: unknown, places = 6): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e9 && Number(value.toFixed(places)) === value;
}
export function parseDecimal(raw?: string): number | undefined {
  if (!raw || !/^[+-]?\d+(?:\.\d{1,6})?$/.test(raw)) return;
  const n = Number(raw);
  return decimal(n) ? n : undefined;
}

// All range arithmetic happens on integer ticks. Only the two endpoints of
// the UI adapter convert between ticks and business values.
export function sliderScale({ min = 0, max = 100, step = 1 }: Pick<NumericField, "min" | "max" | "step">) {
  const config = [min, max, step];
  if (!config.every(n => decimal(n)) || min >= max || step <= 0) return;
  const precision = Math.max(...config.map(n => (String(n).split(".")[1] ?? "").length));
  const scale = 10 ** precision;
  const lo = Math.round(min * scale);
  const hi = Math.round(max * scale);
  const stride = Math.round(step * scale);
  const steps = (hi - lo) / stride;
  if (!Number.isSafeInteger(steps) || steps < 1 || steps > 10000) return;
  return {
    min, max, steps, precision,
    value: (index: number) => (lo + index * stride) / scale,
    index: (value: number) => (Math.round(value * scale) - lo) / stride,
  };
}

export function checkNumericFieldValue(field: NumericField, value: unknown, { strict }: { strict: boolean }): NumericFieldError | undefined {
  if (value === "" && field.tag !== "slider") return strict && field.required ? "required" : undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) return "number";
  if (field.tag === "rating") return value < 1 || value > 5 ? "range" : Number.isInteger(value) ? undefined : "step";
  if (field.tag === "input") return value < (field.min ?? -Infinity) || value > (field.max ?? Infinity) ? "range" : undefined;
  const scale = sliderScale(field);
  if (!scale || value < scale.min || value > scale.max) return "range";
  const index = scale.index(value);
  return Number.isInteger(index) && scale.value(index) === value ? undefined : "step";
}
