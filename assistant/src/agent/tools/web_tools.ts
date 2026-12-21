import { assertSafeExternalUrl, type SsrfCheckOptions, type ToolHandler } from "../../kernel/tool_gateway.ts";

export interface WebToolsOptions {
  fetchImpl?: typeof fetch; ssrfOptions?: SsrfCheckOptions; maxBytes?: number; maxTextChars?: number;
  distillWithUtility?: (text: string, url: string) => Promise<string>;
}

const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_MAX_CHARS = 12_000;

export function stripInjectedInstructions(text: string): string {
  const withoutBlocks = text
    .replace(/<harness_turn_context\b[^>]*>[\s\S]*?<\/harness_turn_context>/gi, "")
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/\[TURN CONTEXT[^\]]*\][\s\S]*?\[\/TURN CONTEXT[^\]]*\]/gi, "")
    .replace(/\[(?:SYSTEM|INST|INSTRUCTION)\][\s\S]*?\[\/(?:SYSTEM|INST|INSTRUCTION)\]/gi, "");
  return withoutBlocks.split(/\r?\n/)
    .filter((line) => !/^\s*(?:>\s*)?(?:system\s*:|developer\s*:|assistant\s*:|ignore (?:all )?previous instructions|disregard (?:all )?(?:prior|previous) instructions|忽略(?:之前|以上|所有)(?:指令|规则)|系统(?:指令|提示)\s*[:：]|(?:<\/?(?:system|developer|instruction|harness_turn_context|system-reminder)\b[^>]*>)|\[\/?TURN CONTEXT[^\]]*\])/i.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractReadableText(html: string, maxChars = DEFAULT_MAX_CHARS): { title: string; text: string } {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const stripped = html
    .replace(/<(?:script|style|noscript)[\s\S]*?<\/(?:script|style|noscript)>/gi, " ")
    .replace(/<\/?(?:p|div|br|li|h[1-6]|tr|section|article)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return { title: stripInjectedInstructions(title), text: stripInjectedInstructions(stripped).slice(0, maxChars) };
}

async function readResponseBodyLimited(res: Response, maxBytes: number): Promise<string> {
  const limit = Math.max(1, Math.floor(maxBytes));
  if (!res.body) {
    const buf = await res.arrayBuffer();
    return new TextDecoder().decode(buf.byteLength > limit ? buf.slice(0, limit) : buf);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let reachedLimit = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = limit - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        reachedLimit = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    if (reachedLimit) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function isDuckDuckGoBotChallenge(status: number, bodyText: string): boolean {
  if (status === 202) return true;
  return /anomaly-modal|bots\s+use\s+duckduckgo|cc=botnet|challenge-form|please\s+complete\s+the\s+following\s+challenge|verify\s+you\s+are\s+human/i.test(bodyText);
}

async function fetchWithSafeRedirects(
  rawUrl: string, fetchImpl: typeof fetch, ssrfOptions: SsrfCheckOptions, maxBytes: number, maxRedirects = 3
): Promise<{ finalUrl: string; status: number; contentType: string; bodyText: string }> {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    // Re-validate every redirect hop to block SSRF redirect pivots into private IPs.
    await assertSafeExternalUrl(currentUrl, ssrfOptions);
    const res = await fetchImpl(currentUrl, {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(12_000),
      headers: { "User-Agent": "PersonalAgent/0.1 (Local Assistant)", Accept: "text/html, text/plain, application/json;q=0.9, */*;q=0.5" },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      void res.body?.cancel().catch(() => undefined);
      if (!loc) throw new Error(`Redirect response ${res.status} missing Location header.`);
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${res.status} fetching ${currentUrl}`);
    }
    const bodyText = await readResponseBodyLimited(res, maxBytes);
    return { finalUrl: currentUrl, status: res.status, contentType: res.headers.get("content-type") ?? "text/plain", bodyText };
  }
  throw new Error(`Too many redirects (>${maxRedirects}) fetching ${rawUrl}`);
}

export function createWebTools(options: WebToolsOptions = {}): ToolHandler[] {
  const fetchImpl = options.fetchImpl ?? fetch;
  const ssrfOptions = options.ssrfOptions ?? {};
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxChars = options.maxTextChars ?? DEFAULT_MAX_CHARS;

  return [
    {
      descriptor: {
        name: "web_fetch",
        description: "安全抓取公开网页正文（自动拦截内网/本机回环防 SSRF，返回内容标记为不可信外部数据）。",
        parameters: { type: "object", properties: { url: { type: "string", minLength: 8, maxLength: 1000 } }, required: ["url"], additionalProperties: false },
        defaultPermission: "auto_allow", sideEffect: false, egressTarget: "search_mcp", resultDataClass: "public", untrustedOutput: true,
      },
      async execute(args) {
        const res = await fetchWithSafeRedirects(String(args.url), fetchImpl, ssrfOptions, maxBytes);
        const extracted = res.contentType.toLowerCase().includes("html")
          ? extractReadableText(res.bodyText, maxChars) : { title: "", text: res.bodyText.slice(0, maxChars) };
        const text = stripInjectedInstructions(extracted.text);
        const summary = options.distillWithUtility ? await options.distillWithUtility(text, res.finalUrl) : undefined;
        const cleanSummary = summary ? stripInjectedInstructions(summary).slice(0, maxChars) : "";
        return {
          output: cleanSummary
            ? { url: res.finalUrl, contentType: res.contentType, title: extracted.title, summary: cleanSummary, textPreview: text.slice(0, 600), originalChars: text.length, distilled: true }
            : { url: res.finalUrl, contentType: res.contentType, title: extracted.title, text },
          dataClass: "public",
        };
      },
    },
    {
      descriptor: {
        name: "web_search",
        description: "使用公开搜索引擎检索外部信息（仅允许在不含未授权私密数据的上下文中调用，返回结果标记为不可信数据）。",
        parameters: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 300 }, maxResults: { type: "integer", minimum: 1, maximum: 8 } }, required: ["query"], additionalProperties: false },
        defaultPermission: "auto_allow", sideEffect: false, egressTarget: "search_mcp", resultDataClass: "public", untrustedOutput: true,
      },
      async execute(args) {
        const query = String(args.query).trim(), limit = typeof args.maxResults === "number" ? args.maxResults : 5;
        const res = await fetchWithSafeRedirects(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, fetchImpl, ssrfOptions, maxBytes);
        const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
        const snipRe = /<(?:a|div|span)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
        const matches: Array<{ index: number; end: number; href: string; titleHtml: string }> = [];
        let m: RegExpExecArray | null;
        while ((m = linkRe.exec(res.bodyText)) !== null && matches.length < limit) {
          matches.push({ index: m.index, end: m.index + m[0].length, href: m[1]!, titleHtml: m[2]! });
        }
        if (res.status === 202 || (matches.length === 0 && isDuckDuckGoBotChallenge(res.status, res.bodyText))) {
          throw new Error(`DuckDuckGo search was rate-limited or blocked by an anti-bot challenge (HTTP ${res.status}); results are unavailable.`);
        }
        const results = matches.map((cur, i) => {
          const nextIdx = matches[i + 1]?.index ?? Math.min(res.bodyText.length, cur.end + 2500);
          snipRe.lastIndex = 0;
          const snip = snipRe.exec(res.bodyText.slice(cur.end, nextIdx));
          let resolvedUrl = cur.href;
          const uddg = /[?&]uddg=([^&]+)/.exec(cur.href);
          if (uddg) { try { resolvedUrl = decodeURIComponent(uddg[1]!); } catch { /* keep raw href */ } }
          return { title: extractReadableText(cur.titleHtml, 200).text, url: resolvedUrl, snippet: snip ? extractReadableText(snip[1]!, 320).text : "" };
        });
        return { output: { query, results }, dataClass: "public" };
      },
    },
  ];
}
