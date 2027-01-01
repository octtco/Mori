const uiFence = /^[ \t]*(?:`{3,}|~{3,})[ \t]*ui(?=\s|$)/im;

export function hasUiTableFence(text: string): boolean {
  return uiFence.test(text);
}

// Split pipes outside matching code spans. An odd number of backslashes escapes a pipe.
function cells(line: string): string[] {
  let input = line.trim().replace(/^\|/, "");
  if (/(?:^|[^\\])(?:\\\\)*\|$/.test(input)) input = input.slice(0, -1);
  const result: string[] = [];
  let cell = "";
  const runs = [...input.matchAll(/`+/g)];
  const remaining = new Map<number, number>();
  for (const [run] of runs) remaining.set(run.length, (remaining.get(run.length) ?? 0) + 1);
  let code = 0;
  let oddSlash = false;
  for (const [token] of input.matchAll(/`+|\\+|[^`\\|]+|\|/g)) {
    const escaped = !code && oddSlash;
    oddSlash = token.startsWith("\\") && token.length % 2 === 1;
    if (token.startsWith("`")) {
      const left = remaining.get(token.length)! - 1;
      remaining.set(token.length, left);
      if (code === token.length) code = 0;
      else if (!code && !escaped && left) code = token.length;
    }
    if (!code && token === "|") {
      if (escaped) cell = cell.slice(0, -1) + "|";
      else { result.push(cell.trim()); cell = ""; }
    } else cell += token;
  }
  return [...result, cell.trim()];
}

function attr(name: string, value?: string): string | null {
  if (!value) return "";
  if (/[\r\n]|<\/card/i.test(value) || value.endsWith("\\")) return null;
  if (!value.includes('"')) return " " + name + '="' + value + '"';
  if (!value.includes("'")) return " " + name + "='" + value + "'";
  return null;
}

