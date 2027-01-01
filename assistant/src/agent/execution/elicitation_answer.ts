import type { AcpStructuredQuestion } from "../contracts/acp.ts";
import type { ResolutionOptions } from "../contracts/approval.ts";

export class ElicitationValidationError extends Error {}

export function validateAndEncodeElicitationAnswer(
  questions: readonly AcpStructuredQuestion[],
  input: Pick<ResolutionOptions, "note" | "optionId" | "answers">,
): { ok: true; content: Record<string, unknown> } | { ok: false; error: string } {
  const invalid = { ok: false, error: "表单回答无效，请检查选项和必填项。" } as const;
  if (!questions?.length) return invalid;
  const content: Record<string, unknown> = {};
  let answers = input.answers;
  const note = input.note?.trim();
  if (!answers && note?.startsWith("{")) {
    try {
      const parsed = JSON.parse(note);
      if (parsed && typeof parsed === "object" && Object.keys(parsed).some(key => /^(?:q\d+(?:_other)?|\d+)$/.test(key))) {
        answers = parsed;
      }
    } catch { /* Free text may start with a brace. */ }
  }
  if (!answers) {
    answers = {};
    if (input.optionId !== undefined) {
      const pick = questions.find(q => q.options.some(o => o.value === input.optionId));
      if (!pick) return invalid;
      answers[pick.id] = input.optionId;
    }
    if (note) {
      const pick = questions.find(q => q.options.some(o => o.value === note || o.label === note));
      const other = questions.find(q => q.otherKey);
      if (pick) answers[pick.id] = note;
      else if (other?.otherKey) answers[other.otherKey] = note;
      else return invalid;
    }
  } else if (input.optionId !== undefined) return invalid;

  const offset = Object.hasOwn(answers, "0") ? 0 : 1;
  const consumed = new Set<string>();
  for (const [i, q] of questions.entries()) {
    const key = Object.hasOwn(answers, q.id) ? q.id : String(i + offset);
    if (Object.hasOwn(answers, key)) {
      consumed.add(key);
      const raw = answers[key];
      const values = Array.isArray(raw) ? raw : [raw];
      if (!values.length || (!q.multiSelect && values.length !== 1)) return invalid;
      const picks = new Set<string>();
      for (const value of values) {
        if (typeof value !== "string" || !value.trim()) return invalid;
        if (!q.fieldKey && q.otherKey) content[q.otherKey] = value;
        else {
          const option = q.options.find(o => o.value === value)
            ?? (!input.answers ? q.options.find(o => o.label === value) : undefined);
          if (!option) return invalid;
          picks.add(option.value);
        }
      }
      if (q.fieldKey && picks.size) content[q.fieldKey] = q.multiSelect ? [...picks] : [...picks][0];
    }
    if (q.otherKey && Object.hasOwn(answers, q.otherKey)) {
      consumed.add(q.otherKey);
      const value = answers[q.otherKey];
      if (typeof value !== "string" || !value.trim()) return invalid;
      content[q.otherKey] = value;
    }
    const picked = q.fieldKey && Object.hasOwn(content, q.fieldKey);
    const typed = q.otherKey && Object.hasOwn(content, q.otherKey);
    if ((q.fieldRequired && !picked) || (q.otherRequired && !typed) || (q.required && !picked && !typed)) return invalid;
  }
  if (Object.keys(answers).some(key => !consumed.has(key) && (input.answers || /^(?:q\d+.*|\d+)$/.test(key)))) return invalid;
  return { ok: true, content };
}
