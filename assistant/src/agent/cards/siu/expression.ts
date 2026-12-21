export const MAX_FORMULA_LENGTH = 500;
export const MAX_FORMULAS_PER_CARD = 200;
export const MAX_FORMULA_DEPTH = 50;

export const FORMULA_FUNCTIONS = [
  "min",
  "max",
  "round",
  "floor",
  "ceil",
  "abs",
  "sqrt",
  "pow",
  "exp",
  "ln",
  "log10",
  "sum",
  "avg",
  "if",
] as const;

export type FormulaFunctionName = (typeof FORMULA_FUNCTIONS)[number];

const FUNCTION_ARITY = new Map<string, { min: number; max: number }>([
  ["min", { min: 1, max: Infinity }],
  ["max", { min: 1, max: Infinity }],
  ["round", { min: 1, max: 2 }],
  ["floor", { min: 1, max: 1 }],
  ["ceil", { min: 1, max: 1 }],
  ["abs", { min: 1, max: 1 }],
  ["sqrt", { min: 1, max: 1 }],
  ["pow", { min: 2, max: 2 }],
  ["exp", { min: 1, max: 1 }],
  ["ln", { min: 1, max: 1 }],
  ["log10", { min: 1, max: 1 }],
  ["sum", { min: 1, max: Infinity }],
  ["avg", { min: 1, max: Infinity }],
  ["if", { min: 3, max: 3 }],
]);

export type FormulaValue = number | string | boolean;

export type FormulaAst =
  | { type: "number"; value: number }
  | { type: "string"; value: string }
  | { type: "boolean"; value: boolean }
  | { type: "ident"; name: string }
  | { type: "unary"; op: "-" | "+" | "!"; arg: FormulaAst }
  | {
      type: "binary";
      op: "+" | "-" | "*" | "/" | "%" | "^" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "&&" | "||";
      left: FormulaAst;
      right: FormulaAst;
    }
  | { type: "ternary"; cond: FormulaAst; then: FormulaAst; else: FormulaAst }
  | { type: "call"; name: FormulaFunctionName; args: FormulaAst[] };

export type FormulaParseErrorCode = "too_long" | "too_deep" | "syntax" | "unknown_function" | "arity" | "chained_comparison";

export type FormulaParseResult =
  | { ok: true; ast: FormulaAst; refs: string[] }
  | { ok: false; code: FormulaParseErrorCode; error: string };

export type FormulaScopeEntry =
  | { status: "value"; value: FormulaValue; fromText?: boolean; explicitDecimals?: number }
  | { status: "empty"; reason?: string }
  | { status: "error"; code: string; reason: string };

/** evaluateFormula / evaluateAst 允许直接传入原始值或完整的 FormulaScopeEntry。 */
export type FormulaScopeInput = FormulaScopeEntry | FormulaValue;

export interface FormulaEvalOk {
  ok: true;
  value: FormulaValue;
  fromText?: boolean;
  explicitDecimals?: number;
}

export interface FormulaEvalEmpty {
  ok: false;
  kind: "empty";
  reason: string;
}

export interface FormulaEvalError {
  ok: false;
  kind: "error";
  code: string;
  reason: string;
}

export type FormulaEvalResult = FormulaEvalOk | FormulaEvalEmpty | FormulaEvalError;

export interface FormulaIssue {
  severity: "warning" | "error";
  code: string;
  message: string;
}

const PLAIN_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const IDENT_START_RE = /[\p{L}_]/u;
const IDENT_PART_RE = /[\p{L}\p{N}_]/u;
const DIGIT_RE = /[0-9]/;

export function isPlainNumberText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || !PLAIN_NUMBER_RE.test(trimmed)) return false;
  return Number.isFinite(Number(trimmed));
}

