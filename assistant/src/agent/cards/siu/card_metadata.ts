import type { Card, CardText } from "./types.ts";

export type ObjectValue = Record<string, any>;

export const isObject = (value: unknown): value is ObjectValue => !!value && typeof value === "object" && !Array.isArray(value);
export const isTextObject = (value: unknown): value is { tag: "plain_text" | "lark_md"; content: string } =>
  isObject(value) && (value.tag === "plain_text" || value.tag === "lark_md") && typeof value.content === "string";
export const isText = (value: unknown): value is CardText => typeof value === "string" || isTextObject(value);
export const textContent = (value: unknown): string => typeof value === "string" ? value : isTextObject(value) ? value.content : "";
export const headerText = (value: unknown): string => {
  if (isText(value)) return textContent(value);
  return isObject(value) && "content" in value ? textContent(value.content) : "";
};

export function cardTitle(card: Card): string {
  return card.header ? headerText(card.header.title) : "";
}

export function cardSummary(card: Card): string {
  return card.config?.summary ? headerText(card.config.summary.content) : "";
}
