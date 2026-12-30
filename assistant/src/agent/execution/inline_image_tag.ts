const CANONICAL_MARKERS = ["[[img:", "[[img："];
const SPECULATIVE_MARKERS = ["[![", "[已配插图", "【已配插图"];
const STYLE_TOKEN_RE = /^(auto|day|night|glossy|dramatic|raw|wai(?:_(?:day|night|glossy|dramatic|raw))?)$/i;
const MUTATED_TAG_RE = /(?:!\[|\[!\[|\[{1,2}IMG[:：]\s*|【IMG[:：]\s*)([^\[\]【】\n]{4,800}?)(?:\]\s*\(\s*((?:style\s*[:=]\s*)?)([a-zA-Z_,/\s-]+)\s*\)\s*\]?|[|｜]\s*((?:style\s*[:=]\s*)?)([a-zA-Z_,/\s-]+)\s*(?:\]{1,2}|】)?|\s*(?:\]{1,2}|】))/gi;
const ECHOED_META_LINE_RE = /(?:\n*[（(]\s*(?:系统会自动隐藏(?:该|此)?标记|后台自动配图)[^）)\n]{0,40}[）)]\s*$|\n*[\[【]\s*已配插图\s*[:：][^\n\]】]{0,400}[\]】]\s*)/g;

export interface ImageDirective { sceneZh: string; styleHint?: string }

function parseStyleHint(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^(?:style|风格)\s*[:=]\s*/i, "");
  for (const part of cleaned.split(/[,，/\s]+/)) {
    const token = part.trim();
    const m = token.match(STYLE_TOKEN_RE);
    if (m?.[1]) return m[1].toLowerCase();
  }
  return undefined;
}

function parsePipeBody(raw: string): ImageDirective | null {
  const [scene, option] = raw.split(/[|｜]/);
  const sceneZh = (scene ?? "").trim();
  if (!sceneZh) return null;
  const opt = option?.trim();
  const styleHint = opt && /^(?:style|风格)\s*[:=]/i.test(opt) ? parseStyleHint(opt) : undefined;
  return { sceneZh, ...(styleHint && { styleHint }) };
}

