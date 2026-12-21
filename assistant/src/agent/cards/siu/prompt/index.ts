import {
  CARD_CHEATSHEET_EN,
  CARD_CHEATSHEET_EN_BASE,
  CARD_CHEATSHEET_ZH,
  CARD_CHEATSHEET_ZH_BASE,
} from "./cheatsheet.ts";
import {
  CARD_GUIDE_EN,
  CARD_GUIDE_EN_BASE,
  CARD_GUIDE_ZH,
  CARD_GUIDE_ZH_BASE,
} from "./guide.ts";
import { MERMAID_GUIDE_EN, MERMAID_GUIDE_ZH } from "./mermaid.ts";

export { CARD_CHEATSHEET_EN, CARD_CHEATSHEET_ZH } from "./cheatsheet.ts";
export { CARD_GUIDE_EN, CARD_GUIDE_ZH } from "./guide.ts";
export {
  MERMAID_GUIDE_EN,
  MERMAID_GUIDE_ZH,
  MERMAID_SUMMARY_EN,
  MERMAID_SUMMARY_ZH,
} from "./mermaid.ts";

export type CardPromptLocale = "en" | "zh";

export interface CardPromptOptions {
  /** Include Mermaid diagram guidance (default: true). */
  mermaid?: boolean;
}

/** Returns the concise system-prompt card cheatsheet in the requested language. */
export function getCardCheatsheet(
  locale: CardPromptLocale = "en",
  options?: CardPromptOptions,
): string {
  const includeMermaid = options?.mermaid ?? true;
  if (locale === "zh") return includeMermaid ? CARD_CHEATSHEET_ZH : CARD_CHEATSHEET_ZH_BASE;
  return includeMermaid ? CARD_CHEATSHEET_EN : CARD_CHEATSHEET_EN_BASE;
}

/** Returns the complete inline card authoring guide in the requested language. */
export function getCardGuide(
  locale: CardPromptLocale = "en",
  options?: CardPromptOptions,
): string {
  const includeMermaid = options?.mermaid ?? true;
  if (locale === "zh") return includeMermaid ? CARD_GUIDE_ZH : CARD_GUIDE_ZH_BASE;
  return includeMermaid ? CARD_GUIDE_EN : CARD_GUIDE_EN_BASE;
}

/** Returns the on-demand Mermaid diagram reference in the requested language. */
export function getMermaidGuide(
  locale: CardPromptLocale = "en",
  options?: CardPromptOptions,
): string {
  if (options?.mermaid === false) return "";
  return locale === "zh" ? MERMAID_GUIDE_ZH : MERMAID_GUIDE_EN;
}
