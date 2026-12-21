import { sample } from "./sampling.ts";
import { flattenCard, isCardField, type CardField } from "./card-tree.ts";
import { checkNumericFieldValue } from "./numeric-fields.ts";
import {
  charge,
  evaluateAst,
  formatFormulaValue,
  isValidFormulaIdentifier,
  LIMIT,
  parseFormula,
  toTruthy,
  type FormulaParseResult,
  type FormulaScopeEntry,
  type FormulaEvalOk,
} from "./expression.ts";
import { fragments, type FragmentToken } from "./fragments.ts";
import type { Card, CardElement } from "./types.ts";
import { checkExtensions, MAX_CARD_BYTES } from "./semantic.ts";

export interface Policy {
  formulas?: boolean;
  hiddenExtraFieldKeys?: readonly string[];
}
type Expr = Extract<FormulaParseResult, { ok: true }>;
type Diagnostic = { path: string; code: string };
type Path = (string | number)[];
type Property = { path: Path; tokens?: FragmentToken[]; slot?: number };
type Calculation = { name: string; slot: number; cycle?: boolean };
export interface Plan {
  readonly card: Card;
  readonly enabled: boolean;
  readonly invalid: boolean;
  readonly hidden: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly slots: readonly (Expr | undefined)[];
  readonly properties: readonly Property[];
  readonly order: readonly Calculation[];
}
export interface Snapshot {
  readonly card: Card;
  readonly diagnostics: readonly Diagnostic[];
  readonly enabled: boolean;
}
export const richText = Symbol("fragments");
export const unavailable = Symbol("unavailable");
export const visible = Symbol("visible");
function freeze<T>(obj: T): T {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const k of Reflect.ownKeys(obj)) freeze(Reflect.get(obj, k));
  }
  return obj;
}
const rawText = (v: any): string => (typeof v === "string" ? v : typeof v?.content === "string" ? v.content : "");
const encoder = new TextEncoder();
export function compileCard(input: Card, policy: Policy = {}, skeleton = false): Plan {
  const diagnostics: Diagnostic[] = [],
    properties: Property[] = [],
    slots: (Expr | undefined)[] = [],
    order: Calculation[] = [];
  const hidden = [...(policy.hiddenExtraFieldKeys ?? [])];
  const fallback = (code: string) =>
    freeze({
      card: { body: { elements: [{ tag: "div", text: "…" }] } },
      enabled: false,
      invalid: true,
      diagnostics: [{ code, path: "body" }],
      slots: [],
      properties: [],
      order: [],
      hidden,
    } as Plan);
  let card: Card,
    nodes: CardElement[],
    password = false;
  try {
    let chars = 0;
    const json = JSON.stringify(input, (k, v) => {
      if (k === "input_type" && v === "password") password = true;
      chars += k.length + (typeof v === "string" ? v.length : 1);
      if (chars > MAX_CARD_BYTES || (typeof v === "number" && !Number.isFinite(v))) throw LIMIT;
      return v;
    });
    if (encoder.encode(json).length > MAX_CARD_BYTES) return fallback("limit_exceeded");
    card = JSON.parse(json);
    const problem = checkExtensions(card.body.elements, false, skeleton || undefined);
    if (problem) {
      if (problem.code !== "invalid_url") return fallback(problem.code);
      // Preserve legacy invalid-link fallbacks only after checking the rest of the tree.
      const safe = JSON.parse(json, (key, v) =>
        key === "cover" || key === "src" || key === "default_url" ? "https://invalid.test/" : v,
      );
      if (checkExtensions(safe.body.elements)) return fallback(problem.code);
      password = true;
    }
    nodes = flattenCard(card.body.elements);
  } catch {
    return fallback("invalid_card");
  }
  let enabled = !skeleton && policy.formulas !== false && card.config?.formulas !== false && !password,
    invalid = false;
  const names = new Set<string>(),
    cache = new Map<string, Expr>(),
    defs = new Map<string, Calculation>();
  let cacheBytes = 0,
    limited = false,
    cacheFull = false;
  for (const node of nodes)
    if ((isCardField(node) || node.tag === "calc") && node.name && isValidFormulaIdentifier(node.name)) names.add(node.name);
  function report(path: Path, code: string) {
    if (diagnostics.length < 10) diagnostics.push({ code, path: path.join(".") });
  }
  function expression(src: string, path: Path, ordinary = false) {
    if (!enabled || limited || (ordinary && !names.size)) return;
    const parsed = cache.get(src) ?? parseFormula(src);
    if (!parsed.ok || !parsed.refs.every((n) => names.has(n))) {
      if (ordinary) return;
      report(path, parsed.ok ? "unknown_reference" : parsed.code);
    } else {
      if (ordinary && !parsed.refs.length) return;
      if (!cacheFull && !cache.has(src) && cache.size < 200) {
        const bytes = encoder.encode(src).length;
        if (cacheBytes + bytes <= 65536) {
          cache.set(src, parsed);
          cacheBytes += bytes;
        } else cacheFull = true;
      }
    }
    if (slots.length >= 200) {
      limited = true;
      return;
    }
    return slots.push(parsed.ok ? parsed : undefined) - 1;
  }
  function text(value: unknown, path: Path, rich = false, protectedText = false) {
    const source = rawText(value);
    if (!source) return;
    const tokens = fragments(source);
    let used = false;
    for (const token of tokens) {
      if (token.kind === "candidate") {
        if (protectedText) {
          const f = parseFormula(token.text);
          if (f.ok && f.refs.length && f.refs.every((n) => names.has(n))) {
            invalid = true;
            report(path, "dynamic_action");
          }
        } else {
          token.slot = expression(token.text, path, true);
          if (token.slot !== undefined) used = true;
        }
      }
      if (token.kind === "badge" && rich) {
        const inner = fragments(token.text);
        for (const part of inner) if (part.kind === "candidate") part.slot = expression(part.text, path, true);
        token.children = inner;
        used = true;
      }
      if (!protectedText && token.url?.includes("{")) text(token.url.replace(/^https?:\/\//, ""), path, false, true);
    }
    if (!protectedText && (used || (rich && tokens.some((t) => t.kind === "image")))) properties.push({ path, tokens });
  }
  function property(obj: any, key: string, path: Path) {
    const at = [...path, key];
    if (typeof obj[key] === "string") properties.push({ path: at, slot: expression(obj[key], at) });
  }
  function protect(value: any, path: Path) {
    if (typeof value === "string") text(value.replace(/^https?:\/\//, ""), path, false, true);
    else if (value && typeof value === "object") for (const v of Object.values(value)) protect(v, path);
  }
  nodes.forEach((node, i) => {
    const e: any = node;
    if (isCardField(node) || node.tag === "button") {
      const { default_value, initial_option, initial_options, ...controls } = e;
      protect(controls, [i]);
    }
    if (node.tag === "carousel") node.slides.forEach((slide, j) => protect(slide.cover, [i, "slides", j, "cover"]));
    if (node.tag === "form") protect(node.name, [i, "name"]);
    for (const key of ["behaviors", "src", "thumb", "hint"]) protect(e[key], [i, key]);
    if (node.tag === "calc") {
      const slot = expression(node.value, [i, "value"]);
      if (slot !== undefined) defs.set(node.name, { name: node.name, slot });
    }
    if (node.tag === "when") property(e, "test", [i]);
    const keys: Record<string, string[]> = {
      markdown: ["content"],
      div: ["text"],
      callout: ["content"],
      badge: ["text"],
      stat: ["label", "value", "unit", "note"],
      item: ["description", "value", "value_sub"],
      progress: ["unit"],
      trend: ["unit"],
      bars: ["unit"],
      share: ["unit"],
      range_bars: ["unit"],
    };
    for (const key of keys[e.tag] ?? [])
      text(e[key], [i, key], ["markdown", "callout"].includes(e.tag) || key === "description");
    if (e.badge) {
      text(e.badge.text, [i, "badge", "text"]);
      property(e.badge, "tone_formula", [i, "badge"]);
    }
    if (node.tag === "stat" || node.tag === "badge") property(e, "tone_formula", [i]);
    if (node.tag === "progress") for (const key of ["current_formula", "total_formula"]) property(e, key, [i]);
    if (node.tag === "share" || node.tag === "bars" || node.tag === "range_bars")
      node.items.forEach((v, j) => {
        text(v.note, [i, "items", j, "note"]);
        if (node.tag !== "range_bars") property(v, "value_formula", [i, "items", j]);
      });
    if (node.tag === "timeline") node.events.forEach((event, j) => text(event.note, [i, "events", j, "note"]));
    if (node.tag === "trend") {
      property(e, "x_from", [i]);
      property(e, "x_to", [i]);
      node.formula_series?.forEach((v, j) => property(v, "value", [i, "formula_series", j]));
      node.series.forEach((s, j) => s.points.forEach((v, k) => property(v, "value_formula", [i, "series", j, "points", k])));
    }
    if (node.tag === "table") node.columns.forEach((c, j) => text(c.display_name, [i, "columns", j, "display_name"]));
    if (node.tag === "table")
      node.rows.forEach((row, j) =>
        Object.entries(row).forEach(([k, v]: [string, any]) => {
          const p = [i, "rows", j, k];
          if (v?.tag === "badge") {
            text(v.text, [...p, "text"]);
            property(v, "tone_formula", p);
          } else if (v?.tag === "text_with_badges" && Array.isArray(v.parts))
            v.parts.forEach((part: any, l: number) => {
              text(part?.text ?? part, [...p, "parts", l, ...(part?.tag ? ["text"] : [])]);
              if (part?.tag === "badge") property(part, "tone_formula", [...p, "parts", l]);
            });
          else text(v, p);
        }),
      );
  });
  const stack: string[] = [],
    done = new Set<string>();
  function visit(name: string) {
    const def = defs.get(name);
    if (!def || done.has(name)) return;
    const offset = stack.indexOf(name);
    if (offset >= 0) {
      for (const n of stack.slice(offset)) defs.get(n)!.cycle = true;
      report([def.slot], "cycle");
      return;
    }
    stack.push(name);
    slots[def.slot]?.refs.forEach(visit);
    stack.pop();
    done.add(name);
    order.push(def);
  }
  defs.forEach((_, name) => visit(name));
  if (limited) {
    enabled = false;
    diagnostics.splice(0, 10, { path: "body", code: "limit_exceeded" });
  }
  return freeze({ card, enabled, invalid, hidden, diagnostics, slots, properties, order });
}

export function validFieldValue(field: CardField, v: unknown): boolean {
  switch (field.tag) {
    case "slider":
    case "rating":
      return !checkNumericFieldValue(field, v, { strict: false });
    case "input":
      return field.input_type === "number"
        ? !checkNumericFieldValue(field, v, { strict: false })
        : field.input_type !== "password" &&
            typeof v === "string" &&
            v.length <= (field.max_length ?? Infinity) &&
            (!v || v.length >= (field.min_length ?? 0));
    case "checker":
      return typeof v === "boolean";
    case "select_static":
    case "overflow":
      return typeof v === "string" && (v === "" || field.options.some((o) => o.value === v));
    case "multi_select_static":
      return (
        Array.isArray(v) &&
        v.length <= field.options.length &&
        new Set(v).size === v.length &&
        v.every((x) => field.options.some((o) => o.value === x))
      );
    default: {
      if (typeof v !== "string") return false;
      if (!v) return true;
      if (field.tag === "picker_datetime" && !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(v)) return false;
      const [date = "", time = ""] = field.tag === "picker_time" ? ["", v] : v.split(/[T ]/);
      return (
        (field.tag === "picker_time" ||
          (/^\d{4}-\d\d-\d\d$/.test(date) &&
            Number.isFinite(Date.parse(date)) &&
            new Date(date).toISOString().startsWith(date))) &&
        (field.tag === "date_picker" ? v === date : /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time))
      );
    }
  }
}
export function defaults(card: Card) {
  const result: Record<string, unknown> = Object.create(null);
  for (const f of flattenCard(card.body.elements))
    if (isCardField(f) && f.name) {
      const e: any = f;
      const v =
        e.default_value ??
        e.initial_option ??
        e.initial_options ??
        e.initial_date ??
        e.initial_time ??
        e.initial_datetime ??
        (f.tag === "slider" ? (f.min ?? 0) : f.tag === "checker" ? !!f.checked : undefined);
      if (v !== undefined) result[f.name] = v;
    }
  return result;
}
export function evaluateCard(plan: Plan, fields: Readonly<Record<string, unknown>>): Snapshot {
  if (!plan.enabled) return staticCard(plan);
  try {
    return project(plan, fields);
  } catch (e) {
    if (e !== LIMIT) throw e;
    return staticCard(plan, [{ code: "limit_exceeded", path: "body" }]);
  }
}
export function staticCard(plan: Plan, diagnostics = plan.diagnostics): Snapshot {
  return project(plan, undefined, diagnostics);
}
function project(plan: Plan, fields?: Readonly<Record<string, unknown>>, initial = plan.diagnostics): Snapshot {
  const card: Card = JSON.parse(JSON.stringify(plan.card)),
    nodes = flattenCard(card.body.elements) as any[];
  const diagnostics = [...initial],
    budget = { ops: 50000, chars: 8192 };
  const scope = fields ? new Map<string, FormulaScopeEntry>() : undefined;
  if (scope && fields)
    for (const f of nodes)
      if (isCardField(f) && f.name && !plan.hidden.includes(f.name) && Object.hasOwn(fields, f.name)) {
        let value = fields[f.name];
        if (!validFieldValue(f, value) || value === "" || value === "__custom__") continue;
        if (f.tag === "multi_select_static" && Array.isArray(value)) {
          const selected = new Set(value);
          const list = f.options.filter((o) => selected.has(o.value)).map((o) => o.value);
          if (
            !list.length ||
            !charge(
              budget,
              list.reduce((n, s) => n + [...s].length + 2, -2),
            )
          )
            continue;
          value = list.join(", ");
        }
        if (typeof value === "string" && (value.length > 512 || [...value].length > 256)) continue;
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
          scope.set(f.name, { status: "value", value, fromText: typeof value === "string" });
      }
  function run(slot?: number, env = scope): FormulaEvalOk | undefined {
    if (slot === undefined || !env) return;
    const expr = plan.slots[slot];
    if (!expr) return;
    const result = evaluateAst(expr.ast, env, budget);
    if (result.ok) return result;
    if (diagnostics.length < 10)
      diagnostics.push({ code: result.kind === "empty" ? "empty" : result.code, path: String(slot) });
  }
  function calculate(env: Map<string, FormulaScopeEntry>, series?: number[]) {
    const needed = new Set<string>();
    if (series) {
      const include = (slot: number) => plan.slots[slot]?.refs.forEach((n) => needed.add(n));
      series.forEach(include);
      for (let i = plan.order.length - 1; i >= 0; i--) {
        const entry = plan.order[i];
        if (entry && needed.has(entry.name)) include(entry.slot);
      }
    }
    for (const { name, slot, cycle } of plan.order) {
      if (series && !needed.has(name)) continue;
      const value = !cycle && !plan.hidden.includes(name) && run(slot, env);
      env.set(name, value ? { status: "value", ...value } : { status: "empty" });
    }
  }
  if (scope) calculate(scope);
  function render(t: FragmentToken): FragmentToken {
    if (t.kind === "badge" && t.children) return { ...t, text: t.children.map(render).map(plain).join("") };
    if (t.slot === undefined || !scope) return t;
    const result = run(t.slot),
      text = result ? formatFormulaValue(result) : "—";
    return { kind: "value", text: charge(budget, [...text].length) ? text : "—", source: t.source };
  }
  function plain(t: FragmentToken) {
    return t.kind === "badge" ? `[${t.text}]` : t.kind === "value" ? t.text : t.source;
  }
  const charts = new Map<number, number[]>();
  for (const { path, tokens, slot } of plan.properties) {
    const key = String(path.at(-1)),
      target = path.slice(0, -1).reduce<any>((v, k) => v[k], nodes);
    if (tokens) {
      const parts = tokens.map(render);
      if (parts.some((t) => t.kind === "value" || t.kind === "badge" || t.kind === "image")) {
        target[key] = parts.map(plain).join("");
        target[richText] = parts;
      }
      continue;
    }
    if (path[1] === "formula_series") {
      const key = Number(path[0]);
      if (!charts.has(key)) charts.set(key, []);
      charts.get(key)!.push(slot ?? -1);
      continue;
    }
    const value = run(slot)?.value;
    if (key === "test") target[visible] = value !== undefined && toTruthy(value);
    else if (key === "tone_formula")
      target.tone =
        typeof value === "string" &&
        (target.tag === "stat" ? ["good", "bad"] : ["active", "success", "warning", "danger"]).includes(value)
          ? value
          : "neutral";
    else {
      target[key.replace(/_formula$/, "")] = typeof value === "number" ? value : null;
      delete target.raw_value;
    }
  }
  if (scope) sample(nodes, charts, scope, calculate, run, plan.hidden);
  for (const n of nodes) {
    if (n.tag === "progress" && (n.current_formula !== undefined || n.total_formula !== undefined)) {
      if (n.steps && Number.isInteger(n.current) && n.current >= 1 && n.current <= n.steps.length)
        n.steps.forEach(
          (s: any, i: number) => (s.status = i + 1 === n.current ? "current" : i < n.current ? "done" : "todo"),
        );
      else if (n.steps || n.current == null || n.total == null || n.current < 0 || n.current > n.total || n.total <= 0)
        n[unavailable] = true;
    }
    if (
      (n.tag === "bars" || n.tag === "share") &&
      (n.items.some((v: any) => v.value == null) ||
        (n.tag === "share" && (n.items.some((v: any) => v.value < 0) || !n.items.some((v: any) => v.value > 0))))
    )
      n[unavailable] = true;
    if (
      n.tag === "trend" &&
      n.x_field &&
      (!n.series.length || n.series.every((s: any) => s.points.every((p: any) => p.value == null)))
    )
      n[unavailable] = true;
  }
  return freeze({ card, enabled: !!scope, diagnostics });
}
