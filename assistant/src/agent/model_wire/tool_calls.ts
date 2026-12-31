export function reserveToolCallId(rawId: string, used: Set<string>): string {
  const base = rawId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "call";
  let id = base;
  for (let n = 1; used.has(id); n += 1) {
    const suffix = `_${n}`;
    id = base.slice(0, 64 - suffix.length) + suffix;
  }
  used.add(id);
  return id;
}

export function createToolCallIdMap(): (rawId: string) => string {
  const used = new Set<string>(), ids = new Map<string, string>();
  return (rawId) => {
    const existing = ids.get(rawId);
    if (existing !== undefined) return existing;
    const normalized = reserveToolCallId(rawId, used);
    ids.set(rawId, normalized);
    return normalized;
  };
}

export function parseToolArguments(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* Invalid JSON has no object representation. */ }
}