function numberToken(value: string) {
  const match = /^([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([%‰°\p{L}]*)$/u.exec(value);
  const token = match?.[1]?.replaceAll(",", "");
  return token && Number.isFinite(Number(token)) ? { token, unit: match![2]! } : undefined;
}

function toneFor(raw: string, stat: boolean): string | undefined {
  switch (raw.toLowerCase()) {
    case "ok": case "pass": case "done": case "good": case "success": return stat ? "good" : "success";
    case "fail": case "failed": case "bad": case "error": case "danger": return stat ? "bad" : "danger";
    case "warn": case "warning": case "pending": return stat ? undefined : "warning";
    case "active": case "info": return stat ? undefined : "active";
    case "neutral": return "neutral";
    default: return undefined;
  }
}

function compile(kind: string, options: Map<string, string>, rows: string[][], width: number): string | undefined {
  const chart = ["bars", "share", "trend"].includes(kind);
  const maxWidth = chart ? (kind === "trend" ? 2 : 3) : 4;
  if (!chart && !["stat", "timeline", "checks", "steps", "facts"].includes(kind)) return;
  if (width > maxWidth || rows.length < (kind === "trend" ? 2 : 1)) return;
  if (rows.some(row => row.length !== width || !row[0] || !row[1])) return;
  const allowed = ["title", "subtitle"];
  if (chart) allowed.push("unit", kind === "bars" ? "sort" : "style");
  if ([...options.keys()].some(key => !allowed.includes(key))) return;
  const style = options.get("style"), sort = options.get("sort");
  if (sort && !["asc", "desc"].includes(sort)) return;
  if (style && !["bar", kind === "trend" ? "line" : "ring"].includes(style)) return;
  let valid = true;
  function attribute(name: string, value?: string) {
    const encoded = attr(name, value);
    if (encoded === null) valid = false;
    return encoded ?? "";
  }
  const header = attribute("title", options.get("title")) + attribute("subtitle", options.get("subtitle"));
  let content = "";
  if (chart) {
    const numbers: string[] = [];
    const units = new Set<string>();
    for (const row of rows) {
      const parsed = numberToken(row[1]!);
      if (!parsed) return;
      numbers.push(parsed.token);
      units.add(parsed.unit);
    }
    const [unit] = units;
    if (units.size !== 1 || (unit && options.has("unit") && options.get("unit") !== unit)) return;
    const attrs = attribute("unit", options.get("unit") ?? unit) + attribute("sort", sort) + attribute("style", style);
    if (kind === "trend") {
      const labels = rows.map(row => row[0]!);
      if (labels.some(label => /[|｜;；]/.test(label))) return;
      content = "<trend" + attribute("labels", labels.join("|")) + attribute("values", numbers.join("|")) + attrs + " />";
    } else {
      const parts = rows.map(([label, , note], i) =>
        "<part" + attribute("label", label) + attribute("value", numbers[i]) + attribute("sub", note) + " />");
      content = "<" + kind + attrs + ">\n" + parts.join("\n") + "\n</" + kind + ">";
    }
  } else {
    const items: string[] = [];
    for (const [label, value, note, explicit] of rows) {
      const tone = toneFor(explicit || (kind === "checks" ? value! : ""), kind === "stat");
      if (explicit && !tone) return;
      let item: string;
      if (kind === "stat") {
        item = "<stat" + attribute("label", label) + attribute("value", value) + attribute("note", note);
      } else if (kind === "timeline") {
        item = "<event" + attribute("time", label) + attribute("title", value) + attribute("sub", note);
      } else {
        item = "<item" + attribute("title", label) + attribute(kind === "checks" || tone ? "badge" : "value", value) + attribute("sub", note);
        if (kind === "checks") {
          const icon = tone === "success" ? "check" : tone === "danger" || tone === "warning" ? "alert" : "clock";
          item += attribute("icon", icon);
        }
      }
      items.push(item + attribute("tone", tone) + " />");
    }
    content = items.join("\n");
    if (kind === "timeline") content = "<timeline>\n" + content + "\n</timeline>";
  }
  if (!valid) return;
  return "<card" + header + ">\n" + content + "\n</card>";
}

function render(kind: string, body: string, streaming: boolean): string {
  const lines = body.trim().split(/\r\n?|\n/);
  const options = new Map<string, string>();
  let start = 0;
  for (; start < lines.length; start++) {
    const line = lines[start]!.trim();
    if (!line) continue;
    const meta = /^(title|subtitle|sort|unit|style):\s*(.+)$/i.exec(line);
    if (!meta || line.includes("|") || options.has(meta[1]!.toLowerCase())) break;
    options.set(meta[1]!.toLowerCase(), meta[2]!);
  }
  const fallback = () => lines.slice(0, start).map(line => {
    const title = /^title:\s*(.+)$/i.exec(line.trim());
    return title && !line.includes("|") ? "**" + title[1] + "**\n" : line;
  }).concat(lines.slice(start)).join("\n").trim().replace(/<(?=\/?card\b)/gi, "&lt;");
  const headers = cells(lines[start] ?? "");
  const separator = cells(lines[start + 1] ?? "");
  if (headers.length < 2 || headers.length !== separator.length ||
      !separator.every(cell => /^:?-{2,}:?$/.test(cell) && cell.length >= 3)) return fallback();
  const rows = lines.slice(start + 2).map(cells);
  if (streaming && rows.length > 1 && !body.endsWith("\n")) {
    const last = rows.at(-1)!;
    if (last.length < headers.length || !last[1]) rows.pop();
  }
  return compile(kind, options, rows, headers.length) ?? fallback();
}

/** Preserve unrelated fences and line endings. The inline parser calls this on one original fence
 * at a time so generated XML never changes the source coordinates of a subsequent card. */
export function expandUiTableBlocks(text: string, options: { streaming?: boolean } = {}): string {
  if (!hasUiTableFence(text)) return text;
  let open: { marker: string; start: number; body: number; kind?: string } | undefined;
  let result = "", cursor = 0;
  const fences = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)/gm;
  for (const match of text.matchAll(fences)) {
    const marker = match[1]!, info = match[2]!.trim();
    const end = match.index + match[0].length;
    if (!open) {
      const ui = /^ui(?:\s+(.*))?$/i.exec(info);
      open = { marker, start: match.index, body: end, kind: ui ? (ui[1] ?? "").toLowerCase() : undefined };
    } else if (!info && marker.startsWith(open.marker)) {
      if (open.kind !== undefined) {
        result += text.slice(cursor, open.start) + render(open.kind, text.slice(open.body, match.index), false);
        cursor = end;
      }
      open = undefined;
    }
  }
  if (open?.kind !== undefined) {
    return result + text.slice(cursor, open.start) + render(open.kind, text.slice(open.body), options.streaming ?? false);
  }
  return result + text.slice(cursor);
}
