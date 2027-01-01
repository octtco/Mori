import type { AcpStructuredQuestion, AcpToolCallInfo } from "../../contracts/acp.ts";
import type { AcpSessionNewResult } from "./acp_client.ts";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isPoisonedModelTableError(err: unknown): boolean {
  const message = record(err) ? String(err.message ?? "") : String(err);
  const data = record(err) ? err.data : undefined;
  const code = record(err) ? [err.code, err.status, err.statusCode] : [];
  const detail = record(data) ? [data.code, data.status, data.message] : [data];
  const text = [...code, message, ...detail].join(" ").replace(/[_-]+/g, " ");
  if (/\b(?:401|403|429|unauthori[sz]ed|forbidden|auth\w*|unauthenticated|credentials?|quota|credits?|billing|rate limit\w*|api key|permission denied|sign in|log in|login|invalid token|token expired|resource exhausted)\b|context (?:length|window|limit|overflow|too)|too many tokens|token limit|prompt too long|余额|额度|配额|登录|鉴权|认证|上下文/i.test(text)) return false;
  return /unknown model (?:key|id)\b|plan model not specified|must specify a valid model|could not restore omitted model|FetchAvailableModels failed|failed to get model config|未指定有效模型|尚未指定有效模型/i.test(text);
}

function validModel(value: unknown): boolean {
  return typeof value === "string" && !!value.trim()
    && !/^(?:none|null|undefined|(?:model_)?unspecified|model_placeholder_.*)$/i.test(value.trim());
}

export function isEmptySessionModelConfig(session: AcpSessionNewResult): boolean {
  const selector = session.configOptions?.find(item => item.id === "model");
  return !!selector && !validModel(selector.currentValue)
    && !selector.options?.some(option => validModel(option.value));
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseOptions(field: Record<string, unknown>, multiple: boolean): AcpStructuredQuestion["options"] | null {
  const source = multiple ? field.items : field;
  if (!record(source) || (source.type !== undefined && source.type !== "string")) return null;
  const formats = ["enum", "oneOf", "anyOf"].filter(key => key in source);
  if (formats.length !== 1 || (!multiple && formats[0] === "anyOf")) return null;
  const entries = source[formats[0]!];
  if (!Array.isArray(entries) || !entries.length) return null;
  const options: AcpStructuredQuestion["options"] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const choice = formats[0] === "enum" ? { const: entry } : entry;
    if (!record(choice) || (choice.type !== undefined && choice.type !== "string")
      || typeof choice.const !== "string" || !choice.const.trim() || seen.has(choice.const)) return null;
    seen.add(choice.const);
    const description = text(choice.description);
    options.push({ value: choice.const, label: text(choice.title) || choice.const, ...(description && { description }) });
  }
  return options;
}

export function parseElicitationForm(schema: unknown): AcpStructuredQuestion[] | null {
  if (!record(schema) || schema.type !== "object" || !record(schema.properties)) return null;
  if (["oneOf", "anyOf", "allOf", "$ref"].some(key => key in schema)) return null;
  const fields = schema.properties;
  const ids = new Set<string>();
  for (const [key, field] of Object.entries(fields)) {
    const match = /^(q\d+)(_other)?$/.exec(key);
    if (!match || !record(field)) return null;
    if (field.title !== undefined && typeof field.title !== "string") return null;
    if (match[2] && (field.type !== "string" || "enum" in field || "oneOf" in field || "anyOf" in field)) return null;
    ids.add(match[1]!);
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required)
    || schema.required.some(key => typeof key !== "string" || !Object.hasOwn(fields, key)))) return null;
  const result: AcpStructuredQuestion[] = [];
  for (const id of [...ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))) {
    const field = fields[id] as Record<string, unknown> | undefined;
    const other = fields[id + "_other"] as Record<string, unknown> | undefined;
    if (field && field.type !== "string" && field.type !== "array") return null;
    const multiSelect = field?.type === "array";
    const options = field ? parseOptions(field, multiSelect) : [];
    const question = field ? text(field.title) || text(field.description) || id : text(other?.title);
    if (!options || !question) return null;
    result.push({
      id, question, multiSelect, options, allowsText: !!other,
      fieldKey: field ? id : null, otherKey: other ? id + "_other" : null,
    });
  }
  return result.length ? result : null;
}

export function encodeElicitationAnswer(
  questions: readonly AcpStructuredQuestion[],
  input: { note?: string; optionId?: string; answers?: Record<string, unknown> },
): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  const note = input.note?.trim() ?? "";
  let answers = input.answers;
  if (!answers && note.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(note);
      if (record(parsed) && Object.keys(parsed).some(key => /^(?:q\d+(?:_other)?|\d+)$/.test(key))) answers = parsed;
    } catch { /* A note may itself be prose containing braces. */ }
  }

  function assign(q: AcpStructuredQuestion, raw: unknown) {
    const values = Array.isArray(raw) ? raw : [raw];
    const picks = new Set<string>();
    for (const value of values) {
      if (typeof value !== "string" || !value.trim()) continue;
      const option = q.options.find(o => o.value === value) ?? q.options.find(o => o.label === value);
      if (option) picks.add(option.value);
      else if (q.otherKey) content[q.otherKey] = value;
    }
    if (q.fieldKey && picks.size) content[q.fieldKey] = q.multiSelect ? [...picks] : [...picks][0];
  }

  if (answers) {
    const offset = Object.hasOwn(answers, "0") ? 0 : 1;
    for (const [i, q] of questions.entries()) {
      assign(q, answers[q.id] ?? answers[String(i + offset)]);
      if (q.otherKey && typeof answers[q.otherKey] === "string") content[q.otherKey] = answers[q.otherKey];
    }
  } else {
    const pick = questions.find(q => q.options.some(o => o.value === input.optionId));
    if (pick) assign(pick, input.optionId);
    if (note) {
      const target = questions.find(q => q.options.some(o => o.value === note || o.label === note))
        ?? questions.find(q => q.allowsText);
      if (target) assign(target, note);
    }
  }
  return content;
}

type Annotations = NonNullable<AcpToolCallInfo["annotations"]>;

export function extractAcpToolAnnotations(toolCall?: AcpToolCallInfo): Annotations | null {
  const hints: Annotations = {};
  function forwarded(value: unknown) {
    if (record(value) && record(value._meta)) return value._meta.annotations;
  }
  for (const source of [toolCall?.annotations, forwarded(toolCall?.rawInput), forwarded(toolCall?.rawOutput)]) {
    if (!record(source)) continue;
    for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
      if (typeof source[key] !== "boolean") continue;
      if (hints[key] === undefined || (key === "destructiveHint" && source[key])) hints[key] = source[key];
    }
  }
  return Object.keys(hints).length ? hints : null;
}
