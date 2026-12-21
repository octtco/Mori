import { findClosingBrace } from "./expression.ts";

export interface FragmentToken {
  kind: "text" | "code" | "link" | "image" | "badge" | "strong" | "em" | "candidate" | "value";
  text: string;
  source: string;
  url?: string;
  tone?: string;
  slot?: number;
  children?: FragmentToken[];
}

// Only static source enters this scanner. Consume incomplete constructs once.
export function fragments(s: string): FragmentToken[] {
  const result: FragmentToken[] = [];
  let start = 0,
    i = 0;
  const put = (kind: FragmentToken["kind"], end: number, text: string, extra = {}) => {
    if (start < i) result.push({ kind: "text", text: s.slice(start, i), source: s.slice(start, i) });
    result.push({ kind, text, source: s.slice(i, end), ...extra });
    start = i = end;
  };
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`" || s.startsWith("~~~", i)) {
      let j = i + 1;
      while (s[j] === c) j++;
      const end = s.indexOf(s.slice(i, j), j);
      if (end < 0) break;
      put("code", end + j - i, s.slice(j, end));
      continue;
    }
    if (c === "{") {
      const end = findClosingBrace(s, i);
      if (end < 0) break;
      if (s[i - 1] === "$" || s[i + 1] === "{" || s[end + 1] === "}") i = end + 1;
      else put("candidate", end + 1, s.slice(i + 1, end));
      continue;
    }
    if (c === "<" && s.slice(i, i + 6).toLowerCase() === "<badge") {
      let quote = "",
        j = i + 6;
      for (; j < s.length; j++) {
        if (s[j] === "\\") {
          j++;
          continue;
        }
        if (quote) {
          if (quote === s[j]) quote = "";
          continue;
        }
        const ch = s[j] ?? "";
        if (/['"]/.test(ch)) quote = ch;
        else if (ch === ">") break;
      }
      if (j === s.length) break;
      const attrs = s.slice(i + 6, j),
        self = attrs.endsWith("/");
      const close = self ? j : s.indexOf("</badge>", j + 1);
      if (close < 0) break;
      const text = self ? attrs.match(/\btext\s*=\s*(["'])(.*?)\1/i)?.[2] : s.slice(j + 1, close);
      const tone = attrs.match(/\btone\s*=\s*["']?([\w-]+)/i)?.[1];
      if (text && !text.includes("<")) put("badge", self ? j + 1 : close + 8, text, { tone });
      else i = j + 1;
      continue;
    }
    if (c === "[" || s.startsWith("![", i)) {
      const j = s.indexOf("]", i + 1);
      if (j < 0) break;
      if (s[j + 1] !== "(") {
        i = j + 1;
        continue;
      }
      const end = s.indexOf(")", j + 2);
      if (end < 0) break;
      put(c === "!" ? "image" : "link", end + 1, s.slice(i + (c === "!" ? 2 : 1), j), { url: s.slice(j + 2, end) });
      continue;
    }
    if (s.startsWith("https://", i) || s.startsWith("http://", i)) {
      while (i < s.length && !/\s/.test(s[i] ?? "")) i++;
      continue;
    }
    if (c === "*") {
      const strong = s[i + 1] === "*";
      put(strong ? "strong" : "em", i + (strong ? 2 : 1), strong ? "**" : "*");
      continue;
    }
    i++;
  }
  if (start < s.length) result.push({ kind: "text", text: s.slice(start), source: s.slice(start) });
  return result;
}
