const marker = "[[IMG:";
export interface ImageDirective { sceneZh: string; styleHint?: string }

export function createInlineImageTagFilter() {
  const directives: ImageDirective[] = [];
  let prefix = "", clean = "", body: string | null = null;
  function push(chunk: string) {
    let delta = "";
    for (const c of chunk) {
      if (body !== null) {
        body += c;
        if (body.endsWith("]]")) {
          const [scene, option] = body.slice(0, -2).split("|");
          const sceneZh = scene!.trim();
          const styleHint = option?.trim().match(/^style\s*=\s*(auto|day|night|glossy|dramatic|raw|wai(?:_(?:day|night|glossy|dramatic|raw))?)$/i)?.[1]?.toLowerCase();
          if (sceneZh) directives.push({ sceneZh, ...(styleHint && { styleHint }) });
          body = null;
        }
        continue;
      }
      prefix += c;
      while (!marker.startsWith(prefix)) {
        delta += prefix[0];
        prefix = prefix.slice(1);
      }
      if (prefix === marker) {
        prefix = "";
        body = "";
      }
    }
    clean += delta;
    return delta;
  }

  function finish(authoritativeText?: string): { cleanContent: string; directives: ImageDirective[] } {
    if (authoritativeText) {
      const final = createInlineImageTagFilter();
      final.push(authoritativeText);
      return final.finish();
    }
    return { cleanContent: clean + prefix, directives };
  }
  return { push, finish };
}