function extractMutatedDirectives(text: string): { cleanContent: string; directives: ImageDirective[] } {
  const directives: ImageDirective[] = [];
  let changed = false;
  let cleaned = text.replace(
    MUTATED_TAG_RE,
    (full, rawScene: string, parenPrefix?: string, parenStyle?: string, pipePrefix?: string, pipeStyle?: string) => {
      const isExplicitImg = /^\[{1,2}IMG[:：]|^【IMG[:：]/i.test(full);
      const hasExplicitStyleKey = Boolean(parenPrefix || pipePrefix);
      const hasStyle = Boolean(parenStyle || pipeStyle);
      const styleRaw = parenStyle ?? pipeStyle;
      const styleHint = parseStyleHint(styleRaw);

      // For Markdown-mutated syntax (`![...](...)` or `[![...](...)`), require an explicit `style=`
      // or a pure style token (never a URL or relative path like `/assets/day`) so ordinary Markdown images are untouched.
      if (!isExplicitImg) {
        if (!hasStyle) return full;
        if (/:\/\//.test(styleRaw!)) return full;
        if (!hasExplicitStyleKey && (/[/.]/.test(styleRaw!) || !styleHint)) {
          return full;
        }
      }

      const strippedScene = rawScene.replace(/^IMG[:：]\s*/i, "");
      const parsed = hasStyle
        ? { sceneZh: strippedScene.split(/[|｜]/)[0]!.trim(), ...(styleHint && { styleHint }) }
        : parsePipeBody(strippedScene);

      if (!parsed?.sceneZh) return full;
      directives.push(parsed);
      changed = true;
      return "";
    },
  );

  const withoutEcho = cleaned.replace(ECHOED_META_LINE_RE, "");
  if (withoutEcho !== cleaned) {
    cleaned = withoutEcho;
    changed = true;
  }

  if (changed) {
    cleaned = cleaned.replace(/\n{3,}/g, "\n\n").trimEnd();
  }
  return { cleanContent: cleaned, directives };
}

export function createInlineImageTagFilter() {
  const directives: ImageDirective[] = [];
  let prefix = "", clean = "", body: string | null = null;
  let mutatedBuffer: string | null = null;
  let awaitingClosingBracket = false;
  let strippedEcho = false;

  function flushMutated(targetDelta: string[]): void {
    if (mutatedBuffer === null) return;
    const res = extractMutatedDirectives(mutatedBuffer);
    if (res.directives.length > 0 || res.cleanContent !== mutatedBuffer) {
      if (res.directives.length === 0) strippedEcho = true;
      directives.push(...res.directives);
      targetDelta.push(res.cleanContent);
    } else {
      targetDelta.push(mutatedBuffer);
    }
    mutatedBuffer = null;
    awaitingClosingBracket = false;
  }

  function push(chunk: string) {
    const out: string[] = [];
    for (const c of chunk) {
      if (awaitingClosingBracket) {
        awaitingClosingBracket = false;
        if (c === "]") {
          mutatedBuffer = (mutatedBuffer ?? "") + c;
          flushMutated(out);
          continue;
        }
        flushMutated(out);
      }

      if (body !== null) {
        body += c;
        if (body.endsWith("]]")) {
          const parsed = parsePipeBody(body.slice(0, -2));
          if (parsed) directives.push(parsed);
          body = null;
        }
        continue;
      }

      if (mutatedBuffer !== null) {
        mutatedBuffer += c;
        // Complete Markdown-mutated tag like `[![...](style=night,dramatic)` or echoed `[已配插图：...]`
        if (mutatedBuffer.startsWith("[![") && c === ")" && /\]\(\s*(?:style\s*[:=]\s*)?[a-zA-Z_,/\s-]+\)$/.test(mutatedBuffer)) {
          awaitingClosingBracket = true;
        } else if ((mutatedBuffer.startsWith("[已配插图") || mutatedBuffer.startsWith("【已配插图")) && (c === "]" || c === "】")) {
          flushMutated(out);
        } else if (c === "\n" || mutatedBuffer.length > 900) {
          flushMutated(out);
        }
        continue;
      }

      prefix += c;
      // Hold speculative mutated/echoed markers so they never flash during streaming.
      if (SPECULATIVE_MARKERS.includes(prefix)) {
        mutatedBuffer = prefix;
        prefix = "";
        continue;
      }
      while (
        prefix.length > 0
        && !CANONICAL_MARKERS.some(m => m.startsWith(prefix.toLowerCase()))
        && !SPECULATIVE_MARKERS.some(m => m.startsWith(prefix))
      ) {
        out.push(prefix[0]!);
        prefix = prefix.slice(1);
      }
      if (CANONICAL_MARKERS.includes(prefix.toLowerCase())) {
        prefix = "";
        body = "";
      }
    }
    const delta = out.join("");
    clean += delta;
    return delta;
  }

  function finish(authoritativeText?: string): { cleanContent: string; directives: ImageDirective[] } {
    if (authoritativeText) {
      const final = createInlineImageTagFilter();
      final.push(authoritativeText);
      return final.finish();
    }
    let tail = "";
    const extra: ImageDirective[] = [];
    if (mutatedBuffer !== null) {
      const res = extractMutatedDirectives(mutatedBuffer);
      tail += res.cleanContent;
      extra.push(...res.directives);
    }
    const rawClean = clean + prefix + tail;
    const recovered = extractMutatedDirectives(rawClean);
    const finalClean = strippedEcho ? recovered.cleanContent.replace(/\n{3,}/g, "\n\n").trimEnd() : recovered.cleanContent;
    return {
      cleanContent: finalClean,
      directives: [...directives, ...extra, ...recovered.directives],
    };
  }
  return { push, finish };
}