export function isValidFormulaIdentifier(name: string): boolean {
  if (
    !name ||
    [...name].length > 64 ||
    name.endsWith("__custom") ||
    FUNCTION_ARITY.has(name) ||
    ["__proto__", "constructor", "prototype", "true", "false", "and", "or", "not"].includes(name)
  )
    return false;
  let first = true;
  for (const ch of name) {
    if (first) {
      if (!IDENT_START_RE.test(ch)) return false;
      first = false;
    } else if (!IDENT_PART_RE.test(ch)) {
      return false;
    }
  }
  return !first;
}
/** 从 `src[openIndex] === '{'` 找匹配的 `}`，跳过引号内字符。 */
export function findClosingBrace(src: string, openIndex: number): number {
  let quote: string | null = null;
  let depth = 0;
  for (let i = openIndex; i < src.length; i += 1) {
    const ch = src[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < src.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

type TokenKind =
  | "number"
  | "string"
  | "boolean"
  | "ident"
  | "op"
  | "lparen"
  | "rparen"
  | "comma"
  | "question"
  | "colon"
  | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  num?: number;
  bool?: boolean;
  pos: number;
}

function tokenize(input: string): { ok: true; tokens: Token[] } | { ok: false; error: string } {
  const tokens: Token[] = [];
  const len = input.length;
  let i = 0;
  while (i < len) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // 全角与数学符号归一
    if (ch === "(" || ch === "（") {
      tokens.push({ kind: "lparen", value: "(", pos: i });
      i += 1;
      continue;
    }
    if (ch === ")" || ch === "）") {
      tokens.push({ kind: "rparen", value: ")", pos: i });
      i += 1;
      continue;
    }
    if (ch === "," || ch === "，") {
      tokens.push({ kind: "comma", value: ",", pos: i });
      i += 1;
      continue;
    }
    if (ch === "?") {
      tokens.push({ kind: "question", value: "?", pos: i });
      i += 1;
      continue;
    }
    if (ch === ":") {
      tokens.push({ kind: "colon", value: ":", pos: i });
      i += 1;
      continue;
    }
    if (ch === "×") {
      tokens.push({ kind: "op", value: "*", pos: i });
      i += 1;
      continue;
    }
    if (ch === "÷") {
      tokens.push({ kind: "op", value: "/", pos: i });
      i += 1;
      continue;
    }
    if (ch === "－" || ch === "−") {
      tokens.push({ kind: "op", value: "-", pos: i });
      i += 1;
      continue;
    }

    // 字符串字面量
    if (ch === "'" || ch === '"') {
      const start = i;
      const quote = ch;
      i += 1;
      let out = "";
      let closed = false;
      while (i < len) {
        const c = input[i]!;
        if (c === "\\" && i + 1 < len) {
          const next = input[i + 1]!;
          if (next === "n") out += "\n";
          else if (next === "t") out += "\t";
          else if (next === "r") out += "\r";
          else out += next;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        out += c;
        i += 1;
      }
      if (!closed) return { ok: false, error: `位置 ${start} 的字符串缺少结束引号` };
      tokens.push({ kind: "string", value: out, pos: start });
      continue;
    }

    // 数字字面量（含 .5 与科学计数法 1e3 / 1.5E-2）
    if (DIGIT_RE.test(ch) || (ch === "." && i + 1 < len && DIGIT_RE.test(input[i + 1]!))) {
      const start = i;
      let sawDot = false;
      while (i < len && (DIGIT_RE.test(input[i]!) || (!sawDot && input[i] === "."))) {
        if (input[i] === ".") sawDot = true;
        i += 1;
      }
      if (i < len && (input[i] === "e" || input[i] === "E")) {
        let j = i + 1;
        if (j < len && (input[j] === "+" || input[j] === "-")) j += 1;
        if (j < len && DIGIT_RE.test(input[j]!)) {
          i = j;
          while (i < len && DIGIT_RE.test(input[i]!)) i += 1;
        }
      }
      const raw = input.slice(start, i);
      const num = Number(raw);
      if (!Number.isFinite(num)) return { ok: false, error: `数字「${raw}」超出有效范围` };
      tokens.push({ kind: "number", value: raw, num, pos: start });
      continue;
    }

    // 多字符与单字符运算符
    const rest3 = input.slice(i, i + 3);
    if (rest3 === "===") {
      tokens.push({ kind: "op", value: "==", pos: i });
      i += 3;
      continue;
    }
    if (rest3 === "!==") {
      tokens.push({ kind: "op", value: "!=", pos: i });
      i += 3;
      continue;
    }
    const rest2 = input.slice(i, i + 2);
    if (rest2 === "**") {
      tokens.push({ kind: "op", value: "^", pos: i });
      i += 2;
      continue;
    }
    if (rest2 === "==" || rest2 === "!=" || rest2 === "<=" || rest2 === ">=" || rest2 === "&&" || rest2 === "||") {
      tokens.push({ kind: "op", value: rest2, pos: i });
      i += 2;
      continue;
    }
    if (ch === "=") {
      tokens.push({ kind: "op", value: "==", pos: i });
      i += 1;
      continue;
    }
    if (
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "%" ||
      ch === "^" ||
      ch === "<" ||
      ch === ">" ||
      ch === "!"
    ) {
      tokens.push({ kind: "op", value: ch, pos: i });
      i += 1;
      continue;
    }

    // 标识符 / 关键词（Unicode 字母、数字、下划线）
    const cp = input.codePointAt(i)!;
    const chFull = String.fromCodePoint(cp);
    if (IDENT_START_RE.test(chFull)) {
      const start = i;
      i += chFull.length;
      while (i < len) {
        const nextCp = input.codePointAt(i)!;
        const nextCh = String.fromCodePoint(nextCp);
        if (!IDENT_PART_RE.test(nextCh)) break;
        i += nextCh.length;
      }
      const word = input.slice(start, i);
      if (word === "true") tokens.push({ kind: "boolean", value: word, bool: true, pos: start });
      else if (word === "false") tokens.push({ kind: "boolean", value: word, bool: false, pos: start });
      else if (word === "and") tokens.push({ kind: "op", value: "&&", pos: start });
      else if (word === "or") tokens.push({ kind: "op", value: "||", pos: start });
      else if (word === "not") tokens.push({ kind: "op", value: "!", pos: start });
      else tokens.push({ kind: "ident", value: word, pos: start });
      continue;
    }

    return { ok: false, error: `位置 ${i} 出现无法识别的字符「${chFull}」` };
  }
  tokens.push({ kind: "eof", value: "", pos: len });
  return { ok: true, tokens };
}

class FormulaParseFailure extends Error {
  code: FormulaParseErrorCode;
  constructor(code: FormulaParseErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const INFIX_BP: Record<string, [number, number]> = {
  "||": [20, 21],
  "&&": [30, 31],
  "==": [40, 41],
  "!=": [40, 41],
  "<": [50, 51],
  "<=": [50, 51],
  ">": [50, 51],
  ">=": [50, 51],
  "+": [60, 61],
  "-": [60, 61],
  "*": [70, 71],
  "/": [70, 71],
  "%": [70, 71],
  "^": [80, 79],
};
const COMPARISON_OPS = new Set(["==", "!=", "<", "<=", ">", ">="]);
const UNARY_BP = 75;
const TERNARY_LBP = 10;
const TERNARY_RBP = 9;

export function parseFormula(source: string): FormulaParseResult {
  if (source.length > MAX_FORMULA_LENGTH) return { ok: false, code: "too_long", error: "too_long" };
  const trimmed = source.trim();
  if (!trimmed) {
    return { ok: false, code: "syntax", error: "算式不能为空" };
  }
  const lexed = tokenize(trimmed);
  if (!lexed.ok) {
    return { ok: false, code: "syntax", error: lexed.error };
  }

  const tokens = lexed.tokens;
  let pos = 0;
  let depth = 0;
  const refsSet = new Set<string>();
  let chainedComparison = false;

  const peek = (): Token => tokens[pos]!;
  const consume = (): Token => tokens[pos++]!;

  const enterDepth = () => {
    depth += 1;
    if (depth > MAX_FORMULA_DEPTH) {
      throw new FormulaParseFailure("too_deep", `算式嵌套深度超过上限（${MAX_FORMULA_DEPTH}）`);
    }
  };
  const leaveDepth = () => {
    depth -= 1;
  };

  function parseExpr(minBp: number): FormulaAst {
    enterDepth();
    try {
      let left = parsePrefix();
      let lastComparisonBp = -1;
      while (true) {
        const tok = peek();
        if (tok.kind === "question") {
          if (TERNARY_LBP < minBp) break;
          consume();
          const thenBranch = parseExpr(0);
          if (peek().kind !== "colon") {
            throw new FormulaParseFailure("syntax", "条件运算符缺少「:」");
          }
          consume();
          const elseBranch = parseExpr(TERNARY_RBP);
          left = { type: "ternary", cond: left, then: thenBranch, else: elseBranch };
          continue;
        }
        if (tok.kind === "op") {
          const bp = INFIX_BP[tok.value];
          if (!bp) break;
          const [lbp, rbp] = bp;
          if (lbp < minBp) break;
          // Parentheses and separate function arguments each get their own parseExpr call.
          const comparison = COMPARISON_OPS.has(tok.value);
          if (comparison && lastComparisonBp === lbp) chainedComparison = true;
          lastComparisonBp = comparison ? lbp : -1;
          consume();
          const right = parseExpr(rbp);
          left = {
            type: "binary",
            op: tok.value as Extract<FormulaAst, { type: "binary" }>["op"],
            left,
            right,
          };
          continue;
        }
        break;
      }
      return left;
    } finally {
      leaveDepth();
    }
  }

  function parsePrefix(): FormulaAst {
    const tok = peek();
    if (tok.kind === "number") {
      consume();
      return { type: "number", value: tok.num! };
    }
    if (tok.kind === "string") {
      consume();
      return { type: "string", value: tok.value };
    }
    if (tok.kind === "boolean") {
      consume();
      return { type: "boolean", value: tok.bool! };
    }
    if (tok.kind === "op" && (tok.value === "-" || tok.value === "+" || tok.value === "!")) {
      consume();
      const arg = parseExpr(UNARY_BP);
      return { type: "unary", op: tok.value, arg };
    }
    if (tok.kind === "lparen") {
      consume();
      const inner = parseExpr(0);
      if (peek().kind !== "rparen") {
        throw new FormulaParseFailure("syntax", "缺少右括号「)」");
      }
      consume();
      return inner;
    }
    if (tok.kind === "ident") {
      consume();
      if (peek().kind === "lparen") {
        consume();
        const arity = FUNCTION_ARITY.get(tok.value);
        if (!arity) {
          throw new FormulaParseFailure("unknown_function", `不支持函数 ${tok.value}()`);
        }
        const args: FormulaAst[] = [];
        if (peek().kind !== "rparen") {
          while (true) {
            args.push(parseExpr(0));
            if (peek().kind === "comma") {
              consume();
              continue;
            }
            break;
          }
        }
        if (peek().kind !== "rparen") {
          throw new FormulaParseFailure("syntax", `函数 ${tok.value}() 缺少右括号「)」`);
        }
        consume();
        if (args.length < arity.min || args.length > arity.max) {
          const expected =
            arity.min === arity.max
              ? `${arity.min}`
              : arity.max === Infinity
                ? `至少 ${arity.min}`
                : `${arity.min}–${arity.max}`;
          throw new FormulaParseFailure("arity", `函数 ${tok.value}() 需要 ${expected} 个参数，实际给了 ${args.length} 个`);
        }
        return { type: "call", name: tok.value as FormulaFunctionName, args };
      }
      refsSet.add(tok.value);
      return { type: "ident", name: tok.value };
    }
    throw new FormulaParseFailure("syntax", `位置 ${tok.pos} 出现意外的语法「${tok.value || "结尾"}」`);
  }

  try {
    const ast = parseExpr(0);
    // Left associative chains can be much taller than the parser stack.
    function checkHeight(n: FormulaAst, height: number): void {
      if (height > MAX_FORMULA_DEPTH) throw new FormulaParseFailure("too_deep", "AST height");
      const children =
        n.type === "binary"
          ? [n.left, n.right]
          : n.type === "call"
            ? n.args
            : n.type === "ternary"
              ? [n.cond, n.then, n.else]
              : n.type === "unary"
                ? [n.arg]
                : [];
      children.forEach((child) => checkHeight(child, height + 1));
    }
    checkHeight(ast, 1);
    if (peek().kind !== "eof") {
      const extra = peek();
      throw new FormulaParseFailure("syntax", `位置 ${extra.pos} 存在多余内容「${extra.value}」`);
    }
    // Preserve syntax errors for prose in braces, e.g. {1 < x < 10 is the range}.
    if (chainedComparison) {
      throw new FormulaParseFailure("chained_comparison", "比较不能连写，区间写成 1 < x && x < 10");
    }
    return { ok: true, ast, refs: [...refsSet] };
  } catch (err) {
    if (err instanceof FormulaParseFailure) {
      return { ok: false, code: err.code, error: err.message };
    }
    return { ok: false, code: "syntax", error: err instanceof Error ? err.message : String(err) };
  }
}

export function toTruthy(val: FormulaValue): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0 && !Number.isNaN(val);
  return val.length > 0;
}

function toNumber(ok: FormulaEvalOk): { ok: true; value: number } | { ok: false; reason: string } {
  if (typeof ok.value === "number") {
    if (!Number.isFinite(ok.value)) return { ok: false, reason: "运算结果不是有限数字" };
    return { ok: true, value: ok.value };
  }
  if (typeof ok.value === "boolean") {
    return { ok: true, value: ok.value ? 1 : 0 };
  }
  if (isPlainNumberText(ok.value)) {
    return { ok: true, value: Number(ok.value.trim()) };
  }
  return { ok: false, reason: `「${ok.value}」不是数字，不能参与数值计算` };
}

function checkFinite(num: number, code = "non_finite", reason = "运算结果不是有限数字"): FormulaEvalResult {
  if (!Number.isFinite(num)) return { ok: false, kind: "error", code, reason };
  return { ok: true, value: Object.is(num, -0) ? 0 : num };
}

function valuesEqual(a: FormulaEvalOk, b: FormulaEvalOk): boolean {
  if (typeof a.value === typeof b.value) return a.value === b.value;
  // 开关（1/0）与 true/false、纯数字文本字段与数字在 == 比较时等价
  if (typeof a.value === "boolean" && typeof b.value === "number") return (a.value ? 1 : 0) === b.value;
  if (typeof a.value === "number" && typeof b.value === "boolean") return a.value === (b.value ? 1 : 0);
  if (typeof a.value === "number" && typeof b.value === "string" && isPlainNumberText(b.value)) {
    return a.value === Number(b.value.trim());
  }
  if (typeof b.value === "number" && typeof a.value === "string" && isPlainNumberText(a.value)) {
    return b.value === Number(a.value.trim());
  }
  return false;
}

function normalizeScopeEntry(name: string, raw: unknown): FormulaScopeEntry {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      return { status: "error", code: "non_finite", reason: `变量「${name}」不是有限数字` };
    }
    return { status: "value", value: raw };
  }
  if (typeof raw === "string") {
    return { status: "value", value: raw, fromText: true };
  }
  if (typeof raw === "boolean") {
    return { status: "value", value: raw };
  }
  if (raw === null || raw === undefined) {
    return { status: "empty", reason: `字段「${name}」尚未填写` };
  }
  if (typeof raw === "object") {
    const entry = raw as Record<string, unknown>;
    if (entry.status === "empty") {
      return { status: "empty", ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}) };
    }
    if (entry.status === "error") {
      return {
        status: "error",
        code: typeof entry.code === "string" ? entry.code : "scope_error",
        reason: typeof entry.reason === "string" ? entry.reason : `变量「${name}」存在错误`,
      };
    }
    if (
      entry.status === "value" &&
      (typeof entry.value === "number" || typeof entry.value === "string" || typeof entry.value === "boolean")
    ) {
      return entry as FormulaScopeEntry;
    }
  }
  return { status: "error", code: "invalid_scope", reason: `变量「${name}」的值无效` };
}

