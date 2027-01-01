import { createHash } from "node:crypto";
import path from "node:path";

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function vaultFileId(filePath: string): string {
  return path.basename(filePath, ".md");
}

export function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, 80);
  return cleaned || "item";
}
