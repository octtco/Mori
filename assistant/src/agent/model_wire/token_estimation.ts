const OPAQUE_FIELDS = new Set(["signature", "encrypted_content", "thought_signature", "providerContext"]);

export function estimateTokens(value: unknown): number {
  const measure = (item: unknown): number => {
    if (typeof item === "string") return item.length;
    if (typeof item === "number" || typeof item === "boolean") return String(item).length;
    if (!item || typeof item !== "object") return 0;
    if (Array.isArray(item)) return item.reduce<number>((t, e) => t + measure(e) + 1, 0);
    const fields = item as Record<string, unknown>;
    if (["image", "image_url", "input_image"].includes(String(fields.type))) return 4_800;
    return Object.entries(fields).reduce((t, [k, v]) => OPAQUE_FIELDS.has(k) || v === undefined ? t : t + k.length + measure(v) + 3, 0);
  };
  return Math.ceil(measure(value) / 4);
}

export function resolveContextWindow(model: string): number {
  if (/gpt-[56](?:[._-]|$)|gemini/i.test(model)) return 256_000;
  if (/claude/i.test(model)) return 200_000;
  return 128_000;
}