export const LIMIT = Symbol("budget");
export type Budget = { ops: number; chars: number };
const tooLong = { ok: false, kind: "error", code: "string_limit", reason: "string_limit" } as const;
export function charge(budget: Budget, count: number) {
  if (count > 256) return false;
  if ((budget.chars -= count) < 0) throw LIMIT;
  return true;
}
export function evaluateAst(
  ast: FormulaAst,
  scope: ReadonlyMap<string, FormulaScopeInput>,
  budget: Budget,
  depth = 0,
): FormulaEvalResult {
  if (--budget.ops < 0) throw LIMIT;
  if (depth > MAX_FORMULA_DEPTH) {
    return { ok: false, kind: "error", code: "too_deep", reason: `算式求值深度超过上限（${MAX_FORMULA_DEPTH}）` };
  }
  switch (ast.type) {
    case "number":
      return checkFinite(ast.value);
    case "string":
      return charge(budget, [...ast.value].length) ? { ok: true, value: ast.value } : tooLong;
    case "boolean":
      return { ok: true, value: ast.value };
    case "ident": {
      // 只从 Map 查找，绝不触碰 Object.prototype（constructor / __proto__ 等一律视为未知变量）
      if (!scope.has(ast.name)) {
        return { ok: false, kind: "error", code: "unknown_ident", reason: `未定义的字段或中间量「${ast.name}」` };
      }
      const entry = normalizeScopeEntry(ast.name, scope.get(ast.name));
      if (entry.status === "empty") {
        return { ok: false, kind: "empty", reason: entry.reason ?? `字段「${ast.name}」尚未填写` };
      }
      if (entry.status === "error") {
        return { ok: false, kind: "error", code: entry.code, reason: entry.reason };
      }
      return {
        ok: true,
        value: entry.value,
        ...(entry.fromText ? { fromText: true } : {}),
        ...(entry.explicitDecimals !== undefined ? { explicitDecimals: entry.explicitDecimals } : {}),
      };
    }
    case "unary": {
      const inner = evaluateAst(ast.arg, scope, budget, depth + 1);
      if (!inner.ok) return inner;
      if (ast.op === "!") return { ok: true, value: !toTruthy(inner.value) };
      const num = toNumber(inner);
      if (!num.ok) return { ok: false, kind: "error", code: "type_error", reason: num.reason };
      return checkFinite(ast.op === "-" ? -num.value : +num.value);
    }
    case "ternary": {
      const cond = evaluateAst(ast.cond, scope, budget, depth + 1);
      if (!cond.ok) return cond;
      return toTruthy(cond.value)
        ? evaluateAst(ast.then, scope, budget, depth + 1)
        : evaluateAst(ast.else, scope, budget, depth + 1);
    }
    case "binary": {
      // 短路逻辑运算
      if (ast.op === "&&") {
        const left = evaluateAst(ast.left, scope, budget, depth + 1);
        if (!left.ok) return left;
        if (!toTruthy(left.value)) return { ok: true, value: false };
        const right = evaluateAst(ast.right, scope, budget, depth + 1);
        if (!right.ok) return right;
        return { ok: true, value: toTruthy(right.value) };
      }
      if (ast.op === "||") {
        const left = evaluateAst(ast.left, scope, budget, depth + 1);
        if (!left.ok) return left;
        if (toTruthy(left.value)) return { ok: true, value: true };
        const right = evaluateAst(ast.right, scope, budget, depth + 1);
        if (!right.ok) return right;
        return { ok: true, value: toTruthy(right.value) };
      }

      const left = evaluateAst(ast.left, scope, budget, depth + 1);
      if (!left.ok) return left;
      const right = evaluateAst(ast.right, scope, budget, depth + 1);
      if (!right.ok) return right;

      if (ast.op === "==") return { ok: true, value: valuesEqual(left, right) };
      if (ast.op === "!=") return { ok: true, value: !valuesEqual(left, right) };

      if (ast.op === "+") {
        // 两个字面量字符串或任一非纯数字字符串按拼接；纯数字文本字段与数字按加法
        const leftIsLiteralStr = typeof left.value === "string" && !left.fromText;
        const rightIsLiteralStr = typeof right.value === "string" && !right.fromText;
        const leftCanNum = typeof left.value !== "string" || (left.fromText && isPlainNumberText(left.value));
        const rightCanNum = typeof right.value !== "string" || (right.fromText && isPlainNumberText(right.value));
        if (!leftIsLiteralStr && !rightIsLiteralStr && leftCanNum && rightCanNum) {
          const ln = toNumber(left);
          const rn = toNumber(right);
          if (ln.ok && rn.ok) return checkFinite(ln.value + rn.value);
        }
        const a = formatFormulaValue(left),
          b = formatFormulaValue(right);
        if (!charge(budget, [...a].length + [...b].length)) return tooLong;
        return { ok: true, value: a + b };
      }

      if (ast.op === "<" || ast.op === "<=" || ast.op === ">" || ast.op === ">=") {
        const ln = toNumber(left);
        const rn = toNumber(right);
        if (ln.ok && rn.ok) {
          if (ast.op === "<") return { ok: true, value: ln.value < rn.value };
          if (ast.op === "<=") return { ok: true, value: ln.value <= rn.value };
          if (ast.op === ">") return { ok: true, value: ln.value > rn.value };
          return { ok: true, value: ln.value >= rn.value };
        }
        if (typeof left.value === "string" && typeof right.value === "string") {
          if (ast.op === "<") return { ok: true, value: left.value < right.value };
          if (ast.op === "<=") return { ok: true, value: left.value <= right.value };
          if (ast.op === ">") return { ok: true, value: left.value > right.value };
          return { ok: true, value: left.value >= right.value };
        }
        return { ok: false, kind: "error", code: "type_error", reason: "比较运算两侧类型不兼容" };
      }

      const ln = toNumber(left);
      if (!ln.ok) return { ok: false, kind: "error", code: "type_error", reason: ln.reason };
      const rn = toNumber(right);
      if (!rn.ok) return { ok: false, kind: "error", code: "type_error", reason: rn.reason };

      if (ast.op === "-") return checkFinite(ln.value - rn.value);
      if (ast.op === "*") return checkFinite(ln.value * rn.value);
      if (ast.op === "/") {
        if (rn.value === 0) return { ok: false, kind: "error", code: "div_zero", reason: "除数不能为 0" };
        return checkFinite(ln.value / rn.value);
      }
      if (ast.op === "%") {
        if (rn.value === 0) return { ok: false, kind: "error", code: "div_zero", reason: "取余的除数不能为 0" };
        return checkFinite(ln.value % rn.value);
      }
      // ^
      return checkFinite(ln.value ** rn.value);
    }
    case "call": {
      if (ast.name === "if") {
        const cond = evaluateAst(ast.args[0]!, scope, budget, depth + 1);
        if (!cond.ok) return cond;
        return toTruthy(cond.value)
          ? evaluateAst(ast.args[1]!, scope, budget, depth + 1)
          : evaluateAst(ast.args[2]!, scope, budget, depth + 1);
      }
      const nums: number[] = [];
      for (const argAst of ast.args) {
        const evaluated = evaluateAst(argAst, scope, budget, depth + 1);
        if (!evaluated.ok) return evaluated;
        const n = toNumber(evaluated);
        if (!n.ok) return { ok: false, kind: "error", code: "type_error", reason: `${ast.name}() 参数错误：${n.reason}` };
        nums.push(n.value);
      }
      switch (ast.name) {
        case "min":
          return checkFinite(Math.min(...nums));
        case "max":
          return checkFinite(Math.max(...nums));
        case "floor":
          return checkFinite(Math.floor(nums[0]!));
        case "ceil":
          return checkFinite(Math.ceil(nums[0]!));
        case "abs":
          return checkFinite(Math.abs(nums[0]!));
        case "sqrt":
          return checkFinite(Math.sqrt(nums[0]!));
        case "pow":
          return checkFinite(Math.pow(nums[0]!, nums[1]!));
        case "exp":
          return checkFinite(Math.exp(nums[0]!));
        case "ln":
          return checkFinite(Math.log(nums[0]!));
        case "log10":
          return checkFinite(Math.log10(nums[0]!));
        case "sum":
          return checkFinite(nums.reduce((a, b) => a + b, 0));
        case "avg":
          return checkFinite(nums.reduce((a, b) => a + b, 0) / nums.length);
        case "round": {
          const x = nums[0]!;
          const rawDigits = nums.length >= 2 ? nums[1]! : 0;
          if (!Number.isInteger(rawDigits) || rawDigits < -10 || rawDigits > 10) {
            return { ok: false, kind: "error", code: "invalid_arg", reason: "round() 的小数位数必须是 -10 到 10 的整数" };
          }
          const factor = 10 ** rawDigits;
          const rounded = Math.round((x + Number.EPSILON * Math.sign(x)) * factor) / factor;
          const res = checkFinite(rounded);
          if (!res.ok) return res;
          return { ...res, explicitDecimals: Math.max(0, rawDigits) };
        }
      }
    }
  }
}

