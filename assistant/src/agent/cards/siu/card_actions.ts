import { cardElementChildren, isCardField, type CardField as Field } from "./card-tree.ts";
import type { Card, CardButton, CardElement } from "./types.ts";

export const HTTP_URL = /^https?:\/\//i;

/** 内部选项值：选择题开启 allow-custom 且用户选择「自己写」时使用。 */
export const CUSTOM_OPTION_VALUE = "__custom__";

export type CardButtonAction =
  | { kind: "link"; url: string }
  | { kind: "invalid_link"; rawUrl: string }
  | { kind: "action" };

/** 按钮的统一行为判定：分类和点击共用。链接优先于 submit，无效链接保留链接意图，不当作回话动作。 */
export function cardButtonAction(button: Pick<CardButton, "behaviors" | "invalid_url">): CardButtonAction {
  if (typeof button.invalid_url === "string") {
    return { kind: "invalid_link", rawUrl: button.invalid_url };
  }
  const url = button.behaviors?.find((b) => b.type === "open_url")?.default_url;
  if (url !== undefined) {
    return HTTP_URL.test(url) ? { kind: "link", url } : { kind: "invalid_link", rawUrl: url };
  }
  return { kind: "action" };
}

export const isActionButton = (button: CardButton): boolean =>
  cardButtonAction(button).kind === "action";

/** 递归收集字段和按钮 */
export function collectCardControls(elements: readonly CardElement[], fields: Field[], buttons: CardButton[]): void {
  for (const el of elements) {
    if (isCardField(el)) fields.push(el);
    if (el.tag === "button") buttons.push(el);
    collectCardControls(cardElementChildren(el), fields, buttons);
  }
}

export type CardKind = "display" | "live" | "quick_choice" | "question";

/** 一次遍历把卡片分成四类：问题卡（有动作按钮）、快捷提问（仅一道单选无动作按钮）、活卡片（其余有字段无动作按钮）、纯展示。 */
export function classifyCard(card: Card): CardKind {
  const fields: Field[] = [];
  const buttons: CardButton[] = [];
  collectCardControls(card.body.elements, fields, buttons);
  if (buttons.some(isActionButton)) return "question";
  if (fields.length === 1 && fields[0]!.tag === "select_static") return "quick_choice";
  if (fields.length > 0) return "live";
  return "display";
}

/** 快捷提问：只有一道单选、没有别的字段、也没有动作按钮，选项画成按钮，点一个就是回答。 */
export const cardIsQuickChoice = (card: Card): boolean => classifyCard(card) === "quick_choice";
