import type { CardElement } from "./types.ts";

const tags = [
  "input", "select_static", "multi_select_static", "date_picker", "picker_time", "picker_datetime", "checker", "overflow", "slider", "rating",
] as const;
export const FIELD_TAGS: ReadonlySet<string> = new Set(tags);
export type CardField = Extract<CardElement, { tag: typeof tags[number] }>;
export function isCardField(element: CardElement): element is CardField {
  return FIELD_TAGS.has(element.tag);
}

/** Direct descendants in source order, including buttons in named slots. */
export function cardElementChildren(element: CardElement): readonly CardElement[] {
  switch (element.tag) {
    case "form": case "collapsible_panel": case "interactive_container": return element.elements;
    case "column_set": return element.columns.flatMap(column => column.elements);
    case "checklist": case "stats": return element.elements;
    case "when": return element.elements;
    case "steps": return element.steps.flatMap(step => step.elements);
    case "tabs": return element.tabs.flatMap(tab => tab.elements);
    case "collage": return element.images;
    case "carousel": return element.slides.flatMap(slide => slide.button ? [slide.button] : []);
    case "callout": case "item": return element.button ? [element.button] : [];
    default: return [];
  }
}

export function flattenCard(elements: readonly CardElement[]): CardElement[] {
  const out: CardElement[] = [];
  function visit(items: readonly CardElement[]) {
    for (const item of items) { out.push(item); visit(cardElementChildren(item)); }
  }
  visit(elements);
  return out;
}