/**
 * 格式化算式计算出的展示文本：
 * - 显式 round(x, digits) 优先按指定小数位排版
 * - 默认最多保留 2 位小数，绝对值 ≥ 1000 加千分位分组
 * - 绝对值在 (0, 0.01) 的小数保留有效数字（最多 3 位有效数字），避免被抹成 0
 */
export function formatFormulaValue(result: FormulaEvalOk): string {
  const { value, explicitDecimals } = result;
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  const num = Object.is(value, -0) ? 0 : value;
  if (!Number.isFinite(num)) return "—";
  if (explicitDecimals !== undefined) {
    const digits = Math.max(0, Math.min(10, Math.trunc(explicitDecimals)));
    const clean = Number(num.toFixed(Math.min(10, digits + 2)));
    const safe = Object.is(clean, -0) ? 0 : clean;
    return new Intl.NumberFormat("en-US", {
      useGrouping: Math.abs(safe) >= 1000,
      maximumFractionDigits: digits,
    }).format(safe);
  }
  const rounded = Number(num.toPrecision(12));
  const clean = Number.isFinite(rounded) ? rounded : num;
  const safe = Object.is(clean, -0) ? 0 : clean;
  if (safe === 0) return "0";
  const abs = Math.abs(safe);
  if (abs < 0.01) {
    const sig = Number(safe.toPrecision(3));
    if (Math.abs(sig) >= 1e-6) {
      // 转成普通小数串，去掉末尾多余的 0
      const str = sig.toFixed(10).replace(/\.?0+$/, "");
      return str === "-0" ? "0" : str;
    }
    return String(sig);
  }
  return new Intl.NumberFormat("en-US", {
    useGrouping: abs >= 1000,
    maximumFractionDigits: 2,
  }).format(safe);
}
